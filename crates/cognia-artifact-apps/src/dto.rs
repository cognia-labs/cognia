//! The JSON shapes the `artifact_app_*` commands take, and their checked
//! conversion into the crate's types. Kept apart from the Tauri shells so the
//! wire contract is tested without Tauri.
//!
//! The four commands `lib/artifact-app/native.ts` calls today keep their
//! names and argument names. Two requests gain fields (plan C6, and the
//! launcher's localized alert), which P6 adds on the TS side:
//!
//! - `artifact_app_entry_create { request }`: + `accountId`,
//!   + `hostMissingAlert { title, message, button }`.
//! - `artifact_app_entry_remove { request }`: + `accountId`.
//! - `artifact_app_entry_status { installId }` and
//!   `artifact_app_window_close { installId }`: unchanged.

use base64::Engine as _;
use cognia_desktop_entries::AccountId;
use serde::Deserialize;
use serde_json::Value;

use crate::error::{ArtifactAppError, Result};
use crate::host::LaunchDecision;
use crate::ids::{HostRequestId, InstallId, LaunchId};
use crate::limits::ICON_PNG_MAX_BYTES;
use crate::locator::{CreateEntry, HostMissingAlert};

/// The launcher's no-host alert, in the person's language.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMissingAlertInput {
    pub title: String,
    pub message: String,
    pub button: String,
}

/// `artifact_app_entry_create { request }`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEntryRequest {
    pub install_id: String,
    /// The unlocked account's local id, the same one the host's account
    /// session holds (plan C6). The IPC key stays `accountId`.
    #[serde(rename = "accountId")]
    pub local_account_id: String,
    pub display_name: String,
    /// The icon as base64 PNG.
    pub icon_png_base64: String,
    pub operation_generation: u64,
    pub host_missing_alert: HostMissingAlertInput,
}

impl CreateEntryRequest {
    pub fn into_entry(self) -> Result<CreateEntry> {
        // Base64 is 4/3 the size of the bytes; refuse before decoding.
        if self.icon_png_base64.len() > ICON_PNG_MAX_BYTES / 3 * 4 + 4 {
            return Err(ArtifactAppError::InvalidRequest("icon is too large"));
        }
        let icon_png = base64::engine::general_purpose::STANDARD
            .decode(self.icon_png_base64.as_bytes())
            .map_err(|_| ArtifactAppError::InvalidRequest("icon is not base64"))?;
        if icon_png.len() > ICON_PNG_MAX_BYTES {
            return Err(ArtifactAppError::InvalidRequest("icon is too large"));
        }
        Ok(CreateEntry {
            install_id: InstallId::parse(&self.install_id)?,
            local_account_id: AccountId::parse(&self.local_account_id)?,
            display_name: self.display_name,
            icon_png,
            generation: self.operation_generation,
            alert: HostMissingAlert::new(
                &self.host_missing_alert.title,
                &self.host_missing_alert.message,
                &self.host_missing_alert.button,
            )?,
        })
    }
}

/// `artifact_app_entry_remove { request }`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveEntryRequest {
    pub install_id: String,
    #[serde(rename = "accountId")]
    pub local_account_id: String,
    pub operation_generation: u64,
}

impl RemoveEntryRequest {
    pub fn parse(self) -> Result<(InstallId, AccountId, u64)> {
        Ok((
            InstallId::parse(&self.install_id)?,
            AccountId::parse(&self.local_account_id)?,
            self.operation_generation,
        ))
    }
}

/// How the main window answers a launch question.
#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LaunchAnswer {
    Approve {
        publication_id: String,
        bootstrap: Value,
    },
    Refuse {
        code: String,
    },
}

/// `artifact_app_launch_respond { request }`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRespondRequest {
    pub launch_id: String,
    pub answer: LaunchAnswer,
}

impl LaunchRespondRequest {
    pub fn parse(self) -> Result<(LaunchId, LaunchDecision)> {
        let launch = LaunchId::parse(&self.launch_id)?;
        let decision = match self.answer {
            LaunchAnswer::Approve {
                publication_id,
                bootstrap,
            } => LaunchDecision::approve(&publication_id, bootstrap)?,
            LaunchAnswer::Refuse { code } => LaunchDecision::refuse(&code)?,
        };
        Ok((launch, decision))
    }
}

/// `artifact_app_host_respond { request }`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRespondRequest {
    pub host_request_id: String,
    /// The storage protocol answer, checked against the request it answers.
    pub response: Value,
}

impl HostRespondRequest {
    pub fn parse(self) -> Result<(HostRequestId, Value)> {
        Ok((HostRequestId::parse(&self.host_request_id)?, self.response))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::locator::tests::icon;

    const ID: &str = "0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4b";

    fn create_json(icon: &str) -> Value {
        json!({
            "installId": ID,
            "accountId": "acct",
            "displayName": "Todos",
            "iconPngBase64": icon,
            "operationGeneration": 3,
            "hostMissingAlert": { "title": "Cognia is missing", "message": "Reinstall Cognia.", "button": "OK" }
        })
    }

    #[test]
    fn create_requests_decode_the_icon_and_check_every_field() {
        let png = icon();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let request: CreateEntryRequest = serde_json::from_value(create_json(&encoded)).unwrap();
        let entry = request.into_entry().unwrap();
        assert_eq!(entry.install_id.as_str(), ID);
        assert_eq!(entry.local_account_id.as_str(), "acct");
        assert_eq!(entry.icon_png, png);
        assert_eq!(entry.generation, 3);
        assert_eq!(entry.alert.button, "OK");

        let not_base64: CreateEntryRequest = serde_json::from_value(create_json("***")).unwrap();
        assert_eq!(
            not_base64.into_entry().unwrap_err().code(),
            "artifact_app_invalid_request"
        );
        let huge = "A".repeat(ICON_PNG_MAX_BYTES / 3 * 4 + 8);
        let too_big: CreateEntryRequest = serde_json::from_value(create_json(&huge)).unwrap();
        assert_eq!(
            too_big.into_entry().unwrap_err().code(),
            "artifact_app_invalid_request"
        );

        let mut bad_id = create_json(&encoded);
        bad_id["installId"] = json!("nope");
        let request: CreateEntryRequest = serde_json::from_value(bad_id).unwrap();
        assert_eq!(
            request.into_entry().unwrap_err().code(),
            "artifact_app_invalid_install_id"
        );

        // The old TS request (no account, no alert) no longer parses: P6 adds them.
        let old = json!({ "installId": ID, "displayName": "T", "iconPngBase64": encoded, "operationGeneration": 1 });
        assert!(serde_json::from_value::<CreateEntryRequest>(old).is_err());
    }

    #[test]
    fn remove_requests_carry_the_account() {
        let request: RemoveEntryRequest = serde_json::from_value(
            json!({ "installId": ID, "accountId": "acct", "operationGeneration": 4 }),
        )
        .unwrap();
        let (install, account, generation) = request.parse().unwrap();
        assert_eq!(
            (install.as_str(), account.as_str(), generation),
            (ID, "acct", 4)
        );
        assert!(serde_json::from_value::<RemoveEntryRequest>(
            json!({ "installId": ID, "operationGeneration": 4 })
        )
        .is_err());
    }

    #[test]
    fn launch_answers_are_tagged() {
        let launch = LaunchId::generate();
        let approve: LaunchRespondRequest = serde_json::from_value(json!({
            "launchId": launch.as_str(),
            "answer": { "kind": "approve", "publicationId": "pub-1", "bootstrap": { "html": "x" } }
        }))
        .unwrap();
        let (parsed, decision) = approve.parse().unwrap();
        assert_eq!(parsed, launch);
        assert!(matches!(decision, LaunchDecision::Approve { .. }));
        let refuse: LaunchRespondRequest = serde_json::from_value(json!({
            "launchId": launch.as_str(),
            "answer": { "kind": "refuse", "code": "not_standalone" }
        }))
        .unwrap();
        assert!(matches!(
            refuse.parse().unwrap().1,
            LaunchDecision::Refuse { .. }
        ));
        let bad: LaunchRespondRequest = serde_json::from_value(json!({
            "launchId": "x", "answer": { "kind": "refuse", "code": "c" }
        }))
        .unwrap();
        assert_eq!(
            bad.parse().unwrap_err().code(),
            "artifact_app_invalid_request"
        );
        assert!(serde_json::from_value::<LaunchRespondRequest>(json!({
            "launchId": launch.as_str(), "answer": { "kind": "maybe" }
        }))
        .is_err());
    }

    #[test]
    fn host_responses_name_a_host_request() {
        let host = HostRequestId::generate();
        let request: HostRespondRequest = serde_json::from_value(json!({
            "hostRequestId": host.as_str(),
            "response": { "requestId": "r", "ok": true, "result": null }
        }))
        .unwrap();
        assert_eq!(request.parse().unwrap().0, host);
        let bad: HostRespondRequest =
            serde_json::from_value(json!({ "hostRequestId": "1", "response": {} })).unwrap();
        assert!(bad.parse().is_err());
    }
}
