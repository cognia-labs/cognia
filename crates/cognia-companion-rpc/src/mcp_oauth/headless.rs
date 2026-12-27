//! Headless MCP OAuth service and callback route.

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::headless_store::{
    attempt_exists, cancel_owner, clear_entry, consume_state, current_attempt, ensure_inflight,
    expires_at_ms, insert_if_inflight, load_entry, new_state, owner_storage_lock, remove_attempt,
    save_entry, storage_key, HeadlessAttempt, HeadlessInflightGuard,
};
use super::{helper::run_helper_input, McpAuthEntry, ProjectionOut, StatusOut};

#[derive(Debug, Clone, Serialize)]
pub struct HeadlessAuthResultOut {
    pub ok: bool,
    pub status: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

pub async fn headless_status(account_id: &str, server_name: &str) -> Result<StatusOut, String> {
    let entry = load_entry(storage_key(account_id, server_name)).await?;
    let attempt = current_attempt(account_id, server_name);
    Ok(StatusOut {
        status: attempt.as_ref().map(|value| value.status.clone()),
        attempt_id: attempt.as_ref().map(|value| value.attempt_id.clone()),
        authorization_url: attempt.map(|value| value.authorization_url),
        ..StatusOut::from_entry(entry.as_ref())
    })
}

pub async fn headless_load_entry(
    account_id: &str,
    server_name: &str,
) -> Result<Option<ProjectionOut>, String> {
    Ok(load_entry(storage_key(account_id, server_name))
        .await?
        .map(|entry| ProjectionOut::from_entry(&entry)))
}

pub async fn headless_clear(account_id: &str, server_name: &str) -> Result<(), String> {
    let key = storage_key(account_id, server_name);
    cancel_owner(account_id, server_name);
    let _storage_guard = owner_storage_lock(account_id, server_name).lock().await;
    clear_entry(key).await
}

pub async fn headless_authenticate(
    account_id: &str,
    server_name: &str,
    server: Value,
) -> Result<HeadlessAuthResultOut, String> {
    begin_attempt(SignInTarget {
        account_id,
        server_name,
        key: storage_key(account_id, server_name),
        server,
        helper_path: &headless_helper_path()?,
        redirect_url: headless_redirect_url()?,
        device_id: None,
    })
    .await
}

pub(super) struct SignInTarget<'a> {
    pub(super) account_id: &'a str,
    pub(super) server_name: &'a str,
    pub(super) key: String,
    pub(super) server: Value,
    pub(super) helper_path: &'a str,
    pub(super) redirect_url: String,
    /// See [`HeadlessAttempt::device_id`].
    pub(super) device_id: Option<String>,
}

pub(super) async fn begin_attempt(
    target: SignInTarget<'_>,
) -> Result<HeadlessAuthResultOut, String> {
    let SignInTarget {
        account_id,
        server_name,
        key,
        server,
        helper_path,
        redirect_url,
        device_id,
    } = target;
    let attempt_id = uuid::Uuid::new_v4().to_string();
    let inflight = HeadlessInflightGuard::begin(account_id, server_name)?;
    let state = new_state();
    let expiry = expires_at_ms();
    let input = serde_json::json!({
        "serverName": server_name,
        "server": server,
        "entry": load_entry(key.clone()).await?.unwrap_or_default(),
        "redirectUrl": redirect_url,
        "state": state,
    });
    let output = run_helper_input(&input, helper_path, "headless-prepare").await?;
    if output.result.status == "authorized" {
        let _storage_guard = owner_storage_lock(account_id, server_name).lock().await;
        ensure_inflight(account_id, server_name, &inflight.token)?;
        if let Some(entry) = output.entry {
            save_entry(key.clone(), entry).await?;
            if ensure_inflight(account_id, server_name, &inflight.token).is_err() {
                clear_entry(key).await?;
                return Err("OAuth attempt was cleared".to_string());
            }
        }
        return Ok(HeadlessAuthResultOut {
            ok: output.result.ok,
            status: output.result.status,
            message: output.result.message,
            attempt_id: None,
            authorization_url: None,
            expires_at_ms: None,
        });
    }
    if output.result.status != "pending" || !output.result.ok {
        return Ok(HeadlessAuthResultOut {
            ok: output.result.ok,
            status: output.result.status,
            message: output.result.message,
            attempt_id: None,
            authorization_url: None,
            expires_at_ms: None,
        });
    }

    let authorization_url = output
        .authorization_url
        .ok_or_else(|| "oauth helper returned no authorization URL".to_string())?;
    let entry = output.entry.unwrap_or_default();
    let _storage_guard = owner_storage_lock(account_id, server_name).lock().await;
    ensure_inflight(account_id, server_name, &inflight.token)?;
    save_entry(key.clone(), entry).await?;
    if ensure_inflight(account_id, server_name, &inflight.token).is_err() {
        clear_entry(key.clone()).await?;
        return Err("OAuth attempt was cleared".to_string());
    }
    let mut attempt = HeadlessAttempt::pending(
        attempt_id.clone(),
        account_id.to_string(),
        server_name.to_string(),
        key,
        server,
        state,
        redirect_url,
        authorization_url.clone(),
        expiry,
    );
    if let Some(device_id) = device_id {
        attempt = attempt.completed_by(device_id);
    }
    insert_if_inflight(account_id, server_name, &inflight.token, attempt)?;
    Ok(HeadlessAuthResultOut {
        ok: true,
        status: "pending".to_string(),
        message: "authorization required".to_string(),
        attempt_id: Some(attempt_id),
        authorization_url: Some(authorization_url),
        expires_at_ms: Some(expiry),
    })
}

pub async fn headless_refresh(
    account_id: &str,
    server_name: &str,
    server: Value,
) -> Result<Option<ProjectionOut>, String> {
    let key = storage_key(account_id, server_name);
    refresh_entry(
        account_id,
        server_name,
        key,
        server,
        &headless_helper_path()?,
    )
    .await
}

pub(super) async fn refresh_entry(
    account_id: &str,
    server_name: &str,
    key: String,
    server: Value,
    helper_path: &str,
) -> Result<Option<ProjectionOut>, String> {
    let inflight = HeadlessInflightGuard::begin(account_id, server_name)?;
    let input = serde_json::json!({
        "serverName": server_name,
        "server": server,
        "entry": load_entry(key.clone()).await?.unwrap_or_default(),
    });
    let output = run_helper_input(&input, helper_path, "refresh").await?;
    let _storage_guard = owner_storage_lock(account_id, server_name).lock().await;
    if ensure_inflight(account_id, server_name, &inflight.token).is_err() {
        return Err("OAuth refresh was cleared".to_string());
    }
    if let Some(entry) = output.entry {
        let projection = ProjectionOut::from_entry(&entry);
        save_entry(key.clone(), entry).await?;
        if ensure_inflight(account_id, server_name, &inflight.token).is_err() {
            clear_entry(key).await?;
            return Err("OAuth refresh was cleared".to_string());
        }
        Ok(Some(projection))
    } else {
        Ok(None)
    }
}

#[derive(Deserialize)]
pub struct HeadlessCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    iss: Option<String>,
}

pub async fn headless_callback_handler(
    State(state): State<cognia_companion::SharedState>,
    Query(query): Query<HeadlessCallbackQuery>,
) -> Response {
    if std::env::var("COGNIA_MCP_OAUTH_CALLBACK_ENABLED")
        .is_ok_and(|value| value.eq_ignore_ascii_case("false"))
    {
        return callback_page(StatusCode::NOT_FOUND, "OAuth callback is disabled");
    }
    let Some(callback_state) = query.state.as_deref() else {
        return callback_page(StatusCode::BAD_REQUEST, "Invalid or expired OAuth state");
    };
    let Some(attempt) = consume_state(callback_state) else {
        return callback_page(StatusCode::BAD_REQUEST, "Invalid or expired OAuth state");
    };
    if let Some(error) = query.error {
        remove_attempt(&attempt.attempt_id);
        state.event_bus.publish(
            "mcp://oauth/login-completed".to_string(),
            serde_json::json!({
                "accountId": attempt.account_id,
                "serverName": attempt.server_name,
                "attemptId": attempt.attempt_id,
                "status": "denied",
                "error": error,
            }),
        );
        return callback_page(
            StatusCode::BAD_REQUEST,
            query
                .error_description
                .as_deref()
                .unwrap_or("Authorization denied"),
        );
    }
    let Some(code) = query
        .code
        .filter(|value| !value.is_empty() && value.len() <= 8192)
    else {
        remove_attempt(&attempt.attempt_id);
        return callback_page(StatusCode::BAD_REQUEST, "Missing authorization code");
    };
    let outcome = match headless_helper_path() {
        Ok(helper_path) => finish_attempt(&attempt, code, query.iss.as_deref(), &helper_path).await,
        Err(_) => {
            remove_attempt(&attempt.attempt_id);
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "OAuth helper is unavailable".to_string(),
            ))
        }
    };
    match outcome {
        Ok(()) => {
            state.event_bus.publish(
                "mcp://oauth/login-completed".to_string(),
                serde_json::json!({
                    "accountId": attempt.account_id,
                    "serverName": attempt.server_name,
                    "attemptId": attempt.attempt_id,
                    "status": "authorized",
                }),
            );
            callback_page(
                StatusCode::OK,
                "Authorization complete. You can close this tab.",
            )
        }
        Err((status, message)) => callback_page(status, &message),
    }
}

/// Exchange the code of a consumed attempt and store the tokens. The attempt is
/// over afterwards, whatever the outcome.
pub(super) async fn finish_attempt(
    attempt: &HeadlessAttempt,
    code: String,
    iss: Option<&str>,
    helper_path: &str,
) -> Result<(), (StatusCode, String)> {
    let outcome = exchange(attempt, code, iss, helper_path).await;
    remove_attempt(&attempt.attempt_id);
    outcome
}

/// RFC 9207: a code that another server issued is not exchanged here. A server
/// that says it always names itself must do so.
fn issuer_matches(entry: &McpAuthEntry, iss: Option<&str>) -> bool {
    let metadata = |field: &str| {
        entry
            .discovery_state
            .as_ref()?
            .get("authorizationServerMetadata")?
            .get(field)
    };
    match (metadata("issuer").and_then(Value::as_str), iss) {
        (Some(expected), Some(iss)) => expected.trim_end_matches('/') == iss.trim_end_matches('/'),
        (None, Some(_)) => true,
        (_, None) => {
            metadata("authorization_response_iss_parameter_supported") != Some(&Value::Bool(true))
        }
    }
}

async fn exchange(
    attempt: &HeadlessAttempt,
    code: String,
    iss: Option<&str>,
    helper_path: &str,
) -> Result<(), (StatusCode, String)> {
    let storage_failed = |_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Token storage failed".to_string(),
        )
    };
    let cleared = || {
        (
            StatusCode::CONFLICT,
            "OAuth attempt was cleared".to_string(),
        )
    };
    let stored_entry = load_entry(attempt.storage_key.clone())
        .await
        .map_err(storage_failed)?
        .unwrap_or_default();
    if !issuer_matches(&stored_entry, iss) {
        return Err((
            StatusCode::BAD_REQUEST,
            "The code came from another server".to_string(),
        ));
    }
    let input = serde_json::json!({
        "serverName": attempt.server_name,
        "server": attempt.server,
        "entry": stored_entry,
        "redirectUrl": attempt.redirect_url,
        "state": attempt.state,
        "code": code,
    });
    let output = run_helper_input(&input, helper_path, "headless-complete").await;
    let _storage_guard = owner_storage_lock(&attempt.account_id, &attempt.server_name)
        .lock()
        .await;
    if !attempt_exists(&attempt.attempt_id) {
        return Err(cleared());
    }
    let output =
        output.map_err(|_| (StatusCode::BAD_GATEWAY, "Token exchange failed".to_string()))?;
    if !output.result.ok || output.result.status != "authorized" {
        return Err((StatusCode::BAD_GATEWAY, output.result.message));
    }
    let entry = output.entry.ok_or_else(|| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "OAuth helper returned no token state".to_string(),
        )
    })?;
    save_entry(attempt.storage_key.clone(), entry)
        .await
        .map_err(storage_failed)?;
    if !attempt_exists(&attempt.attempt_id) {
        let _ = clear_entry(attempt.storage_key.clone()).await;
        return Err(cleared());
    }
    Ok(())
}

fn callback_page(status: StatusCode, message: &str) -> Response {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;");
    (
        status,
        Html(format!(
            "<!doctype html><meta charset=\"utf-8\"><title>Cognia MCP OAuth</title><p>{escaped}</p>"
        )),
    )
        .into_response()
}

pub(super) fn headless_helper_path() -> Result<String, String> {
    let path = super::resolve_mcp_sidecar_path().with_file_name("mcp-oauth-helper.mjs");
    if !path.is_file() {
        return Err("packaged MCP OAuth helper is unavailable".to_string());
    }
    Ok(path.to_string_lossy().into_owned())
}

pub(super) fn headless_redirect_url() -> Result<String, String> {
    let raw = std::env::var("COGNIA_PUBLIC_URL")
        .map_err(|_| "COGNIA_PUBLIC_URL is required for Headless MCP OAuth".to_string())?;
    let mut url = url::Url::parse(&raw).map_err(|_| "COGNIA_PUBLIC_URL is invalid".to_string())?;
    let local_debug = std::env::var_os("COGNIA_LOCAL_DEBUG_TOKEN").is_some();
    if url.scheme() != "https"
        && !(local_debug
            && url.scheme() == "http"
            && url
                .host_str()
                .is_some_and(|host| host == "127.0.0.1" || host == "localhost"))
    {
        return Err("COGNIA_PUBLIC_URL must use HTTPS for MCP OAuth".to_string());
    }
    url.set_path("/integrations/mcp/oauth/callback");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_issuer_is_refused_only_when_the_server_promised_one() {
        let entry = |metadata: Value| McpAuthEntry {
            discovery_state: Some(serde_json::json!({ "authorizationServerMetadata": metadata })),
            ..Default::default()
        };
        const ISSUER: &str = "https://id.example";
        let promised = entry(serde_json::json!({
            "issuer": ISSUER, "authorization_response_iss_parameter_supported": true,
        }));
        let silent = entry(serde_json::json!({ "issuer": ISSUER }));
        let declined = entry(serde_json::json!({
            "issuer": ISSUER, "authorization_response_iss_parameter_supported": false,
        }));

        assert!(!issuer_matches(&promised, None));
        for lenient in [&silent, &declined, &McpAuthEntry::default()] {
            assert!(issuer_matches(lenient, None));
        }
        for named in [&promised, &silent, &declined] {
            assert!(issuer_matches(named, Some("https://id.example/")));
            assert!(!issuer_matches(named, Some("https://other.example")));
        }
    }

    #[tokio::test]
    async fn paired_status_and_load_project_the_same_grant() {
        let account = "test-paired-scope";
        let server = "sample";
        let entry = McpAuthEntry {
            tokens: Some(serde_json::json!({"access_token": "fixture", "scope": "catalog"})),
            ..Default::default()
        };
        save_entry(storage_key(account, server), entry)
            .await
            .unwrap();
        let status = serde_json::to_value(headless_status(account, server).await.unwrap()).unwrap();
        let access =
            serde_json::to_value(headless_load_entry(account, server).await.unwrap()).unwrap();
        headless_clear(account, server).await.unwrap();
        assert_eq!(status["scope"], "catalog");
        assert!(status.get("access_token").is_none());
        assert_eq!(access["scope"], "catalog");
    }

    #[tokio::test]
    async fn callback_pages_escape_provider_control_characters() {
        let response = callback_page(StatusCode::BAD_REQUEST, "<denied & unsafe>");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("&lt;denied &amp; unsafe&gt;"));
        assert!(!text.contains("<denied & unsafe>"));
    }
}
