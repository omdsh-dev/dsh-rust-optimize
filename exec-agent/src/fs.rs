use crate::protocol::WireError;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const READ_NUL_SAMPLE_BYTES: usize = 8192;
const CRLF_SAMPLE_CHARS: usize = 4096;
static STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Serialize)]
pub struct FsInfoOut {
    pub version: String,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub size: u64,
    pub mode: u32,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind")]
enum WriteIntent {
    #[serde(rename = "createIfAbsent")]
    CreateIfAbsent,
    #[serde(rename = "replaceIfVersion")]
    ReplaceIfVersion { version: String },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditRequest {
    old_string: String,
    new_string: String,
    replace_all: bool,
}

pub fn handle_fs_op(op: &str, params: Value) -> Result<Value, WireError> {
    match op {
        "fs.resolve" => op_resolve(params),
        "fs.stat" => op_stat(params),
        "fs.lstat" => op_lstat(params),
        "fs.list" => op_list(params),
        "fs.read" => op_read(params),
        "fs.readRegular" => op_read_regular(params),
        "fs.bytes" => op_bytes(params),
        "fs.readRange" => op_read_range(params),
        "fs.write" => op_write(params),
        "fs.edit" => op_edit(params),
        "fs.load" => op_load(params),
        "fs.store" => op_store(params),
        "fs.delete" => op_delete(params),
        "fs.move" => op_move(params),
        _ => Err(WireError::new("FS_IO_ERROR", format!("unknown fs op: {op}"))),
    }
}

fn req_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, WireError> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .ok_or_else(|| WireError::new("FS_IO_ERROR", format!("missing string param: {key}")))
}

fn opt_str<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params.get(key).and_then(|v| v.as_str())
}

fn map_io_err(operation: &str, display: &str, err: std::io::Error) -> WireError {
    let raw = err.raw_os_error();
    let failure = format!("cannot {operation} \"{display}\"");
    match raw {
        Some(libc::ENOENT) | Some(libc::ENOTDIR) => {
            WireError::with_errno("FS_NOT_FOUND", format!("{failure}: not found"), "ENOENT")
        }
        Some(libc::EACCES) | Some(libc::EPERM) => WireError::with_errno(
            "FS_PERMISSION_DENIED",
            format!("{failure}: permission denied"),
            "EACCES",
        ),
        Some(libc::EISDIR) => WireError::with_errno(
            "FS_NOT_REGULAR_FILE",
            format!("{failure}: not a regular file"),
            "EISDIR",
        ),
        Some(libc::EEXIST) => {
            WireError::with_errno("FS_ALREADY_EXISTS", format!("{failure}: already exists"), "EEXIST")
        }
        _ => WireError::new("FS_IO_ERROR", format!("{failure}: {err}")),
    }
}

fn is_absent_err(err: &std::io::Error) -> bool {
    matches!(err.raw_os_error(), Some(libc::ENOENT) | Some(libc::ENOTDIR))
}

fn metadata_to_info(meta: &Metadata, is_lstat: bool) -> FsInfoOut {
    let ft = meta.file_type();
    let kind = if is_lstat && ft.is_symlink() {
        "symlink"
    } else if ft.is_file() {
        "file"
    } else if ft.is_dir() {
        "directory"
    } else {
        "other"
    };
    let version = format!(
        "{}:{}:{}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        meta.size(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime_nsec()
    );
    FsInfoOut {
        version,
        kind,
        size: meta.size(),
        mode: meta.mode() & 0o7777,
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(Component::RootDir.as_os_str());
                }
            }
            Component::Normal(c) => out.push(c),
        }
    }
    if out.as_os_str().is_empty() {
        out.push("/");
    }
    out
}

fn resolve_abs(raw: &str, cwd: Option<&str>) -> Result<PathBuf, WireError> {
    let p = Path::new(raw);
    if p.is_absolute() {
        return Ok(normalize_lexical(p));
    }
    let base = match cwd {
        Some(c) if !c.is_empty() => PathBuf::from(c),
        _ => std::env::current_dir()
            .map_err(|e| WireError::new("FS_IO_ERROR", format!("cannot read cwd: {e}")))?,
    };
    Ok(normalize_lexical(&base.join(p)))
}

/// Resolve symlinks on the deepest existing ancestor, appending any non-existent suffix.
fn realpath_with_missing_tail(abs: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(abs) {
        return canon;
    }
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.to_path_buf();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        if !cur.pop() {
            break;
        }
        if let Ok(mut canon) = fs::canonicalize(&cur) {
            for seg in tail.into_iter().rev() {
                canon.push(seg);
            }
            return canon;
        }
    }
    abs.to_path_buf()
}

fn op_resolve(params: Value) -> Result<Value, WireError> {
    let raw = req_str(&params, "path")?;
    let cwd = opt_str(&params, "cwd");
    let display = resolve_abs(raw, cwd)?;
    let real = realpath_with_missing_tail(&display);
    Ok(json!({
        "display": display.to_string_lossy(),
        "real": real.to_string_lossy(),
    }))
}

fn op_stat(params: Value) -> Result<Value, WireError> {
    let path = req_str(&params, "path")?;
    match fs::metadata(path) {
        Ok(meta) => serde_json::to_value(metadata_to_info(&meta, false))
            .map_err(|e| WireError::new("FS_IO_ERROR", e.to_string())),
        Err(e) if is_absent_err(&e) => Ok(Value::Null),
        Err(e) => Err(map_io_err("stat", path, e)),
    }
}

fn op_lstat(params: Value) -> Result<Value, WireError> {
    let raw = req_str(&params, "path")?;
    let cwd = opt_str(&params, "cwd");
    let abs = resolve_abs(raw, cwd)?;
    match fs::symlink_metadata(&abs) {
        Ok(meta) => serde_json::to_value(metadata_to_info(&meta, true))
            .map_err(|e| WireError::new("FS_IO_ERROR", e.to_string())),
        Err(e) if is_absent_err(&e) => Ok(Value::Null),
        Err(e) => Err(map_io_err("lstat", &abs.to_string_lossy(), e)),
    }
}

fn op_list(params: Value) -> Result<Value, WireError> {
    let path = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let meta = fs::metadata(path).map_err(|e| map_io_err("list", display, e))?;
    if !meta.is_dir() {
        return Err(WireError::new(
            "FS_NOT_DIRECTORY",
            format!("cannot list \"{display}\": not a directory"),
        ));
    }
    let read_dir = fs::read_dir(path).map_err(|e| map_io_err("list", display, e))?;
    let mut names: Vec<String> = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|e| map_io_err("list", display, e))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort();

    let display_base = Path::new(display);
    let real_base = Path::new(path);
    let mut rows = Vec::with_capacity(names.len());
    for name in names {
        let child_display = display_base.join(&name);
        let child_real_candidate = real_base.join(&name);
        let child_real = realpath_with_missing_tail(&child_real_candidate);
        let info = match fs::metadata(&child_real) {
            Ok(m) => Some(metadata_to_info(&m, false)),
            Err(e) if is_absent_err(&e) => None,
            Err(_) => None,
        };
        rows.push(json!({
            "name": name,
            "display": child_display.to_string_lossy(),
            "real": child_real.to_string_lossy(),
            "info": info,
        }));
    }
    Ok(Value::Array(rows))
}

fn decode_utf8_text(bytes: &[u8], display: &str, full_nul_scan: bool) -> Result<String, WireError> {
    let sample = if full_nul_scan {
        bytes
    } else {
        &bytes[..bytes.len().min(READ_NUL_SAMPLE_BYTES)]
    };
    if sample.contains(&0u8) {
        return Err(WireError::new(
            "FS_NOT_TEXT",
            format!("cannot read \"{display}\": binary file (NUL byte detected)"),
        ));
    }
    std::str::from_utf8(bytes)
        .map(|s| s.to_owned())
        .map_err(|_| {
            WireError::new(
                "FS_NOT_TEXT",
                format!("cannot read \"{display}\": invalid UTF-8 text"),
            )
        })
}

fn read_regular_bytes(path: &str, display: &str, max_bytes: Option<u64>) -> Result<Vec<u8>, WireError> {
    let meta = fs::metadata(path).map_err(|e| map_io_err("read", display, e))?;
    if !meta.is_file() {
        return Err(WireError::new(
            "FS_NOT_REGULAR_FILE",
            format!("cannot read \"{display}\": not a regular file"),
        ));
    }
    if let Some(cap) = max_bytes {
        if meta.len() > cap {
            return Err(WireError::new(
                "FS_TOO_LARGE",
                format!("cannot read \"{display}\": exceeds {cap} byte limit"),
            ));
        }
    }
    let mut f = File::open(path).map_err(|e| map_io_err("read", display, e))?;
    let mut buf = Vec::with_capacity(meta.len().min(1024 * 1024) as usize);
    if let Some(cap) = max_bytes {
        let mut limited = f.take(cap.saturating_add(1));
        limited
            .read_to_end(&mut buf)
            .map_err(|e| map_io_err("read", display, e))?;
        if (buf.len() as u64) > cap {
            return Err(WireError::new(
                "FS_TOO_LARGE",
                format!("cannot read \"{display}\": exceeds {cap} byte limit"),
            ));
        }
    } else {
        f.read_to_end(&mut buf)
            .map_err(|e| map_io_err("read", display, e))?;
    }
    Ok(buf)
}

fn op_read(params: Value) -> Result<Value, WireError> {
    let path = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let bytes = read_regular_bytes(path, display, None)?;
    let text = decode_utf8_text(&bytes, display, false)?;
    Ok(Value::String(text))
}

fn op_read_regular(params: Value) -> Result<Value, WireError> {
    let raw = req_str(&params, "path")?;
    let cwd = opt_str(&params, "cwd");
    let stream_min_size = params.get("streamMinSize").and_then(|v| v.as_u64());
    let display_path = resolve_abs(raw, cwd)?;
    let real_path = realpath_with_missing_tail(&display_path);
    let display = display_path.to_string_lossy().into_owned();
    let real = real_path.to_string_lossy().into_owned();

    let meta = match fs::metadata(&real_path) {
        Ok(m) => m,
        Err(e) if is_absent_err(&e) => {
            return Ok(json!({ "status": "absent", "display": display, "real": real }));
        }
        Err(e) => return Err(map_io_err("read", &display, e)),
    };
    let info = metadata_to_info(&meta, false);
    if !meta.is_file() {
        return Ok(json!({
            "status": "not-file",
            "display": display,
            "real": real,
            "info": info,
        }));
    }
    if let Some(min_sz) = stream_min_size {
        if meta.len() >= min_sz {
            return Ok(json!({
                "status": "stream",
                "display": display,
                "real": real,
                "info": info,
            }));
        }
    }
    let bytes = read_regular_bytes(&real, &display, None)?;
    let content = decode_utf8_text(&bytes, &display, false)?;
    Ok(json!({
        "status": "file",
        "display": display,
        "real": real,
        "info": info,
        "content": content,
    }))
}

fn op_bytes(params: Value) -> Result<Value, WireError> {
    let path = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let max_bytes = params
        .get("maxBytes")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| WireError::new("FS_IO_ERROR", "missing maxBytes"))?;
    let bytes = read_regular_bytes(path, display, Some(max_bytes))?;
    Ok(json!({ "dataB64": B64.encode(&bytes) }))
}

fn op_read_range(params: Value) -> Result<Value, WireError> {
    let path = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let offset = params.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
    let length = params.get("length").and_then(|v| v.as_u64()).unwrap_or(0);
    let meta = fs::metadata(path).map_err(|e| map_io_err("read", display, e))?;
    if !meta.is_file() {
        return Err(WireError::new(
            "FS_NOT_REGULAR_FILE",
            format!("cannot read \"{display}\": not a regular file"),
        ));
    }
    if length == 0 || offset >= meta.len() {
        return Ok(json!({ "dataB64": "" }));
    }
    let mut f = File::open(path).map_err(|e| map_io_err("read", display, e))?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|e| map_io_err("read", display, e))?;
    let to_read = length.min(meta.len() - offset) as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = f
            .read(&mut buf[read_total..])
            .map_err(|e| map_io_err("read", display, e))?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(json!({ "dataB64": B64.encode(&buf) }))
}

fn detect_crlf(text: &str) -> bool {
    let mut crlf = 0usize;
    let mut lone_lf = 0usize;
    let mut prev_cr = false;
    for (idx, ch) in text.chars().enumerate() {
        if idx >= CRLF_SAMPLE_CHARS {
            break;
        }
        if ch == '\n' {
            if prev_cr {
                crlf += 1;
            } else {
                lone_lf += 1;
            }
            prev_cr = false;
        } else {
            prev_cr = ch == '\r';
        }
    }
    crlf > lone_lf
}

fn normalize_lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn apply_line_ending(lf_text: &str, crlf: bool) -> String {
    if crlf {
        lf_text.replace('\n', "\r\n")
    } else {
        lf_text.to_owned()
    }
}

fn capture_text_basis(path: &Path, display: &str, basis_max_bytes: u64) -> Option<String> {
    if basis_max_bytes == 0 {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() >= basis_max_bytes {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if bytes.contains(&0u8) {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let lf = normalize_lf(text);
    if (lf.len() as u64) >= basis_max_bytes {
        return None;
    }
    let _ = display;
    Some(lf)
}

fn publish_atomic(
    target: &Path,
    display: &str,
    data: &[u8],
    existing_mode: Option<u32>,
    create_only: bool,
) -> Result<FsInfoOut, WireError> {
    let parent = target.parent().ok_or_else(|| {
        WireError::new("FS_IO_ERROR", format!("cannot write \"{display}\": no parent directory"))
    })?;
    fs::create_dir_all(parent).map_err(|e| map_io_err("write", display, e))?;
    let base = target
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_owned());
    let seq = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let stage_dir = parent.join(format!(".{base}.{}.{seq}.tmpdir", std::process::id()));
    fs::create_dir(&stage_dir).map_err(|e| map_io_err("write", display, e))?;
    let _ = fs::set_permissions(&stage_dir, fs::Permissions::from_mode(0o700));
    let stage_file = stage_dir.join(format!("{base}.tmp"));

    let res = (|| -> Result<FsInfoOut, WireError> {
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&stage_file)
            .map_err(|e| map_io_err("write", display, e))?;
        f.write_all(data)
            .map_err(|e| map_io_err("write", display, e))?;
        f.sync_all().map_err(|e| map_io_err("write", display, e))?;
        drop(f);
        if let Some(mode) = existing_mode {
            let _ = fs::set_permissions(&stage_file, fs::Permissions::from_mode(mode & 0o7777));
        } else {
            let _ = fs::set_permissions(&stage_file, fs::Permissions::from_mode(0o644));
        }
        if create_only {
            fs::hard_link(&stage_file, target).map_err(|e| {
                if e.raw_os_error() == Some(libc::EEXIST) {
                    WireError::new(
                        "FS_NOT_OBSERVED",
                        format!("cannot write \"{display}\": file already exists"),
                    )
                } else {
                    map_io_err("write", display, e)
                }
            })?;
            let _ = fs::remove_file(&stage_file);
        } else {
            fs::rename(&stage_file, target).map_err(|e| map_io_err("write", display, e))?;
        }
        let meta = fs::metadata(target).map_err(|e| map_io_err("write", display, e))?;
        Ok(metadata_to_info(&meta, false))
    })();

    let _ = fs::remove_dir_all(&stage_dir);
    res
}

fn check_write_intent(
    path: &Path,
    display: &str,
    expected: Option<&WriteIntent>,
) -> Result<Option<FsInfoOut>, WireError> {
    let existing = match fs::metadata(path) {
        Ok(m) => {
            if !m.is_file() {
                return Err(WireError::new(
                    "FS_NOT_REGULAR_FILE",
                    format!("cannot write \"{display}\": not a regular file"),
                ));
            }
            Some(metadata_to_info(&m, false))
        }
        Err(e) if is_absent_err(&e) => None,
        Err(e) => return Err(map_io_err("write", display, e)),
    };

    match expected {
        None => Ok(existing),
        Some(WriteIntent::CreateIfAbsent) => {
            if existing.is_some() {
                return Err(WireError::new(
                    "FS_NOT_OBSERVED",
                    format!("cannot write \"{display}\": target already exists"),
                ));
            }
            Ok(None)
        }
        Some(WriteIntent::ReplaceIfVersion { version }) => match &existing {
            Some(info) if info.version == *version => Ok(existing),
            _ => Err(WireError::new(
                "FS_STALE_VERSION",
                format!("cannot write \"{display}\": target changed since last observation"),
            )),
        },
    }
}

fn op_write(params: Value) -> Result<Value, WireError> {
    let path_str = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let basis_max_bytes = params
        .get("basisMaxBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let expected: Option<WriteIntent> = match params.get("expected") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| WireError::new("FS_IO_ERROR", format!("invalid expected: {e}")))?,
        ),
        _ => None,
    };

    let data: Vec<u8> = if let Some(b64) = params.get("contentB64").and_then(|v| v.as_str()) {
        B64.decode(b64)
            .map_err(|e| WireError::new("FS_IO_ERROR", format!("invalid contentB64: {e}")))?
    } else if let Some(text) = params.get("content").and_then(|v| v.as_str()) {
        text.as_bytes().to_vec()
    } else {
        return Err(WireError::new("FS_IO_ERROR", "missing content or contentB64"));
    };

    let path = Path::new(path_str);
    let existing = check_write_intent(path, display, expected.as_ref())?;
    let operation = if existing.is_some() { "update" } else { "create" };
    let before = if existing.is_some() {
        capture_text_basis(path, display, basis_max_bytes)
    } else {
        None
    };
    let create_only = matches!(expected, Some(WriteIntent::CreateIfAbsent));
    let published = publish_atomic(
        path,
        display,
        &data,
        existing.as_ref().map(|i| i.mode),
        create_only,
    )?;

    Ok(json!({
        "operation": operation,
        "version": published.version,
        "before": before,
    }))
}

fn load_regular_text_checked(
    path: &Path,
    display: &str,
    verb: &str,
    expected_version: Option<&str>,
) -> Result<(String, bool, FsInfoOut), WireError> {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if is_absent_err(&e) => {
            if expected_version.is_some() {
                return Err(WireError::new(
                    "FS_STALE_VERSION",
                    format!("cannot {verb} \"{display}\": file no longer exists"),
                ));
            }
            return Err(WireError::new(
                "FS_NOT_FOUND",
                format!("cannot {verb} \"{display}\": not found"),
            ));
        }
        Err(e) => return Err(map_io_err(verb, display, e)),
    };
    if !meta.is_file() {
        return Err(WireError::new(
            "FS_NOT_REGULAR_FILE",
            format!("cannot {verb} \"{display}\": not a regular file"),
        ));
    }
    let info = metadata_to_info(&meta, false);
    if let Some(exp) = expected_version {
        if info.version != exp {
            return Err(WireError::new(
                "FS_STALE_VERSION",
                format!("cannot {verb} \"{display}\": file changed since last read"),
            ));
        }
    }
    let bytes = fs::read(path).map_err(|e| map_io_err(verb, display, e))?;
    let raw = decode_utf8_text(&bytes, display, true)?;
    let crlf = detect_crlf(&raw);
    let content = normalize_lf(&raw);
    Ok((content, crlf, info))
}

fn op_edit(params: Value) -> Result<Value, WireError> {
    let path_str = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let expected = opt_str(&params, "expected");
    let edit: EditRequest = serde_json::from_value(
        params
            .get("edit")
            .cloned()
            .ok_or_else(|| WireError::new("FS_IO_ERROR", "missing edit"))?,
    )
    .map_err(|e| WireError::new("FS_IO_ERROR", format!("invalid edit: {e}")))?;

    let path = Path::new(path_str);
    let (before, crlf, info) = load_regular_text_checked(path, display, "edit", expected)?;
    let needle = normalize_lf(&edit.old_string);
    let repl = normalize_lf(&edit.new_string);

    if needle.is_empty() {
        return Err(WireError::new(
            "FS_EDIT_NOT_FOUND",
            format!("cannot edit \"{display}\": oldString must be non-empty"),
        ));
    }

    let matches = before.match_indices(&needle).count();
    if matches == 0 {
        return Err(WireError::new(
            "FS_EDIT_NOT_FOUND",
            format!("cannot edit \"{display}\": oldString not found"),
        ));
    }
    if !edit.replace_all && matches > 1 {
        return Err(WireError::new(
            "FS_AMBIGUOUS_EDIT",
            format!("cannot edit \"{display}\": oldString matched {matches} times"),
        ));
    }

    let after = if edit.replace_all {
        before.replace(&needle, &repl)
    } else {
        before.replacen(&needle, &repl, 1)
    };

    // Re-check freshness right before publishing.
    let current = fs::metadata(path).map_err(|e| map_io_err("edit", display, e))?;
    if metadata_to_info(&current, false).version != info.version {
        return Err(WireError::new(
            "FS_STALE_VERSION",
            format!("cannot edit \"{display}\": file changed concurrently"),
        ));
    }

    let wire_text = apply_line_ending(&after, crlf);
    let published = publish_atomic(path, display, wire_text.as_bytes(), Some(info.mode), false)?;
    Ok(json!({
        "version": published.version,
        "before": before,
        "after": after,
    }))
}

fn op_load(params: Value) -> Result<Value, WireError> {
    let path_str = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let verb = opt_str(&params, "verb").unwrap_or("read");
    let expected = opt_str(&params, "expected");

    if let Some(dest) = params.get("destination").filter(|v| !v.is_null()) {
        let dest_path = req_str(dest, "path")?;
        let dest_display = req_str(dest, "display")?;
        let dest_expected: Option<WriteIntent> = match dest.get("expected") {
            Some(v) if !v.is_null() => Some(
                serde_json::from_value(v.clone())
                    .map_err(|e| WireError::new("FS_IO_ERROR", format!("invalid destination.expected: {e}")))?,
            ),
            _ => None,
        };
        let _ = check_write_intent(Path::new(dest_path), dest_display, dest_expected.as_ref())?;
    }

    let (content, crlf, info) =
        load_regular_text_checked(Path::new(path_str), display, verb, expected)?;
    Ok(json!({
        "content": content,
        "crlf": crlf,
        "version": info.version,
    }))
}

fn op_store(params: Value) -> Result<Value, WireError> {
    let path_str = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let verb = opt_str(&params, "verb").unwrap_or("patch");
    let content = req_str(&params, "content")?;
    let crlf = params.get("crlf").and_then(|v| v.as_bool()).unwrap_or(false);
    let version = req_str(&params, "version")?;

    let path = Path::new(path_str);
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if is_absent_err(&e) => {
            return Err(WireError::new(
                "FS_STALE_VERSION",
                format!("cannot {verb} \"{display}\": file no longer exists"),
            ));
        }
        Err(e) => return Err(map_io_err(verb, display, e)),
    };
    let info = metadata_to_info(&meta, false);
    if info.version != version {
        return Err(WireError::new(
            "FS_STALE_VERSION",
            format!("cannot {verb} \"{display}\": file changed since load"),
        ));
    }
    let out = apply_line_ending(content, crlf);
    let published = publish_atomic(path, display, out.as_bytes(), Some(info.mode), false)?;
    Ok(json!({ "version": published.version }))
}

fn op_delete(params: Value) -> Result<Value, WireError> {
    let path_str = req_str(&params, "path")?;
    let display = req_str(&params, "display")?;
    let expected = opt_str(&params, "expected");
    let basis_max_bytes = params
        .get("basisMaxBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let path = Path::new(path_str);
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if is_absent_err(&e) => {
            return Err(WireError::new(
                if expected.is_some() {
                    "FS_STALE_VERSION"
                } else {
                    "FS_NOT_FOUND"
                },
                format!("cannot delete \"{display}\": not found"),
            ));
        }
        Err(e) => return Err(map_io_err("delete", display, e)),
    };
    if !meta.is_file() {
        return Err(WireError::new(
            "FS_NOT_REGULAR_FILE",
            format!("cannot delete \"{display}\": not a regular file"),
        ));
    }
    let info = metadata_to_info(&meta, false);
    if let Some(exp) = expected {
        if info.version != exp {
            return Err(WireError::new(
                "FS_STALE_VERSION",
                format!("cannot delete \"{display}\": file changed since last observation"),
            ));
        }
    }
    let before = capture_text_basis(path, display, basis_max_bytes);
    fs::remove_file(path).map_err(|e| map_io_err("delete", display, e))?;
    Ok(json!({ "before": before }))
}

fn op_move(params: Value) -> Result<Value, WireError> {
    let src_str = req_str(&params, "source")?;
    let src_display = req_str(&params, "sourceDisplay")?;
    let src_version = req_str(&params, "sourceVersion")?;
    let dst_str = req_str(&params, "destination")?;
    let dst_display = req_str(&params, "destinationDisplay")?;
    let content = req_str(&params, "content")?;
    let crlf = params.get("crlf").and_then(|v| v.as_bool()).unwrap_or(false);
    let basis_max_bytes = params
        .get("basisMaxBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let expected: Option<WriteIntent> = match params.get("expected") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| WireError::new("FS_IO_ERROR", format!("invalid expected: {e}")))?,
        ),
        _ => None,
    };

    let src_path = Path::new(src_str);
    let dst_path = Path::new(dst_str);

    let src_meta = match fs::metadata(src_path) {
        Ok(m) => m,
        Err(e) if is_absent_err(&e) => {
            return Err(WireError::new(
                "FS_STALE_VERSION",
                format!("cannot move \"{src_display}\": source no longer exists"),
            ));
        }
        Err(e) => return Err(map_io_err("move", src_display, e)),
    };
    let src_info = metadata_to_info(&src_meta, false);
    if src_info.version != src_version {
        return Err(WireError::new(
            "FS_STALE_VERSION",
            format!("cannot move \"{src_display}\": source changed since load"),
        ));
    }

    let existing_dst = check_write_intent(dst_path, dst_display, expected.as_ref())?;
    let operation = if existing_dst.is_some() {
        "update"
    } else {
        "create"
    };
    let before = if existing_dst.is_some() {
        capture_text_basis(dst_path, dst_display, basis_max_bytes)
    } else {
        None
    };

    let wire_text = apply_line_ending(content, crlf);
    let create_only = matches!(expected, Some(WriteIntent::CreateIfAbsent));
    let published = publish_atomic(
        dst_path,
        dst_display,
        wire_text.as_bytes(),
        Some(src_info.mode),
        create_only,
    )?;

    let source_failure = match fs::remove_file(src_path) {
        Ok(()) => Value::Null,
        Err(e) => {
            let we = map_io_err("delete", src_display, e);
            json!({ "code": we.code, "message": we.message })
        }
    };

    Ok(json!({
        "operation": operation,
        "version": published.version,
        "before": before,
        "sourceFailure": source_failure,
    }))
}
