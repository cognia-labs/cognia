//! The frozen frame: what the overlay shows, and what a confirmed selection is
//! cropped from.
//!
//! Two encodings are in play and they are deliberately different:
//!
//! - **For the overlay** the frame must reach the webview fast — the whole
//!   freeze has a 300 ms budget (plan §3). macOS ScreenCaptureKit already hands
//!   back a PNG, so it is passed straight through. On Windows `xcap` returns
//!   raw RGBA, and an uncompressed BMP is the format a browser decodes without
//!   the encoder spending a few hundred milliseconds compressing a 4K frame.
//! - **For the chat** the crop is a PNG — lossless, because a screenshot of
//!   text that has been through JPEG is a screenshot the model reads worse.
//!   Only when the PNG exceeds the attachment limit does it fall back to JPEG.

use std::io::Cursor;
use std::sync::Arc;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder, RgbaImage};
use parking_lot::Mutex;

use super::geometry::PixelRect;
use super::PickError;

/// The attachment limit the composer enforces (`COMPOSER_MAX_ATTACHMENT_BYTES`
/// in `lib/chat/attachments/prepare.ts`). A crop above it would only be
/// rejected by the composer, so it is caught here with a precise reason.
pub const MAX_RESULT_BYTES: usize = 10 * 1024 * 1024;

/// JPEG quality for the over-limit fallback: high enough that UI text stays
/// legible.
const FALLBACK_JPEG_QUALITY: u8 = 90;

/// Where the pixels of a frozen frame live.
#[derive(Clone)]
pub enum FrameSource {
    /// An encoded PNG (macOS). Decoded once, on first crop, and kept.
    Png {
        bytes: Arc<Vec<u8>>,
        decoded: Arc<Mutex<Option<Arc<RgbaImage>>>>,
    },
    /// Raw pixels (Windows).
    Rgba(Arc<RgbaImage>),
}

impl std::fmt::Debug for FrameSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameSource::Png { bytes, .. } => write!(f, "Png({} bytes)", bytes.len()),
            FrameSource::Rgba(image) => write!(f, "Rgba({}x{})", image.width(), image.height()),
        }
    }
}

/// One frozen display capture.
#[derive(Debug, Clone)]
pub struct FrozenFrame {
    pub pixel_width: u32,
    pub pixel_height: u32,
    /// The bytes the overlay loads, and their MIME type.
    pub overlay_bytes: Arc<Vec<u8>>,
    pub overlay_mime: &'static str,
    pub source: FrameSource,
}

impl FrozenFrame {
    /// A frame whose source is already a PNG. The overlay gets the same bytes.
    pub fn from_png(png: Vec<u8>, pixel_width: u32, pixel_height: u32) -> Self {
        let bytes = Arc::new(png);
        Self {
            pixel_width,
            pixel_height,
            overlay_bytes: Arc::clone(&bytes),
            overlay_mime: "image/png",
            source: FrameSource::Png {
                bytes,
                decoded: Arc::new(Mutex::new(None)),
            },
        }
    }

    /// A frame captured as raw pixels. The overlay gets an uncompressed BMP.
    pub fn from_rgba(image: RgbaImage) -> Self {
        let overlay = encode_bmp(&image);
        Self {
            pixel_width: image.width(),
            pixel_height: image.height(),
            overlay_bytes: Arc::new(overlay),
            overlay_mime: "image/bmp",
            source: FrameSource::Rgba(Arc::new(image)),
        }
    }

    fn pixels(&self) -> Result<Arc<RgbaImage>, PickError> {
        match &self.source {
            FrameSource::Rgba(image) => Ok(Arc::clone(image)),
            FrameSource::Png { bytes, decoded } => {
                let mut slot = decoded.lock();
                if let Some(image) = slot.as_ref() {
                    return Ok(Arc::clone(image));
                }
                let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
                    .map_err(|error| PickError::capture_failed(format!("decode frame: {error}")))?
                    .to_rgba8();
                if image.width() != self.pixel_width || image.height() != self.pixel_height {
                    return Err(PickError::capture_failed(
                        "frozen frame size does not match its geometry",
                    ));
                }
                let image = Arc::new(image);
                *slot = Some(Arc::clone(&image));
                Ok(image)
            }
        }
    }

    /// Crop and encode a confirmed selection.
    pub fn crop(&self, rect: PixelRect) -> Result<EncodedImage, PickError> {
        let pixels = self.pixels()?;
        if rect.width == 0
            || rect.height == 0
            || rect.x.saturating_add(rect.width) > pixels.width()
            || rect.y.saturating_add(rect.height) > pixels.height()
        {
            return Err(PickError::capture_failed(
                "selection is outside the frozen frame",
            ));
        }
        let cropped =
            image::imageops::crop_imm(&*pixels, rect.x, rect.y, rect.width, rect.height).to_image();
        encode_for_chat(&cropped)
    }
}

/// An encoded result image.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedImage {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

/// PNG first; JPEG when the PNG is over the attachment limit; `tooLarge` when
/// even that is.
pub fn encode_for_chat(image: &RgbaImage) -> Result<EncodedImage, PickError> {
    let png = encode_png(image)?;
    if png.len() <= MAX_RESULT_BYTES {
        return Ok(EncodedImage {
            bytes: png,
            mime: "image/png",
            width: image.width(),
            height: image.height(),
        });
    }
    let jpeg = encode_jpeg(image)?;
    if jpeg.len() <= MAX_RESULT_BYTES {
        return Ok(EncodedImage {
            bytes: jpeg,
            mime: "image/jpeg",
            width: image.width(),
            height: image.height(),
        });
    }
    Err(PickError::TooLarge)
}

/// Validate and normalize an image file returned by a system screenshot portal
/// (Linux Wayland). Preserves lossless PNG bytes directly when already within
/// [`MAX_RESULT_BYTES`]; otherwise re-encodes through [`encode_for_chat`] so
/// the attachment size limit and JPEG fallback apply identically.
pub fn encode_portal_image(raw_bytes: &[u8]) -> Result<EncodedImage, PickError> {
    let format = image::guess_format(raw_bytes).map_err(|error| {
        PickError::capture_failed(format!("unrecognised portal image: {error}"))
    })?;
    let decoded = image::load_from_memory_with_format(raw_bytes, format)
        .map_err(|error| PickError::capture_failed(format!("decode portal image: {error}")))?;
    let width = decoded.width();
    let height = decoded.height();
    if width == 0 || height == 0 {
        return Err(PickError::SelectionTooSmall);
    }
    if format == image::ImageFormat::Png && raw_bytes.len() <= MAX_RESULT_BYTES {
        return Ok(EncodedImage {
            bytes: raw_bytes.to_vec(),
            mime: "image/png",
            width,
            height,
        });
    }
    encode_for_chat(&decoded.to_rgba8())
}

fn encode_png(image: &RgbaImage) -> Result<Vec<u8>, PickError> {
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, CompressionType::Default, FilterType::Adaptive)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|error| PickError::capture_failed(format!("encode png: {error}")))?;
    Ok(out)
}

fn encode_jpeg(image: &RgbaImage) -> Result<Vec<u8>, PickError> {
    // JPEG has no alpha; a screen capture is opaque, so dropping it loses
    // nothing.
    let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
    let mut out = Cursor::new(Vec::new());
    JpegEncoder::new_with_quality(&mut out, FALLBACK_JPEG_QUALITY)
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|error| PickError::capture_failed(format!("encode jpeg: {error}")))?;
    Ok(out.into_inner())
}

/// Uncompressed, top-down, 32-bit BMP. Hand-written because the `image`
/// crate's BMP codec is not compiled into this build and the format is a
/// 54-byte header in front of BGRA rows.
pub fn encode_bmp(image: &RgbaImage) -> Vec<u8> {
    const FILE_HEADER: u32 = 14;
    const INFO_HEADER: u32 = 40;
    let width = image.width();
    let height = image.height();
    let pixel_bytes = width as u64 * height as u64 * 4;
    let offset = FILE_HEADER + INFO_HEADER;
    let total = u64::from(offset) + pixel_bytes;
    let mut out = Vec::with_capacity(total as usize);
    // BITMAPFILEHEADER
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&(total.min(u64::from(u32::MAX)) as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&offset.to_le_bytes());
    // BITMAPINFOHEADER
    out.extend_from_slice(&INFO_HEADER.to_le_bytes());
    out.extend_from_slice(&(width as i32).to_le_bytes());
    // Negative height: rows run top to bottom, so the RGBA buffer is written
    // in its natural order.
    out.extend_from_slice(&(-(height as i32)).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bits per pixel
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&(pixel_bytes.min(u64::from(u32::MAX)) as u32).to_le_bytes());
    out.extend_from_slice(&2835u32.to_le_bytes()); // 72 DPI
    out.extend_from_slice(&2835u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    for pixel in image.pixels() {
        let [r, g, b, _] = pixel.0;
        // A screen capture is opaque; writing 255 keeps decoders that do
        // honour the fourth byte from showing a transparent frame.
        out.extend_from_slice(&[b, g, r, 255]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn checker(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            if (x + y) % 2 == 0 {
                Rgba([255, 0, 0, 255])
            } else {
                Rgba([0, 0, 255, 255])
            }
        })
    }

    #[test]
    fn bmp_header_and_pixels_are_top_down_bgra() {
        let image = checker(3, 2);
        let bmp = encode_bmp(&image);
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(bmp.len(), 54 + 3 * 2 * 4);
        let height = i32::from_le_bytes(bmp[22..26].try_into().unwrap());
        assert_eq!(height, -2);
        // First pixel (0,0) is red → B,G,R,A = 0,0,255,255.
        assert_eq!(&bmp[54..58], &[0, 0, 255, 255]);
        // Second pixel (1,0) is blue → 255,0,0,255.
        assert_eq!(&bmp[58..62], &[255, 0, 0, 255]);
    }

    #[test]
    fn png_frames_crop_to_the_exact_pixels() {
        let image = checker(8, 8);
        let png = encode_png(&image).unwrap();
        let frame = FrozenFrame::from_png(png, 8, 8);
        let result = frame
            .crop(PixelRect {
                x: 1,
                y: 0,
                width: 3,
                height: 2,
            })
            .unwrap();
        assert_eq!(result.mime, "image/png");
        assert_eq!((result.width, result.height), (3, 2));
        let decoded = image::load_from_memory(&result.bytes).unwrap().to_rgba8();
        assert_eq!(decoded.get_pixel(0, 0).0, [0, 0, 255, 255]);
        assert_eq!(decoded.get_pixel(1, 0).0, [255, 0, 0, 255]);
    }

    #[test]
    fn rgba_frames_serve_bmp_to_the_overlay() {
        let frame = FrozenFrame::from_rgba(checker(4, 4));
        assert_eq!(frame.overlay_mime, "image/bmp");
        assert_eq!(&frame.overlay_bytes[0..2], b"BM");
        let crop = frame
            .crop(PixelRect {
                x: 0,
                y: 0,
                width: 4,
                height: 4,
            })
            .unwrap();
        assert_eq!((crop.width, crop.height), (4, 4));
    }

    #[test]
    fn crops_outside_the_frame_are_refused() {
        let frame = FrozenFrame::from_rgba(checker(4, 4));
        assert!(frame
            .crop(PixelRect {
                x: 2,
                y: 2,
                width: 4,
                height: 1
            })
            .is_err());
        assert!(frame
            .crop(PixelRect {
                x: 0,
                y: 0,
                width: 0,
                height: 1
            })
            .is_err());
    }

    #[test]
    fn a_png_whose_size_disagrees_with_its_geometry_is_refused() {
        let png = encode_png(&checker(4, 4)).unwrap();
        let frame = FrozenFrame::from_png(png, 8, 8);
        assert!(frame
            .crop(PixelRect {
                x: 0,
                y: 0,
                width: 2,
                height: 2
            })
            .is_err());
    }

    #[test]
    fn noisy_frames_fall_back_to_jpeg_only_past_the_limit() {
        // A small frame never needs the fallback.
        let encoded = encode_for_chat(&checker(16, 16)).unwrap();
        assert_eq!(encoded.mime, "image/png");
    }

    #[test]
    fn portal_png_within_limit_is_preserved_verbatim() {
        let png = encode_png(&checker(6, 4)).unwrap();
        let encoded = encode_portal_image(&png).unwrap();
        assert_eq!(encoded.mime, "image/png");
        assert_eq!((encoded.width, encoded.height), (6, 4));
        assert_eq!(encoded.bytes, png);
    }

    #[test]
    fn portal_jpeg_is_normalised_to_png_for_chat() {
        let jpeg = encode_jpeg(&checker(6, 4)).unwrap();
        let encoded = encode_portal_image(&jpeg).unwrap();
        assert_eq!(encoded.mime, "image/png");
        assert_eq!((encoded.width, encoded.height), (6, 4));
    }

    #[test]
    fn corrupt_portal_bytes_fail_cleanly() {
        assert!(matches!(
            encode_portal_image(b"not an image"),
            Err(PickError::CaptureFailed { .. })
        ));
    }
}
