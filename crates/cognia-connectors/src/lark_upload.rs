//! Lark / Feishu media upload pipeline.
//!
//! Lark requires file/image/voice/video content to be uploaded out-of-band
//! to `/open-apis/im/v1/{files,images}` before it can be referenced from an
//! outgoing message. The endpoints accept multipart/form-data with the raw
//! bytes; the response carries an opaque `file_key` (or `image_key`) that
//! the renderer then embeds in `content`.
//!
//! These helpers do two things in one round-trip:
//!   1. Fetch the source URL via the same `reqwest` stack as the rest of the
//!      connector HTTP layer (so proxy + TLS settings are honoured).
//!   2. POST the bytes to Lark with the bearer access token from the TS
//!      adapter's `getTenantAccessToken()` cache.
//!
//! Returning the key string keeps the TS side stateless — it just substitutes
//! the key into the message body.

use std::time::Duration;

use reqwest::multipart::{Form, Part};

use cognia_net::proxy_config;

const LARK_API_BASE: &str = "https://open.feishu.cn/open-apis";
/// Feishu `/open-apis/im/v1/files` enforces a 30 MiB maximum file size (A16).
pub(crate) const MAX_LARK_FILE_BYTES: usize = 30 * 1024 * 1024;
/// Feishu `/open-apis/im/v1/images` enforces a 10 MiB maximum image size (A16).
pub(crate) const MAX_LARK_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const LARK_UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

/// Build a reqwest client that honours the same proxy bypass / TLS config
/// as `http_client::http_request`. Kept private so callers can't accidentally
/// build a bare client and miss the proxy semantics.
fn build_client(target_url: &str) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder().timeout(LARK_UPLOAD_TIMEOUT);
    proxy_config::managed_client(builder, target_url).map_err(|error| error.to_string())
}

/// Fetch the source URL into memory using the shared bounded streaming reader
/// (`media_upload::fetch_bounded_source_bytes`, A16) with public-destination
/// SSRF pinning in production.
async fn fetch_bytes(source_url: &str, max_bytes: usize) -> Result<bytes::Bytes, String> {
    super::media_upload::fetch_bounded_source_bytes(
        source_url,
        max_bytes,
        LARK_UPLOAD_TIMEOUT,
        true,
    )
    .await
}

/// Try to pull the response JSON's `data.<key>` field and return it as a
/// string. Returns the Lark `code` + `msg` on a non-zero `code` so callers
/// can surface the real error.
fn extract_key(json: &serde_json::Value, key_field: &str) -> Result<String, String> {
    let code = json.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = json
            .get("msg")
            .and_then(|m| m.as_str())
            .unwrap_or("unknown");
        return Err(format!("Lark API error (code={code}): {msg}"));
    }
    json.get("data")
        .and_then(|d| d.get(key_field))
        .and_then(|k| k.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("Lark response missing data.{key_field}"))
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Upload a file to Lark and return the `file_key`.
///
/// `file_type` is the Lark-side discriminator: `opus` for voice, `mp4` /
/// `stream` for video, `doc` / `pdf` / `xls` / `ppt` for documents. `duration`
/// is required by Lark for `opus`; ignored otherwise.
pub async fn upload_file(
    access_token: &str,
    source_url: &str,
    file_type: &str,
    file_name: &str,
    duration_ms: Option<u64>,
) -> Result<String, String> {
    let bytes = fetch_bytes(source_url, MAX_LARK_FILE_BYTES).await?;

    let mut form = Form::new()
        .text("file_type", file_type.to_string())
        .text("file_name", file_name.to_string())
        .part(
            "file",
            Part::stream(reqwest::Body::from(bytes)).file_name(file_name.to_string()),
        );
    if let Some(ms) = duration_ms {
        form = form.text("duration", ms.to_string());
    }

    let target = format!("{LARK_API_BASE}/im/v1/files");
    let client = build_client(&target)?;
    let resp = client
        .post(&target)
        .bearer_auth(access_token)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("upload request failed: {e}"))?;
    let status = resp.status().as_u16();
    let body = super::media_upload::read_bounded_text(
        resp,
        super::media_upload::MAX_RESPONSE_BYTES,
        "upload response",
    )
    .await?;
    if status >= 400 {
        return Err(format!("Lark upload HTTP {status}: {body}"));
    }
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("Lark upload response is not JSON: {e}; body={body}"))?;
    extract_key(&json, "file_key")
}

/// Upload an image to Lark and return the `image_key`. `image_type` defaults
/// to `message` (the Lark scope used for chat images); use `avatar` only for
/// profile uploads.
pub async fn upload_image(
    access_token: &str,
    source_url: &str,
    image_type: Option<&str>,
) -> Result<String, String> {
    let bytes = fetch_bytes(source_url, MAX_LARK_IMAGE_BYTES).await?;
    let form = Form::new()
        .text("image_type", image_type.unwrap_or("message").to_string())
        .part(
            "image",
            Part::stream(reqwest::Body::from(bytes)).file_name("image".to_string()),
        );

    let target = format!("{LARK_API_BASE}/im/v1/images");
    let client = build_client(&target)?;
    let resp = client
        .post(&target)
        .bearer_auth(access_token)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("upload request failed: {e}"))?;
    let status = resp.status().as_u16();
    let body = super::media_upload::read_bounded_text(
        resp,
        super::media_upload::MAX_RESPONSE_BYTES,
        "upload response",
    )
    .await?;
    if status >= 400 {
        return Err(format!("Lark upload HTTP {status}: {body}"));
    }
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("Lark upload response is not JSON: {e}; body={body}"))?;
    extract_key(&json, "image_key")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fetch_bytes_decodes_inline_attachment_without_http() {
        assert_eq!(
            fetch_bytes("data:image/png;base64,AQID", MAX_LARK_IMAGE_BYTES)
                .await
                .unwrap()
                .as_ref(),
            &[1, 2, 3]
        );
        assert!(fetch_bytes("data:image/png;base64,!", MAX_LARK_IMAGE_BYTES)
            .await
            .unwrap_err()
            .contains("base64"));
        assert!(fetch_bytes("data:image/png;base64,AQID", 2)
            .await
            .unwrap_err()
            .contains("upload cap"));
    }

    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn fetch_bytes_rejects_private_loopback_destination_in_production_mode() {
        proxy_config::apply_current(proxy_config::ProxyConfig::default()).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/secret.bin"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![1, 2, 3, 4]))
            .mount(&server)
            .await;

        let err = fetch_bytes(&format!("{}/secret.bin", server.uri()), MAX_LARK_FILE_BYTES)
            .await
            .unwrap_err();
        assert!(
            err.contains("public_request") || err.contains("public_destination"),
            "expected SSRF guard rejection, got: {err}"
        );
    }

    /// Exercise the shared bounded streaming fetch against a local mock server
    /// (pin_public=false) to verify body retrieval, HTTP errors, and size caps.
    #[tokio::test]
    async fn bounded_source_fetch_returns_body_propagates_errors_and_enforces_cap() {
        proxy_config::apply_current(proxy_config::ProxyConfig::default()).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/source.opus"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![1, 2, 3, 4]))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/missing.opus"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/oversized.opus"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![0u8; 32]))
            .mount(&server)
            .await;

        let bytes = crate::media_upload::fetch_bounded_source_bytes(
            &format!("{}/source.opus", server.uri()),
            16,
            LARK_UPLOAD_TIMEOUT,
            false,
        )
        .await
        .unwrap();
        assert_eq!(&bytes[..], &[1u8, 2, 3, 4]);

        let err = crate::media_upload::fetch_bounded_source_bytes(
            &format!("{}/missing.opus", server.uri()),
            16,
            LARK_UPLOAD_TIMEOUT,
            false,
        )
        .await
        .unwrap_err();
        assert!(err.contains("HTTP 404"), "got: {err}");

        let err = crate::media_upload::fetch_bounded_source_bytes(
            &format!("{}/oversized.opus", server.uri()),
            16,
            LARK_UPLOAD_TIMEOUT,
            false,
        )
        .await
        .unwrap_err();
        assert!(err.contains("upload cap"), "got: {err}");
    }

    #[test]
    fn extract_key_returns_file_key_on_success() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"code":0,"data":{"file_key":"file_v3_abc"},"msg":"ok"}"#)
                .unwrap();
        assert_eq!(extract_key(&v, "file_key").unwrap(), "file_v3_abc");
    }

    #[test]
    fn extract_key_returns_image_key_on_success() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"code":0,"data":{"image_key":"img_v3_def"},"msg":"ok"}"#)
                .unwrap();
        assert_eq!(extract_key(&v, "image_key").unwrap(), "img_v3_def");
    }

    #[test]
    fn extract_key_surfaces_api_error() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"code":99991663,"msg":"access token expired"}"#).unwrap();
        let err = extract_key(&v, "file_key").unwrap_err();
        assert!(err.contains("code=99991663"));
        assert!(err.contains("access token expired"));
    }

    #[test]
    fn extract_key_errors_when_key_missing() {
        let v: serde_json::Value = serde_json::from_str(r#"{"code":0,"data":{}}"#).unwrap();
        let err = extract_key(&v, "file_key").unwrap_err();
        assert!(err.contains("missing data.file_key"));
    }
}
