//! Explicit deployment-mode boundary for the remote API surface.
//!
//! Lives in the foundation so every crate that must refuse something in
//! multi-tenant mode reads the mode the same way (ADR-0253 §1, ADR-0272 F01/F04):
//! aliases, case, persisted data-marker verification, 7-variable quota parsing,
//! and the fail-closed default for an invalid value.
//!
//! Single-user deployments use the host OS user as their recovery trust root.
//! Multi-tenant deployments use OIDC and must not expose local pairing routes.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// Environment variable selecting the companion deployment trust model.
pub const DEPLOYMENT_MODE_ENV: &str = "COGNIA_DEPLOYMENT_MODE";
/// Environment variable gating Host execution (`enabled` or `disabled`).
pub const EXECUTION_ENV: &str = "COGNIA_EXECUTION";
/// Environment variable asserting an explicit organization profile manifest.
pub const ORG_DEPLOYMENT_PROFILE_ENV: &str = "COGNIA_ORG_DEPLOYMENT_PROFILE";

// ADR-0272 Section 11 approved operational defaults (Q1 / Q2 / Q3).
/// Q1: maximum run authorization lease before independent watchdog freeze/termination.
pub const Q1_RUN_AUTH_LEASE_SECS: u64 = 30;
/// Q1: target renewal cadence for active run authorization leases.
pub const Q1_RUN_AUTH_RENEW_SECS: u64 = 10;
/// Q1: maximum total lifetime for a remote assistance session (15 minutes).
pub const Q1_ASSISTANCE_MAX_SECS: u64 = 900;
/// Q2: offboarding quarantine retention window before irreversible purge.
pub const Q2_OFFBOARDING_QUARANTINE_DAYS: u32 = 30;
/// Q3: default launch cap of dedicated cloud desktops per organization member.
pub const Q3_MAX_DESKTOPS_PER_MEMBER: u32 = 1;
/// Q3: default launch cap of concurrent background tasks per organization member.
pub const Q3_MAX_BG_TASKS_PER_MEMBER: u32 = 2;
/// Minimum Host isolation version floor for multi-tenant automatic rollback (ADR-0272 §4.1).
pub const MIN_MULTI_TENANT_ISOLATION_VERSION: &str = "0.20.0";

// ADR-0272 F04: the seven mandatory multi-tenant quota environment variables.
pub const WORKSPACE_ROOTS_DIR_ENV: &str = "COGNIA_WORKSPACE_ROOTS_DIR";
pub const PERSON_BRAINS_MAX_ENV: &str = "COGNIA_PERSON_BRAINS_MAX";
pub const PERSON_WORKSPACE_MAX_BYTES_ENV: &str = "COGNIA_PERSON_WORKSPACE_MAX_BYTES";
pub const SANDBOX_CPU_MILLIS_ENV: &str = "COGNIA_SANDBOX_CPU_MILLIS";
pub const SANDBOX_MEMORY_MIB_ENV: &str = "COGNIA_SANDBOX_MEMORY_MIB";
pub const SANDBOX_MAX_SESSIONS_ENV: &str = "COGNIA_SANDBOX_MAX_SESSIONS";
pub const SANDBOX_STORAGE_MIB_ENV: &str = "COGNIA_SANDBOX_STORAGE_MIB";

const DEPLOYMENT_MARKER_FILE: &str = "deployment-mode.marker";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeploymentMode {
    SingleUser,
    MultiTenant,
}

impl DeploymentMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "single-user" | "single_user" | "singleuser" => Some(Self::SingleUser),
            "multi-tenant" | "multi_tenant" | "multitenant" | "cloud" => Some(Self::MultiTenant),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::SingleUser => "single-user",
            Self::MultiTenant => "multi-tenant",
        }
    }
}

/// Staged P0–P4 capability switches for an organization multi-tenant Host (ADR-0272 §4.1/§10).
/// Every execution, desktop, and assistance gate defaults to closed until explicitly verified.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgCapabilitySwitches {
    pub org_data: bool,
    pub model_chat: bool,
    pub personal_execution: bool,
    pub workspace_execution: bool,
    pub member_desktop: bool,
    pub assistance: bool,
    pub assistance_input: bool,
    pub assistance_transfer: bool,
}

impl OrgCapabilitySwitches {
    /// Read only the explicit opt-ins of the running Host.
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// P0 fail-closed default: all shared execution, desktop, and assistance gates off.
    pub fn p0_closed() -> Self {
        Self::default()
    }

    /// Parse explicit capability switches from an environment lookup.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Self {
        let flag = |key: &str| {
            lookup(key)
                .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "enabled"))
                .unwrap_or(false)
        };
        Self {
            org_data: flag("COGNIA_ORG_DATA_ENABLED"),
            model_chat: flag("COGNIA_ORG_MODEL_CHAT_ENABLED"),
            personal_execution: flag("COGNIA_ORG_PERSONAL_EXECUTION_ENABLED"),
            workspace_execution: flag("COGNIA_ORG_WORKSPACE_EXECUTION_ENABLED"),
            member_desktop: flag("COGNIA_ORG_MEMBER_DESKTOP_ENABLED"),
            assistance: flag("COGNIA_ORG_ASSISTANCE_ENABLED"),
            assistance_input: flag("COGNIA_ORG_ASSISTANCE_INPUT_ENABLED"),
            assistance_transfer: flag("COGNIA_ORG_ASSISTANCE_TRANSFER_ENABLED"),
        }
    }
}

/// Resolve the process deployment mode.
///
/// Missing configuration preserves the existing desktop/headless single-user
/// behavior. An invalid explicit value fails toward the stricter multi-tenant
/// surface: pairing stays unmounted and HS256 device auth is disabled.
pub fn deployment_mode() -> DeploymentMode {
    mode_from(std::env::var(DEPLOYMENT_MODE_ENV).ok().as_deref())
}

/// [`deployment_mode`] for an explicit value: `None` is unset.
pub fn mode_from(value: Option<&str>) -> DeploymentMode {
    match value {
        Some(value) => DeploymentMode::parse(value).unwrap_or_else(|| {
            log::error!("invalid {DEPLOYMENT_MODE_ENV} value; using fail-closed multi-tenant mode");
            DeploymentMode::MultiTenant
        }),
        None => DeploymentMode::SingleUser,
    }
}

/// Validate startup agreement between runtime mode, explicit org deployment profile
/// manifest flag, and persisted volume mode marker (ADR-0272 F01).
///
/// Refuses to boot if an existing multi-tenant volume is started in single-user mode,
/// or if an organization deployment profile is missing `COGNIA_DEPLOYMENT_MODE=multi-tenant`.
pub fn verify_or_stamp_deployment_marker(
    data_dir: &Path,
    mode: DeploymentMode,
    org_profile_declared: bool,
    raw_mode_env: Option<&str>,
) -> Result<(), String> {
    if org_profile_declared {
        match raw_mode_env.and_then(DeploymentMode::parse) {
            Some(DeploymentMode::MultiTenant) => {}
            _ => {
                return Err(format!(
                    "organization deployment profile requires explicit {DEPLOYMENT_MODE_ENV}=multi-tenant (refusing silent fallback to single-user)"
                ));
            }
        }
    }
    let marker_dir = data_dir.join(".cognia");
    let marker_path = marker_dir.join(DEPLOYMENT_MARKER_FILE);
    match std::fs::read_to_string(&marker_path) {
        Ok(existing) => {
            let persisted = DeploymentMode::parse(existing.trim()).ok_or_else(|| {
                format!(
                    "corrupted deployment mode marker at {}: {:?}",
                    marker_path.display(),
                    existing.trim()
                )
            })?;
            if persisted != mode {
                return Err(format!(
                    "deployment mode mismatch: volume marker at {} is {}, but runtime mode is {} (online conversion and downgrade are forbidden)",
                    marker_path.display(),
                    persisted.as_str(),
                    mode.as_str()
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(&marker_dir)
                .map_err(|e| format!("create marker directory {}: {e}", marker_dir.display()))?;
            use std::io::Write;
            std::fs::OpenOptions::new().write(true).create_new(true).open(&marker_path)
                .and_then(|mut file| {
                    writeln!(file, "{}", mode.as_str())?;
                    file.sync_all()
                })
                .map_err(|e| format!("write deployment marker {}: {e}", marker_path.display()))?;
            Ok(())
        }
        Err(err) => Err(format!("read deployment marker {}: {err}", marker_path.display())),
    }
}

/// Source of a validated quota variable for sanitized health diagnostics (F04).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuotaVarSource {
    Env,
    Default,
}

/// Physical node capacity ceiling against which F04 variables are verified.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalPoolBudget {
    pub total_cpu_millis: u64,
    pub total_memory_mib: u64,
    pub total_storage_mib: u64,
    pub max_person_brains: u64,
}

/// Validated F04 7-variable quota configuration for multi-tenant deployments.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiTenantQuotaVars {
    pub workspace_roots_dir: String,
    pub person_brains_max: u64,
    pub person_workspace_max_bytes: u64,
    pub sandbox_cpu_millis: u64,
    pub sandbox_memory_mib: u64,
    pub sandbox_max_sessions: u64,
    pub sandbox_storage_mib: u64,
}

/// Parse a strictly positive `u64` env var, rejecting empty, zero, negative, or overflow values.
fn parse_positive_u64(
    lookup: &impl Fn(&str) -> Option<String>,
    key: &str,
    default_if_unset: Option<u64>,
) -> Result<(u64, QuotaVarSource), String> {
    match lookup(key) {
        None => match default_if_unset {
            Some(v) => Ok((v, QuotaVarSource::Default)),
            None => Err(format!("{key} is required in multi-tenant mode")),
        },
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(format!("{key} must not be empty"));
            }
            if trimmed.starts_with('-') {
                return Err(format!("{key} must be positive, got negative value {trimmed:?}"));
            }
            let parsed = trimmed
                .parse::<u64>()
                .map_err(|e| format!("invalid {key}={trimmed:?}: {e}"))?;
            if parsed == 0 {
                return Err(format!("{key} must be greater than zero"));
            }
            Ok((parsed, QuotaVarSource::Env))
        }
    }
}

impl MultiTenantQuotaVars {
    /// Parse and cross-check all 7 F04 variables against an optional physical budget.
    pub fn from_lookup(
        lookup: impl Fn(&str) -> Option<String>,
        require_explicit_all: bool,
        physical_budget: Option<PhysicalPoolBudget>,
    ) -> Result<Self, String> {
        let workspace_roots_dir = match lookup(WORKSPACE_ROOTS_DIR_ENV) {
            Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
            Some(_) => return Err(format!("{WORKSPACE_ROOTS_DIR_ENV} must not be empty")),
            None => return Err("workspace_root_unconfigured: COGNIA_WORKSPACE_ROOTS_DIR is required".into()),
        };
        if let Some(workspaces_dir) = lookup("COGNIA_WORKSPACES_DIR") {
            if !workspaces_dir.trim().is_empty() && workspaces_dir.trim() == workspace_roots_dir {
                return Err(format!(
                    "{WORKSPACE_ROOTS_DIR_ENV} must be a dedicated shared root distinct from COGNIA_WORKSPACES_DIR"
                ));
            }
        }
        let d = |v: u64| (!require_explicit_all).then_some(v);
        let (person_brains_max, _) = parse_positive_u64(&lookup, PERSON_BRAINS_MAX_ENV, d(8))?;
        let (person_workspace_max_bytes, _) = parse_positive_u64(
            &lookup,
            PERSON_WORKSPACE_MAX_BYTES_ENV,
            d(5 * 1024 * 1024 * 1024),
        )?;
        let (sandbox_cpu_millis, _) = parse_positive_u64(&lookup, SANDBOX_CPU_MILLIS_ENV, d(8000))?;
        let (sandbox_memory_mib, _) = parse_positive_u64(&lookup, SANDBOX_MEMORY_MIB_ENV, d(16384))?;
        let (sandbox_max_sessions, _) = parse_positive_u64(&lookup, SANDBOX_MAX_SESSIONS_ENV, d(16))?;
        let (sandbox_storage_mib, _) = parse_positive_u64(&lookup, SANDBOX_STORAGE_MIB_ENV, d(40960))?;

        if let Some(budget) = physical_budget {
            if person_brains_max > budget.max_person_brains {
                return Err(format!(
                    "{PERSON_BRAINS_MAX_ENV} ({person_brains_max}) exceeds physical budget ({})",
                    budget.max_person_brains
                ));
            }
            if sandbox_cpu_millis > budget.total_cpu_millis {
                return Err(format!(
                    "{SANDBOX_CPU_MILLIS_ENV} ({sandbox_cpu_millis}) exceeds physical CPU budget ({})",
                    budget.total_cpu_millis
                ));
            }
            if sandbox_memory_mib > budget.total_memory_mib {
                return Err(format!(
                    "{SANDBOX_MEMORY_MIB_ENV} ({sandbox_memory_mib}) exceeds physical memory budget ({})",
                    budget.total_memory_mib
                ));
            }
            if sandbox_storage_mib > budget.total_storage_mib {
                return Err(format!(
                    "{SANDBOX_STORAGE_MIB_ENV} ({sandbox_storage_mib}) exceeds physical storage budget ({})",
                    budget.total_storage_mib
                ));
            }
        }

        Ok(Self {
            workspace_roots_dir,
            person_brains_max,
            person_workspace_max_bytes,
            sandbox_cpu_millis,
            sandbox_memory_mib,
            sandbox_max_sessions,
            sandbox_storage_mib,
        })
    }
}

/// Compare two `major.minor.patch` semver strings (stripping optional `v` prefix and `-prerelease`).
pub fn is_version_at_least(candidate: &str, floor: &str) -> Result<bool, String> {
    let parse_triple = |raw: &str| -> Result<(u64, u64, u64), String> {
        let stripped = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
        let core = stripped.split(['-', '+']).next().unwrap_or("");
        let mut parts = core.split('.');
        let major = parts
            .next()
            .ok_or_else(|| format!("invalid version {raw:?}"))?
            .parse::<u64>()
            .map_err(|e| format!("invalid major in {raw:?}: {e}"))?;
        let minor = parts
            .next()
            .ok_or_else(|| format!("invalid version {raw:?}"))?
            .parse::<u64>()
            .map_err(|e| format!("invalid minor in {raw:?}: {e}"))?;
        let patch = parts
            .next()
            .ok_or_else(|| format!("invalid version {raw:?}"))?
            .parse::<u64>()
            .map_err(|e| format!("invalid patch in {raw:?}: {e}"))?;
        Ok((major, minor, patch))
    };
    Ok(parse_triple(candidate)? >= parse_triple(floor)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_map(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn parses_documented_modes_and_cloud_alias() {
        assert_eq!(
            DeploymentMode::parse("single-user"),
            Some(DeploymentMode::SingleUser)
        );
        assert_eq!(
            DeploymentMode::parse("multi-tenant"),
            Some(DeploymentMode::MultiTenant)
        );
        assert_eq!(
            DeploymentMode::parse("cloud"),
            Some(DeploymentMode::MultiTenant)
        );
    }

    #[test]
    fn unset_is_single_user_and_anything_unknown_fails_closed() {
        assert_eq!(mode_from(None), DeploymentMode::SingleUser);
        assert_eq!(mode_from(Some("Multi-Tenant")), DeploymentMode::MultiTenant);
        assert_eq!(mode_from(Some(" cloud ")), DeploymentMode::MultiTenant);
        assert_eq!(mode_from(Some("auto")), DeploymentMode::MultiTenant);
        assert_eq!(mode_from(Some("single_user")), DeploymentMode::SingleUser);
    }

    #[test]
    fn rejects_ambiguous_values() {
        assert_eq!(DeploymentMode::parse("auto"), None);
        assert_eq!(DeploymentMode::parse(""), None);
    }

    #[test]
    fn deployment_marker_refuses_mode_downgrade_and_missing_org_mode() {
        let dir = tempfile::tempdir().unwrap();
        // Org profile without explicit multi-tenant refuses to boot
        assert!(verify_or_stamp_deployment_marker(
            dir.path(),
            DeploymentMode::SingleUser,
            true,
            None
        )
        .is_err());

        // First boot stamps multi-tenant
        verify_or_stamp_deployment_marker(
            dir.path(),
            DeploymentMode::MultiTenant,
            true,
            Some("multi-tenant"),
        )
        .unwrap();

        // Restarting same mode succeeds
        verify_or_stamp_deployment_marker(
            dir.path(),
            DeploymentMode::MultiTenant,
            true,
            Some("multi-tenant"),
        )
        .unwrap();

        // Downgrading to single-user fails closed
        let err = verify_or_stamp_deployment_marker(
            dir.path(),
            DeploymentMode::SingleUser,
            false,
            Some("single-user"),
        )
        .unwrap_err();
        assert!(err.contains("deployment mode mismatch"));
    }

    #[test]
    fn parses_all_seven_f04_quota_vars_and_rejects_bad_values() {
        let valid = env_map(&[
            (WORKSPACE_ROOTS_DIR_ENV, "/workspace-roots"),
            ("COGNIA_WORKSPACES_DIR", "/workspaces"),
            (PERSON_BRAINS_MAX_ENV, "6"),
            (PERSON_WORKSPACE_MAX_BYTES_ENV, "5368709120"),
            (SANDBOX_CPU_MILLIS_ENV, "8000"),
            (SANDBOX_MEMORY_MIB_ENV, "16384"),
            (SANDBOX_MAX_SESSIONS_ENV, "12"),
            (SANDBOX_STORAGE_MIB_ENV, "32768"),
        ]);
        let budget = PhysicalPoolBudget {
            total_cpu_millis: 16000,
            total_memory_mib: 32768,
            total_storage_mib: 65536,
            max_person_brains: 16,
        };
        let parsed = MultiTenantQuotaVars::from_lookup(&valid, true, Some(budget)).unwrap();
        assert_eq!(parsed.person_brains_max, 6);
        assert_eq!(parsed.sandbox_max_sessions, 12);

        // Same path as COGNIA_WORKSPACES_DIR rejected
        let same_dir = env_map(&[
            (WORKSPACE_ROOTS_DIR_ENV, "/workspaces"),
            ("COGNIA_WORKSPACES_DIR", "/workspaces"),
        ]);
        assert!(MultiTenantQuotaVars::from_lookup(&same_dir, false, None)
            .unwrap_err()
            .contains("distinct"));

        // Zero, empty, negative, overflow rejected
        for bad in ["", "0", "-5", "99999999999999999999999999999"] {
            let env = env_map(&[
                (WORKSPACE_ROOTS_DIR_ENV, "/workspace-roots"),
                (SANDBOX_CPU_MILLIS_ENV, bad),
            ]);
            assert!(
                MultiTenantQuotaVars::from_lookup(&env, false, None).is_err(),
                "expected error for {bad:?}"
            );
        }

        // Exceeding physical budget rejected
        let tiny_budget = PhysicalPoolBudget {
            total_cpu_millis: 4000,
            total_memory_mib: 16384,
            total_storage_mib: 65536,
            max_person_brains: 16,
        };
        assert!(MultiTenantQuotaVars::from_lookup(&valid, true, Some(tiny_budget))
            .unwrap_err()
            .contains("exceeds physical CPU budget"));
    }

    #[test]
    fn enforces_isolation_version_floor_comparison() {
        assert!(is_version_at_least("0.20.0", MIN_MULTI_TENANT_ISOLATION_VERSION).unwrap());
        assert!(is_version_at_least("v0.21.3", MIN_MULTI_TENANT_ISOLATION_VERSION).unwrap());
        assert!(!is_version_at_least("0.19.9", MIN_MULTI_TENANT_ISOLATION_VERSION).unwrap());
        assert!(!is_version_at_least("v0.18.4", MIN_MULTI_TENANT_ISOLATION_VERSION).unwrap());
        assert!(is_version_at_least("not-a-version", "0.20.0").is_err());
    }
}
