//! The app-data storage protocol as the bridge sees it (ADR-0261 §4, plan
//! §4 "存储协议"). It mirrors `lib/artifacts/runtime/storage-protocol.ts`
//! exactly: three methods, `requestId` / `method` / `params` in, `requestId` /
//! `ok` / `result` or `error.code` out, the same limits. The app window is
//! untrusted, so every request is re-validated here before it reaches the
//! main window, and only the canonical fields are forwarded. The main
//! window's answers are checked against the request they answer.

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::error::ArtifactAppError;
use crate::limits::{
    REQUEST_ID_MAX_LEN, STORAGE_KEY_MAX_BYTES, STORAGE_MAX_DEPTH, STORAGE_VALUE_MAX_BYTES,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum StorageMethod {
    #[serde(rename = "storage.get")]
    Get,
    #[serde(rename = "storage.set")]
    Set,
    #[serde(rename = "storage.delete")]
    Delete,
}

impl StorageMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "storage.get",
            Self::Set => "storage.set",
            Self::Delete => "storage.delete",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "storage.get" => Some(Self::Get),
            "storage.set" => Some(Self::Set),
            "storage.delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

/// `STORAGE_ERROR_CODES`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageErrorCode {
    InvalidRequest,
    ScopeRevoked,
    QuotaExceeded,
    Timeout,
}

impl StorageErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::ScopeRevoked => "scope_revoked",
            Self::QuotaExceeded => "quota_exceeded",
            Self::Timeout => "timeout",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "invalid_request" => Some(Self::InvalidRequest),
            "scope_revoked" => Some(Self::ScopeRevoked),
            "quota_exceeded" => Some(Self::QuotaExceeded),
            "timeout" => Some(Self::Timeout),
            _ => None,
        }
    }
}

/// A request that passed every check, ready to forward.
#[derive(Clone, Debug, PartialEq)]
pub struct StorageRequest {
    request_id: String,
    method: StorageMethod,
    key: String,
    value: Option<Value>,
}

impl StorageRequest {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn method(&self) -> StorageMethod {
        self.method
    }

    /// Exactly the protocol's fields: whatever else the window sent is gone.
    pub fn to_json(&self) -> Value {
        let mut params = Map::new();
        params.insert("key".into(), Value::String(self.key.clone()));
        if let Some(value) = &self.value {
            params.insert("value".into(), value.clone());
        }
        json!({
            "requestId": self.request_id,
            "method": self.method.as_str(),
            "params": params,
        })
    }
}

/// Why a request was not forwarded: the answer the window gets, when its
/// request id could be read at all.
#[derive(Clone, Debug, PartialEq)]
pub struct StorageRefusal {
    pub request_id: Option<String>,
    pub code: StorageErrorCode,
}

impl StorageRefusal {
    /// The protocol answer, or `None` when the request had no usable id
    /// (the command then fails with `artifact_app_invalid_request`).
    pub fn response(&self) -> Option<StorageResponse> {
        self.request_id
            .as_deref()
            .map(|id| StorageResponse::error(id, self.code))
    }
}

/// `isRequestId`.
pub fn is_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= REQUEST_ID_MAX_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `validateStorageKey`.
fn valid_key(value: &Value) -> Option<&str> {
    let key = value.as_str()?;
    (!key.is_empty() && key.len() <= STORAGE_KEY_MAX_BYTES).then_some(key)
}

/// `isStorageJson`: plain JSON within the depth limit. serde_json cannot
/// hold a non-finite number, a function or a cycle, so only depth is left.
pub fn within_depth(value: &Value, depth: usize) -> bool {
    if depth > STORAGE_MAX_DEPTH {
        return false;
    }
    match value {
        Value::Array(items) => items.iter().all(|item| within_depth(item, depth + 1)),
        Value::Object(fields) => fields.values().all(|item| within_depth(item, depth + 1)),
        _ => true,
    }
}

/// `parseStorageRequest`, plus the value-size bound `checkStorageWrite`
/// applies (an oversized value is `quota_exceeded`, as in the TS host).
pub fn parse_request(raw: &Value) -> Result<StorageRequest, StorageRefusal> {
    let request_id = raw
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|id| is_request_id(id))
        .map(str::to_owned);
    let refuse = |code| StorageRefusal {
        request_id: request_id.clone(),
        code,
    };
    let invalid = || refuse(StorageErrorCode::InvalidRequest);
    let Some(record) = raw.as_object() else {
        return Err(invalid());
    };
    let Some(id) = request_id.clone() else {
        return Err(invalid());
    };
    let Some(params) = record.get("params").and_then(Value::as_object) else {
        return Err(invalid());
    };
    let Some(key) = params.get("key").and_then(valid_key) else {
        return Err(invalid());
    };
    let Some(method) = record
        .get("method")
        .and_then(Value::as_str)
        .and_then(StorageMethod::parse)
    else {
        return Err(invalid());
    };
    let value = match method {
        StorageMethod::Get | StorageMethod::Delete => {
            if params.len() != 1 {
                return Err(invalid());
            }
            None
        }
        StorageMethod::Set => {
            let Some(value) = params.get("value") else {
                return Err(invalid());
            };
            if params.len() != 2 || !within_depth(value, 0) {
                return Err(invalid());
            }
            let encoded = serde_json::to_vec(value).map_err(|_| invalid())?;
            if encoded.len() > STORAGE_VALUE_MAX_BYTES {
                return Err(refuse(StorageErrorCode::QuotaExceeded));
            }
            Some(value.clone())
        }
    };
    Ok(StorageRequest {
        request_id: id,
        method,
        key: key.to_owned(),
        value,
    })
}

/// A protocol answer. Held as JSON because `result` is `null` for `set` and
/// `delete` and an object for `get`; the constructors keep the shape valid.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(transparent)]
pub struct StorageResponse(Value);

impl StorageResponse {
    pub fn error(request_id: &str, code: StorageErrorCode) -> Self {
        Self(json!({ "requestId": request_id, "ok": false, "error": { "code": code.as_str() } }))
    }

    pub fn request_id(&self) -> &str {
        self.0["requestId"].as_str().unwrap_or_default()
    }

    /// The error code of a refusal, `None` for a success.
    pub fn error_code(&self) -> Option<StorageErrorCode> {
        self.0["error"]["code"]
            .as_str()
            .and_then(StorageErrorCode::parse)
    }

    pub fn as_json(&self) -> &Value {
        &self.0
    }

    /// `parseStorageResponse`, also requiring that it answers `request`: the
    /// same id, and a `result` shape that fits the method (`get` answers
    /// `{exists, value}`, `set` and `delete` answer `null`).
    pub fn parse_for(raw: Value, request: &StorageRequest) -> Result<Self, ArtifactAppError> {
        let invalid = ArtifactAppError::InvalidResponse;
        let record = raw.as_object().ok_or(invalid("not an object"))?;
        if record.get("requestId").and_then(Value::as_str) != Some(request.request_id()) {
            return Err(invalid("requestId does not match the request"));
        }
        match record.get("ok") {
            Some(Value::Bool(true)) => {
                let result = record.get("result").ok_or(invalid("missing result"))?;
                let canonical = match (request.method(), result) {
                    (StorageMethod::Get, Value::Object(fields)) => {
                        let exists = fields
                            .get("exists")
                            .and_then(Value::as_bool)
                            .ok_or(invalid("result.exists"))?;
                        let value = fields.get("value").ok_or(invalid("result.value"))?;
                        if !within_depth(value, 0) || (!exists && !value.is_null()) {
                            return Err(invalid("result.value"));
                        }
                        json!({ "exists": exists, "value": value })
                    }
                    (StorageMethod::Set | StorageMethod::Delete, Value::Null) => Value::Null,
                    _ => return Err(invalid("result does not fit the method")),
                };
                Ok(Self(json!({
                    "requestId": request.request_id(),
                    "ok": true,
                    "result": canonical,
                })))
            }
            Some(Value::Bool(false)) => {
                let code = record
                    .get("error")
                    .and_then(|error| error.get("code"))
                    .and_then(Value::as_str)
                    .and_then(StorageErrorCode::parse)
                    .ok_or(invalid("error.code"))?;
                Ok(Self::error(request.request_id(), code))
            }
            _ => Err(invalid("ok")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nest(depth: usize) -> Value {
        let mut value = json!(0);
        for _ in 0..depth {
            value = json!([value]);
        }
        value
    }

    #[test]
    fn accepts_the_three_request_shapes_and_forwards_only_their_fields() {
        let get = parse_request(&json!({
            "requestId": "r1", "method": "storage.get", "params": { "key": "todos" }, "extra": true
        }))
        .unwrap();
        assert_eq!(get.method(), StorageMethod::Get);
        assert_eq!(
            get.to_json(),
            json!({ "requestId": "r1", "method": "storage.get", "params": { "key": "todos" } })
        );
        let set = parse_request(&json!({
            "requestId": "r-2_x", "method": "storage.set", "params": { "key": "k", "value": { "a": [1, null] } }
        }))
        .unwrap();
        assert_eq!(set.to_json()["params"]["value"], json!({ "a": [1, null] }));
        let delete = parse_request(&json!({
            "requestId": "r3", "method": "storage.delete", "params": { "key": "k" }
        }))
        .unwrap();
        assert_eq!(delete.method(), StorageMethod::Delete);
    }

    #[test]
    fn refuses_malformed_requests_like_the_frame_protocol() {
        let invalid = |raw: Value| parse_request(&raw).unwrap_err();
        // No usable id: no protocol answer at all.
        for raw in [
            json!(null),
            json!([1]),
            json!({ "method": "storage.get", "params": { "key": "k" } }),
            json!({ "requestId": "", "method": "storage.get", "params": { "key": "k" } }),
            json!({ "requestId": "a b", "method": "storage.get", "params": { "key": "k" } }),
            json!({ "requestId": "x".repeat(65), "method": "storage.get", "params": { "key": "k" } }),
        ] {
            let refusal = invalid(raw.clone());
            assert_eq!(refusal.request_id, None, "{raw}");
            assert!(refusal.response().is_none());
        }
        // A usable id: answered `invalid_request`.
        for raw in [
            json!({ "requestId": "r", "method": "storage.clear", "params": { "key": "k" } }),
            json!({ "requestId": "r", "method": "storage.get", "params": { "key": "" } }),
            json!({ "requestId": "r", "method": "storage.get", "params": { "key": "k".repeat(129) } }),
            json!({ "requestId": "r", "method": "storage.get", "params": { "key": 1 } }),
            json!({ "requestId": "r", "method": "storage.get", "params": { "key": "k", "value": 1 } }),
            json!({ "requestId": "r", "method": "storage.set", "params": { "key": "k" } }),
            json!({ "requestId": "r", "method": "storage.set", "params": { "key": "k", "value": 1, "x": 2 } }),
            json!({ "requestId": "r", "method": "storage.set", "params": { "key": "k", "value": nest(33) } }),
            json!({ "requestId": "r", "method": "storage.get", "params": [] }),
        ] {
            let refusal = invalid(raw.clone());
            assert_eq!(refusal.request_id.as_deref(), Some("r"), "{raw}");
            assert_eq!(refusal.code, StorageErrorCode::InvalidRequest, "{raw}");
            assert_eq!(
                refusal.response().unwrap().as_json(),
                &json!({ "requestId": "r", "ok": false, "error": { "code": "invalid_request" } })
            );
        }
    }

    #[test]
    fn enforces_the_key_value_and_depth_bounds() {
        let key = "é".repeat(64); // 128 UTF-8 bytes
        assert!(parse_request(
            &json!({ "requestId": "r", "method": "storage.get", "params": { "key": key } })
        )
        .is_ok());
        let long = "é".repeat(65);
        assert!(parse_request(
            &json!({ "requestId": "r", "method": "storage.get", "params": { "key": long } })
        )
        .is_err());
        assert!(within_depth(&nest(32), 0));
        assert!(!within_depth(&nest(33), 0));
        // 64 KiB encoded: the two quotes count.
        let fits = "a".repeat(64 * 1024 - 2);
        assert!(parse_request(&json!({ "requestId": "r", "method": "storage.set", "params": { "key": "k", "value": fits } })).is_ok());
        let over = "a".repeat(64 * 1024 - 1);
        let refusal = parse_request(&json!({ "requestId": "r", "method": "storage.set", "params": { "key": "k", "value": over } })).unwrap_err();
        assert_eq!(refusal.code, StorageErrorCode::QuotaExceeded);
    }

    #[test]
    fn answers_must_fit_the_request_they_answer() {
        let get = parse_request(
            &json!({ "requestId": "g", "method": "storage.get", "params": { "key": "k" } }),
        )
        .unwrap();
        let set = parse_request(&json!({ "requestId": "s", "method": "storage.set", "params": { "key": "k", "value": 1 } })).unwrap();

        let ok = StorageResponse::parse_for(
            json!({ "requestId": "g", "ok": true, "result": { "exists": true, "value": [1] }, "x": 1 }),
            &get,
        )
        .unwrap();
        assert_eq!(
            ok.as_json(),
            &json!({ "requestId": "g", "ok": true, "result": { "exists": true, "value": [1] } })
        );
        assert_eq!(ok.error_code(), None);
        let none = StorageResponse::parse_for(
            json!({ "requestId": "g", "ok": true, "result": { "exists": false, "value": null } }),
            &get,
        );
        assert!(none.is_ok());
        let written = StorageResponse::parse_for(
            json!({ "requestId": "s", "ok": true, "result": null }),
            &set,
        )
        .unwrap();
        assert_eq!(written.request_id(), "s");
        let refused = StorageResponse::parse_for(
            json!({ "requestId": "s", "ok": false, "error": { "code": "quota_exceeded" } }),
            &set,
        )
        .unwrap();
        assert_eq!(refused.error_code(), Some(StorageErrorCode::QuotaExceeded));

        for (raw, request) in [
            (
                json!({ "requestId": "x", "ok": true, "result": null }),
                &set,
            ),
            (
                json!({ "requestId": "s", "ok": true, "result": { "exists": true, "value": 1 } }),
                &set,
            ),
            (
                json!({ "requestId": "g", "ok": true, "result": null }),
                &get,
            ),
            (
                json!({ "requestId": "g", "ok": true, "result": { "exists": false, "value": 1 } }),
                &get,
            ),
            (
                json!({ "requestId": "g", "ok": true, "result": { "value": 1 } }),
                &get,
            ),
            (
                json!({ "requestId": "s", "ok": false, "error": { "code": "boom" } }),
                &set,
            ),
            (json!({ "requestId": "s", "ok": "yes" }), &set),
            (json!({ "requestId": "s", "ok": true }), &set),
            (json!("s"), &set),
        ] {
            let error = StorageResponse::parse_for(raw.clone(), request).unwrap_err();
            assert_eq!(error.code(), "artifact_app_invalid_response", "{raw}");
        }
    }

    #[test]
    fn error_answers_have_the_protocol_shape() {
        for code in [
            StorageErrorCode::InvalidRequest,
            StorageErrorCode::ScopeRevoked,
            StorageErrorCode::QuotaExceeded,
            StorageErrorCode::Timeout,
        ] {
            let response = StorageResponse::error("r", code);
            assert_eq!(response.error_code(), Some(code));
            assert_eq!(
                serde_json::to_value(&response).unwrap(),
                json!({ "requestId": "r", "ok": false, "error": { "code": code.as_str() } })
            );
        }
        let codes = include_str!("../../../lib/artifacts/runtime/storage-protocol.ts");
        for code in [
            "invalid_request",
            "scope_revoked",
            "quota_exceeded",
            "timeout",
        ] {
            assert!(codes.contains(&format!("\"{code}\"")), "{code}");
        }
    }
}
