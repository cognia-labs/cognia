//! Volcengine Ark & BytePlus ModelArk Agent Plan / Coding Plan usage query.
//!
//! Unlike the Bearer data-plane balance APIs (Kimi/MiniMax), Volcengine's usage
//! endpoint is a control-plane OpenAPI on the unified gateway
//! `open.volcengineapi.com` (or `open.byteplusapi.com` for BytePlus ModelArk,
//! NOT the `ark.*.volces.com` inference host), and it mandates Volcengine
//! Signature V4 over an AccessKey ID + Secret — reusing the inference Bearer key
//! is rejected with `400 InvalidAuthorization` at the gateway. So the AK/SK are
//! a second credential distinct from the chat token.
//
// Supported SKUs:
//   - `agent-plan`:       `GetAFPUsage`
//   - `coding-plan`:      `GetCodingPlanUsage`
//   - `agent-plan-team`:  `GetSeatInfo(Scene="agent_plan_enterprise")` -> `GetSeatAFPUsage`
//   - `coding-plan-team`: `GetSeatInfo(Scene="")` -> `GetSeatInfoUsage`
//   - `None` (legacy relay preset): auto-probe `GetAFPUsage`, then `GetCodingPlanUsage`.
//
// The signature is the Volcengine variant of AWS SigV4 with two fatal deviations
// from stock SigV4:
//   1. canonical headers + SignedHeaders use a FIXED order
//      `host;x-date;x-content-sha256;content-type` (NOT alphabetical);
//   2. algorithm is `HMAC-SHA256` (no `AWS4` prefix), the credential scope ends
//      in `request` (not `aws4_request`), and the signing key derives from
//      `kDate = HMAC(SK, date)` (SK is NOT prefixed with `AWS4`).

use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

const OPENAPI_HOST: &str = "open.volcengineapi.com";
const BYTEPLUS_OPENAPI_HOST: &str = "open.byteplusapi.com";
const API_VERSION: &str = "2024-01-01";
const DEFAULT_REGION: &str = "cn-beijing";
const DEFAULT_BYTEPLUS_REGION: &str = "ap-southeast-1";
const SERVICE: &str = "ark";
const CONTENT_TYPE: &str = "application/json; charset=utf-8";
const SIGNED_HEADERS: &str = "host;x-date;x-content-sha256;content-type";
const MAX_RESPONSE_BYTES: usize = 1_048_576;
const ERROR_SNIPPET_CHARS: usize = 256;
const AKSK_HINT: &str =
    "Check the AccessKey ID / Secret are correct and the account has Ark usage-query (OpenAPI) permission.";

/// Explicit subscription SKU to query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolcengineProduct {
    AgentPlan,
    CodingPlan,
    AgentPlanTeam,
    CodingPlanTeam,
}

impl VolcengineProduct {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "agent-plan" => Some(Self::AgentPlan),
            "coding-plan" => Some(Self::CodingPlan),
            "agent-plan-team" => Some(Self::AgentPlanTeam),
            "coding-plan-team" => Some(Self::CodingPlanTeam),
            _ => None,
        }
    }
}

/// One normalized usage window. `name` is a cognia meter id (session/weekly/monthly).
#[derive(Debug, Serialize, PartialEq)]
pub struct VolcengineUsageTier {
    pub name: String,
    /// Used percent (0-100, uncapped).
    pub utilization: f64,
    /// ISO-8601 reset time, when known.
    pub resets_at: Option<String>,
    /// Absolute used amount (e.g. AFP points for Agent Plan), when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used: Option<f64>,
    /// Absolute window quota (e.g. AFP points for Agent Plan), when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota: Option<f64>,
    /// Unit for `used`/`quota` (e.g. `"AFP"`), when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

/// Result of a usage query. `ok:false` + `auth_error:true` → prompt for AK/SK.
#[derive(Debug, Serialize)]
pub struct VolcengineUsage {
    pub ok: bool,
    pub plan: Option<String>,
    pub tiers: Vec<VolcengineUsageTier>,
    pub error: Option<String>,
    pub auth_error: bool,
}

/// Outcome of one signed OpenAPI call.
enum VolcCall {
    Body(Value),
    /// Hard auth failure (shared credential → stop, don't try another call).
    Auth(String),
    /// Non-auth HTTP / unparsable body → record and fall back when probing.
    Soft(String),
    /// Transient transport failure → caller propagates as `Err`.
    Transient(String),
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// RFC3986 unreserved passthrough; everything else `%XX` (canonical query).
fn uri_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    out
}

fn host_of(base_url: &str) -> Option<String> {
    let parsed = url::Url::parse(base_url.trim()).ok()?;
    parsed
        .host_str()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
}

fn is_byteplus_host(host: &str) -> bool {
    host == "bytepluses.com"
        || host.ends_with(".bytepluses.com")
        || host == "byteplusapi.com"
        || host.ends_with(".byteplusapi.com")
}

fn is_valid_region_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    bytes.len() >= 4
        && bytes.len() <= 32
        && bytes[0].is_ascii_lowercase()
        && bytes[1].is_ascii_lowercase()
        && bytes[2] == b'-'
        && bytes[3..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && *bytes.last().unwrap() != b'-'
}

/// Resolve `(openapi_host, region)` from the data-plane base URL.
pub fn openapi_target(base_url: &str) -> (&'static str, String) {
    let Some(host) = host_of(base_url) else {
        return (OPENAPI_HOST, DEFAULT_REGION.to_string());
    };
    if is_byteplus_host(&host) {
        let region = host
            .split('.')
            .find(|p| {
                (p.starts_with("ap-")
                    || p.starts_with("us-")
                    || p.starts_with("eu-")
                    || p.starts_with("cn-"))
                    && is_valid_region_label(p)
            })
            .map(|p| match p {
                // BytePlus ModelArk data-plane host uses `ark.ap-southeast.bytepluses.com`
                // while control-plane SigV4 region is `ap-southeast-1`.
                "ap-southeast" => DEFAULT_BYTEPLUS_REGION.to_string(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| DEFAULT_BYTEPLUS_REGION.to_string());
        return (BYTEPLUS_OPENAPI_HOST, region);
    }

    let region = host
        .split('.')
        .find(|p| (p.starts_with("cn-") || p.starts_with("ap-")) && is_valid_region_label(p))
        .map(|p| p.to_string())
        .unwrap_or_else(|| DEFAULT_REGION.to_string());
    (OPENAPI_HOST, region)
}

/// Derive the control-plane Region from the data-plane base URL
/// (`ark.cn-beijing.volces.com` → `cn-beijing`); falls back to `cn-beijing`.
pub fn region_of(base_url: &str) -> String {
    openapi_target(base_url).1
}

fn is_auth_error_code(code: &str) -> bool {
    let c = code.to_lowercase();
    c.contains("auth")
        || c.contains("signature")
        || c.contains("accessdenied")
        || c.contains("denied")
        || c.contains("unauthorized")
        || c.contains("forbidden")
        || c.contains("credential")
        || c.contains("token")
}

/// Pull `ResponseMetadata.Error` (or top-level `Error`) as `(code, message)`.
fn response_error(body: &Value) -> Option<(String, String)> {
    let err = body
        .get("ResponseMetadata")
        .and_then(|m| m.get("Error"))
        .or_else(|| body.get("Error"))?;
    let code = err
        .get("Code")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let msg = err
        .get("Message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if code.is_empty() && msg.is_empty() {
        None
    } else {
        Some((code, msg))
    }
}

/// Coerce a finite JSON number or numeric string to f64.
fn parse_f64(v: &Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return n.is_finite().then_some(n);
    }
    v.as_str()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
}

fn epoch_to_iso(n: f64) -> Option<String> {
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    // < 1e12 can't be epoch-ms → treat as seconds.
    let ms = if n < 1e12 {
        (n * 1000.0) as i64
    } else {
        n as i64
    };
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

/// Resolve a reset value (ISO string, numeric-string timestamp, or unix
/// seconds/millis) to an ISO-8601 string.
fn extract_reset(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return None;
        }
        // Go-backed Volcengine APIs often stringify int64 timestamps (e.g. "1778806800000" or "0").
        if let Ok(n) = t.parse::<f64>() {
            return epoch_to_iso(n);
        }
        return Some(t.to_string());
    }
    epoch_to_iso(parse_f64(v)?)
}

fn truncate_snippet(input: &str, max_chars: usize) -> String {
    let mut chars = input.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

async fn read_bounded_body(mut resp: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed to read response: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "Response exceeded {max_bytes}-byte safety limit"
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Canonical query: key-sorted, per-segment URI-encoded. The SAME string is used
/// for signing AND the request URL so they match byte-for-byte.
fn canonical_query(action: &str, region: &str) -> String {
    let mut pairs = [
        ("Action", action),
        ("Region", region),
        ("Version", API_VERSION),
    ];
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", uri_encode(k), uri_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// Volcengine Signature V4 → `(Authorization, X-Date, X-Content-Sha256)`. `now`
/// is a parameter for deterministic tests.
fn sign(
    openapi_host: &str,
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    canonical_query: &str,
    body: &[u8],
    now: chrono::DateTime<chrono::Utc>,
) -> (String, String, String) {
    let x_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short_date = now.format("%Y%m%d").to_string();
    let x_content_sha256 = sha256_hex(body);

    // Fixed-order canonical headers (Volcengine-specific — NOT sorted).
    let canonical_headers = format!(
        "host:{openapi_host}\nx-date:{x_date}\nx-content-sha256:{x_content_sha256}\ncontent-type:{CONTENT_TYPE}\n"
    );
    let canonical_request = format!(
        "POST\n/\n{canonical_query}\n{canonical_headers}\n{SIGNED_HEADERS}\n{x_content_sha256}"
    );

    let credential_scope = format!("{short_date}/{region}/{SERVICE}/request");
    let string_to_sign = format!(
        "HMAC-SHA256\n{x_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    // kDate = HMAC(SK, date) — SK is NOT prefixed; terminator string is `request`.
    let k_date = hmac_sha256(secret_access_key.as_bytes(), short_date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, SERVICE.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"request");
    let signature: String = hmac_sha256(&k_signing, string_to_sign.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    let authorization = format!(
        "HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={SIGNED_HEADERS}, Signature={signature}"
    );
    (authorization, x_date, x_content_sha256)
}

async fn openapi_call(
    openapi_host: &str,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    action: &str,
    body: &[u8],
) -> VolcCall {
    let cq = canonical_query(action, region);
    let url = format!("https://{openapi_host}/?{cq}");
    // Proxy-aware client using the shared `cognia_net` managed policy.
    cognia_net::proxy_config::ensure_crypto_provider();
    let builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none());
    let client = match cognia_net::proxy_config::managed_client(builder, &url) {
        Ok(c) => c,
        Err(e) => return VolcCall::Transient(e.to_string()),
    };
    let (authorization, x_date, x_content_sha256) = sign(
        openapi_host,
        access_key_id,
        secret_access_key,
        region,
        &cq,
        body,
        chrono::Utc::now(),
    );

    let resp = client
        .post(&url)
        .header("X-Date", x_date)
        .header("X-Content-Sha256", x_content_sha256)
        .header("Content-Type", CONTENT_TYPE)
        .header("Authorization", authorization)
        .body(body.to_vec())
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return VolcCall::Transient(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return VolcCall::Auth(format!(
            "Authentication failed (HTTP {status}). {AKSK_HINT}"
        ));
    }
    let raw_bytes = match read_bounded_body(resp, MAX_RESPONSE_BYTES).await {
        Ok(b) => b,
        Err(e) => return VolcCall::Transient(e),
    };
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS
        || status == reqwest::StatusCode::REQUEST_TIMEOUT
        || status.is_server_error()
    {
        let snippet = truncate_snippet(&String::from_utf8_lossy(&raw_bytes), ERROR_SNIPPET_CHARS);
        return VolcCall::Transient(format!("HTTP {status}: {snippet}"));
    }
    if !status.is_success() {
        // The gateway often returns 4xx (usually 400) for signature/credential
        // errors carrying the same `ResponseMetadata.Error` envelope as 200.
        let raw = String::from_utf8_lossy(&raw_bytes);
        if let Ok(body) = serde_json::from_str::<Value>(&raw) {
            if let Some((code, msg)) = response_error(&body) {
                if is_auth_error_code(&code) {
                    return VolcCall::Auth(format!(
                        "Authentication failed (HTTP {status}, {code}): {msg}. {AKSK_HINT}"
                    ));
                }
                return VolcCall::Soft(format!("API error (HTTP {status}, {code}): {msg}"));
            }
        }
        return VolcCall::Soft(format!(
            "API error (HTTP {status}): {}",
            truncate_snippet(&raw, ERROR_SNIPPET_CHARS)
        ));
    }

    let body: Value = match serde_json::from_slice(&raw_bytes) {
        Ok(v) => v,
        Err(e) => return VolcCall::Soft(format!("Failed to parse response: {e}")),
    };

    // Business errors often arrive as 200 + ResponseMetadata.Error.
    if let Some((code, msg)) = response_error(&body) {
        if is_auth_error_code(&code) {
            return VolcCall::Auth(format!(
                "Authentication failed ({code}): {msg}. {AKSK_HINT}"
            ));
        }
        return VolcCall::Soft(format!("API error ({code}): {msg}"));
    }

    VolcCall::Body(body)
}

/// Parse `GetAFPUsage` (or one `SeatAFPUsages[]` item) into tiers. Shows
/// 5h/weekly/monthly (AFPDaily applies only to media/harness and is hidden in
/// the main plan view). `Quota<=0` → window unsubscribed → skipped (also lets
/// "authed but no Agent Plan" fall through during legacy auto-probe).
fn parse_afp_tiers(result: &Value) -> Vec<VolcengineUsageTier> {
    let mut tiers = Vec::new();
    for (key, name) in [
        ("AFPFiveHour", "session"),
        ("AFPWeekly", "weekly"),
        ("AFPMonthly", "monthly"),
    ] {
        let Some(win) = result.get(key) else { continue };
        let quota = win.get("Quota").and_then(parse_f64).unwrap_or(0.0);
        if !quota.is_finite() || quota <= 0.0 {
            continue;
        }
        let used = match win.get("Used") {
            None | Some(Value::Null) => 0.0,
            Some(raw) => match parse_f64(raw) {
                Some(n) if n >= 0.0 => n,
                _ => continue,
            },
        };
        let utilization = used / quota * 100.0;
        if !utilization.is_finite() {
            continue;
        }
        tiers.push(VolcengineUsageTier {
            name: name.to_string(),
            utilization,
            resets_at: win.get("ResetTime").and_then(extract_reset),
            used: Some(used),
            quota: Some(quota),
            unit: Some("AFP".to_string()),
        });
    }
    tiers
}

fn coding_window(label: &str) -> Option<&'static str> {
    match label.to_lowercase().as_str() {
        "session" | "5h" | "fivehour" | "five_hour" | "rolling_5h" => Some("session"),
        "weekly" | "week" | "7d" => Some("weekly"),
        "monthly" | "month" => Some("monthly"),
        _ => None,
    }
}

/// Parse `GetCodingPlanUsage` / `GetSeatInfoUsage` `Result`. Skips entries that
/// omit a valid percentage field rather than fabricating `0.0%`.
fn parse_coding_plan_tiers(result: &Value) -> Vec<VolcengineUsageTier> {
    let mut tiers = Vec::new();
    let arr = result
        .get("QuotaUsage")
        .and_then(|v| v.as_array())
        .or_else(|| result.get("Usages").and_then(|v| v.as_array()))
        .or_else(|| result.get("Details").and_then(|v| v.as_array()));
    let Some(arr) = arr else { return tiers };

    for item in arr {
        let label = item
            .get("Level")
            .and_then(|v| v.as_str())
            .or_else(|| item.get("Type").and_then(|v| v.as_str()))
            .or_else(|| item.get("Period").and_then(|v| v.as_str()))
            .or_else(|| item.get("Label").and_then(|v| v.as_str()))
            .or_else(|| item.get("Window").and_then(|v| v.as_str()))
            .unwrap_or("");
        let Some(name) = coding_window(label) else {
            continue;
        };
        let Some(utilization) = item
            .get("Percent")
            .and_then(parse_f64)
            .or_else(|| item.get("UsedPercent").and_then(parse_f64))
            .or_else(|| item.get("UsagePercent").and_then(parse_f64))
            .filter(|v| v.is_finite() && *v >= 0.0)
        else {
            continue;
        };
        let resets_at = item
            .get("ResetTime")
            .or_else(|| item.get("ResetTimestamp"))
            .and_then(extract_reset);
        tiers.push(VolcengineUsageTier {
            name: name.to_string(),
            utilization,
            resets_at,
            used: None,
            quota: None,
            unit: None,
        });
    }
    tiers
}

/// Extract a caller's bound enterprise SeatID from a `GetSeatInfo` `Result`.
fn parse_seat_id(result: &Value) -> Option<String> {
    let direct = result
        .get("SeatID")
        .or_else(|| result.get("SeatId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(id) = direct {
        return Some(id.to_string());
    }
    if let Some(info) = result.get("SeatInfo") {
        if let Some(id) = info
            .get("SeatID")
            .or_else(|| info.get("SeatId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(id.to_string());
        }
    }
    result
        .get("Seats")
        .or_else(|| result.get("SeatInfos"))
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("SeatID").or_else(|| item.get("SeatId")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// Parse `GetSeatAFPUsage` `Result` into `(tiers, plan_label)`.
fn parse_seat_afp_result(
    result: &Value,
    target_seat_id: &str,
) -> (Vec<VolcengineUsageTier>, Option<String>) {
    let Some(arr) = result.get("SeatAFPUsages").and_then(|v| v.as_array()) else {
        return (vec![], None);
    };
    let entry = arr
        .iter()
        .find(|item| {
            item.get("SeatID")
                .or_else(|| item.get("SeatId"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                == Some(target_seat_id)
        })
        .or_else(|| {
            // Only fall back to a single unnamed entry; never attribute another
            // seat's quota when explicit SeatIDs disagree with `target_seat_id`.
            if arr.len() == 1
                && arr[0]
                    .get("SeatID")
                    .or_else(|| arr[0].get("SeatId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none()
            {
                arr.first()
            } else {
                None
            }
        });
    let Some(entry) = entry else {
        return (vec![], None);
    };
    let tiers = parse_afp_tiers(entry);
    let plan = entry
        .get("PlanType")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("Agent Plan Team {s}"))
        .or_else(|| Some("Agent Plan Team".to_string()));
    (tiers, plan)
}

fn ok(tiers: Vec<VolcengineUsageTier>, plan: Option<String>) -> VolcengineUsage {
    VolcengineUsage {
        ok: true,
        plan,
        tiers,
        error: None,
        auth_error: false,
    }
}

fn auth_err(detail: String) -> VolcengineUsage {
    VolcengineUsage {
        ok: false,
        plan: None,
        tiers: vec![],
        error: Some(detail),
        auth_error: true,
    }
}

fn soft_err(detail: String) -> VolcengineUsage {
    VolcengineUsage {
        ok: false,
        plan: None,
        tiers: vec![],
        error: Some(detail),
        auth_error: false,
    }
}

async fn resolve_team_seat_id(
    openapi_host: &str,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    scene: &str,
    explicit_seat_id: Option<&str>,
) -> Result<Result<String, VolcengineUsage>, String> {
    if let Some(seat) = explicit_seat_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Ok(seat.to_string()));
    }
    let body = serde_json::json!({ "Scene": scene }).to_string();
    match openapi_call(
        openapi_host,
        region,
        access_key_id,
        secret_access_key,
        "GetSeatInfo",
        body.as_bytes(),
    )
    .await
    {
        VolcCall::Auth(detail) => Ok(Err(auth_err(detail))),
        VolcCall::Transient(detail) => Err(format!("GetSeatInfo: {detail}")),
        VolcCall::Soft(detail) => Ok(Err(soft_err(format!("GetSeatInfo: {detail}")))),
        VolcCall::Body(resp) => {
            let result = resp.get("Result").unwrap_or(&resp);
            match parse_seat_id(result) {
                Some(seat) => Ok(Ok(seat)),
                None => Ok(Err(soft_err(
                    "No enterprise seat bound to this Volcengine credential.".to_string(),
                ))),
            }
        }
    }
}

async fn query_agent_plan_personal(
    openapi_host: &str,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
) -> Result<Result<VolcengineUsage, String>, String> {
    match openapi_call(
        openapi_host,
        region,
        access_key_id,
        secret_access_key,
        "GetAFPUsage",
        b"",
    )
    .await
    {
        VolcCall::Auth(detail) => Ok(Ok(auth_err(detail))),
        VolcCall::Transient(detail) => Err(format!("GetAFPUsage: {detail}")),
        VolcCall::Soft(detail) => Ok(Err(format!("GetAFPUsage: {detail}"))),
        VolcCall::Body(body) => {
            let result = body.get("Result").unwrap_or(&body);
            let tiers = parse_afp_tiers(result);
            if !tiers.is_empty() {
                let plan = result
                    .get("PlanType")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("Agent Plan {s}"))
                    .or_else(|| Some("Agent Plan".to_string()));
                Ok(Ok(ok(tiers, plan)))
            } else {
                Ok(Err("No active Agent Plan subscription found.".to_string()))
            }
        }
    }
}

async fn query_coding_plan_personal(
    openapi_host: &str,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
) -> Result<Result<VolcengineUsage, String>, String> {
    match openapi_call(
        openapi_host,
        region,
        access_key_id,
        secret_access_key,
        "GetCodingPlanUsage",
        b"",
    )
    .await
    {
        VolcCall::Auth(detail) => Ok(Ok(auth_err(detail))),
        VolcCall::Transient(detail) => Err(format!("GetCodingPlanUsage: {detail}")),
        VolcCall::Soft(detail) => Ok(Err(format!("GetCodingPlanUsage: {detail}"))),
        VolcCall::Body(body) => {
            let result = body.get("Result").unwrap_or(&body);
            let tiers = parse_coding_plan_tiers(result);
            if !tiers.is_empty() {
                Ok(Ok(ok(tiers, Some("Coding Plan".to_string()))))
            } else {
                Ok(Err("No active Coding Plan subscription found.".to_string()))
            }
        }
    }
}

/// Query Volcengine Agent/Coding Plan usage for a specific SKU (or legacy
/// auto-probe when `product` is `None`). Returns `Err` only on transient
/// transport failures (so the renderer can retry + keep the last value); every
/// deterministic outcome (auth failure, no subscription, parse error) is an
/// `Ok(VolcengineUsage)` with `ok:false`.
pub async fn query_usage_for_product(
    access_key_id: &str,
    secret_access_key: &str,
    base_url: &str,
    product: Option<VolcengineProduct>,
    seat_id: Option<&str>,
) -> Result<VolcengineUsage, String> {
    let (openapi_host, region) = openapi_target(base_url);

    match product {
        Some(VolcengineProduct::AgentPlan) => {
            match query_agent_plan_personal(openapi_host, &region, access_key_id, secret_access_key)
                .await?
            {
                Ok(usage) => Ok(usage),
                Err(detail) => Ok(soft_err(detail)),
            }
        }
        Some(VolcengineProduct::CodingPlan) => {
            match query_coding_plan_personal(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
            )
            .await?
            {
                Ok(usage) => Ok(usage),
                Err(detail) => Ok(soft_err(detail)),
            }
        }
        Some(VolcengineProduct::AgentPlanTeam) => {
            let seat = match resolve_team_seat_id(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
                "agent_plan_enterprise",
                seat_id,
            )
            .await?
            {
                Ok(seat) => seat,
                Err(usage) => return Ok(usage),
            };
            let body = serde_json::json!({ "SeatIDs": [seat] }).to_string();
            match openapi_call(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
                "GetSeatAFPUsage",
                body.as_bytes(),
            )
            .await
            {
                VolcCall::Auth(detail) => Ok(auth_err(detail)),
                VolcCall::Transient(detail) => Err(format!("GetSeatAFPUsage: {detail}")),
                VolcCall::Soft(detail) => Ok(soft_err(format!("GetSeatAFPUsage: {detail}"))),
                VolcCall::Body(resp) => {
                    let result = resp.get("Result").unwrap_or(&resp);
                    let (tiers, plan) = parse_seat_afp_result(result, &seat);
                    if !tiers.is_empty() {
                        Ok(ok(tiers, plan))
                    } else {
                        Ok(soft_err(
                            "No active Agent Plan Team usage found for this seat.".to_string(),
                        ))
                    }
                }
            }
        }
        Some(VolcengineProduct::CodingPlanTeam) => {
            let seat = match resolve_team_seat_id(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
                "",
                seat_id,
            )
            .await?
            {
                Ok(seat) => seat,
                Err(usage) => return Ok(usage),
            };
            let body = serde_json::json!({ "SeatID": seat, "Scene": "" }).to_string();
            match openapi_call(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
                "GetSeatInfoUsage",
                body.as_bytes(),
            )
            .await
            {
                VolcCall::Auth(detail) => Ok(auth_err(detail)),
                VolcCall::Transient(detail) => Err(format!("GetSeatInfoUsage: {detail}")),
                VolcCall::Soft(detail) => Ok(soft_err(format!("GetSeatInfoUsage: {detail}"))),
                VolcCall::Body(resp) => {
                    let result = resp.get("Result").unwrap_or(&resp);
                    let tiers = parse_coding_plan_tiers(result);
                    if !tiers.is_empty() {
                        Ok(ok(tiers, Some("Coding Plan Team".to_string())))
                    } else {
                        Ok(soft_err(
                            "No active Coding Plan Team usage found for this seat.".to_string(),
                        ))
                    }
                }
            }
        }
        None => {
            // Legacy relay-preset auto-probe: Agent Plan first, then Coding Plan.
            let mut soft_errors: Vec<String> = Vec::new();
            match query_agent_plan_personal(openapi_host, &region, access_key_id, secret_access_key)
                .await?
            {
                Ok(usage) => return Ok(usage),
                Err(detail) => soft_errors.push(detail),
            }
            match query_coding_plan_personal(
                openapi_host,
                &region,
                access_key_id,
                secret_access_key,
            )
            .await?
            {
                Ok(usage) => return Ok(usage),
                Err(detail) => soft_errors.push(detail),
            }
            if !soft_errors.is_empty() {
                Ok(soft_err(soft_errors.join("; ")))
            } else {
                Ok(soft_err(
                    "No active Volcengine subscription found (signature OK).".to_string(),
                ))
            }
        }
    }
}

/// Legacy auto-probing entry point preserved for callers that do not pass an
/// explicit product SKU.
pub async fn query_usage(
    access_key_id: &str,
    secret_access_key: &str,
    base_url: &str,
) -> Result<VolcengineUsage, String> {
    query_usage_for_product(access_key_id, secret_access_key, base_url, None, None).await
}

/// Tauri command: query Volcengine Agent/Coding Plan usage with an AK/SK pair.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn subscription_volcengine_usage(
    access_key_id: String,
    secret_access_key: String,
    base_url: String,
    product: Option<String>,
    seat_id: Option<String>,
) -> Result<VolcengineUsage, String> {
    if access_key_id.trim().is_empty() || secret_access_key.trim().is_empty() {
        return Ok(soft_err(
            "Missing Volcengine AccessKey ID / Secret.".to_string(),
        ));
    }
    let parsed_product = match product.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match VolcengineProduct::parse(raw) {
            Some(p) => Some(p),
            None => {
                return Ok(soft_err(format!(
                    "Unsupported Volcengine subscription product: {raw}"
                )))
            }
        },
        None => None,
    };
    query_usage_for_product(
        access_key_id.trim(),
        secret_access_key.trim(),
        &base_url,
        parsed_product,
        seat_id.as_deref(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixed_now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::from_timestamp(1_700_000_000, 0).expect("valid timestamp")
    }

    #[test]
    fn openapi_target_and_region_handle_mainland_and_byteplus_hosts() {
        assert_eq!(
            openapi_target("https://ark.cn-beijing.volces.com/api/plan/v3"),
            (OPENAPI_HOST, "cn-beijing".to_string())
        );
        assert_eq!(
            openapi_target("https://ark.ap-southeast.bytepluses.com/api/coding"),
            (BYTEPLUS_OPENAPI_HOST, "ap-southeast-1".to_string())
        );
        assert_eq!(
            openapi_target("https://ark.ap-southeast-1.bytepluses.com/api/coding/v3"),
            (BYTEPLUS_OPENAPI_HOST, "ap-southeast-1".to_string())
        );
        // Spoofed/malformed hosts must NOT route to BytePlus or inject garbage regions.
        assert_eq!(
            openapi_target("https://bytepluses.com.attacker.tld/api/coding"),
            (OPENAPI_HOST, "cn-beijing".to_string())
        );
        assert_eq!(
            openapi_target("https://bytepluses.com@evil.example/api/coding"),
            (OPENAPI_HOST, "cn-beijing".to_string())
        );
        assert_eq!(
            openapi_target("https://ark.cn-beijing?foo=1.volces.com"),
            (OPENAPI_HOST, "cn-beijing".to_string())
        );
        assert_eq!(region_of("https://example.com"), "cn-beijing"); // fallback
    }

    #[test]
    fn product_parse_accepts_known_skus_and_rejects_unknown() {
        assert_eq!(
            VolcengineProduct::parse("agent-plan"),
            Some(VolcengineProduct::AgentPlan)
        );
        assert_eq!(
            VolcengineProduct::parse("coding-plan"),
            Some(VolcengineProduct::CodingPlan)
        );
        assert_eq!(
            VolcengineProduct::parse("agent-plan-team"),
            Some(VolcengineProduct::AgentPlanTeam)
        );
        assert_eq!(
            VolcengineProduct::parse("coding-plan-team"),
            Some(VolcengineProduct::CodingPlanTeam)
        );
        assert_eq!(VolcengineProduct::parse("unknown"), None);
    }

    #[test]
    fn canonical_query_is_key_sorted_and_encoded() {
        let cq = canonical_query("GetAFPUsage", "cn-beijing");
        assert_eq!(
            cq,
            "Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01"
        );
    }

    #[test]
    fn sign_is_deterministic_and_uses_volcengine_scheme() {
        let cq = canonical_query("GetAFPUsage", "cn-beijing");
        let (auth, x_date, x_content) = sign(
            OPENAPI_HOST,
            "AKID",
            "SECRET",
            "cn-beijing",
            &cq,
            b"",
            fixed_now(),
        );
        // Volcengine deviations: HMAC-SHA256 algorithm, scope ends in /request.
        assert!(auth.starts_with("HMAC-SHA256 Credential=AKID/"));
        assert!(auth.contains("/cn-beijing/ark/request,"));
        assert!(auth.contains("SignedHeaders=host;x-date;x-content-sha256;content-type"));
        assert_eq!(x_date, "20231114T221320Z");
        // Empty-body sha256 is the well-known constant.
        assert_eq!(
            x_content,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // Signature is a stable 64-hex-char HMAC output.
        let sig = auth.rsplit("Signature=").next().unwrap();
        assert_eq!(sig.len(), 64);
        assert!(sig.chars().all(|c| c.is_ascii_hexdigit()));
        // Re-signing the same inputs is byte-identical.
        let (auth2, _, _) = sign(
            OPENAPI_HOST,
            "AKID",
            "SECRET",
            "cn-beijing",
            &cq,
            b"",
            fixed_now(),
        );
        assert_eq!(auth, auth2);
        // Non-empty JSON body produces a different digest and signature.
        let (auth_body, _, x_content_body) = sign(
            OPENAPI_HOST,
            "AKID",
            "SECRET",
            "cn-beijing",
            &cq,
            br#"{"SeatIDs":["seat-1"]}"#,
            fixed_now(),
        );
        assert_ne!(x_content_body, x_content);
        assert_ne!(auth_body, auth);
    }

    #[test]
    fn parse_afp_tiers_skips_zero_quota_and_computes_percent_and_afp_totals() {
        let result = serde_json::json!({
            "AFPFiveHour": { "Quota": "100.0", "Used": "25.0", "ResetTime": "1700003600000" },
            "AFPWeekly": { "Quota": 0.0, "Used": 0.0 },
            "AFPMonthly": { "Quota": 200, "Used": 50, "ResetTime": "0" },
        });
        let tiers = parse_afp_tiers(&result);
        assert_eq!(tiers.len(), 2); // weekly skipped (Quota<=0)
        assert_eq!(tiers[0].name, "session");
        assert!((tiers[0].utilization - 25.0).abs() < 1e-9);
        assert_eq!(tiers[0].used, Some(25.0));
        assert_eq!(tiers[0].quota, Some(100.0));
        assert_eq!(tiers[0].unit.as_deref(), Some("AFP"));
        assert_eq!(
            tiers[0].resets_at.as_deref(),
            Some("2023-11-14T23:13:20.000Z")
        );
        assert_eq!(tiers[1].name, "monthly");
        assert!((tiers[1].utilization - 25.0).abs() < 1e-9);
        assert!(tiers[1].resets_at.is_none());

        // Non-finite or negative Used values must be skipped rather than emitting NaN/negative %.
        let bad = serde_json::json!({
            "AFPFiveHour": { "Quota": "100.0", "Used": "NaN" },
            "AFPWeekly": { "Quota": "100.0", "Used": "Infinity" },
            "AFPMonthly": { "Quota": "100.0", "Used": "-5.0" },
        });
        assert!(parse_afp_tiers(&bad).is_empty());
    }

    #[test]
    fn parse_coding_plan_tiers_maps_levels_and_skips_missing_percent() {
        let result = serde_json::json!({
            "QuotaUsage": [
                { "Level": "session", "Percent": 42.0, "ResetTime": "1700003600" },
                { "Level": "weekly", "UsedPercent": 10.0 },
                { "Level": "monthly" },
                { "Level": "5h", "Percent": "NaN" },
                { "Level": "7d", "Percent": -1.0 },
                { "Level": "bogus", "Percent": 99.0 },
            ]
        });
        let tiers = parse_coding_plan_tiers(&result);
        assert_eq!(tiers.len(), 2); // monthly (missing), NaN, negative & bogus level skipped
        assert_eq!(tiers[0].name, "session");
        assert!((tiers[0].utilization - 42.0).abs() < 1e-9);
        assert_eq!(
            tiers[0].resets_at.as_deref(),
            Some("2023-11-14T23:13:20.000Z")
        );
        assert_eq!(tiers[1].name, "weekly");
    }

    #[test]
    fn parse_seat_id_and_seat_afp_result_extract_matching_seat() {
        assert_eq!(
            parse_seat_id(&serde_json::json!({ "SeatID": "seat-direct" })).as_deref(),
            Some("seat-direct")
        );
        assert_eq!(
            parse_seat_id(&serde_json::json!({ "SeatInfo": { "SeatID": "seat-nested" } }))
                .as_deref(),
            Some("seat-nested")
        );
        assert_eq!(
            parse_seat_id(&serde_json::json!({ "Seats": [{ "SeatID": "seat-list" }] })).as_deref(),
            Some("seat-list")
        );

        let result = serde_json::json!({
            "SeatAFPUsages": [
                {
                    "SeatID": "seat-other",
                    "PlanType": "Small",
                    "AFPFiveHour": { "Quota": "10", "Used": "1" }
                },
                {
                    "SeatID": "seat-target",
                    "PlanType": "Max",
                    "AFPFiveHour": { "Quota": "100.0", "Used": "42.3", "ResetTime": 1_778_806_800_000_i64 },
                    "AFPMonthly": { "Quota": "4000.0", "Used": "1000.0" }
                }
            ]
        });
        let (tiers, plan) = parse_seat_afp_result(&result, "seat-target");
        assert_eq!(plan.as_deref(), Some("Agent Plan Team Max"));
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, "session");
        assert!((tiers[0].utilization - 42.3).abs() < 1e-9);
        assert_eq!(tiers[1].name, "monthly");
        assert!((tiers[1].utilization - 25.0).abs() < 1e-9);

        // Missing target seat must NOT silently attribute another seat's usage.
        let (missing_tiers, missing_plan) = parse_seat_afp_result(&result, "seat-missing");
        assert!(missing_tiers.is_empty());
        assert!(missing_plan.is_none());

        // Single unnamed entry remains supported.
        let unnamed = serde_json::json!({
            "SeatAFPUsages": [{ "AFPFiveHour": { "Quota": "100", "Used": "10" } }]
        });
        let (unnamed_tiers, _) = parse_seat_afp_result(&unnamed, "seat-any");
        assert_eq!(unnamed_tiers.len(), 1);
    }

    #[test]
    fn truncate_snippet_preserves_utf8_boundaries() {
        assert_eq!(truncate_snippet("火山引擎测试", 4), "火山引擎…");
        assert_eq!(truncate_snippet("short", 10), "short");
    }

    #[test]
    fn auth_error_codes_are_recognized() {
        assert!(is_auth_error_code("SignatureDoesNotMatch"));
        assert!(is_auth_error_code("AccessDenied"));
        assert!(!is_auth_error_code("InvalidParameter"));
    }

    #[tokio::test]
    async fn empty_aksk_and_unknown_product_short_circuit() {
        let out = subscription_volcengine_usage(
            "".into(),
            "".into(),
            "https://ark.cn-beijing.volces.com/api/coding".into(),
            None,
            None,
        )
        .await
        .unwrap();
        assert!(!out.ok);
        assert!(!out.auth_error);
        assert!(out.error.is_some());

        let bad_product = subscription_volcengine_usage(
            "AKID".into(),
            "SECRET".into(),
            "https://ark.cn-beijing.volces.com/api/plan/v3".into(),
            Some("not-a-plan".into()),
            None,
        )
        .await
        .unwrap();
        assert!(!bad_product.ok);
        assert!(!bad_product.auth_error);
        assert!(bad_product
            .error
            .as_deref()
            .unwrap()
            .contains("Unsupported Volcengine subscription product"));
    }
}
