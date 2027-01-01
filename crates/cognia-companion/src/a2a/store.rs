//! Process-wide A2A task snapshot store.
//!
//! `message/send` claims its task here before it starts the turn and records
//! every state the turn reaches, so a retransmission, `tasks/get` and
//! `tasks/cancel` on the same task id see the one truth. Bounded: the oldest
//! finished task makes room, because A2A clients poll recent tasks.

use std::sync::Mutex;

use serde_json::Value;
use tokio::sync::watch;

/// Cap the task store so abandoned tasks can't grow it unboundedly.
const TASK_STORE_CAP: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
struct TaskOwner {
    tenant_id: String,
    device_id: String,
}

impl TaskOwner {
    fn new(tenant_id: &str, device_id: &str) -> Self {
        Self {
            tenant_id: tenant_id.to_string(),
            device_id: device_id.to_string(),
        }
    }
}

#[derive(Debug, Clone)]
struct StoredTask {
    task_id: String,
    owner: TaskOwner,
    /// What the message asked for, to tell a retransmission from a second
    /// message under the same id.
    request: String,
    task: Value,
}

/// What [`claim_task`] found under a task id.
#[derive(Debug, PartialEq)]
pub enum TaskClaim {
    /// Nothing: the caller runs the message.
    New,
    /// The same message, already running or finished.
    Known(Value),
    /// Another message under the same id.
    Conflict,
}

static TASK_STORE: once_cell::sync::Lazy<Mutex<Vec<StoredTask>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(Vec::new()));
/// Ticks on every change, for [`settled_task`].
static CHANGES: once_cell::sync::Lazy<watch::Sender<()>> =
    once_cell::sync::Lazy::new(|| watch::Sender::new(()));
#[cfg(any(test, feature = "test-support"))]
static TEST_STORE_LOCK: once_cell::sync::Lazy<parking_lot::Mutex<()>> =
    once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(()));

/// The task's state word, empty when it carries none.
pub fn task_state(task: &Value) -> &str {
    task.pointer("/status/state")
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// Whether the task will not change again.
pub fn is_terminal(task: &Value) -> bool {
    matches!(task_state(task), "completed" | "failed" | "canceled")
}

fn store() -> std::sync::MutexGuard<'static, Vec<StoredTask>> {
    TASK_STORE.lock().unwrap_or_else(|p| p.into_inner())
}

fn insert(store: &mut Vec<StoredTask>, entry: StoredTask) {
    if store.len() >= TASK_STORE_CAP {
        let oldest = store
            .iter()
            .position(|entry| is_terminal(&entry.task))
            .unwrap_or(0);
        store.remove(oldest);
    }
    store.push(entry);
}

/// Claim `task_id` for one message, or say what already holds it. `request`
/// stands for everything the message asked for.
pub fn claim_task(
    task_id: &str,
    tenant_id: &str,
    device_id: &str,
    request: &str,
    task: Value,
) -> TaskClaim {
    let mut store = store();
    let owner = TaskOwner::new(tenant_id, device_id);
    if let Some(known) = store
        .iter()
        .find(|entry| entry.task_id == task_id && entry.owner == owner)
    {
        return if known.request == request {
            TaskClaim::Known(known.task.clone())
        } else {
            TaskClaim::Conflict
        };
    }
    insert(
        &mut store,
        StoredTask {
            task_id: task_id.to_string(),
            owner,
            request: request.to_string(),
            task,
        },
    );
    TaskClaim::New
}

/// Record the state a claimed task reached.
pub fn record_task(task_id: &str, tenant_id: &str, device_id: &str, request: &str, task: Value) {
    {
        let mut store = store();
        let owner = TaskOwner::new(tenant_id, device_id);
        match store
            .iter_mut()
            .find(|entry| entry.task_id == task_id && entry.owner == owner)
        {
            Some(entry) => entry.task = task,
            // Evicted while it ran.
            None => insert(
                &mut store,
                StoredTask {
                    task_id: task_id.to_string(),
                    owner,
                    request: request.to_string(),
                    task,
                },
            ),
        }
    }
    CHANGES.send_replace(());
}

/// Drop a claim whose message never started a turn, so the message may be sent
/// again and nobody waits for it.
pub fn forget_task(task_id: &str, tenant_id: &str, device_id: &str) {
    let owner = TaskOwner::new(tenant_id, device_id);
    store().retain(|entry| entry.task_id != task_id || entry.owner != owner);
    CHANGES.send_replace(());
}

/// Look up a recorded task snapshot owned by `(tenant_id, device_id)`.
pub fn lookup_task(task_id: &str, tenant_id: &str, device_id: &str) -> Option<Value> {
    store()
        .iter()
        .find(|entry| {
            entry.task_id == task_id
                && entry.owner.tenant_id == tenant_id
                && entry.owner.device_id == device_id
        })
        .map(|entry| entry.task.clone())
}

/// Wait until the task no longer changes. `None` when its claim was dropped.
pub async fn settled_task(task_id: &str, tenant_id: &str, device_id: &str) -> Option<Value> {
    // Subscribed before the first look, so a change in between is not missed.
    let mut changes = CHANGES.subscribe();
    loop {
        let task = lookup_task(task_id, tenant_id, device_id)?;
        if is_terminal(&task) {
            return Some(task);
        }
        // The sender is a static, so this only ends with a change.
        let _ = changes.changed().await;
    }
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

    fn task(id: &str, state: &str) -> Value {
        json!({ "id": id, "status": { "state": state } })
    }

    #[test]
    fn a_claim_tells_a_retransmission_from_a_reused_id_and_is_owner_scoped() {
        let _guard = test_store_guard();
        reset_task_store_for_tests();
        assert!(lookup_task("t1", "acct-1", "dev-1").is_none());
        let claim = |tenant: &str, device: &str, request: &str| {
            claim_task("t1", tenant, device, request, task("t1", "submitted"))
        };
        assert_eq!(claim("acct-1", "dev-1", "a"), TaskClaim::New);
        assert_eq!(
            claim("acct-1", "dev-1", "a"),
            TaskClaim::Known(task("t1", "submitted"))
        );
        assert_eq!(claim("acct-1", "dev-1", "b"), TaskClaim::Conflict);
        assert_eq!(claim("acct-2", "dev-1", "b"), TaskClaim::New);

        record_task("t1", "acct-1", "dev-1", "a", task("t1", "completed"));
        assert_eq!(
            claim("acct-1", "dev-1", "a"),
            TaskClaim::Known(task("t1", "completed"))
        );
        assert!(lookup_task("t1", "acct-1", "dev-2").is_none());

        forget_task("t1", "acct-1", "dev-1");
        assert_eq!(claim("acct-1", "dev-1", "b"), TaskClaim::New);
        assert!(
            lookup_task("t1", "acct-2", "dev-1").is_some(),
            "only the named owner's claim goes"
        );
        reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_waiter_sees_the_task_end_or_disappear() {
        let _guard = test_store_guard();
        reset_task_store_for_tests();
        for id in ["ends", "goes"] {
            claim_task(id, "acct-1", "dev-1", "a", task(id, "working"));
        }
        let wait = |id: &'static str| {
            tokio::spawn(async move { settled_task(id, "acct-1", "dev-1").await })
        };
        let (ends, goes) = (wait("ends"), wait("goes"));
        tokio::task::yield_now().await;
        record_task("ends", "acct-1", "dev-1", "a", task("ends", "failed"));
        forget_task("goes", "acct-1", "dev-1");
        assert_eq!(ends.await.unwrap(), Some(task("ends", "failed")));
        assert_eq!(goes.await.unwrap(), None);
        reset_task_store_for_tests();
    }

    #[test]
    fn a_full_store_drops_the_oldest_finished_task_before_a_running_one() {
        let _guard = test_store_guard();
        reset_task_store_for_tests();
        claim_task("live", "acct-1", "dev-1", "a", task("live", "working"));
        for i in 0..TASK_STORE_CAP {
            let id = format!("t{i}");
            claim_task(&id, "acct-1", "dev-1", "a", task(&id, "completed"));
        }
        assert!(lookup_task("live", "acct-1", "dev-1").is_some());
        assert!(lookup_task("t0", "acct-1", "dev-1").is_none());
        assert!(lookup_task(&format!("t{}", TASK_STORE_CAP - 1), "acct-1", "dev-1").is_some());
        reset_task_store_for_tests();
    }
}
