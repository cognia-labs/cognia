//! The `vnc` Host handshake adapter (ADR-0234 §4).
//!
//! The Host completes the RFB handshake and VNC authentication with the
//! server, then presents the viewer with an already-authenticated stream that
//! offers only security type None. The password never reaches the renderer or
//! a plugin. After both halves finish, the bytes from ClientInit onward are
//! piped unchanged: those messages are identical in RFB 3.3, 3.7 and 3.8.
//!
//! Supported server security types are None (1) and VncAuth (2), a user
//! decision for Phase 2. Anything else is refused with the offered numbers.

use crate::error::{RemoteDesktopError, Result};
use des::cipher::{BlockCipherEncrypt, KeyInit};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const SECURITY_NONE: u8 = 1;
pub const SECURITY_VNC_AUTH: u8 = 2;
const MAX_REASON_BYTES: u32 = 4096;
const MAX_VIEW_ONLY_SKIP_BYTES: u32 = 16 * 1024 * 1024;
const MAX_FENCE_PAYLOAD_BYTES: u8 = 64;

/// Client-to-server RFB message types (RFC 6143 §7.5 + noVNC/TigerVNC extensions).
const MSG_SET_PIXEL_FORMAT: u8 = 0;
const MSG_SET_ENCODINGS: u8 = 2;
const MSG_FRAMEBUFFER_UPDATE_REQUEST: u8 = 3;
const MSG_KEY_EVENT: u8 = 4;
const MSG_POINTER_EVENT: u8 = 5;
const MSG_CLIENT_CUT_TEXT: u8 = 6;
const MSG_ENABLE_CONTINUOUS_UPDATES: u8 = 150;
const MSG_FENCE: u8 = 248;
const MSG_XVP_CLIENT: u8 = 250;
const MSG_SET_DESKTOP_SIZE: u8 = 251;
const MSG_QEMU_CLIENT: u8 = 255;
const QEMU_SUB_EXTENDED_KEY_EVENT: u8 = 0;

/// Allowlist of display, compression, cursor, and display-flow-control RFB
/// encodings permitted in `SetEncodings` during `View` sessions (C03).
/// Everything else — including QEMU extended key/pointer/audio/LED, GII,
/// ExtendedDesktopSize, Xvp, ExtendedMouseButtons, and ExtendedClipboard —
/// is stripped so the upstream server never negotiates interactive extensions.
fn is_allowed_view_only_encoding(encoding: i32) -> bool {
    matches!(
        encoding,
        0             // Raw
        | 1           // CopyRect
        | 2           // RRE
        | 5           // Hextile
        | 6           // Zlib
        | 7           // Tight
        | 16          // ZRLE
        | 21          // JPEG
        | 50          // H.264
        | -260        // TightPNG
        | -32..=-23   // QualityLevel 0..9
        | -256..=-247 // CompressLevel 0..9
        | -223        // DesktopSize
        | -224        // LastRect
        | -239        // Cursor
        | -240        // XCursor
        | -307        // DesktopName
        | -312        // Fence
        | -313        // ContinuousUpdates
        | -314        // CursorWithAlpha
        | 0x574d_5664 // VMwareCursor
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Version {
    V3_3,
    V3_7,
    V3_8,
}

impl Version {
    fn banner(self) -> &'static [u8; 12] {
        match self {
            Version::V3_3 => b"RFB 003.003\n",
            Version::V3_7 => b"RFB 003.007\n",
            Version::V3_8 => b"RFB 003.008\n",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Version::V3_3 => "3.3",
            Version::V3_7 => "3.7",
            Version::V3_8 => "3.8",
        }
    }
}

/// Parse a 12-byte ProtocolVersion. Unknown minors below 7 are 3.3 and above
/// 8 are 3.8 (RFC 6143 §7.1.1; Apple Screen Sharing sends 003.889).
pub fn parse_version(banner: &[u8; 12]) -> Result<Version> {
    let invalid = || RemoteDesktopError::new("remote_desktop_protocol_invalid");
    if &banner[..4] != b"RFB " || banner[7] != b'.' || banner[11] != b'\n' {
        return Err(invalid());
    }
    let digits = |range: std::ops::Range<usize>| -> Result<u32> {
        std::str::from_utf8(&banner[range])
            .ok()
            .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)
    };
    if digits(4..7)? != 3 {
        return Err(RemoteDesktopError::with_detail(
            "remote_desktop_protocol_unsupported",
            String::from_utf8_lossy(&banner[..11]).into_owned(),
        ));
    }
    Ok(match digits(8..11)? {
        0..=6 => Version::V3_3,
        7 => Version::V3_7,
        _ => Version::V3_8,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub protocol_version: &'static str,
    pub security_types: Vec<u8>,
    /// The Host can authenticate to this server with what it supports.
    pub supported: bool,
    /// VncAuth is the only supported type on offer.
    pub requires_password: bool,
}

async fn read_reason<S: AsyncRead + Unpin>(stream: &mut S) -> Result<String> {
    let len = stream.read_u32().await.map_err(io_error)?;
    if len > MAX_REASON_BYTES {
        return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid"));
    }
    let mut bytes = vec![0; len as usize];
    stream.read_exact(&mut bytes).await.map_err(io_error)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn io_error(_: std::io::Error) -> RemoteDesktopError {
    RemoteDesktopError::new("remote_desktop_connection_lost")
}

async fn read_banner<S: AsyncRead + Unpin>(stream: &mut S) -> Result<Version> {
    let mut banner = [0; 12];
    stream.read_exact(&mut banner).await.map_err(io_error)?;
    parse_version(&banner)
}

/// Read the server's offered security types. Version 3.3 servers choose one.
async fn read_security_types<S: AsyncRead + Unpin>(
    stream: &mut S,
    version: Version,
) -> Result<Vec<u8>> {
    if version == Version::V3_3 {
        let chosen = stream.read_u32().await.map_err(io_error)?;
        if chosen == 0 {
            let reason = read_reason(stream).await?;
            return Err(RemoteDesktopError::with_detail("remote_desktop_server_refused", reason));
        }
        return Ok(vec![u8::try_from(chosen).unwrap_or(u8::MAX)]);
    }
    let count = stream.read_u8().await.map_err(io_error)?;
    if count == 0 {
        let reason = read_reason(stream).await?;
        return Err(RemoteDesktopError::with_detail("remote_desktop_server_refused", reason));
    }
    let mut types = vec![0; count as usize];
    stream.read_exact(&mut types).await.map_err(io_error)?;
    Ok(types)
}

fn unsupported(types: &[u8]) -> RemoteDesktopError {
    let list = types
        .iter()
        .map(u8::to_string)
        .collect::<Vec<_>>()
        .join(",");
    RemoteDesktopError::with_detail("remote_desktop_security_unsupported", list)
}

/// Choose a security type the Host can complete. A stored password is not
/// required when the server offers None.
pub fn choose_security(types: &[u8], password: Option<&str>) -> Result<u8> {
    if password.is_some() && types.contains(&SECURITY_VNC_AUTH) {
        Ok(SECURITY_VNC_AUTH)
    } else if types.contains(&SECURITY_NONE) {
        Ok(SECURITY_NONE)
    } else if types.contains(&SECURITY_VNC_AUTH) {
        Err(RemoteDesktopError::new("remote_desktop_credential_required"))
    } else {
        Err(unsupported(types))
    }
}

/// VncAuth response: DES-ECB over the 16-byte challenge, keyed with the first
/// eight password bytes (zero-padded), each byte's bits reversed.
pub fn vnc_auth_response(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let mut key = [0u8; 8];
    for (slot, byte) in key.iter_mut().zip(password.as_bytes()) {
        *slot = byte.reverse_bits();
    }
    let cipher = des::Des::new(&key.into());
    let mut response = *challenge;
    for block in response.as_chunks_mut::<8>().0 {
        cipher.encrypt_block(block.into());
    }
    key.fill(0);
    response
}

/// Read the server's version and security offer, then disconnect without
/// authenticating.
pub async fn probe<S: AsyncRead + AsyncWrite + Unpin>(server: &mut S) -> Result<ProbeResult> {
    let version = read_banner(server).await?;
    server
        .write_all(version.banner())
        .await
        .map_err(io_error)?;
    let types = read_security_types(server, version).await?;
    let supported = types.contains(&SECURITY_NONE) || types.contains(&SECURITY_VNC_AUTH);
    Ok(ProbeResult {
        protocol_version: version.label(),
        requires_password: supported && !types.contains(&SECURITY_NONE),
        security_types: types,
        supported,
    })
}

/// Complete the handshake and authentication with the server.
pub async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    server: &mut S,
    password: Option<&str>,
) -> Result<Version> {
    let version = read_banner(server).await?;
    server
        .write_all(version.banner())
        .await
        .map_err(io_error)?;
    let types = read_security_types(server, version).await?;
    let chosen = choose_security(&types, password)?;
    if version != Version::V3_3 {
        server.write_u8(chosen).await.map_err(io_error)?;
    }
    if chosen == SECURITY_VNC_AUTH {
        let mut challenge = [0; 16];
        server.read_exact(&mut challenge).await.map_err(io_error)?;
        let response = vnc_auth_response(password.expect("chosen only with a password"), &challenge);
        server.write_all(&response).await.map_err(io_error)?;
    }
    let has_result = version == Version::V3_8 || chosen == SECURITY_VNC_AUTH;
    if has_result {
        let status = server.read_u32().await.map_err(io_error)?;
        if status != 0 {
            return Err(if version == Version::V3_8 {
                RemoteDesktopError::with_detail("remote_desktop_auth_failed", read_reason(server).await?)
            } else {
                RemoteDesktopError::new("remote_desktop_auth_failed")
            });
        }
    }
    server.flush().await.map_err(io_error)?;
    Ok(version)
}

/// Play the server toward the viewer: announce 3.8, accept the viewer's
/// version, offer only None and report success where the version requires.
pub async fn present_authenticated<C: AsyncRead + AsyncWrite + Unpin>(client: &mut C) -> Result<Version> {
    client
        .write_all(Version::V3_8.banner())
        .await
        .map_err(io_error)?;
    let version = read_banner(client).await?;
    match version {
        Version::V3_3 => {
            client
                .write_u32(u32::from(SECURITY_NONE))
                .await
                .map_err(io_error)?;
        }
        Version::V3_7 | Version::V3_8 => {
            client
                .write_all(&[1, SECURITY_NONE])
                .await
                .map_err(io_error)?;
            let chosen = client.read_u8().await.map_err(io_error)?;
            if chosen != SECURITY_NONE {
                return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid"));
            }
            if version == Version::V3_8 {
                client.write_u32(0).await.map_err(io_error)?;
            }
        }
    }
    client.flush().await.map_err(io_error)?;
    Ok(version)
}

async fn read_viewer_exact<R: AsyncRead + Unpin>(viewer: &mut R, buf: &mut [u8]) -> Option<()> {
    viewer.read_exact(buf).await.ok().map(|_| ())
}

async fn discard_viewer_bytes<R: AsyncRead + Unpin>(viewer: &mut R, mut remaining: u32) -> Option<()> {
    let mut scratch = [0u8; 8192];
    while remaining > 0 {
        let step = (remaining as usize).min(scratch.len());
        viewer.read_exact(&mut scratch[..step]).await.ok()?;
        remaining -= step as u32;
    }
    Some(())
}

/// Forward viewer-to-server RFB traffic for a `View` session while enforcing
/// read-only isolation in the Cognia proxy layer (independent of upstream VNC
/// password enforcement or `SecurityTypes=None`).
///
/// Forces `ClientInit.shared-flag = 1`, strips mutating pseudo-encodings from
/// `SetEncodings`, drops keyboard/pointer/clipboard/resize/power messages while
/// keeping framing synchronized, and fails closed on unknown message types.
pub async fn relay_view_only_upstream<R, W>(viewer: &mut R, server: &mut W) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut client_init = [0u8; 1];
    if read_viewer_exact(viewer, &mut client_init).await.is_none() {
        return Ok(());
    }
    // Always request a shared session so a view-only observer cannot evict
    // an active controller on the VNC server.
    server.write_all(&[1u8]).await.map_err(io_error)?;

    loop {
        let mut header = [0u8; 1];
        if read_viewer_exact(viewer, &mut header).await.is_none() {
            return Ok(());
        }
        match header[0] {
            MSG_SET_PIXEL_FORMAT => {
                let mut msg = [0u8; 20];
                msg[0] = MSG_SET_PIXEL_FORMAT;
                if read_viewer_exact(viewer, &mut msg[1..]).await.is_none() {
                    return Ok(());
                }
                server.write_all(&msg).await.map_err(io_error)?;
            }
            MSG_SET_ENCODINGS => {
                let mut meta = [0u8; 3];
                if read_viewer_exact(viewer, &mut meta).await.is_none() {
                    return Ok(());
                }
                let count = u16::from_be_bytes([meta[1], meta[2]]) as usize;
                let mut raw = vec![0u8; count * 4];
                if read_viewer_exact(viewer, &mut raw).await.is_none() {
                    return Ok(());
                }
                let mut filtered = Vec::with_capacity(4 + raw.len());
                filtered.extend_from_slice(&[MSG_SET_ENCODINGS, 0, 0, 0]);
                let mut kept = 0u16;
                for chunk in raw.chunks_exact(4) {
                    let encoding = i32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                    if is_allowed_view_only_encoding(encoding) {
                        filtered.extend_from_slice(chunk);
                        kept += 1;
                    }
                }
                let count_bytes = kept.to_be_bytes();
                filtered[2] = count_bytes[0];
                filtered[3] = count_bytes[1];
                server.write_all(&filtered).await.map_err(io_error)?;
            }
            MSG_FRAMEBUFFER_UPDATE_REQUEST => {
                let mut msg = [0u8; 10];
                msg[0] = MSG_FRAMEBUFFER_UPDATE_REQUEST;
                if read_viewer_exact(viewer, &mut msg[1..]).await.is_none() {
                    return Ok(());
                }
                server.write_all(&msg).await.map_err(io_error)?;
            }
            MSG_KEY_EVENT => {
                let mut body = [0u8; 7];
                if read_viewer_exact(viewer, &mut body).await.is_none() {
                    return Ok(());
                }
            }
            MSG_POINTER_EVENT => {
                let mut body = [0u8; 5];
                if read_viewer_exact(viewer, &mut body).await.is_none() {
                    return Ok(());
                }
            }
            MSG_CLIENT_CUT_TEXT => {
                let mut meta = [0u8; 7];
                if read_viewer_exact(viewer, &mut meta).await.is_none() {
                    return Ok(());
                }
                let raw_len = u32::from_be_bytes([meta[3], meta[4], meta[5], meta[6]]);
                let signed_len = raw_len as i32;
                let payload_len = if signed_len < 0 {
                    signed_len.unsigned_abs()
                } else {
                    raw_len
                };
                if payload_len > MAX_VIEW_ONLY_SKIP_BYTES {
                    return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid"));
                }
                if discard_viewer_bytes(viewer, payload_len).await.is_none() {
                    return Ok(());
                }
            }
            MSG_ENABLE_CONTINUOUS_UPDATES => {
                let mut msg = [0u8; 10];
                msg[0] = MSG_ENABLE_CONTINUOUS_UPDATES;
                if read_viewer_exact(viewer, &mut msg[1..]).await.is_none() {
                    return Ok(());
                }
                server.write_all(&msg).await.map_err(io_error)?;
            }
            MSG_FENCE => {
                let mut meta = [0u8; 8];
                if read_viewer_exact(viewer, &mut meta).await.is_none() {
                    return Ok(());
                }
                let payload_len = meta[7];
                if payload_len > MAX_FENCE_PAYLOAD_BYTES {
                    return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid"));
                }
                let mut msg = vec![0u8; 9 + usize::from(payload_len)];
                msg[0] = MSG_FENCE;
                msg[1..9].copy_from_slice(&meta);
                if read_viewer_exact(viewer, &mut msg[9..]).await.is_none() {
                    return Ok(());
                }
                server.write_all(&msg).await.map_err(io_error)?;
            }
            MSG_XVP_CLIENT => {
                let mut body = [0u8; 3];
                if read_viewer_exact(viewer, &mut body).await.is_none() {
                    return Ok(());
                }
            }
            MSG_SET_DESKTOP_SIZE => {
                let mut meta = [0u8; 7];
                if read_viewer_exact(viewer, &mut meta).await.is_none() {
                    return Ok(());
                }
                let screen_count = u32::from(meta[5]);
                if discard_viewer_bytes(viewer, screen_count * 16).await.is_none() {
                    return Ok(());
                }
            }
            MSG_QEMU_CLIENT => {
                let mut sub = [0u8; 1];
                if read_viewer_exact(viewer, &mut sub).await.is_none() {
                    return Ok(());
                }
                match sub[0] {
                    QEMU_SUB_EXTENDED_KEY_EVENT => {
                        let mut body = [0u8; 10];
                        if read_viewer_exact(viewer, &mut body).await.is_none() {
                            return Ok(());
                        }
                    }
                    _ => return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid")),
                }
            }
            _ => return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[test]
    fn versions_parse_per_rfc_6143() {
        assert_eq!(parse_version(b"RFB 003.003\n").unwrap(), Version::V3_3);
        assert_eq!(parse_version(b"RFB 003.005\n").unwrap(), Version::V3_3);
        assert_eq!(parse_version(b"RFB 003.007\n").unwrap(), Version::V3_7);
        assert_eq!(parse_version(b"RFB 003.008\n").unwrap(), Version::V3_8);
        assert_eq!(parse_version(b"RFB 003.889\n").unwrap(), Version::V3_8);
        assert_eq!(
            parse_version(b"RFB 004.001\n").unwrap_err().code,
            "remote_desktop_protocol_unsupported"
        );
        assert_eq!(
            parse_version(b"HTTP/1.1 200").unwrap_err().code,
            "remote_desktop_protocol_invalid"
        );
        assert_eq!(
            parse_version(b"RFB 0x3.008\n").unwrap_err().code,
            "remote_desktop_protocol_invalid"
        );
    }

    #[test]
    fn vnc_auth_matches_an_independent_des_computation() {
        // openssl enc -des-ecb -K 0e86ceceeef64e26 -nopad over "0123456789abcdef"
        // (the key is "password" with every byte's bits reversed).
        let response = vnc_auth_response("password", b"0123456789abcdef");
        assert_eq!(hex::encode(response), "5645abeb5f1e6475e8feb11beb66ea19");
        // Only the first eight bytes key the cipher.
        assert_eq!(
            vnc_auth_response("password-and-more", b"0123456789abcdef"),
            response
        );
    }

    #[test]
    fn security_choice_prefers_auth_with_a_password_and_names_unsupported_types() {
        assert_eq!(choose_security(&[1, 2], Some("pw")).unwrap(), SECURITY_VNC_AUTH);
        assert_eq!(choose_security(&[1, 2], None).unwrap(), SECURITY_NONE);
        assert_eq!(choose_security(&[1], Some("pw")).unwrap(), SECURITY_NONE);
        assert_eq!(
            choose_security(&[2], None).unwrap_err().code,
            "remote_desktop_credential_required"
        );
        let error = choose_security(&[19, 30], Some("pw")).unwrap_err();
        assert_eq!(error.code, "remote_desktop_security_unsupported");
        assert_eq!(error.detail.as_deref(), Some("19,30"));
    }

    /// A scripted server half: writes `send`, expects to read exactly `expect`.
    async fn scripted_server(
        mut stream: tokio::io::DuplexStream,
        steps: Vec<(Vec<u8>, usize)>,
    ) -> Vec<Vec<u8>> {
        let mut received = Vec::new();
        for (send, read) in steps {
            stream.write_all(&send).await.unwrap();
            let mut buf = vec![0; read];
            stream.read_exact(&mut buf).await.unwrap();
            received.push(buf);
        }
        received
    }

    #[tokio::test]
    async fn authenticates_with_vnc_auth_on_3_8() {
        let (mut host, server) = duplex(1024);
        let script = tokio::spawn(scripted_server(
            server,
            vec![
                (b"RFB 003.008\n".to_vec(), 12),
                (vec![2, 2, 1], 1),
                (b"0123456789abcdef".to_vec(), 16),
                (0u32.to_be_bytes().to_vec(), 0),
            ],
        ));
        assert_eq!(authenticate(&mut host, Some("password")).await.unwrap(), Version::V3_8);
        let received = script.await.unwrap();
        assert_eq!(received[0], b"RFB 003.008\n");
        assert_eq!(received[1], [SECURITY_VNC_AUTH]);
        assert_eq!(hex::encode(&received[2]), "5645abeb5f1e6475e8feb11beb66ea19");
    }

    #[tokio::test]
    async fn surfaces_a_3_8_failure_reason_and_3_3_failures_without_one() {
        let (mut host, server) = duplex(1024);
        let mut failure = 1u32.to_be_bytes().to_vec();
        failure.extend(7u32.to_be_bytes());
        failure.extend(b"bad pw!");
        tokio::spawn(scripted_server(
            server,
            vec![
                (b"RFB 003.008\n".to_vec(), 12),
                (vec![1, 2], 1),
                (b"0123456789abcdef".to_vec(), 16),
                (failure, 0),
            ],
        ));
        let error = authenticate(&mut host, Some("password")).await.unwrap_err();
        assert_eq!(error.code, "remote_desktop_auth_failed");
        assert_eq!(error.detail.as_deref(), Some("bad pw!"));

        let (mut host, server) = duplex(1024);
        tokio::spawn(scripted_server(
            server,
            vec![
                (b"RFB 003.003\n".to_vec(), 12),
                (2u32.to_be_bytes().to_vec(), 0),
                (b"0123456789abcdef".to_vec(), 16),
                (1u32.to_be_bytes().to_vec(), 0),
            ],
        ));
        let error = authenticate(&mut host, Some("password")).await.unwrap_err();
        assert_eq!((error.code, error.detail), ("remote_desktop_auth_failed", None));
    }

    #[tokio::test]
    async fn none_security_on_3_7_has_no_security_result() {
        let (mut host, server) = duplex(1024);
        let script = tokio::spawn(scripted_server(
            server,
            vec![(b"RFB 003.007\n".to_vec(), 12), (vec![1, 1], 1)],
        ));
        assert_eq!(authenticate(&mut host, None).await.unwrap(), Version::V3_7);
        assert_eq!(script.await.unwrap()[1], [SECURITY_NONE]);
    }

    #[tokio::test]
    async fn a_server_refusal_and_an_oversized_reason_are_reported() {
        let (mut host, server) = duplex(1024);
        let mut refusal = vec![0u8];
        refusal.extend(4u32.to_be_bytes());
        refusal.extend(b"busy");
        tokio::spawn(scripted_server(
            server,
            vec![(b"RFB 003.008\n".to_vec(), 12), (refusal, 0)],
        ));
        let error = authenticate(&mut host, None).await.unwrap_err();
        assert_eq!((error.code, error.detail.as_deref()), ("remote_desktop_server_refused", Some("busy")));

        let (mut host, server) = duplex(1024);
        let mut huge = vec![0u8];
        huge.extend((MAX_REASON_BYTES + 1).to_be_bytes());
        tokio::spawn(scripted_server(server, vec![(b"RFB 003.008\n".to_vec(), 12), (huge, 0)]));
        assert_eq!(
            authenticate(&mut host, None).await.unwrap_err().code,
            "remote_desktop_protocol_invalid"
        );
    }

    #[tokio::test]
    async fn probe_reads_the_offer_without_authenticating() {
        let (mut host, server) = duplex(1024);
        let script = tokio::spawn(scripted_server(
            server,
            vec![(b"RFB 003.889\n".to_vec(), 12), (vec![3, 30, 2, 5], 0)],
        ));
        let result = probe(&mut host).await.unwrap();
        assert_eq!(
            result,
            ProbeResult {
                protocol_version: "3.8",
                security_types: vec![30, 2, 5],
                supported: true,
                requires_password: true,
            }
        );
        // The Host answered with its own banner and sent nothing else.
        assert_eq!(script.await.unwrap()[0], b"RFB 003.008\n");
        let mut host_end = host;
        let mut rest = Vec::new();
        drop(host_end.shutdown().await);
        let _ = host_end.read_to_end(&mut rest).await;
        assert!(rest.is_empty());
    }

    #[tokio::test]
    async fn presents_none_to_a_3_8_and_a_3_3_viewer() {
        let (mut host, mut viewer) = duplex(1024);
        let task = tokio::spawn(async move { present_authenticated(&mut host).await });
        let mut banner = [0; 12];
        viewer.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"RFB 003.008\n");
        viewer.write_all(b"RFB 003.008\n").await.unwrap();
        let mut offer = [0; 2];
        viewer.read_exact(&mut offer).await.unwrap();
        assert_eq!(offer, [1, SECURITY_NONE]);
        viewer.write_u8(SECURITY_NONE).await.unwrap();
        assert_eq!(viewer.read_u32().await.unwrap(), 0);
        assert_eq!(task.await.unwrap().unwrap(), Version::V3_8);

        let (mut host, mut viewer) = duplex(1024);
        let task = tokio::spawn(async move { present_authenticated(&mut host).await });
        viewer.read_exact(&mut banner).await.unwrap();
        viewer.write_all(b"RFB 003.003\n").await.unwrap();
        assert_eq!(viewer.read_u32().await.unwrap(), u32::from(SECURITY_NONE));
        assert_eq!(task.await.unwrap().unwrap(), Version::V3_3);
    }

    #[tokio::test]
    async fn a_viewer_choosing_another_type_is_refused() {
        let (mut host, mut viewer) = duplex(1024);
        let task = tokio::spawn(async move { present_authenticated(&mut host).await });
        let mut banner = [0; 12];
        viewer.read_exact(&mut banner).await.unwrap();
        viewer.write_all(b"RFB 003.008\n").await.unwrap();
        let mut offer = [0; 2];
        viewer.read_exact(&mut offer).await.unwrap();
        viewer.write_u8(SECURITY_VNC_AUTH).await.unwrap();
        assert_eq!(
            task.await.unwrap().unwrap_err().code,
            "remote_desktop_protocol_invalid"
        );
    }

    #[tokio::test]
    async fn view_only_filter_drops_input_and_clipboard_while_forwarding_display_messages() {
        let (mut viewer_tx, mut viewer_rx) = duplex(4096);
        let (mut server_tx, mut server_rx) = duplex(4096);
        let relay_task = tokio::spawn(async move {
            relay_view_only_upstream(&mut viewer_rx, &mut server_tx).await
        });

        // ClientInit with shared=0 must be normalized to shared=1.
        viewer_tx.write_all(&[0]).await.unwrap();
        // SetEncodings with Raw(0), Tight(7), QEMUExtendedKeyEvent(-258),
        // QEMU Pointer(-257), GII(-305), ExtendedMouseButtons(-316),
        // ExtendedClipboard(0xc0a1e5ce), ExtendedDesktopSize(-308).
        let mut set_enc = vec![MSG_SET_ENCODINGS, 0, 0, 8];
        for enc in [0i32, 7, -258, -257, -305, -316, 0xc0a1_e5ce_u32 as i32, -308] {
            set_enc.extend_from_slice(&enc.to_be_bytes());
        }
        viewer_tx.write_all(&set_enc).await.unwrap();
        // KeyEvent (dropped).
        viewer_tx.write_all(&[MSG_KEY_EVENT, 1, 0, 0, 0, 0, 0, b'a']).await.unwrap();
        // PointerEvent (dropped).
        viewer_tx.write_all(&[MSG_POINTER_EVENT, 1, 0, 10, 0, 20]).await.unwrap();
        // Standard ClientCutText (dropped).
        viewer_tx.write_all(&[MSG_CLIENT_CUT_TEXT, 0, 0, 0, 0, 0, 0, 4, b'p', b'w', b'n', b'!']).await.unwrap();
        // Extended clipboard ClientCutText with negative i32 length (-4) (dropped).
        let neg_len = (-4i32).to_be_bytes();
        viewer_tx.write_all(&[MSG_CLIENT_CUT_TEXT, 0, 0, 0, neg_len[0], neg_len[1], neg_len[2], neg_len[3], 1, 2, 3, 4]).await.unwrap();
        // QEMU extended key event (dropped).
        viewer_tx.write_all(&[MSG_QEMU_CLIENT, QEMU_SUB_EXTENDED_KEY_EVENT, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30]).await.unwrap();
        // XVP reboot (dropped) + SetDesktopSize with 1 screen (dropped).
        viewer_tx.write_all(&[MSG_XVP_CLIENT, 0, 1, 2]).await.unwrap();
        let mut resize = vec![MSG_SET_DESKTOP_SIZE, 0, 4, 0, 3, 0, 1, 0];
        resize.extend_from_slice(&[0u8; 16]);
        viewer_tx.write_all(&resize).await.unwrap();
        // FramebufferUpdateRequest (forwarded).
        let fb_req = [MSG_FRAMEBUFFER_UPDATE_REQUEST, 1, 0, 0, 0, 0, 4, 0, 3, 0];
        viewer_tx.write_all(&fb_req).await.unwrap();
        // Fence with 2-byte payload (forwarded).
        let fence = [MSG_FENCE, 0, 0, 0, 0, 0, 0, 1, 2, 0xaa, 0xbb];
        viewer_tx.write_all(&fence).await.unwrap();
        drop(viewer_tx);

        relay_task.await.unwrap().unwrap();
        let mut received = Vec::new();
        server_rx.read_to_end(&mut received).await.unwrap();

        let mut expected = vec![1u8]; // normalized shared ClientInit
        expected.extend_from_slice(&[MSG_SET_ENCODINGS, 0, 0, 2]);
        expected.extend_from_slice(&0i32.to_be_bytes());
        expected.extend_from_slice(&7i32.to_be_bytes());
        expected.extend_from_slice(&fb_req);
        expected.extend_from_slice(&fence);
        assert_eq!(received, expected);
    }

    #[tokio::test]
    async fn view_only_filter_fails_closed_on_unknown_client_message() {
        let (mut viewer_tx, mut viewer_rx) = duplex(256);
        let (mut server_tx, _server_rx) = duplex(256);
        let relay_task = tokio::spawn(async move {
            relay_view_only_upstream(&mut viewer_rx, &mut server_tx).await
        });
        viewer_tx.write_all(&[1, 99]).await.unwrap();
        assert_eq!(
            relay_task.await.unwrap().unwrap_err().code,
            "remote_desktop_protocol_invalid"
        );
    }
}
