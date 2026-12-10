//! Compact binary data-lane codec for the signaling relay.
//!
//! Wire-compatible Rust twin of `lib/signaling/binary-data.ts` and
//! `cognia-signaling-core::binary`:
//! - 18-byte fixed header: `[0xC1, 0x01, session_epoch_tag(u64 BE), seq(u64 BE)]`
//! - Independent HKDF-SHA-256 domain key (`"cognia-signaling-data|<role>|<epoch>"`)
//!   yielding 32-byte AES-256-GCM key + 12-byte `base_iv`
//! - TLS 1.3 `base_iv XOR (0u32 || seq_be)` per-frame nonce (zero per-frame SHA-256)
//! - Optional stateless per-frame `deflate-raw` via `flate2` with 1 MiB Zip Bomb guard
//!   and explicit `allow_compression` opt-in (false for credential/secret RPCs)

use std::io::{Read, Write};

use aes_gcm::{
    aead::{AeadInOut, KeyInit},
    Aes256Gcm, Nonce, Tag,
};
use cognia_signaling_core::proto::PeerRole;
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use hkdf::Hkdf;
use p256::PublicKey;
use sha2::{Digest, Sha256};

use super::envelope::{decode_canonical, EnvelopeError, EphemeralKey};

pub const BINARY_DATA_MAGIC: u8 = 0xC1;
pub const BINARY_DATA_OPCODE_RELAY: u8 = 0x01;
pub const BINARY_DATA_HEADER_BYTES: usize = 18;
pub const BINARY_DATA_MIN_CIPHERTEXT_BYTES: usize = 17;
pub const BINARY_DATA_MIN_FRAME_BYTES: usize =
    BINARY_DATA_HEADER_BYTES + BINARY_DATA_MIN_CIPHERTEXT_BYTES;
pub const BINARY_DATA_MAX_FRAME_BYTES: usize = 48 * 1024 + 256;
pub const BINARY_DATA_COMPRESS_THRESHOLD_BYTES: usize = 256;
pub const BINARY_DATA_MAX_DECOMPRESSED_BYTES: usize = 1024 * 1024;
pub const BINARY_DATA_INNER_FLAG_COMPRESSED: u8 = 0x01;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryDataKind {
    Text = 0,
    Binary = 1,
    Mux = 2,
}

impl BinaryDataKind {
    fn from_bits(bits: u8) -> Option<Self> {
        match bits {
            0 => Some(Self::Text),
            1 => Some(Self::Binary),
            2 => Some(Self::Mux),
            _ => None,
        }
    }
}

#[derive(Clone)]
pub struct BinaryDataDirectionMaterial {
    pub key: [u8; 32],
    pub base_iv: [u8; 12],
    cipher: Aes256Gcm,
}

impl std::fmt::Debug for BinaryDataDirectionMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BinaryDataDirectionMaterial")
            .field("base_iv", &self.base_iv)
            .finish_non_exhaustive()
    }
}

impl BinaryDataDirectionMaterial {
    /// Construct direction material and pre-expand the AES-256-GCM key schedule
    /// once per session so hot-path frames never re-expand round keys.
    pub fn new(key: [u8; 32], base_iv: [u8; 12]) -> Result<Self, EnvelopeError> {
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| EnvelopeError::InvalidKey)?;
        Ok(Self {
            key,
            base_iv,
            cipher,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryDataDecodedFrame {
    pub session_epoch_tag: u64,
    pub seq: u64,
    pub kind: BinaryDataKind,
    pub compressed: bool,
    pub payload: Vec<u8>,
}

pub fn compute_session_epoch_tag(session_id: &str, epoch: &str) -> u64 {
    let digest = Sha256::digest(format!("{session_id}|{epoch}").as_bytes());
    u64::from_be_bytes(digest[..8].try_into().expect("8-byte prefix"))
}

pub fn derive_binary_data_direction_material(
    ephemeral: &EphemeralKey,
    peer_public_key: &str,
    room_id: &str,
    sender_role: PeerRole,
    epoch: &str,
) -> Result<BinaryDataDirectionMaterial, EnvelopeError> {
    let peer = PublicKey::from_sec1_bytes(&decode_canonical(peer_public_key)?)
        .map_err(|_| EnvelopeError::InvalidPublicKey)?;
    let shared = ephemeral.diffie_hellman_raw(&peer);
    let salt = Sha256::digest(room_id.as_bytes());
    let info = format!("cognia-signaling-data|{}|{}", sender_role.as_str(), epoch);
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), &shared);
    let mut material = [0u8; 44];
    hkdf.expand(info.as_bytes(), &mut material)
        .map_err(|_| EnvelopeError::InvalidKey)?;
    let mut key = [0u8; 32];
    let mut base_iv = [0u8; 12];
    key.copy_from_slice(&material[..32]);
    base_iv.copy_from_slice(&material[32..44]);
    BinaryDataDirectionMaterial::new(key, base_iv)
}

pub fn derive_binary_data_nonce(base_iv: &[u8; 12], seq: u64) -> [u8; 12] {
    let mut nonce = *base_iv;
    let seq_bytes = seq.to_be_bytes();
    for i in 0..8 {
        nonce[4 + i] ^= seq_bytes[i];
    }
    nonce
}

/// Build AAD into a stack buffer on the hot path (zero heap allocation for
/// typical <= 256-byte room/session/epoch tuples), falling back to a `Vec` only
/// for unusually long identifiers.
fn with_aad<R>(
    room_id: &str,
    sender_role: PeerRole,
    session_id: &str,
    epoch: &str,
    header: &[u8; BINARY_DATA_HEADER_BYTES],
    f: impl FnOnce(&[u8]) -> R,
) -> R {
    const PREFIX: &[u8] = b"cognia-relay-data|";
    let role_bytes = sender_role.as_str().as_bytes();
    let total = PREFIX.len()
        + room_id.len()
        + 1
        + role_bytes.len()
        + 1
        + session_id.len()
        + 1
        + epoch.len()
        + 1
        + BINARY_DATA_HEADER_BYTES;
    if total <= 256 {
        let mut stack = [0u8; 256];
        let mut pos = 0;
        for part in [
            PREFIX,
            room_id.as_bytes(),
            b"|",
            role_bytes,
            b"|",
            session_id.as_bytes(),
            b"|",
            epoch.as_bytes(),
            b"|",
            header.as_slice(),
        ] {
            stack[pos..pos + part.len()].copy_from_slice(part);
            pos += part.len();
        }
        f(&stack[..pos])
    } else {
        let mut heap = Vec::with_capacity(total);
        for part in [
            PREFIX,
            room_id.as_bytes(),
            b"|",
            role_bytes,
            b"|",
            session_id.as_bytes(),
            b"|",
            epoch.as_bytes(),
            b"|",
            header.as_slice(),
        ] {
            heap.extend_from_slice(part);
        }
        f(&heap)
    }
}

pub fn is_binary_data_frame(bytes: &[u8]) -> bool {
    bytes.len() >= BINARY_DATA_MIN_FRAME_BYTES
        && bytes[0] == BINARY_DATA_MAGIC
        && bytes[1] == BINARY_DATA_OPCODE_RELAY
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_binary_data_frame(
    room_id: &str,
    sender_role: PeerRole,
    session_id: &str,
    epoch: &str,
    session_epoch_tag: u64,
    seq: u64,
    kind: BinaryDataKind,
    payload: &[u8],
    material: &BinaryDataDirectionMaterial,
    allow_compression: bool,
) -> Result<Vec<u8>, EnvelopeError> {
    if seq == 0 {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let compressed_buf = if allow_compression
        && kind == BinaryDataKind::Text
        && payload.len() > BINARY_DATA_COMPRESS_THRESHOLD_BYTES
    {
        let mut encoder = DeflateEncoder::new(
            Vec::with_capacity(payload.len() / 2 + 64),
            Compression::fast(),
        );
        if encoder.write_all(payload).is_ok() {
            encoder
                .finish()
                .ok()
                .filter(|deflated| deflated.len() < payload.len())
        } else {
            None
        }
    } else {
        None
    };

    let (body, compressed): (&[u8], bool) = match compressed_buf.as_deref() {
        Some(deflated) => (deflated, true),
        None => (payload, false),
    };

    let total_wire_len = BINARY_DATA_HEADER_BYTES + 1 + body.len() + 16;
    if total_wire_len > BINARY_DATA_MAX_FRAME_BYTES {
        return Err(EnvelopeError::InvalidEnvelope);
    }

    let inner_flags =
        ((kind as u8) << 1) | if compressed { BINARY_DATA_INNER_FLAG_COMPRESSED } else { 0 };

    let mut header = [0u8; BINARY_DATA_HEADER_BYTES];
    header[0] = BINARY_DATA_MAGIC;
    header[1] = BINARY_DATA_OPCODE_RELAY;
    header[2..10].copy_from_slice(&session_epoch_tag.to_be_bytes());
    header[10..18].copy_from_slice(&seq.to_be_bytes());

    // Single allocation: [18 B header][1 B inner_flags][body][16 B GCM tag]
    let mut wire = Vec::with_capacity(total_wire_len);
    wire.extend_from_slice(&header);
    wire.push(inner_flags);
    wire.extend_from_slice(body);

    let nonce = Nonce::from(derive_binary_data_nonce(&material.base_iv, seq));
    let tag = with_aad(room_id, sender_role, session_id, epoch, &header, |aad| {
        material
            .cipher
            .encrypt_inout_detached(&nonce, aad, (&mut wire[BINARY_DATA_HEADER_BYTES..]).into())
    })
    .map_err(|_| EnvelopeError::Encrypt)?;
    wire.extend_from_slice(tag.as_slice());
    Ok(wire)
}

pub fn decrypt_binary_data_frame(
    wire: &[u8],
    room_id: &str,
    expected_sender_role: PeerRole,
    expected_session_id: &str,
    expected_epoch: &str,
    expected_session_epoch_tag: u64,
    material: &BinaryDataDirectionMaterial,
) -> Result<BinaryDataDecodedFrame, EnvelopeError> {
    if !is_binary_data_frame(wire) || wire.len() > BINARY_DATA_MAX_FRAME_BYTES {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let header: [u8; BINARY_DATA_HEADER_BYTES] = wire[..BINARY_DATA_HEADER_BYTES]
        .try_into()
        .map_err(|_| EnvelopeError::InvalidEnvelope)?;
    let session_epoch_tag = u64::from_be_bytes(header[2..10].try_into().unwrap());
    let seq = u64::from_be_bytes(header[10..18].try_into().unwrap());
    if seq == 0 || session_epoch_tag != expected_session_epoch_tag {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let ciphertext = &wire[BINARY_DATA_HEADER_BYTES..];
    if ciphertext.len() < BINARY_DATA_MIN_CIPHERTEXT_BYTES {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let ct_body_len = ciphertext.len() - 16;
    let tag_bytes: [u8; 16] = ciphertext[ct_body_len..]
        .try_into()
        .map_err(|_| EnvelopeError::InvalidEnvelope)?;
    let tag = Tag::from(tag_bytes);
    let nonce = Nonce::from(derive_binary_data_nonce(&material.base_iv, seq));

    // Single allocation for in-place AEAD decryption.
    let mut plaintext = Vec::with_capacity(ct_body_len);
    plaintext.extend_from_slice(&ciphertext[..ct_body_len]);
    with_aad(
        room_id,
        expected_sender_role,
        expected_session_id,
        expected_epoch,
        &header,
        |aad| {
            material
                .cipher
                .decrypt_inout_detached(&nonce, aad, (&mut plaintext[..]).into(), &tag)
        },
    )
    .map_err(|_| EnvelopeError::Decrypt)?;

    if plaintext.is_empty() {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let inner_flags = plaintext[0];
    let compressed = (inner_flags & BINARY_DATA_INNER_FLAG_COMPRESSED) != 0;
    let kind = BinaryDataKind::from_bits((inner_flags >> 1) & 0x03)
        .ok_or(EnvelopeError::InvalidEnvelope)?;
    let payload = if !compressed {
        // Reuse the decrypted buffer directly (zero second allocation).
        let payload_len = plaintext.len() - 1;
        plaintext.copy_within(1.., 0);
        plaintext.truncate(payload_len);
        plaintext
    } else {
        // Zip Bomb guard: read at most MAX_DECOMPRESSED_BYTES + 1 bytes.
        let body = &plaintext[1..];
        let mut decoder =
            DeflateDecoder::new(body).take((BINARY_DATA_MAX_DECOMPRESSED_BYTES + 1) as u64);
        let mut out = Vec::with_capacity((body.len().saturating_mul(4)).min(64 * 1024));
        decoder
            .read_to_end(&mut out)
            .map_err(|_| EnvelopeError::Decrypt)?;
        if out.len() > BINARY_DATA_MAX_DECOMPRESSED_BYTES {
            return Err(EnvelopeError::InvalidEnvelope);
        }
        out
    };
    Ok(BinaryDataDecodedFrame {
        session_epoch_tag,
        seq,
        kind,
        compressed,
        payload,
    })
}

#[derive(Debug, Default)]
pub struct BinaryDataReplayWindow {
    last_seq: u64,
}

impl BinaryDataReplayWindow {
    pub fn observe(&mut self, seq: u64) -> Result<(), EnvelopeError> {
        if seq == 0 || seq <= self.last_seq {
            return Err(EnvelopeError::Replay);
        }
        self.last_seq = seq;
        Ok(())
    }

    pub fn reset(&mut self) {
        self.last_seq = 0;
    }
}


use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use super::relay_mux::{RelayMuxChannel, RelayMuxFrame};

const BINARY_MUX_OP_OPEN: u8 = 0x01;
const BINARY_MUX_OP_DATA: u8 = 0x02;
const BINARY_MUX_OP_CREDIT: u8 = 0x03;
const BINARY_MUX_OP_CLOSE: u8 = 0x04;
const BINARY_MUX_DATA_FLAG_TEXT: u8 = 0x01;

fn mux_channel_to_u8(ch: RelayMuxChannel) -> u8 {
    match ch {
        RelayMuxChannel::Terminal => 0,
        RelayMuxChannel::Worker => 1,
        RelayMuxChannel::Rfb => 2,
    }
}

fn mux_channel_from_u8(byte: u8) -> Option<RelayMuxChannel> {
    match byte {
        0 => Some(RelayMuxChannel::Terminal),
        1 => Some(RelayMuxChannel::Worker),
        2 => Some(RelayMuxChannel::Rfb),
        _ => None,
    }
}

/// Encode a [`RelayMuxFrame`] directly into compact binary without Base64:
/// - Open   (10 B): `[0x01, stream_id(4), channel(1), window(4)]`
/// - Data   (14 B + raw): `[0x02, stream_id(4), seq(8), flags(1), raw_bytes...]`
/// - Credit (9 B):  `[0x03, stream_id(4), bytes(4)]`
/// - Close  (5 B + utf8): `[0x04, stream_id(4), reason_utf8...]`
pub fn encode_binary_mux_frame(frame: &RelayMuxFrame) -> Result<Vec<u8>, EnvelopeError> {
    match frame {
        RelayMuxFrame::Open {
            stream_id,
            channel,
            window,
        } => {
            let mut out = Vec::with_capacity(10);
            out.push(BINARY_MUX_OP_OPEN);
            out.extend_from_slice(&stream_id.to_be_bytes());
            out.push(mux_channel_to_u8(*channel));
            out.extend_from_slice(&window.unwrap_or(0).to_be_bytes());
            Ok(out)
        }
        RelayMuxFrame::Data {
            stream_id,
            seq,
            text,
            b64,
            raw,
        } => {
            let decoded_fallback;
            let raw_slice: &[u8] = if let Some(bytes) = raw.as_deref() {
                bytes
            } else if b64.is_empty() {
                &[]
            } else {
                decoded_fallback = URL_SAFE_NO_PAD
                    .decode(b64.as_bytes())
                    .map_err(|_| EnvelopeError::InvalidEnvelope)?;
                &decoded_fallback
            };
            let mut out = Vec::with_capacity(14 + raw_slice.len());
            out.push(BINARY_MUX_OP_DATA);
            out.extend_from_slice(&stream_id.to_be_bytes());
            out.extend_from_slice(&seq.to_be_bytes());
            out.push(if *text { BINARY_MUX_DATA_FLAG_TEXT } else { 0 });
            out.extend_from_slice(raw_slice);
            Ok(out)
        }
        RelayMuxFrame::Credit { stream_id, bytes } => {
            let mut out = Vec::with_capacity(9);
            out.push(BINARY_MUX_OP_CREDIT);
            out.extend_from_slice(&stream_id.to_be_bytes());
            out.extend_from_slice(&bytes.to_be_bytes());
            Ok(out)
        }
        RelayMuxFrame::Close { stream_id, reason } => {
            let reason_bytes = reason.as_deref().unwrap_or("").as_bytes();
            let mut out = Vec::with_capacity(5 + reason_bytes.len());
            out.push(BINARY_MUX_OP_CLOSE);
            out.extend_from_slice(&stream_id.to_be_bytes());
            out.extend_from_slice(reason_bytes);
            Ok(out)
        }
    }
}

/// Decode a compact binary mux payload back into a [`RelayMuxFrame`].
pub fn decode_binary_mux_frame(bytes: &[u8]) -> Result<RelayMuxFrame, EnvelopeError> {
    if bytes.len() < 5 {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let op = bytes[0];
    let stream_id = u32::from_be_bytes(bytes[1..5].try_into().unwrap());
    match op {
        BINARY_MUX_OP_OPEN => {
            if bytes.len() != 10 {
                return Err(EnvelopeError::InvalidEnvelope);
            }
            let channel = mux_channel_from_u8(bytes[5]).ok_or(EnvelopeError::InvalidEnvelope)?;
            let win = u32::from_be_bytes(bytes[6..10].try_into().unwrap());
            Ok(RelayMuxFrame::Open {
                stream_id,
                channel,
                window: (win > 0).then_some(win),
            })
        }
        BINARY_MUX_OP_DATA => {
            if bytes.len() < 14 {
                return Err(EnvelopeError::InvalidEnvelope);
            }
            let seq = u64::from_be_bytes(bytes[5..13].try_into().unwrap());
            let text = (bytes[13] & BINARY_MUX_DATA_FLAG_TEXT) != 0;
            Ok(RelayMuxFrame::data_raw(
                stream_id,
                seq,
                text,
                bytes[14..].to_vec(),
            ))
        }
        BINARY_MUX_OP_CREDIT => {
            if bytes.len() != 9 {
                return Err(EnvelopeError::InvalidEnvelope);
            }
            let credit_bytes = u32::from_be_bytes(bytes[5..9].try_into().unwrap());
            Ok(RelayMuxFrame::Credit {
                stream_id,
                bytes: credit_bytes,
            })
        }
        BINARY_MUX_OP_CLOSE => {
            let reason = if bytes.len() > 5 {
                Some(String::from_utf8_lossy(&bytes[5..]).into_owned())
            } else {
                None
            };
            Ok(RelayMuxFrame::Close { stream_id, reason })
        }
        _ => Err(EnvelopeError::InvalidEnvelope),
    }
}

/// Conservative BREACH guard: disables stateless compression when a JSON frame
/// appears to carry credentials, secrets, auth tokens, or keyring/push/TURN config.
fn contains_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let n = needle_lower.len();
    if n == 0 || haystack.len() < n {
        return false;
    }
    let first = needle_lower[0];
    let mut i = 0;
    let limit = haystack.len() - n;
    while i <= limit {
        if haystack[i].to_ascii_lowercase() == first
            && haystack[i..i + n].eq_ignore_ascii_case(needle_lower)
        {
            return true;
        }
        i += 1;
    }
    false
}

pub fn is_sensitive_json_payload(bytes: &[u8]) -> bool {
    if std::str::from_utf8(bytes).is_err() {
        return true;
    }
    const SENSITIVE_MARKERS: &[&[u8]] = &[
        b"secret",
        b"credential",
        b"password",
        b"apikey",
        b"api_key",
        b"access_token",
        b"refresh_token",
        b"privatekey",
        b"private_key",
        b"keyring",
        b"authorization",
        b"cookie",
        b"turn_provision",
        b"push_cred",
    ];
    SENSITIVE_MARKERS
        .iter()
        .any(|marker| contains_ascii_case_insensitive(bytes, marker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_binary_and_compressed_text_with_35_byte_overhead() {
        let desk = EphemeralKey::generate();
        let mob = EphemeralKey::generate();
        let tag = compute_session_epoch_tag("sess-1", "epoch-1");
        let desk_out = derive_binary_data_direction_material(
            &desk,
            &mob.public_key_base64(),
            "room-1",
            PeerRole::Desktop,
            "epoch-1",
        )
        .unwrap();
        let mob_in = derive_binary_data_direction_material(
            &mob,
            &desk.public_key_base64(),
            "room-1",
            PeerRole::Desktop,
            "epoch-1",
        )
        .unwrap();

        let raw = vec![0x5Au8; 16 * 1024];
        let wire = encrypt_binary_data_frame(
            "room-1",
            PeerRole::Desktop,
            "sess-1",
            "epoch-1",
            tag,
            1,
            BinaryDataKind::Binary,
            &raw,
            &desk_out,
            false,
        )
        .unwrap();
        assert_eq!(wire.len(), raw.len() + BINARY_DATA_HEADER_BYTES + 1 + 16);
        let decoded = decrypt_binary_data_frame(
            &wire,
            "room-1",
            PeerRole::Desktop,
            "sess-1",
            "epoch-1",
            tag,
            &mob_in,
        )
        .unwrap();
        assert_eq!(decoded.payload, raw);
        assert!(!decoded.compressed);

        let text = serde_json::json!({
            "kind": "event-batch",
            "frames": vec!["streaming assistant token delta chunk"; 40],
        })
        .to_string();
        let compressed_wire = encrypt_binary_data_frame(
            "room-1",
            PeerRole::Desktop,
            "sess-1",
            "epoch-1",
            tag,
            2,
            BinaryDataKind::Text,
            text.as_bytes(),
            &desk_out,
            true,
        )
        .unwrap();
        assert!(compressed_wire.len() < text.len() / 4);
        let decoded_text = decrypt_binary_data_frame(
            &compressed_wire,
            "room-1",
            PeerRole::Desktop,
            "sess-1",
            "epoch-1",
            tag,
            &mob_in,
        )
        .unwrap();
        assert!(decoded_text.compressed);
        assert_eq!(decoded_text.payload, text.as_bytes());
    }

    #[test]
    fn rejects_stale_session_epoch_tag_and_replays() {
        let desk = EphemeralKey::generate();
        let mob = EphemeralKey::generate();
        let tag_old = compute_session_epoch_tag("old", "e1");
        let tag_new = compute_session_epoch_tag("new", "e2");
        let mat = derive_binary_data_direction_material(
            &desk,
            &mob.public_key_base64(),
            "r",
            PeerRole::Desktop,
            "e1",
        )
        .unwrap();
        let wire = encrypt_binary_data_frame(
            "r",
            PeerRole::Desktop,
            "old",
            "e1",
            tag_old,
            1,
            BinaryDataKind::Mux,
            b"mux-data",
            &mat,
            false,
        )
        .unwrap();
        assert!(decrypt_binary_data_frame(
            &wire,
            "r",
            PeerRole::Desktop,
            "new",
            "e2",
            tag_new,
            &mat,
        )
        .is_err());

        let mut replay = BinaryDataReplayWindow::default();
        assert!(replay.observe(1).is_ok());
        assert!(replay.observe(2).is_ok());
        assert!(replay.observe(2).is_err());
        assert!(replay.observe(1).is_err());
    }

    #[test]
    fn encodes_and_decodes_binary_mux_frames_without_base64() {
        let open = RelayMuxFrame::Open {
            stream_id: 3,
            channel: RelayMuxChannel::Rfb,
            window: Some(128 * 1024),
        };
        let open_wire = encode_binary_mux_frame(&open).unwrap();
        assert_eq!(open_wire.len(), 10);
        assert_eq!(decode_binary_mux_frame(&open_wire).unwrap(), open);

        let raw = vec![0x42u8; 32 * 1024];
        let data = RelayMuxFrame::data_raw(3, 99, false, raw.clone());
        let data_wire = encode_binary_mux_frame(&data).unwrap();
        // Zero Base64: exactly 14 bytes overhead + 32,768 raw bytes!
        assert_eq!(data_wire.len(), 14 + raw.len());
        assert_eq!(decode_binary_mux_frame(&data_wire).unwrap(), data);
        // Legacy b64 input still encodes identically to raw input.
        let legacy_data = RelayMuxFrame::Data {
            stream_id: 3,
            seq: 99,
            text: false,
            b64: URL_SAFE_NO_PAD.encode(&raw),
            raw: None,
        };
        assert_eq!(encode_binary_mux_frame(&legacy_data).unwrap(), data_wire);

        let credit = RelayMuxFrame::Credit {
            stream_id: 3,
            bytes: 65_536,
        };
        let credit_wire = encode_binary_mux_frame(&credit).unwrap();
        assert_eq!(credit_wire.len(), 9);
        assert_eq!(decode_binary_mux_frame(&credit_wire).unwrap(), credit);

        let close = RelayMuxFrame::Close {
            stream_id: 3,
            reason: Some("done".into()),
        };
        let close_wire = encode_binary_mux_frame(&close).unwrap();
        assert_eq!(decode_binary_mux_frame(&close_wire).unwrap(), close);

        assert!(is_sensitive_json_payload(br#"{"method":"host_set_secret","params":{}}"#));
        assert!(!is_sensitive_json_payload(br#"{"kind":"event","event":"claude://message"}"#));
    }

    #[test]
    fn decrypts_typescript_generated_compressed_wire_vector() {
        // Exact wire bytes produced by Node/WebCrypto + fflate (613 B JSON -> 127 B wire).
        let wire = hex::decode(
            "c10183d37e5411e6bbf800000000000000070d7ca2d18b82a5109c34b5fb54588a8c085048e63d3fd9624a119e5ae88aa08b0762295e94b3466942c572d98a79d1d6e5996a3874d0d391705653e2b2eb773e1c1c7f69ecc41a3b175c298c9e9ccabb17a5270cf752c9926e75bfc2e51930dba04497c4ed6c562d8a1195df9d",
        )
        .unwrap();
        let expected_tag = compute_session_epoch_tag("sess-vec-1", "epoch-vec-1");
        assert_eq!(expected_tag, 9_499_074_938_597_194_744u64);
        let material = BinaryDataDirectionMaterial::new([0x11u8; 32], [0x22u8; 12]).unwrap();
        let decoded = decrypt_binary_data_frame(
            &wire,
            "room-vector-data",
            PeerRole::Mobile,
            "sess-vec-1",
            "epoch-vec-1",
            expected_tag,
            &material,
        )
        .unwrap();
        assert_eq!(decoded.seq, 7);
        assert_eq!(decoded.kind, BinaryDataKind::Text);
        assert!(decoded.compressed);
        let expected = serde_json::json!({
            "kind": "event",
            "event": "claude://message",
            "seq": 7,
            "payload": { "text": "cross-language wire vector ".repeat(20) },
        });
        let actual: serde_json::Value = serde_json::from_slice(&decoded.payload).unwrap();
        assert_eq!(actual, expected);
    }
}
