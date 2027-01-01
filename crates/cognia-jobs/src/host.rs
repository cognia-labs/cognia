//! Background-job supervisor wiring.
//!
//! Owns the process-wide [`JobSupervisor`] and the `host_rpc` dispatcher the
//! sidecar calls into.
//!
//! Storage is a process-global slot rather than Tauri managed state, matching
//! the headless service lifetime: the headless `cognia-server` binary has no
//! `app.state::<T>()` to read from, and background jobs must work there. Both
//! entry points call [`install`] at boot; everything else reads [`supervisor`].

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use crate::limits::SESSION_CLOSE_GRACE;
use crate::persistent::{PersistentProcesses, RootHold, StillRunning};
use crate::{
    JobDelivery, JobOwner, JobStopCause, JobStore, JobSupervisor, MonitorCondition,
    MonitorDelivery, MonitorRegistry, SpawnJobRequest,
};
use serde_json::{json, Value};

static SUPERVISOR: OnceLock<Arc<JobSupervisor>> = OnceLock::new();
static MONITORS: OnceLock<Arc<MonitorRegistry>> = OnceLock::new();
static PERSISTENT: OnceLock<Arc<PersistentProcesses>> = OnceLock::new();

/// Create the supervisor rooted at `data_dir` (`<app_data>/cognia`) and install
/// it process-wide. Idempotent: a second call returns the existing instance.
///
/// Runs boot reconcile as part of installation, BEFORE any spawn: rows left
/// `running` by a previous lifetime are taken over while their process runs and
/// become `interrupted` otherwise, so the concurrency caps never count ghosts.
/// Call it on a tokio runtime.
pub fn install(data_dir: PathBuf) -> Result<Arc<JobSupervisor>, String> {
    if let Some(existing) = SUPERVISOR.get() {
        return Ok(Arc::clone(existing));
    }
    let store_handle =
        Arc::new(JobStore::new(data_dir.join("jobs.sqlite")).map_err(|e| e.to_string())?);
    let supervisor = Arc::new(JobSupervisor::new(
        Arc::clone(&store_handle),
        data_dir.join("jobs"),
    ));
    match supervisor.reconcile_on_boot() {
        Ok(ids) if !ids.is_empty() => {
            log::info!(
                "jobs: {} job(s) from a previous run marked interrupted on boot",
                ids.len()
            );
        }
        Ok(_) => {}
        Err(e) => log::warn!("jobs: boot reconcile failed: {e}"),
    }
    // Those that were taken over had their agent process in that run.
    supervisor.limit_session_jobs();
    // A racing installer wins harmlessly — both built an equivalent supervisor.
    let _ = SUPERVISOR.set(Arc::clone(&supervisor));
    let installed = Arc::clone(SUPERVISOR.get().unwrap_or(&supervisor));

    // Monitors share the supervisor's store, so a watch is visible to exactly
    // the same readers as the jobs it watches.
    let monitors = Arc::new(MonitorRegistry::new(
        Arc::clone(&store_handle),
        Arc::clone(&installed),
    ));
    match monitors.reconcile_on_boot() {
        Ok(ids) if !ids.is_empty() => {
            log::info!("jobs: resumed {} durable monitor(s) on boot", ids.len());
        }
        Ok(_) => {}
        Err(e) => log::warn!("jobs: monitor boot reconcile failed: {e}"),
    }
    if MONITORS.set(Arc::clone(&monitors)).is_ok() {
        tokio::spawn(crate::upkeep::run(Arc::clone(&installed), monitors));
    }

    match PersistentProcesses::new(Arc::clone(&installed), store_handle) {
        Ok(processes) => {
            if PERSISTENT.set(Arc::clone(&processes)).is_ok() {
                // Stopping what a crash left behind can take seconds. Starts
                // wait for it, the boot does not.
                tokio::spawn(async move { processes.reconcile_on_boot().await });
            }
        }
        Err(e) => log::warn!("jobs: persistent processes unavailable: {e}"),
    }

    Ok(installed)
}

/// The installed persistent processes, or `None` before boot has run.
pub fn persistent() -> Option<Arc<PersistentProcesses>> {
    PERSISTENT.get().cloned()
}

/// Directories in which a persistent process runs or may still run. Automatic
/// clean-up leaves them alone: nobody asked for the end of what runs there.
pub fn roots_in_use() -> Vec<PathBuf> {
    persistent().map_or_else(Vec::new, |processes| processes.roots_in_use())
}

/// See [`PersistentProcesses::hold_root`]. `Ok(None)` when this host runs no
/// persistent processes.
pub async fn hold_root(root: &Path) -> Result<Option<RootHold>, StillRunning> {
    match persistent() {
        Some(processes) => processes.hold_root(root).await.map(Some),
        None => Ok(None),
    }
}

/// See [`PersistentProcesses::claim_idle_root`]. `Ok(None)` when this host runs
/// no persistent processes.
pub fn claim_idle_root(root: &Path) -> Result<Option<RootHold>, StillRunning> {
    persistent()
        .map(|processes| processes.claim_idle_root(root))
        .transpose()
}

/// Stop everything at the end of the host. Persistent processes go before the
/// jobs: they have their own way to be stopped, and [`JobSupervisor::shutdown`]
/// would end them without a word in their records. Released ones are left alone.
///
/// `Err` names everything that may still run.
pub async fn shutdown() -> Result<Vec<String>, String> {
    shutdown_of(monitors(), persistent(), supervisor()).await
}

async fn shutdown_of(
    monitors: Option<Arc<MonitorRegistry>>,
    persistent: Option<Arc<PersistentProcesses>>,
    supervisor: Option<Arc<JobSupervisor>>,
) -> Result<Vec<String>, String> {
    if let Some(monitors) = monitors {
        monitors.shutdown().await;
    }
    let mut unconfirmed = Vec::new();
    if let Some(processes) = persistent {
        for record in processes.shutdown().await {
            if record.reason == Some(crate::persistent::ProcessReason::StopUnconfirmed) {
                unconfirmed.push(format!(
                    "{} may still run: {}",
                    record.label,
                    record.detail.unwrap_or_default()
                ));
            }
        }
    }
    let mut stopped = Vec::new();
    if let Some(supervisor) = supervisor {
        match supervisor.shutdown().await {
            Ok(ids) => stopped = ids,
            Err(error) => unconfirmed.push(error.to_string()),
        }
    }
    if unconfirmed.is_empty() {
        Ok(stopped)
    } else {
        Err(unconfirmed.join("; "))
    }
}

/// The conversation `session_id` was asked to close. Its jobs are stopped after
/// [`SESSION_CLOSE_GRACE`] if its agent process has not done that by then.
pub fn conversation_closed(session_id: &str) {
    let Some(supervisor) = supervisor() else {
        return;
    };
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        supervisor
            .stop_left_running(&session_id, SESSION_CLOSE_GRACE)
            .await;
    });
}

/// The installed supervisor, or `None` before boot has run.
pub fn supervisor() -> Option<Arc<JobSupervisor>> {
    SUPERVISOR.get().cloned()
}

/// The installed monitor registry, or `None` before boot has run.
pub fn monitors() -> Option<Arc<MonitorRegistry>> {
    MONITORS.get().cloned()
}

fn require_monitors() -> Result<Arc<MonitorRegistry>, String> {
    monitors().ok_or_else(|| "monitors are not available on this host".to_string())
}

fn require_supervisor() -> Result<Arc<JobSupervisor>, String> {
    supervisor().ok_or_else(|| "background jobs are not available on this host".to_string())
}

/// Parse the `owner` field shared by most methods.
fn owner_from(params: &Value) -> Result<JobOwner, String> {
    let owner: JobOwner =
        serde_json::from_value(params.get("owner").cloned().unwrap_or(Value::Null))
            .map_err(|e| format!("invalid owner: {e}"))?;
    if !owner.is_background_work() {
        // Only `PersistentProcesses` runs these. A job of that kind would be
        // missing from every list.
        return Err("invalid owner: a persistent process is no background job".into());
    }
    Ok(owner)
}

fn str_field(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("missing required field `{key}`"))
}

fn u64_field(params: &Value, key: &str, default: u64) -> u64 {
    params.get(key).and_then(|v| v.as_u64()).unwrap_or(default)
}

/// An optional, typed field: absent or null is `None`, a malformed value an
/// error naming the field (never a silent default).
fn optional_field<T: serde::de::DeserializeOwned>(
    params: &Value,
    key: &str,
) -> Result<Option<T>, String> {
    params
        .get(key)
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value::<T>(value.clone()))
        .transpose()
        .map_err(|error| format!("invalid {key}: {error}"))
}

/// Dispatch one `host_rpc` frame. Returns the value to put in `result`.
///
/// Every arm is answered here in Rust — nothing is forwarded to the renderer,
/// which is what lets the same call succeed headless and under remote driving.
pub async fn dispatch_host_rpc(method: &str, params: &Value) -> Result<Value, String> {
    let sup = require_supervisor()?;
    dispatch_with_supervisor(&sup, method, params).await
}

async fn dispatch_with_supervisor(
    sup: &JobSupervisor,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    match method {
        "jobs.spawn" => {
            let origin = params
                .get("origin")
                .filter(|value| !value.is_null())
                .map(|value| serde_json::from_value::<crate::types::JobOrigin>(value.clone()))
                .transpose()
                .map_err(|error| format!("invalid job origin: {error}"))?;
            let delivery = optional_field::<JobDelivery>(params, "delivery")?;
            let req: SpawnJobRequest = serde_json::from_value(params.clone())
                .map_err(|e| format!("invalid spawn request: {e}"))?;
            owner_from(params)?;
            let rec = sup
                .spawn_attributed(req, origin, delivery)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        "jobs.read" => {
            let id = str_field(params, "jobId")?;
            let from = u64_field(params, "fromOffset", 0);
            let max = u64_field(params, "maxBytes", 30_000) as usize;
            let slice = sup.read(&id, from, max).map_err(|e| e.to_string())?;
            serde_json::to_value(slice).map_err(|e| e.to_string())
        }
        "jobs.wait" => {
            let id = str_field(params, "jobId")?;
            let from = u64_field(params, "fromOffset", 0);
            let max = u64_field(params, "maxBytes", 30_000) as usize;
            // Bounded host-side so a caller cannot pin a worker indefinitely;
            // the sidecar's own schema already caps this at 30s.
            let wait_ms = u64_field(params, "waitMs", 0).min(30_000);
            let slice = sup
                .wait_for_output(&id, from, max, Duration::from_millis(wait_ms))
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(slice).map_err(|e| e.to_string())
        }
        "jobs.kill" => {
            let id = str_field(params, "jobId")?;
            // `requester` present ⇒ scoped permission check. The sidecar always
            // sends it, so an agent can never reach another session's job.
            let requester = match params.get("requester") {
                Some(Value::Null) | None => None,
                Some(v) => Some(
                    serde_json::from_value::<JobOwner>(v.clone())
                        .map_err(|e| format!("invalid requester: {e}"))?,
                ),
            };
            let rec = sup
                .kill_with_receipt(&id, requester.as_ref())
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        "jobs.killByPid" => {
            let pid = params
                .get("pid")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "missing required field `pid`".to_string())?
                as u32;
            let requester = match params.get("requester") {
                Some(Value::Null) | None => None,
                Some(v) => Some(
                    serde_json::from_value::<JobOwner>(v.clone())
                        .map_err(|e| format!("invalid requester: {e}"))?,
                ),
            };
            // `matched: false` is a normal answer, not an error — it tells the
            // caller the pid is not a job so it may fall back to a raw signal.
            match sup
                .kill_by_pid(pid, requester.as_ref())
                .await
                .map_err(|e| e.to_string())?
            {
                Some(rec) => Ok(json!({ "matched": true, "job": rec })),
                None => Ok(json!({ "matched": false })),
            }
        }
        "jobs.list" => {
            let owner = match params.get("owner") {
                Some(Value::Null) | None => None,
                Some(_) => Some(owner_from(params)?),
            };
            let include_origin = params.get("includeOrigin").and_then(Value::as_bool) == Some(true);
            // `lifecycle` asks only which leaders run (power, turn settlement):
            // never gated on stop proof, and it carries no group verdict.
            let lifecycle = params.get("lifecycle").and_then(Value::as_bool) == Some(true);
            let rows = if lifecycle {
                sup.lifecycle_records(owner.as_ref(), include_origin)
            } else {
                match (&owner, include_origin) {
                    (Some(JobOwner::Session { session_id }), true) => {
                        sup.list_by_origin_session(session_id)
                    }
                    (Some(_), _) => sup.list(owner.as_ref()),
                    (None, _) => sup.list(None).map(|mut rows| {
                        rows.retain(|row| row.owner.is_background_work());
                        rows
                    }),
                }
            }
            .map_err(|e| e.to_string())?;
            // Keep JobRecord's Rust/source shape compatible. Liveness is an
            // optional wire field, separate from the leader's terminal status.
            let (running, deadlines, expired) = if lifecycle {
                (
                    vec![None; rows.len()],
                    Default::default(),
                    Default::default(),
                )
            } else {
                let deadlines = sup.deadlines().map_err(|e| e.to_string())?;
                let expired = sup.expired_jobs().map_err(|e| e.to_string())?;
                (sup.process_groups_running(&rows), deadlines, expired)
            };
            let jobs = rows
                .into_iter()
                .zip(running)
                .map(|(row, running)| {
                    let expires_at_ms = deadlines.get(&row.id);
                    let expired = expired.contains(&row.id);
                    let mut value = serde_json::to_value(row).map_err(|error| error.to_string())?;
                    if let Some(running) = running {
                        value["processGroupRunning"] = json!(running);
                    }
                    if let Some(expires_at_ms) = expires_at_ms {
                        value["expiresAtMs"] = json!(expires_at_ms);
                    }
                    if expired {
                        value["stoppedBy"] = json!(JobStopCause::Expired);
                    }
                    Ok::<_, String>(value)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let mut response = json!({ "jobs": jobs });
            if let (Some(JobOwner::Session { session_id }), Some(true)) =
                (&owner, params.get("includeOrigin").and_then(Value::as_bool))
            {
                response["originSessionId"] = json!(session_id);
            }
            Ok(response)
        }
        // Ends of jobs and monitors that conversations are still owed, oldest
        // first, for a consumer settling what its events missed (ADR-0249 §7).
        // It asks again after the last one it got, until both lists are empty.
        "jobs.settlements" => {
            let jobs = sup
                .settlements(optional_field(params, "jobsAfter")?.as_ref())
                .map_err(|e| e.to_string())?;
            let monitors = match monitors() {
                Some(reg) => reg
                    .settlements(optional_field(params, "monitorsAfter")?.as_ref())
                    .map_err(|e| e.to_string())?,
                None => Vec::new(),
            };
            Ok(json!({ "jobs": jobs, "monitors": monitors }))
        }
        // Several consumers may hear one end (a window and a Host brain);
        // the first to claim it is the one that delivers (ADR-0249 §7).
        "jobs.claimDelivery" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or("missing id")?;
            let consumer = params
                .get("consumer")
                .and_then(Value::as_str)
                .filter(|consumer| !consumer.trim().is_empty())
                .ok_or("missing consumer")?;
            let claimed = match params.get("kind").and_then(Value::as_str) {
                Some("job") => sup.claim_delivery(id, consumer),
                Some("monitor") => require_monitors()?.claim_delivery(id, consumer),
                _ => return Err("kind must be \"job\" or \"monitor\"".into()),
            }
            .map_err(|e| e.to_string())?;
            Ok(json!({ "claimed": claimed }))
        }
        // The first executor of a conversation in a new agent process takes
        // back what the conversation left running when the previous one ended.
        "jobs.return" => {
            let JobOwner::Session { session_id } = owner_from(params)? else {
                return Err("only a session gets jobs back".into());
            };
            let jobs = sup
                .return_jobs(&str_field(params, "conversationId")?, &session_id)
                .await
                .map_err(|e| e.to_string())?;
            Ok(json!({ "jobs": jobs }))
        }
        // From the supervisor of the agent process, once that has ended.
        "jobs.ownersEnded" => {
            sup.limit_session_jobs();
            Ok(Value::Null)
        }
        "jobs.killOwnedBy" => {
            let owner = owner_from(params)?;
            let ids = match (&owner, params.get("includeOrigin").and_then(Value::as_bool)) {
                (JobOwner::Session { session_id }, Some(true)) => {
                    sup.kill_origin_session(session_id).await
                }
                _ => sup.kill_owned_by(&owner).await,
            }
            .map_err(|e| e.to_string())?;
            Ok(json!({ "killed": ids }))
        }
        // --- monitors ------------------------------------------------------
        // Registration and waiting are SEPARATE calls on purpose: that is what
        // lets the sidecar block for a while and then stop blocking without
        // losing the watch, which is the whole blocking→async degradation.
        "monitors.register" => {
            let reg = require_monitors()?;
            let condition: MonitorCondition =
                serde_json::from_value(params.get("condition").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("invalid condition: {e}"))?;
            let owner = owner_from(params)?;
            let expires_at_ms = params.get("expiresAtMs").and_then(|v| v.as_i64());
            let label = params
                .get("label")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let delivery = optional_field::<MonitorDelivery>(params, "delivery")?;
            // The conversation it reports into, not its owner (a tool
            // session's executor id).
            if delivery
                .as_ref()
                .is_some_and(|delivery| delivery.session_id.trim().is_empty())
            {
                return Err("a monitor's delivery must name the session it reports into".into());
            }
            let start_key = optional_field::<String>(params, "startKey")?;
            let rec = reg
                .register_keyed(condition, owner, expires_at_ms, label, delivery, start_key)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        "monitors.wait" => {
            let reg = require_monitors()?;
            let id = str_field(params, "monitorId")?;
            // Bounded host-side so one caller cannot pin a worker forever.
            let wait_ms = u64_field(params, "waitMs", 0).min(60_000);
            // `inline`: the agent's own blocking `Monitor` call. What it
            // returns settled is its result, never delivered a second time.
            let wait = Duration::from_millis(wait_ms);
            let rec = if params.get("inline").and_then(Value::as_bool) == Some(true) {
                reg.wait_inline(&id, wait).await
            } else {
                reg.wait(&id, wait).await
            }
            .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        // The agent process got what an `inline` wait was answered with.
        "monitors.confirm" => {
            require_monitors()?
                .confirm_answer(&str_field(params, "monitorId")?)
                .map_err(|e| e.to_string())?;
            Ok(json!({}))
        }
        "monitors.cancel" => {
            let reg = require_monitors()?;
            let id = str_field(params, "monitorId")?;
            let requester = match params.get("requester") {
                Some(Value::Null) | None => None,
                Some(v) => Some(
                    serde_json::from_value::<JobOwner>(v.clone())
                        .map_err(|e| format!("invalid requester: {e}"))?,
                ),
            };
            let rec = reg
                .cancel_with_receipt(&id, requester.as_ref())
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        "monitors.list" => {
            let reg = require_monitors()?;
            let owner = match params.get("owner") {
                Some(Value::Null) | None => None,
                Some(_) => Some(owner_from(params)?),
            };
            let rows = reg.list(owner.as_ref()).map_err(|e| e.to_string())?;
            Ok(json!({ "monitors": rows }))
        }
        // Called by the renderer/scheduler when a background subagent settles
        // or a scheduled task's run finishes — the linkage that lets an agent
        // wait on work it did not start.
        "monitors.signalUpstream" => {
            let reg = require_monitors()?;
            let source = str_field(params, "source")?;
            let id = str_field(params, "id")?;
            Ok(json!({ "fired": reg.signal_upstream(&source, &id) }))
        }
        other => Err(format!("unknown host_rpc method `{other}`")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_persistent_process_is_no_background_job() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let process = JobOwner::PersistentProcess {
            instance_id: "i1".into(),
        };
        for (id, owner) in [("server", process.clone()), ("build", JobOwner::App)] {
            store
                .insert(&crate::types::JobRecord {
                    id: id.into(),
                    command: "serve".into(),
                    cwd: "/tmp".into(),
                    owner,
                    status: crate::types::JobStatus::Exited,
                    exit_code: Some(0),
                    pid: None,
                    started_at_ms: 1,
                    ended_at_ms: Some(2),
                    total_output_bytes: 0,
                    dropped_output_bytes: 0,
                    label: None,
                })
                .unwrap();
        }
        let sup = JobSupervisor::new(store, dir.path().join("logs"));
        let list = dispatch_with_supervisor(&sup, "jobs.list", &json!({ "owner": null }))
            .await
            .unwrap();
        assert_eq!(list["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(list["jobs"][0]["id"], "build");
        for method in ["jobs.spawn", "jobs.list", "jobs.killOwnedBy"] {
            let owned = json!({
                "command": "serve", "program": "/bin/sh", "args": [], "cwd": dir.path(),
                "env": {}, "owner": process,
            });
            let refused = dispatch_with_supervisor(&sup, method, &owned).await;
            assert!(
                refused.unwrap_err().contains("no background job"),
                "{method}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_end_of_the_host_names_what_may_still_run() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let sup = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let processes = PersistentProcesses::new(Arc::clone(&sup), Arc::clone(&store)).unwrap();
        let end = || shutdown_of(None, Some(Arc::clone(&processes)), Some(Arc::clone(&sup)));
        assert_eq!(end().await, Ok(Vec::new()));

        // A process of which only the pid is known, and that pid is taken.
        let mut left = crate::persistent::store::tests::record("i1", "/tmp");
        left.state = crate::persistent::ProcessState::Failed;
        left.reason = Some(crate::persistent::ProcessReason::StopUnconfirmed);
        store.save_process(&left).unwrap();
        let processes = PersistentProcesses::new(Arc::clone(&sup), store).unwrap();
        let end = shutdown_of(None, Some(processes), Some(sup)).await;
        assert!(end.unwrap_err().contains("Web may still run"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_the_first_kill_request_can_claim_a_scheduled_stop() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let job = dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": "sleep 30", "program": "/bin/sleep", "args": ["30"],
                "cwd": dir.path(), "env": {},
                "owner": { "kind": "scheduledTask", "taskId": "scheduled-test" }
            }),
        )
        .await
        .unwrap();
        let params = json!({ "jobId": job["id"] });
        let (first, second) = tokio::join!(
            dispatch_with_supervisor(&sup, "jobs.kill", &params),
            dispatch_with_supervisor(&sup, "jobs.kill", &params)
        );
        let results = [first.unwrap(), second.unwrap()];
        assert!(results
            .iter()
            .all(|rec| rec["id"] == job["id"] && rec["status"] == "killed"));
        assert_eq!(
            results
                .iter()
                .filter(|rec| rec["stopInitiated"] == true)
                .count(),
            1
        );
        assert_eq!(
            results
                .iter()
                .filter(|rec| rec["stopInitiated"] == false)
                .count(),
            1
        );
        let repeated = dispatch_with_supervisor(&sup, "jobs.kill", &params)
            .await
            .unwrap();
        assert_eq!(repeated["status"], "killed");
        assert_eq!(repeated["stopInitiated"], false);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_lifecycle_list_answers_while_origin_proof_is_unconfirmed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let sup = JobSupervisor::new(store.clone(), dir.path().join("logs"));
        let spawn = |command: &str| {
            json!({
                "command": command, "program": "/bin/sh", "args": ["-c", command],
                "cwd": dir.path(), "env": { "PATH": "/usr/bin:/bin" }, "owner": { "kind": "app" },
                "origin": { "sessionId": "uncertain", "childRunId": "child", "dispatchEpoch": 1 }
            })
        };
        dispatch_with_supervisor(&sup, "jobs.spawn", &spawn("exec sleep 60"))
            .await
            .unwrap();
        // A lost journal write makes this origin's proof unconfirmed for good.
        store.fail_next_insert();
        assert!(dispatch_with_supervisor(&sup, "jobs.spawn", &spawn("true"))
            .await
            .is_err());
        let scope = json!({ "owner": { "kind": "session", "sessionId": "uncertain" }, "includeOrigin": true });
        assert!(dispatch_with_supervisor(&sup, "jobs.list", &scope)
            .await
            .is_err());
        let mut lifecycle = scope.clone();
        lifecycle["lifecycle"] = json!(true);
        let list = dispatch_with_supervisor(&sup, "jobs.list", &lifecycle)
            .await
            .unwrap();
        assert_eq!(list["originSessionId"], "uncertain");
        assert_eq!(list["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(list["jobs"][0]["status"], "running");
        // Leader rows only: no group verdict rides along.
        assert!(list["jobs"][0].get("processGroupRunning").is_none());
        assert!(sup.kill_origin_session("uncertain").await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_origin_list_reports_live_group_after_shell_exits() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let command = "sleep 60 </dev/null >/dev/null 2>&1 & exit 0";
        dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": command, "program": "/bin/sh", "args": ["-c", command],
                "cwd": dir.path(), "env": { "PATH": "/usr/bin:/bin" }, "owner": { "kind": "app" },
                "origin": { "sessionId": "origin", "childRunId": "child", "dispatchEpoch": 1 }
            }),
        )
        .await
        .unwrap();
        let scope =
            json!({ "owner": { "kind": "session", "sessionId": "origin" }, "includeOrigin": true });
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            let list = dispatch_with_supervisor(&sup, "jobs.list", &scope)
                .await
                .unwrap();
            if list["jobs"][0]["status"] == "exited" {
                assert_eq!(list["jobs"][0]["processGroupRunning"], true);
                break;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        dispatch_with_supervisor(&sup, "jobs.killOwnedBy", &scope)
            .await
            .unwrap();
        let list = dispatch_with_supervisor(&sup, "jobs.list", &scope)
            .await
            .unwrap();
        assert_eq!(list["jobs"][0]["processGroupRunning"], false);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_carries_its_key_and_its_limit() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let request = json!({
            "command": "sleep 60", "program": "/bin/sleep", "args": ["60"],
            "cwd": dir.path(), "env": {},
            "owner": { "kind": "scheduledTask", "taskId": "nightly" },
            "startKey": "slot", "maxRuntimeMs": 50,
        });
        let job = dispatch_with_supervisor(&sup, "jobs.spawn", &request)
            .await
            .unwrap();
        let again = dispatch_with_supervisor(&sup, "jobs.spawn", &request)
            .await
            .unwrap();
        assert_eq!(again["id"], job["id"]);
        let listed = || async {
            let list = dispatch_with_supervisor(&sup, "jobs.list", &json!({}))
                .await
                .unwrap();
            list["jobs"].as_array().unwrap().clone()
        };
        let running = listed().await;
        assert_eq!(running.len(), 1);
        assert!(running[0].get("stoppedBy").is_none());
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        sup.enforce_deadlines(crate::types::now_ms()).await;
        let ended = listed().await;
        assert_eq!(ended[0]["status"], "killed");
        assert_eq!(ended[0]["stoppedBy"], "expired");

        let person = json!({
            "command": "sleep 60", "program": "/bin/sleep", "args": ["60"],
            "cwd": dir.path(), "env": {},
            "owner": { "kind": "scheduledTask", "taskId": "nightly" },
            "startKey": "next slot", "maxRuntimeMs": 60_000,
        });
        let next = dispatch_with_supervisor(&sup, "jobs.spawn", &person)
            .await
            .unwrap();
        dispatch_with_supervisor(&sup, "jobs.kill", &json!({ "jobId": next["id"] }))
            .await
            .unwrap();
        let by_person = listed().await;
        let by_person = by_person
            .iter()
            .find(|row| row["id"] == next["id"])
            .unwrap();
        assert_eq!(by_person["status"], "killed");
        assert!(by_person.get("stoppedBy").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_detached_job_says_when_it_ends_and_an_agent_cannot_change_that() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let spawn = |owner: Value| {
            json!({
                "command": "sleep 60", "program": "/bin/sleep", "args": ["60"],
                "cwd": dir.path(), "env": {}, "owner": owner,
            })
        };
        let detached = dispatch_with_supervisor(&sup, "jobs.spawn", &spawn(json!({"kind": "app"})))
            .await
            .unwrap();
        let held = json!({ "kind": "session", "sessionId": "s1" });
        dispatch_with_supervisor(&sup, "jobs.spawn", &spawn(held))
            .await
            .unwrap();
        let list = dispatch_with_supervisor(&sup, "jobs.list", &json!({}))
            .await
            .unwrap();
        let expires: Vec<_> = list["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|job| Some((job["id"].clone(), job.get("expiresAtMs")?.as_i64()?)))
            .collect();
        let day = 24 * 60 * 60 * 1000;
        let due = detached["startedAtMs"].as_i64().unwrap() + day;
        assert_eq!(expires, [(detached["id"].clone(), due)]);

        let named = json!({ "jobId": detached["id"] });
        for method in ["jobs.extend", "background_job_extend"] {
            let refused = dispatch_with_supervisor(&sup, method, &named).await;
            assert!(refused.unwrap_err().contains("unknown host_rpc method"));
        }
        assert_eq!(sup.deadlines().unwrap().into_values().max(), Some(due));
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn detached_rpc_jobs_keep_origin_scope_through_kill_and_authoritative_read() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let spawned = dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": "sleep 60", "program": "/bin/sh", "args": ["-c", "sleep 60"],
                "cwd": dir.path(), "env": { "PATH": "/usr/bin:/bin" }, "owner": { "kind": "app" },
                "origin": { "sessionId": "origin", "childRunId": "child", "dispatchEpoch": 5 }
            }),
        )
        .await
        .unwrap();
        let owned = json!({ "owner": { "kind": "session", "sessionId": "origin" } });
        assert_eq!(
            dispatch_with_supervisor(&sup, "jobs.list", &owned)
                .await
                .unwrap(),
            json!({ "jobs": [] })
        );
        let origin =
            json!({ "owner": { "kind": "session", "sessionId": "origin" }, "includeOrigin": true });
        // Ordinary session disposal must leave an app-owned detached job alive.
        assert_eq!(
            dispatch_with_supervisor(&sup, "jobs.killOwnedBy", &owned)
                .await
                .unwrap(),
            json!({ "killed": [] })
        );
        let live = dispatch_with_supervisor(&sup, "jobs.list", &origin)
            .await
            .unwrap();
        assert_eq!(live["originSessionId"], "origin");
        assert_eq!(live["jobs"][0]["id"], spawned["id"]);
        assert_eq!(live["jobs"][0]["status"], "running");
        dispatch_with_supervisor(&sup, "jobs.killOwnedBy", &origin)
            .await
            .unwrap();
        for _ in 0..200 {
            let read = dispatch_with_supervisor(&sup, "jobs.list", &origin)
                .await
                .unwrap();
            if read["jobs"][0]["status"] != "running" {
                assert_eq!(read["jobs"][0]["status"], "killed");
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("origin process did not stop");
    }

    /// The sidecar's spawn carries the delivery contract, naming the chat
    /// session (its tool session owns the job as an executor); settlements
    /// list the ended job under that chat session (ADR-0249 §7).
    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_spawn_with_delivery_is_listed_by_settlements_once_ended() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let spawned = dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": "echo hi", "program": "/bin/sh", "args": ["-c", "echo hi"],
                "cwd": dir.path(), "env": { "PATH": "/usr/bin:/bin" },
                "owner": { "kind": "session", "sessionId": "executor-1" },
                "origin": { "sessionId": "executor-1" },
                "delivery": { "sessionId": "s1", "runId": "execution:agent:r1", "notify": "on_exit" }
            }),
        )
        .await
        .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let settled = dispatch_with_supervisor(&sup, "jobs.settlements", &json!({}))
                .await
                .unwrap();
            if let Some(job) = settled["jobs"].as_array().and_then(|jobs| jobs.first()) {
                assert_eq!(job["jobId"], spawned["id"]);
                assert_eq!(job["delivery"]["runId"], "execution:agent:r1");
                assert!(job["outputTail"].as_str().unwrap_or("").contains("hi"));
                assert_eq!(settled["monitors"], json!([]));
                let after = json!({ "atMs": job["endedAtMs"], "id": job["jobId"] });
                let next = dispatch_with_supervisor(
                    &sup,
                    "jobs.settlements",
                    &json!({ "jobsAfter": after }),
                )
                .await
                .unwrap();
                assert_eq!(next["jobs"], json!([]));
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "job never settled");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// A job that `executor` started for conversation `conversation`.
    async fn spawn_for(sup: &JobSupervisor, dir: &Path, executor: &str, child: bool) -> Value {
        let mut origin = json!({ "sessionId": executor });
        if child {
            origin["childRunId"] = json!("run-1");
            origin["dispatchEpoch"] = json!(1);
        }
        dispatch_with_supervisor(
            sup,
            "jobs.spawn",
            &json!({
                "command": "sleep 30", "program": "/bin/sh", "args": ["-c", "echo hi; exec sleep 30"],
                "cwd": dir, "env": { "PATH": "/usr/bin:/bin" },
                "owner": { "kind": "session", "sessionId": executor },
                "origin": origin,
                "delivery": { "sessionId": "chat" }
            }),
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn jobs_go_on_without_their_agent_process_and_return_to_the_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let job = spawn_for(&sup, dir.path(), "old", false).await;
        let of_child = spawn_for(&sup, dir.path(), "child", true).await;
        let owner = |id: &str| json!({ "owner": { "kind": "session", "sessionId": id } });
        let listed = |params: Value| {
            let sup = &sup;
            async move {
                let list = dispatch_with_supervisor(sup, "jobs.list", &params)
                    .await
                    .unwrap();
                list["jobs"].as_array().unwrap().clone()
            }
        };
        assert!(listed(owner("old")).await[0].get("expiresAtMs").is_none());

        dispatch_with_supervisor(&sup, "jobs.ownersEnded", &Value::Null)
            .await
            .unwrap();
        let left = listed(owner("old")).await;
        assert_eq!(left[0]["status"], "running");
        assert_eq!(
            left[0]["expiresAtMs"].as_i64().unwrap() - job["startedAtMs"].as_i64().unwrap(),
            24 * 60 * 60 * 1000
        );

        let mut request = owner("new");
        request["conversationId"] = json!("another");
        let returned = dispatch_with_supervisor(&sup, "jobs.return", &request)
            .await
            .unwrap();
        assert_eq!(returned["jobs"], json!([]), "not its conversation");
        request["conversationId"] = json!("chat");
        let returned = dispatch_with_supervisor(&sup, "jobs.return", &request)
            .await
            .unwrap();
        // The child run's job ends with that run (ADR-0244).
        assert_eq!(returned["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(returned["jobs"][0]["id"], job["id"]);

        assert!(listed(owner("old")).await.is_empty());
        let mut with_origin = owner("new");
        with_origin["includeOrigin"] = json!(true);
        for params in [owner("new"), with_origin] {
            let own = listed(params).await;
            assert_eq!(own.len(), 1);
            assert_eq!(own[0]["id"], job["id"]);
            assert_eq!(own[0]["processGroupRunning"], true);
            assert!(own[0].get("expiresAtMs").is_none(), "limited no more");
        }
        let read = json!({ "jobId": job["id"], "waitMs": 5_000 });
        let output = dispatch_with_supervisor(&sup, "jobs.wait", &read)
            .await
            .unwrap();
        assert_eq!(output["data"], "hi\n");
        let kill = |executor: &str| json!({ "jobId": job["id"], "requester": { "kind": "session", "sessionId": executor } });
        assert!(dispatch_with_supervisor(&sup, "jobs.kill", &kill("old"))
            .await
            .is_err());
        dispatch_with_supervisor(&sup, "jobs.kill", &kill("new"))
            .await
            .unwrap();
        // The stop is proven for the executor that owns the job now.
        dispatch_with_supervisor(&sup, "jobs.killOwnedBy", &owner("new"))
            .await
            .unwrap();
        assert_eq!(listed(owner("child")).await[0]["id"], of_child["id"]);
        sup.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn a_closed_conversation_leaves_no_job_unless_it_returned() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let running = || sup.running_count();
        let grace = Duration::from_millis(300);
        spawn_for(&sup, dir.path(), "old", false).await;
        spawn_for(&sup, dir.path(), "child", true).await;

        let (_, ()) = tokio::join!(sup.stop_left_running("chat", grace), async {
            tokio::time::sleep(grace / 3).await;
            assert_eq!(running(), 2, "stopped before its time");
            sup.return_jobs("chat", "new").await.unwrap();
        });
        assert_eq!(running(), 2, "the job of a conversation that goes on");

        sup.stop_left_running("another", Duration::ZERO).await;
        assert_eq!(running(), 2);
        sup.stop_left_running("chat", Duration::ZERO).await;
        assert_eq!(running(), 1, "only the job of the child run is left");
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_claim_hands_an_ended_jobs_delivery_to_the_first_consumer_only() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let spawned = dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": "echo hi", "program": "/bin/sh", "args": ["-c", "echo hi"],
                "cwd": dir.path(), "env": { "PATH": "/usr/bin:/bin" },
                "owner": { "kind": "session", "sessionId": "executor-1" },
                "delivery": { "sessionId": "s1" }
            }),
        )
        .await
        .unwrap();
        let id = spawned["id"].as_str().unwrap().to_string();
        let claim = |consumer: &'static str| {
            let id = id.clone();
            let sup = &sup;
            async move {
                dispatch_with_supervisor(
                    sup,
                    "jobs.claimDelivery",
                    &json!({ "kind": "job", "id": id, "consumer": consumer }),
                )
                .await
                .unwrap()["claimed"]
                    .as_bool()
                    .unwrap()
            }
        };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        // A running job's end is not there to claim yet.
        while !claim("window-a").await {
            assert!(tokio::time::Instant::now() < deadline, "job never ended");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            !claim("brain").await,
            "a second consumer must not deliver it too"
        );
        assert!(
            claim("window-a").await,
            "the claimant may retry its own delivery"
        );
        let settled = dispatch_with_supervisor(&sup, "jobs.settlements", &json!({}))
            .await
            .unwrap();
        assert_eq!(settled["jobs"], json!([]), "nobody is owed it any more");
        let err = dispatch_with_supervisor(
            &sup,
            "jobs.claimDelivery",
            &json!({ "kind": "shell", "id": id, "consumer": "brain" }),
        )
        .await
        .unwrap_err();
        assert!(err.contains("kind"), "got {err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_spawn_rejects_a_malformed_delivery_instead_of_dropping_it() {
        let dir = tempfile::tempdir().unwrap();
        let sup = JobSupervisor::new(
            Arc::new(JobStore::new_in_memory().unwrap()),
            dir.path().join("logs"),
        );
        let err = dispatch_with_supervisor(
            &sup,
            "jobs.spawn",
            &json!({
                "command": "true", "program": "/bin/sh", "args": ["-c", "true"],
                "cwd": dir.path(), "owner": { "kind": "session", "sessionId": "s1" },
                "delivery": { "sessionId": "s1", "notify": "sometimes" }
            }),
        )
        .await
        .unwrap_err();
        assert!(err.contains("invalid delivery"), "got {err}");
    }

    #[test]
    fn str_field_reports_the_missing_key_by_name() {
        let params = json!({});
        let err = str_field(&params, "jobId").unwrap_err();
        assert!(err.contains("jobId"), "got {err}");
    }

    #[test]
    fn str_field_reads_a_present_value() {
        assert_eq!(str_field(&json!({ "jobId": "j1" }), "jobId").unwrap(), "j1");
    }

    #[test]
    fn u64_field_falls_back_to_the_default_for_missing_or_wrong_types() {
        let params = json!({ "a": 7, "b": "not-a-number" });
        assert_eq!(u64_field(&params, "a", 1), 7);
        assert_eq!(u64_field(&params, "b", 1), 1);
        assert_eq!(u64_field(&params, "missing", 42), 42);
    }

    #[test]
    fn owner_parses_each_tagged_variant() {
        let s = owner_from(&json!({ "owner": { "kind": "session", "sessionId": "s1" } })).unwrap();
        assert_eq!(
            s,
            JobOwner::Session {
                session_id: "s1".into()
            }
        );
        let a = owner_from(&json!({ "owner": { "kind": "app" } })).unwrap();
        assert_eq!(a, JobOwner::App);
    }

    #[test]
    fn owner_rejects_an_unknown_kind_instead_of_defaulting() {
        // Silently defaulting to `App` would quietly widen a job's lifetime
        // past what the caller asked for.
        assert!(owner_from(&json!({ "owner": { "kind": "nonsense" } })).is_err());
        assert!(owner_from(&json!({})).is_err());
    }

    #[tokio::test]
    async fn an_unknown_method_is_rejected_by_name() {
        // Runs before any `install`, so it also pins the not-available path.
        let err = dispatch_host_rpc("jobs.teleport", &json!({}))
            .await
            .unwrap_err();
        assert!(
            err.contains("not available") || err.contains("jobs.teleport"),
            "got {err}"
        );
    }
}
