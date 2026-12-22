use crate::proc::{parse_proc_stat, signal_to_name};
use crate::protocol::{ResponseWaiter, WireError, WireMessage};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tokio::time::{sleep, Duration};

static PTY_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnTerminalParams {
    argv: Vec<String>,
    cwd: String,
    #[serde(default)]
    env: Option<HashMap<String, String>>,
    rows: u16,
    cols: u16,
    terminal_type: String,
    grace_ms: u64,
}

struct ManagedPty {
    pid: i32,
    grace_ms: u64,
    master_fd: RawFd,
    writer: Arc<Mutex<File>>,
    activity_revision: AtomicU64,
    last_activity_state: Mutex<String>,
    closed: Mutex<bool>,
}

pub struct PtyManager {
    ptys: Arc<Mutex<HashMap<u64, Arc<ManagedPty>>>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            ptys: Arc::new(Mutex::new(HashMap::new())),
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
            "pty.environment" => op_environment(),
            "pty.spawn" => self.op_spawn(params, events_tx, response_waiter),
            "pty.write" => self.op_write(params),
            "pty.resize" => self.op_resize(params),
            "pty.inspectForeground" => self.op_inspect_foreground(params),
            "pty.inspectActivity" => self.op_inspect_activity(params),
            "pty.signalForeground" => self.op_signal_foreground(params),
            "pty.terminate" => self.op_terminate(params).await,
            _ => Err(WireError::new(
                "SUBPROCESS_PTY_UNAVAILABLE",
                format!("unknown pty op: {op}"),
            )),
        }
    }

    pub fn terminate_all(&self) {
        let items: Vec<Arc<ManagedPty>> = match self.ptys.lock() {
            Ok(map) => map.values().cloned().collect(),
            Err(_) => Vec::new(),
        };
        for item in items {
            kill_session_members(item.pid, libc::SIGKILL);
            let _ = unsafe { libc::kill(-item.pid, libc::SIGKILL) };
        }
    }

    fn op_spawn(
        &self,
        params: Value,
        events_tx: mpsc::UnboundedSender<WireMessage>,
        response_waiter: ResponseWaiter,
    ) -> Result<Value, WireError> {
        let spec: SpawnTerminalParams = serde_json::from_value(params).map_err(|e| {
            WireError::new("SUBPROCESS_SPAWN_FAILED", format!("invalid terminal spec: {e}"))
        })?;
        if spec.argv.is_empty() || spec.argv[0].is_empty() {
            return Err(WireError::new(
                "SUBPROCESS_INVALID_ARGV",
                "terminal argv must be non-empty",
            ));
        }

        let mut master_fd: RawFd = -1;
        let mut slave_fd: RawFd = -1;
        let ws = libc::winsize {
            ws_row: spec.rows.max(1),
            ws_col: spec.cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            libc::openpty(
                &mut master_fd,
                &mut slave_fd,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &ws as *const libc::winsize as *mut libc::winsize,
            )
        };
        if rc != 0 {
            return Err(WireError::new(
                "SUBPROCESS_PTY_UNAVAILABLE",
                format!("openpty failed: {}", std::io::Error::last_os_error()),
            ));
        }

        // Prevent master_fd from leaking into children.
        let _ = unsafe { libc::fcntl(master_fd, libc::F_SETFD, libc::FD_CLOEXEC) };

        let slave_in = unsafe { libc::dup(slave_fd) };
        let slave_out = unsafe { libc::dup(slave_fd) };
        let slave_err = unsafe { libc::dup(slave_fd) };
        if slave_in < 0 || slave_out < 0 || slave_err < 0 {
            unsafe {
                if slave_in >= 0 {
                    libc::close(slave_in);
                }
                if slave_out >= 0 {
                    libc::close(slave_out);
                }
                if slave_err >= 0 {
                    libc::close(slave_err);
                }
                libc::close(slave_fd);
                libc::close(master_fd);
            }
            return Err(WireError::new(
                "SUBPROCESS_PTY_UNAVAILABLE",
                "dup(slave_fd) failed",
            ));
        }

        let mut cmd = std::process::Command::new(&spec.argv[0]);
        if spec.argv.len() > 1 {
            cmd.args(&spec.argv[1..]);
        }
        cmd.current_dir(&spec.cwd);
        if let Some(env_map) = spec.env {
            cmd.env_clear();
            for (k, v) in env_map {
                cmd.env(k, v);
            }
        }
        cmd.env("TERM", &spec.terminal_type);

        unsafe {
            cmd.stdin(Stdio::from_raw_fd(slave_in));
            cmd.stdout(Stdio::from_raw_fd(slave_out));
            cmd.stderr(Stdio::from_raw_fd(slave_err));
            // Establish a fresh POSIX session and controlling TTY on fd 0.
            cmd.pre_exec(move || {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let child_res = cmd.spawn();
        // Parent closes slave_fd immediately so EOF propagates when child exits.
        unsafe {
            libc::close(slave_fd);
        }

        let mut child = match child_res {
            Ok(c) => c,
            Err(e) => {
                unsafe {
                    libc::close(master_fd);
                }
                let code = if e.raw_os_error() == Some(libc::ENOENT) {
                    "SUBPROCESS_SPAWN_NOT_FOUND"
                } else {
                    "SUBPROCESS_SPAWN_FAILED"
                };
                return Err(WireError::new(
                    code,
                    format!("cannot start terminal \"{}\": {e}", spec.argv[0]),
                ));
            }
        };

        let pid = child.id() as i32;
        let handle_id = PTY_SEQ.fetch_add(1, Ordering::Relaxed);

        // Duplicate master_fd so reader thread and writer hold independent Files.
        let read_fd = unsafe { libc::dup(master_fd) };
        if read_fd < 0 {
            let _ = child.kill();
            unsafe {
                libc::close(master_fd);
            }
            return Err(WireError::new(
                "SUBPROCESS_PTY_UNAVAILABLE",
                "dup(master_fd) failed",
            ));
        }
        let writer_file = unsafe { File::from_raw_fd(master_fd) };
        let mut reader_file = unsafe { File::from_raw_fd(read_fd) };
        let raw_master = writer_file.as_raw_fd();

        let managed = Arc::new(ManagedPty {
            pid,
            grace_ms: spec.grace_ms.max(50),
            master_fd: raw_master,
            writer: Arc::new(Mutex::new(writer_file)),
            activity_revision: AtomicU64::new(1),
            last_activity_state: Mutex::new("unknown".to_owned()),
            closed: Mutex::new(false),
        });

        if let Ok(mut map) = self.ptys.lock() {
            map.insert(handle_id, managed.clone());
        }

        let tx_out = events_tx.clone();
        let reader_waiter = response_waiter.clone();
        let reader_handle = std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut response_ready = false;
            loop {
                match reader_file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if !response_ready {
                            reader_waiter.wait_blocking();
                            response_ready = true;
                        }
                        let _ = tx_out.send(WireMessage::Event {
                            event: "pty.output".to_owned(),
                            payload: json!({
                                "handleId": handle_id,
                                "dataB64": B64.encode(&buf[..n]),
                            }),
                        });
                    }
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => {
                        // On Linux, PTY master returns EIO once all slave fds close.
                        break;
                    }
                    Err(_) => break,
                }
            }
        });

        let ptys_ref = self.ptys.clone();
        std::thread::spawn(move || {
            let status = child.wait();
            let _ = reader_handle.join();
            let (exit_code, sig_name) = match status {
                Ok(st) => (st.code(), st.signal().map(signal_to_name)),
                Err(_) => (None, Some("SIGKILL".to_owned())),
            };
            if let Ok(mut map) = ptys_ref.lock() {
                if let Some(p) = map.remove(&handle_id) {
                    if let Ok(mut c) = p.closed.lock() {
                        *c = true;
                    }
                }
            }
            response_waiter.wait_blocking();
            let _ = events_tx.send(WireMessage::Event {
                event: "pty.exit".to_owned(),
                payload: json!({
                    "handleId": handle_id,
                    "exitCode": exit_code,
                    "signal": sig_name,
                }),
            });
        });

        Ok(json!({ "handleId": handle_id, "pid": pid }))
    }

    fn op_write(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let data_b64 = params
            .get("dataB64")
            .and_then(|v| v.as_str())
            .ok_or_else(|| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", "missing dataB64"))?;
        let bytes = B64
            .decode(data_b64)
            .map_err(|e| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", e.to_string()))?;
        let pty = self.get_pty(handle_id)?;
        let mut w = pty
            .writer
            .lock()
            .map_err(|_| WireError::new("SUBPROCESS_RUNNER_FAILED", "pty writer lock poisoned"))?;
        w.write_all(&bytes)
            .map_err(|e| WireError::new("SUBPROCESS_RUNNER_FAILED", format!("pty write failed: {e}")))?;
        let _ = w.flush();
        pty.activity_revision.fetch_add(1, Ordering::Relaxed);
        Ok(json!({ "ok": true }))
    }

    fn op_resize(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
        let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
        let pty = self.get_pty(handle_id)?;
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            libc::ioctl(
                pty.master_fd,
                libc::TIOCSWINSZ as libc::c_ulong,
                &ws as *const libc::winsize,
            )
        };
        if rc != 0 {
            return Err(WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                format!("TIOCSWINSZ failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let fg = unsafe { libc::tcgetpgrp(pty.master_fd) };
        if fg > 0 {
            let _ = unsafe { libc::killpg(fg, libc::SIGWINCH) };
        }
        Ok(json!({ "ok": true }))
    }

    fn op_inspect_foreground(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let pty = self.get_pty(handle_id)?;
        let fg = foreground_pgid(pty.master_fd, pty.pid);
        match fg {
            Some(pgid) if pgid > 0 => {
                let waiting = is_group_stdin_waiting(pgid, pty.pid);
                Ok(json!({
                    "foreground": {
                        "processGroupId": pgid,
                        "inputWaiting": waiting,
                    }
                }))
            }
            _ => Ok(json!({ "foreground": Value::Null })),
        }
    }

    fn op_inspect_activity(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let pty = self.get_pty(handle_id)?;
        let members = session_live_members(pty.pid);
        let state = if members.is_empty() {
            "unknown"
        } else if members.len() == 1 && members[0] == pty.pid {
            // Only the top-level shell is alive in the session: check if it is waiting on stdin.
            if is_group_stdin_waiting(pty.pid, pty.pid) {
                "idle"
            } else {
                "busy"
            }
        } else {
            "busy"
        };
        if let Ok(mut prev) = pty.last_activity_state.lock() {
            if *prev != state {
                *prev = state.to_owned();
                pty.activity_revision.fetch_add(1, Ordering::Relaxed);
            }
        }
        let rev = pty.activity_revision.load(Ordering::Relaxed);
        Ok(json!({ "state": state, "revision": rev }))
    }

    fn op_signal_foreground(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let sig_str = params
            .get("signal")
            .and_then(|v| v.as_str())
            .unwrap_or("SIGINT");
        let sig = parse_signal(sig_str)?;
        let pty = self.get_pty(handle_id)?;
        let fg = foreground_pgid(pty.master_fd, pty.pid).ok_or_else(|| {
            WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                "no active foreground process group",
            )
        })?;
        let rc = unsafe { libc::killpg(fg, sig) };
        if rc != 0 {
            return Err(WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                format!("killpg({fg}, {sig_str}) failed: {}", std::io::Error::last_os_error()),
            ));
        }
        Ok(json!({ "pgid": fg }))
    }

    async fn op_terminate(&self, params: Value) -> Result<Value, WireError> {
        let handle_id = req_u64(&params, "handleId")?;
        let pty = match self.ptys.lock().ok().and_then(|mut m| m.remove(&handle_id)) {
            Some(p) => p,
            None => return Ok(json!({ "ok": true })),
        };
        kill_session_members(pty.pid, libc::SIGTERM);
        let _ = unsafe { libc::kill(-pty.pid, libc::SIGTERM) };
        let deadline = tokio::time::Instant::now() + Duration::from_millis(pty.grace_ms);
        while tokio::time::Instant::now() < deadline {
            if session_live_members(pty.pid).is_empty() {
                return Ok(json!({ "ok": true }));
            }
            sleep(Duration::from_millis(20)).await;
        }
        kill_session_members(pty.pid, libc::SIGKILL);
        let _ = unsafe { libc::kill(-pty.pid, libc::SIGKILL) };
        let kill_deadline = tokio::time::Instant::now() + Duration::from_millis(500);
        while tokio::time::Instant::now() < kill_deadline {
            if session_live_members(pty.pid).is_empty() {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        Ok(json!({ "ok": true }))
    }

    fn get_pty(&self, handle_id: u64) -> Result<Arc<ManagedPty>, WireError> {
        let map = self
            .ptys
            .lock()
            .map_err(|_| WireError::new("SUBPROCESS_RUNNER_FAILED", "pty map poisoned"))?;
        map.get(&handle_id).cloned().ok_or_else(|| {
            WireError::new(
                "SUBPROCESS_RUNNER_FAILED",
                format!("unknown pty handle {handle_id}"),
            )
        })
    }
}

fn req_u64(params: &Value, key: &str) -> Result<u64, WireError> {
    params
        .get(key)
        .and_then(|v| v.as_u64())
        .ok_or_else(|| WireError::new("SUBPROCESS_RUNNER_IPC_FAILED", format!("missing {key}")))
}

fn op_environment() -> Result<Value, WireError> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty() && fs::metadata(s).is_ok())
        .or_else(|| {
            if fs::metadata("/bin/bash").is_ok() {
                Some("/bin/bash".to_owned())
            } else {
                Some("/bin/sh".to_owned())
            }
        });
    Ok(json!({
        "platform": "posix",
        "defaultShell": shell,
    }))
}

fn parse_signal(s: &str) -> Result<i32, WireError> {
    match s {
        "SIGINT" => Ok(libc::SIGINT),
        "SIGTERM" => Ok(libc::SIGTERM),
        "SIGKILL" => Ok(libc::SIGKILL),
        "SIGTSTP" => Ok(libc::SIGTSTP),
        "SIGHUP" => Ok(libc::SIGHUP),
        _ => Err(WireError::new(
            "SUBPROCESS_RUNNER_IPC_FAILED",
            format!("unsupported signal: {s}"),
        )),
    }
}

fn foreground_pgid(master_fd: RawFd, shell_pid: i32) -> Option<i32> {
    let fg = unsafe { libc::tcgetpgrp(master_fd) };
    if fg > 0 {
        return Some(fg);
    }
    let stat_text = fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let parsed = parse_proc_stat(&stat_text)?;
    if parsed.tpgid > 0 {
        Some(parsed.tpgid)
    } else {
        None
    }
}

fn session_live_members(sid: i32) -> Vec<i32> {
    let mut members = Vec::new();
    let entries = match fs::read_dir("/proc") {
        Ok(rd) => rd,
        Err(_) => return members,
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if let Ok(text) = fs::read_to_string(entry.path().join("stat")) {
            if let Some(parsed) = parse_proc_stat(&text) {
                if parsed.session == sid && !matches!(parsed.state, 'Z' | 'X' | 'x') {
                    members.push(parsed.pid);
                }
            }
        }
    }
    members
}

fn kill_session_members(sid: i32, sig: i32) {
    for pid in session_live_members(sid) {
        let _ = unsafe { libc::kill(pid, sig) };
    }
}

fn is_stdin_tty(pid: i32, tty_nr: u32) -> bool {
    if tty_nr == 0 {
        return false;
    }
    let fd0 = format!("/proc/{pid}/fd/0");
    if let Ok(link) = fs::read_link(&fd0) {
        if link.to_string_lossy() == "/dev/tty" {
            return true;
        }
    }
    match fs::metadata(&fd0) {
        Ok(m) => (m.rdev() as u32) == tty_nr,
        Err(_) => false,
    }
}

fn is_syscall_waiting_stdin(pid: i32, tid: i32) -> bool {
    let text = match fs::read_to_string(format!("/proc/{pid}/task/{tid}/syscall")) {
        Ok(t) => t,
        Err(_) => return false,
    };
    let trimmed = text.trim();
    if trimmed == "running" || trimmed.starts_with("-1 ") {
        return false;
    }
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    if fields.len() < 2 {
        return false;
    }
    let sysno: libc::c_long = match fields[0].parse() {
        Ok(n) => n,
        Err(_) => return false,
    };
    let arg0 = u64::from_str_radix(fields[1].trim_start_matches("0x"), 16).unwrap_or(u64::MAX);

    if sysno == libc::SYS_read && arg0 == 0 {
        return true;
    }
    // Interactive shells (bash readline) commonly block in ppoll / pselect6 / poll / select.
    if sysno == libc::SYS_ppoll || sysno == libc::SYS_pselect6 {
        return true;
    }
    #[cfg(target_arch = "x86_64")]
    if sysno == libc::SYS_poll || sysno == libc::SYS_select {
        return true;
    }
    false
}

fn is_group_stdin_waiting(pgid: i32, shell_pid: i32) -> bool {
    let shell_tty = fs::read_to_string(format!("/proc/{shell_pid}/stat"))
        .ok()
        .and_then(|t| parse_proc_stat(&t))
        .map(|s| s.tty_nr as u32)
        .unwrap_or(0);

    let entries = match fs::read_dir("/proc") {
        Ok(rd) => rd,
        Err(_) => return false,
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let stat_text = match fs::read_to_string(entry.path().join("stat")) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let parsed = match parse_proc_stat(&stat_text) {
            Some(p) => p,
            None => continue,
        };
        if parsed.pgrp != pgid || parsed.state != 'S' {
            continue;
        }
        if shell_tty != 0 && !is_stdin_tty(parsed.pid, shell_tty) {
            continue;
        }
        let task_dir = entry.path().join("task");
        if let Ok(tasks) = fs::read_dir(task_dir) {
            for t in tasks.flatten() {
                if let Ok(tid) = t.file_name().to_string_lossy().parse::<i32>() {
                    if is_syscall_waiting_stdin(parsed.pid, tid) {
                        return true;
                    }
                }
            }
        }
    }
    false
}
