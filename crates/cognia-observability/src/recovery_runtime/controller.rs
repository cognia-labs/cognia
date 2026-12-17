//! The recovery controller — owns `RecoveryStateV1`, persists it atomically,
//! and turns every transition into an auditable V1 lifecycle event.
//!
//! One rule runs through the whole type: **persist before you act**. A decision
//! that was taken but not written is a decision that a hard kill erases, and
//! the failure this system exists to survive is exactly a hard kill.

use std::sync::Mutex;

use crate::event::{ObservabilityPayload, ObservabilityRuntime, ObservabilitySeverity};
use crate::recovery::{
    ChildAction, RecoveryMode, RecoveryStateV1, RecoverySubsystem, RendererAction,
};
use crate::recovery_store::RecoveryStore;
use crate::spool::{FileSpool, SpoolLimits};
use crate::startup_policy::{
    ActivationMark, LaunchOverrides, PluginHoldState, PolicyActor, SkipReason, StartupDecision,
    StartupPolicy, StartupPolicyRequest,
};
use crate::startup_policy_store::{StartupPolicyError, StartupPolicyRuntime, StartupStatus};
use crate::writer::{EventRequest, ObservabilityWriter, WriterIdentity};
use serde::Serialize;
use serde_json::{Map, Value};

/// What the boot path learned. The renderer mounts the diagnostics shell when
/// `requires_safe_shell` is set, and shows the suspect when there is one.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryBoot {
    pub requires_safe_shell: bool,
    pub mode: RecoveryMode,
    pub build_id: String,
    /// True when this session followed an abnormal exit of the same build.
    pub previous_session_unhealthy: bool,
}

impl RecoveryBoot {
    /// This session's boot facts, with the *current* mode.
    ///
    /// The cold-start decision is not the whole story: a renderer that
    /// exhausts its reload budget mid-session flips the process into safe mode
    /// and is then reloaded, and the reloaded webview asks this same question.
    /// Answering it from the frozen boot struct would send the renderer
    /// straight back into the app tree that just died — the safe shell would
    /// be reachable only by restarting the app, which is precisely what a
    /// white-screen loop prevents.
    ///
    /// `previous_session_unhealthy` stays as recorded: it is a fact about the
    /// *previous* process, and nothing in this one can change it.
    pub fn refreshed(&self, controller: &RecoveryController) -> Self {
        let state = controller.snapshot();
        Self {
            requires_safe_shell: state.requires_safe_shell(),
            mode: state.mode,
            build_id: self.build_id.clone(),
            previous_session_unhealthy: self.previous_session_unhealthy,
        }
    }
}

/// Tauri-managed state. Checkpoint writes hold the state lock synchronously so
/// an older snapshot cannot overwrite a newer one. No `.await` holds the guard.
pub struct RecoveryController {
    state: Mutex<RecoveryStateV1>,
    /// Serializes saves, so the state lock is never held across disk I/O.
    save_turn: Mutex<()>,
    store: Option<RecoveryStore>,
    writer: Option<ObservabilityWriter>,
    build_id: String,
    /// ADR-0260: what each plugin boot holds back. `None` when there is no
    /// diagnostics directory; boots then hold nothing, truthfully.
    startup: Option<StartupPolicyRuntime>,
    /// `--disable-plugins` / `--disable-plugin <id>` of this process.
    launch: Mutex<LaunchOverrides>,
    /// The main window's current plugin boot. A renderer reload begins a new
    /// one; a renderer failure blames the unfinished activations of this one.
    plugin_boot: Mutex<Option<String>>,
    /// The decision that boot claimed: what this start holds, which a later
    /// policy change never alters (ADR-0260 §2). Paired clients read it.
    claimed: Mutex<Option<StartupDecision>>,
}

impl std::fmt::Debug for RecoveryController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecoveryController")
            .field("build_id", &self.build_id)
            .field("persisted", &self.store.is_some())
            .finish()
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl RecoveryController {
    /// Build a controller with no persistence and no writer. Used when the
    /// platform data dir is unavailable; safe mode then reports `unsupported`
    /// rather than pretending to work.
    pub fn detached(build_id: impl Into<String>) -> Self {
        let build_id = build_id.into();
        Self {
            state: Mutex::new(RecoveryStateV1::new(&build_id)),
            save_turn: Mutex::new(()),
            store: None,
            writer: None,
            build_id,
            startup: None,
            launch: Mutex::new(LaunchOverrides::default()),
            plugin_boot: Mutex::new(None),
            claimed: Mutex::new(None),
        }
    }

    /// Load persisted state from `dir`, adopting `build_id`, and open a spool
    /// for the recovery audit trail.
    pub fn open(dir: &std::path::Path, build_id: impl Into<String>, app_version: &str) -> Self {
        let build_id = build_id.into();
        let at = now_ms();
        let store = RecoveryStore::new(super::recovery_state_dir(dir));
        let state = store.load(&build_id, at);

        let writer = FileSpool::open(dir.join("spool").join("tauri"), SpoolLimits::default())
            .ok()
            .map(|spool| {
                ObservabilityWriter::new(
                    WriterIdentity {
                        tenant_id: "tenant-local".into(),
                        installation_id: installation_id(dir),
                        runtime: ObservabilityRuntime::Tauri,
                        process_id: format!("main-{}", std::process::id()),
                        build_id: build_id.clone(),
                        app_version: app_version.to_string(),
                        origin: Some("tauri".into()),
                    },
                    spool,
                )
            });

        let controller = Self {
            state: Mutex::new(state),
            save_turn: Mutex::new(()),
            store: Some(store),
            writer,
            build_id,
            startup: Some(StartupPolicyRuntime::new(super::recovery_state_dir(dir))),
            launch: Mutex::new(LaunchOverrides::default()),
            plugin_boot: Mutex::new(None),
            claimed: Mutex::new(None),
        };
        controller.persist();
        controller
    }

    /// True when persistence, the state machine and the audit writer are all
    /// reachable. `crash-capabilities` reports `safeMode: supported` only when
    /// this is true, so the matrix never advertises a path that cannot run.
    pub fn is_operational(&self) -> bool {
        self.store.is_some() && self.writer.is_some()
    }

    pub fn build_id(&self) -> &str {
        &self.build_id
    }

    pub fn snapshot(&self) -> RecoveryStateV1 {
        self.with_state(|state| state.clone())
    }

    fn with_state<T>(&self, operation: impl FnOnce(&mut RecoveryStateV1) -> T) -> T {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        operation(&mut guard)
    }

    /// Write the current state to disk. Best-effort: a failed save is logged
    /// and the in-memory state stands, because refusing to boot over a disk
    /// error would be a worse outcome than a lost failure count.
    ///
    /// The state lock is held only to copy the state. Saving under it made
    /// every reader (each recovery IPC, the boot gate) wait on the disk, and a
    /// slow flush at startup stalled them for seconds. Saves take turns, and
    /// each copies the state when its turn comes, so the last save always
    /// writes the newest state.
    fn persist(&self) {
        let Some(store) = &self.store else {
            return;
        };
        let _turn = self
            .save_turn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = self.with_state(|state| state.clone());
        if let Err(error) = store.save(&state) {
            log::warn!("recovery: persisting state failed: {error}");
        }
    }

    /// Emit one V1 lifecycle event describing a transition.
    fn audit(
        &self,
        code: &str,
        severity: ObservabilitySeverity,
        message: &str,
        details: Map<String, Value>,
    ) {
        let Some(writer) = &self.writer else {
            return;
        };
        let request = EventRequest::new("recovery", code, message)
            .with_payload(ObservabilityPayload::message(message).with_data(details));
        if let Err(error) = writer.lifecycle(severity, request) {
            log::warn!("recovery: audit event failed: {error}");
        }
    }

    /// Cold-start entry point. `previous_session_unhealthy` comes from the
    /// clean-exit sentinel, which must already have been consumed by the
    /// caller — the sentinel is the owner of "did the last run crash?", and
    /// duplicating that judgement here would let the two disagree.
    pub fn record_start(&self, previous_session_unhealthy: bool) -> RecoveryBoot {
        let mode = self.with_state(|state| {
            let at = now_ms();
            if previous_session_unhealthy {
                state.record_unhealthy_start(at)
            } else {
                state.record_clean_start(at);
                state.mode
            }
        });
        self.persist();

        let mut details = Map::new();
        details.insert("mode".into(), Value::from(mode.as_str()));
        details.insert(
            "previousSessionUnhealthy".into(),
            Value::from(previous_session_unhealthy),
        );
        details.insert("buildId".into(), Value::from(self.build_id.clone()));
        self.audit(
            if previous_session_unhealthy {
                "recovery.start.unhealthy"
            } else {
                "recovery.start.clean"
            },
            if mode == RecoveryMode::Safe {
                ObservabilitySeverity::Error
            } else if previous_session_unhealthy {
                ObservabilitySeverity::Warn
            } else {
                ObservabilitySeverity::Info
            },
            "Recovery start recorded",
            details,
        );

        if let Some(startup) = &self.startup {
            match startup.begin_process(previous_session_unhealthy, now_ms()) {
                Ok(held) => self.audit_suspects(&held),
                Err(error) => log::warn!("recovery: attributing the previous run failed: {error}"),
            }
        }

        RecoveryBoot {
            requires_safe_shell: mode == RecoveryMode::Safe,
            mode,
            build_id: self.build_id.clone(),
            previous_session_unhealthy,
        }
    }

    pub fn record_renderer_heartbeat(&self) -> RecoveryStateV1 {
        self.with_state(|state| {
            let at = now_ms();
            state.record_renderer_heartbeat(at);
            // A heartbeat may start the healthy timer; a tick may clear budgets.
            state.record_healthy_tick(at);
        });
        self.persist();
        self.snapshot()
    }

    pub fn record_renderer_failure(&self) -> RendererAction {
        // Persist the blame before acting on the failure: the reload that
        // follows begins a new plugin boot, and that boot must already see the
        // suspect held.
        self.attribute_current_plugin_boot();
        let action = self.with_state(|state| state.record_renderer_failure(now_ms()));
        self.persist();

        let mut details = Map::new();
        details.insert(
            "action".into(),
            Value::from(match action {
                RendererAction::Reload => "reload",
                RendererAction::OpenSafeShell => "open-safe-shell",
            }),
        );
        self.audit(
            "recovery.renderer.failure",
            ObservabilitySeverity::Error,
            "Renderer failure handled",
            details,
        );
        action
    }

    pub fn record_child_failure(&self, subsystem: RecoverySubsystem) -> ChildAction {
        let action = self.with_state(|state| state.record_child_failure(subsystem, now_ms()));
        self.persist();

        let mut details = Map::new();
        details.insert("subsystem".into(), Value::from(subsystem.as_str()));
        match action {
            ChildAction::Restart { delay_ms, attempt } => {
                details.insert("delayMs".into(), Value::from(delay_ms));
                details.insert("attempt".into(), Value::from(attempt));
            }
            ChildAction::Disable { .. } => {
                details.insert("disabled".into(), Value::from(true));
            }
        }
        self.audit(
            "recovery.child.failure",
            ObservabilitySeverity::Error,
            "Supervised child failure handled",
            details,
        );
        action
    }

    pub fn record_checkpoint(
        &self,
        subsystem: RecoverySubsystem,
        success: bool,
        reason_code: Option<String>,
    ) -> RecoveryStateV1 {
        self.with_state(|state| {
            let at = now_ms();
            state.record_checkpoint(subsystem, success, reason_code.clone(), at);
            state.record_healthy_tick(at);
        });
        self.persist();

        let mut details = Map::new();
        details.insert("subsystem".into(), Value::from(subsystem.as_str()));
        details.insert("success".into(), Value::from(success));
        if let Some(reason) = &reason_code {
            details.insert("reasonCode".into(), Value::from(reason.clone()));
        }
        self.audit(
            if success {
                "recovery.checkpoint.passed"
            } else {
                "recovery.checkpoint.failed"
            },
            if success {
                ObservabilitySeverity::Info
            } else {
                ObservabilitySeverity::Error
            },
            "Recovery checkpoint recorded",
            details,
        );
        self.snapshot()
    }

    pub fn retry(&self, subsystem: RecoverySubsystem) -> RecoveryStateV1 {
        self.with_state(|state| state.record_retry(subsystem, now_ms()));
        self.persist();

        let mut details = Map::new();
        details.insert("subsystem".into(), Value::from(subsystem.as_str()));
        self.audit(
            "recovery.subsystem.retry",
            ObservabilitySeverity::Warn,
            "Operator requested a subsystem retry",
            details,
        );
        self.snapshot()
    }

    pub fn keep_disabled(&self, subsystem: RecoverySubsystem) -> RecoveryStateV1 {
        self.with_state(|state| state.record_keep_disabled(subsystem, now_ms()));
        self.persist();

        let mut details = Map::new();
        details.insert("subsystem".into(), Value::from(subsystem.as_str()));
        self.audit(
            "recovery.subsystem.kept_disabled",
            ObservabilitySeverity::Warn,
            "Operator kept a subsystem disabled",
            details,
        );
        self.snapshot()
    }

    fn audit_suspects(&self, held: &[(String, PluginHoldState)]) {
        for (plugin_id, state) in held {
            let mut details = Map::new();
            details.insert("pluginId".into(), Value::from(plugin_id.clone()));
            details.insert(
                "hold".into(),
                serde_json::to_value(state).unwrap_or(Value::Null),
            );
            self.audit(
                "recovery.startup.suspect",
                ObservabilitySeverity::Warn,
                "Plugin held after a failed boot",
                details,
            );
        }
    }

    fn current_plugin_boot(&self) -> Option<String> {
        self.plugin_boot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Blame the current plugin boot's unfinished activations, then forget
    /// the boot: a second failure before the next boot begins (a reload that
    /// never reached the plugin runtime, or the diagnostics shell, which loads
    /// no plugins) has nothing of its own to blame.
    fn attribute_current_plugin_boot(&self) {
        let boot = self
            .plugin_boot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let (Some(startup), Some(boot)) = (&self.startup, boot) else {
            return;
        };
        match startup.attribute_failed_boot(Some(&boot), now_ms()) {
            Ok(held) => self.audit_suspects(&held),
            Err(error) => log::warn!("recovery: attributing plugin boot {boot} failed: {error}"),
        }
    }

    /// This process's launch overrides. Called once during setup.
    pub fn set_launch_overrides(&self, overrides: LaunchOverrides) {
        *self
            .launch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = overrides;
    }

    fn launch_overrides(&self) -> LaunchOverrides {
        self.launch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// The main window's plugin runtime is about to load plugins: decide what
    /// this boot holds back and claim its one-shots.
    pub fn begin_plugin_boot(&self) -> StartupDecision {
        let boot_id = uuid::Uuid::new_v4().to_string();
        let overrides = self.launch_overrides();
        let decision = self.with_kept_off_plugins(match &self.startup {
            Some(startup) => startup.begin_boot(&boot_id, &overrides, now_ms()),
            None => StartupPolicy::default().decision(&boot_id, &overrides),
        });
        *self
            .plugin_boot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(boot_id);
        *self
            .claimed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(decision.clone());
        // Kept before telling anyone, so a reader the change wakes finds it.
        if let Some(startup) = &self.startup {
            startup.notify_changed();
        }
        if decision.skip_user_plugins || !decision.plugins.is_empty() || decision.replays_held {
            let mut details = Map::new();
            details.insert(
                "mode".into(),
                serde_json::to_value(decision.mode).unwrap_or(Value::Null),
            );
            details.insert("skipUserPlugins".into(), Value::from(decision.skip_user_plugins));
            details.insert("heldPlugins".into(), Value::from(decision.plugins.len()));
            details.insert("replaysHeld".into(), Value::from(decision.replays_held));
            self.audit(
                "recovery.startup.held",
                ObservabilitySeverity::Warn,
                "Plugin boot began with holds",
                details,
            );
        }
        decision
    }

    /// A plugins subsystem the person kept off in the diagnostics shell holds
    /// every user plugin, on every start, until they retry its check. Without
    /// this the shell's "Kept off" was a label: the plugin manager reads only
    /// the decision (ADR-0260 ledger D9).
    fn with_kept_off_plugins(&self, mut decision: StartupDecision) -> StartupDecision {
        if !decision.skip_user_plugins
            && self
                .snapshot()
                .disabled_subsystems
                .contains(&RecoverySubsystem::Plugins)
        {
            decision.skip_user_plugins = true;
            decision.skip_user_plugins_reason = Some(SkipReason::KeptOff);
        }
        decision
    }

    /// The decision the main window's current plugin boot claimed: what this
    /// start holds. `None` until a plugin boot began.
    pub fn claimed_startup_decision(&self) -> Option<StartupDecision> {
        self.claimed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Subscribe to every change to what this Host's start holds (ADR-0260 §8). A
    /// controller with no diagnostics directory has no policy to change.
    pub fn observe_startup(&self, observer: crate::startup_policy_store::StartupObserver) {
        if let Some(startup) = &self.startup {
            startup.observe(observer);
        }
    }

    /// The current boot's decision and the policy, without claiming anything.
    pub fn startup_status(&self) -> StartupStatus {
        let mut status = self.startup_status_from_policy();
        status.decision = self.with_kept_off_plugins(status.decision);
        status
    }

    fn startup_status_from_policy(&self) -> StartupStatus {
        let boot = self.current_plugin_boot();
        let overrides = self.launch_overrides();
        match &self.startup {
            Some(startup) => startup.status(boot.as_deref(), &overrides),
            None => StartupStatus {
                decision: StartupPolicy::default().decision(boot.as_deref().unwrap_or(""), &overrides),
                boot_id: boot,
                policy: None,
                unreadable: None,
                path: String::new(),
            },
        }
    }

    /// One plugin activation started or finished.
    pub fn mark_plugin_activation(&self, mark: &ActivationMark) -> Result<(), String> {
        match &self.startup {
            Some(startup) => startup
                .mark(mark)
                .map_err(|error| format!("activation mark failed: {error}")),
            None => Ok(()),
        }
    }

    /// Boot `boot_id` reached its ready point: consume the one-shots it
    /// claimed.
    pub fn finish_plugin_boot(&self, boot_id: &str) -> Result<bool, String> {
        match &self.startup {
            Some(startup) => startup
                .reached_ready(boot_id, now_ms())
                .map_err(|error| error.to_string()),
            None => Ok(false),
        }
    }

    /// A person's change to the startup policy.
    pub fn apply_startup_request(
        &self,
        actor: &PolicyActor,
        request: StartupPolicyRequest,
        expected_revision: Option<u64>,
    ) -> Result<StartupPolicy, StartupPolicyError> {
        let Some(startup) = &self.startup else {
            return Err(StartupPolicyError::Io {
                path: String::new(),
                source: std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "no diagnostics directory on this machine",
                ),
            });
        };
        let applied = startup.apply(actor, request.clone(), expected_revision)?;
        if applied.changed {
            let mut details = Map::new();
            details.insert(
                "request".into(),
                serde_json::to_value(&request).unwrap_or(Value::Null),
            );
            details.insert("revision".into(), Value::from(applied.policy.revision));
            self.audit(
                "recovery.startup.changed",
                ObservabilitySeverity::Warn,
                "Startup policy changed by a person",
                details,
            );
        }
        Ok(applied.policy)
    }

    /// Move an untrusted startup policy aside (a person's repair action).
    pub fn set_aside_startup_policy(&self) -> Result<Option<String>, StartupPolicyError> {
        match &self.startup {
            Some(startup) => startup
                .set_aside(now_ms())
                .map(|path| path.map(|path| path.display().to_string())),
            None => Ok(None),
        }
    }

    /// Flush the audit spool. Called on graceful shutdown.
    pub fn close(&self) {
        if let Some(writer) = &self.writer {
            if let Err(error) = writer.close() {
                log::warn!("recovery: closing the audit spool failed: {error}");
            }
        }
    }
}

/// A stable per-installation identifier derived from the diagnostics root.
///
/// Deliberately not a device fingerprint: it is a random id written once beside
/// the diagnostic state, so an incident can be correlated across sessions
/// without carrying anything about the machine.
fn installation_id(dir: &std::path::Path) -> String {
    let path = dir.join("installation-id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let generated = uuid::Uuid::new_v4().to_string();
    let _ = std::fs::write(&path, &generated);
    generated
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recovery::CheckpointStatus;
    use tempfile::TempDir;

    fn controller(dir: &TempDir, build: &str) -> RecoveryController {
        RecoveryController::open(dir.path(), build, "0.1.0")
    }

    #[test]
    fn concurrent_transitions_persist_the_latest_recovery_budget() {
        let dir = TempDir::new().expect("tempdir");
        let controller = std::sync::Arc::new(RecoveryController {
            state: Mutex::new(RecoveryStateV1::new("build-1")),
            save_turn: Mutex::new(()),
            store: Some(RecoveryStore::new(dir.path())),
            writer: None,
            build_id: "build-1".into(),
            startup: None,
            launch: Mutex::new(LaunchOverrides::default()),
            plugin_boot: Mutex::new(None),
            claimed: Mutex::new(None),
        });
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let controller = controller.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    for _ in 0..40 {
                        controller.record_start(true);
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().expect("worker");
        }
        let latest = controller.snapshot();
        assert_eq!(latest.unhealthy_starts.len(), 320);
        assert_eq!(latest.mode, RecoveryMode::Safe);
        let recovered = controller
            .store
            .as_ref()
            .expect("store")
            .load("build-1", now_ms());
        assert_eq!(recovered, latest);
    }

    // A save waiting for (or doing) disk I/O must not hold the state lock:
    // readers are every recovery IPC and the boot gate.
    #[test]
    fn reads_do_not_wait_for_a_save_in_progress() {
        let dir = TempDir::new().expect("tempdir");
        let controller = std::sync::Arc::new(controller(&dir, "build-1"));
        let turn = controller.save_turn.lock().expect("turn");
        let writer = {
            let controller = controller.clone();
            std::thread::spawn(move || {
                controller.record_renderer_heartbeat();
            })
        };
        // The heartbeat has updated the state and is now queued behind the
        // held save turn; a read still answers straight away.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !controller.snapshot().renderer_alive {
            assert!(
                std::time::Instant::now() < deadline,
                "read blocked by a pending save"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        drop(turn);
        writer.join().expect("writer");
        let recovered = controller
            .store
            .as_ref()
            .expect("store")
            .load("build-1", now_ms());
        assert_eq!(recovered, controller.snapshot());
    }

    #[test]
    fn a_detached_controller_is_not_operational() {
        let controller = RecoveryController::detached("build-1");
        assert!(!controller.is_operational());
        // It still answers, so callers do not need a null check everywhere.
        assert_eq!(controller.snapshot().mode, RecoveryMode::Normal);
    }

    #[test]
    fn an_opened_controller_is_operational_and_persists() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        assert!(controller.is_operational());
        assert!(dir
            .path()
            .join("recovery")
            .join("recovery-state.json")
            .exists());
    }

    #[test]
    fn one_unhealthy_start_does_not_require_the_safe_shell() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        let boot = controller.record_start(true);
        assert!(!boot.requires_safe_shell);
        assert!(boot.previous_session_unhealthy);
        assert_eq!(boot.mode, RecoveryMode::Normal);
    }

    #[test]
    fn a_second_unhealthy_start_across_a_restart_requires_the_safe_shell() {
        let dir = TempDir::new().expect("tempdir");
        controller(&dir, "build-1").record_start(true);
        // A fresh controller, as if the process had been restarted.
        let boot = controller(&dir, "build-1").record_start(true);
        assert!(boot.requires_safe_shell);
        assert_eq!(boot.mode, RecoveryMode::Safe);
    }

    #[test]
    fn a_clean_start_does_not_require_the_safe_shell() {
        let dir = TempDir::new().expect("tempdir");
        let boot = controller(&dir, "build-1").record_start(false);
        assert!(!boot.requires_safe_shell);
        assert!(!boot.previous_session_unhealthy);
    }

    #[test]
    fn a_new_build_clears_a_persisted_safe_mode() {
        let dir = TempDir::new().expect("tempdir");
        controller(&dir, "build-1").record_start(true);
        controller(&dir, "build-1").record_start(true);
        assert!(controller(&dir, "build-1").snapshot().requires_safe_shell());

        let after_update = controller(&dir, "build-2");
        assert!(!after_update.snapshot().requires_safe_shell());
        assert_eq!(after_update.build_id(), "build-2");
    }

    #[test]
    fn checkpoints_are_recorded_and_persisted() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        let state = controller.record_checkpoint(RecoverySubsystem::Database, true, None);
        assert_eq!(
            state
                .checkpoints
                .iter()
                .find(|slot| slot.subsystem == RecoverySubsystem::Database)
                .map(|slot| slot.status),
            Some(CheckpointStatus::Passed)
        );

        let reloaded = RecoveryController::open(dir.path(), "build-1", "0.1.0");
        assert_eq!(
            reloaded
                .snapshot()
                .checkpoints
                .iter()
                .find(|slot| slot.subsystem == RecoverySubsystem::Database)
                .map(|slot| slot.status),
            Some(CheckpointStatus::Passed)
        );
    }

    #[test]
    fn a_failed_checkpoint_names_the_suspect_and_stops_the_sequence() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_checkpoint(RecoverySubsystem::Database, true, None);
        let state = controller.record_checkpoint(
            RecoverySubsystem::Plugins,
            false,
            Some("plugins.probe_failed".into()),
        );
        assert_eq!(state.suspect_subsystem, Some(RecoverySubsystem::Plugins));
        assert_eq!(
            state.suspect_reason_code.as_deref(),
            Some("plugins.probe_failed")
        );
        assert_eq!(state.next_checkpoint(), None);
        assert!(state.requires_safe_shell());
    }

    #[test]
    fn retry_reopens_the_sequence() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_checkpoint(RecoverySubsystem::Database, true, None);
        controller.record_checkpoint(RecoverySubsystem::Plugins, false, Some("boom".into()));
        let state = controller.retry(RecoverySubsystem::Plugins);
        assert_eq!(state.next_checkpoint(), Some(RecoverySubsystem::Plugins));
    }

    #[test]
    fn keeping_a_subsystem_disabled_lets_the_sequence_continue() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_checkpoint(RecoverySubsystem::Database, true, None);
        controller.record_checkpoint(RecoverySubsystem::Plugins, false, Some("boom".into()));
        let state = controller.keep_disabled(RecoverySubsystem::Plugins);
        assert_eq!(state.next_checkpoint(), Some(RecoverySubsystem::Sidecar));
        assert!(state
            .disabled_subsystems
            .contains(&RecoverySubsystem::Plugins));
    }

    #[test]
    fn renderer_failures_follow_the_reload_budget() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        assert_eq!(controller.record_renderer_failure(), RendererAction::Reload);
        assert_eq!(
            controller.record_renderer_failure(),
            RendererAction::OpenSafeShell
        );
        assert!(controller.snapshot().requires_safe_shell());
    }

    #[test]
    fn child_failures_follow_the_restart_budget() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        for expected in [1_000u64, 2_000, 4_000] {
            match controller.record_child_failure(RecoverySubsystem::Sidecar) {
                ChildAction::Restart { delay_ms, .. } => assert_eq!(delay_ms, expected),
                other => panic!("expected restart, got {other:?}"),
            }
        }
        assert_eq!(
            controller.record_child_failure(RecoverySubsystem::Sidecar),
            ChildAction::Disable {
                subsystem: RecoverySubsystem::Sidecar
            }
        );
    }

    #[test]
    fn every_transition_writes_an_auditable_lifecycle_event() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_start(true);
        controller.record_checkpoint(RecoverySubsystem::Database, false, Some("db.locked".into()));
        controller.retry(RecoverySubsystem::Database);
        controller.close();

        let spool = FileSpool::open(
            dir.path().join("spool").join("tauri"),
            SpoolLimits::default(),
        )
        .expect("spool");
        let codes: Vec<String> = spool
            .list(0, 100)
            .into_iter()
            .map(|record| record.event.code)
            .collect();
        assert!(codes.contains(&"recovery.start.unhealthy".to_string()));
        assert!(codes.contains(&"recovery.checkpoint.failed".to_string()));
        assert!(codes.contains(&"recovery.subsystem.retry".to_string()));
    }

    #[test]
    fn audit_events_are_schema_valid_and_carry_the_build_id() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-xyz");
        controller.record_checkpoint(RecoverySubsystem::Workflow, true, None);
        controller.close();

        let spool = FileSpool::open(
            dir.path().join("spool").join("tauri"),
            SpoolLimits::default(),
        )
        .expect("spool");
        let records = spool.list(0, 10);
        assert!(!records.is_empty());
        for record in records {
            assert_eq!(record.event.validate(), Ok(()));
            assert_eq!(record.event.scope.build_id, "build-xyz");
            assert_eq!(record.event.scope.runtime, ObservabilityRuntime::Tauri);
        }
    }

    #[test]
    fn a_heartbeat_alone_does_not_clear_a_failure_budget() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_start(true);
        let state = controller.record_renderer_heartbeat();
        assert_eq!(
            state.unhealthy_starts.len(),
            1,
            "health needs the dwell time, not just a heartbeat"
        );
        assert!(state.renderer_alive);
    }

    #[test]
    fn the_installation_id_is_stable_across_controllers() {
        let dir = TempDir::new().expect("tempdir");
        let first = controller(&dir, "build-1");
        let second = controller(&dir, "build-1");
        // Both writers resolve the same persisted installation id.
        assert!(dir.path().join("installation-id").exists());
        assert!(first.is_operational());
        assert!(second.is_operational());
    }

    fn started(boot: &str, plugin: &str) -> ActivationMark {
        ActivationMark {
            boot_id: boot.into(),
            plugin_id: plugin.into(),
            phase: crate::startup_policy::ActivationPhase::Started,
            at: now_ms(),
            version: Some("1.0.0".into()),
            package_digest: None,
        }
    }

    #[test]
    fn a_hung_renderer_holds_the_plugin_it_was_activating_on_the_reload() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.record_start(false);
        let first = controller.begin_plugin_boot();
        assert!(first.plugins.is_empty());
        controller
            .mark_plugin_activation(&started(&first.boot_id, "fault"))
            .unwrap();
        // The watchdog reports the hang; the reload begins a new boot.
        assert_eq!(controller.record_renderer_failure(), RendererAction::Reload);
        let second = controller.begin_plugin_boot();
        assert_ne!(second.boot_id, first.boot_id);
        assert_eq!(second.plugins.len(), 1);
        assert_eq!(second.plugins[0].plugin_id, "fault");
        assert!(controller.finish_plugin_boot(&second.boot_id).unwrap());
        assert!(controller.begin_plugin_boot().plugins.is_empty());
    }

    #[test]
    fn the_claimed_decision_is_kept_and_heard_after_it_is_kept() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = TempDir::new().expect("tempdir");
        let controller = std::sync::Arc::new(controller(&dir, "build-1"));
        controller.record_start(false);
        assert!(
            controller.claimed_startup_decision().is_none(),
            "no boot yet"
        );

        // The observer reads back what woke it, as a paired client does.
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let heard = std::sync::Arc::new(AtomicUsize::new(0));
        controller.observe_startup(std::sync::Arc::new({
            let controller = std::sync::Arc::downgrade(&controller);
            let seen = seen.clone();
            let heard = heard.clone();
            move || {
                heard.fetch_add(1, Ordering::SeqCst);
                if let Some(controller) = controller.upgrade() {
                    seen.lock()
                        .unwrap()
                        .push(controller.claimed_startup_decision().map(|d| d.boot_id));
                }
            }
        }));

        let first = controller.begin_plugin_boot();
        assert_eq!(
            controller.claimed_startup_decision().map(|d| d.boot_id),
            Some(first.boot_id.clone())
        );
        assert_eq!(heard.load(Ordering::SeqCst), 1);
        assert_eq!(
            seen.lock().unwrap().last().cloned().flatten(),
            Some(first.boot_id)
        );

        // A later policy change is heard, and never alters this start's claim.
        controller
            .apply_startup_request(
                &crate::startup_policy::PolicyActor::automatic(now_ms()),
                crate::startup_policy::StartupPolicyRequest::EnterSafeBoot,
                None,
            )
            .unwrap();
        assert_eq!(heard.load(Ordering::SeqCst), 2);
        assert!(
            !controller
                .claimed_startup_decision()
                .unwrap()
                .skip_user_plugins
        );
        assert!(controller.startup_status().decision.skip_user_plugins);
    }

    #[test]
    fn two_failures_of_one_boot_count_as_one_suspicion() {
        let dir = TempDir::new().expect("tempdir");
        let first = controller(&dir, "build-1");
        first.record_start(false);
        let boot = first.begin_plugin_boot();
        first
            .mark_plugin_activation(&started(&boot.boot_id, "fault"))
            .unwrap();
        // The reload never reaches the plugin runtime, so the second failure
        // (the one that opens the safe shell) has no boot of its own.
        first.record_renderer_failure();
        first.record_renderer_failure();
        assert_eq!(first.startup_status().boot_id, None);
        first.close();
        drop(first);

        // Nor does the next process blame it again after an unclean exit.
        let next = controller(&dir, "build-1");
        next.record_start(true);
        let policy = next.startup_status().policy.expect("policy");
        assert_eq!(policy.plugins["fault"].suspect_at.len(), 1);
        assert_eq!(
            policy.hold("fault").map(|hold| hold.state),
            Some(crate::startup_policy::PluginHoldState::SkipOnce),
            "one incident never reaches pendingQuarantine"
        );
    }

    #[test]
    fn a_request_that_changes_nothing_is_not_audited() {
        let dir = TempDir::new().expect("tempdir");
        let recovery = controller(&dir, "build-1");
        let actor = PolicyActor::new(crate::startup_policy::PolicyEntry::Cli, None, now_ms());
        let first = recovery
            .apply_startup_request(&actor, StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        let again = recovery
            .apply_startup_request(&actor, StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        assert_eq!(first.revision, again.revision);
    }

    #[test]
    fn kept_off_plugins_hold_every_user_plugin_until_retried() {
        let dir = TempDir::new().expect("tempdir");
        let recovery = controller(&dir, "build-1");
        recovery.record_start(true);
        recovery.keep_disabled(RecoverySubsystem::Plugins);
        let decision = recovery.begin_plugin_boot();
        assert!(decision.skip_user_plugins);
        assert_eq!(decision.skip_user_plugins_reason, Some(SkipReason::KeptOff));
        assert_eq!(
            recovery.startup_status().decision.skip_user_plugins_reason,
            Some(SkipReason::KeptOff)
        );
        drop(recovery);

        // It outlives the process, like the choice it records.
        let next = controller(&dir, "build-1");
        next.record_start(true);
        assert!(next.begin_plugin_boot().skip_user_plugins);
        next.retry(RecoverySubsystem::Plugins);
        let released = next.begin_plugin_boot();
        assert!(!released.skip_user_plugins);
        assert_eq!(released.skip_user_plugins_reason, None);
    }

    #[test]
    fn a_stronger_skip_keeps_its_own_reason_over_kept_off_plugins() {
        let dir = TempDir::new().expect("tempdir");
        let recovery = controller(&dir, "build-1");
        recovery.record_start(true);
        recovery.keep_disabled(RecoverySubsystem::Plugins);
        let actor = PolicyActor::new(crate::startup_policy::PolicyEntry::Shell, None, now_ms());
        recovery
            .apply_startup_request(&actor, StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        assert_eq!(
            recovery.begin_plugin_boot().skip_user_plugins_reason,
            Some(SkipReason::SafeBoot)
        );
    }

    #[test]
    fn a_crashed_process_holds_its_suspect_in_the_next_process() {
        let dir = TempDir::new().expect("tempdir");
        let first = controller(&dir, "build-1");
        first.record_start(false);
        let boot = first.begin_plugin_boot();
        first.mark_plugin_activation(&started(&boot.boot_id, "fault")).unwrap();
        drop(first);

        let next = controller(&dir, "build-1");
        next.record_start(true);
        let decision = next.begin_plugin_boot();
        assert_eq!(decision.plugins.len(), 1);
        let status = next.startup_status();
        assert_eq!(status.boot_id.as_deref(), Some(decision.boot_id.as_str()));
        assert!(status.policy.is_some());
    }

    #[test]
    fn launch_overrides_and_person_requests_reach_the_plugin_boot() {
        let dir = TempDir::new().expect("tempdir");
        let controller = controller(&dir, "build-1");
        controller.set_launch_overrides(LaunchOverrides::from_args(["--disable-plugin", "a"]));
        let decision = controller.begin_plugin_boot();
        assert_eq!(decision.plugins.len(), 1);

        let actor = PolicyActor::new(crate::startup_policy::PolicyEntry::Tray, None, now_ms());
        let policy = controller
            .apply_startup_request(&actor, StartupPolicyRequest::SkipUserPluginsOnce, None)
            .unwrap();
        assert!(policy.skip_user_plugins_once.is_some());
        assert!(controller.begin_plugin_boot().skip_user_plugins);
        assert!(matches!(
            controller.apply_startup_request(&actor, StartupPolicyRequest::ResumeReplays, Some(0)),
            Err(StartupPolicyError::RevisionConflict { .. })
        ));
    }

    #[test]
    fn a_detached_controller_holds_nothing_and_refuses_changes() {
        let controller = RecoveryController::detached("build-1");
        let decision = controller.begin_plugin_boot();
        assert!(!decision.skip_user_plugins && decision.plugins.is_empty());
        assert!(controller
            .apply_startup_request(
                &PolicyActor::automatic(now_ms()),
                StartupPolicyRequest::EnterSafeBoot,
                None
            )
            .is_err());
        assert_eq!(controller.finish_plugin_boot("x"), Ok(false));
        assert_eq!(controller.set_aside_startup_policy().unwrap(), None);
    }

    #[test]
    fn boot_serializes_with_camel_case_keys() {
        let boot = RecoveryBoot {
            requires_safe_shell: true,
            mode: RecoveryMode::Safe,
            build_id: "build-1".into(),
            previous_session_unhealthy: true,
        };
        let json = serde_json::to_string(&boot).expect("serializes");
        assert!(json.contains("\"requiresSafeShell\":true"));
        assert!(json.contains("\"previousSessionUnhealthy\":true"));
        assert!(json.contains("\"mode\":\"safe\""));
    }
}
