//! Host credential configuration (A16, A13).
//!
//! `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256` accepts one digest or a comma-separated
//! list. `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES` is a JSON object mapping each
//! configured lowercase SHA-256 digest to the org ids that credential serves.
//! This server is multi-tenant, so a credential's reach is always stated:
//! once any credential is configured, the scopes are required and every
//! configured digest needs a non-empty entry, or the server refuses to start
//! and names the digest. `["*"]` is the explicit deployment-wide grant (every
//! org, and `/internal/shared-chat-metrics`); it stands alone in its list.
//! There is no implicit deployment-wide authority any more (A13).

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
        // A13: the old reading of blank scopes was "every credential is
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
}
