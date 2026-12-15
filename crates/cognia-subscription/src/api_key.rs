//! Generic API-key subscriptions. Registry metadata controls connections in the
//! renderer; this module never manufactures arbitrary process environment.
use crate::preset::ProviderPreset;
use crate::provider::{ProviderId, SubscriptionProvider};
use crate::vault::{Account, ApiKeyCredentialData, ProviderCredential};

const MAX_USAGE_EXTRA_ENTRIES: usize = 8;
const MAX_USAGE_KEY_BYTES: usize = 64;
const MAX_USAGE_SECRET_BYTES: usize = 512;
const MAX_USAGE_FIELD_BYTES: usize = 256;
/// Bound total serialized usage metadata so Windows Credential Manager's 2560B
/// per-entry ceiling is not exceeded by plugin extra fields.
const MAX_USAGE_EXTRA_TOTAL_BYTES: usize = 1024;

fn is_valid_usage_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_USAGE_KEY_BYTES
        && bytes[0].is_ascii_alphabetic()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

pub struct ApiKeyProvider(pub ProviderId);

pub fn validate(value: &ApiKeyCredentialData) -> Result<(), String> {
    if !matches!(
        value.provider_id,
        ProviderId::Registered(_) | ProviderId::Commandcode
    ) {
        return Err(
            "generic API keys cannot replace reserved OAuth/discovery provider identities".into(),
        );
    }
    if ProviderId::parse(value.provider_id.as_str())? != value.provider_id {
        return Err("noncanonical API-key provider identity".into());
    }
    if value.access_token.trim().is_empty() || value.access_token.chars().any(char::is_control) {
        return Err("API key must not be empty or contain control characters".into());
    }
    if let Some(base) = value
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        let url = url::Url::parse(base).map_err(|_| "baseUrl must be a valid HTTP(S) URL")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("baseUrl must be HTTP(S) without credentials, query, or fragment".into());
        }
    }
    if let Some(usage) = value.usage_credentials.as_ref() {
        let ak = usage.access_key_id.as_str();
        let sk = usage.secret_access_key.as_str();
        if ak.is_empty()
            || sk.is_empty()
            || ak.chars().any(|c| c.is_control() || c.is_whitespace())
            || sk.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(
                "usageCredentials requires non-empty accessKeyId and secretAccessKey without whitespace or control characters".into(),
            );
        }
        if let Some(seat_id) = usage.seat_id.as_deref() {
            if seat_id.is_empty()
                || seat_id != seat_id.trim()
                || seat_id.chars().any(char::is_control)
            {
                return Err(
                    "usageCredentials.seatId must not be empty, padded with whitespace, or contain control characters"
                        .into(),
                );
            }
        }
    }
    if value.usage_secrets.len() > MAX_USAGE_EXTRA_ENTRIES
        || value.usage_fields.len() > MAX_USAGE_EXTRA_ENTRIES
    {
        return Err("too many usage credential entries".into());
    }
    let mut extra_total_bytes = 0usize;
    for (k, v) in &value.usage_secrets {
        if !is_valid_usage_key(k) {
            return Err(format!("invalid usage secret key: {k}"));
        }
        if v.is_empty()
            || v.len() > MAX_USAGE_SECRET_BYTES
            || v.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(format!(
                "usage secret {k} must be non-empty, within {MAX_USAGE_SECRET_BYTES} bytes, and contain no whitespace or control characters"
            ));
        }
        extra_total_bytes = extra_total_bytes.saturating_add(k.len()).saturating_add(v.len());
    }
    for (k, v) in &value.usage_fields {
        if !is_valid_usage_key(k) {
            return Err(format!("invalid usage field key: {k}"));
        }
        if v.is_empty()
            || v != v.trim()
            || v.len() > MAX_USAGE_FIELD_BYTES
            || v.chars().any(char::is_control)
        {
            return Err(format!(
                "usage field {k} must be non-empty, trimmed, within {MAX_USAGE_FIELD_BYTES} bytes, and contain no control characters"
            ));
        }
        extra_total_bytes = extra_total_bytes.saturating_add(k.len()).saturating_add(v.len());
    }
    if extra_total_bytes > MAX_USAGE_EXTRA_TOTAL_BYTES {
        return Err(format!(
            "usage credential extra entries exceed {MAX_USAGE_EXTRA_TOTAL_BYTES} bytes"
        ));
    }
    Ok(())
}

impl SubscriptionProvider for ApiKeyProvider {
    fn id(&self) -> ProviderId {
        self.0.clone()
    }
    fn validate(&self, credential: &ProviderCredential) -> Result<(), String> {
        let ProviderCredential::ApiKey(value) = credential else {
            return Err("registered provider requires generic API-key credentials".into());
        };
        if value.provider_id != self.0 {
            return Err("API-key credential provider mismatch".into());
        }
        validate(value)
    }
    fn default_label(&self, _: &ProviderCredential) -> Option<String> {
        None
    }
    fn env_for_sidecar(&self, _: &Account, _: Option<&ProviderPreset>) -> Vec<(String, String)> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{self, AccountSummary, ProviderVault, UsageCredentials};
    fn account() -> Account {
        Account {
            id: "generic-account".into(),
            label: None,
            credential: ProviderCredential::ApiKey(ApiKeyCredentialData {
                provider_id: ProviderId::parse("custom:demo").unwrap(),
                access_token: "test-key".into(),
                stored_at_ms: 1,
                base_url: None,
                usage_credentials: None,
                usage_secrets: Default::default(),
                usage_fields: Default::default(),
            }),
            created_at_ms: 1,
            last_used_at_ms: 0,
            preset_id: None,
            auth_metadata: None,
        }
    }
    #[test]
    fn validates_identity_and_projects_without_secret_or_environment() {
        let a = account();
        let provider = ApiKeyProvider(ProviderId::parse("custom:demo").unwrap());
        assert!(provider.validate(&a.credential).is_ok());
        assert!(ApiKeyProvider(ProviderId::parse("custom:other").unwrap())
            .validate(&a.credential)
            .is_err());
        let summary = AccountSummary::from_account(&a);
        assert_eq!(summary.provider, "custom:demo");
        assert_eq!(summary.variant, "api-key");
        assert!(!serde_json::to_string(&summary)
            .unwrap()
            .contains("test-key"));
        assert!(provider.env_for_sidecar(&a, None).is_empty());
        let mut value = match a.credential {
            ProviderCredential::ApiKey(v) => v,
            _ => unreachable!(),
        };
        value.provider_id = ProviderId::Anthropic;
        assert!(validate(&value).is_err());
        value.provider_id = ProviderId::Registered("anthropic".into());
        assert!(validate(&value).is_err());
        value.provider_id = ProviderId::Commandcode;
        assert!(validate(&value).is_ok());
    }

    #[test]
    fn validates_usage_credentials_and_keeps_them_out_of_summary_and_env() {
        let mut a = account();
        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_credentials = Some(UsageCredentials {
                access_key_id: "AKLT-test-key".into(),
                secret_access_key: "SK-secret-value".into(),
                seat_id: Some("seat-001".into()),
            });
        }
        let provider = ApiKeyProvider(ProviderId::parse("custom:demo").unwrap());
        assert!(provider.validate(&a.credential).is_ok());

        let summary = AccountSummary::from_account(&a);
        assert!(summary.has_usage_credentials);
        assert_eq!(
            summary.stored_usage_secret_keys,
            vec!["accessKeyId".to_string(), "secretAccessKey".to_string()]
        );
        assert_eq!(
            summary.usage_fields.get("seatId").map(String::as_str),
            Some("seat-001")
        );
        let summary_json = serde_json::to_string(&summary).unwrap();
        assert!(!summary_json.contains("AKLT-test-key"));
        assert!(!summary_json.contains("SK-secret-value"));
        assert!(provider.env_for_sidecar(&a, None).is_empty());

        let json = serde_json::to_string(&a).unwrap();
        assert_eq!(serde_json::from_str::<Account>(&json).unwrap(), a);

        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_credentials = Some(UsageCredentials {
                access_key_id: "AKLT\r\n".into(),
                secret_access_key: "SK-secret".into(),
                seat_id: None,
            });
        }
        assert!(provider.validate(&a.credential).is_err());

        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_credentials = Some(UsageCredentials {
                access_key_id: "AKLT".into(),
                secret_access_key: "   ".into(),
                seat_id: None,
            });
        }
        assert!(provider.validate(&a.credential).is_err());

        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_credentials = Some(UsageCredentials {
                access_key_id: "AKLT".into(),
                secret_access_key: "SK".into(),
                seat_id: Some("seat-1\n".into()),
            });
        }
        assert!(provider.validate(&a.credential).is_err());
    }

    #[test]
    fn validates_generic_usage_secrets_and_fields_with_bounds_and_summary_redaction() {
        let mut a = account();
        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_secrets
                .insert("managementKey".into(), "mgmt-secret-123".into());
            data.usage_fields.insert("orgId".into(), "org-42".into());
        }
        let provider = ApiKeyProvider(ProviderId::parse("custom:demo").unwrap());
        assert!(provider.validate(&a.credential).is_ok());
        let summary = AccountSummary::from_account(&a);
        assert!(summary.has_usage_credentials);
        assert_eq!(summary.stored_usage_secret_keys, vec!["managementKey"]);
        assert_eq!(summary.usage_fields.get("orgId").map(String::as_str), Some("org-42"));
        assert!(!serde_json::to_string(&summary)
            .unwrap()
            .contains("mgmt-secret-123"));

        // Oversized payload is rejected.
        if let ProviderCredential::ApiKey(ref mut data) = a.credential {
            data.usage_secrets.insert("k1".into(), "x".repeat(500));
            data.usage_secrets.insert("k2".into(), "y".repeat(500));
            data.usage_secrets.insert("k3".into(), "z".repeat(100));
        }
        assert!(provider.validate(&a.credential).is_err());
    }
    #[test]
    fn persisted_dynamic_vault_inventory_is_scoped_and_roundtrips() {
        let a = account();
        let provider = a.credential.provider();
        let mut v = ProviderVault::empty();
        v.accounts.push(a);
        v.active_account_id = Some("generic-account".into());
        vault::save_for_account("generic-inventory", provider.clone(), &v).unwrap();
        assert!(vault::list_provider_ids("generic-inventory")
            .unwrap()
            .contains(&provider));
        assert!(!vault::list_provider_ids("generic-other")
            .unwrap()
            .contains(&provider));
        assert_eq!(
            vault::load_for_account("generic-inventory", provider.clone())
                .unwrap()
                .unwrap(),
            v
        );
        assert!(vault::save_for_account("generic-inventory", ProviderId::Commandcode, &v).is_err());
        vault::clear_for_account("generic-inventory", provider.clone()).unwrap();
        assert!(!vault::list_provider_ids("generic-inventory")
            .unwrap()
            .contains(&provider));
    }
}
