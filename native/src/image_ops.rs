//! Pure Rust + static `libwebp` + SIMD `fast_image_resize` image engine for
//! `dsh-rust-optimize/attachment-image`.
//!
//! Replaces `sharp` / `libvips-cpp.so` with bounded off-event-loop Tokio
//! blocking tasks for:
//! - Fast header-only container probing (PNG, JPEG, WebP, GIF) with EXIF
//!   orientation, animation, retained-metadata, depth, colorspace, and alpha
//!   detection.
//! - Full raster admission decoding with pixel-count and per-side limits.
//! - Deterministic 8-bit sRGB normalization (EXIF rotation baked, metadata
//!   stripped, Lanczos3 SIMD downscale, WebP/JPEG quality ladder).
//! - Deterministic request-image resizing with adaptive shrink-to-fit byte-cap
//!   enforcement.

use std::borrow::Cow;
use std::io::Cursor;

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::metadata::Orientation;
use image::{ExtendedColorType, ImageFormat, ImageReader};
use napi::bindgen_prelude::*;
use napi_derive::napi;

const DEFAULT_QUALITIES: [u32; 3] = [85, 75, 60];
const WEBP_ENCODING_EFFORT: i32 = 0;
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Intrinsic metadata extracted from a supported image container.
#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeImageMeta {
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    pub orientation: u32,
    pub animated: bool,
    pub carries_metadata: bool,
    pub depth: String,
    pub space: String,
    pub has_alpha: bool,
}

/// Encoded WebP or JPEG output produced by normalization or request projection.
#[napi(object)]
pub struct NativeEncodedImage {
    pub data: Buffer,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
}

#[inline]
fn read_u16_endian(bytes: &[u8], offset: usize, little_endian: bool) -> Option<u16> {
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    let arr = [slice[0], slice[1]];
    Some(if little_endian {
        u16::from_le_bytes(arr)
    } else {
        u16::from_be_bytes(arr)
    })
}

#[inline]
fn read_u32_endian(bytes: &[u8], offset: usize, little_endian: bool) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    let arr = [slice[0], slice[1], slice[2], slice[3]];
    Some(if little_endian {
        u32::from_le_bytes(arr)
    } else {
        u32::from_be_bytes(arr)
    })
}

/// Extract EXIF IFD0 Orientation tag (`0x0112`, values `1..=8`) from a raw TIFF
/// header or an `Exif\0\0`-prefixed EXIF payload.
fn parse_tiff_orientation(raw: &[u8]) -> Option<u32> {
    let tiff = raw.strip_prefix(b"Exif\0\0").unwrap_or(raw);
    if tiff.len() < 8 {
        return None;
    }
    let little_endian = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    if read_u16_endian(tiff, 2, little_endian)? != 42 {
        return None;
    }
    let ifd0_offset = usize::try_from(read_u32_endian(tiff, 4, little_endian)?).ok()?;
    let entry_count = usize::from(read_u16_endian(tiff, ifd0_offset, little_endian)?).min(512);
    let entries_start = ifd0_offset.checked_add(2)?;
    for idx in 0..entry_count {
        let entry_offset = entries_start.checked_add(idx.checked_mul(12)?)?;
        if entry_offset.checked_add(12)? > tiff.len() {
            break;
        }
        let tag = read_u16_endian(tiff, entry_offset, little_endian)?;
        if tag != 0x0112 {
            continue;
        }
        let field_type = read_u16_endian(tiff, entry_offset + 2, little_endian)?;
        let count = read_u32_endian(tiff, entry_offset + 4, little_endian)?;
        if field_type == 3 && count >= 1 {
            let val = u32::from(read_u16_endian(tiff, entry_offset + 8, little_endian)?);
            if (1..=8).contains(&val) {
                return Some(val);
            }
        }
    }
    None
}

fn probe_png(data: &[u8]) -> std::result::Result<NativeImageMeta, String> {
    if data.len() < 33 || data[0..8] != PNG_SIGNATURE {
        return Err("INVALID_IMAGE: Invalid PNG header.".to_owned());
    }
    let ihdr_len = u32::from_be_bytes([data[8], data[9], data[10], data[11]]);
    if ihdr_len != 13 || &data[12..16] != b"IHDR" {
        return Err("INVALID_IMAGE: Missing or malformed PNG IHDR chunk.".to_owned());
    }
    let raw_width = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let raw_height = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    let bit_depth = data[24];
    let color_type = data[25];
    let compression = data[26];
    let filter = data[27];
    let interlace = data[28];

    if raw_width == 0 || raw_height == 0 || compression != 0 || filter != 0 || interlace > 1 {
        return Err("INVALID_IMAGE: Invalid PNG IHDR fields.".to_owned());
    }
    let valid_depth = match color_type {
        0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(bit_depth, 8 | 16),
        3 => matches!(bit_depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !valid_depth {
        return Err("INVALID_IMAGE: Invalid PNG color type or bit depth.".to_owned());
    }

    let mut has_alpha = matches!(color_type, 4 | 6);
    let mut animated = false;
    let mut carries_metadata = false;
    let mut orientation: u32 = 1;
    let depth = if bit_depth == 16 { "ushort" } else { "uchar" };
    let space = if bit_depth == 16 { "rgb16" } else { "srgb" };

    let mut pos = 33usize;
    while let Some(header_end) = pos.checked_add(8) {
        if header_end > data.len() {
            break;
        }
        let chunk_len =
            u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let chunk_type = &data[pos + 4..pos + 8];
        let Some(payload_end) = header_end.checked_add(chunk_len) else {
            break;
        };
        if payload_end > data.len() {
            break;
        }
        let payload = &data[header_end..payload_end];
        match chunk_type {
            b"IEND" => break,
            b"tRNS" => {
                has_alpha = true;
            }
            b"tEXt" | b"zTXt" | b"iTXt" | b"iCCP" => {
                carries_metadata = true;
            }
            b"eXIf" => {
                carries_metadata = true;
                if let Some(ori) = parse_tiff_orientation(payload) {
                    orientation = ori;
                }
            }
            b"acTL" if payload.len() >= 4 => {
                let num_frames =
                    u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                if num_frames > 1 {
                    animated = true;
                }
            }
            _ => {}
        }
        let Some(next) = payload_end.checked_add(4) else {
            break;
        };
        pos = next;
    }

    let (width, height) = if orientation >= 5 {
        (raw_height, raw_width)
    } else {
        (raw_width, raw_height)
    };
    Ok(NativeImageMeta {
        media_type: "image/png".to_owned(),
        width,
        height,
        orientation,
        animated,
        carries_metadata,
        depth: depth.to_owned(),
        space: space.to_owned(),
        has_alpha,
    })
}

fn probe_jpeg(data: &[u8]) -> std::result::Result<NativeImageMeta, String> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return Err("INVALID_IMAGE: Invalid JPEG SOI header.".to_owned());
    }

    let mut pos = 2usize;
    let mut sof: Option<(u32, u32, u8, u8)> = None;
    let mut carries_metadata = false;
    let mut orientation: u32 = 1;

    while pos < data.len() {
        if data[pos] != 0xFF {
            break;
        }
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            break;
        }
        let marker = data[pos];
        pos += 1;

        if marker == 0x00 || marker == 0xD9 || marker == 0xDA {
            break;
        }
        if matches!(marker, 0x01 | 0xD0..=0xD8) {
            continue;
        }
        if pos + 2 > data.len() {
            break;
        }
        let seg_len = usize::from(u16::from_be_bytes([data[pos], data[pos + 1]]));
        if seg_len < 2 {
            return Err("INVALID_IMAGE: Invalid JPEG segment length.".to_owned());
        }
        let payload_start = pos + 2;
        let Some(seg_end) = pos.checked_add(seg_len) else {
            break;
        };
        if seg_end > data.len() {
            break;
        }
        let payload = &data[payload_start..seg_end];

        match marker {
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                if sof.is_none() && payload.len() >= 6 {
                    let precision = payload[0];
                    let h = u32::from(u16::from_be_bytes([payload[1], payload[2]]));
                    let w = u32::from(u16::from_be_bytes([payload[3], payload[4]]));
                    let comps = payload[5];
                    sof = Some((w, h, precision, comps));
                }
            }
            0xE1 => {
                if let Some(exif_body) = payload.strip_prefix(b"Exif\0\0") {
                    carries_metadata = true;
                    if let Some(ori) = parse_tiff_orientation(exif_body) {
                        orientation = ori;
                    }
                } else if payload.starts_with(b"http://ns.adobe.com/xap/1.0/\0")
                    || payload.starts_with(b"http://ns.adobe.com/xmp/extension/\0")
                {
                    carries_metadata = true;
                }
            }
            0xE2 => {
                if payload.starts_with(b"ICC_PROFILE\0") {
                    carries_metadata = true;
                }
            }
            0xED | 0xFE => {
                carries_metadata = true;
            }
            _ => {}
        }
        pos = seg_end;
    }

    let Some((raw_width, raw_height, precision, comps)) = sof else {
        return Err("INVALID_IMAGE: Missing JPEG SOF header.".to_owned());
    };
    if raw_width == 0 || raw_height == 0 || !matches!(comps, 1 | 3 | 4) {
        return Err("INVALID_IMAGE: Invalid JPEG SOF dimensions or components.".to_owned());
    }
    let depth = if precision > 8 { "ushort" } else { "uchar" };
    let space = if comps == 4 { "cmyk" } else { "srgb" };
    let (width, height) = if orientation >= 5 {
        (raw_height, raw_width)
    } else {
        (raw_width, raw_height)
    };
    Ok(NativeImageMeta {
        media_type: "image/jpeg".to_owned(),
        width,
        height,
        orientation,
        animated: false,
        carries_metadata,
        depth: depth.to_owned(),
        space: space.to_owned(),
        has_alpha: false,
    })
}

fn probe_webp(data: &[u8]) -> std::result::Result<NativeImageMeta, String> {
    if data.len() < 12 || &data[0..4] != b"RIFF" || &data[8..12] != b"WEBP" {
        return Err("INVALID_IMAGE: Invalid WebP RIFF header.".to_owned());
    }

    let mut pos = 12usize;
    let mut raw_width: Option<u32> = None;
    let mut raw_height: Option<u32> = None;
    let mut has_alpha = false;
    let mut carries_metadata = false;
    let mut has_anim = false;
    let mut anmf_count: u32 = 0;
    let mut orientation: u32 = 1;

    while let Some(header_end) = pos.checked_add(8) {
        if header_end > data.len() {
            break;
        }
        let fourcc = &data[pos..pos + 4];
        let chunk_size =
            u32::from_le_bytes([data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]])
                as usize;
        let Some(payload_end) = header_end.checked_add(chunk_size) else {
            break;
        };
        let available_end = payload_end.min(data.len());
        let payload = &data[header_end..available_end];

        match fourcc {
            b"VP8X" => {
                if payload.len() >= 10 {
                    let flags = payload[0];
                    if (flags & 0x20) != 0 {
                        carries_metadata = true;
                    }
                    if (flags & 0x10) != 0 {
                        has_alpha = true;
                    }
                    if (flags & 0x08) != 0 {
                        carries_metadata = true;
                    }
                    if (flags & 0x04) != 0 {
                        carries_metadata = true;
                    }
                    if (flags & 0x02) != 0 {
                        has_anim = true;
                    }
                    let w = 1
                        + (u32::from(payload[4])
                            | (u32::from(payload[5]) << 8)
                            | (u32::from(payload[6]) << 16));
                    let h = 1
                        + (u32::from(payload[7])
                            | (u32::from(payload[8]) << 8)
                            | (u32::from(payload[9]) << 16));
                    raw_width = Some(w);
                    raw_height = Some(h);
                }
            }
            b"VP8 " => {
                if raw_width.is_none()
                    && payload.len() >= 10
                    && (payload[0] & 1) == 0
                    && payload[3] == 0x9D
                    && payload[4] == 0x01
                    && payload[5] == 0x2A
                {
                    let w = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3FFF);
                    let h = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3FFF);
                    raw_width = Some(w);
                    raw_height = Some(h);
                }
            }
            b"VP8L" => {
                if payload.len() >= 5 && payload[0] == 0x2F {
                    let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
                    let w = (bits & 0x3FFF) + 1;
                    let h = ((bits >> 14) & 0x3FFF) + 1;
                    if raw_width.is_none() {
                        raw_width = Some(w);
                        raw_height = Some(h);
                    }
                    if ((bits >> 28) & 1) != 0 {
                        has_alpha = true;
                    }
                }
            }
            b"ALPH" => {
                has_alpha = true;
            }
            b"ANIM" => {
                has_anim = true;
            }
            b"ANMF" => {
                anmf_count = anmf_count.saturating_add(1);
            }
            b"EXIF" => {
                carries_metadata = true;
                if let Some(ori) = parse_tiff_orientation(payload) {
                    orientation = ori;
                }
            }
            b"XMP " | b"ICCP" => {
                carries_metadata = true;
            }
            _ => {}
        }

        if payload_end > data.len() {
            break;
        }
        let padded = chunk_size.saturating_add(chunk_size & 1);
        let Some(next) = header_end.checked_add(padded) else {
            break;
        };
        pos = next;
    }

    let (Some(w0), Some(h0)) = (raw_width, raw_height) else {
        return Err("INVALID_IMAGE: Missing WebP bitstream header.".to_owned());
    };
    if w0 == 0 || h0 == 0 {
        return Err("INVALID_IMAGE: Invalid WebP dimensions.".to_owned());
    }
    let (width, height) = if orientation >= 5 { (h0, w0) } else { (w0, h0) };
    Ok(NativeImageMeta {
        media_type: "image/webp".to_owned(),
        width,
        height,
        orientation,
        animated: has_anim || anmf_count > 1,
        carries_metadata,
        depth: "uchar".to_owned(),
        space: "srgb".to_owned(),
        has_alpha,
    })
}

fn skip_gif_sub_blocks(data: &[u8], mut pos: usize) -> usize {
    while pos < data.len() {
        let block_len = usize::from(data[pos]);
        pos += 1;
        if block_len == 0 {
            break;
        }
        pos = pos.saturating_add(block_len);
    }
    pos
}

fn probe_gif(data: &[u8]) -> std::result::Result<NativeImageMeta, String> {
    if data.len() < 13 || (&data[0..6] != b"GIF87a" && &data[0..6] != b"GIF89a") {
        return Err("INVALID_IMAGE: Invalid GIF header.".to_owned());
    }
    let width = u32::from(u16::from_le_bytes([data[6], data[7]]));
    let height = u32::from(u16::from_le_bytes([data[8], data[9]]));
    if width == 0 || height == 0 {
        return Err("INVALID_IMAGE: Invalid GIF dimensions.".to_owned());
    }

    let packed = data[10];
    let mut pos = 13usize;
    if (packed & 0x80) != 0 {
        let gct_size = 3usize << (usize::from(packed & 0x07) + 1);
        pos = pos.saturating_add(gct_size);
    }

    let mut frame_count: u32 = 0;
    let mut carries_metadata = false;

    while pos < data.len() {
        match data[pos] {
            0x3B => break,
            0x2C => {
                frame_count = frame_count.saturating_add(1);
                if pos + 10 > data.len() {
                    break;
                }
                let img_packed = data[pos + 9];
                pos += 10;
                if (img_packed & 0x80) != 0 {
                    let lct_size = 3usize << (usize::from(img_packed & 0x07) + 1);
                    pos = pos.saturating_add(lct_size);
                }
                if pos >= data.len() {
                    break;
                }
                pos += 1; // LZW minimum code size
                pos = skip_gif_sub_blocks(data, pos);
            }
            0x21 => {
                if pos + 2 > data.len() {
                    break;
                }
                let label = data[pos + 1];
                pos += 2;
                if label == 0xFE
                    || (label == 0xFF
                        && pos + 12 <= data.len()
                        && data[pos] == 11
                        && &data[pos + 1..pos + 12] == b"XMP DataXMP")
                {
                    carries_metadata = true;
                }
                pos = skip_gif_sub_blocks(data, pos);
            }
            _ => break,
        }
    }

    // Both `image::codecs::gif::GifDecoder` and `libvips`'s `gifload` always
    // decode GIF frames to RGBA8, so GIFs report `has_alpha: true` and normalize
    // on the WebP ladder.
    Ok(NativeImageMeta {
        media_type: "image/gif".to_owned(),
        width,
        height,
        orientation: 1,
        animated: frame_count > 1,
        carries_metadata,
        depth: "uchar".to_owned(),
        space: "srgb".to_owned(),
        has_alpha: true,
    })
}

/// Fast header-only container probe for PNG, JPEG, WebP, and GIF.
fn probe_image_sync(data: &[u8]) -> std::result::Result<NativeImageMeta, String> {
    if data.is_empty() {
        return Err("INVALID_IMAGE: Image is empty.".to_owned());
    }
    if data.len() >= 8 && data[0..8] == PNG_SIGNATURE {
        return probe_png(data);
    }
    if data.len() >= 2 && data[0] == 0xFF && data[1] == 0xD8 {
        return probe_jpeg(data);
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return probe_webp(data);
    }
    if data.len() >= 6 && (&data[0..6] == b"GIF87a" || &data[0..6] == b"GIF89a") {
        return probe_gif(data);
    }
    Err("INVALID_IMAGE: Unsupported or malformed image data.".to_owned())
}

fn image_format_from_media_type(media_type: &str) -> std::result::Result<ImageFormat, String> {
    match media_type {
        "image/png" => Ok(ImageFormat::Png),
        "image/jpeg" => Ok(ImageFormat::Jpeg),
        "image/webp" => Ok(ImageFormat::WebP),
        "image/gif" => Ok(ImageFormat::Gif),
        _ => Err("INVALID_IMAGE: Unsupported image format.".to_owned()),
    }
}

fn decode_dynamic_image(
    data: &[u8],
    media_type: &str,
) -> std::result::Result<image::DynamicImage, String> {
    let format = image_format_from_media_type(media_type)?;
    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    reader.no_limits();
    reader
        .decode()
        .map_err(|e| format!("INVALID_IMAGE: Failed to decode image pixels: {e}"))
}

fn detect_image_sync(
    data: &[u8],
    max_pixels: Option<f64>,
    max_dimension: Option<u32>,
) -> std::result::Result<NativeImageMeta, String> {
    let meta = probe_image_sync(data)?;
    if let Some(limit) = max_pixels {
        let pixels = f64::from(meta.width) * f64::from(meta.height);
        if pixels > limit {
            return Err(format!(
                "IMAGE_TOO_MANY_PIXELS: Image pixels ({}x{}) exceed limit ({limit}).",
                meta.width, meta.height
            ));
        }
    }
    if let Some(limit) = max_dimension {
        if meta.width.max(meta.height) > limit {
            return Err(format!(
                "IMAGE_DIMENSION_TOO_LARGE: Image dimensions ({}x{}) exceed per-side limit ({limit}).",
                meta.width, meta.height
            ));
        }
    }
    let decoded = decode_dynamic_image(data, &meta.media_type)?;
    let decoded_bytes = usize::try_from(decoded.width())
        .unwrap_or(0)
        .saturating_mul(usize::try_from(decoded.height()).unwrap_or(0))
        .saturating_mul(4);
    drop(decoded);
    crate::maybe_trim_after_large_op(decoded_bytes);
    Ok(meta)
}

/// Exact port of `@deepseek-ai/dsh-attachment`'s `requestImageDimensions`.
fn request_image_dimensions(
    width: u32,
    height: u32,
    max_pixels: f64,
    max_width: f64,
    max_height: f64,
) -> (u32, u32) {
    let wf = f64::from(width);
    let hf = f64::from(height);
    let scale = 1.0_f64
        .min((max_pixels / (wf * hf)).sqrt())
        .min(max_width / wf)
        .min(max_height / hf);
    if !scale.is_finite() || scale >= 1.0 {
        return (width, height);
    }
    if width >= height {
        let mut pw = ((wf * scale).floor() as u32).max(1);
        let mut ph = ((f64::from(pw) * hf / wf).round() as u32).max(1);
        while f64::from(pw) * f64::from(ph) > max_pixels && pw > 1 {
            pw -= 1;
            ph = ((f64::from(pw) * hf / wf).round() as u32).max(1);
        }
        (pw, ph)
    } else {
        let mut ph = ((hf * scale).floor() as u32).max(1);
        let mut pw = ((f64::from(ph) * wf / hf).round() as u32).max(1);
        while f64::from(pw) * f64::from(ph) > max_pixels && ph > 1 {
            ph -= 1;
            pw = ((f64::from(ph) * wf / hf).round() as u32).max(1);
        }
        (pw, ph)
    }
}

/// Exact port of `@deepseek-ai/dsh-attachment`'s `longEdgeDimensions`.
fn long_edge_dimensions(width: u32, height: u32, long_edge: u32) -> (u32, u32) {
    if long_edge >= width.max(height) {
        return (width, height);
    }
    let wf = f64::from(width);
    let hf = f64::from(height);
    let le = f64::from(long_edge);
    if width >= height {
        let h = ((le * hf / wf).round() as u32).max(1);
        (long_edge.max(1), h)
    } else {
        let w = ((le * wf / hf).round() as u32).max(1);
        (w, long_edge.max(1))
    }
}

/// Fit `(src_w, src_h)` inside `(box_w, box_h)` preserving aspect ratio without enlarging.
fn fit_inside_without_enlargement(src_w: u32, src_h: u32, box_w: u32, box_h: u32) -> (u32, u32) {
    if src_w <= box_w && src_h <= box_h {
        return (src_w, src_h);
    }
    let scale = (f64::from(box_w) / f64::from(src_w))
        .min(f64::from(box_h) / f64::from(src_h))
        .min(1.0);
    let w = ((f64::from(src_w) * scale).round() as u32).clamp(1, box_w.max(1));
    let h = ((f64::from(src_h) * scale).round() as u32).clamp(1, box_h.max(1));
    (w, h)
}

fn decode_oriented_pixels(
    data: &[u8],
    meta: &NativeImageMeta,
) -> std::result::Result<(Vec<u8>, u32, u32, bool), String> {
    let mut img = decode_dynamic_image(data, &meta.media_type)?;
    if meta.orientation != 1 {
        if let Some(ori) = Orientation::from_exif(meta.orientation as u8) {
            img.apply_orientation(ori);
        }
    }
    if meta.has_alpha {
        let rgba = img.into_rgba8();
        let (w, h) = rgba.dimensions();
        Ok((rgba.into_raw(), w, h, true))
    } else {
        let rgb = img.into_rgb8();
        let (w, h) = rgb.dimensions();
        Ok((rgb.into_raw(), w, h, false))
    }
}

fn resize_pixels<'a>(
    src: &'a [u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    has_alpha: bool,
    resizer: &mut Resizer,
) -> std::result::Result<Cow<'a, [u8]>, String> {
    if src_w == dst_w && src_h == dst_h {
        return Ok(Cow::Borrowed(src));
    }
    let pixel_type = if has_alpha {
        PixelType::U8x4
    } else {
        PixelType::U8x3
    };
    let src_image = ImageRef::new(src_w, src_h, src, pixel_type)
        .map_err(|e| format!("Failed to construct resize source image: {e}"))?;
    let mut dst_image = Image::new(dst_w, dst_h, pixel_type);
    let options = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3))
        .use_alpha(has_alpha);
    resizer
        .resize(&src_image, &mut dst_image, &options)
        .map_err(|e| format!("Image resize failed: {e}"))?;
    Ok(Cow::Owned(dst_image.into_vec()))
}

fn encode_webp_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u32,
) -> std::result::Result<Vec<u8>, String> {
    let mut config =
        webp::WebPConfig::new().map_err(|()| "Failed to initialize WebPConfig.".to_owned())?;
    config.lossless = 0;
    config.alpha_compression = 1;
    config.quality = (quality.clamp(1, 100)) as f32;
    config.method = WEBP_ENCODING_EFFORT;

    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4);
    if rgba.len() < expected {
        return Err("RGBA buffer too small for WebP encoding.".to_owned());
    }
    let encoder = webp::Encoder::from_rgba(rgba, width, height);
    let mem = encoder
        .encode_advanced(&config)
        .map_err(|e| format!("WebP encoding failed: {e:?}"))?;
    Ok(mem.to_vec())
}

fn encode_jpeg_rgb(
    rgb: &[u8],
    width: u32,
    height: u32,
    quality: u32,
) -> std::result::Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let q = quality.clamp(1, 100) as u8;
    let mut encoder = JpegEncoder::new_with_quality(&mut out, q);
    encoder
        .encode(rgb, width, height, ExtendedColorType::Rgb8)
        .map_err(|e| format!("JPEG encoding failed: {e}"))?;
    Ok(out)
}

fn encode_with_ladder(
    pixels: &[u8],
    width: u32,
    height: u32,
    has_alpha: bool,
    target_bytes: f64,
    qualities: &[u32],
) -> std::result::Result<(Vec<u8>, &'static str, bool), String> {
    let ladder: &[u32] = if qualities.is_empty() {
        &DEFAULT_QUALITIES
    } else {
        qualities
    };
    let media_type = if has_alpha {
        "image/webp"
    } else {
        "image/jpeg"
    };

    let mut smallest: Option<Vec<u8>> = None;
    for &quality in ladder {
        let candidate = if has_alpha {
            encode_webp_rgba(pixels, width, height, quality)?
        } else {
            encode_jpeg_rgb(pixels, width, height, quality)?
        };
        if (candidate.len() as f64) <= target_bytes {
            let actual_alpha = if has_alpha {
                probe_webp(&candidate)
                    .map(|m| m.has_alpha)
                    .unwrap_or(has_alpha)
            } else {
                false
            };
            return Ok((candidate, media_type, actual_alpha));
        }
        let replace = smallest
            .as_ref()
            .is_none_or(|best| candidate.len() < best.len());
        if replace {
            smallest = Some(candidate);
        }
    }

    let Some(best) = smallest else {
        return Err("Image encoding requires at least one quality candidate.".to_owned());
    };
    let actual_alpha = if has_alpha {
        probe_webp(&best).map(|m| m.has_alpha).unwrap_or(has_alpha)
    } else {
        false
    };
    Ok((best, media_type, actual_alpha))
}

fn normalize_image_sync(
    data: &[u8],
    max_pixels: f64,
    max_dimension: u32,
    max_bytes: f64,
    qualities: &[u32],
) -> std::result::Result<(Vec<u8>, String, u32, u32, bool), String> {
    let meta = probe_image_sync(data)?;
    let (pixels, src_w, src_h, has_alpha) = decode_oriented_pixels(data, &meta)?;
    let decoded_len = pixels.len();

    let (bw, bh) = request_image_dimensions(src_w, src_h, max_pixels, f64::INFINITY, f64::INFINITY);
    let long_edge = bw.max(bh);
    let (box_w, box_h) = if long_edge <= max_dimension {
        (bw, bh)
    } else {
        let scale = f64::from(max_dimension) / f64::from(long_edge);
        (
            ((f64::from(bw) * scale).floor() as u32).max(1),
            ((f64::from(bh) * scale).floor() as u32).max(1),
        )
    };
    let (out_w, out_h) = fit_inside_without_enlargement(src_w, src_h, box_w, box_h);

    let mut resizer = Resizer::new();
    let resized = resize_pixels(&pixels, src_w, src_h, out_w, out_h, has_alpha, &mut resizer)?;
    let (encoded, media_type, actual_alpha) =
        encode_with_ladder(&resized, out_w, out_h, has_alpha, max_bytes, qualities)?;
    drop(resized);
    drop(pixels);
    crate::maybe_trim_after_large_op(decoded_len);
    Ok((encoded, media_type.to_owned(), out_w, out_h, actual_alpha))
}

#[allow(clippy::too_many_arguments)]
fn encode_request_image_sync(
    data: &[u8],
    target_width: u32,
    target_height: u32,
    max_image_bytes: f64,
    image_target_bytes: f64,
    min_shrink_factor: f64,
    byte_headroom: f64,
    qualities: &[u32],
    by_width: bool,
) -> std::result::Result<(Vec<u8>, String, u32, u32, bool), String> {
    if target_width == 0 || target_height == 0 {
        return Err("INVALID_IMAGE: Request target dimensions must be positive.".to_owned());
    }
    let meta = probe_image_sync(data)?;
    let (pixels, src_w, src_h, has_alpha) = decode_oriented_pixels(data, &meta)?;
    let decoded_len = pixels.len();

    let mut dims = long_edge_dimensions(
        src_w,
        src_h,
        if by_width {
            target_width
        } else {
            target_height
        },
    );
    if dims.0 > target_width || dims.1 > target_height {
        dims = request_image_dimensions(
            src_w,
            src_h,
            f64::INFINITY,
            f64::from(target_width),
            f64::from(target_height),
        );
    }

    let safe_min_shrink = if min_shrink_factor.is_finite() && min_shrink_factor > 1.0 {
        min_shrink_factor
    } else {
        1.1
    };
    let safe_headroom = if byte_headroom.is_finite() && byte_headroom > 0.0 && byte_headroom <= 1.0
    {
        byte_headroom
    } else {
        0.95
    };

    let mut resizer = Resizer::new();
    loop {
        let (out_w, out_h) = if by_width {
            if dims.0 >= src_w {
                (src_w, src_h)
            } else {
                let w = dims.0.clamp(1, target_width);
                let h = ((f64::from(w) * f64::from(src_h)) / f64::from(src_w))
                    .round()
                    .max(1.0) as u32;
                (w, h.clamp(1, target_height))
            }
        } else if dims.1 >= src_h {
            (src_w, src_h)
        } else {
            let h = dims.1.clamp(1, target_height);
            let w = ((f64::from(h) * f64::from(src_w)) / f64::from(src_h))
                .round()
                .max(1.0) as u32;
            (w.clamp(1, target_width), h)
        };

        let resized = resize_pixels(&pixels, src_w, src_h, out_w, out_h, has_alpha, &mut resizer)?;
        let (encoded, media_type, actual_alpha) = encode_with_ladder(
            &resized,
            out_w,
            out_h,
            has_alpha,
            image_target_bytes,
            qualities,
        )?;

        if (encoded.len() as f64) <= max_image_bytes {
            drop(resized);
            drop(pixels);
            crate::maybe_trim_after_large_op(decoded_len);
            return Ok((encoded, media_type.to_owned(), out_w, out_h, actual_alpha));
        }

        let long_edge = out_w.max(out_h);
        if long_edge <= 1 {
            drop(resized);
            drop(pixels);
            crate::maybe_trim_after_large_op(decoded_len);
            return Err(format!(
                "IMAGE_REQUEST_TOO_LARGE: Image still exceeds the {}-byte request limit at 1x1 pixels. Increase the image byte limit.",
                max_image_bytes as u64
            ));
        }

        let ratio = (encoded.len() as f64) / (safe_headroom * max_image_bytes);
        let est = if ratio.is_finite() && ratio > 0.0 {
            ratio.sqrt()
        } else {
            safe_min_shrink
        };
        let divisor = safe_min_shrink.max(est);
        let next_edge = ((f64::from(long_edge) / divisor).floor() as u32)
            .min(long_edge - 1)
            .max(1);
        dims = long_edge_dimensions(src_w, src_h, next_edge);
    }
}

/// Header-only container probe for PNG, JPEG, WebP, and GIF off the Node.js event loop.
#[napi]
pub async fn native_probe_image_async(data: Buffer) -> napi::Result<NativeImageMeta> {
    let owned: Vec<u8> = data.as_ref().to_vec();
    napi::tokio::task::spawn_blocking(move || probe_image_sync(&owned))
        .await
        .map_err(|e| napi::Error::from_reason(format!("native_probe_image_async join error: {e}")))?
        .map_err(napi::Error::from_reason)
}

/// Full admission probe + limit enforcement + raster pixel decode off the Node.js event loop.
#[napi]
pub async fn native_detect_image_async(
    data: Buffer,
    max_pixels: Option<f64>,
    max_dimension: Option<u32>,
) -> napi::Result<NativeImageMeta> {
    let owned: Vec<u8> = data.as_ref().to_vec();
    napi::tokio::task::spawn_blocking(move || detect_image_sync(&owned, max_pixels, max_dimension))
        .await
        .map_err(|e| {
            napi::Error::from_reason(format!("native_detect_image_async join error: {e}"))
        })?
        .map_err(napi::Error::from_reason)
}

/// Decode, orient, convert to 8-bit sRGB/sRGBA, downscale with SIMD Lanczos3,
/// and encode through the WebP/JPEG quality ladder off the Node.js event loop.
#[napi]
pub async fn native_normalize_image_async(
    data: Buffer,
    max_pixels: f64,
    max_dimension: u32,
    max_bytes: f64,
    qualities: Vec<u32>,
) -> napi::Result<NativeEncodedImage> {
    let owned: Vec<u8> = data.as_ref().to_vec();
    let (encoded, media_type, width, height, has_alpha) =
        napi::tokio::task::spawn_blocking(move || {
            normalize_image_sync(&owned, max_pixels, max_dimension, max_bytes, &qualities)
        })
        .await
        .map_err(|e| {
            napi::Error::from_reason(format!("native_normalize_image_async join error: {e}"))
        })?
        .map_err(napi::Error::from_reason)?;
    Ok(NativeEncodedImage {
        data: Buffer::from(encoded),
        media_type,
        width,
        height,
        has_alpha,
    })
}

/// Resize and encode one model-request image with adaptive byte-limit shrinking
/// off the Node.js event loop.
#[napi]
#[allow(clippy::too_many_arguments)]
pub async fn native_encode_request_image_async(
    data: Buffer,
    target_width: u32,
    target_height: u32,
    max_image_bytes: f64,
    image_target_bytes: f64,
    min_shrink_factor: f64,
    byte_headroom: f64,
    qualities: Vec<u32>,
    by_width: bool,
) -> napi::Result<NativeEncodedImage> {
    let owned: Vec<u8> = data.as_ref().to_vec();
    let (encoded, media_type, width, height, has_alpha) =
        napi::tokio::task::spawn_blocking(move || {
            encode_request_image_sync(
                &owned,
                target_width,
                target_height,
                max_image_bytes,
                image_target_bytes,
                min_shrink_factor,
                byte_headroom,
                &qualities,
                by_width,
            )
        })
        .await
        .map_err(|e| {
            napi::Error::from_reason(format!("native_encode_request_image_async join error: {e}"))
        })?
        .map_err(napi::Error::from_reason)?;
    Ok(NativeEncodedImage {
        data: Buffer::from(encoded),
        media_type,
        width,
        height,
        has_alpha,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::codecs::png::PngEncoder;
    use image::ImageEncoder;

    fn make_png_rgb(width: u32, height: u32) -> std::result::Result<Vec<u8>, String> {
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 3];
        let mut state: u32 = 0x2545_f491;
        for byte in &mut pixels {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            *byte = (state & 0xFF) as u8;
        }
        let mut out = Vec::new();
        let encoder = PngEncoder::new(&mut out);
        encoder
            .write_image(&pixels, width, height, ExtendedColorType::Rgb8)
            .map_err(|e| e.to_string())?;
        Ok(out)
    }

    fn make_png_rgba(
        width: u32,
        height: u32,
        alpha_val: u8,
    ) -> std::result::Result<Vec<u8>, String> {
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        let mut state: u32 = 0x2545_f491;
        for chunk in pixels.as_chunks_mut::<4>().0 {
            for ch in &mut chunk[0..3] {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                *ch = (state & 0xFF) as u8;
            }
            chunk[3] = alpha_val;
        }
        let mut out = Vec::new();
        let encoder = PngEncoder::new(&mut out);
        encoder
            .write_image(&pixels, width, height, ExtendedColorType::Rgba8)
            .map_err(|e| e.to_string())?;
        Ok(out)
    }

    fn inject_jpeg_exif_orientation(jpeg: &[u8], orientation: u16) -> Vec<u8> {
        // Minimal little-endian TIFF header + IFD0 with 1 entry (0x0112 SHORT orientation).
        let mut app1_payload = Vec::new();
        app1_payload.extend_from_slice(b"Exif\0\0");
        app1_payload.extend_from_slice(b"II");
        app1_payload.extend_from_slice(&42u16.to_le_bytes());
        app1_payload.extend_from_slice(&8u32.to_le_bytes()); // IFD0 offset = 8
        app1_payload.extend_from_slice(&1u16.to_le_bytes()); // 1 entry
        app1_payload.extend_from_slice(&0x0112u16.to_le_bytes()); // tag: Orientation
        app1_payload.extend_from_slice(&3u16.to_le_bytes()); // type: SHORT
        app1_payload.extend_from_slice(&1u32.to_le_bytes()); // count: 1
        app1_payload.extend_from_slice(&orientation.to_le_bytes());
        app1_payload.extend_from_slice(&0u16.to_le_bytes()); // padding
        app1_payload.extend_from_slice(&0u32.to_le_bytes()); // next IFD offset = 0

        let seg_len = (app1_payload.len() + 2) as u16;
        let mut out = Vec::with_capacity(jpeg.len() + app1_payload.len() + 4);
        out.extend_from_slice(&jpeg[0..2]); // SOI
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&seg_len.to_be_bytes());
        out.extend_from_slice(&app1_payload);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    fn make_two_frame_gif() -> Vec<u8> {
        let mut out = Vec::new();
        // GIF89a, 1x1, GCT with 2 colors (black, white)
        out.extend_from_slice(&[
            0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00,
            0x00, 0x00, 0xFF, 0xFF, 0xFF,
        ]);
        let frame: [u8; 23] = [
            0x21, 0xF9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2C, 0x00, 0x00, 0x00, 0x00, 0x01,
            0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
        ];
        out.extend_from_slice(&frame);
        out.extend_from_slice(&frame);
        out.push(0x3B);
        out
    }

    #[test]
    fn probes_and_detects_png_opaque_and_alpha() -> std::result::Result<(), String> {
        let opaque = make_png_rgb(12, 8)?;
        let meta = detect_image_sync(&opaque, Some(1000.0), Some(100))?;
        assert_eq!(meta.media_type, "image/png");
        assert_eq!(meta.width, 12);
        assert_eq!(meta.height, 8);
        assert_eq!(meta.orientation, 1);
        assert!(!meta.animated);
        assert!(!meta.carries_metadata);
        assert_eq!(meta.depth, "uchar");
        assert_eq!(meta.space, "srgb");
        assert!(!meta.has_alpha);

        let alpha = make_png_rgba(10, 6, 128)?;
        let alpha_meta = detect_image_sync(&alpha, None, None)?;
        assert!(alpha_meta.has_alpha);
        assert_eq!(alpha_meta.width, 10);
        assert_eq!(alpha_meta.height, 6);
        Ok(())
    }

    #[test]
    fn enforces_pixel_and_dimension_limits_and_rejects_corrupt_bytes(
    ) -> std::result::Result<(), String> {
        let png = make_png_rgb(10, 6)?;
        let err_px = detect_image_sync(&png, Some(59.0), None);
        assert!(err_px
            .err()
            .is_some_and(|m| m.starts_with("IMAGE_TOO_MANY_PIXELS:")));

        let err_dim = detect_image_sync(&png, None, Some(9));
        assert!(err_dim
            .err()
            .is_some_and(|m| m.starts_with("IMAGE_DIMENSION_TOO_LARGE:")));

        let truncated = &png[..png.len() / 2];
        assert!(probe_image_sync(truncated).is_ok());
        let err_trunc = detect_image_sync(truncated, None, None);
        assert!(err_trunc
            .err()
            .is_some_and(|m| m.starts_with("INVALID_IMAGE:")));

        let err_corrupt = detect_image_sync(&[1, 2, 3, 4], None, None);
        assert!(err_corrupt
            .err()
            .is_some_and(|m| m.starts_with("INVALID_IMAGE:")));
        Ok(())
    }

    #[test]
    fn handles_jpeg_exif_orientation_6_and_strips_metadata() -> std::result::Result<(), String> {
        let rgb = vec![42u8; 8 * 4 * 3];
        let clean_jpeg = encode_jpeg_rgb(&rgb, 8, 4, 85)?;
        let clean_meta = detect_image_sync(&clean_jpeg, None, None)?;
        assert_eq!(clean_meta.media_type, "image/jpeg");
        assert_eq!(clean_meta.width, 8);
        assert_eq!(clean_meta.height, 4);
        assert!(!clean_meta.carries_metadata);

        let oriented = inject_jpeg_exif_orientation(&clean_jpeg, 6);
        let oriented_meta = detect_image_sync(&oriented, None, None)?;
        assert_eq!(oriented_meta.orientation, 6);
        assert_eq!(oriented_meta.width, 4);
        assert_eq!(oriented_meta.height, 8);
        assert!(oriented_meta.carries_metadata);

        let (norm_bytes, norm_type, nw, nh, n_alpha) = normalize_image_sync(
            &oriented,
            2048.0 * 2048.0,
            8192,
            4.0 * 1024.0 * 1024.0,
            &[85, 75, 60],
        )?;
        assert_eq!(norm_type, "image/jpeg");
        assert_eq!((nw, nh), (4, 8));
        assert!(!n_alpha);

        let verified = detect_image_sync(&norm_bytes, None, None)?;
        assert_eq!(verified.width, 4);
        assert_eq!(verified.height, 8);
        assert_eq!(verified.orientation, 1);
        assert!(!verified.carries_metadata);
        Ok(())
    }

    #[test]
    fn detects_and_normalizes_animated_gif_and_alpha_webp() -> std::result::Result<(), String> {
        let gif = make_two_frame_gif();
        let gif_meta = detect_image_sync(&gif, None, None)?;
        assert_eq!(gif_meta.media_type, "image/gif");
        assert!(gif_meta.animated);
        assert!(gif_meta.has_alpha);

        let (gif_norm, gif_norm_type, gw, gh, _) = normalize_image_sync(
            &gif,
            2048.0 * 2048.0,
            8192,
            4.0 * 1024.0 * 1024.0,
            &[85, 75, 60],
        )?;
        assert_eq!(gif_norm_type, "image/webp");
        assert_eq!((gw, gh), (1, 1));
        let gif_verified = detect_image_sync(&gif_norm, None, None)?;
        assert_eq!(gif_verified.media_type, "image/webp");
        assert!(!gif_verified.animated);
        assert!(!gif_verified.carries_metadata);

        let alpha_png = make_png_rgba(32, 16, 120)?;
        let (webp_bytes, webp_type, ww, wh, w_alpha) = normalize_image_sync(
            &alpha_png,
            2048.0 * 2048.0,
            16,
            4.0 * 1024.0 * 1024.0,
            &[85, 75, 60],
        )?;
        assert_eq!(webp_type, "image/webp");
        assert_eq!((ww, wh), (16, 8));
        assert!(w_alpha);
        let webp_verified = detect_image_sync(&webp_bytes, None, None)?;
        assert_eq!(webp_verified.media_type, "image/webp");
        assert_eq!((webp_verified.width, webp_verified.height), (16, 8));
        assert!(webp_verified.has_alpha);
        assert!(!webp_verified.carries_metadata);
        Ok(())
    }

    #[test]
    fn request_image_shrink_loop_and_impossible_limit() -> std::result::Result<(), String> {
        let noisy_png = make_png_rgb(256, 128)?;
        let (req_bytes, req_type, rw, rh, r_alpha) = encode_request_image_sync(
            &noisy_png,
            256,
            128,
            2048.0,
            2048.0,
            1.1,
            0.95,
            &[85, 75, 60],
            true,
        )?;
        assert_eq!(req_type, "image/jpeg");
        assert!(!r_alpha);
        assert!(req_bytes.len() <= 2048);
        assert!(rw < 256);
        assert!(rh < 128);
        let verified = detect_image_sync(&req_bytes, None, None)?;
        assert_eq!((verified.width, verified.height), (rw, rh));

        let err_impossible = encode_request_image_sync(
            &noisy_png,
            256,
            128,
            1.0,
            1.0,
            1.1,
            0.95,
            &[85, 75, 60],
            true,
        );
        assert!(
            err_impossible.err().is_some_and(
                |m| m.starts_with("IMAGE_REQUEST_TOO_LARGE:") && m.contains("1x1 pixels")
            )
        );
        Ok(())
    }

    #[test]
    fn converts_16bit_png_and_detects_png_metadata_chunks() -> std::result::Result<(), String> {
        let pixels: Vec<u8> = vec![0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC]
            .into_iter()
            .cycle()
            .take(8 * 4 * 6)
            .collect();
        let mut png16 = Vec::new();
        PngEncoder::new(&mut png16)
            .write_image(&pixels, 8, 4, ExtendedColorType::Rgb16)
            .map_err(|e| e.to_string())?;

        let meta16 = detect_image_sync(&png16, None, None)?;
        assert_eq!(meta16.media_type, "image/png");
        assert_eq!(meta16.depth, "ushort");
        assert_eq!(meta16.space, "rgb16");
        assert!(!meta16.has_alpha);

        let (norm_bytes, norm_type, nw, nh, n_alpha) = normalize_image_sync(
            &png16,
            2048.0 * 2048.0,
            8192,
            4.0 * 1024.0 * 1024.0,
            &[85, 75, 60],
        )?;
        assert_eq!(norm_type, "image/jpeg");
        assert_eq!((nw, nh), (8, 4));
        assert!(!n_alpha);
        let verified = detect_image_sync(&norm_bytes, None, None)?;
        assert_eq!(verified.depth, "uchar");
        assert_eq!(verified.space, "srgb");
        Ok(())
    }

    #[test]
    fn webp_opaque_alpha_omission_and_portrait_request_resize() -> std::result::Result<(), String> {
        let all_opaque_rgba = make_png_rgba(32, 64, 255)?;
        let meta = detect_image_sync(&all_opaque_rgba, None, None)?;
        assert!(meta.has_alpha);

        let (req_bytes, req_type, rw, rh, _) = encode_request_image_sync(
            &all_opaque_rgba,
            16,
            32,
            1024.0 * 1024.0,
            1024.0 * 1024.0,
            1.1,
            0.95,
            &[85, 75, 60],
            false,
        )?;
        assert_eq!(req_type, "image/webp");
        assert_eq!((rw, rh), (16, 32));
        let verified = detect_image_sync(&req_bytes, None, None)?;
        assert_eq!(verified.media_type, "image/webp");
        assert_eq!((verified.width, verified.height), (16, 32));
        Ok(())
    }

    #[test]
    fn probes_animated_webp_header_and_metadata_flags() -> std::result::Result<(), String> {
        // Synthetic minimal RIFF/WEBP with VP8X (ANIM + EXIF flags) and ANIM chunk.
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&0u32.to_le_bytes()); // patched below
        webp.extend_from_slice(b"WEBP");
        // VP8X chunk (10 bytes): flags = 0x02 (ANIM) | 0x08 (EXIF) | 0x10 (ALPHA)
        webp.extend_from_slice(b"VP8X");
        webp.extend_from_slice(&10u32.to_le_bytes());
        webp.push(0x02 | 0x08 | 0x10);
        webp.extend_from_slice(&[0, 0, 0]);
        // width - 1 = 15 (16px), height - 1 = 7 (8px)
        webp.extend_from_slice(&[15, 0, 0]);
        webp.extend_from_slice(&[7, 0, 0]);
        // ANIM chunk (6 bytes)
        webp.extend_from_slice(b"ANIM");
        webp.extend_from_slice(&6u32.to_le_bytes());
        webp.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        let riff_len = (webp.len() - 8) as u32;
        webp[4..8].copy_from_slice(&riff_len.to_le_bytes());

        let meta = probe_image_sync(&webp)?;
        assert_eq!(meta.media_type, "image/webp");
        assert_eq!((meta.width, meta.height), (16, 8));
        assert!(meta.animated);
        assert!(meta.carries_metadata);
        assert!(meta.has_alpha);
        Ok(())
    }
}
