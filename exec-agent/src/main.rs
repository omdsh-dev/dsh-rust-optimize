mod fs;
mod proc;
mod protocol;
mod pty;
mod search;

use crate::fs::handle_fs_op;
use crate::proc::ProcessManager;
use crate::protocol::{
    ct_eq, read_frame, write_frame, ResponseGate, WireError, WireMessage, WireRequest,
};
use crate::pty::PtyManager;
use crate::search::SearchManager;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::mpsc;

const PROTOCOL_VERSION: &str = "dsh-rust-exec:v1";

enum ListenTarget {
    Unix(PathBuf),
    Tcp(String),
}

struct CliArgs {
    listen: ListenTarget,
    token: Option<String>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut listen: Option<ListenTarget> = None;
    let mut token = std::env::var("DSH_EXEC_TOKEN")
        .ok()
        .filter(|s| !s.is_empty());

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--unix" => {
                let path = args.next().ok_or("--unix requires a socket path")?;
                listen = Some(ListenTarget::Unix(PathBuf::from(path)));
            }
            "--tcp" => {
                let addr = args.next().ok_or("--tcp requires host:port")?;
                listen = Some(ListenTarget::Tcp(addr));
            }
            "--token" => {
                let t = args.next().ok_or("--token requires a value")?;
                token = Some(t);
            }
            "--help" | "-h" => {
                eprintln!(
                    "Usage: dsh-exec-agent (--unix <socket-path> | --tcp <host:port>) [--token <secret>]"
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    let listen = listen.ok_or("either --unix <path> or --tcp <host:port> is required")?;
    Ok(CliArgs { listen, token })
}

fn main() {
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("dsh-exec-agent: failed to build tokio runtime: {e}");
            std::process::exit(1);
        }
    };
    rt.block_on(async_main());
}

async fn async_main() {
    let cli = match parse_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("dsh-exec-agent: {e}");
            std::process::exit(2);
        }
    };

    let expected_token: Arc<Option<String>> = Arc::new(cli.token);

    match cli.listen {
        ListenTarget::Unix(path) => {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::remove_file(&path);
            let listener = match UnixListener::bind(&path) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("dsh-exec-agent: bind unix {} failed: {e}", path.display());
                    std::process::exit(1);
                }
            };
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            println!("READY unix:{}", path.display());

            let cleanup_path = path.clone();
            tokio::select! {
                _ = accept_unix_loop(listener, expected_token) => {}
                _ = wait_shutdown_signal() => {}
            }
            let _ = std::fs::remove_file(cleanup_path);
        }
        ListenTarget::Tcp(addr) => {
            let listener = match TcpListener::bind(&addr).await {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("dsh-exec-agent: bind tcp {addr} failed: {e}");
                    std::process::exit(1);
                }
            };
            let bound = listener.local_addr().map(|a| a.to_string()).unwrap_or(addr);
            println!("READY tcp://{bound}");

            tokio::select! {
                _ = accept_tcp_loop(listener, expected_token) => {}
                _ = wait_shutdown_signal() => {}
            }
        }
    }
}

async fn wait_shutdown_signal() {
    let ctrl_c = tokio::signal::ctrl_c();
    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    match sigterm.as_mut() {
        Some(term) => {
            tokio::select! {
                _ = ctrl_c => {}
                _ = term.recv() => {}
            }
        }
        None => {
            let _ = ctrl_c.await;
        }
    }
}

async fn accept_unix_loop(listener: UnixListener, expected_token: Arc<Option<String>>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let tok = expected_token.clone();
                tokio::spawn(async move {
                    let (r, w) = stream.into_split();
                    serve_connection(r, w, tok).await;
                });
            }
            Err(e) => {
                eprintln!("dsh-exec-agent: unix accept error: {e}");
                break;
            }
        }
    }
}

async fn accept_tcp_loop(listener: TcpListener, expected_token: Arc<Option<String>>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let _ = stream.set_nodelay(true);
                let tok = expected_token.clone();
                tokio::spawn(async move {
                    let (r, w) = stream.into_split();
                    serve_connection(r, w, tok).await;
                });
            }
            Err(e) => {
                eprintln!("dsh-exec-agent: tcp accept error: {e}");
                break;
            }
        }
    }
}

async fn serve_connection<R, W>(mut reader: R, mut writer: W, expected_token: Arc<Option<String>>)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (tx, mut rx) = mpsc::unbounded_channel::<WireMessage>();
    let writer_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if write_frame(&mut writer, &msg).await.is_err() {
                break;
            }
        }
    });

    let proc_mgr = Arc::new(ProcessManager::new());
    let pty_mgr = Arc::new(PtyManager::new());
    let search_mgr = Arc::new(SearchManager::new());
    let mut authed = expected_token.is_none();

    while let Ok(Some(raw)) = read_frame(&mut reader).await {
        let req: WireRequest = match serde_json::from_slice(&raw) {
            Ok(r) => r,
            Err(e) => {
                let _ = tx.send(WireMessage::Response {
                    id: 0,
                    ok: false,
                    result: None,
                    error: Some(WireError::new(
                        "PROTOCOL_ERROR",
                        format!("invalid json: {e}"),
                    )),
                });
                continue;
            }
        };

        if req.op == "hello" {
            if let Some(ref expected) = *expected_token {
                let supplied = req
                    .params
                    .get("token")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !ct_eq(supplied.as_bytes(), expected.as_bytes()) {
                    let _ = tx.send(WireMessage::Response {
                        id: req.id,
                        ok: false,
                        result: None,
                        error: Some(WireError::new("UNAUTHORIZED", "invalid auth token")),
                    });
                    break;
                }
            }
            authed = true;
            let cwd = std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| "/".to_owned());
            let _ = tx.send(WireMessage::Response {
                id: req.id,
                ok: true,
                result: Some(json!({
                    "protocol": PROTOCOL_VERSION,
                    "pid": std::process::id(),
                    "platform": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                    "cwd": cwd,
                })),
                error: None,
            });
            continue;
        }

        if !authed {
            let _ = tx.send(WireMessage::Response {
                id: req.id,
                ok: false,
                result: None,
                error: Some(WireError::new(
                    "UNAUTHORIZED",
                    "authenticate with hello first",
                )),
            });
            break;
        }

        let tx_clone = tx.clone();
        let proc_clone = proc_mgr.clone();
        let pty_clone = pty_mgr.clone();
        let search_clone = search_mgr.clone();
        tokio::spawn(async move {
            let (response_gate, response_waiter) = ResponseGate::new();
            let outcome = if req.op.starts_with("fs.") {
                tokio::task::spawn_blocking(move || handle_fs_op(&req.op, req.params))
                    .await
                    .unwrap_or_else(|e| Err(WireError::new("FS_IO_ERROR", e.to_string())))
            } else if req.op.starts_with("search.") {
                tokio::task::spawn_blocking(move || search_clone.handle_op(&req.op, req.params))
                    .await
                    .unwrap_or_else(|e| Err(WireError::new("SEARCH_FAILED", e.to_string())))
            } else if req.op.starts_with("proc.") {
                proc_clone
                    .handle_op(&req.op, req.params, tx_clone.clone(), response_waiter)
                    .await
            } else if req.op.starts_with("pty.") {
                pty_clone
                    .handle_op(&req.op, req.params, tx_clone.clone(), response_waiter)
                    .await
            } else {
                Err(WireError::new(
                    "PROTOCOL_ERROR",
                    format!("unknown operation: {}", req.op),
                ))
            };

            let resp = match outcome {
                Ok(val) => WireMessage::Response {
                    id: req.id,
                    ok: true,
                    result: Some(val),
                    error: None,
                },
                Err(err) => WireMessage::Response {
                    id: req.id,
                    ok: false,
                    result: None,
                    error: Some(err),
                },
            };
            let _ = tx_clone.send(resp);
            response_gate.release();
        });
    }

    // Connection closed: clean up all spawned child processes and PTYs immediately.
    proc_mgr.terminate_all();
    pty_mgr.terminate_all();
    drop(tx);
    let _ = writer_task.await;
}
