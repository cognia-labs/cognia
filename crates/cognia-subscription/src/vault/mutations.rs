//! In-memory account transitions and projections shared by subscription hosts.
//! The host coordinates persistence, sidecar restarts and runtime state.

use crate::active::ActiveSnapshot;
use crate::provider::{for_provider, ProviderId};
use crate::vault::{
    self, Account, AccountAuthMetadata, AccountDetail, ProviderCredential, ProviderVault,
};

/// Usage fields and refresh preconditions for one atomic replacement.
#[derive(Default)]
pub struct ReplacementOptions<'a> {
    pub expected_credential: Option<&'a ProviderCredential>,
    pub background_refresh: bool,
    pub preserve_usage_credentials: bool,
    pub preserve_usage_secret_keys: &'a [String],
}

/// Called only while holding VAULT_MUTATION_LOCK. Refreshes must compare the
/// complete original credential so deletion, reauthentication, or a competing
/// rotation cannot be overwritten by an older asynchronous refresh.
pub fn replace_credential(
    provider_vault: &mut ProviderVault,
    provider_account_id: &str,
    mut credential: ProviderCredential,
    options: ReplacementOptions<'_>,
    now_ms: i64,
) -> Result<AccountDetail, String> {
    let ReplacementOptions {
        expected_credential,
        background_refresh,
        preserve_usage_credentials,
        preserve_usage_secret_keys,
    } = options;
    let account = provider_vault
        .accounts
        .iter_mut()
        .find(|account| account.id == provider_account_id)
        .ok_or_else(|| format!("no account {provider_account_id:?} in provider vault"))?;
    if expected_credential.is_some_and(|expected| expected != &account.credential) {
        return Err("credential changed while refresh was in flight".into());
    }
    if background_refresh {
        if expected_credential.is_none() {
            return Err("background refresh requires the expected credential".into());
        }
        let (ProviderCredential::Anthropic(current), ProviderCredential::Anthropic(next)) =
            (&account.credential, &credential)
        else {
            return Err("background refresh is only supported for Anthropic credentials".into());
        };
        if current.original_source != next.original_source || current.mode != next.mode {
            return Err("background refresh cannot change credential ownership or mode".into());
        }
        // External refresh tokens are opaque: a different one may belong to
        // another Claude login, so adopting it requires explicit reimport.
        if current.original_source.is_some() && current.refresh_token != next.refresh_token {
            return Err("linked Claude credential changed; explicitly reimport the login".into());
        }
    }
    if preserve_usage_credentials || !preserve_usage_secret_keys.is_empty() {
        if let (ProviderCredential::ApiKey(current), ProviderCredential::ApiKey(next)) =
            (&account.credential, &mut credential)
        {
            if preserve_usage_credentials {
                // If the caller supplied generic usage_secrets or usage_fields,
                // migrate any legacy AK/SK into usage_secrets and drop legacy
                // usage_credentials so a cleared seat_id cannot resurrect.
                let caller_uses_generic =
                    !next.usage_secrets.is_empty() || !next.usage_fields.is_empty();
                if caller_uses_generic {
                    if let Some(legacy) = current.usage_credentials.as_ref() {
                        next.usage_secrets
                            .entry("accessKeyId".to_string())
                            .or_insert_with(|| legacy.access_key_id.clone());
                        next.usage_secrets
                            .entry("secretAccessKey".to_string())
                            .or_insert_with(|| legacy.secret_access_key.clone());
                    }
                    next.usage_credentials = None;
                } else {
                    if next.usage_credentials.is_none() {
                        next.usage_credentials = current.usage_credentials.clone();
                    }
                    for (k, v) in &current.usage_fields {
                        next.usage_fields
                            .entry(k.clone())
                            .or_insert_with(|| v.clone());
                    }
                }
                for (k, v) in &current.usage_secrets {
                    next.usage_secrets
                        .entry(k.clone())
                        .or_insert_with(|| v.clone());
                }
            } else {
                // Per-key preservation moves into generic usage_secrets and
                // keeps next.usage_fields authoritative (no legacy seat_id resurrection).
                next.usage_credentials = None;
                for key in preserve_usage_secret_keys {
                    if next.usage_secrets.contains_key(key) {
                        continue;
                    }
                    if let Some(existing) = current.usage_secrets.get(key) {
                        next.usage_secrets.insert(key.clone(), existing.clone());
                    } else if let Some(legacy) = current.usage_credentials.as_ref() {
                        if key == "accessKeyId" {
                            next.usage_secrets
                                .insert(key.clone(), legacy.access_key_id.clone());
                        } else if key == "secretAccessKey" {
                            next.usage_secrets
                                .insert(key.clone(), legacy.secret_access_key.clone());
                        }
                    }
                }
            }
            crate::api_key::validate(next)?;
        }
    }
    let id = credential.provider();
    account.credential = credential;
    account.last_used_at_ms = now_ms;
    if id == ProviderId::Codex {
        // Managed OAuth is refused above, so this is an api_key rotation and it
        // settles any pending reauth demand. Clear only those two flags: the
        // rest of the metadata, including the `codexIdentity` fingerprint that
        // targeted reauthentication compares against, has to survive a key
        // swap. Dropping the whole record also erased the rotation history the
        // Account Center reads back.
        if let Some(metadata) = account.auth_metadata.as_mut() {
            metadata.reauth_required_at_ms = None;
            metadata.reauth_reason = None;
        }
    }
    vault::normalize_account_auth_metadata(account);
    // Every provider records the rotation, not just the two managed Codex
    // paths, so `AccountDetail.lastCredentialRotationAtMs` is populated for the
    // rotation the user just performed instead of staying blank.
    account
        .auth_metadata
        .get_or_insert_with(AccountAuthMetadata::default)
        .last_credential_rotation_at_ms = Some(now_ms);
    Ok(AccountDetail::from_account(account))
}

pub fn validate_account_for_provider(
    provider: &str,
    account: &Account,
) -> Result<ProviderId, String> {
    let id = ProviderId::parse(provider)?;
    if account.credential.provider() != id {
        return Err(format!(
            "credential provider mismatch: account.credential is for {:?}, expected {:?}",
            account.credential.provider(),
            id
        ));
    }
    for_provider(id.clone(), |p| p.validate(&account.credential))?;
    Ok(id)
}

pub fn upsert_account_preserving_active(vault: &mut ProviderVault, account: Account) -> bool {
    let provider_account_id = account.id.clone();
    let should_activate = vault.active_account_id.is_none();
    vault.upsert_account(account);
    if should_activate {
        vault.active_account_id = Some(provider_account_id.clone());
    }
    vault.active_account_id.as_deref() == Some(provider_account_id.as_str())
}

pub fn remove_account_with_replacement(
    vault: &mut ProviderVault,
    provider_account_id: &str,
    replacement_account_id: Option<&str>,
) -> Result<bool, String> {
    if vault.find_account(provider_account_id).is_none() {
        return Ok(false);
    }
    let deleting_active = vault.active_account_id.as_deref() == Some(provider_account_id);
    if deleting_active {
        if let Some(replacement_id) = replacement_account_id {
            if replacement_id == provider_account_id || vault.find_account(replacement_id).is_none()
            {
                return Err(format!(
                    "replacement account {replacement_id:?} is not available in this provider vault"
                ));
            }
        }
    }

    let removed = vault.remove_account(provider_account_id);
    if deleting_active {
        vault.active_account_id = replacement_account_id.map(str::to_owned);
    }
    Ok(removed)
}

/// The refresh token to revoke when the user asked to sign an account out at
/// the provider as well. Only a Codex sign-in Cognia made can be: one adopted
/// from the Codex CLI (`file` / `keyring`) is still in use there, and an API
/// key has no session.
pub fn remote_sign_out_token(
    vault: &ProviderVault,
    provider_account_id: &str,
) -> Result<String, String> {
    match vault
        .find_account(provider_account_id)
        .map(|account| &account.credential)
    {
        Some(ProviderCredential::Codex(credential))
            if credential.auth_mode == "chatgpt"
                && !matches!(
                    credential.original_source.as_deref(),
                    Some("file" | "keyring")
                )
                && !credential.refresh_token.trim().is_empty() =>
        {
            Ok(credential.refresh_token.clone())
        }
        _ => Err("this account has no sign-in that Cognia can end remotely".into()),
    }
}

pub fn deletion_requires_runtime_clear(changed_active: bool, vault: &ProviderVault) -> bool {
    changed_active || vault.accounts.is_empty()
}

/// Build the in-process projection for one provider's active account from an
/// already-loaded vault: the `ActiveSnapshot` plus, for Anthropic, the OAuth
/// bearer to mirror into `ApiKeyState`. Returns `None` when the account id is
/// not in the vault. Pure — no keyring / process I/O.
pub fn build_active_projection(
    id: ProviderId,
    vault: &ProviderVault,
    provider_account_id: &str,
) -> Option<(ActiveSnapshot, Option<String>)> {
    let account = vault.find_account(provider_account_id)?;
    let env = for_provider(id.clone(), |p| {
        p.env_for_sidecar(account, vault.resolve_preset(account))
    });
    let bearer = if id == ProviderId::Anthropic {
        env.iter()
            .find(|(k, _)| k == "CLAUDE_CODE_OAUTH_TOKEN")
            .map(|(_, v)| v.clone())
    } else {
        None
    };
    Some((
        ActiveSnapshot {
            active_account_id: Some(provider_account_id.to_string()),
            env,
        },
        bearer,
    ))
}

/// The env projection for ONE named account, whatever the active pointer says.
///
/// `None` when the vault does not hold that account. Pure so it is testable
/// without a keyring; `subscription_get_account_env` is its command shell.
pub fn account_env_projection(
    id: ProviderId,
    vault: Option<&ProviderVault>,
    provider_account_id: &str,
) -> Option<ActiveSnapshot> {
    build_active_projection(id, vault?, provider_account_id).map(|(snapshot, _)| snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::AnthropicCredentialData;

    fn replace_account_credential_in_vault(
        provider_vault: &mut ProviderVault,
        provider_account_id: &str,
        credential: ProviderCredential,
        expected_credential: Option<&ProviderCredential>,
        background_refresh: bool,
        now_ms: i64,
    ) -> Result<AccountDetail, String> {
        replace_credential(
            provider_vault,
            provider_account_id,
            credential,
            ReplacementOptions {
                expected_credential,
                background_refresh,
                ..Default::default()
            },
            now_ms,
        )
    }

    #[test]
    fn account_env_projection_reads_a_named_account_without_the_active_pointer() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.accounts.push(account.clone());
        // Deliberately no active account: the projection must not depend on it.
        assert!(vault.active_account_id.is_none());
        let named = account_env_projection(ProviderId::Anthropic, Some(&vault), &account.id)
            .expect("the named account projects");
        let (expected, _) =
            build_active_projection(ProviderId::Anthropic, &vault, &account.id).unwrap();
        assert_eq!(named.env, expected.env);
        assert!(account_env_projection(ProviderId::Anthropic, Some(&vault), "missing").is_none());
        assert!(account_env_projection(ProviderId::Anthropic, None, &account.id).is_none());
    }

    #[test]
    fn only_a_codex_sign_in_cognia_made_can_be_ended_remotely() {
        let codex = |id: &str, auth_mode: &str, source: Option<&str>, refresh_token: &str| {
            let mut account = sample_anthropic_account();
            account.id = id.into();
            account.credential = serde_json::from_value(serde_json::json!({
                "provider": "codex",
                "accessToken": "access",
                "refreshToken": refresh_token,
                "authMode": auth_mode,
                "originalSource": source,
                "storedAtMs": 0,
            }))
            .unwrap();
            account
        };
        let mut vault = ProviderVault::empty();
        vault.accounts = vec![
            codex("owned", "chatgpt", None, "refresh"),
            codex("from-file", "chatgpt", Some("file"), "refresh"),
            codex("from-keyring", "chatgpt", Some("keyring"), "refresh"),
            codex("key", "api_key", None, ""),
            codex("no-refresh", "chatgpt", None, " "),
            sample_anthropic_account(),
        ];
        let claude = vault.accounts.last().unwrap().id.clone();
        assert_eq!(remote_sign_out_token(&vault, "owned").unwrap(), "refresh");
        for id in [
            "from-file",
            "from-keyring",
            "key",
            "no-refresh",
            "gone",
            &claude,
        ] {
            assert!(remote_sign_out_token(&vault, id).is_err(), "{id}");
        }
    }

    #[test]
    fn registered_api_key_account_uses_generic_crud_without_process_env() {
        let mut account = sample_anthropic_account();
        account.credential = ProviderCredential::ApiKey(crate::vault::ApiKeyCredentialData {
            provider_id: ProviderId::parse("custom:example").unwrap(),
            access_token: "generic-test-key".into(),
            stored_at_ms: 0,
            base_url: Some("https://example.com/v1".into()),
            usage_credentials: None,
            usage_secrets: Default::default(),
            usage_fields: Default::default(),
        });
        let provider = validate_account_for_provider("custom:example", &account).unwrap();
        assert!(validate_account_for_provider("custom:other", &account).is_err());
        let mut vault = ProviderVault::empty();
        vault.accounts.push(account.clone());
        let (snapshot, bearer) = build_active_projection(provider, &vault, &account.id).unwrap();
        assert!(snapshot.env.is_empty());
        assert!(bearer.is_none());
    }

    #[test]
    fn replace_api_key_credential_preserves_or_clears_usage_credentials_as_requested() {
        let mut account = sample_anthropic_account();
        account.credential = ProviderCredential::ApiKey(crate::vault::ApiKeyCredentialData {
            provider_id: ProviderId::parse("cognia-volcengine-subscription:ark-agent-plan")
                .unwrap(),
            access_token: "old-key".into(),
            stored_at_ms: 1,
            base_url: Some("https://ark.cn-beijing.volces.com/api/plan/v3".into()),
            usage_credentials: Some(crate::vault::UsageCredentials {
                access_key_id: "AK-KEEP".into(),
                secret_access_key: "SK-KEEP".into(),
                seat_id: None,
            }),
            usage_secrets: Default::default(),
            usage_fields: Default::default(),
        });
        let mut vault = ProviderVault::empty();
        vault.accounts.push(account.clone());

        let rotated = ProviderCredential::ApiKey(crate::vault::ApiKeyCredentialData {
            provider_id: ProviderId::parse("cognia-volcengine-subscription:ark-agent-plan")
                .unwrap(),
            access_token: "new-key".into(),
            stored_at_ms: 2,
            base_url: Some("https://ark.cn-beijing.volces.com/api/plan/v3".into()),
            usage_credentials: None,
            usage_secrets: Default::default(),
            usage_fields: Default::default(),
        });

        let kept_detail = replace_credential(
            &mut vault,
            &account.id,
            rotated.clone(),
            ReplacementOptions {
                preserve_usage_credentials: true,
                ..Default::default()
            },
            2,
        )
        .unwrap();
        assert!(kept_detail.summary.has_usage_credentials);
        match &vault.accounts[0].credential {
            ProviderCredential::ApiKey(data) => {
                assert_eq!(data.access_token, "new-key");
                assert_eq!(
                    data.usage_credentials
                        .as_ref()
                        .map(|u| u.access_key_id.as_str()),
                    Some("AK-KEEP")
                );
            }
            _ => panic!("expected ApiKey credential"),
        }

        let cleared_detail = replace_credential(
            &mut vault,
            &account.id,
            rotated,
            ReplacementOptions::default(),
            3,
        )
        .unwrap();
        assert!(!cleared_detail.summary.has_usage_credentials);
        match &vault.accounts[0].credential {
            ProviderCredential::ApiKey(data) => assert!(data.usage_credentials.is_none()),
            _ => panic!("expected ApiKey credential"),
        }
    }

    #[test]
    fn replace_api_key_credential_preserves_selected_usage_secret_keys() {
        let mut account = sample_anthropic_account();
        let mut secrets = std::collections::BTreeMap::new();
        secrets.insert("accessKeyId".to_string(), "AK-1".to_string());
        secrets.insert("secretAccessKey".to_string(), "SK-1".to_string());
        account.credential = ProviderCredential::ApiKey(crate::vault::ApiKeyCredentialData {
            provider_id: ProviderId::parse("cognia-volcengine-subscription:ark-agent-plan")
                .unwrap(),
            access_token: "old-key".into(),
            stored_at_ms: 1,
            base_url: None,
            usage_credentials: None,
            usage_secrets: secrets,
            usage_fields: std::collections::BTreeMap::from([(
                "seatId".to_string(),
                "seat-1".to_string(),
            )]),
        });
        let mut vault = ProviderVault::empty();
        vault.accounts.push(account.clone());

        let rotated = ProviderCredential::ApiKey(crate::vault::ApiKeyCredentialData {
            provider_id: ProviderId::parse("cognia-volcengine-subscription:ark-agent-plan")
                .unwrap(),
            access_token: "new-key".into(),
            stored_at_ms: 2,
            base_url: None,
            usage_credentials: None,
            usage_secrets: std::collections::BTreeMap::from([(
                "secretAccessKey".to_string(),
                "SK-2".to_string(),
            )]),
            usage_fields: std::collections::BTreeMap::from([(
                "seatId".to_string(),
                "seat-2".to_string(),
            )]),
        });

        let detail = replace_credential(
            &mut vault,
            &account.id,
            rotated,
            ReplacementOptions {
                preserve_usage_secret_keys: &["accessKeyId".to_string()],
                ..Default::default()
            },
            2,
        )
        .unwrap();
        assert_eq!(
            detail.summary.stored_usage_secret_keys,
            vec!["accessKeyId".to_string(), "secretAccessKey".to_string()]
        );
        assert_eq!(
            detail
                .summary
                .usage_fields
                .get("seatId")
                .map(String::as_str),
            Some("seat-2")
        );
        match &vault.accounts[0].credential {
            ProviderCredential::ApiKey(data) => {
                assert_eq!(
                    data.usage_secrets.get("accessKeyId").map(String::as_str),
                    Some("AK-1")
                );
                assert_eq!(
                    data.usage_secrets
                        .get("secretAccessKey")
                        .map(String::as_str),
                    Some("SK-2")
                );
            }
            _ => panic!("expected ApiKey credential"),
        }
    }

    #[test]
    fn commandcode_generic_save_validation_and_projection_are_wired() {
        let mut account = sample_anthropic_account();
        account.credential =
            ProviderCredential::Commandcode(crate::vault::CommandCodeCredentialData {
                access_token: "commandcode-test-key".into(),
                stored_at_ms: 0,
                base_url: None,
            });
        assert_eq!(
            validate_account_for_provider("commandcode", &account).unwrap(),
            ProviderId::Commandcode
        );
        assert!(validate_account_for_provider("opencode", &account).is_err());
        let mut vault = ProviderVault::empty();
        vault.accounts.push(account.clone());
        let (snapshot, bearer) =
            build_active_projection(ProviderId::Commandcode, &vault, &account.id).unwrap();
        assert!(snapshot
            .env
            .contains(&("COMMAND_CODE_API_KEY".into(), "commandcode-test-key".into())));
        assert!(bearer.is_none());
    }

    fn sample_anthropic_account() -> Account {
        Account {
            id: uuid::Uuid::now_v7().to_string(),
            label: Some("Test".into()),
            credential: ProviderCredential::Anthropic(AnthropicCredentialData {
                access_token: "oat01-cmd".into(),
                refresh_token: "rt-cmd".into(),
                expires_at_ms: 1_800_000_000_000,
                mode: "subscription".into(),
                scope: None,
                email: None,
                plan: Some("pro".into()),
                original_source: None,
                stored_at_ms: 1_700_000_000_000,
            }),
            created_at_ms: 1_700_000_000_000,
            last_used_at_ms: 1_700_000_000_000,
            preset_id: None,
            auth_metadata: None,
        }
    }

    #[test]
    fn background_refresh_preserves_account_metadata_and_active_pointer() {
        let mut account = sample_anthropic_account();
        account.preset_id = Some("preset-fixture".into());
        let expected = account.credential.clone();
        let mut credential = expected.clone();
        if let ProviderCredential::Anthropic(value) = &mut credential {
            value.access_token = "rotated-fixture-token".into();
        }
        let mut provider_vault = ProviderVault::empty();
        provider_vault.active_account_id = Some(account.id.clone());
        provider_vault.accounts.push(account.clone());
        replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            credential.clone(),
            Some(&expected),
            true,
            42,
        )
        .unwrap();
        let updated = &provider_vault.accounts[0];
        assert_eq!(updated.credential, credential);
        assert_eq!(updated.id, account.id);
        assert_eq!(updated.label, account.label);
        assert_eq!(updated.preset_id, account.preset_id);
        assert_eq!(updated.created_at_ms, account.created_at_ms);
        assert_eq!(
            provider_vault.active_account_id.as_deref(),
            Some(account.id.as_str())
        );
        assert_eq!(
            updated
                .auth_metadata
                .as_ref()
                .unwrap()
                .last_credential_rotation_at_ms,
            Some(42)
        );
    }

    #[test]
    fn background_refresh_rejects_missing_and_stale_accounts_without_mutation() {
        let account = sample_anthropic_account();
        let expected = account.credential.clone();
        let mut provider_vault = ProviderVault::empty();
        assert!(replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            expected.clone(),
            Some(&expected),
            true,
            42,
        )
        .is_err());
        assert!(provider_vault.accounts.is_empty());
        let mut changed = account.clone();
        if let ProviderCredential::Anthropic(value) = &mut changed.credential {
            value.access_token = "new-login-fixture".into();
        }
        provider_vault.accounts.push(changed.clone());
        assert!(replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            expected.clone(),
            Some(&expected),
            true,
            42,
        )
        .unwrap_err()
        .contains("credential changed"));
        assert_eq!(provider_vault.accounts, vec![changed]);
    }

    #[test]
    fn background_refresh_requires_expected_credential_and_preserves_ownership() {
        let account = sample_anthropic_account();
        let expected = account.credential.clone();
        let mut provider_vault = ProviderVault::empty();
        provider_vault.accounts.push(account.clone());
        assert!(replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            expected.clone(),
            None,
            true,
            42,
        )
        .unwrap_err()
        .contains("expected credential"));
        for field in ["source", "mode"] {
            let mut changed = expected.clone();
            if let ProviderCredential::Anthropic(value) = &mut changed {
                if field == "source" {
                    value.original_source = Some("file".into());
                } else {
                    value.mode = "console".into();
                }
            }
            assert!(replace_account_credential_in_vault(
                &mut provider_vault,
                &account.id,
                changed,
                Some(&expected),
                true,
                42,
            )
            .unwrap_err()
            .contains("ownership or mode"));
            assert_eq!(provider_vault.accounts, vec![account.clone()]);
        }
        let other = ProviderCredential::Codex(Default::default());
        assert!(replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            other,
            Some(&expected),
            true,
            42,
        )
        .unwrap_err()
        .contains("only supported for Anthropic"));
        assert_eq!(provider_vault.accounts, vec![account]);
    }

    #[test]
    fn linked_background_refresh_rejects_changed_opaque_identity() {
        for source in ["file", "keyring", "unknown-external-source"] {
            let mut account = sample_anthropic_account();
            if let ProviderCredential::Anthropic(value) = &mut account.credential {
                value.original_source = Some(source.into());
            }
            let expected = account.credential.clone();
            let mut rotated = expected.clone();
            if let ProviderCredential::Anthropic(value) = &mut rotated {
                value.refresh_token = "different-login-fixture".into();
            }
            let mut provider_vault = ProviderVault::empty();
            provider_vault.accounts.push(account.clone());
            assert!(replace_account_credential_in_vault(
                &mut provider_vault,
                &account.id,
                rotated,
                Some(&expected),
                true,
                42,
            )
            .unwrap_err()
            .contains("explicitly reimport"));
            assert_eq!(provider_vault.accounts, vec![account.clone()]);
            assert!(replace_account_credential_in_vault(
                &mut provider_vault,
                &account.id,
                expected.clone(),
                Some(&expected),
                true,
                42,
            )
            .is_ok());
        }
    }

    #[test]
    fn managed_background_refresh_accepts_rotated_refresh_token() {
        let account = sample_anthropic_account();
        let expected = account.credential.clone();
        let mut rotated = expected.clone();
        if let ProviderCredential::Anthropic(value) = &mut rotated {
            value.refresh_token = "rotated-managed-fixture".into();
        }
        let mut provider_vault = ProviderVault::empty();
        provider_vault.accounts.push(account.clone());
        replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            rotated.clone(),
            Some(&expected),
            true,
            42,
        )
        .unwrap();
        assert_eq!(provider_vault.accounts[0].credential, rotated);
    }

    #[test]
    fn explicit_credential_replacement_does_not_require_expected_credential() {
        let account = sample_anthropic_account();
        let mut provider_vault = ProviderVault::empty();
        provider_vault.accounts.push(account.clone());
        assert!(replace_account_credential_in_vault(
            &mut provider_vault,
            &account.id,
            account.credential.clone(),
            None,
            false,
            42,
        )
        .is_ok());
    }

    #[test]
    fn save_rejects_credential_provider_mismatch() {
        use crate::vault::CodexCredentialData;
        let mut account = sample_anthropic_account();
        // Swap credential to a Codex one without changing the provider arg.
        account.credential = ProviderCredential::Codex(CodexCredentialData {
            access_token: "oat".into(),
            auth_mode: "chatgpt".into(),
            ..Default::default()
        });
        let err = validate_account_for_provider("anthropic", &account).expect_err("should reject");
        assert!(err.contains("provider mismatch"));
    }

    // -----------------------------------------------------------------------
    // Boot-time projection rebuild (active.rs:13-15 contract) — pure, no keyring.
    // -----------------------------------------------------------------------

    #[test]
    fn build_active_projection_anthropic_extracts_bearer() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account.clone());
        let (snapshot, bearer) =
            build_active_projection(ProviderId::Anthropic, &vault, &account.id)
                .expect("account exists in vault");
        assert_eq!(
            snapshot.active_account_id.as_deref(),
            Some(account.id.as_str())
        );
        assert!(snapshot
            .env
            .iter()
            .any(|(k, v)| k == "CLAUDE_CODE_OAUTH_TOKEN" && v == "oat01-cmd"));
        assert_eq!(bearer.as_deref(), Some("oat01-cmd"));
    }

    #[test]
    fn build_active_projection_unknown_account_returns_none() {
        let vault = ProviderVault::empty();
        assert!(build_active_projection(ProviderId::Anthropic, &vault, "missing").is_none());
    }

    #[test]
    fn delete_active_account_selects_the_requested_replacement() {
        let first = sample_anthropic_account();
        let mut second = sample_anthropic_account();
        second.id = "0193c2b0-0000-7000-8000-000000000099".into();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(first.clone());
        vault.upsert_account(second.clone());
        vault.active_account_id = Some(first.id.clone());

        let changed = remove_account_with_replacement(&mut vault, &first.id, Some(&second.id))
            .expect("replacement exists");

        assert!(changed);
        assert!(vault.find_account(&first.id).is_none());
        assert_eq!(vault.active_account_id.as_deref(), Some(second.id.as_str()));
    }

    #[test]
    fn delete_active_account_rejects_a_missing_replacement_without_mutating() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account.clone());
        vault.active_account_id = Some(account.id.clone());

        let error = remove_account_with_replacement(&mut vault, &account.id, Some("missing"))
            .expect_err("replacement must be present");

        assert!(error.contains("missing"));
        assert!(vault.find_account(&account.id).is_some());
        assert_eq!(
            vault.active_account_id.as_deref(),
            Some(account.id.as_str())
        );
    }

    #[test]
    fn delete_non_active_account_preserves_active_account() {
        let active = sample_anthropic_account();
        let mut inactive = sample_anthropic_account();
        inactive.id = "0193c2b0-0000-7000-8000-000000000100".into();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(active.clone());
        vault.upsert_account(inactive.clone());
        vault.active_account_id = Some(active.id.clone());

        assert!(remove_account_with_replacement(&mut vault, &inactive.id, None).unwrap());
        assert_eq!(vault.active_account_id.as_deref(), Some(active.id.as_str()));
    }

    #[test]
    fn deleting_the_final_non_active_account_still_clears_runtime() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account.clone());
        assert!(remove_account_with_replacement(&mut vault, &account.id, None).unwrap());

        assert!(deletion_requires_runtime_clear(false, &vault));
    }

    #[test]
    fn same_id_replacement_rebuilds_the_active_projection() {
        let mut account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account.clone());
        vault.active_account_id = Some(account.id.clone());

        account.credential = match account.credential {
            ProviderCredential::Anthropic(mut credential) => {
                credential.access_token = "replacement-token".into();
                ProviderCredential::Anthropic(credential)
            }
            _ => unreachable!(),
        };
        vault.upsert_account(account.clone());

        let (snapshot, bearer) =
            build_active_projection(ProviderId::Anthropic, &vault, &account.id).unwrap();
        assert_eq!(
            snapshot.active_account_id.as_deref(),
            Some(account.id.as_str())
        );
        assert_eq!(bearer.as_deref(), Some("replacement-token"));
    }

    #[test]
    fn saving_first_account_activates_it_without_overwriting_an_existing_choice() {
        let first = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        assert!(upsert_account_preserving_active(&mut vault, first.clone()));
        assert_eq!(vault.active_account_id.as_deref(), Some(first.id.as_str()));

        let mut second = sample_anthropic_account();
        second.id = "0193c2b0-0000-7000-8000-000000000101".into();
        assert!(!upsert_account_preserving_active(&mut vault, second));
        assert_eq!(vault.active_account_id.as_deref(), Some(first.id.as_str()));
    }

    #[test]
    fn save_rejects_dynamic_provider_with_mismatched_credential() {
        let err = validate_account_for_provider("bogus", &sample_anthropic_account())
            .expect_err("should reject");
        assert!(err.contains("bogus"));
    }

    #[test]
    fn self_replacement_and_unknown_deletion_leave_the_active_account_untouched() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        upsert_account_preserving_active(&mut vault, account.clone());
        let before = serde_json::to_value(&vault).unwrap();
        assert!(
            remove_account_with_replacement(&mut vault, &account.id, Some(&account.id)).is_err()
        );
        assert!(!remove_account_with_replacement(&mut vault, "missing", None).unwrap());
        assert_eq!(serde_json::to_value(&vault).unwrap(), before);
    }
}
