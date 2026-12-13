//! `.icns` from one PNG, in pure Rust. The spike showed macOS accepts an
//! `.icns` packed by hand with PNG elements `icp4` … `ic14` (evidence O10),
//! so no `iconutil` exec is needed: each element is the source resized to
//! that size and encoded as PNG.
//!
//! Format: the magic `icns`, the big-endian total length, then elements of
//! `[OSType][big-endian length including this 8-byte header][data]`.

use std::collections::BTreeMap;
use std::io::Cursor;

use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::imageops::{self, FilterType};
use image::{ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, Limits, RgbaImage};

use crate::error::EntryError;

/// Element types and their pixel sizes, as `iconutil` writes them for a full
/// iconset: 16, 32, 64, 128, 256, 512 and 1024, with the @2x aliases.
pub const ICNS_ELEMENTS: [([u8; 4], u32); 11] = [
    (*b"icp4", 16),
    (*b"icp5", 32),
    (*b"icp6", 64),
    (*b"ic07", 128),
    (*b"ic08", 256),
    (*b"ic09", 512),
    (*b"ic10", 1024),
    (*b"ic11", 32),
    (*b"ic12", 64),
    (*b"ic13", 256),
    (*b"ic14", 512),
];

/// Every size in [`ICNS_ELEMENTS`] is a power of two between these, so the
/// halving chain in [`icns_from_png`] produces each of them.
const LARGEST_ELEMENT: u32 = 1024;
const SMALLEST_ELEMENT: u32 = 16;

/// The host renders tiles at up to 1024×1024; the bound leaves room for an
/// uploaded image and keeps a hostile PNG from allocating gigabytes.
pub const MAX_ICON_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_ICON_SIDE: u32 = 4096;
/// Smaller sources are almost certainly not an icon.
pub const MIN_ICON_SIDE: u32 = 16;

fn reader(png: &[u8]) -> Result<ImageReader<Cursor<&[u8]>>, EntryError> {
    if png.len() > MAX_ICON_BYTES {
        return Err(EntryError::InvalidIcon(format!(
            "{} bytes is over the {MAX_ICON_BYTES}-byte limit",
            png.len()
        )));
    }
    let mut reader = ImageReader::with_format(Cursor::new(png), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_ICON_SIDE);
    limits.max_image_height = Some(MAX_ICON_SIDE);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    Ok(reader)
}

/// Check the PNG header and size without decoding the pixels, so a request
/// is refused before anything is written.
pub fn check_icon_png(png: &[u8]) -> Result<(u32, u32), EntryError> {
    let (width, height) = reader(png)?
        .into_dimensions()
        .map_err(|error| EntryError::InvalidIcon(error.to_string()))?;
    if width.max(height) < MIN_ICON_SIDE {
        return Err(EntryError::InvalidIcon(format!(
            "{width}×{height} is smaller than {MIN_ICON_SIDE} pixels"
        )));
    }
    Ok((width, height))
}

/// Decode, pad a non-square image onto a transparent square (never stretch
/// it), and return RGBA.
fn square_source(png: &[u8]) -> Result<RgbaImage, EntryError> {
    check_icon_png(png)?;
    let decoded = reader(png)?
        .decode()
        .map_err(|error| EntryError::InvalidIcon(error.to_string()))?
        .to_rgba8();
    let (width, height) = decoded.dimensions();
    if width == height {
        return Ok(decoded);
    }
    let side = width.max(height);
    let mut canvas = RgbaImage::new(side, side);
    imageops::overlay(
        &mut canvas,
        &decoded,
        i64::from((side - width) / 2),
        i64::from((side - height) / 2),
    );
    Ok(canvas)
}

fn encode_png(image: &RgbaImage) -> Result<Vec<u8>, EntryError> {
    let mut bytes = Vec::new();
    // `Best` costs seconds on a 1024² tile for a few kilobytes saved in a
    // file that is written once per build.
    PngEncoder::new_with_quality(&mut bytes, CompressionType::Default, PngFilter::Adaptive)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|error| EntryError::InvalidIcon(error.to_string()))?;
    Ok(bytes)
}

/// The `.icns` bytes for a PNG source.
pub fn icns_from_png(png: &[u8]) -> Result<Vec<u8>, EntryError> {
    let source = square_source(png)?;
    // A mipmap chain: one Lanczos pass to the largest size when the source
    // is another size, then each level halves the one above. A Lanczos pass
    // from the full source per size cost ~0.3 s each in a debug build (the
    // feature ships in debug builds first, decision D6); the chain costs
    // about as much as the first halving. Aliases share a size, so each size
    // is encoded once.
    let mut level = if source.width() == LARGEST_ELEMENT {
        source
    } else {
        imageops::resize(
            &source,
            LARGEST_ELEMENT,
            LARGEST_ELEMENT,
            FilterType::Lanczos3,
        )
    };
    let mut encoded: BTreeMap<u32, Vec<u8>> = BTreeMap::new();
    loop {
        let size = level.width();
        encoded.insert(size, encode_png(&level)?);
        if size <= SMALLEST_ELEMENT {
            break;
        }
        level = imageops::resize(&level, size / 2, size / 2, FilterType::Triangle);
    }
    let mut body = Vec::new();
    for (kind, size) in ICNS_ELEMENTS {
        let data = &encoded[&size];
        let length = u32::try_from(data.len() + 8)
            .map_err(|_| EntryError::InvalidIcon("an element is over 4 GiB".into()))?;
        body.extend_from_slice(&kind);
        body.extend_from_slice(&length.to_be_bytes());
        body.extend_from_slice(data);
    }
    let total = u32::try_from(body.len() + 8)
        .map_err(|_| EntryError::InvalidIcon("the icon file is over 4 GiB".into()))?;
    let mut icns = Vec::with_capacity(body.len() + 8);
    icns.extend_from_slice(b"icns");
    icns.extend_from_slice(&total.to_be_bytes());
    icns.extend_from_slice(&body);
    Ok(icns)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A PNG tile for tests: a coloured square with a lighter corner, so
    /// resizing has something to average.
    pub(crate) fn tile_png(width: u32, height: u32) -> Vec<u8> {
        let image = RgbaImage::from_fn(width, height, |x, y| {
            if x < width / 4 && y < height / 4 {
                image::Rgba([250, 250, 250, 255])
            } else {
                image::Rgba([40, 90, 200, 255])
            }
        });
        encode_png(&image).unwrap()
    }

    /// Parse an `.icns` into its elements, checking every length.
    pub(crate) fn parse_icns(bytes: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
        assert_eq!(&bytes[..4], b"icns");
        let total = u32::from_be_bytes(bytes[4..8].try_into().unwrap()) as usize;
        assert_eq!(total, bytes.len());
        let mut elements = Vec::new();
        let mut offset = 8;
        while offset < bytes.len() {
            let kind: [u8; 4] = bytes[offset..offset + 4].try_into().unwrap();
            let length =
                u32::from_be_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
            assert!(length >= 8 && offset + length <= bytes.len());
            elements.push((kind, bytes[offset + 8..offset + length].to_vec()));
            offset += length;
        }
        assert_eq!(offset, bytes.len());
        elements
    }

    fn png_size(data: &[u8]) -> (u32, u32) {
        assert_eq!(&data[..8], b"\x89PNG\r\n\x1a\n");
        image::load_from_memory_with_format(data, ImageFormat::Png)
            .unwrap()
            .to_rgba8()
            .dimensions()
    }

    #[test]
    fn every_element_is_a_png_of_its_size() {
        let icns = icns_from_png(&tile_png(1024, 1024)).unwrap();
        let elements = parse_icns(&icns);
        assert_eq!(elements.len(), ICNS_ELEMENTS.len());
        for ((kind, data), (expected_kind, size)) in elements.iter().zip(ICNS_ELEMENTS) {
            assert_eq!(kind, &expected_kind);
            assert_eq!(
                png_size(data),
                (size, size),
                "{}",
                String::from_utf8_lossy(kind)
            );
        }
        // Aliases of the same size carry identical bytes.
        assert_eq!(elements[1].1, elements[7].1);
    }

    #[test]
    fn every_element_size_is_on_the_halving_chain() {
        for (_, size) in ICNS_ELEMENTS {
            assert!(size.is_power_of_two());
            assert!((SMALLEST_ELEMENT..=LARGEST_ELEMENT).contains(&size));
        }
        // A source of another size goes through the one Lanczos pass first.
        let elements = parse_icns(&icns_from_png(&tile_png(300, 300)).unwrap());
        for ((_, data), (_, size)) in elements.iter().zip(ICNS_ELEMENTS) {
            assert_eq!(png_size(data), (size, size));
        }
    }

    #[test]
    fn a_non_square_source_is_padded_not_stretched() {
        let icns = icns_from_png(&tile_png(200, 100)).unwrap();
        let elements = parse_icns(&icns);
        let (_, data) = elements.iter().find(|(kind, _)| kind == b"ic07").unwrap();
        let image = image::load_from_memory_with_format(data, ImageFormat::Png)
            .unwrap()
            .to_rgba8();
        assert_eq!(image.dimensions(), (128, 128));
        // Top and bottom bands are transparent padding; the middle is opaque.
        assert_eq!(image.get_pixel(64, 2)[3], 0);
        assert_eq!(image.get_pixel(64, 125)[3], 0);
        assert_eq!(image.get_pixel(64, 64)[3], 255);
    }

    #[test]
    fn bad_sources_are_refused_before_decoding() {
        assert_eq!(
            icns_from_png(b"not a png").unwrap_err().code(),
            "desktop_entries_invalid_icon"
        );
        assert!(check_icon_png(&tile_png(8, 8)).is_err());
        assert!(check_icon_png(&vec![0u8; MAX_ICON_BYTES + 1]).is_err());
        assert!(check_icon_png(&tile_png(MAX_ICON_SIDE + 1, 16)).is_err());
        assert_eq!(check_icon_png(&tile_png(64, 32)).unwrap(), (64, 32));
    }
}
