//! Host credential configuration.
//!
//! `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256` accepts one digest or a comma-separated
//! list. `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES` is a JSON object mapping each
//! configured lowercase SHA-256 digest to the org ids that credential serves.
//! This server is multi-tenant, so a credential's reach is always stated:
//! once any credential is configured, the scopes are required and every
//! configured digest needs a non-empty entry, or the server refuses to start
//! and names the digest. `["*"]` is the explicit deployment-wide grant (every
//! org, and `/internal/shared-chat-metrics`); it stands alone in its list.
//! There is no implicit deployment-wide authority any more.

use std::collections::HashMap;

pub type CredentialScopes = HashMap<String, Vec<String>>;

pub fn parse_hashes(value: Option<&str>) -> anyhow::Result<Option<String>> {
    let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    let mut hashes = Vec::new();
    for hash in value.split(',').map(str::trim) {
        anyhow::ensure!(hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256 must contain 64-character SHA-256 hex digests");
        hashes.push(hash.to_ascii_lowercase());
    }
    Ok(Some(hashes.join(",")))
}

pub fn parse_scopes(value: Option<&str>, configured: Option<&str>) -> anyhow::Result<Option<CredentialScopes>> {
    // Blank is unset: Compose forwards an unset variable as an empty string.
    let value = value.map(str::trim).filter(|v| !v.is_empty());
    let Some(configured) = configured else {
        anyhow::ensure!(value.is_none(),
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES is set but COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256 configures no credential");
        return Ok(None);
    };
    let Some(value) = value else {
        anyhow::bail!(
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES is required when COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256 is set: \
             map every credential hash to the org ids it serves, or to [\"*\"] for deployment-wide authority \
             (unscoped credentials are no longer deployment-wide)"
        )
    };
    let scopes: CredentialScopes = serde_json::from_str(value)
        .map_err(|_| anyhow::anyhow!("COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES must be a JSON object mapping hashes to org-id arrays"))?;
    for (hash, orgs) in &scopes {
        anyhow::ensure!(hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && configured.split(',').any(|known| known == hash),
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES contains a hash not among the configured lowercase credential hashes");
        anyhow::ensure!(!orgs.is_empty(),
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES gives credential {}… an empty org list; name its orgs or remove the credential",
            &hash[..8]);
        anyhow::ensure!(!orgs.iter().any(|org| org == "*") || orgs.len() == 1,
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES gives credential {}… \"*\" beside named orgs; \"*\" stands alone",
            &hash[..8]);
        for org in orgs {
            anyhow::ensure!(org == "*" || cognia_tenant_auth::OrgId::parse(org).is_ok(),
                "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES contains an invalid org id");
        }
    }
    for hash in configured.split(',') {
        anyhow::ensure!(scopes.contains_key(hash),
            "COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES has no entry for configured credential {}…; \
             give it its org ids, or [\"*\"] if it is meant to be deployment-wide",
            &hash[..8]);
    }
    Ok(Some(scopes))
}

/// Single-organization, single-Host credential policy for multi-tenant Hosts
/// (ADR-0272 §3.3). Wildcard `["*"]` and multi-org scopes are refused; every
/// credential binds to one `org_id`, one `host_id`, an explicit verb allowlist,
/// and a bounded expiration timestamp.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiTenantHostCredential {
    pub credential_sha256: String,
    pub org_id: String,
    pub host_id: String,
    pub allowed_verbs: Vec<String>,
    pub expires_at_ms: i64,
    pub revoked: bool,
}

impl MultiTenantHostCredential {
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.credential_sha256.len() == 64
                && self
                    .credential_sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "host credential digest must be 64 lowercase hex chars"
        );
        anyhow::ensure!(
            self.org_id != "*" && cognia_tenant_auth::OrgId::parse(&self.org_id).is_ok(),
            "multi-tenant host credential must bind to one explicit org_id (wildcard '*' is forbidden)"
        );
        anyhow::ensure!(
            !self.host_id.trim().is_empty() && self.host_id != "*",
            "multi-tenant host credential must bind to one explicit host_id"
        );
        anyhow::ensure!(
            !self.allowed_verbs.is_empty() && !self.allowed_verbs.iter().any(|v| v == "*"),
            "multi-tenant host credential must declare an explicit non-wildcard verb allowlist"
        );
        Ok(())
    }

    pub fn authorizes(
        &self,
        hash: &str,
        org_id: &str,
        host_id: &str,
        verb: &str,
        now_ms: i64,
    ) -> bool {
        !self.revoked
            && now_ms < self.expires_at_ms
            && self.credential_sha256 == hash
            && self.org_id == org_id
            && self.host_id == host_id
            && self.allowed_verbs.iter().any(|allowed| allowed == verb)
    }
}

/// Parse and validate `COLLAB_MULTI_TENANT_HOST_CREDENTIALS` JSON array.
pub fn parse_host_credentials(
    value: Option<&str>,
) -> anyhow::Result<Option<Vec<MultiTenantHostCredential>>> {
    let Some(raw) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let creds: Vec<MultiTenantHostCredential> = serde_json::from_str(raw).map_err(|e| {
        anyhow::anyhow!("COLLAB_MULTI_TENANT_HOST_CREDENTIALS must be a JSON array: {e}")
    })?;
    for cred in &creds {
        cred.validate()?;
    }
    Ok(Some(creds))
}

/// Check whether a configured single-org Host credential authorizes `(hash, org_id, host_id, verb)` at `now_ms`.
pub fn allows_host_credential(
    credentials: Option<&[MultiTenantHostCredential]>,
    hash: &str,
    org_id: Option<&str>,
    host_id: Option<&str>,
    verb: &str,
    now_ms: i64,
) -> Option<bool> {
    let creds = credentials?;
    let matching: Vec<&MultiTenantHostCredential> = creds
        .iter()
        .filter(|cred| cred.credential_sha256 == hash)
        .collect();
    if matching.is_empty() {
        return None;
    }
    let (Some(org_id), Some(host_id)) = (org_id, host_id) else {
        return Some(false);
    };
    Some(
        matching
            .iter()
            .any(|cred| cred.authorizes(hash, org_id, host_id, verb, now_ms)),
    )
}

/// Whether the credential with this digest may act for `org` (`None`: a
/// deployment-wide question). No scopes means no credential is configured,
/// so nothing is allowed.
pub fn allows(scopes: Option<&CredentialScopes>, hash: &str, org: Option<&str>) -> bool {
    scopes.is_some_and(|scopes| scopes.get(hash).is_some_and(|orgs| {
        orgs.iter().any(|allowed| allowed == "*" || org == Some(allowed.as_str()))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hashes_preserve_single_credential_and_accept_lists() {
        let a = "ab".repeat(32);
        let b = "cd".repeat(32);
        assert_eq!(parse_hashes(None).unwrap(), None);
        assert_eq!(parse_hashes(Some("  ")).unwrap(), None);
        assert_eq!(parse_hashes(Some(&a.to_uppercase())).unwrap(), Some(a.clone()));
        assert_eq!(parse_hashes(Some(&format!(" {a}, {b} "))).unwrap(), Some(format!("{a},{b}")));
        for bad in ["clear-credential".into(), "gg".repeat(32), format!("{a},"), format!("{a},bad")] {
            assert!(parse_hashes(Some(&bad)).is_err());
        }
    }

    #[test]
    fn scope_parse_and_org_and_deployment_wide_authority() {
        let a = "ab".repeat(32);
        let b = "cd".repeat(32);
        let configured = format!("{a},{b}");
        // No credential configured: no scopes, and nothing is allowed.
        assert!(parse_scopes(None, None).unwrap().is_none());
        assert!(parse_scopes(Some("  "), None).unwrap().is_none());
        assert!(!allows(None, &a, Some("org_other")));
        assert!(!allows(None, &a, None));
        let raw = json!({a.clone(): ["org_alpha"], b.clone(): ["*"]}).to_string();
        let scopes = parse_scopes(Some(&raw), Some(&configured)).unwrap().unwrap();
        assert!(allows(Some(&scopes), &a, Some("org_alpha")));
        assert!(!allows(Some(&scopes), &a, Some("org_other")));
        assert!(!allows(Some(&scopes), &a, None), "an org-scoped credential is not deployment-wide");
        assert!(allows(Some(&scopes), &b, None), "\"*\" is the explicit deployment-wide grant");
        assert!(allows(Some(&scopes), &b, Some("org_other")));
        assert!(!allows(Some(&scopes), &"ef".repeat(32), Some("org_alpha")));
        assert!(!allows(Some(&CredentialScopes::new()), &a, Some("org_alpha")));
        for bad in ["null".into(), "[]".into(), "{}x".into(),
            json!({a.clone(): "org_alpha", b.clone(): ["*"]}).to_string(), json!({a.clone(): [1], b.clone(): ["*"]}).to_string(),
            json!({a.to_uppercase(): ["org_alpha"], b.clone(): ["*"]}).to_string(), json!({"ef".repeat(32): ["org_alpha"]}).to_string(),
            json!({a.clone(): ["invalid/path"], b.clone(): ["*"]}).to_string()] {
            assert!(parse_scopes(Some(&bad), Some(&configured)).is_err(), "{bad}");
        }
        assert!(parse_scopes(Some(&raw), None).is_err(), "scopes without a configured credential");
    }

    #[test]
    fn a_configured_credential_without_an_explicit_scope_refuses_to_start() {
        // The old reading of blank scopes was "every credential is
        // deployment-wide". Now startup fails and names the credential.
        let a = "ab".repeat(32);
        let b = "cd".repeat(32);
        let configured = format!("{a},{b}");
        for blank in [None, Some(""), Some("   ")] {
            let error = parse_scopes(blank, Some(&configured)).unwrap_err().to_string();
            assert!(error.contains("is required"), "{error}");
        }
        // One credential scoped, the other forgotten: refused, naming it.
        let error = parse_scopes(Some(&json!({a.clone(): ["org_alpha"]}).to_string()), Some(&configured)).unwrap_err().to_string();
        assert!(error.contains(&b[..8]), "{error}");
        // An empty list is not a scope.
        let error = parse_scopes(Some(&json!({a.clone(): [], b.clone(): ["*"]}).to_string()), Some(&configured)).unwrap_err().to_string();
        assert!(error.contains(&a[..8]) && error.contains("empty"), "{error}");
        // "*" stands alone.
        let error = parse_scopes(Some(&json!({a.clone(): ["*", "org_alpha"], b.clone(): ["org_beta"]}).to_string()), Some(&configured))
            .unwrap_err()
            .to_string();
        assert!(error.contains("stands alone"), "{error}");
        // Both stated: accepted.
        let scopes = parse_scopes(Some(&json!({a.clone(): ["org_alpha", "org_beta"], b.clone(): ["*"]}).to_string()), Some(&configured))
            .unwrap()
            .unwrap();
        assert_eq!(scopes.len(), 2);
    }

    #[test]
    fn multi_tenant_host_credential_forbids_wildcards_and_enforces_single_org_host_verb_ttl() {
        let digest = "ab".repeat(32);
        let valid = MultiTenantHostCredential {
            credential_sha256: digest.clone(),
            org_id: "org_alpha".into(),
            host_id: "host-bj-01".into(),
            allowed_verbs: vec!["standing.read".into(), "permit.consume".into()],
            expires_at_ms: 10_000,
            revoked: false,
        };
        valid.validate().unwrap();
        assert!(valid.authorizes(&digest, "org_alpha", "host-bj-01", "standing.read", 5_000));
        assert!(!valid.authorizes(&digest, "org_beta", "host-bj-01", "standing.read", 5_000));
        assert!(!valid.authorizes(&digest, "org_alpha", "host-sh-02", "standing.read", 5_000));
        assert!(!valid.authorizes(&digest, "org_alpha", "host-bj-01", "admin.write", 5_000));
        assert!(!valid.authorizes(&digest, "org_alpha", "host-bj-01", "standing.read", 10_000));

        let wildcard_org = MultiTenantHostCredential {
            org_id: "*".into(),
            ..valid.clone()
        };
        assert!(wildcard_org.validate().is_err());

        let wildcard_verb = MultiTenantHostCredential {
            allowed_verbs: vec!["*".into()],
            ..valid.clone()
        };
        assert!(wildcard_verb.validate().is_err());

        let parsed = parse_host_credentials(Some(&serde_json::to_string(&vec![valid]).unwrap()))
            .unwrap()
            .unwrap();
        assert_eq!(
            allows_host_credential(Some(&parsed), &digest, Some("org_alpha"), Some("host-bj-01"), "standing.read", 5_000),
            Some(true)
        );
        assert_eq!(
            allows_host_credential(Some(&parsed), &digest, Some("org_beta"), Some("host-bj-01"), "standing.read", 5_000),
            Some(false)
        );
        assert_eq!(
            allows_host_credential(Some(&parsed), &digest, Some("org_alpha"), None, "standing.read", 5_000),
            Some(false)
        );
        assert_eq!(
            allows_host_credential(Some(&parsed), &"ef".repeat(32), Some("org_alpha"), Some("host-bj-01"), "standing.read", 5_000),
            None
        );
    }
}
