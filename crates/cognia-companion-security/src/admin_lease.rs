//! Short-lived, device-bound step-up leases for high-risk host operations.

use std::collections::{HashMap, HashSet};

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

const DEFAULT_TTL_SECONDS: u64 = 10 * 60;
const MAX_TTL_SECONDS: u64 = 30 * 60;

#[derive(Clone)]
struct Lease {
    device_id: String,
    operations: HashSet<String>,
    /// The arguments of the one call this lease is for.
    change: Option<Value>,
    expires_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedAdminLease {
    pub token: String,
    pub operations: Vec<String>,
    pub expires_at: u64,
}

static LEASES: Lazy<Mutex<HashMap<String, Lease>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

/// Commands whose approval covers one change and not a period (ADR-0281). They
/// store scripts that later run as the owner, so the owner sees each one before
/// it is stored.
pub fn approval_covers_one_change(command: &str, args: &Value) -> bool {
    match command {
        "project_environment_save" | "project_environment_delete" => true,
        "project_mutate" => args
            .pointer("/project/environments")
            .and_then(Value::as_array)
            .is_some_and(|environments| !environments.is_empty()),
        _ => false,
    }
}

fn token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// Mint a lease.
///
/// There is deliberately no `confirmed` parameter. It used to be one — a bool
/// the CALLER sent and this function checked, which is not a check. The
/// confirmation now happens before this is ever reached: `host_consent` records
/// the ask, a human answers it on the host, and the dispatch arm consumes that
/// answer. Passing the confirmation as an argument again would restore exactly
/// the hole that removed it.
pub fn issue(
    device_id: &str,
    operations: Vec<String>,
    ttl_seconds: Option<u64>,
    owner_authorized: bool,
) -> Result<IssuedAdminLease, String> {
    mint(device_id, operations, None, ttl_seconds, owner_authorized)
}

/// Mint a lease that is good for calling `operation` with exactly the arguments
/// in `change`, which the approver was shown.
pub fn issue_for_change(
    device_id: &str,
    operation: String,
    change: Value,
    ttl_seconds: Option<u64>,
    owner_authorized: bool,
) -> Result<IssuedAdminLease, String> {
    mint(
        device_id,
        vec![operation],
        Some(change),
        ttl_seconds,
        owner_authorized,
    )
}

fn mint(
    device_id: &str,
    operations: Vec<String>,
    change: Option<Value>,
    ttl_seconds: Option<u64>,
    owner_authorized: bool,
) -> Result<IssuedAdminLease, String> {
    if !owner_authorized {
        return Err(
            "REMOTE_SCOPE_DENIED: only an explicitly registered host owner may issue an admin lease"
                .into(),
        );
    }
    if operations.is_empty()
        || operations
            .iter()
            .any(|operation| operation.trim().is_empty())
    {
        return Err("admin lease operations must not be empty".into());
    }
    let ttl = ttl_seconds.unwrap_or(DEFAULT_TTL_SECONDS);
    if ttl == 0 || ttl > MAX_TTL_SECONDS {
        return Err(format!(
            "admin lease TTL must be between 1 and {MAX_TTL_SECONDS} seconds"
        ));
    }
    let token = format!("lease_{}.{}", Uuid::new_v4(), Uuid::new_v4());
    let expires_at = now_ms().saturating_add(ttl.saturating_mul(1000));
    let mut unique = HashSet::new();
    let mut normalized = Vec::new();
    for operation in operations {
        if unique.insert(operation.clone()) {
            normalized.push(operation);
        }
    }
    LEASES.lock().insert(
        token_hash(&token),
        Lease {
            device_id: device_id.into(),
            operations: unique,
            change,
            expires_at,
        },
    );
    Ok(IssuedAdminLease {
        token,
        operations: normalized,
        expires_at,
    })
}

/// Whether `token` lets the device use `operation` for as long as it runs. A
/// lease for one change does not: use [`validate_call`] where the call is known.
pub fn validate(device_id: &str, operation: &str, token: Option<&str>) -> Result<(), String> {
    match leased_change(device_id, operation, token)? {
        None => Ok(()),
        Some(_) => Err(ANOTHER_CHANGE.into()),
    }
}

/// Whether the lease in `args` lets the device make this call.
pub fn validate_call(device_id: &str, operation: &str, args: &Value) -> Result<(), String> {
    let token = LEASE_KEYS
        .iter()
        .find_map(|key| args.get(key))
        .and_then(Value::as_str);
    match leased_change(device_id, operation, token)? {
        Some(change) if change == without_lease(args) => Ok(()),
        None if !approval_covers_one_change(operation, args) => Ok(()),
        _ => Err(ANOTHER_CHANGE.into()),
    }
}

const LEASE_KEYS: [&str; 2] = ["adminLease", "admin_lease"];
const ANOTHER_CHANGE: &str =
    "REMOTE_CONSENT_REQUIRED: the admin lease was not approved for this change";

fn without_lease(args: &Value) -> Value {
    let mut args = args.clone();
    if let Some(fields) = args.as_object_mut() {
        for key in LEASE_KEYS {
            fields.remove(key);
        }
    }
    args
}

/// The change the lease is bound to, or `None` for one that covers a period.
fn leased_change(
    device_id: &str,
    operation: &str,
    token: Option<&str>,
) -> Result<Option<Value>, String> {
    let token = token.ok_or_else(|| {
        "REMOTE_CONSENT_REQUIRED: this operation requires a short-lived admin lease".to_string()
    })?;
    let now = now_ms();
    let mut leases = LEASES.lock();
    leases.retain(|_, lease| lease.expires_at > now);
    let lease = leases
        .get(&token_hash(token))
        .ok_or_else(|| "REMOTE_CONSENT_REQUIRED: admin lease is invalid or expired".to_string())?;
    if lease.device_id != device_id {
        return Err("REMOTE_SCOPE_DENIED: admin lease belongs to another device".into());
    }
    if !lease.operations.contains(operation) && !lease.operations.contains("*") {
        return Err("REMOTE_SCOPE_DENIED: admin lease does not cover this operation".into());
    }
    Ok(lease.change.clone())
}

/// Unexpired leases held by any device. A host does not update itself while
/// one is live: someone is in the middle of administering it.
pub fn live_count() -> usize {
    let now = now_ms();
    let mut leases = LEASES.lock();
    leases.retain(|_, lease| lease.expires_at > now);
    leases.len()
}

pub fn revoke_device(device_id: &str) {
    LEASES
        .lock()
        .retain(|_, lease| lease.device_id != device_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lease_is_bound_to_its_device_and_its_operations() {
        assert!(issue(
            "device-a",
            vec!["skills_install_atomic".into()],
            None,
            false
        )
        .is_err());
        let lease = issue(
            "device-a",
            vec!["skills_install_atomic".into()],
            Some(600),
            true,
        )
        .unwrap();
        assert!(validate("device-a", "skills_install_atomic", Some(&lease.token)).is_ok());
        assert!(validate("device-b", "skills_install_atomic", Some(&lease.token)).is_err());
        assert!(validate("device-a", "external_bridge_start", Some(&lease.token)).is_err());
        revoke_device("device-a");
        assert!(validate("device-a", "skills_install_atomic", Some(&lease.token)).is_err());
    }

    fn saved(name: &str) -> Value {
        serde_json::json!({ "environment": { "id": "env", "name": name }, "baseRevision": 1 })
    }

    fn with_lease(mut args: Value, token: &str) -> Value {
        args["adminLease"] = token.into();
        args
    }

    #[test]
    fn a_lease_for_a_change_covers_that_call_and_no_other() {
        let command = "project_environment_save";
        let lease = issue_for_change("device-c", command.into(), saved("a"), None, true).unwrap();
        let call = |args| validate_call("device-c", command, &with_lease(args, &lease.token));
        assert!(call(saved("a")).is_ok());
        assert!(call(saved("b")).is_err());
        // Nothing that only knows the operation may take it for a standing one.
        assert!(validate("device-c", command, Some(&lease.token)).is_err());
        assert!(validate_call(
            "device-c",
            "project_environment_delete",
            &with_lease(saved("a"), &lease.token)
        )
        .is_err());
    }

    #[test]
    fn a_standing_lease_does_not_cover_a_change_that_needs_its_own_approval() {
        let lease = issue("device-d", vec!["*".into()], None, true).unwrap();
        let call =
            |command, args| validate_call("device-d", command, &with_lease(args, &lease.token));
        assert!(call("project_environment_save", saved("a")).is_err());
        let project = |environments: Value| serde_json::json!({ "project": { "id": "p", "environments": environments } });
        assert!(call(
            "project_mutate",
            project(serde_json::json!([{ "id": "env" }]))
        )
        .is_err());
        assert!(call("project_mutate", project(serde_json::json!([]))).is_ok());
        assert!(call(
            "project_mutate",
            serde_json::json!({ "project": { "id": "p" } })
        )
        .is_ok());
    }

    #[test]
    fn a_live_lease_is_counted_until_it_is_revoked() {
        let lease = issue("device-count", vec!["*".into()], Some(60), true).unwrap();
        // Other tests share the store, so only this lease's presence is pinned.
        assert!(live_count() >= 1);
        revoke_device("device-count");
        assert!(validate("device-count", "x", Some(&lease.token)).is_err());
    }

    #[test]
    fn ttl_cannot_exceed_thirty_minutes() {
        assert!(issue("device", vec!["*".into()], Some(1801), true).is_err());
    }
}
