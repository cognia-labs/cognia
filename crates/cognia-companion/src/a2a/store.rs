//! Process-wide A2A task snapshot store.
//!
//! `message/send` completes synchronously and records the terminal [`Task`]
//! snapshot here so a later `tasks/get` / `tasks/cancel` on the same task id
//! resolves. Bounded like the ACP resume index — oldest-insertion eviction is
//! fine because A2A clients poll recent tasks.

use std::sync::Mutex;

use serde_json::Value;

/// Cap the task store so abandoned tasks can't grow it unboundedly.
const TASK_STORE_CAP: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
struct TaskOwner {
    tenant_id: String,
    device_id: String,
}

#[derive(Debug, Clone)]
struct StoredTask {
    task_id: String,
    owner: TaskOwner,
    task: Value,
}

static TASK_STORE: once_cell::sync::Lazy<Mutex<Vec<StoredTask>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(Vec::new()));
#[cfg(any(test, feature = "test-support"))]
static TEST_STORE_LOCK: once_cell::sync::Lazy<parking_lot::Mutex<()>> =
    once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(()));

fn is_canceled(task: &Value) -> bool {
    task.get("status")
        .and_then(|s| s.get("state"))
        .and_then(Value::as_str)
        == Some("canceled")
}

/// Record (or replace) the snapshot for a task id scoped to `(tenant_id, device_id)`.
pub fn record_task(task_id: &str, tenant_id: &str, device_id: &str, task: Value) {
    let mut store = TASK_STORE.lock().unwrap_or_else(|p| p.into_inner());
    let owner = TaskOwner {
        tenant_id: tenant_id.to_string(),
        device_id: device_id.to_string(),
    };
    if let Some(slot) = store
        .iter_mut()
        .find(|entry| entry.task_id == task_id && entry.owner == owner)
    {
        slot.task = task;
        return;
    }
    if store.len() >= TASK_STORE_CAP {
        store.remove(0);
    }
    store.push(StoredTask {
        task_id: task_id.to_string(),
        owner,
        task,
    });
}

/// Record the final snapshot of a running turn only if the task has not already
/// been transitioned to `canceled` by a concurrent `tasks/cancel`. Returns the
/// winning snapshot.
pub fn record_task_if_not_canceled(
    task_id: &str,
    tenant_id: &str,
    device_id: &str,
    task: Value,
) -> Value {
    let mut store = TASK_STORE.lock().unwrap_or_else(|p| p.into_inner());
    let owner = TaskOwner {
        tenant_id: tenant_id.to_string(),
        device_id: device_id.to_string(),
    };
    if let Some(slot) = store
        .iter_mut()
        .find(|entry| entry.task_id == task_id && entry.owner == owner)
    {
        if is_canceled(&slot.task) {
            return slot.task.clone();
        }
        slot.task = task.clone();
        return task;
    }
    if store.len() >= TASK_STORE_CAP {
        store.remove(0);
    }
    store.push(StoredTask {
        task_id: task_id.to_string(),
        owner,
        task: task.clone(),
    });
    task
}

/// Look up a recorded task snapshot owned by `(tenant_id, device_id)`.
pub fn lookup_task(task_id: &str, tenant_id: &str, device_id: &str) -> Option<Value> {
    let store = TASK_STORE.lock().unwrap_or_else(|p| p.into_inner());
    store
        .iter()
        .find(|entry| {
            entry.task_id == task_id
                && entry.owner.tenant_id == tenant_id
                && entry.owner.device_id == device_id
        })
        .map(|entry| entry.task.clone())
}

#[cfg(any(test, feature = "test-support"))]
pub fn reset_task_store_for_tests() {
    TASK_STORE.lock().unwrap_or_else(|p| p.into_inner()).clear();
}

#[cfg(any(test, feature = "test-support"))]
pub fn test_store_guard() -> parking_lot::MutexGuard<'static, ()> {
    TEST_STORE_LOCK.lock()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn record_and_lookup_roundtrip_is_owner_scoped() {
        let _guard = test_store_guard();
        reset_task_store_for_tests();
        assert!(lookup_task("nope", "acct-1", "dev-1").is_none());

        record_task(
            "t1",
            "acct-1",
            "dev-1",
            json!({ "id": "t1", "status": { "state": "completed" } }),
        );
        assert_eq!(
            lookup_task("t1", "acct-1", "dev-1").unwrap()["status"]["state"],
            "completed"
        );
        assert!(lookup_task("t1", "acct-2", "dev-1").is_none());
        assert!(lookup_task("t1", "acct-1", "dev-2").is_none());

        // Replace in place — no duplicate.
        record_task(
            "t1",
            "acct-1",
            "dev-1",
            json!({ "id": "t1", "status": { "state": "canceled" } }),
        );
        assert_eq!(
            lookup_task("t1", "acct-1", "dev-1").unwrap()["status"]["state"],
            "canceled"
        );
        let winning = record_task_if_not_canceled(
            "t1",
            "acct-1",
            "dev-1",
            json!({ "id": "t1", "status": { "state": "completed" } }),
        );
        assert_eq!(winning["status"]["state"], "canceled");
        assert_eq!(
            lookup_task("t1", "acct-1", "dev-1").unwrap()["status"]["state"],
            "canceled"
        );
        reset_task_store_for_tests();
    }

    #[test]
    fn evicts_oldest_at_cap() {
        let _guard = test_store_guard();
        reset_task_store_for_tests();
        for i in 0..(TASK_STORE_CAP + 5) {
            record_task(
                &format!("t{i}"),
                "acct-1",
                "dev-1",
                json!({ "id": format!("t{i}") }),
            );
        }
        assert!(lookup_task("t0", "acct-1", "dev-1").is_none());
        assert!(lookup_task(&format!("t{}", TASK_STORE_CAP + 4), "acct-1", "dev-1").is_some());
        reset_task_store_for_tests();
    }
}
