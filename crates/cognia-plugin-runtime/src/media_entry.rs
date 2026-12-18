//! Plugin media for the renderer: gallery screenshots and README images,
//! video and audio, handed back as base64 so the webview can show them through
//! `blob:` URLs without widening the desktop CSP.
//!
//! The packaged CSP admits images only from `'self'`, `data:` and `blob:`, and
//! the app registers no asset protocol, so plugin media never loads by URL. A
//! local entry is read through the same no-follow containment and bounded read
//! as `plugin_read_entry_base64`. A remote one is fetched once, after the user
//! asks for it, through the pinned public HTTPS sender in `cognia-net`: every
//! hop is HTTPS, resolved and checked against private, loopback, link-local
//! and unique-local ranges before it is contacted, with no cookies, no
//! `Referer` and a generic user agent.
//!
//! Content is admitted by its bytes, never by its name or a server's
//! `Content-Type`. [`sniff_media`] accepts a closed set of image, video and
//! audio formats. SVG is the one text format: it is refused when it carries
//! script, event handlers, embedded HTML or entity declarations, and the
//! renderer must still only ever show it through `<img>`, never as a document.

use std::path::Path;
use std::time::Duration;

use base64::Engine as _;
use serde::ser::SerializeStruct as _;
use serde::{Deserialize, Serialize};

/// Ceiling for one image, raster or SVG.
pub const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
/// Ceiling for one video or audio clip.
pub const MAX_AV_BYTES: u64 = 32 * 1024 * 1024;
/// Whole-request deadline for a remote fetch, redirects and body included.
pub const REMOTE_MEDIA_TIMEOUT: Duration = Duration::from_secs(15);
/// Redirects a remote fetch follows; every hop is validated again.
pub const MAX_REMOTE_MEDIA_REDIRECTS: usize = 3;
const MAX_REMOTE_URL_BYTES: usize = 4096;
/// Enough leading bytes for every binary signature on the whitelist: WebM's
/// DocType must sit in the first 256 bytes, the Ogg Opus head at offset 28.
const SNIFF_WINDOW_BYTES: usize = 512;
/// Says nothing about the app, its version, the user or the platform.
const REMOTE_MEDIA_USER_AGENT: &str = "Mozilla/5.0";
const REMOTE_MEDIA_ACCEPT: &str = "image/*,video/*,audio/*;q=0.9";
/// Elements that run script or embed a document when an SVG is opened.
const ACTIVE_SVG_ELEMENTS: [&str; 7] = [
    "script",
    "foreignobject",
    "handler",
    "listener",
    "iframe",
    "embed",
    "object",
];
/// Script schemes refused anywhere in the document text, not only in
/// attributes (a `<style>` `url()` or an animation value can carry one).
const SCRIPT_URL_SCHEMES: [&str; 2] = ["javascript:", "vbscript:"];
/// URL schemes that execute or render a document from an attribute value.
const ACTIVE_URL_SCHEMES: [&str; 4] = [
    "javascript:",
    "vbscript:",
    "data:text/html",
    "data:application/xhtml",
];

/// The three media families, each with its own size ceiling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Video,
    Audio,
}

impl MediaKind {
    /// Ceiling for one item of this kind.
    pub fn max_bytes(self) -> u64 {
        match self {
            Self::Image => MAX_IMAGE_BYTES,
            Self::Video | Self::Audio => MAX_AV_BYTES,
        }
    }

    /// The kind a file name implies, from the whitelist's extensions. Sets the
    /// read cap before any bytes are seen, and refuses a file whose bytes are
    /// a different kind than its name claims.
    pub fn from_path(path: &str) -> Option<Self> {
        let path = path.split(['?', '#']).next().unwrap_or(path);
        let name = path.rsplit(['/', '\\']).next()?;
        let (stem, extension) = name.rsplit_once('.')?;
        if stem.is_empty() {
            return None;
        }
        match extension.to_ascii_lowercase().as_str() {
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" | "svg" => Some(Self::Image),
            "mp4" | "webm" => Some(Self::Video),
            "mp3" | "ogg" | "oga" | "opus" | "wav" => Some(Self::Audio),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
        }
    }
}

impl std::fmt::Display for MediaKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One admitted media item: its sniffed MIME type, its bytes as standard
/// base64, and its decoded size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginMediaEntry {
    pub mime: String,
    pub base64: String,
    pub bytes: u64,
}

/// Why a media request was refused. Serialized as `{ code, message }` so the
/// renderer can branch on `code` and show its own localized text.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PluginMediaError {
    #[error("invalid media request: {0}")]
    InvalidArgument(String),
    #[error("plugin media could not be read: {0}")]
    ReadFailed(String),
    #[error("media exceeds the {limit}-byte limit")]
    TooLarge { limit: u64 },
    #[error("content is not a supported image, video or audio format")]
    UnsupportedMedia,
    #[error("content is {actual} media but {expected} media was expected")]
    KindMismatch {
        expected: MediaKind,
        actual: MediaKind,
    },
    #[error("SVG carries script, event handlers, embedded HTML or entity declarations")]
    SvgActiveContent,
    #[error("remote media destination refused: {0}")]
    DestinationDenied(String),
    #[error("remote media request failed: {0}")]
    RemoteFailed(String),
    #[error("remote media request timed out")]
    Timeout,
}

impl PluginMediaError {
    /// Stable machine-readable code; the TypeScript bridge mirrors this set.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::ReadFailed(_) => "read_failed",
            Self::TooLarge { .. } => "too_large",
            Self::UnsupportedMedia => "unsupported_media",
            Self::KindMismatch { .. } => "kind_mismatch",
            Self::SvgActiveContent => "svg_active_content",
            Self::DestinationDenied(_) => "destination_denied",
            Self::RemoteFailed(_) => "remote_failed",
            Self::Timeout => "timeout",
        }
    }
}

impl Serialize for PluginMediaError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let mut state = serializer.serialize_struct("PluginMediaError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

pub type MediaResult<T> = std::result::Result<T, PluginMediaError>;

/// A whitelisted format recognized from its bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SniffedMedia {
    pub mime: &'static str,
    pub kind: MediaKind,
}

const SVG: SniffedMedia = SniffedMedia {
    mime: "image/svg+xml",
    kind: MediaKind::Image,
};

/// Recognize `bytes` as one whitelisted format, or refuse it.
pub fn sniff_media(bytes: &[u8]) -> MediaResult<SniffedMedia> {
    if let Some(sniffed) = sniff_binary(bytes) {
        return Ok(sniffed);
    }
    let text = svg_document_text(bytes).ok_or(PluginMediaError::UnsupportedMedia)?;
    if svg_has_active_content(text) {
        return Err(PluginMediaError::SvgActiveContent);
    }
    Ok(SVG)
}

/// The binary whitelist, by magic bytes. `infer` names a few formats by codec
/// or legacy alias; they are normalized to the type a browser plays.
fn sniff_binary(bytes: &[u8]) -> Option<SniffedMedia> {
    let detected = infer::get(bytes)?;
    let (mime, kind) = match detected.mime_type() {
        "image/png" => ("image/png", MediaKind::Image),
        "image/jpeg" => ("image/jpeg", MediaKind::Image),
        "image/webp" => ("image/webp", MediaKind::Image),
        "image/gif" => ("image/gif", MediaKind::Image),
        "image/avif" => ("image/avif", MediaKind::Image),
        "video/mp4" => ("video/mp4", MediaKind::Video),
        "video/webm" => ("video/webm", MediaKind::Video),
        "audio/mpeg" => ("audio/mpeg", MediaKind::Audio),
        "audio/ogg" | "audio/opus" => ("audio/ogg", MediaKind::Audio),
        "audio/x-wav" => ("audio/wav", MediaKind::Audio),
        _ => return None,
    };
    Some(SniffedMedia { mime, kind })
}

/// The document text when `bytes` is UTF-8 XML whose root element is `<svg>`.
/// The prolog may hold an XML declaration, processing instructions, comments
/// and a doctype.
fn svg_document_text(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)).ok()?;
    let mut rest = text;
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix("<?") {
            rest = &after[after.find("?>")? + 2..];
        } else if let Some(after) = rest.strip_prefix("<!--") {
            rest = &after[after.find("-->")? + 3..];
        } else if rest
            .get(..9)
            .is_some_and(|head| head.eq_ignore_ascii_case("<!doctype"))
        {
            // An internal subset (`[ ... ]`) holds `>` of its own declarations.
            let close = match (rest.find('['), rest.find('>')) {
                (Some(open), Some(gt)) if open < gt => {
                    let end = open + rest[open..].find(']')?;
                    end + rest[end..].find('>')?
                }
                (_, Some(gt)) => gt,
                _ => return None,
            };
            rest = &rest[close + 1..];
        } else {
            break;
        }
    }
    let after = rest.strip_prefix("<svg")?;
    after
        .bytes()
        .next()
        .is_some_and(|next| next.is_ascii_whitespace() || next == b'>' || next == b'/')
        .then_some(text)
}

/// True when the SVG would run script or render a document if opened on its
/// own: a script-like element (namespace prefixes included), an `on*` event
/// attribute, an executable URL scheme (character references decoded), or
/// an entity declaration.
fn svg_has_active_content(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("<!entity")
        || SCRIPT_URL_SCHEMES
            .iter()
            .any(|scheme| lower.contains(scheme))
    {
        return true;
    }
    let mut index = 0;
    while let Some(offset) = lower[index..].find('<') {
        let start = index + offset + 1;
        let rest = &lower[start..];
        let skip = if let Some(body) = rest.strip_prefix("!--") {
            body.find("-->").map(|end| 3 + end + 3)
        } else if let Some(body) = rest.strip_prefix("![cdata[") {
            body.find("]]>").map(|end| 8 + end + 3)
        } else if rest.starts_with('?') || rest.starts_with('!') {
            rest.find('>').map(|end| end + 1)
        } else {
            match scan_tag(rest) {
                TagScan::Active => return true,
                TagScan::End(consumed) => Some(consumed),
            }
        };
        match skip {
            Some(consumed) => index = start + consumed,
            None => return false,
        }
    }
    false
}

enum TagScan {
    Active,
    End(usize),
}

/// Scan one tag that starts right after its `<`, honoring quoted attribute
/// values so a `>` inside a value cannot hide the attributes after it.
fn scan_tag(tag: &str) -> TagScan {
    let bytes = tag.as_bytes();
    let len = bytes.len();
    let mut i = usize::from(bytes.first() == Some(&b'/'));
    let name_start = i;
    while i < len && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b'>' | b'/') {
        i += 1;
    }
    let name = &tag[name_start..i];
    if ACTIVE_SVG_ELEMENTS.contains(&local_name(name)) {
        return TagScan::Active;
    }
    loop {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            return TagScan::End(len);
        }
        if bytes[i] == b'>' {
            return TagScan::End(i + 1);
        }
        let attr_start = i;
        while i < len && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b'=' | b'>' | b'/')
        {
            i += 1;
        }
        let attribute = local_name(&tag[attr_start..i]);
        if attribute.len() > 2 && attribute.starts_with("on") {
            return TagScan::Active;
        }
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let value = if i < len && matches!(bytes[i], b'"' | b'\'') {
                let quote = bytes[i];
                i += 1;
                let value_start = i;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                let value = &tag[value_start..i];
                i = (i + 1).min(len);
                value
            } else {
                let value_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                &tag[value_start..i]
            };
            if attribute_value_is_active(value) {
                return TagScan::Active;
            }
        } else if i == attr_start {
            i += 1;
        }
    }
}

fn local_name(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

/// An attribute value as the XML parser hands it to the renderer: references
/// decoded, then whitespace and control characters dropped the way URL
/// parsers drop them inside a scheme.
fn attribute_value_is_active(value: &str) -> bool {
    let compact: String = decode_xml_references(value)
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control())
        .collect::<String>()
        .to_ascii_lowercase();
    ACTIVE_URL_SCHEMES
        .iter()
        .any(|scheme| compact.contains(scheme))
}

/// Decode numeric character references and the five predefined entities.
/// Custom entities never reach here: an `<!ENTITY` declaration is refused.
fn decode_xml_references(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';').filter(|semi| *semi <= 10) else {
            out.push('&');
            rest = after;
            continue;
        };
        let reference = &after[..semi];
        let decoded = match reference {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => reference.strip_prefix('#').and_then(|number| {
                let code = match number.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => number.parse::<u32>().ok(),
                };
                code.and_then(char::from_u32)
            }),
        };
        match decoded {
            Some(character) => {
                out.push(character);
                rest = &after[semi + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// The caller's byte ceiling, clamped to the largest per-kind ceiling.
fn requested_ceiling(max_bytes: Option<u64>) -> MediaResult<u64> {
    match max_bytes {
        Some(0) => Err(PluginMediaError::InvalidArgument(
            "max_bytes must be greater than zero".into(),
        )),
        Some(value) => Ok(value.min(MAX_AV_BYTES)),
        None => Ok(MAX_AV_BYTES),
    }
}

/// Sniff, check the expected kind, enforce the per-kind ceiling, encode.
fn admit_media(
    bytes: Vec<u8>,
    ceiling: u64,
    expected: Option<MediaKind>,
) -> MediaResult<PluginMediaEntry> {
    let sniffed = sniff_media(&bytes)?;
    if let Some(expected) = expected.filter(|expected| *expected != sniffed.kind) {
        return Err(PluginMediaError::KindMismatch {
            expected,
            actual: sniffed.kind,
        });
    }
    let limit = ceiling.min(sniffed.kind.max_bytes());
    let size = bytes.len() as u64;
    if size > limit {
        return Err(PluginMediaError::TooLarge { limit });
    }
    Ok(PluginMediaEntry {
        mime: sniffed.mime.to_string(),
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        bytes: size,
    })
}

/// Read one media entry from an installed plugin. `claimed_root` must be the
/// host-owned install directory; `entry` must stay inside it without
/// following links. `kind`, or the kind the entry's extension implies, caps
/// the read and must match the sniffed bytes.
pub fn read_plugin_media_entry_inner(
    expected_root: &Path,
    claimed_root: &Path,
    entry: &str,
    max_bytes: Option<u64>,
    kind: Option<MediaKind>,
) -> MediaResult<PluginMediaEntry> {
    let ceiling = requested_ceiling(max_bytes)?;
    crate::contained_path::validate_plugin_relative_path(entry)
        .map_err(PluginMediaError::InvalidArgument)?;
    let expected = kind.or_else(|| MediaKind::from_path(entry));
    let read_limit = expected.map_or(ceiling, |kind| ceiling.min(kind.max_bytes()));
    let root = crate::contained_path::validate_claimed_plugin_root(expected_root, claimed_root)
        .map_err(PluginMediaError::ReadFailed)?;
    let bytes = crate::contained_path::read_existing_plugin_file_bounded(
        &root,
        entry,
        usize::try_from(read_limit).unwrap_or(usize::MAX),
    )
    .map_err(|error| {
        if error.starts_with(crate::contained_path::PLUGIN_FILE_TOO_LARGE) {
            PluginMediaError::TooLarge { limit: read_limit }
        } else {
            PluginMediaError::ReadFailed(error)
        }
    })?;
    admit_media(bytes, ceiling, expected)
}

/// Accept only an absolute public HTTPS URL without credentials. The literal
/// host check here is a fast refusal; the pinned sender resolves every hop
/// and refuses private answers before it connects. The fragment is dropped.
pub fn validate_remote_media_url(raw: &str) -> MediaResult<reqwest::Url> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_REMOTE_URL_BYTES {
        return Err(PluginMediaError::InvalidArgument(
            "remote media URL must be 1 to 4096 bytes".into(),
        ));
    }
    let mut url = reqwest::Url::parse(raw)
        .map_err(|_| PluginMediaError::InvalidArgument("remote media URL is not a URL".into()))?;
    if url.scheme() != "https" {
        return Err(PluginMediaError::DestinationDenied(
            "only https URLs are fetched".into(),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(PluginMediaError::DestinationDenied(
            "URLs with credentials are not fetched".into(),
        ));
    }
    if url.host_str().is_none_or(str::is_empty)
        || cognia_net::guarded_http::host_is_private(url.as_str())
    {
        return Err(PluginMediaError::DestinationDenied(
            "private, loopback and link-local hosts are not fetched".into(),
        ));
    }
    url.set_fragment(None);
    Ok(url)
}

/// A fresh client per hop: the live proxy policy for that URL, no redirects
/// (the pinned sender follows them itself), no `Referer`, a generic agent.
/// reqwest keeps no cookie store unless one is installed.
fn remote_media_client_builder(
    target: &str,
) -> std::result::Result<reqwest::ClientBuilder, String> {
    cognia_net::proxy_config::ensure_crypto_provider();
    let builder = reqwest::Client::builder()
        .timeout(REMOTE_MEDIA_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .user_agent(REMOTE_MEDIA_USER_AGENT);
    let (builder, _) = cognia_net::proxy_config::apply_reqwest_policy(builder, target)
        .map_err(|_| "remote_media_proxy_policy_failed".to_string())?;
    Ok(builder)
}

/// Map the pinned sender's URL-free codes onto the typed error.
fn remote_send_error(code: String) -> PluginMediaError {
    match code.as_str() {
        "public_request_timed_out" => PluginMediaError::Timeout,
        "public_destination_denied"
        | "download_destination_denied"
        | "download_policy_invalid"
        | "public_redirect_denied"
        | "public_redirect_invalid" => PluginMediaError::DestinationDenied(code),
        "public_request_invalid" => PluginMediaError::InvalidArgument(code),
        _ => PluginMediaError::RemoteFailed(code),
    }
}

/// A streamed body under the per-kind ceiling. Until the sniff window fills,
/// only the caller's ceiling applies; then a whitelisted binary signature
/// fixes the kind's ceiling, and anything else can only still be an SVG, so
/// it must look like markup and stays under the image ceiling.
struct MediaBody {
    ceiling: u64,
    limit: u64,
    bytes: Vec<u8>,
    decided: bool,
}

impl MediaBody {
    fn new(ceiling: u64) -> Self {
        Self {
            ceiling,
            limit: ceiling,
            bytes: Vec::new(),
            decided: false,
        }
    }

    fn expect_length(&self, length: u64) -> MediaResult<()> {
        if length > self.limit {
            return Err(PluginMediaError::TooLarge { limit: self.limit });
        }
        Ok(())
    }

    fn push(&mut self, chunk: &[u8]) -> MediaResult<()> {
        if self.bytes.len() as u64 + chunk.len() as u64 > self.limit {
            return Err(PluginMediaError::TooLarge { limit: self.limit });
        }
        self.bytes.extend_from_slice(chunk);
        if !self.decided && self.bytes.len() >= SNIFF_WINDOW_BYTES {
            self.decided = true;
            let kind = match sniff_binary(&self.bytes) {
                Some(sniffed) => sniffed.kind,
                None if could_be_markup(&self.bytes) => MediaKind::Image,
                None => return Err(PluginMediaError::UnsupportedMedia),
            };
            self.limit = self.ceiling.min(kind.max_bytes());
            if self.bytes.len() as u64 > self.limit {
                return Err(PluginMediaError::TooLarge { limit: self.limit });
            }
        }
        Ok(())
    }

    fn finish(self) -> MediaResult<PluginMediaEntry> {
        admit_media(self.bytes, self.ceiling, None)
    }
}

/// A UTF-8 prefix (possibly cut mid-character) whose first non-blank byte
/// opens a tag.
fn could_be_markup(prefix: &[u8]) -> bool {
    let prefix = prefix.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(prefix);
    let utf8 = match std::str::from_utf8(prefix) {
        Ok(_) => true,
        Err(error) => error.error_len().is_none(),
    };
    utf8 && prefix
        .iter()
        .find(|byte| !byte.is_ascii_whitespace())
        .is_some_and(|byte| *byte == b'<')
}

/// Fetch one public HTTPS media item. Only for a source the user chose to
/// load: the request reaches a third party.
pub async fn fetch_remote_media(
    url: &str,
    max_bytes: Option<u64>,
) -> MediaResult<PluginMediaEntry> {
    let ceiling = requested_ceiling(max_bytes)?;
    let target = validate_remote_media_url(url)?;
    tokio::time::timeout(
        REMOTE_MEDIA_TIMEOUT,
        fetch_validated_remote_media(target, ceiling),
    )
    .await
    .map_err(|_| PluginMediaError::Timeout)?
}

async fn fetch_validated_remote_media(
    target: reqwest::Url,
    ceiling: u64,
) -> MediaResult<PluginMediaEntry> {
    use futures_util::StreamExt as _;
    let client = remote_media_client_builder(target.as_str())
        .map_err(PluginMediaError::RemoteFailed)?
        .build()
        .map_err(|_| PluginMediaError::RemoteFailed("remote_media_client_failed".into()))?;
    let request = client
        .get(target)
        .header(reqwest::header::ACCEPT, REMOTE_MEDIA_ACCEPT)
        .header(reqwest::header::USER_AGENT, REMOTE_MEDIA_USER_AGENT);
    let response = cognia_net::guarded_http::send_pinned_public_with_redirect_limit(
        request,
        cognia_net::guarded_http::PublicRedirects::Delegated,
        MAX_REMOTE_MEDIA_REDIRECTS,
        remote_media_client_builder,
        REMOTE_MEDIA_TIMEOUT,
    )
    .await
    .map_err(remote_send_error)?;
    let status = response.status();
    if !status.is_success() {
        return Err(PluginMediaError::RemoteFailed(format!(
            "HTTP {}",
            status.as_u16()
        )));
    }
    let mut body = MediaBody::new(ceiling);
    if let Some(length) = response.content_length() {
        body.expect_length(length)?;
    }
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk =
            chunk.map_err(|_| PluginMediaError::RemoteFailed("remote_media_body_failed".into()))?;
        body.push(&chunk)?;
    }
    body.finish()
}

/// Read one image, video or audio entry from an installed plugin for display.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_read_media_entry(
    state: tauri::State<'_, crate::PluginRuntimeState>,
    plugin_id: String,
    plugin_path: String,
    entry: String,
    max_bytes: Option<u64>,
    kind: Option<MediaKind>,
) -> MediaResult<PluginMediaEntry> {
    crate::validate_plugin_id_path_component(&plugin_id)
        .map_err(|error| PluginMediaError::InvalidArgument(error.to_string()))?;
    let expected_root = state.plugin_dir(&plugin_id);
    let claimed_root = std::path::PathBuf::from(plugin_path);
    tokio::task::spawn_blocking(move || {
        read_plugin_media_entry_inner(&expected_root, &claimed_root, &entry, max_bytes, kind)
    })
    .await
    .map_err(|error| PluginMediaError::ReadFailed(format!("media reader task failed: {error}")))?
}

/// Fetch one public HTTPS image, video or audio item the user chose to load.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_fetch_remote_media(
    url: String,
    max_bytes: Option<u64>,
) -> MediaResult<PluginMediaEntry> {
    fetch_remote_media(&url, max_bytes).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F'];
    const GIF: &[u8] = b"GIF89a\x01\0\x01\0";
    const WEBP: &[u8] = b"RIFF\x24\0\0\0WEBPVP8 ";
    const WAV: &[u8] = b"RIFF\x24\0\0\0WAVEfmt ";
    const MP3: &[u8] = b"ID3\x04\0\0\0\0\0\0";
    const SVG_DOC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!-- exported -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" opacity="0.5"><style>rect{fill:red}</style><rect width="10" height="10"/></svg>"#;

    fn ftyp(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
        let length = 16 + compatible.len() * 4;
        let mut bytes = (length as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(b"ftyp");
        bytes.extend_from_slice(major);
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        for brand in compatible {
            bytes.extend_from_slice(*brand);
        }
        bytes.extend_from_slice(&[0; 16]);
        bytes
    }

    fn webm() -> Vec<u8> {
        let mut bytes = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F];
        bytes.extend_from_slice(b"\x42\x86\x81\x01\x42\x82\x84webm");
        bytes.resize(300, 0);
        bytes
    }

    fn ogg(head: &[u8; 8]) -> Vec<u8> {
        let mut bytes = b"OggS".to_vec();
        bytes.resize(28, 0);
        bytes.extend_from_slice(head);
        bytes.resize(64, 0);
        bytes
    }

    fn padded(prefix: &[u8], len: usize) -> Vec<u8> {
        let mut bytes = prefix.to_vec();
        bytes.resize(len.max(prefix.len()), 0);
        bytes
    }

    #[test]
    fn sniffs_every_whitelisted_format_from_its_bytes() {
        let cases: Vec<(Vec<u8>, &str, MediaKind)> = vec![
            (padded(PNG, 64), "image/png", MediaKind::Image),
            (padded(JPEG, 64), "image/jpeg", MediaKind::Image),
            (padded(GIF, 64), "image/gif", MediaKind::Image),
            (padded(WEBP, 64), "image/webp", MediaKind::Image),
            (
                ftyp(b"avif", &[b"avif", b"mif1", b"miaf"]),
                "image/avif",
                MediaKind::Image,
            ),
            (
                SVG_DOC.as_bytes().to_vec(),
                "image/svg+xml",
                MediaKind::Image,
            ),
            (
                ftyp(b"isom", &[b"isom", b"iso2", b"mp41"]),
                "video/mp4",
                MediaKind::Video,
            ),
            (webm(), "video/webm", MediaKind::Video),
            (padded(MP3, 64), "audio/mpeg", MediaKind::Audio),
            (ogg(b"OpusHead"), "audio/ogg", MediaKind::Audio),
            (ogg(b"\x01vorbis\0"), "audio/ogg", MediaKind::Audio),
            (padded(WAV, 64), "audio/wav", MediaKind::Audio),
        ];
        for (bytes, mime, kind) in cases {
            assert_eq!(
                sniff_media(&bytes).unwrap(),
                SniffedMedia { mime, kind },
                "expected {mime}"
            );
        }
    }

    #[test]
    fn refuses_formats_outside_the_whitelist() {
        let refused: Vec<Vec<u8>> = vec![
            Vec::new(),
            b"%PDF-1.7\n%\xE2\xE3".to_vec(),
            b"<!doctype html><html><body>hi</body></html>".to_vec(),
            b"plain text that mentions <svg>".to_vec(),
            ftyp(b"qt  ", &[b"qt  "]),
            ftyp(b"M4A ", &[b"M4A ", b"mp42"]),
            ftyp(b"heic", &[b"mif1", b"heic"]),
            b"BM\x36\0\0\0\0\0\0\0\x36\0\0\0".to_vec(),
            b"<svgfoo/>".to_vec(),
            b"\xFF\xFE<\0s\0v\0g\0".to_vec(),
        ];
        for bytes in refused {
            assert_eq!(
                sniff_media(&bytes),
                Err(PluginMediaError::UnsupportedMedia),
                "expected {:?} to be refused",
                String::from_utf8_lossy(&bytes)
            );
        }
    }

    #[test]
    fn refuses_svg_with_active_content_in_every_spelling() {
        let open = r#"<svg xmlns="http://www.w3.org/2000/svg">"#;
        let active = [
            format!("{open}<script>alert(1)</script></svg>"),
            format!("{open}<SCRIPT>alert(1)</SCRIPT></svg>"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>"#.to_string(),
            r#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>"#.to_string(),
            r#"<svg xmlns="http://www.w3.org/2000/svg" title="a>b" onload="alert(1)"></svg>"#.to_string(),
            format!("{open}<rect OnClick = 'x'/></svg>"),
            format!("{open}<foreignObject><div/></foreignObject></svg>"),
            format!("{open}<a href=\"javascript:alert(1)\">x</a></svg>"),
            format!("{open}<a href=\"&#106;ava&#x73;cript:alert(1)\">x</a></svg>"),
            format!("{open}<a href=\"java&#9;script:alert(1)\">x</a></svg>"),
            format!("{open}<a href=\"data:text/html,<p>x</p>\">x</a></svg>"),
            format!("{open}<iframe src=\"https://example.com\"/></svg>"),
            r#"<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>"#.to_string(),
        ];
        for document in active {
            assert_eq!(
                sniff_media(document.as_bytes()),
                Err(PluginMediaError::SvgActiveContent),
                "expected {document} to be refused"
            );
        }
    }

    #[test]
    fn admits_inert_svg_shapes() {
        for document in [
            SVG_DOC.to_string(),
            "\u{FEFF}  <svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_string(),
            r#"<svg xmlns="http://www.w3.org/2000/svg"><!-- <script> in a comment --><text>once = upon</text><![CDATA[ <script> ]]><image href="data:image/png;base64,AAAA" offset="1"/></svg>"#.to_string(),
        ] {
            assert_eq!(sniff_media(document.as_bytes()), Ok(SVG), "{document}");
        }
    }

    #[test]
    fn entity_decoding_handles_numeric_named_and_stray_ampersands() {
        assert_eq!(
            decode_xml_references("a&amp;b&#106;&#x6A;&lt;&bogus;&"),
            "a&bjj<&bogus;&"
        );
        assert_eq!(decode_xml_references("&#xFFFFFFFF;x"), "&#xFFFFFFFF;x");
    }

    #[test]
    fn kind_from_path_follows_the_whitelist_extensions() {
        assert_eq!(
            MediaKind::from_path("screens/One.PNG"),
            Some(MediaKind::Image)
        );
        assert_eq!(
            MediaKind::from_path("a\\b\\demo.svg"),
            Some(MediaKind::Image)
        );
        assert_eq!(
            MediaKind::from_path("https://cdn.test/v/clip.webm?x=1#t=3"),
            Some(MediaKind::Video)
        );
        assert_eq!(
            MediaKind::from_path("audio/theme.opus"),
            Some(MediaKind::Audio)
        );
        assert_eq!(MediaKind::from_path("README.md"), None);
        assert_eq!(MediaKind::from_path(".png"), None);
        assert_eq!(MediaKind::from_path("noext"), None);
    }

    #[test]
    fn ceilings_clamp_the_request_and_differ_by_kind() {
        assert_eq!(requested_ceiling(None), Ok(MAX_AV_BYTES));
        assert_eq!(requested_ceiling(Some(10)), Ok(10));
        assert_eq!(requested_ceiling(Some(u64::MAX)), Ok(MAX_AV_BYTES));
        assert!(matches!(
            requested_ceiling(Some(0)),
            Err(PluginMediaError::InvalidArgument(_))
        ));

        let image = padded(PNG, MAX_IMAGE_BYTES as usize + 1);
        assert_eq!(
            admit_media(image, MAX_AV_BYTES, None),
            Err(PluginMediaError::TooLarge {
                limit: MAX_IMAGE_BYTES
            })
        );
        let video = padded(&ftyp(b"isom", &[b"isom"]), MAX_IMAGE_BYTES as usize + 1);
        let admitted = admit_media(video, MAX_AV_BYTES, None).unwrap();
        assert_eq!(admitted.mime, "video/mp4");
        assert_eq!(admitted.bytes, MAX_IMAGE_BYTES + 1);
        assert_eq!(
            admit_media(padded(PNG, 64), 63, None),
            Err(PluginMediaError::TooLarge { limit: 63 })
        );
    }

    #[test]
    fn admitted_media_round_trips_through_base64() {
        let bytes = padded(PNG, 40);
        let admitted = admit_media(bytes.clone(), MAX_AV_BYTES, Some(MediaKind::Image)).unwrap();
        assert_eq!(admitted.bytes, 40);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(admitted.base64)
                .unwrap(),
            bytes
        );
        assert_eq!(
            admit_media(bytes, MAX_AV_BYTES, Some(MediaKind::Video)),
            Err(PluginMediaError::KindMismatch {
                expected: MediaKind::Video,
                actual: MediaKind::Image
            })
        );
    }

    fn plugin_root() -> (tempfile::TempDir, std::path::PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("demo");
        std::fs::create_dir_all(root.join("screens")).unwrap();
        (tmp, root)
    }

    #[test]
    fn local_entries_are_read_inside_the_registered_root_only() {
        let (tmp, root) = plugin_root();
        std::fs::write(root.join("screens/one.png"), padded(PNG, 48)).unwrap();
        let admitted =
            read_plugin_media_entry_inner(&root, &root, "screens/one.png", None, None).unwrap();
        assert_eq!(admitted.mime, "image/png");
        assert_eq!(admitted.bytes, 48);

        let other = tmp.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        assert!(matches!(
            read_plugin_media_entry_inner(&root, &other, "screens/one.png", None, None),
            Err(PluginMediaError::ReadFailed(_))
        ));
        for entry in ["../other/x.png", "/etc/passwd", "screens/../../x.png", ""] {
            assert!(
                matches!(
                    read_plugin_media_entry_inner(&root, &root, entry, None, None),
                    Err(PluginMediaError::InvalidArgument(_))
                ),
                "expected {entry:?} to be refused"
            );
        }
        assert!(matches!(
            read_plugin_media_entry_inner(&root, &root, "screens/missing.png", None, None),
            Err(PluginMediaError::ReadFailed(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn local_entries_never_follow_symlinks() {
        let (tmp, root) = plugin_root();
        let outside = tmp.path().join("secret.png");
        std::fs::write(&outside, padded(PNG, 48)).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("screens/link.png")).unwrap();
        assert!(matches!(
            read_plugin_media_entry_inner(&root, &root, "screens/link.png", None, None),
            Err(PluginMediaError::ReadFailed(_))
        ));
    }

    #[test]
    fn local_entries_enforce_caps_and_their_declared_kind() {
        let (_tmp, root) = plugin_root();
        std::fs::write(root.join("screens/one.png"), padded(PNG, 48)).unwrap();
        assert_eq!(
            read_plugin_media_entry_inner(&root, &root, "screens/one.png", Some(16), None),
            Err(PluginMediaError::TooLarge { limit: 16 })
        );
        std::fs::write(root.join("screens/clip.mp4"), padded(PNG, 48)).unwrap();
        assert_eq!(
            read_plugin_media_entry_inner(&root, &root, "screens/clip.mp4", None, None),
            Err(PluginMediaError::KindMismatch {
                expected: MediaKind::Video,
                actual: MediaKind::Image
            })
        );
        std::fs::write(root.join("screens/clip.bin"), padded(PNG, 48)).unwrap();
        assert_eq!(
            read_plugin_media_entry_inner(
                &root,
                &root,
                "screens/clip.bin",
                None,
                Some(MediaKind::Audio)
            ),
            Err(PluginMediaError::KindMismatch {
                expected: MediaKind::Audio,
                actual: MediaKind::Image
            })
        );
        std::fs::write(root.join("screens/page.png"), b"<html><body/></html>").unwrap();
        assert_eq!(
            read_plugin_media_entry_inner(&root, &root, "screens/page.png", None, None),
            Err(PluginMediaError::UnsupportedMedia)
        );
        let oversized = padded(PNG, MAX_IMAGE_BYTES as usize + 1);
        std::fs::write(root.join("screens/huge.png"), oversized).unwrap();
        assert_eq!(
            read_plugin_media_entry_inner(&root, &root, "screens/huge.png", None, None),
            Err(PluginMediaError::TooLarge {
                limit: MAX_IMAGE_BYTES
            })
        );
    }

    #[test]
    fn remote_urls_must_be_public_https_without_credentials() {
        let url =
            validate_remote_media_url("  https://cdn.example.com/a/shot.png?v=2#frag ").unwrap();
        assert_eq!(url.as_str(), "https://cdn.example.com/a/shot.png?v=2");

        for denied in [
            "http://cdn.example.com/a.png",
            "ftp://cdn.example.com/a.png",
            "file:///etc/passwd",
            "data:image/png;base64,AAAA",
            "https://user:pass@cdn.example.com/a.png",
            "https://localhost/a.png",
            "https://media.localhost/a.png",
            "https://127.0.0.1/a.png",
            "https://10.0.0.8/a.png",
            "https://192.168.1.2/a.png",
            "https://172.16.0.1/a.png",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/a.png",
            "https://[fe80::1]/a.png",
            "https://[fd00::1]/a.png",
            "https://[::ffff:127.0.0.1]/a.png",
            "https://0.0.0.0/a.png",
        ] {
            assert!(
                matches!(
                    validate_remote_media_url(denied),
                    Err(PluginMediaError::DestinationDenied(_))
                ),
                "expected {denied} to be refused"
            );
        }
        for invalid in ["", "   ", "not a url", "/relative/a.png"] {
            assert!(
                matches!(
                    validate_remote_media_url(invalid),
                    Err(PluginMediaError::InvalidArgument(_))
                ),
                "expected {invalid:?} to be invalid"
            );
        }
        let long = format!(
            "https://cdn.example.com/{}",
            "a".repeat(MAX_REMOTE_URL_BYTES)
        );
        assert!(matches!(
            validate_remote_media_url(&long),
            Err(PluginMediaError::InvalidArgument(_))
        ));
    }

    #[tokio::test]
    async fn remote_fetch_refuses_before_any_network_access() {
        assert!(matches!(
            fetch_remote_media("https://127.0.0.1/a.png", None).await,
            Err(PluginMediaError::DestinationDenied(_))
        ));
        assert!(matches!(
            fetch_remote_media("http://cdn.example.com/a.png", None).await,
            Err(PluginMediaError::DestinationDenied(_))
        ));
        assert!(matches!(
            fetch_remote_media("https://cdn.example.com/a.png", Some(0)).await,
            Err(PluginMediaError::InvalidArgument(_))
        ));
    }

    #[test]
    fn pinned_sender_codes_map_onto_typed_errors() {
        assert_eq!(
            remote_send_error("public_request_timed_out".into()),
            PluginMediaError::Timeout
        );
        for code in [
            "public_destination_denied",
            "download_destination_denied",
            "download_policy_invalid",
            "public_redirect_denied",
            "public_redirect_invalid",
        ] {
            assert_eq!(
                remote_send_error(code.into()),
                PluginMediaError::DestinationDenied(code.into())
            );
        }
        assert_eq!(
            remote_send_error("public_redirect_limit".into()),
            PluginMediaError::RemoteFailed("public_redirect_limit".into())
        );
        assert_eq!(
            remote_send_error("public_request_invalid".into()),
            PluginMediaError::InvalidArgument("public_request_invalid".into())
        );
    }

    #[test]
    fn streamed_bodies_switch_to_the_sniffed_kind_ceiling() {
        let mut image = MediaBody::new(MAX_AV_BYTES);
        image.push(&padded(PNG, SNIFF_WINDOW_BYTES)).unwrap();
        assert_eq!(image.limit, MAX_IMAGE_BYTES);
        assert_eq!(
            image.push(&vec![0; MAX_IMAGE_BYTES as usize]),
            Err(PluginMediaError::TooLarge {
                limit: MAX_IMAGE_BYTES
            })
        );

        let mut video = MediaBody::new(MAX_AV_BYTES);
        video
            .push(&padded(&ftyp(b"isom", &[b"isom"]), SNIFF_WINDOW_BYTES))
            .unwrap();
        assert_eq!(video.limit, MAX_AV_BYTES);
        video.push(&vec![0; MAX_IMAGE_BYTES as usize]).unwrap();
        assert_eq!(video.finish().unwrap().mime, "video/mp4");

        let mut svg = MediaBody::new(MAX_AV_BYTES);
        let mut document = SVG_DOC.as_bytes().to_vec();
        document.extend(std::iter::repeat_n(b' ', SNIFF_WINDOW_BYTES));
        document.extend_from_slice(b"<!-- tail -->");
        svg.push(&document[..SNIFF_WINDOW_BYTES]).unwrap();
        assert_eq!(svg.limit, MAX_IMAGE_BYTES);
        svg.push(&document[SNIFF_WINDOW_BYTES..]).unwrap();
        assert_eq!(svg.finish().unwrap().mime, "image/svg+xml");
    }

    #[test]
    fn streamed_bodies_refuse_early_on_size_or_binary_garbage() {
        let small = MediaBody::new(1024);
        assert_eq!(
            small.expect_length(1025),
            Err(PluginMediaError::TooLarge { limit: 1024 })
        );
        assert_eq!(small.expect_length(1024), Ok(()));

        let mut garbage = MediaBody::new(MAX_AV_BYTES);
        assert_eq!(
            garbage.push(&[0x00; SNIFF_WINDOW_BYTES]),
            Err(PluginMediaError::UnsupportedMedia)
        );

        let mut short = MediaBody::new(MAX_AV_BYTES);
        short.push(&padded(PNG, 32)).unwrap();
        assert_eq!(
            short.limit, MAX_AV_BYTES,
            "undecided until the window fills"
        );
        assert_eq!(short.finish().unwrap().mime, "image/png");
    }

    #[test]
    fn markup_prefix_tolerates_a_cut_character_but_not_binary() {
        assert!(could_be_markup(b"\xEF\xBB\xBF  <svg"));
        assert!(could_be_markup(b"<svg>\xE2\x82"));
        assert!(!could_be_markup(b"<svg>\xFF\xFE"));
        assert!(!could_be_markup(b"svg"));
    }

    #[test]
    fn errors_serialize_with_a_stable_code() {
        let value = serde_json::to_value(PluginMediaError::TooLarge { limit: 8 }).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "code": "too_large", "message": "media exceeds the 8-byte limit" })
        );
        let mismatch = serde_json::to_value(PluginMediaError::KindMismatch {
            expected: MediaKind::Video,
            actual: MediaKind::Image,
        })
        .unwrap();
        assert_eq!(mismatch["code"], "kind_mismatch");
        assert_eq!(
            mismatch["message"],
            "content is image media but video media was expected"
        );
        for (error, code) in [
            (
                PluginMediaError::InvalidArgument(String::new()),
                "invalid_argument",
            ),
            (PluginMediaError::ReadFailed(String::new()), "read_failed"),
            (PluginMediaError::UnsupportedMedia, "unsupported_media"),
            (PluginMediaError::SvgActiveContent, "svg_active_content"),
            (
                PluginMediaError::DestinationDenied(String::new()),
                "destination_denied",
            ),
            (
                PluginMediaError::RemoteFailed(String::new()),
                "remote_failed",
            ),
            (PluginMediaError::Timeout, "timeout"),
        ] {
            assert_eq!(error.code(), code);
        }
        assert_eq!(
            serde_json::from_str::<MediaKind>("\"audio\"").unwrap(),
            MediaKind::Audio
        );
    }
}
