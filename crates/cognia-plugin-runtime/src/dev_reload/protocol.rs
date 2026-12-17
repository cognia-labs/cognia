//! Shared development reload request and session event contracts.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct ReloadRequest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default = "default_attempt")]
    pub attempt: u64,
    #[serde(default = "default_activate")]
    pub activate: bool,
    #[serde(default)]
    pub bundle_path: Option<String>,
    #[serde(default)]
    pub source_dir: Option<String>,
    #[serde(default)]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PluginDevSessionEventRequest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub session_id: String,
    pub attempt: u64,
    pub event: String,
    #[serde(default)]
    pub project_name: Option<String>,
    #[serde(default)]
    pub stage: Option<String>,
    pub occurred_at: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

const fn default_schema_version() -> u32 {
    1
}

const fn default_attempt() -> u64 {
    1
}

const fn default_activate() -> bool {
    true
}

impl ReloadRequest {
    /// Check the request before touching a package or contacting the renderer.
    pub fn validated_session_id(&self) -> Result<String, &'static str> {
        if self.schema_version != 1 {
            return Err("unsupported reload schema_version");
        }
        if self.attempt == 0 {
            return Err("reload attempt must be greater than zero");
        }
        if self.bundle_path.is_some() && self.source_dir.is_some() {
            return Err("reload accepts only one of bundle_path or source_dir");
        }
        let session_id = match self.session_id.as_deref() {
            Some(value) => uuid::Uuid::parse_str(value).map_err(|_| "session_id must be a UUID")?,
            None => uuid::Uuid::new_v4(),
        };
        if self.bundle_path.is_none()
            && self.source_dir.is_none()
            && self
                .plugin_id
                .as_deref()
                .is_none_or(|id| id.trim().is_empty())
        {
            return Err("reload requires bundle_path, source_dir, or plugin_id");
        }
        Ok(session_id.to_string())
    }
}

const PLUGIN_DEV_SESSION_EVENTS: [&str; 8] = [
    "session_started",
    "heartbeat",
    "change_detected",
    "build_started",
    "build_succeeded",
    "build_failed",
    "session_stopping",
    "session_stopped",
];

impl PluginDevSessionEventRequest {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err("unsupported session event schema_version".into());
        }
        uuid::Uuid::parse_str(&self.session_id).map_err(|_| "session_id must be a UUID")?;
        if !PLUGIN_DEV_SESSION_EVENTS.contains(&self.event.as_str()) {
            return Err(format!(
                "unsupported plugin dev session event: {}",
                self.event
            ));
        }
        if self
            .summary
            .as_ref()
            .is_some_and(|value| value.chars().count() > 1024)
        {
            return Err("session event summary exceeds 1024 characters".into());
        }
        for (name, value) in [
            ("project_name", self.project_name.as_deref()),
            ("stage", self.stage.as_deref()),
        ] {
            if value.is_some_and(|value| value.chars().count() > 128) {
                return Err(format!("session event {name} exceeds 128 characters"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reload_request_deserializes_source_dir() {
        let request: ReloadRequest =
            serde_json::from_value(json!({"source_dir":"C:/plugins/demo"})).unwrap();
        assert_eq!(request.source_dir.as_deref(), Some("C:/plugins/demo"));
        assert!(request.bundle_path.is_none());
        assert!(request.plugin_id.is_none());
        assert_eq!(request.schema_version, 1);
        assert_eq!(request.attempt, 1);
        assert!(request.activate);
    }

    #[test]
    fn reload_request_accepts_trustworthy_dev_session_fields() {
        let request: ReloadRequest = serde_json::from_value(json!({
            "schema_version": 1,
            "session_id": "550e8400-e29b-41d4-a716-446655440000",
            "attempt": 7,
            "activate": true,
            "bundle_path": "/tmp/demo.cpk",
            "plugin_id": "demo.plugin"
        }))
        .unwrap();
        assert_eq!(request.schema_version, 1);
        assert_eq!(
            request.session_id.as_deref(),
            Some("550e8400-e29b-41d4-a716-446655440000")
        );
        assert_eq!(request.attempt, 7);
        assert!(request.activate);
    }

    #[test]
    fn dev_session_event_accepts_only_the_public_event_catalog() {
        let valid: PluginDevSessionEventRequest = serde_json::from_value(json!({
            "schema_version": 1,
            "session_id": "550e8400-e29b-41d4-a716-446655440000",
            "attempt": 1,
            "event": "build_started",
            "occurred_at": "2026-08-29T12:00:00Z"
        }))
        .unwrap();
        assert!(valid.validate().is_ok());

        let invalid = PluginDevSessionEventRequest {
            event: "arbitrary_event".into(),
            ..valid
        };
        assert!(invalid.validate().is_err());

        let oversized = PluginDevSessionEventRequest {
            project_name: Some("x".repeat(129)),
            ..serde_json::from_value(json!({
                "schema_version": 1,
                "session_id": "550e8400-e29b-41d4-a716-446655440000",
                "attempt": 1,
                "event": "heartbeat",
                "occurred_at": "2026-08-29T12:00:00Z"
            }))
            .unwrap()
        };
        assert!(oversized.validate().is_err());
    }

    #[test]
    fn invalid_reload_requests_keep_their_original_errors_and_precedence() {
        for (payload, error) in [
            (
                json!({"schema_version": 2, "attempt": 0}),
                "unsupported reload schema_version",
            ),
            (
                json!({"attempt": 0}),
                "reload attempt must be greater than zero",
            ),
            (
                json!({"bundle_path": "a", "source_dir": "b"}),
                "reload accepts only one of bundle_path or source_dir",
            ),
            (
                json!({"session_id": "invalid"}),
                "session_id must be a UUID",
            ),
            (
                json!({"plugin_id": " "}),
                "reload requires bundle_path, source_dir, or plugin_id",
            ),
        ] {
            let req: ReloadRequest = serde_json::from_value(payload).unwrap();
            assert_eq!(req.validated_session_id().unwrap_err(), error);
        }
        let req: ReloadRequest = serde_json::from_value(json!({"plugin_id": "demo"})).unwrap();
        assert!(uuid::Uuid::parse_str(&req.validated_session_id().unwrap()).is_ok());
    }
}
