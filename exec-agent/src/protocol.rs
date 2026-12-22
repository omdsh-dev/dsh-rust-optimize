use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, Condvar, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

/// Hard ceiling for a single IPC frame (64 MiB).
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// Ordering barrier released immediately after an RPC `WireMessage::Response` is
/// enqueued into the outbound channel, ensuring spawn-triggered `WireMessage::Event`
/// frames can never overtake their `Response` on the wire.
pub struct ResponseGate {
    watch_tx: watch::Sender<bool>,
    sync: Arc<(Mutex<bool>, Condvar)>,
}

#[derive(Clone)]
pub struct ResponseWaiter {
    watch_rx: watch::Receiver<bool>,
    sync: Arc<(Mutex<bool>, Condvar)>,
}

impl ResponseGate {
    pub fn new() -> (Self, ResponseWaiter) {
        let (watch_tx, watch_rx) = watch::channel(false);
        let sync = Arc::new((Mutex::new(false), Condvar::new()));
        (
            Self {
                watch_tx,
                sync: sync.clone(),
            },
            ResponseWaiter { watch_rx, sync },
        )
    }

    pub fn release(&self) {
        let _ = self.watch_tx.send(true);
        let (lock, cvar) = &*self.sync;
        if let Ok(mut ready) = lock.lock() {
            if !*ready {
                *ready = true;
                cvar.notify_all();
            }
        }
    }
}

impl Drop for ResponseGate {
    fn drop(&mut self) {
        self.release();
    }
}

impl ResponseWaiter {
    pub async fn wait_async(&self) {
        let mut rx = self.watch_rx.clone();
        if *rx.borrow() {
            return;
        }
        let _ = rx.wait_for(|&ready| ready).await;
    }

    pub fn wait_blocking(&self) {
        let (lock, cvar) = &*self.sync;
        if let Ok(mut ready) = lock.lock() {
            while !*ready {
                match cvar.wait(ready) {
                    Ok(guard) => ready = guard,
                    Err(_) => break,
                }
            }
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct WireRequest {
    pub id: u64,
    pub op: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WireMessage {
    Response {
        id: u64,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<WireError>,
    },
    Event {
        event: String,
        payload: Value,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct WireError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errno: Option<String>,
}

impl WireError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            errno: None,
        }
    }

    pub fn with_errno(
        code: impl Into<String>,
        message: impl Into<String>,
        errno: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            errno: Some(errno.into()),
        }
    }
}

pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("frame length out of bounds: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &WireMessage,
) -> std::io::Result<()> {
    let encoded = serde_json::to_vec(msg)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    if encoded.len() > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("outgoing frame exceeds max size: {}", encoded.len()),
        ));
    }
    let len_bytes = (encoded.len() as u32).to_be_bytes();
    writer.write_all(&len_bytes).await?;
    writer.write_all(&encoded).await?;
    writer.flush().await
}

/// Constant-time token comparison to avoid timing side-channels on TCP endpoints.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
