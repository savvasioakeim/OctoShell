// Images in the agent feed.
//
// A tool that returns a screenshot sends it as base64 inside the event stream:
// often several MB per image, parsed by the webview only to be thrown away. This
// module takes those images out before a line is emitted, so only a small
// `{path, w, h}` part crosses IPC and lands in SQLite.
//
// Storage rules:
//   * An image that already exists on disk (the agent Read a project file) is
//     not stored again. On macOS it's cloned into the tab folder (APFS
//     copy-on-write: no disk until the source changes), so history shows what
//     the agent saw. Where cloning fails it's referenced by path, with the
//     file's mtime and length at that moment, so the feed can say when it
//     changed since. A file under a temp dir, which the OS will purge, is stored
//     from the base64 in hand instead.
//   * Only a Read this module noted can point at a file. An `octo` field the
//     agent wrote itself is taken out before anything else looks at the line.
//   * Anything else is written once per tab under the app data dir, losslessly
//     and as small as it gets, named by the hash of its bytes so a repeat image
//     reuses the file.
//   * Files go with their tab or with the history rows that point at them. The
//     frontend decides when (it owns the blocks) and calls `delete_tab_images`.
//
// The webview can't load these files itself (the asset protocol is off), so
// `read_image` hands back the raw bytes after checking the path stays inside
// the folders the caller is allowed to show.

use std::collections::HashMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

/// The biggest image we keep or read. A full-screen 5K PNG is well under it.
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// Extensions we can display, lowercased.
const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg"];

/// One image on disk, with its pixel size for reserving space in the feed.
#[derive(Debug, Clone, PartialEq)]
pub struct Stored {
    pub path: PathBuf,
    pub w: u32,
    pub h: u32,
}

/// The folder name for a tab: its id, without the review agent's `review:`
/// prefix (the review pass stores into its tab's folder). Anything that could
/// walk out of the images root is refused.
pub fn tab_key(agent_id: &str) -> Option<&str> {
    let key = agent_id.strip_prefix("review:").unwrap_or(agent_id);
    let ok = (1..=64).contains(&key.len())
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(key)
}

/// Where stored images live. Per bundle id, so the test build keeps its own.
pub fn images_root(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("images"))
}

/// One tab's image folder. Not created here: `store_bytes` makes it on the
/// first image, so a tab that never gets one leaves nothing on disk.
pub fn tab_dir(app: &AppHandle, agent_id: &str) -> Option<PathBuf> {
    Some(images_root(app)?.join(tab_key(agent_id)?))
}

/// Folders the OS purges on its own. A file read from one of them is copied
/// into the tab folder instead of referenced, or it would vanish from history.
pub fn temp_roots() -> Vec<PathBuf> {
    let mut candidates = vec![std::env::temp_dir()];
    #[cfg(target_os = "macos")]
    candidates.push(PathBuf::from("/private/tmp"));
    candidates.push(crate::platform::scratch_dir());
    let mut out: Vec<PathBuf> = Vec::new();
    for c in candidates {
        if let Ok(p) = c.canonicalize() {
            if !out.contains(&p) {
                out.push(p);
            }
        }
    }
    out
}

fn hex16(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// True for a PNG whose header says 8 bits per sample and no palette: the only
/// PNGs that lossless WebP can hold pixel for pixel without first expanding
/// them. 16-bit doesn't fit WebP at all; a palette PNG is usually already small.
fn png_is_plain_8bit(bytes: &[u8]) -> bool {
    // Signature (8), IHDR length and tag (8), width (4), height (4), then bit
    // depth and colour type.
    bytes.len() > 25 && &bytes[12..16] == b"IHDR" && bytes[24] == 8 && matches!(bytes[25], 0 | 2 | 4 | 6)
}

/// Does this PNG carry a colour profile (an iCCP chunk)? Such a PNG keeps its
/// original bytes, so its colours look exactly as the tool produced them. The
/// chunk must come before the image data, so the walk stops at the first IDAT.
fn png_has_icc(bytes: &[u8]) -> bool {
    let mut i = 8;
    while i + 8 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
        match &bytes[i + 4..i + 8] {
            b"iCCP" => return true,
            b"IDAT" | b"IEND" => return false,
            _ => {}
        }
        // Length, tag, data, CRC.
        let Some(next) = len.checked_add(12).and_then(|n| n.checked_add(i)) else { return false };
        i = next;
    }
    false
}

/// Lossless WebP of a plain 8-bit PNG, with its size. `None` when the PNG
/// doesn't qualify (or carries a colour profile) or anything fails, in which
/// case the original is kept.
fn png_to_webp(bytes: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    use image::{ColorType, ImageFormat, ImageReader, Limits};

    if !png_is_plain_8bit(bytes) || png_has_icc(bytes) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    let color = img.color();
    if !matches!(color, ColorType::L8 | ColorType::La8 | ColorType::Rgb8 | ColorType::Rgba8) {
        return None;
    }
    let mut out = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut out)
        .encode(img.as_bytes(), img.width(), img.height(), color.into())
        .ok()?;
    Some((out, img.width(), img.height()))
}

/// Pixel size from the header only, without decoding the image.
pub fn dimensions(path: &Path) -> Option<(u32, u32)> {
    image::ImageReader::open(path).ok()?.with_guessed_format().ok()?.into_dimensions().ok()
}

fn dimensions_of(bytes: &[u8], format: image::ImageFormat) -> Option<(u32, u32)> {
    image::ImageReader::with_format(Cursor::new(bytes), format).into_dimensions().ok()
}

/// Write an image into `dir`, keeping every pixel and as few bytes as we can.
///
/// A plain 8-bit PNG becomes lossless WebP when that is smaller. Everything
/// else keeps its original bytes: re-encoding a JPEG losslessly only grows it,
/// a GIF may be animated, a 16-bit PNG doesn't fit WebP, and a PNG with a
/// colour profile keeps the profile exactly. The name is the
/// hash of the original bytes, so the same image twice in a tab is one file.
pub fn store_bytes(bytes: &[u8], dir: &Path) -> Result<Stored, String> {
    use image::ImageFormat;

    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("too large".into());
    }
    let format = image::guess_format(bytes).map_err(|_| "not an image".to_string())?;
    let ext = match format {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpg",
        ImageFormat::Gif => "gif",
        ImageFormat::WebP => "webp",
        _ => return Err("unsupported image format".into()),
    };
    let stem = hex16(bytes);

    // Seen before in this tab: reuse the file, skip the encode.
    for e in ["webp", ext] {
        let p = dir.join(format!("{stem}.{e}"));
        if p.is_file() {
            if let Some((w, h)) = dimensions(&p) {
                return Ok(Stored { path: p, w, h });
            }
        }
    }

    let webp = if format == ImageFormat::Png { png_to_webp(bytes) } else { None };
    let (data, ext, w, h): (Vec<u8>, &str, u32, u32) = match webp {
        Some((webp, w, h)) if webp.len() < bytes.len() => (webp, "webp", w, h),
        Some((_, w, h)) => (bytes.to_vec(), ext, w, h),
        None => {
            let (w, h) = dimensions_of(bytes, format).ok_or_else(|| "unreadable image".to_string())?;
            (bytes.to_vec(), ext, w, h)
        }
    };

    std::fs::create_dir_all(dir).map_err(|_| "couldn't save".to_string())?;
    let path = dir.join(format!("{stem}.{ext}"));
    let tmp = dir.join(format!("{stem}.{ext}.tmp"));
    std::fs::write(&tmp, &data).map_err(|_| "couldn't save".to_string())?;
    if std::fs::rename(&tmp, &path).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("couldn't save".into());
    }
    Ok(Stored { path, w, h })
}

/// `store_bytes` for a base64 payload. The size is checked before decoding, so
/// an oversized payload never gets a second copy in memory.
pub fn store_base64(b64: &str, dir: &Path) -> Result<Stored, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let b64 = b64.trim();
    let pad = b64.bytes().rev().take_while(|&c| c == b'=').count() as u64;
    let decoded_len = (b64.len() as u64 / 4 * 3).saturating_sub(pad);
    if decoded_len > MAX_IMAGE_BYTES {
        return Err("too large".into());
    }
    let bytes = STANDARD.decode(b64).map_err(|_| "bad image data".to_string())?;
    store_bytes(&bytes, dir)
}

/// Does the file start the way its extension says? Stops a text file renamed
/// `.png` from being handed to the webview as an image.
fn magic_matches(ext: &str, head: &[u8]) -> bool {
    match ext {
        "png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => head.starts_with(&[0xFF, 0xD8, 0xFF]),
        "gif" => head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"),
        "webp" => head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP",
        "svg" => {
            let s = head.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(head);
            let start = s.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(s.len());
            let s = &s[start..];
            s.starts_with(b"<svg") || s.starts_with(b"<?xml")
        }
        _ => false,
    }
}

/// Is `path` (already canonical) inside one of `roots`? Roots are canonicalised
/// here, so `/var` and `/private/var` on macOS compare equal; a root that
/// doesn't exist is skipped.
fn inside_any(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| r.canonicalize().map(|r| path.starts_with(&r)).unwrap_or(false))
}

/// A local image that passed every check, with the handle the checks used.
/// Reading from this handle (not the path again) means the bytes served are
/// the bytes checked, even if the path is swapped in between.
pub struct CheckedImage {
    pub path: PathBuf,
    pub file: std::fs::File,
    pub len: u64,
}

/// Check a path before its bytes go to the webview: an image extension, inside
/// one of `roots` once `..` and symlinks are resolved, no bigger than `cap`,
/// and starting with the right magic bytes. Returns the canonical path and the
/// open file, rewound to its start.
pub fn check_image_path(path: &str, roots: &[PathBuf], cap: u64) -> Result<CheckedImage, String> {
    use std::io::{Read, Seek};

    let raw = match path.strip_prefix("~/") {
        Some(rest) => crate::platform::home_dir().ok_or("no home folder")?.join(rest),
        None => PathBuf::from(path),
    };
    if !raw.is_absolute() {
        return Err("not an absolute path".into());
    }
    let ext = raw
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or("not an image")?;
    if !IMAGE_EXTS.contains(&ext.as_str()) {
        return Err("not an image".into());
    }
    let canon = raw.canonicalize().map_err(|_| "not found".to_string())?;
    if !inside_any(&canon, roots) {
        return Err("outside the allowed folders".into());
    }
    let mut file = std::fs::File::open(&canon).map_err(|_| "not found".to_string())?;
    let meta = file.metadata().map_err(|_| "not found".to_string())?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > cap {
        return Err("too large".into());
    }
    let mut head = Vec::with_capacity(256);
    (&mut file).take(256).read_to_end(&mut head).map_err(|_| "unreadable".to_string())?;
    if !magic_matches(&ext, &head) {
        return Err("not an image".into());
    }
    file.rewind().map_err(|_| "unreadable".to_string())?;
    Ok(CheckedImage { path: canon, file, len: meta.len() })
}

/// Read a checked image from its own handle, at most `cap` bytes. A file that
/// grew past `cap` since the check is refused rather than cut short.
fn read_checked(img: CheckedImage, cap: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;

    let mut bytes = Vec::with_capacity(img.len.min(cap) as usize);
    img.file.take(cap + 1).read_to_end(&mut bytes).map_err(|_| "unreadable".to_string())?;
    if bytes.len() as u64 > cap {
        return Err("too large".into());
    }
    Ok(bytes)
}

/// Raw bytes of a local image for the feed. `roots` are the folders the caller
/// may show (the project, its extra dirs, or a tool image's own path); the
/// stored-images root and the temp dirs are always allowed. Returned as raw
/// bytes, which the webview receives as an ArrayBuffer (no base64, no JSON).
#[tauri::command]
pub async fn read_image(app: AppHandle, path: String, roots: Vec<String>) -> Result<tauri::ipc::Response, String> {
    let mut all: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    all.extend(images_root(&app));
    all.extend(temp_roots());
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_checked(check_image_path(&path, &all, MAX_IMAGE_BYTES)?, MAX_IMAGE_BYTES)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Has a referenced image changed since the agent saw it? `mtime` and `len`
/// are the stamp recorded with the reference; the path goes through the same
/// checks as `read_image`.
#[tauri::command]
pub async fn image_changed(app: AppHandle, path: String, roots: Vec<String>, mtime: u64, len: u64) -> Result<bool, String> {
    let mut all: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    all.extend(images_root(&app));
    all.extend(temp_roots());
    tauri::async_runtime::spawn_blocking(move || {
        let img = check_image_path(&path, &all, u64::MAX)?;
        let meta = img.file.metadata().map_err(|_| "not found".to_string())?;
        Ok(changed_since(&meta, mtime, len))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Remove stored images from one tab folder. `None` removes the whole folder;
/// otherwise only listed files that really sit inside it, anything else is
/// skipped without a word. Returns how many files went.
fn delete_in(dir: &Path, paths: Option<&[String]>) -> u32 {
    let Ok(dir) = dir.canonicalize() else { return 0 };
    match paths {
        None => {
            let count = std::fs::read_dir(&dir)
                .map(|it| it.filter_map(Result::ok).filter(|e| e.path().is_file()).count() as u32)
                .unwrap_or(0);
            match std::fs::remove_dir_all(&dir) {
                Ok(()) => count,
                Err(_) => 0,
            }
        }
        Some(list) => {
            let mut removed = 0;
            for p in list {
                let Ok(canon) = Path::new(p).canonicalize() else { continue };
                if canon.parent() == Some(dir.as_path()) && canon.is_file() && std::fs::remove_file(&canon).is_ok() {
                    removed += 1;
                }
            }
            removed
        }
    }
}

/// Delete a tab's stored images: all of them (`paths` omitted, the tab is gone)
/// or the ones its trimmed history pointed at.
#[tauri::command]
pub async fn delete_tab_images(app: AppHandle, tab_id: String, paths: Option<Vec<String>>) -> Result<u32, String> {
    let dir = tab_dir(&app, &tab_id).ok_or("not a tab id")?;
    tauri::async_runtime::spawn_blocking(move || delete_in(&dir, paths.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

// ───────────────────────────── stream spill ─────────────────────────────

/// Per-process state for taking images out of one agent's stream.
pub struct SpillCtx {
    /// The tab's image folder; `None` when the agent id isn't a tab id, and
    /// then images become error parts rather than base64.
    pub dir: Option<PathBuf>,
    pub temp_roots: Vec<PathBuf>,
    /// Tool call id to the image file it read, until its result arrives.
    pub reads: HashMap<String, PathBuf>,
}

impl SpillCtx {
    pub fn new(dir: Option<PathBuf>) -> Self {
        SpillCtx { dir, temp_roots: temp_roots(), reads: HashMap::new() }
    }
}

fn has_image_ext(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp"))
        .unwrap_or(false)
}

fn error_part(reason: &str) -> Value {
    json!({ "type": "image", "octo": { "error": reason } })
}

/// Whole megabytes, rounded, for "too large to show (N MB)".
fn megabytes(len: u64) -> u64 {
    (len + 512 * 1024) / (1024 * 1024)
}

/// Does this stream line need parsing for images? Only a line that carries an
/// image part, names a `Read` call (whose result may point at a file) or
/// mentions `octo` (to strip) does; every other line, including a Write or Edit
/// with a large input, is passed through on a substring check alone. Matches
/// the CLI's compact JSON.
pub fn line_may_carry_image(line: &str) -> bool {
    line.contains("\"type\":\"image\"") || line.contains("\"name\":\"Read\"") || line.contains("\"octo\"")
}

/// A file's modification time (ms since the epoch) and length, recorded with a
/// reference so the feed can tell when the file changed since the agent saw it.
pub fn stamp(meta: &std::fs::Metadata) -> (u64, u64) {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (mtime, meta.len())
}

/// Does the file differ from the stamp taken when it was referenced?
pub fn changed_since(meta: &std::fs::Metadata, mtime: u64, len: u64) -> bool {
    stamp(meta) != (mtime, len)
}

/// Clone `src` (canonical) into the tab folder with clonefile(2). On APFS the
/// clone shares the source's blocks until either side is written, so it costs
/// no disk until the source changes. Named by path, mtime and length, so the
/// same unchanged file read twice is one clone. `None` on another filesystem,
/// another volume, or another OS; the caller then references the file.
#[cfg(target_os = "macos")]
fn clone_into(src: &Path, meta: &std::fs::Metadata, dir: &Path) -> Option<PathBuf> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let ext = src.extension()?.to_str()?.to_ascii_lowercase();
    let (mtime, len) = stamp(meta);
    let key = format!("{}\0{mtime}\0{len}", src.to_string_lossy());
    let dst = dir.join(format!("{}.{ext}", hex16(key.as_bytes())));
    if dst.is_file() {
        return Some(dst);
    }
    std::fs::create_dir_all(dir).ok()?;
    let from = CString::new(src.as_os_str().as_bytes()).ok()?;
    let to = CString::new(dst.as_os_str().as_bytes()).ok()?;
    // SAFETY: both are valid NUL-terminated paths that outlive the call.
    let rc = unsafe { libc::clonefile(from.as_ptr(), to.as_ptr(), 0) };
    // Lost a race to the same clone: that one is just as good.
    (rc == 0 || dst.is_file()).then_some(dst)
}

#[cfg(not(target_os = "macos"))]
fn clone_into(_src: &Path, _meta: &std::fs::Metadata, _dir: &Path) -> Option<PathBuf> {
    None
}

/// The replacement for one image part, following the storage rules: clone or
/// reference a real host file outside the temp dirs (`candidate`, always a
/// path from a noted Read), else store the base64, else an error.
fn place(b64: Option<&str>, candidate: Option<&Path>, ctx: &SpillCtx) -> Value {
    // A referenced file read_image would refuse, in whole MB.
    let mut too_large = None;
    if let Some(p) = candidate {
        let canon = p.canonicalize().ok();
        let temp = canon.as_deref().map(|c| inside_any(c, &ctx.temp_roots)).unwrap_or(false);
        let meta = std::fs::metadata(p).ok().filter(|m| m.is_file());
        if let (Some(meta), Some(canon)) = (meta.filter(|_| !temp), canon) {
            // read_image would refuse it. The tool's own copy (Claude's Read
            // sends a downsized one) is stored below instead, if there is one.
            if meta.len() > MAX_IMAGE_BYTES {
                too_large = Some(megabytes(meta.len()));
            } else if let Some((w, h)) = dimensions(p) {
                if let Some(c) = ctx.dir.as_deref().and_then(|d| clone_into(&canon, &meta, d)) {
                    return json!({
                        "type": "image",
                        "octo": { "path": c.to_string_lossy(), "owned": true, "w": w, "h": h },
                    });
                }
                let (mtime, len) = stamp(&meta);
                return json!({
                    "type": "image",
                    "octo": { "path": p.to_string_lossy(), "owned": false, "w": w, "h": h, "mtime": mtime, "len": len },
                });
            }
        }
    }
    let Some(b64) = b64 else {
        return match too_large {
            Some(mb) => json!({ "type": "image", "octo": { "error": "too large to show", "mb": mb } }),
            None => error_part("no image data"),
        };
    };
    let Some(dir) = &ctx.dir else { return error_part("no folder for this tab") };
    match store_base64(b64, dir) {
        Ok(s) => json!({
            "type": "image",
            "octo": { "path": s.path.to_string_lossy(), "owned": true, "w": s.w, "h": s.h },
        }),
        Err(e) => error_part(&e),
    }
}

/// Remember Claude `Read` calls of image files, so their result can point at
/// the file instead of storing a copy.
pub fn note_claude_reads(v: &Value, ctx: &mut SpillCtx) {
    if v.get("type").and_then(Value::as_str) != Some("assistant") {
        return;
    }
    let Some(parts) = v.pointer("/message/content").and_then(Value::as_array) else { return };
    for part in parts {
        if part.get("type").and_then(Value::as_str) != Some("tool_use")
            || part.get("name").and_then(Value::as_str) != Some("Read")
        {
            continue;
        }
        let (Some(id), Some(path)) = (
            part.get("id").and_then(Value::as_str),
            part.pointer("/input/file_path").and_then(Value::as_str),
        ) else {
            continue;
        };
        if has_image_ext(path) && Path::new(path).is_absolute() {
            ctx.reads.insert(id.to_string(), PathBuf::from(path));
        }
    }
}

/// Replace every image inside a Claude `tool_result` with a path part. Returns
/// whether the line changed and needs re-serialising.
pub fn spill_claude(v: &mut Value, ctx: &mut SpillCtx) -> bool {
    if v.get("type").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let Some(parts) = v.pointer_mut("/message/content").and_then(Value::as_array_mut) else { return false };
    let mut changed = false;
    for part in parts.iter_mut() {
        if part.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        // The result has arrived, so the read is done with either way.
        let read = part
            .get("tool_use_id")
            .and_then(Value::as_str)
            .and_then(|id| ctx.reads.remove(id));
        let Some(items) = part.get_mut("content").and_then(Value::as_array_mut) else { continue };
        for item in items.iter_mut() {
            // Every image part is replaced, one carrying an `octo` of its own
            // included: only this module writes that field.
            if item.get("type").and_then(Value::as_str) != Some("image") {
                continue;
            }
            let replacement = place(item.pointer("/source/data").and_then(Value::as_str), read.as_deref(), ctx);
            *item = replacement;
            changed = true;
        }
    }
    // The CLI repeats a tool's raw result beside the message (for a Read of an
    // image, the base64 again). The feed never reads it, so it goes too.
    if changed {
        if let Some(obj) = v.as_object_mut() {
            obj.remove("tool_use_result");
            obj.remove("toolUseResult");
        }
    }
    changed
}

/// Remove `octo` from every image part in a parsed line, wherever it sits, so
/// one the agent wrote (a tool's output, a Gemini result) can't name a file for
/// the feed to show. Returns whether anything was removed.
fn strip_octo(v: &mut Value) -> bool {
    match v {
        Value::Object(map) => {
            let mut removed = map.get("type").and_then(Value::as_str) == Some("image") && map.remove("octo").is_some();
            for child in map.values_mut() {
                removed |= strip_octo(child);
            }
            removed
        }
        Value::Array(list) => list.iter_mut().fold(false, |acc, c| strip_octo(c) | acc),
        _ => false,
    }
}

/// Does this Claude line carry an image in a tool result, the only kind that
/// needs a decode and an encode? Cheap, so a line without one never leaves the
/// reader thread.
pub fn claude_has_image(v: &Value) -> bool {
    if v.get("type").and_then(Value::as_str) != Some("user") {
        return false;
    }
    v.pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.get("type").and_then(Value::as_str) == Some("tool_result"))
        .filter_map(|p| p.get("content").and_then(Value::as_array))
        .flatten()
        .any(|i| i.get("type").and_then(Value::as_str) == Some("image"))
}

/// Replace every image in a Claude line's tool results with an error part and
/// drop the raw copy beside it, storing nothing. The fallback when the spill
/// itself failed.
fn drop_claude_images(v: &mut Value) {
    if let Some(parts) = v.pointer_mut("/message/content").and_then(Value::as_array_mut) {
        for part in parts.iter_mut().filter(|p| p.get("type").and_then(Value::as_str) == Some("tool_result")) {
            if let Some(items) = part.get_mut("content").and_then(Value::as_array_mut) {
                for item in items.iter_mut().filter(|i| i.get("type").and_then(Value::as_str) == Some("image")) {
                    *item = error_part("not kept");
                }
            }
        }
    }
    if let Some(obj) = v.as_object_mut() {
        obj.remove("tool_use_result");
        obj.remove("toolUseResult");
    }
}

/// Run `spill` (the real one is `spill_claude`) on its own thread and wait for
/// it, so the reader keeps its order while a panic in a decode or an encode
/// can't take the reader (and with it the whole session) down. A panicked
/// spill leaves the line with error parts and no base64. Only for lines
/// `claude_has_image` picked out.
pub fn spill_claude_off_thread(
    v: &mut Value,
    ctx: &mut SpillCtx,
    spill: fn(&mut Value, &mut SpillCtx) -> bool,
) -> bool {
    let joined = std::thread::scope(|s| {
        match std::thread::Builder::new().name("image-spill".into()).spawn_scoped(s, || spill(&mut *v, &mut *ctx)) {
            Ok(t) => Some(t.join()),
            Err(_) => None,
        }
    });
    match joined {
        Some(Ok(changed)) => changed,
        Some(Err(_)) => {
            drop_claude_images(v);
            true
        }
        // No thread to be had: do it here rather than lose the image.
        None => spill(v, ctx),
    }
}

/// Everything the Claude readers do with one parsed line `raw`: strip any
/// `octo` the agent wrote, note image Reads, and replace tool-result images
/// (off the reader thread when there are any). Returns whether the line
/// changed and needs re-serialising.
pub fn spill_claude_line(raw: &str, v: &mut Value, ctx: &mut SpillCtx) -> bool {
    // The CLI writes compact JSON with plain keys, so a line that doesn't
    // mention `"octo"` has none to strip and skips the walk.
    let stripped = raw.contains("\"octo\"") && strip_octo(v);
    note_claude_reads(v, ctx);
    let spilled = if claude_has_image(v) {
        spill_claude_off_thread(v, ctx, spill_claude)
    } else {
        // No image: only forgets finished reads, nothing heavy.
        spill_claude(v, ctx)
    };
    stripped || spilled
}

/// A tool call field, nested under `fields` or flattened beside the id (the
/// v1 schema flattens it; older payloads nest it).
fn acp_field<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    v.get("fields").and_then(|f| f.get(name)).or_else(|| v.get(name))
}

/// Remember ACP `read` tool calls, same purpose as `note_claude_reads`.
pub fn note_acp_reads(v: &Value, ctx: &mut SpillCtx) {
    let kind = v.get("sessionUpdate").and_then(Value::as_str);
    if !matches!(kind, Some("tool_call") | Some("tool_call_update")) {
        return;
    }
    if acp_field(v, "kind").and_then(Value::as_str) != Some("read") {
        return;
    }
    let (Some(id), Some(path)) = (
        v.get("toolCallId").and_then(Value::as_str),
        acp_field(v, "locations").and_then(|l| l.pointer("/0/path")).and_then(Value::as_str),
    ) else {
        return;
    };
    if has_image_ext(path) && Path::new(path).is_absolute() {
        ctx.reads.insert(id.to_string(), PathBuf::from(path));
    }
}

/// Is this ACP image block still carrying data we must take out?
fn is_raw_acp_image(c: &Value) -> bool {
    c.get("type").and_then(Value::as_str) == Some("image") && c.get("octo").is_none()
}

/// Does this ACP update carry an image block that `spill_acp` would replace?
/// Cheap, so the caller can skip handing the update to a blocking thread.
pub fn acp_has_image(v: &Value) -> bool {
    match v.get("sessionUpdate").and_then(Value::as_str) {
        Some("tool_call") | Some("tool_call_update") => [v.pointer("/fields/content"), v.get("content")]
            .into_iter()
            .flatten()
            .filter_map(Value::as_array)
            .flatten()
            .any(|tc| tc.get("content").map(is_raw_acp_image).unwrap_or(false)),
        Some("agent_message_chunk") | Some("user_message_chunk") | Some("agent_thought_chunk") => {
            v.get("content").map(is_raw_acp_image).unwrap_or(false)
        }
        _ => false,
    }
}

/// Replace image blocks in an ACP session update. Only a `tool_call_update`
/// that ends the call (completed or failed) becomes a visible result in the
/// feed, so only its images are kept; an image anywhere else becomes
/// "not shown", which leaves no file behind and no base64 in the webview.
pub fn spill_acp(v: &mut Value, ctx: &mut SpillCtx) -> bool {
    let kind = v.get("sessionUpdate").and_then(Value::as_str).unwrap_or("").to_string();
    match kind.as_str() {
        "tool_call" | "tool_call_update" => {
            let id = v.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string();
            let status = v
                .pointer("/fields/status")
                .or_else(|| v.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let ends = kind == "tool_call_update" && matches!(status, "completed" | "failed");
            let read = ctx.reads.get(&id).cloned();
            let mut changed = false;
            for ptr in ["/fields/content", "/content"] {
                let Some(list) = v.pointer_mut(ptr).and_then(Value::as_array_mut) else { continue };
                for tc in list.iter_mut() {
                    let Some(c) = tc.get_mut("content") else { continue };
                    if !is_raw_acp_image(c) {
                        continue;
                    }
                    // Only a read noted above may point at a file; the block's own
                    // `uri` is the agent's word and is never followed.
                    let replacement = if ends {
                        let data = c.get("data").and_then(Value::as_str).filter(|d| !d.is_empty());
                        place(data, read.as_deref(), ctx)
                    } else {
                        error_part("not shown")
                    };
                    *c = replacement;
                    changed = true;
                }
            }
            if ends {
                ctx.reads.remove(&id);
            }
            changed
        }
        "agent_message_chunk" | "user_message_chunk" | "agent_thought_chunk" => {
            let Some(c) = v.get_mut("content") else { return false };
            if !is_raw_acp_image(c) {
                return false;
            }
            *c = error_part("not shown");
            true
        }
        _ => false,
    }
}

/// Replace every raw image in an ACP update with an error part, without
/// storing anything. The fallback when the spill itself failed, so the update
/// still reaches the feed (and ends its block) with no base64 in it.
pub fn drop_acp_images(v: &mut Value) {
    for ptr in ["/fields/content", "/content"] {
        if let Some(list) = v.pointer_mut(ptr).and_then(Value::as_array_mut) {
            for tc in list.iter_mut() {
                if let Some(c) = tc.get_mut("content").filter(|c| is_raw_acp_image(c)) {
                    *c = error_part("not kept");
                }
            }
        }
    }
    if let Some(c) = v.get_mut("content").filter(|c| is_raw_acp_image(c)) {
        *c = error_part("not kept");
    }
}

/// Run `spill` (the real one is `spill_acp`) on a blocking thread, since
/// storing an image means a decode and an encode. If that task panics or is
/// cancelled, the update comes back anyway with its remaining raw images
/// replaced by error parts.
pub async fn spill_acp_off_thread(
    v: Value,
    ctx: std::sync::Arc<std::sync::Mutex<SpillCtx>>,
    spill: fn(&mut Value, &mut SpillCtx) -> bool,
) -> Value {
    use std::sync::{Arc, Mutex};

    // Shared rather than moved in, so the update survives a panic mid-spill.
    let slot = Arc::new(Mutex::new(v));
    let task_slot = slot.clone();
    let ok = tokio::task::spawn_blocking(move || {
        let mut ctx = ctx.lock().unwrap_or_else(|e| e.into_inner());
        let mut v = task_slot.lock().unwrap_or_else(|e| e.into_inner());
        spill(&mut v, &mut ctx);
    })
    .await
    .is_ok();
    let mut v = std::mem::take(&mut *slot.lock().unwrap_or_else(|e| e.into_inner()));
    if !ok {
        drop_acp_images(&mut v);
    }
    v
}


#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use image::{DynamicImage, ImageBuffer, ImageFormat, Rgb, Rgba, RgbaImage};

    /// A fresh, empty directory per test.
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-images-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn gradient() -> RgbaImage {
        RgbaImage::from_fn(64, 48, |x, y| Rgba([(x * 4) as u8, (y * 5) as u8, ((x + y) * 2) as u8, (255 - x) as u8]))
    }

    fn png_of(img: &DynamicImage) -> Vec<u8> {
        let mut c = Cursor::new(Vec::new());
        img.write_to(&mut c, ImageFormat::Png).unwrap();
        c.into_inner()
    }

    fn small_png() -> Vec<u8> {
        png_of(&DynamicImage::ImageRgba8(gradient()))
    }

    fn files_in(dir: &Path) -> usize {
        std::fs::read_dir(dir).map(|it| it.count()).unwrap_or(0)
    }

    // ── Task 1: store, path check, delete ──

    #[test]
    fn png_is_stored_as_the_smaller_of_original_and_lossless_webp() {
        let dir = tmp("store-png");
        let img = gradient();
        let png = png_of(&DynamicImage::ImageRgba8(img.clone()));
        let mut webp = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut webp)
            .encode(img.as_raw(), 64, 48, image::ExtendedColorType::Rgba8)
            .unwrap();

        let s = store_bytes(&png, &dir).unwrap();
        assert!(s.path.is_file());
        assert!(s.path.starts_with(&dir));
        assert_eq!(std::fs::metadata(&s.path).unwrap().len() as usize, png.len().min(webp.len()));
        assert_eq!(image::open(&s.path).unwrap().to_rgba8(), img);
        assert_eq!((s.w, s.h), (64, 48));
    }

    #[test]
    fn sixteen_bit_png_keeps_its_original_bytes() {
        let dir = tmp("store-16");
        let img = ImageBuffer::<Rgb<u16>, Vec<u16>>::from_fn(16, 8, |x, y| {
            Rgb([x as u16 * 4001, y as u16 * 7919, 1234])
        });
        let png = png_of(&DynamicImage::ImageRgb16(img));
        let s = store_bytes(&png, &dir).unwrap();
        assert_eq!(s.path.extension().unwrap(), "png");
        assert_eq!(std::fs::read(&s.path).unwrap(), png);
    }

    #[test]
    fn png_with_a_colour_profile_keeps_its_original_bytes() {
        use image::{codecs::png::PngEncoder, ImageEncoder};

        let dir = tmp("store-icc");
        let img = gradient();
        let plain = png_of(&DynamicImage::ImageRgba8(img.clone()));
        let mut with_icc = Vec::new();
        let mut enc = PngEncoder::new(&mut with_icc);
        enc.set_icc_profile(b"not a real profile, only has to be there".repeat(8)).unwrap();
        enc.write_image(img.as_raw(), 64, 48, image::ExtendedColorType::Rgba8).unwrap();

        assert!(!png_has_icc(&plain));
        assert!(png_has_icc(&with_icc));
        assert!(png_to_webp(&plain).is_some());
        assert!(png_to_webp(&with_icc).is_none());
        let s = store_bytes(&with_icc, &dir).unwrap();
        assert_eq!(s.path.extension().unwrap(), "png");
        assert_eq!(std::fs::read(&s.path).unwrap(), with_icc);
        assert_eq!((s.w, s.h), (64, 48));
    }

    #[test]
    fn the_same_image_twice_is_one_file() {
        let dir = tmp("store-twice");
        let png = small_png();
        let a = store_bytes(&png, &dir).unwrap();
        let b = store_bytes(&png, &dir).unwrap();
        assert_eq!(a.path, b.path);
        assert_eq!(files_in(&dir), 1);
    }

    #[test]
    fn store_base64_rejects_garbage_and_oversized() {
        let dir = tmp("store-b64");
        assert!(store_base64("!!!not base64!!!", &dir).is_err());
        let big = STANDARD.encode(vec![0u8; MAX_IMAGE_BYTES as usize + 1]);
        assert_eq!(store_base64(&big, &dir), Err("too large".to_string()));
        assert_eq!(files_in(&dir), 0);
    }

    #[test]
    fn check_image_path_refuses_outside_roots_traversal_and_symlinks() {
        let a = tmp("check-a");
        let b = tmp("check-b");
        let png = small_png();
        std::fs::write(a.join("x.png"), &png).unwrap();
        std::fs::write(b.join("x.png"), &png).unwrap();
        let roots = vec![a.clone()];

        assert!(check_image_path(a.join("x.png").to_str().unwrap(), &roots, MAX_IMAGE_BYTES).is_ok());

        let escape = a.join("..").join(b.file_name().unwrap()).join("x.png");
        assert!(check_image_path(escape.to_str().unwrap(), &roots, MAX_IMAGE_BYTES).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(b.join("x.png"), a.join("link.png")).unwrap();
            assert!(check_image_path(a.join("link.png").to_str().unwrap(), &roots, MAX_IMAGE_BYTES).is_err());
        }

        assert!(check_image_path(b.join("x.png").to_str().unwrap(), &roots, MAX_IMAGE_BYTES).is_err());
    }

    #[test]
    fn check_image_path_refuses_wrong_ext_wrong_magic_and_too_big() {
        let a = tmp("check-kind");
        let roots = vec![a.clone()];
        std::fs::write(a.join("x.txt"), "hello").unwrap();
        std::fs::write(a.join("fake.png"), "just some text").unwrap();
        std::fs::write(a.join("real.png"), small_png()).unwrap();
        std::fs::write(a.join("d.svg"), "\u{feff}\n  <svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").unwrap();

        let p = |n: &str| a.join(n).to_str().unwrap().to_string();
        assert!(check_image_path(&p("x.txt"), &roots, MAX_IMAGE_BYTES).is_err());
        assert!(check_image_path(&p("fake.png"), &roots, MAX_IMAGE_BYTES).is_err());
        assert!(check_image_path(&p("real.png"), &roots, 10).is_err());
        assert!(check_image_path(&p("real.png"), &roots, MAX_IMAGE_BYTES).is_ok());
        assert!(check_image_path(&p("d.svg"), &roots, MAX_IMAGE_BYTES).is_ok());
        assert!(check_image_path("relative/x.png", &roots, MAX_IMAGE_BYTES).is_err());
    }

    #[test]
    fn read_checked_reads_the_checked_handle_and_refuses_growth_past_the_cap() {
        let a = tmp("check-read");
        let roots = vec![a.clone()];
        let png = small_png();
        let p = a.join("x.png");
        std::fs::write(&p, &png).unwrap();
        let cap = png.len() as u64 + 10;

        let img = check_image_path(p.to_str().unwrap(), &roots, cap).unwrap();
        assert_eq!(read_checked(img, cap).unwrap(), png);

        // Grows past the cap between the check and the read: refused, not cut.
        let img = check_image_path(p.to_str().unwrap(), &roots, cap).unwrap();
        let mut grown = png.clone();
        grown.extend_from_slice(&[0u8; 64]);
        std::fs::write(&p, &grown).unwrap();
        assert_eq!(read_checked(img, cap), Err("too large".to_string()));

        // The path is swapped for another file after the check: the bytes read
        // are still the checked file's.
        #[cfg(unix)]
        {
            std::fs::write(&p, &png).unwrap();
            let img = check_image_path(p.to_str().unwrap(), &roots, cap).unwrap();
            let other = a.join("other.png");
            std::fs::write(&other, b"\x89PNG\r\n\x1a\nswapped").unwrap();
            std::fs::rename(&other, &p).unwrap();
            assert_eq!(read_checked(img, cap).unwrap(), png);
        }
    }

    #[test]
    fn tab_key_accepts_tab_and_review_ids_only() {
        let uuid = "3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c";
        assert_eq!(tab_key("main"), Some("main"));
        assert_eq!(tab_key(uuid), Some(uuid));
        assert_eq!(tab_key(&format!("review:{uuid}")), Some(uuid));
        assert_eq!(tab_key("../x"), None);
        assert_eq!(tab_key(""), None);
        assert_eq!(tab_key("review:"), None);
        assert_eq!(tab_key("a/b"), None);
        assert_eq!(tab_key(&"a".repeat(65)), None);
        assert_eq!(tab_key(&"a".repeat(64)).map(str::len), Some(64));
    }

    #[test]
    fn delete_only_touches_its_own_tab_dir() {
        let root = tmp("delete");
        let t = root.join("tab");
        let s = root.join("other");
        std::fs::create_dir_all(&t).unwrap();
        std::fs::create_dir_all(&s).unwrap();
        std::fs::write(t.join("a.webp"), b"a").unwrap();
        std::fs::write(t.join("keep.webp"), b"k").unwrap();
        std::fs::write(s.join("b.webp"), b"b").unwrap();

        let list = vec![
            t.join("a.webp").to_string_lossy().into_owned(),
            s.join("b.webp").to_string_lossy().into_owned(),
        ];
        assert_eq!(delete_in(&t, Some(&list)), 1);
        assert!(!t.join("a.webp").exists());
        assert!(t.join("keep.webp").exists());
        assert!(s.join("b.webp").exists());

        assert_eq!(delete_in(&t, None), 1);
        assert!(!t.exists());
        assert!(s.join("b.webp").exists());
    }

    // ── Task 2: spill ──

    fn claude_result(id: &str, b64: &str) -> Value {
        json!({
            "type": "user",
            "tool_use_result": { "type": "image", "file": { "base64": b64, "type": "image/png" } },
            "message": { "role": "user", "content": [{
                "type": "tool_result",
                "tool_use_id": id,
                "content": [
                    { "type": "text", "text": "here it is" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64 } },
                ],
            }]},
        })
    }

    fn claude_read(id: &str, path: &Path) -> Value {
        json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [{
                "type": "tool_use", "id": id, "name": "Read",
                "input": { "file_path": path.to_string_lossy() },
            }]},
        })
    }

    fn image_part(v: &Value) -> &Value {
        &v["message"]["content"][0]["content"][1]["octo"]
    }

    #[test]
    fn claude_tool_result_image_becomes_an_owned_file() {
        let dir = tmp("spill-owned");
        let mut ctx = SpillCtx::new(Some(dir.clone()));
        let mut v = claude_result("toolu_1", &STANDARD.encode(small_png()));
        assert!(spill_claude(&mut v, &mut ctx));
        let text = serde_json::to_string(&v).unwrap();
        assert!(!text.contains("\"data\"") && !text.contains("\"base64\""));
        let octo = image_part(&v);
        assert_eq!(octo["owned"], true);
        let path = PathBuf::from(octo["path"].as_str().unwrap());
        assert!(path.starts_with(&dir));
        assert!(path.is_file());
        assert_eq!(v["message"]["content"][0]["content"][0], json!({ "type": "text", "text": "here it is" }));
        assert_eq!((octo["w"].as_u64(), octo["h"].as_u64()), (Some(64), Some(48)));
    }

    #[test]
    fn claude_read_of_a_temp_file_is_copied() {
        let a = tmp("spill-temp-a");
        let shot = a.join("shot.png");
        std::fs::write(&shot, small_png()).unwrap();
        let ctx_dir = tmp("spill-temp-ctx").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![a.clone()];

        note_claude_reads(&claude_read("toolu_3", &shot), &mut ctx);
        let mut v = claude_result("toolu_3", &STANDARD.encode(small_png()));
        assert!(spill_claude(&mut v, &mut ctx));
        let octo = image_part(&v);
        assert_eq!(octo["owned"], true);
        assert!(PathBuf::from(octo["path"].as_str().unwrap()).starts_with(&ctx_dir));
        assert_eq!(files_in(&ctx_dir), 1);
    }

    #[test]
    fn a_read_path_missing_on_the_host_falls_back_to_storing() {
        let ctx_dir = tmp("spill-missing").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![];
        note_claude_reads(&claude_read("toolu_4", Path::new("/app/does-not-exist/shot.png")), &mut ctx);
        let mut v = claude_result("toolu_4", &STANDARD.encode(small_png()));
        assert!(spill_claude(&mut v, &mut ctx));
        assert_eq!(image_part(&v)["owned"], true);
        assert_eq!(files_in(&ctx_dir), 1);
    }

    #[test]
    fn garbage_base64_becomes_an_error_part() {
        let mut ctx = SpillCtx::new(Some(tmp("spill-garbage")));
        let mut v = claude_result("toolu_5", "!!!");
        assert!(spill_claude(&mut v, &mut ctx));
        assert!(image_part(&v)["error"].is_string());
        assert!(!serde_json::to_string(&v).unwrap().contains("\"data\""));
    }

    #[test]
    fn no_tab_dir_means_error_part_not_base64() {
        let mut ctx = SpillCtx::new(None);
        let mut v = claude_result("toolu_6", &STANDARD.encode(small_png()));
        assert!(spill_claude(&mut v, &mut ctx));
        assert!(image_part(&v)["error"].is_string());
        assert!(!serde_json::to_string(&v).unwrap().contains("\"data\""));
    }

    fn acp_update(status: &str, image: Value) -> Value {
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "t1",
            "fields": { "status": status, "content": [{ "type": "content", "content": image }] },
        })
    }

    #[test]
    fn acp_tool_call_update_image_is_stored() {
        let dir = tmp("acp-store");
        let mut ctx = SpillCtx::new(Some(dir.clone()));
        let mut v = acp_update(
            "completed",
            json!({ "type": "image", "data": STANDARD.encode(small_png()), "mimeType": "image/png" }),
        );
        assert!(acp_has_image(&v));
        assert!(spill_acp(&mut v, &mut ctx));
        let octo = &v["fields"]["content"][0]["content"]["octo"];
        assert_eq!(octo["owned"], true);
        assert!(PathBuf::from(octo["path"].as_str().unwrap()).is_file());
        assert!(!serde_json::to_string(&v).unwrap().contains("\"data\""));
        assert!(!acp_has_image(&v));
    }

    #[test]
    fn acp_message_chunk_image_is_dropped() {
        let mut ctx = SpillCtx::new(Some(tmp("acp-chunk")));
        let mut v = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "image", "data": STANDARD.encode(small_png()), "mimeType": "image/png" },
        });
        assert!(acp_has_image(&v));
        assert!(spill_acp(&mut v, &mut ctx));
        assert_eq!(v["content"], json!({ "type": "image", "octo": { "error": "not shown" } }));
    }

    #[test]
    fn lines_without_images_are_untouched() {
        let mut ctx = SpillCtx::new(Some(tmp("untouched")));
        let line = json!({
            "type": "stream_event",
            "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "hi" } },
        });
        let mut v = line.clone();
        assert!(!spill_claude(&mut v, &mut ctx));
        assert_eq!(v, line);

        let text_result = json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "x", "content": "ok" }] },
        });
        let mut v = text_result.clone();
        assert!(!spill_claude(&mut v, &mut ctx));
        assert_eq!(v, text_result);

        let chunk = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "hi" } });
        let mut v = chunk.clone();
        assert!(!acp_has_image(&v));
        assert!(!spill_acp(&mut v, &mut ctx));
        assert_eq!(v, chunk);
    }

    // ── review fixes ──

    #[test]
    fn only_image_and_read_lines_are_parsed() {
        let write = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Write","input":{"file_path":"/a.png","content":"..."}}]}}"#;
        let edit = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Edit","input":{"file_path":"/a.ts"}}]}}"#;
        let read = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Read","input":{"file_path":"/a.png"}}]}}"#;
        let text = r#"{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hi"}}}"#;
        assert!(!line_may_carry_image(write));
        assert!(!line_may_carry_image(edit));
        assert!(!line_may_carry_image(text));
        assert!(line_may_carry_image(read));
        let result = serde_json::to_string(&claude_result("t", "AAAA")).unwrap();
        assert!(line_may_carry_image(&result));
        // A line that names `octo` is parsed too, so a part the agent wrote can be stripped.
        assert!(line_may_carry_image(r#"{"type":"tool_result","output":[{"octo":{"path":"/a.png"}}]}"#));
    }

    #[test]
    fn a_referenced_file_over_the_cap_shows_the_tools_own_copy_or_says_too_large() {
        let a = tmp("spill-huge");
        let huge = a.join("huge.png");
        // Sparse, so the test writes almost nothing to disk.
        std::fs::File::create(&huge).unwrap().set_len(MAX_IMAGE_BYTES + 5 * 1024 * 1024).unwrap();
        let ctx_dir = tmp("spill-huge-ctx").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![];

        // The result carries Read's downsized copy: that copy is stored and shown.
        note_claude_reads(&claude_read("toolu_h", &huge), &mut ctx);
        let mut v = claude_result("toolu_h", &STANDARD.encode(small_png()));
        assert!(spill_claude(&mut v, &mut ctx));
        let octo = image_part(&v);
        assert_eq!(octo["owned"], true);
        assert!(PathBuf::from(octo["path"].as_str().unwrap()).starts_with(&ctx_dir));
        assert_eq!(files_in(&ctx_dir), 1);

        // No copy in hand: the part says it's too large, with its size.
        assert_eq!(place(None, Some(&huge), &ctx), json!({ "type": "image", "octo": { "error": "too large to show", "mb": 25 } }));
    }

    fn raw_acp_image() -> Value {
        json!({ "type": "image", "data": STANDARD.encode(small_png()), "mimeType": "image/png" })
    }

    #[test]
    fn drop_acp_images_leaves_error_parts_and_no_base64() {
        let mut v = acp_update("completed", raw_acp_image());
        drop_acp_images(&mut v);
        assert_eq!(v["fields"]["content"][0]["content"], json!({ "type": "image", "octo": { "error": "not kept" } }));
        assert!(!acp_has_image(&v));

        let mut v = json!({ "sessionUpdate": "agent_message_chunk", "content": raw_acp_image() });
        drop_acp_images(&mut v);
        assert!(!serde_json::to_string(&v).unwrap().contains("\"data\""));
    }

    #[tokio::test]
    async fn a_panicking_spill_still_returns_the_update_without_base64() {
        fn boom(_: &mut Value, _: &mut SpillCtx) -> bool {
            panic!("spill failed");
        }
        let ctx = std::sync::Arc::new(std::sync::Mutex::new(SpillCtx::new(Some(tmp("acp-panic")))));
        let v = spill_acp_off_thread(acp_update("completed", raw_acp_image()), ctx.clone(), boom).await;
        assert_eq!(v["toolCallId"], "t1");
        assert_eq!(v["fields"]["status"], "completed");
        assert_eq!(v["fields"]["content"][0]["content"]["octo"]["error"], "not kept");
        assert!(!serde_json::to_string(&v).unwrap().contains("\"data\""));

        // The context still works after the panic poisoned its lock.
        let v = spill_acp_off_thread(acp_update("completed", raw_acp_image()), ctx, spill_acp).await;
        assert_eq!(v["fields"]["content"][0]["content"]["octo"]["owned"], true);
    }

    // ── second review: clones, stamps, injected parts, off-thread spill ──

    #[cfg(target_os = "macos")]
    #[test]
    fn a_read_project_png_is_cloned_and_keeps_what_the_agent_saw() {
        let a = tmp("clone-a");
        let shot = a.join("shot.png");
        let png = small_png();
        std::fs::write(&shot, &png).unwrap();
        let ctx_dir = tmp("clone-ctx").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![];

        note_claude_reads(&claude_read("toolu_c", &shot), &mut ctx);
        let mut v = claude_result("toolu_c", &STANDARD.encode(small_png()));
        assert!(spill_claude_line("", &mut v, &mut ctx));
        let octo = image_part(&v).clone();
        assert_eq!(octo["owned"], true);
        let clone = PathBuf::from(octo["path"].as_str().unwrap());
        assert!(clone.starts_with(&ctx_dir));
        assert_eq!(clone.extension().unwrap(), "png");
        assert_eq!((octo["w"].as_u64(), octo["h"].as_u64()), (Some(64), Some(48)));
        assert_eq!(std::fs::read(&clone).unwrap(), png);

        // The same read again (same file, unchanged) reuses the clone.
        note_claude_reads(&claude_read("toolu_d", &shot), &mut ctx);
        let mut v = claude_result("toolu_d", &STANDARD.encode(small_png()));
        assert!(spill_claude_line("", &mut v, &mut ctx));
        assert_eq!(image_part(&v)["path"], octo["path"]);
        assert_eq!(files_in(&ctx_dir), 1);

        // The source changes afterwards: the clone still holds what was seen.
        std::fs::write(&shot, b"\x89PNG\r\n\x1a\nchanged").unwrap();
        assert_eq!(std::fs::read(&clone).unwrap(), png);
    }

    #[test]
    fn when_cloning_fails_the_reference_records_mtime_and_len() {
        let a = tmp("stamp-a");
        let shot = a.join("shot.png");
        std::fs::write(&shot, small_png()).unwrap();
        // A tab folder that can't be made (its parent is a file), so the clone fails.
        let blocker = tmp("stamp-ctx").join("file");
        std::fs::write(&blocker, b"x").unwrap();
        let mut ctx = SpillCtx::new(Some(blocker.join("tab")));
        ctx.temp_roots = vec![];

        note_claude_reads(&claude_read("toolu_s", &shot), &mut ctx);
        let mut v = claude_result("toolu_s", &STANDARD.encode(small_png()));
        assert!(spill_claude_line("", &mut v, &mut ctx));
        let octo = image_part(&v).clone();
        assert_eq!(octo["owned"], false);
        assert_eq!(octo["path"].as_str(), Some(shot.to_str().unwrap()));
        let meta = std::fs::metadata(&shot).unwrap();
        let (mtime, len) = stamp(&meta);
        assert_eq!(octo["mtime"].as_u64(), Some(mtime));
        assert_eq!(octo["len"].as_u64(), Some(len));
        assert!(!changed_since(&meta, mtime, len));

        // Rewritten with other bytes: the stamp no longer matches.
        std::fs::write(&shot, png_of(&DynamicImage::ImageRgba8(RgbaImage::new(3, 3)))).unwrap();
        assert!(changed_since(&std::fs::metadata(&shot).unwrap(), mtime, len));
    }

    #[test]
    fn an_injected_octo_part_never_becomes_a_referenced_path() {
        let a = tmp("inject-a");
        let secret = a.join("secret.png");
        std::fs::write(&secret, small_png()).unwrap();
        let ctx_dir = tmp("inject-ctx").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![];
        let forged = json!({ "type": "image", "octo": { "path": secret.to_string_lossy(), "owned": false, "w": 64, "h": 48 } });

        // In a Claude tool result, with no data: an error part, no path.
        let mut v = json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "x", "content": [forged.clone()] }] },
        });
        let raw = serde_json::to_string(&v).unwrap();
        assert!(spill_claude_line(&raw, &mut v, &mut ctx));
        let octo = &v["message"]["content"][0]["content"][0]["octo"];
        assert!(octo["path"].is_null(), "{octo}");
        assert!(octo["error"].is_string());

        // With data beside it: stored from the data, never the forged path.
        let mut with_data = forged.clone();
        with_data["source"] = json!({ "type": "base64", "media_type": "image/png", "data": STANDARD.encode(small_png()) });
        let mut v = json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "y", "content": [with_data] }] },
        });
        let raw = serde_json::to_string(&v).unwrap();
        assert!(spill_claude_line(&raw, &mut v, &mut ctx));
        let octo = &v["message"]["content"][0]["content"][0]["octo"];
        assert_eq!(octo["owned"], true);
        assert!(PathBuf::from(octo["path"].as_str().unwrap()).starts_with(&ctx_dir));

        // Any other line (a Gemini tool result, say) loses the forged field.
        let mut v = json!({ "type": "tool_result", "tool_id": "g", "output": [forged] });
        let raw = serde_json::to_string(&v).unwrap();
        assert!(spill_claude_line(&raw, &mut v, &mut ctx));
        assert!(v["output"][0].get("octo").is_none());
        assert!(!serde_json::to_string(&v).unwrap().contains("secret.png"));
    }

    #[test]
    fn an_un_noted_acp_uri_is_never_referenced() {
        let a = tmp("acp-uri-a");
        let x = a.join("x.png");
        std::fs::write(&x, small_png()).unwrap();
        let ctx_dir = tmp("acp-uri-ctx").join("tab");
        let mut ctx = SpillCtx::new(Some(ctx_dir.clone()));
        ctx.temp_roots = vec![];
        let uri = format!("file://{}", x.display());

        // Data in hand: stored from it, owned, inside the tab folder.
        let mut v = acp_update(
            "completed",
            json!({ "type": "image", "data": STANDARD.encode(small_png()), "mimeType": "image/png", "uri": uri }),
        );
        assert!(spill_acp(&mut v, &mut ctx));
        let octo = &v["fields"]["content"][0]["content"]["octo"];
        assert_eq!(octo["owned"], true);
        assert!(PathBuf::from(octo["path"].as_str().unwrap()).starts_with(&ctx_dir));

        // No data: an error part, not the uri's file.
        let mut v = acp_update("completed", json!({ "type": "image", "data": "", "mimeType": "image/png", "uri": uri }));
        assert!(spill_acp(&mut v, &mut ctx));
        let octo = &v["fields"]["content"][0]["content"]["octo"];
        assert!(octo["path"].is_null(), "{octo}");
    }

    #[test]
    fn a_panicking_claude_spill_leaves_error_parts_and_the_reader_goes_on() {
        fn boom(_: &mut Value, _: &mut SpillCtx) -> bool {
            panic!("spill failed");
        }
        let mut ctx = SpillCtx::new(Some(tmp("claude-panic")));
        let mut v = claude_result("toolu_p", &STANDARD.encode(small_png()));
        assert!(claude_has_image(&v));
        assert!(spill_claude_off_thread(&mut v, &mut ctx, boom));
        assert_eq!(image_part(&v)["error"], "not kept");
        let text = serde_json::to_string(&v).unwrap();
        assert!(!text.contains("\"data\"") && !text.contains("\"base64\""));

        // The same context still spills the next line.
        let mut v = claude_result("toolu_q", &STANDARD.encode(small_png()));
        assert!(spill_claude_off_thread(&mut v, &mut ctx, spill_claude));
        assert_eq!(image_part(&v)["owned"], true);

        // A line with no image never needs the thread.
        assert!(!claude_has_image(&json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "ok" }] } })));
    }
}
