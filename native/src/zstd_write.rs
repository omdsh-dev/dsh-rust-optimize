//! Hot-write Zstandard frame compression, atomic-rollback multi-frame JSONL
//! appends, and batch SQLite event-row payload encoding powered by a
//! thread-local reusable `zstd_safe::CCtx<'static>`.
//!
//! Reusing one `CCtx` per worker thread eliminates ~1.5 MiB per-call compressor
//! allocation/deallocation overhead and offloads synchronous Zstd compression
//! and `fsync` from both the Node.js event loop and the shared 4-thread libuv
//! pool onto the bounded Tokio blocking pool.

use std::cell::RefCell;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

const DEFAULT_ZSTD_LEVEL: i32 = 3;
const DEFAULT_ZSTD_CHECKSUM: bool = true;
const DEFAULT_SQLITE_MIN_LENGTH: usize = 1024;
const EVENT_CODEC_JSON: u32 = 0;
const EVENT_CODEC_ZSTD: u32 = 1;

struct ReusableCCtx {
    cctx: zstd_safe::CCtx<'static>,
    level: Option<i32>,
    checksum: Option<bool>,
}

impl ReusableCCtx {
    fn new() -> Self {
        Self {
            cctx: zstd_safe::CCtx::create(),
            level: None,
            checksum: None,
        }
    }

    fn compress_frame(
        &mut self,
        input: &[u8],
        level: i32,
        checksum: bool,
    ) -> Result<Vec<u8>, String> {
        if self
            .cctx
            .reset(zstd_safe::ResetDirective::SessionOnly)
            .is_err()
        {
            self.cctx
                .reset(zstd_safe::ResetDirective::SessionAndParameters)
                .map_err(|code| {
                    format!(
                        "zstd cctx reset failed: {}",
                        zstd_safe::get_error_name(code)
                    )
                })?;
            self.level = None;
            self.checksum = None;
        }

        if self.level != Some(level) {
            self.cctx
                .set_parameter(zstd_safe::CParameter::CompressionLevel(level))
                .map_err(|code| {
                    format!(
                        "zstd invalid compression level {level}: {}",
                        zstd_safe::get_error_name(code)
                    )
                })?;
            self.level = Some(level);
        }

        if self.checksum != Some(checksum) {
            self.cctx
                .set_parameter(zstd_safe::CParameter::ChecksumFlag(checksum))
                .map_err(|code| {
                    format!(
                        "zstd set checksum flag failed: {}",
                        zstd_safe::get_error_name(code)
                    )
                })?;
            self.checksum = Some(checksum);
        }

        let bound = zstd_safe::compress_bound(input.len()).saturating_add(64);
        let mut out = Vec::with_capacity(bound);
        self.cctx.compress2(&mut out, input).map_err(|code| {
            format!("zstd compress2 failed: {}", zstd_safe::get_error_name(code))
        })?;
        Ok(out)
    }
}

thread_local! {
    static WRITE_CCTX: RefCell<ReusableCCtx> = RefCell::new(ReusableCCtx::new());
}

/// Compress `input` into a single independently decodable Zstandard frame using
/// the calling thread's reusable `CCtx`.
pub(crate) fn compress_zstd_frame_tls(
    input: &[u8],
    level: i32,
    checksum: bool,
) -> Result<Vec<u8>, String> {
    WRITE_CCTX.with(|cell| {
        let mut ctx = cell.borrow_mut();
        ctx.compress_frame(input, level, checksum)
    })
}

fn rollback_file_len(path: &Path, before_len: u64) -> io::Result<()> {
    let rb = OpenOptions::new().write(true).open(path)?;
    rb.set_len(before_len)?;
    rb.sync_all()
}

fn append_frame_with_io<F>(path: &Path, frame: &[u8], write_and_sync: F) -> Result<u64, String>
where
    F: FnOnce(&mut File, &[u8]) -> io::Result<()>,
{
    let mut file = OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(|err| format!("failed to open \"{}\" for append: {err}", path.display()))?;

    let before_len = file
        .metadata()
        .map_err(|err| format!("failed to stat \"{}\": {err}", path.display()))?
        .len();

    let write_res = write_and_sync(&mut file, frame);
    drop(file);

    if let Err(io_err) = write_res {
        if let Err(rb_err) = rollback_file_len(path, before_len) {
            return Err(format!(
                "failed to append zstd frame to \"{}\": {io_err}; rollback to {before_len} bytes also failed: {rb_err}",
                path.display()
            ));
        }
        return Err(format!(
            "failed to append zstd frame to \"{}\": {io_err}",
            path.display()
        ));
    }

    Ok(before_len.saturating_add(frame.len() as u64))
}

fn append_zstd_frame_to_path(
    path: &Path,
    utf8_bytes: &[u8],
    level: i32,
    checksum: bool,
) -> Result<u64, String> {
    let frame = compress_zstd_frame_tls(utf8_bytes, level, checksum)?;
    append_frame_with_io(path, &frame, |file, bytes| {
        file.write_all(bytes)?;
        file.sync_all()
    })
}

#[napi(object)]
pub struct NativeEncodedSqliteRow {
    pub codec: u32,
    pub text: Option<String>,
    pub blob: Option<Buffer>,
}

#[derive(Debug, PartialEq, Eq)]
enum EncodedSqlitePayload {
    Json(String),
    Zstd(Vec<u8>),
}

fn encode_sqlite_payload_bytes(
    text: String,
    min_length: usize,
    level: i32,
) -> Result<EncodedSqlitePayload, String> {
    let raw_len = text.len();
    if raw_len >= min_length {
        let compressed = compress_zstd_frame_tls(text.as_bytes(), level, true)?;
        if compressed.len() < raw_len {
            return Ok(EncodedSqlitePayload::Zstd(compressed));
        }
    }
    Ok(EncodedSqlitePayload::Json(text))
}

/// Synchronously compress `bytes` into a standalone Zstandard frame using the
/// thread-local reusable `CCtx`. Defaults to `level = 3`, `checksum = true`.
#[napi]
pub fn native_compress_zstd_frame_sync(
    bytes: Buffer,
    level: Option<i32>,
    checksum: Option<bool>,
) -> napi::Result<Buffer> {
    let lvl = level.unwrap_or(DEFAULT_ZSTD_LEVEL);
    let csum = checksum.unwrap_or(DEFAULT_ZSTD_CHECKSUM);
    let frame =
        compress_zstd_frame_tls(bytes.as_ref(), lvl, csum).map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(frame))
}

/// Asynchronously compress `bytes` into a standalone Zstandard frame on the
/// bounded Tokio blocking pool using a thread-local reusable `CCtx`. Defaults
/// to `level = 3`, `checksum = true`.
#[napi]
pub async fn native_compress_zstd_frame_async(
    bytes: Buffer,
    level: Option<i32>,
    checksum: Option<bool>,
) -> napi::Result<Buffer> {
    let lvl = level.unwrap_or(DEFAULT_ZSTD_LEVEL);
    let csum = checksum.unwrap_or(DEFAULT_ZSTD_CHECKSUM);
    let owned = bytes.as_ref().to_vec();
    let frame =
        napi::tokio::task::spawn_blocking(move || compress_zstd_frame_tls(&owned, lvl, csum))
            .await
            .map_err(|err| {
                napi::Error::from_reason(format!(
                    "native_compress_zstd_frame_async join error: {err}"
                ))
            })?
            .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(frame))
}

/// Compress `utf8_bytes` into a standalone checksummed Zstandard frame and
/// durably append + `fsync` it onto an already-materialized `.jsonl.zstd` file
/// off the Node.js event loop. On any write or sync error, truncates the file
/// back to its pre-append length and calls `sync_all()` before returning the
/// error. Returns the new total file byte length.
#[napi]
pub async fn native_append_zstd_frame_async(
    path: String,
    utf8_bytes: Buffer,
    level: Option<i32>,
    checksum: Option<bool>,
) -> napi::Result<f64> {
    let lvl = level.unwrap_or(DEFAULT_ZSTD_LEVEL);
    let csum = checksum.unwrap_or(DEFAULT_ZSTD_CHECKSUM);
    let owned = utf8_bytes.as_ref().to_vec();
    let new_len = napi::tokio::task::spawn_blocking(move || {
        append_zstd_frame_to_path(Path::new(&path), &owned, lvl, csum)
    })
    .await
    .map_err(|err| {
        napi::Error::from_reason(format!("native_append_zstd_frame_async join error: {err}"))
    })?
    .map_err(napi::Error::from_reason)?;
    Ok(new_len as f64)
}

/// Synchronously batch-encode SQLite event `data` JSON strings using the
/// thread-local reusable `CCtx` (default `min_length = 1024`, `level = 3`,
/// `checksum = true`). Compresses a payload iff `text.len() >= min_length` AND
/// `compressed.len() < text.len()`, matching `session-persistence-sqlite`.
#[napi]
pub fn native_encode_sqlite_payloads_sync(
    json_texts: Vec<String>,
    min_length: Option<u32>,
    level: Option<i32>,
) -> napi::Result<Vec<NativeEncodedSqliteRow>> {
    let min_len = min_length.map_or(DEFAULT_SQLITE_MIN_LENGTH, |v| v as usize);
    let lvl = level.unwrap_or(DEFAULT_ZSTD_LEVEL);
    let mut out = Vec::with_capacity(json_texts.len());
    for text in json_texts {
        let row = match encode_sqlite_payload_bytes(text, min_len, lvl)
            .map_err(napi::Error::from_reason)?
        {
            EncodedSqlitePayload::Json(kept_text) => NativeEncodedSqliteRow {
                codec: EVENT_CODEC_JSON,
                text: Some(kept_text),
                blob: None,
            },
            EncodedSqlitePayload::Zstd(blob) => NativeEncodedSqliteRow {
                codec: EVENT_CODEC_ZSTD,
                text: None,
                blob: Some(Buffer::from(blob)),
            },
        };
        out.push(row);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_file_path(label: &str) -> PathBuf {
        let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        std::env::temp_dir().join(format!("dsh-ropt-zstd-write-{label}-{pid}-{n}.jsonl.zstd"))
    }

    fn decompress_single_frame(frame: &[u8]) -> Result<Vec<u8>, String> {
        let content_size = zstd_safe::get_frame_content_size(frame)
            .map_err(|_| "invalid frame header".to_owned())?
            .ok_or_else(|| "missing content size".to_owned())?;
        let capacity =
            usize::try_from(content_size).map_err(|_| "content size overflow".to_owned())?;
        let mut out = Vec::with_capacity(capacity);
        let mut dctx = zstd_safe::DCtx::create();
        dctx.decompress(&mut out, frame)
            .map_err(|code| zstd_safe::get_error_name(code).to_owned())?;
        Ok(out)
    }

    fn decompress_concatenated_frames(raw: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        let mut frames = Vec::new();
        let mut offset = 0usize;
        while offset < raw.len() {
            let rest = &raw[offset..];
            let frame_len = zstd_safe::find_frame_compressed_size(rest)
                .map_err(|code| zstd_safe::get_error_name(code).to_owned())?;
            let plain = decompress_single_frame(&rest[..frame_len])?;
            frames.push(plain);
            offset = offset
                .checked_add(frame_len)
                .ok_or_else(|| "frame offset overflow".to_owned())?;
        }
        Ok(frames)
    }

    #[test]
    fn roundtrip_and_checksum_flag_verification() {
        let payload = br#"{"seq":0,"type":"user/message","data":{"text":"hello world repeated repeated repeated"}}"#;
        let with_csum = compress_zstd_frame_tls(payload, 3, true);
        assert!(with_csum.is_ok());
        let Ok(mut frame_with_csum) = with_csum else {
            return;
        };

        // Zstd magic (little-endian 0xFD2FB528) and Content_Checksum_flag bit (0x04) in descriptor byte.
        assert!(frame_with_csum.len() >= 9);
        assert_eq!(&frame_with_csum[..4], &[0x28, 0xB5, 0x2F, 0xFD]);
        assert_ne!(frame_with_csum[4] & 0x04, 0);

        let decoded = decompress_single_frame(&frame_with_csum);
        assert_eq!(decoded.as_deref(), Ok(payload.as_slice()));

        // Flipping a bit in the trailing 4-byte xxHash64 checksum must fail decompression.
        if let Some(last) = frame_with_csum.last_mut() {
            *last ^= 0x01;
        }
        assert!(decompress_single_frame(&frame_with_csum).is_err());

        // Checksum disabled clears the Content_Checksum_flag bit and still round-trips cleanly.
        let without_csum = compress_zstd_frame_tls(payload, 1, false);
        assert!(without_csum.is_ok());
        let Ok(frame_without_csum) = without_csum else {
            return;
        };
        assert_eq!(frame_without_csum[4] & 0x04, 0);
        let decoded_no_csum = decompress_single_frame(&frame_without_csum);
        assert_eq!(decoded_no_csum.as_deref(), Ok(payload.as_slice()));

        // Empty payload round-trips with checksum intact.
        let empty_frame = compress_zstd_frame_tls(b"", 3, true);
        assert!(empty_frame.is_ok());
        let Ok(empty_bytes) = empty_frame else {
            return;
        };
        assert_ne!(empty_bytes[4] & 0x04, 0);
        assert_eq!(
            decompress_single_frame(&empty_bytes).as_deref(),
            Ok(&b""[..])
        );
    }

    #[test]
    fn multi_frame_append_concatenation_and_nonexistent_path_rejection() {
        let missing = temp_file_path("missing");
        let _ = fs::remove_file(&missing);
        let err = append_zstd_frame_to_path(&missing, b"{\"seq\":0}\n", 3, true);
        assert!(err.is_err());
        assert!(!missing.exists());

        let path = temp_file_path("concat");
        let header = br#"{"type":"session","version":4,"id":"s1"}
"#;
        let header_frame = compress_zstd_frame_tls(header, 3, true);
        assert!(header_frame.is_ok());
        let Ok(header_bytes) = header_frame else {
            return;
        };
        assert!(fs::write(&path, &header_bytes).is_ok());

        let batch1 = br#"{"seq":0,"type":"user/message"}
{"seq":1,"type":"assistant/message"}
"#;
        let batch2 = br#"{"seq":2,"type":"turn/end"}
"#;

        let size1 = append_zstd_frame_to_path(&path, batch1, 3, true);
        assert!(size1.is_ok());
        let size2 = append_zstd_frame_to_path(&path, batch2, 3, true);
        assert!(size2.is_ok());

        let raw = fs::read(&path);
        let _ = fs::remove_file(&path);
        assert!(raw.is_ok());
        let Ok(file_bytes) = raw else {
            return;
        };
        assert_eq!(size2, Ok(file_bytes.len() as u64));

        let decoded_frames = decompress_concatenated_frames(&file_bytes);
        assert!(decoded_frames.is_ok());
        let Ok(frames) = decoded_frames else {
            return;
        };
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0].as_slice(), header);
        assert_eq!(frames[1].as_slice(), batch1);
        assert_eq!(frames[2].as_slice(), batch2);
    }

    #[test]
    fn rollback_restores_exact_length_after_simulated_partial_write_error() {
        let path = temp_file_path("rollback");
        let initial_frame = compress_zstd_frame_tls(b"{\"type\":\"session\"}\n", 3, true);
        assert!(initial_frame.is_ok());
        let Ok(initial_bytes) = initial_frame else {
            return;
        };
        assert!(fs::write(&path, &initial_bytes).is_ok());

        let new_frame = compress_zstd_frame_tls(b"{\"seq\":0,\"data\":\"payload\"}\n", 3, true);
        assert!(new_frame.is_ok());
        let Ok(frame_bytes) = new_frame else {
            return;
        };

        // Simulate a partial write followed by an I/O failure (e.g., ENOSPC / EIO on sync).
        let res = append_frame_with_io(&path, &frame_bytes, |file, bytes| {
            let half = (bytes.len() / 2).max(1);
            file.write_all(&bytes[..half])?;
            Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "simulated disk full",
            ))
        });
        assert!(res.is_err());

        let after = fs::read(&path);
        let _ = fs::remove_file(&path);
        assert!(after.is_ok());
        let Ok(after_bytes) = after else {
            return;
        };
        assert_eq!(after_bytes, initial_bytes);
    }

    #[test]
    fn sqlite_payload_encoding_thresholds_and_incompressibility() {
        // Below 1024 bytes -> stays JSON text (codec = 0).
        let short = r#"{"text":"short"}"#.to_owned();
        let short_res = encode_sqlite_payload_bytes(short.clone(), DEFAULT_SQLITE_MIN_LENGTH, 3);
        assert_eq!(short_res, Ok(EncodedSqlitePayload::Json(short)));

        // >= 1024 bytes and compressible -> codec = 1 with valid checksummed Zstd frame.
        let large_compressible = format!(r#"{{"body":"{}"}}"#, "abcdef0123456789".repeat(128));
        assert!(large_compressible.len() >= DEFAULT_SQLITE_MIN_LENGTH);
        let comp_res =
            encode_sqlite_payload_bytes(large_compressible.clone(), DEFAULT_SQLITE_MIN_LENGTH, 3);
        assert!(matches!(comp_res, Ok(EncodedSqlitePayload::Zstd(_))));
        if let Ok(EncodedSqlitePayload::Zstd(blob)) = comp_res {
            assert!(blob.len() < large_compressible.len());
            assert_ne!(blob[4] & 0x04, 0);
            let plain = decompress_single_frame(&blob);
            assert_eq!(plain.as_deref(), Ok(large_compressible.as_bytes()));
        }

        // >= 1024 bytes but high-entropy multi-width UTF-8 (flat histogram across ~200 byte values)
        // that Zstd cannot shrink smaller than UTF-8 -> stays JSON text (codec = 0).
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut noisy = String::with_capacity(1400);
        while noisy.len() < 1100 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let pick = (state & 0xFF) as u32;
            let ch = if pick < 120 {
                // Printable ASCII excluding '"' and '\\'
                let c = 0x20 + (pick % 93);
                let byte = if c == b'"' as u32 || c == b'\\' as u32 {
                    b'~' as u32
                } else {
                    c
                };
                char::from_u32(byte).unwrap_or('x')
            } else if pick < 200 {
                // 2-byte UTF-8 across U+0080..=U+07FF (covers lead bytes 0xC2..0xDF & 0x80..0xBF)
                let cp = 0x0080 + ((state >> 8) as u32 % (0x07FF - 0x0080));
                char::from_u32(cp).unwrap_or('é')
            } else if pick < 240 {
                // 3-byte UTF-8 across U+1000..=U+CFFF (covers lead bytes 0xE1..0xEC)
                let cp = 0x1000 + ((state >> 8) as u32 % (0xCFFF - 0x1000));
                char::from_u32(cp).unwrap_or('中')
            } else {
                // 4-byte UTF-8 across U+10000..=U+10FFFF (covers lead bytes 0xF0..0xF4)
                let cp = 0x1_0000 + ((state >> 8) as u32 % (0x10_FFFF - 0x1_0000));
                char::from_u32(cp).unwrap_or('😀')
            };
            noisy.push(ch);
        }
        let noisy_json = format!(r#"{{"blob":"{noisy}"}}"#);
        assert!(noisy_json.len() >= DEFAULT_SQLITE_MIN_LENGTH);
        let noisy_res =
            encode_sqlite_payload_bytes(noisy_json.clone(), DEFAULT_SQLITE_MIN_LENGTH, 3);
        assert_eq!(noisy_res, Ok(EncodedSqlitePayload::Json(noisy_json)));
    }
}
