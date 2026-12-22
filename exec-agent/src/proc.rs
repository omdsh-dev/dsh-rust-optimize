use crate::protocol::{ResponseWaiter, WireError, WireMessage};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, Notify};
use tokio::time::{sleep, Duration};

static HANDLE_SEQ: AtomicU64 = AtomicU64::new(1);
static SPILL_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnParams {
    argv: Vec<String>,
    cwd: String,
    #[serde(default)]
    env: Option<HashMap<String, Option<String>>>,
    grace_ms: u64,
    stdin: StdinSpec,
    stdout: OutputSpec,
    stderr: OutputSpec,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum StdinSpec {
    Ignore,
    Pipe,
    Data { data: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum OutputSpec {
    Pipe,
    Inherit,
    Collect {
        #[serde(rename = "maxBytes")]
        max_bytes: usize,
        #[serde(default, rename = "spillMaxBytes")]
        spill_max_bytes: Option<u64>,
    },
}

/// Bounded in-memory tail collector running INSIDE the container agent so runaway
/// stdout/stderr never crosses the wire or exhausts the shared Node control plane.
struct CollectedStream {
    max_bytes: usize,
    spill_max_bytes: Option<u64>,
    spill_dir: PathBuf,
    buf: VecDeque<u8>,
    total_bytes: u64,
    spill_file: Option<File>,
    spill_path: Option<PathBuf>,
    spill_failed: bool,
}

impl CollectedStream {
    fn new(max_bytes: usize, spill_max_bytes: Option<u64>, spill_dir: PathBuf) -> Self {
        Self {
            max_bytes,
            spill_max_bytes,
            spill_dir,
            buf: VecDeque::with_capacity(max_bytes.min(64 * 1024)),
            total_bytes: 0,
            spill_file: None,
            spill_path: None,
            spill_failed: false,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let prev_total = self.total_bytes;
        let overflows = self.buf.len().saturating_add(chunk.len()) > self.max_bytes;

        if overflows {
            if let Some(spill_cap) = self.spill_max_bytes {
                if self.spill_file.is_none() && !self.spill_failed {
                    self.open_spill(spill_cap, prev_total);
                }
            }
        }

        if let Some(ref mut f) = self.spill_file {
            if let Some(spill_cap) = self.spill_max_bytes {
                if prev_total.saturating_add(chunk.len() as u64) > spill_cap
                    || f.write_all(chunk).is_err()
                {
                    self.discard_spill();
                }
            }
        }

        self.total_bytes = prev_total.saturating_add(chunk.len() as u64);

        if self.max_bytes == 0 {
            return;
        }
        if chunk.len() >= self.max_bytes {
            self.buf.clear();
            let start = chunk.len() - self.max_bytes;
            self.buf.extend(&chunk[start..]);
        } else {
            let excess = self
                .buf
                .len()
                .saturating_add(chunk.len())
                .saturating_sub(self.max_bytes);
            if excess > 0 {
                self.buf.drain(..excess);
            }
            self.buf.extend(chunk);
        }
    }

    fn open_spill(&mut self, spill_cap: u64, _prev_total: u64) {
        if (self.buf.len() as u64) > spill_cap {
            self.spill_failed = true;
            return;
        }
        if fs::create_dir_all(&self.spill_dir).is_err() {
            self.spill_failed = true;
            return;
        }
        let _ = fs::set_permissions(&self.spill_dir, fs::Permissions::from_mode(0o700));
        let seq = SPILL_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = self
            .spill_dir
            .join(format!("spill-{}-{seq}.log", std::process::id()));
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path);
        match file {
            Ok(mut f) => {
                let (s1, s2) = self.buf.as_slices();
                if f.write_all(s1).is_ok() && f.write_all(s2).is_ok() {
                    self.spill_file = Some(f);
                    self.spill_path = Some(path);
                } else {
                    let _ = fs::remove_file(&path);
                    self.spill_failed = true;
                }
            }
            Err(_) => {
                self.spill_failed = true;
            }
        }
    }

    fn discard_spill(&mut self) {
        self.spill_file = None;
        if let Some(path) = self.spill_path.take() {
            let _ = fs::remove_file(path);
        }
        self.spill_failed = true;
    }

    fn finish(&mut self) {
        if let Some(ref mut f) = self.spill_file {
            let _ = f.flush();
        }
        self.spill_file = None;
    }

    fn read_from(&self, from_byte: u64) -> Value {
        let tail_len = self.buf.len() as u64;
        let tail_start = self.total_bytes.saturating_sub(tail_len);
        let lossy = from_byte < tail_start;
        let skip = if lossy {
            0usize
        } else {
            (from_byte.saturating_sub(tail_start)).min(tail_len) as usize
        };
        let bytes: Vec<u8> = self.buf.iter().skip(skip).copied().collect();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let spill = self
            .spill_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned());
        json!({
            "text": text,
            "nextOffset": self.total_bytes,
            "lossy": lossy,
            "spillPath": spill,
        })
    }
}

struct ManagedProcess {
    pgid: i32,
    grace_ms: u64,
    stdin: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    stdout_collected: Option<Arc<Mutex<CollectedStream>>>,
    stderr_collected: Option<Arc<Mutex<CollectedStream>>>,
    done_notify: Arc<Notify>,
    exited: Arc<Mutex<bool>>,
    terminating: Arc<Mutex<bool>>,
}

const MAX_RETAINED_EXITED_PROCS: usize = 512;

pub struct ProcessManager {
    procs: Arc<Mutex<HashMap<u64, Arc<ManagedProcess>>>>,
    exited_order: Arc<Mutex<VecDeque<u64>>>,
    spill_dir: PathBuf,
}

impl ProcessManager {
    pub fn new() -> Self {
        let spill_dir = std::env::temp_dir().join(format!("dsh-exec-spill-{}", std::process::id()));
        Self {
            procs: Arc::new(Mutex::new(HashMap::new())),
            exited_order: Arc::new(Mutex::new(VecDeque::new())),
            spill_dir,
        }
    }

    pub async fn handle_op(
        &self,
        op: &str,
        params: Value,
        events_tx: mpsc::UnboundedSender<WireMessage>,
        response_waiter: ResponseWaiter,
    ) -> Result<Value, WireError> {
        match op {
            "proc.resolveExecutable" => op_resolve_executable(params),
            "proc.spawn" => self.op_spawn(params, events_tx, response_waiter).await,
            "proc.stdin" => self.op_stdin(params).await,
            "proc.stdinClose" => self.op_stdin_close(params).await,
            "proc.readCollected" => self.op_read_collected(params),
            "proc.terminate" => self.op_terminate(params).await,
            "proc.waitForExit" => self.op_wait_for_exit(params).await,
            "proc.dispose" => self.op_dispose(params).await,
            _ => Err(WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                format!("unknown proc op: {op}"),
            )),
        }
    }

    pub fn terminate_all(&self) {
        let handles: Vec<Arc<ManagedProcess>> = match self.procs.lock() {
            Ok(map) => map.values().cloned().collect(),
            Err(_) => Vec::new(),
        };
        for proc_entry in handles {
            let _ = unsafe { libc::killpg(proc_entry.pgid, libc::SIGKILL) };
        }
        let _ = fs::remove_dir_all(&self.spill_dir);
    }

    async fn op_spawn(
        &self,
        params: Value,
        events_tx: mpsc::UnboundedSender<WireMessage>,
        response_waiter: ResponseWaiter,
    ) -> Result<Value, WireError> {
        let spec: SpawnParams = serde_json::from_value(params).map_err(|e| {
            WireError::new("SUBPROCESS_SPAWN_FAILED", format!("invalid spawn spec: {e}"))
        })?;
        if spec.argv.is_empty() || spec.argv[0].is_empty() {
            return Err(WireError::new(
                "SUBPROCESS_INVALID_ARGV",
                "argv must contain a non-empty program",
            ));
        }

        let mut cmd = Command::new(&spec.argv[0]);
        if spec.argv.len() > 1 {
            cmd.args(&spec.argv[1..]);
        }
        cmd.current_dir(&spec.cwd);
        // Dedicated process group so killpg reaps the entire descendant tree.
        cmd.process_group(0);

        if let Some(env_map) = spec.env {
            cmd.env_clear();
            for (k, v) in env_map {
                if let Some(val) = v {
                    cmd.env(k, val);
                }
            }
        }

        match &spec.stdin {
            StdinSpec::Ignore => {
                cmd.stdin(Stdio::null());
            }
            StdinSpec::Pipe | StdinSpec::Data { .. } => {
                cmd.stdin(Stdio::piped());
            }
        }
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| map_spawn_err(&spec.argv[0], e))?;
        let pid = child.id().ok_or_else(|| {
            WireError::new("SUBPROCESS_SPAWN_FAILED", "spawned child has no pid")
        })? as i32;

        let handle_id = HANDLE_SEQ.fetch_add(1, Ordering::Relaxed);
        let child_stdin = child.stdin.take();
        let stdin_slot = Arc::new(tokio::sync::Mutex::new(child_stdin));

        if let StdinSpec::Data { data } = &spec.stdin {
            let bytes = data.as_bytes().to_vec();
            let slot = stdin_slot.clone();
            tokio::spawn(async move {
                let mut guard = slot.lock().await;
                if let Some(mut w) = guard.take() {
                    let _ = w.write_all(&bytes).await;
                    let _ = w.shutdown().await;
                }
            });
        }

        let stdout_collected = match &spec.stdout {
            OutputSpec::Collect {
                max_bytes,
                spill_max_bytes,
            } => Some(Arc::new(Mutex::new(CollectedStream::new(
                *max_bytes,
                *spill_max_bytes,
                self.spill_dir.clone(),
            )))),
            _ => None,
        };
        let stderr_collected = match &spec.stderr {
            OutputSpec::Collect {
                max_bytes,
                spill_max_bytes,
            } => Some(Arc::new(Mutex::new(CollectedStream::new(
                *max_bytes,
                *spill_max_bytes,
                self.spill_dir.clone(),
            )))),
            _ => None,
        };

        let out_pipe = child.stdout.take();
        let err_pipe = child.stderr.take();

        let out_task = spawn_reader(
            handle_id,
            "stdout",
            out_pipe,
            stdout_collected.clone(),
            events_tx.clone(),
            response_waiter.clone(),
        );
        let err_task = spawn_reader(
            handle_id,
            "stderr",
            err_pipe,
            stderr_collected.clone(),
            events_tx.clone(),
            response_waiter.clone(),
        );

        let done_notify = Arc::new(Notify::new());
        let exited = Arc::new(Mutex::new(false));
        let managed = Arc::new(ManagedProcess {
            pgid: pid,
            grace_ms: spec.grace_ms.max(50),
            stdin: stdin_slot,
            stdout_collected: stdout_collected.clone(),
            stderr_collected: stderr_collected.clone(),
            done_notify: done_notify.clone(),
            exited: exited.clone(),
            terminating: Arc::new(Mutex::new(false)),
        });

        if let Ok(mut map) = self.procs.lock() {
            map.insert(handle_id, managed.clone());
        }

        let grace_ms = managed.grace_ms;
        let procs_ref = self.procs.clone();
        let exited_order_ref = self.exited_order.clone();
        tokio::spawn(async move {
            let status = child.wait().await;
            // Drain pipes bounded by graceMs so an inherited fd from a survivor cannot hang exit.
            let drain = async {
                if let Some(t) = out_task {
                    let _ = t.await;
                }
                if let Some(t) = err_task {
                    let _ = t.await;
                }
            };
            let _ = tokio::time::timeout(Duration::from_millis(grace_ms), drain).await;

            if let Some(ref c) = stdout_collected {
                if let Ok(mut guard) = c.lock() {
                    guard.finish();
                }
            }
            if let Some(ref c) = stderr_collected {
                if let Ok(mut guard) = c.lock() {
                    guard.finish();
                }
            }

            let (exit_code, sig_name) = match status {
                Ok(st) => (st.code(), st.signal().map(signal_to_name)),
                Err(_) => (None, Some("SIGKILL".to_owned())),
            };

            if let Ok(mut ex) = exited.lock() {
                *ex = true;
            }
            done_notify.notify_waiters();

            response_waiter.wait_async().await;
            let _ = events_tx.send(WireMessage::Event {
                event: "proc.exit".to_owned(),
                payload: json!({
                    "handleId": handle_id,
                    "exitCode": exit_code,
                    "signal": sig_name,
                }),
            });

            // Bound retained exited process metadata so long-lived daemons never grow unboundedly.
            let mut evict_ids = Vec::new();
            if let Ok(mut order) = exited_order_ref.lock() {
                order.push_back(handle_id);
                while order.len() > MAX_RETAINED_EXITED_PROCS {
                    if let Some(old_id) = order.pop_front() {
                        evict_ids.push(old_id);
                    }
                }
            }
            if !evict_ids.is_empty() {
                if let Ok(mut map) = procs_ref.lock() {
                    for old_id in evict_ids {
                        map.remove(&old_id);
                    }
                }
            }
        });

        Ok(json!({ "handleId": handle_id, "pid": pid }))
    }

    async fn op_stdin(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let data_b64 = params
            .get("dataB64")
            .and_then(|v| v.as_str())
            .ok_or_else(|| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", "missing dataB64"))?;
        let bytes = B64
            .decode(data_b64)
            .map_err(|e| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", e.to_string()))?;
        let proc_entry = self.get_proc(handle_id)?;
        let mut guard = proc_entry.stdin.lock().await;
        if let Some(ref mut w) = *guard {
            let _ = w.write_all(&bytes).await;
            let _ = w.flush().await;
        }
        Ok(json!({ "ok": true }))
    }

    async fn op_stdin_close(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let proc_entry = self.get_proc(handle_id)?;
        let mut guard = proc_entry.stdin.lock().await;
        if let Some(mut w) = guard.take() {
            let _ = w.shutdown().await;
        }
        Ok(json!({ "ok": true }))
    }

    fn op_read_collected(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let stream = params
            .get("stream")
            .and_then(|v| v.as_str())
            .ok_or_else(|| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", "missing stream"))?;
        let from_byte = params.get("fromByte").and_then(|v| v.as_u64()).unwrap_or(0);
        let consume = params
            .get("consume")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let proc_entry = self.get_proc(handle_id)?;
        let slot = match stream {
            "stdout" => proc_entry.stdout_collected.as_ref(),
            "stderr" => proc_entry.stderr_collected.as_ref(),
            _ => None,
        }
        .ok_or_else(|| {
            WireError::new(
                "SUBPROCESS_RUNNER_IPC_FAILED",
                format!("stream {stream} is not in collect mode"),
            )
        })?;
        let mut guard = slot
            .lock()
            .map_err(|_| WireError::new("SUBPROCESS_RUNNER_FAILED", "collector lock poisoned"))?;
        let snapshot = guard.read_from(from_byte);
        if consume {
            guard.buf.clear();
            guard.buf.shrink_to_fit();
        }
        Ok(snapshot)
    }

    async fn op_terminate(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let proc_entry = match self.get_proc(handle_id) {
            Ok(p) => p,
            Err(_) => return Ok(json!({ "ok": true })),
        };
        let should_start = match proc_entry.terminating.lock() {
            Ok(mut flag) => {
                if *flag {
                    false
                } else {
                    *flag = true;
                    true
                }
            }
            Err(_) => false,
        };
        if should_start {
            let pgid = proc_entry.pgid;
            let grace = proc_entry.grace_ms;
            tokio::spawn(async move {
                let _ = unsafe { libc::killpg(pgid, libc::SIGTERM) };
                let deadline = tokio::time::Instant::now() + Duration::from_millis(grace);
                while tokio::time::Instant::now() < deadline {
                    if !is_pgid_alive(pgid) {
                        return;
                    }
                    sleep(Duration::from_millis(20)).await;
                }
                let _ = unsafe { libc::killpg(pgid, libc::SIGKILL) };
            });
        }
        Ok(json!({ "ok": true }))
    }

    async fn op_wait_for_exit(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let timeout_ms = params.get("timeoutMs").and_then(|v| v.as_u64());
        let proc_entry = match self.get_proc(handle_id) {
            Ok(p) => p,
            Err(_) => return Ok(json!({ "exited": true })),
        };

        let wait_fut = async {
            loop {
                let done = proc_entry.exited.lock().map(|g| *g).unwrap_or(true);
                if done && !is_pgid_alive(proc_entry.pgid) {
                    return true;
                }
                if !done {
                    let notified = proc_entry.done_notify.notified();
                    let _ = tokio::time::timeout(Duration::from_millis(50), notified).await;
                } else {
                    sleep(Duration::from_millis(25)).await;
                }
            }
        };

        let exited = match timeout_ms {
            Some(ms) => tokio::time::timeout(Duration::from_millis(ms), wait_fut)
                .await
                .unwrap_or(false),
            None => wait_fut.await,
        };
        if exited {
            if let Ok(mut map) = self.procs.lock() {
                map.remove(&handle_id);
            }
        }
        Ok(json!({ "exited": exited }))
    }

    async fn op_dispose(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        if let Ok(mut map) = self.procs.lock() {
            if let Some(entry) = map.remove(&handle_id) {
                let _ = unsafe { libc::killpg(entry.pgid, libc::SIGKILL) };
            }
        }
        Ok(json!({ "ok": true }))
    }

    fn get_proc(&self, handle_id: u64) -> Result<Arc<ManagedProcess>, WireError> {
        let map = self
            .procs
            .lock()
            .map_err(|_| WireError::new("SUBPROCESS_RUNNER_FAILED", "proc map poisoned"))?;
        map.get(&handle_id).cloned().ok_or_else(|| {
            WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                format!("unknown process handle {handle_id}"),
            )
        })
    }
}

fn spawn_reader<R>(
    handle_id: u64,
    stream_name: &'static str,
    pipe: Option<R>,
    collected: Option<Arc<Mutex<CollectedStream>>>,
    events_tx: mpsc::UnboundedSender<WireMessage>,
    response_waiter: ResponseWaiter,
) -> Option<tokio::task::JoinHandle<()>>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let mut reader = pipe?;
    Some(tokio::spawn(async move {
        let mut buf = [0u8; 16384];
        let mut response_ready = false;
        loop {
            match reader.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if let Some(ref c) = collected {
                        if let Ok(mut guard) = c.lock() {
                            guard.push(&buf[..n]);
                        }
                    } else {
                        if !response_ready {
                            response_waiter.wait_async().await;
                            response_ready = true;
                        }
                        let _ = events_tx.send(WireMessage::Event {
                            event: "proc.chunk".to_owned(),
                            payload: json!({
                                "handleId": handle_id,
                                "stream": stream_name,
                                "dataB64": B64.encode(&buf[..n]),
                            }),
                        });
                    }
                }
                Err(_) => break,
            }
        }
        if collected.is_none() {
            if !response_ready {
                response_waiter.wait_async().await;
            }
            let _ = events_tx.send(WireMessage::Event {
                event: "proc.streamEnd".to_owned(),
                payload: json!({
                    "handleId": handle_id,
                    "stream": stream_name,
                }),
            });
        }
    }))
}

fn req_u64(params: &Value, key: &str) -> Result<u64, WireError> {
    params
        .get(key)
        .and_then(|v| v.as_u64())
        .ok_or_else(|| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", format!("missing {key}")))
}

fn map_spawn_err(program: &str, err: std::io::Error) -> WireError {
    match err.raw_os_error() {
        Some(libc::ENOENT) => WireError::with_errno(
            "SUBPROCESS_SPAWN_NOT_FOUND",
            format!("cannot start \"{program}\": not found ({err})"),
            "ENOENT",
        ),
        Some(libc::EACCES) => WireError::with_errno(
            "SUBPROCESS_SPAWN_FAILED",
            format!("cannot start \"{program}\": permission denied ({err})"),
            "EACCES",
        ),
        _ => WireError::new(
            "SUBPROCESS_SPAWN_FAILED",
            format!("cannot start \"{program}\": {err}"),
        ),
    }
}

pub fn signal_to_name(sig: i32) -> String {
    match sig {
        libc::SIGINT => "SIGINT",
        libc::SIGTERM => "SIGTERM",
        libc::SIGKILL => "SIGKILL",
        libc::SIGHUP => "SIGHUP",
        libc::SIGTSTP => "SIGTSTP",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGABRT => "SIGABRT",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        _ => "SIGTERM",
    }
    .to_owned()
}

fn is_executable_file(path: &Path) -> bool {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !meta.is_file() {
        return false;
    }
    let cstr = match CString::new(path.to_string_lossy().as_bytes()) {
        Ok(c) => c,
        Err(_) => return false,
    };
    unsafe { libc::access(cstr.as_ptr(), libc::X_OK) == 0 }
}

fn op_resolve_executable(params: Value) -> Result<Value, WireError> {
    let command = params
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if command.is_empty() {
        return Err(WireError::new(
            "SUBPROCESS_EXECUTABLE_NOT_FOUND",
            "command must be non-empty",
        ));
    }
    let path_override = params
        .get("env")
        .and_then(|e| e.get("PATH"))
        .and_then(|v| v.as_str());

    let p = Path::new(command);
    if p.is_absolute() {
        if is_executable_file(p) {
            let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            return Ok(json!({ "path": resolved.to_string_lossy() }));
        }
        return Err(WireError::new(
            "SUBPROCESS_EXECUTABLE_NOT_FOUND",
            format!("executable not found: \"{command}\""),
        ));
    }
    if command.contains('/') {
        return Err(WireError::new(
            "SUBPROCESS_EXECUTABLE_NOT_FOUND",
            format!("relative executable path is not allowed: \"{command}\""),
        ));
    }

    let search_path = path_override
        .map(|s| s.to_owned())
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_else(|| "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_owned());

    for dir in search_path.split(':') {
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(command);
        if is_executable_file(&candidate) {
            let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
            return Ok(json!({ "path": resolved.to_string_lossy() }));
        }
    }

    Err(WireError::new(
        "SUBPROCESS_EXECUTABLE_NOT_FOUND",
        format!("executable \"{command}\" not found in PATH"),
    ))
}

/// Check if any non-zombie member of POSIX process group `pgid` is still alive via `/proc`.
pub fn is_pgid_alive(pgid: i32) -> bool {
    let entries = match fs::read_dir("/proc") {
        Ok(rd) => rd,
        Err(_) => return unsafe { libc::killpg(pgid, 0) == 0 },
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let stat_path = entry.path().join("stat");
        if let Ok(text) = fs::read_to_string(stat_path) {
            if let Some(parsed) = parse_proc_stat(&text) {
                if parsed.pgrp == pgid && !matches!(parsed.state, 'Z' | 'X' | 'x') {
                    return true;
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct ProcStatInfo {
    pub pid: i32,
    pub pgrp: i32,
    pub session: i32,
    pub state: char,
    pub tty_nr: i32,
    pub tpgid: i32,
}

pub fn parse_proc_stat(text: &str) -> Option<ProcStatInfo> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    if close <= open {
        return None;
    }
    let pid: i32 = text[..open].trim().parse().ok()?;
    let rest: Vec<&str> = text[close + 1..].split_whitespace().collect();
    if rest.len() < 20 {
        return None;
    }
    let state = rest[0].chars().next()?;
    let pgrp: i32 = rest[2].parse().ok()?;
    let session: i32 = rest[3].parse().ok()?;
    let tty_nr: i32 = rest[4].parse().ok()?;
    let tpgid: i32 = rest[5].parse().ok()?;
    Some(ProcStatInfo {
        pid,
        pgrp,
        session,
        state,
        tty_nr,
        tpgid,
    })
}
