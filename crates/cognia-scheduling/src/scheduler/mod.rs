//! System Scheduler Module
//!
//! Provides cross-platform system-level task scheduling with support for:
//! - Windows Task Scheduler
//! - macOS launchd
//! - Linux systemd
//!
//! Features:
//! - Cron-style scheduling
//! - On-boot and on-logon triggers
//! - Risk assessment and confirmation
//! - Admin elevation handling

pub mod commands;
pub mod daemon;
pub mod error;
pub mod metadata_store;
pub mod service;
pub mod types;

#[cfg(any(target_os = "windows", test))]
pub mod windows;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(any(target_os = "linux", all(test, unix)))]
pub mod linux;

use chrono::{Duration as ChronoDuration, Utc};
use log::{debug, info, warn};
use once_cell::sync::OnceCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

pub use error::{Result, SchedulerError};
use metadata_store::SchedulerMetadataStore;
use service::RegistrationTarget;
pub use service::SystemScheduler;
pub use types::*;

pub use daemon::{AlarmDaemon, TaskDueEmitter};

/// AppHandle-bound `TaskDueEmitter` — wraps `tauri::Emitter::emit` so the alarm
/// daemon can fire `scheduler:task-due` events without holding a `&AppHandle`
/// (which doesn't satisfy the daemon's `'static` bound). Mirrors
/// `crate::workflow::AppHandleEmitter`.
/// Behind `tauri-host` (ADR-0196); the daemon itself only knows the trait.
#[cfg(feature = "tauri-host")]
pub struct AppHandleTaskDueEmitter {
    pub handle: tauri::AppHandle,
}

#[cfg(feature = "tauri-host")]
impl TaskDueEmitter for AppHandleTaskDueEmitter {
    fn emit(&self, event: TaskDueEvent) {
        if let Err(err) = tauri::Emitter::emit(&self.handle, "scheduler:task-due", event) {
            warn!("scheduler:task-due emit failed: {err}");
        }
    }
}

#[derive(Clone)]
#[allow(dead_code)]
enum PendingOperation {
    Create {
        input: CreateSystemTaskInput,
    },
    Update {
        task_id: SystemTaskId,
        revision: String,
        input: CreateSystemTaskInput,
    },
    Delete {
        task_id: SystemTaskId,
        revision: String,
    },
    Enable {
        task_id: SystemTaskId,
        revision: String,
    },
    RunNow {
        task_id: SystemTaskId,
        revision: String,
    },
}

#[derive(Clone)]
struct PendingConfirmationRecord {
    request: TaskConfirmationRequest,
    operation: PendingOperation,
}

/// Global scheduler state.
///
/// Both the platform scheduler and the SQLite metadata store are built
/// **lazily on first use**, not in `new()`. Construction is expensive and
/// used to run on the synchronous Tauri startup path: `create_platform_scheduler`
/// shells out to `schtasks.exe` / `launchctl` / `systemctl` to probe
/// availability + elevation, and the metadata store opens a SQLite file.
/// Nothing at app boot calls a `scheduler_*` command (the renderer's
/// scheduler UI is Dexie-backed), so deferring keeps that subprocess probe
/// and DB open off the startup critical path — they pay their cost on the
/// first system-scheduler command instead, on the blocking pool.
pub struct SchedulerState {
    scheduler: Arc<OnceCell<Arc<dyn SystemScheduler>>>,
    metadata_db_path: Option<PathBuf>,
    metadata_store: Arc<OnceCell<Option<SchedulerMetadataStore>>>,
    mutations: tokio::sync::Mutex<()>,
    /// Pending confirmations keyed by confirmation_id
    pending_confirmations: tokio::sync::Mutex<HashMap<String, PendingConfirmationRecord>>,
    /// In-process alarm daemon driving headless timing for the app scheduler.
    /// Installed (built + spawned) in the Tauri `setup` closure once an
    /// AppHandle exists; `None` in web mode or before install.
    alarm: OnceCell<AlarmDaemon>,
}

impl SchedulerState {
    /// Create a new scheduler state. Cheap by design — the platform probe and
    /// metadata-store open are deferred to first access (see the type docs).
    pub fn new(metadata_db_path: Option<PathBuf>) -> Self {
        Self {
            scheduler: Default::default(),
            metadata_db_path,
            metadata_store: Default::default(),
            mutations: tokio::sync::Mutex::new(()),
            pending_confirmations: tokio::sync::Mutex::new(HashMap::new()),
            alarm: OnceCell::new(),
        }
    }

    /// Build + spawn the in-process alarm daemon with the given emitter and
    /// store it for `arm`/`disarm` access. Idempotent — a second call is
    /// ignored. Called from the Tauri `setup` closure (see `lib.rs`).
    pub fn install_alarm(&self, emitter: Arc<dyn TaskDueEmitter>) {
        let daemon = AlarmDaemon::new(emitter);
        if self.alarm.set(daemon.clone()).is_ok() {
            daemon.spawn();
        }
    }

    /// The installed alarm daemon, if any. `None` in web mode / before install.
    pub fn alarm(&self) -> Option<&AlarmDaemon> {
        self.alarm.get()
    }

    /// Test-only: install the alarm daemon WITHOUT spawning its run loop. The
    /// production `install_alarm` spawns an infinite loop on Tauri's global
    /// runtime, which would keep the test binary alive at exit. The loop itself
    /// is covered by `daemon::tests` via `tokio::spawn`; here we only need the
    /// cell wiring so `arm`/`disarm` are observable.
    #[cfg(test)]
    pub fn install_alarm_no_spawn(&self, emitter: Arc<dyn TaskDueEmitter>) {
        let _ = self.alarm.set(AlarmDaemon::new(emitter));
    }

    fn open_scheduler() -> Arc<dyn SystemScheduler> {
        let scheduler = Self::create_platform_scheduler();
        let capabilities = scheduler.capabilities();
        info!(
            "Scheduler state initialized: os={}, backend={}",
            capabilities.os, capabilities.backend
        );
        scheduler
    }

    fn scheduler(&self) -> &Arc<dyn SystemScheduler> {
        self.scheduler.get_or_init(Self::open_scheduler)
    }

    async fn platform(&self) -> Result<Arc<dyn SystemScheduler>> {
        if let Some(platform) = self.scheduler.get() {
            return Ok(platform.clone());
        }
        let cell = self.scheduler.clone();
        service::blocking(move || Ok(cell.get_or_init(Self::open_scheduler).clone())).await
    }

    fn open_metadata(path: Option<PathBuf>) -> Option<SchedulerMetadataStore> {
        match SchedulerMetadataStore::new(path?) {
            Ok(store) => Some(store),
            Err(error) => {
                warn!("Failed to initialize scheduler metadata store: {}", error);
                None
            }
        }
    }

    #[cfg(test)]
    fn metadata(&self) -> Option<&SchedulerMetadataStore> {
        self.metadata_store
            .get_or_init(|| Self::open_metadata(self.metadata_db_path.clone()))
            .as_ref()
    }

    async fn with_metadata<T: Send + 'static>(
        &self,
        operation: impl FnOnce(Option<&SchedulerMetadataStore>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let cell = self.metadata_store.clone();
        let path = self.metadata_db_path.clone();
        service::blocking(move || {
            operation(cell.get_or_init(|| Self::open_metadata(path)).as_ref())
        })
        .await
    }

    /// Create the appropriate scheduler for the current platform
    #[cfg(target_os = "windows")]
    fn create_platform_scheduler() -> Arc<dyn SystemScheduler> {
        Arc::new(windows::WindowsScheduler::new())
    }

    #[cfg(target_os = "macos")]
    fn create_platform_scheduler() -> Arc<dyn SystemScheduler> {
        Arc::new(macos::MacOSScheduler::new())
    }

    #[cfg(target_os = "linux")]
    fn create_platform_scheduler() -> Arc<dyn SystemScheduler> {
        Arc::new(linux::LinuxScheduler::new())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    fn create_platform_scheduler() -> Arc<dyn SystemScheduler> {
        Arc::new(NoopScheduler::new())
    }

    /// Get scheduler capabilities (with trigger_capabilities populated from platform impl)
    pub fn capabilities(&self) -> SchedulerCapabilities {
        self.scheduler().capabilities()
    }

    /// Validate trigger translation fidelity on the active platform
    pub fn validate_trigger_translation(
        &self,
        trigger: &SystemTaskTrigger,
    ) -> TranslationValidation {
        self.scheduler().validate_trigger_translation(trigger)
    }

    /// Check if scheduler is available
    pub fn is_available(&self) -> bool {
        self.scheduler().is_available()
    }

    /// Check if running with elevated privileges
    pub fn is_elevated(&self) -> bool {
        self.scheduler().is_elevated()
    }

    /// Check if a task requires admin privileges (delegates to platform scheduler)
    pub fn requires_admin(&self, task: &SystemTask) -> bool {
        self.scheduler().requires_admin(task)
    }

    fn is_placeholder_task(task: &SystemTask) -> bool {
        matches!(task.trigger, SystemTaskTrigger::Interval { seconds: 0, .. })
            && matches!(
                task.action,
                SystemTaskAction::RunCommand { ref command, .. } if command.is_empty()
            )
    }

    fn make_temp_task(
        id: String,
        input: &CreateSystemTaskInput,
        status: SystemTaskStatus,
        metadata_state: TaskMetadataState,
    ) -> SystemTask {
        SystemTask {
            id,
            name: input.name.clone(),
            description: input.description.clone(),
            trigger: input.trigger.clone(),
            action: input.action.clone(),
            run_level: input.run_level,
            status,
            requires_admin: false,
            tags: input.tags.clone(),
            created_at: None,
            updated_at: None,
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state,
            registration_revision: None,
            registration_identity: None,
            native_definition: None,
        }
    }

    fn expires_at_iso() -> String {
        (Utc::now() + ChronoDuration::hours(24)).to_rfc3339()
    }

    fn now_iso() -> String {
        Utc::now().to_rfc3339()
    }

    fn check_registration_input(
        scheduler: &dyn SystemScheduler,
        task: &SystemTask,
    ) -> Result<bool> {
        service::validate_task_name(&task.name)
            .map_err(|message| SchedulerError::InvalidConfig(message.into()))?;
        scheduler.capabilities().check_action(&task.action)?;
        let translation = scheduler.validate_trigger_translation(&task.trigger);
        if !translation.valid {
            return Err(SchedulerError::InvalidConfig(translation.errors.join(" ")));
        }
        Ok(task.check_requires_admin()
            || scheduler.requires_admin(task)
            || matches!(
                task.calculate_risk_level(),
                RiskLevel::High | RiskLevel::Critical
            ))
    }

    fn build_confirmation(
        &self,
        task: &SystemTask,
        operation: TaskOperation,
        target_task_id: Option<SystemTaskId>,
        confirmation_id: String,
    ) -> TaskConfirmationRequest {
        let requires_admin = task.check_requires_admin() || self.scheduler().requires_admin(task);
        TaskConfirmationRequest {
            confirmation_id,
            task_id: Some(task.id.clone()),
            target_task_id,
            operation,
            risk_level: task.calculate_risk_level(),
            requires_admin,
            warnings: task.generate_warnings(),
            details: TaskConfirmationDetails {
                task_name: task.name.clone(),
                promoted_app_task_id: if task.tags.iter().any(|tag| tag == "cognia-promoted") {
                    task.tags
                        .iter()
                        .find_map(|tag| tag.strip_prefix("cognia-task:"))
                        .map(String::from)
                } else {
                    None
                },
                action_summary: Some(Self::summarize_action(&task.action)),
                trigger_summary: Some(Self::summarize_trigger(&task.trigger)),
                script_preview: Self::get_script_preview(&task.action),
            },
            created_at: Self::now_iso(),
            expires_at: Self::expires_at_iso(),
        }
    }

    async fn store_pending_confirmation(
        &self,
        request: TaskConfirmationRequest,
        operation: PendingOperation,
    ) -> TaskConfirmationRequest {
        let mut pending = self.pending_confirmations.lock().await;
        pending.retain(|_, record| !Self::is_confirmation_expired(&record.request));
        pending.insert(
            request.confirmation_id.clone(),
            PendingConfirmationRecord {
                request: request.clone(),
                operation,
            },
        );
        debug!("Stored pending confirmation: {request:?}");
        request
    }

    fn is_confirmation_expired(request: &TaskConfirmationRequest) -> bool {
        chrono::DateTime::parse_from_rfc3339(&request.expires_at)
            .map(|dt| dt.with_timezone(&Utc) < Utc::now())
            .unwrap_or(false)
    }

    fn merge_platform_with_metadata(
        platform_task: &SystemTask,
        metadata_task: &SystemTask,
    ) -> SystemTask {
        let mut merged = metadata_task.clone();
        merged.id = platform_task.id.clone();
        merged.status = platform_task.status;
        merged.last_run_at = platform_task.last_run_at.clone();
        merged.next_run_at = platform_task.next_run_at.clone();
        merged.last_result = platform_task.last_result.clone();
        merged.metadata_state = platform_task.metadata_state;
        merged.requires_admin = platform_task.requires_admin || merged.check_requires_admin();
        merged
    }

    fn enrich_task_with_metadata(
        mut task: SystemTask,
        metadata: Option<&HashMap<String, service::StoredRegistration>>,
        expected: bool,
    ) -> Result<SystemTask> {
        let id = metadata_store::normalize_id(&task.id);
        let record = metadata.and_then(|rows| rows.get(&id));
        let definition = service::RegistrationDefinition::try_from(&task)?;
        if let Some(record) = definition.matching(record) {
            task = Self::merge_platform_with_metadata(&task, &record.task);
        } else if expected || Self::is_placeholder_task(&task) {
            task.metadata_state = TaskMetadataState::Degraded;
        }
        task.registration_identity = Some(definition.identity(&id, record));
        task.registration_revision = Some(definition.revision(&id, record));
        Ok(task)
    }

    async fn record_task(
        &self,
        previous_id: Option<&str>,
        mut task: SystemTask,
    ) -> Result<SystemTask> {
        let expected = self.metadata_db_path.is_some();
        let renamed = previous_id
            .filter(|id| metadata_store::normalize_id(id) != metadata_store::normalize_id(&task.id))
            .map(str::to_owned);
        self.with_metadata(move |store| {
            let mut saved = false;
            if let Some(store) = store {
                if let Some(id) = renamed {
                    Self::delete_task_metadata(store, &id);
                }
                if let Err(error) = store.upsert_task(&task) {
                    task.metadata_state = TaskMetadataState::Degraded;
                    warn!(
                        "Failed to persist scheduler metadata for task {}: {}",
                        task.id, error
                    );
                } else {
                    saved = true;
                }
            } else if expected {
                task.metadata_state = TaskMetadataState::Degraded;
            }
            let id = metadata_store::normalize_id(&task.id);
            let definition = service::RegistrationDefinition::try_from(&task)?;
            let stored = saved
                .then(|| service::authored_definition(&task))
                .transpose()?;
            task.registration_identity = Some(definition.identity(&id, None));
            task.registration_revision = Some(definition.issue(&id, stored));
            Ok(task)
        })
        .await
    }

    fn delete_task_metadata(store: &SchedulerMetadataStore, id: &str) {
        if let Err(error) = store.delete_task(id) {
            warn!(
                "Failed deleting scheduler metadata for task {}: {}",
                id, error
            );
        }
    }

    /// Create a task with confirmation flow
    pub async fn create_task_with_confirmation(
        &self,
        input: CreateSystemTaskInput,
        _confirmed: bool,
    ) -> Result<std::result::Result<SystemTask, TaskConfirmationRequest>> {
        let temp_task = Self::make_temp_task(
            SystemTask::generate_id(),
            &input,
            SystemTaskStatus::Enabled,
            TaskMetadataState::Full,
        );
        let scheduler = self.platform().await?;
        let needs_confirmation = Self::check_registration_input(scheduler.as_ref(), &temp_task)?;
        if needs_confirmation {
            let confirmation_id = format!("confirm-{}", uuid::Uuid::new_v4());
            let confirmation =
                self.build_confirmation(&temp_task, TaskOperation::Create, None, confirmation_id);
            let confirmation = self
                .store_pending_confirmation(confirmation, PendingOperation::Create { input })
                .await;
            return Ok(Err(confirmation));
        }

        let _mutation = self.mutations.lock().await;
        let task = scheduler.create_task(input).await?;
        Ok(Ok(self.record_task(None, task).await?))
    }

    /// Confirm a pending operation
    pub async fn confirm_task(&self, confirmation_id: &str) -> Result<Option<SystemTask>> {
        let _mutation = self.mutations.lock().await;
        let record = self
            .pending_confirmations
            .lock()
            .await
            .remove(confirmation_id);
        let Some(record) = record else {
            return Ok(None);
        };
        if Self::is_confirmation_expired(&record.request) {
            return Err(SchedulerError::Timeout("Confirmation expired".into()));
        }
        debug!("Executing pending confirmation: {:?}", record.request);

        let approved_platform = || -> Result<&Arc<dyn SystemScheduler>> {
            let scheduler = self.scheduler();
            if record.request.requires_admin && !scheduler.is_elevated() {
                return Err(SchedulerError::AdminRequired(
                    "Administrator privileges required for this task".to_string(),
                ));
            }
            Ok(scheduler)
        };
        match record.operation {
            PendingOperation::Create { input } => {
                let task = approved_platform()?.create_task(input).await?;
                self.record_task(None, task).await.map(Some)
            }
            PendingOperation::Update {
                task_id,
                revision,
                input,
            } => {
                let target = self.registration_target(&task_id, Some(&revision)).await?;
                let platform = match approved_platform() {
                    Ok(platform) => platform,
                    Err(error) => {
                        target.check_on(self.scheduler().as_ref()).await?;
                        return Err(error);
                    }
                };
                let task = platform.update_target(target, input).await?;
                self.record_task(Some(&task_id), task).await.map(Some)
            }
            PendingOperation::Delete { task_id, revision } => {
                self.delete_locked(&task_id, Some(&revision)).await?;
                Ok(None)
            }
            PendingOperation::Enable { task_id, revision } => {
                if !self.enable_locked(&task_id, Some(&revision)).await? {
                    return Err(SchedulerError::Platform("Task enable was refused".into()));
                }
                self.get_task(&task_id).await
            }
            PendingOperation::RunNow { task_id, revision } => {
                let launch = self.start_now_locked(&task_id, Some(&revision)).await?;
                drop(_mutation);
                let result = launch.finish().await?;
                if !result.success {
                    return Err(SchedulerError::Platform(
                        result
                            .error
                            .or(result.stderr)
                            .unwrap_or_else(|| "Task run was refused".into()),
                    ));
                }
                self.get_task(&task_id).await
            }
        }
    }

    /// Cancel a pending confirmation
    pub async fn cancel_confirmation(&self, confirmation_id: &str) -> bool {
        self.pending_confirmations
            .lock()
            .await
            .remove(confirmation_id)
            .is_some_and(|record| !Self::is_confirmation_expired(&record.request))
    }

    /// Get all pending confirmations
    pub async fn get_pending_confirmations(&self) -> Vec<TaskConfirmationRequest> {
        let mut pending = self.pending_confirmations.lock().await;
        pending.retain(|_, record| !Self::is_confirmation_expired(&record.request));
        let mut items: Vec<TaskConfirmationRequest> = pending
            .values()
            .map(|entry| entry.request.clone())
            .collect();
        drop(pending);
        items.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        items
    }

    async fn task_revision(&self, id: &str) -> Result<String> {
        let definition = self.platform().await?.definition_revision(id).await?;
        let normalized = metadata_store::normalize_id(id);
        self.with_metadata(move |store| {
            let metadata = store.map(SchedulerMetadataStore::snapshot).transpose()?;
            let record = metadata.as_ref().and_then(|rows| rows.get(&normalized));
            Ok(definition.revision(&normalized, record))
        })
        .await
    }

    async fn registration_target(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<RegistrationTarget> {
        let Some(expected) = expected else {
            return Ok(RegistrationTarget::new(id));
        };
        let id = id.to_owned();
        let expected = expected.to_owned();
        self.with_metadata(move |store| {
            let metadata = store.map(SchedulerMetadataStore::snapshot).transpose()?;
            let record = metadata
                .as_ref()
                .and_then(|rows| rows.get(&metadata_store::normalize_id(&id)));
            Ok(RegistrationTarget::reviewed(id, expected, record))
        })
        .await
    }

    /// Update a task
    pub async fn update_task(
        &self,
        id: &str,
        input: CreateSystemTaskInput,
        _confirmed: bool,
    ) -> Result<std::result::Result<SystemTask, TaskConfirmationRequest>> {
        self.update_task_if_current(id, input, None).await
    }

    pub async fn update_task_if_current(
        &self,
        id: &str,
        input: CreateSystemTaskInput,
        expected: Option<&str>,
    ) -> Result<std::result::Result<SystemTask, TaskConfirmationRequest>> {
        let _mutation = self.mutations.lock().await;
        let temp_task = Self::make_temp_task(
            id.to_string(),
            &input,
            SystemTaskStatus::Enabled,
            TaskMetadataState::Full,
        );
        let scheduler = self.platform().await?;
        let needs_confirmation = Self::check_registration_input(scheduler.as_ref(), &temp_task)?;
        if needs_confirmation {
            let revision = self.task_revision(id).await?;
            if expected.is_some_and(|approved| approved != revision) {
                return Err(SchedulerError::TaskChanged);
            }
            let confirmation_id = format!("confirm-{}", uuid::Uuid::new_v4());
            let confirmation = self.build_confirmation(
                &temp_task,
                TaskOperation::Update,
                Some(id.to_string()),
                confirmation_id,
            );
            let confirmation = self
                .store_pending_confirmation(
                    confirmation,
                    PendingOperation::Update {
                        task_id: id.to_string(),
                        revision,
                        input,
                    },
                )
                .await;
            return Ok(Err(confirmation));
        }

        let target = self.registration_target(id, expected).await?;
        let task = scheduler.update_target(target, input).await?;
        Ok(Ok(self.record_task(Some(id), task).await?))
    }

    /// Delete a task
    pub async fn delete_task(&self, id: &str) -> Result<bool> {
        self.delete_task_if_current(id, None).await
    }

    pub async fn delete_task_if_current(&self, id: &str, expected: Option<&str>) -> Result<bool> {
        let _mutation = self.mutations.lock().await;
        self.delete_locked(id, expected).await
    }

    async fn delete_locked(&self, id: &str, expected: Option<&str>) -> Result<bool> {
        let target = self.registration_target(id, expected).await?;
        let deleted = self.platform().await?.delete_target(target).await?;
        if deleted {
            let id = id.to_owned();
            self.with_metadata(move |store| {
                if let Some(store) = store {
                    Self::delete_task_metadata(store, &id);
                }
                Ok(())
            })
            .await?;
        }
        Ok(deleted)
    }

    /// Get a task by ID
    pub async fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        let Some(task) = self.platform().await?.get_task(id).await? else {
            return Ok(None);
        };
        let expected = self.metadata_db_path.is_some();
        self.with_metadata(move |store| {
            let metadata = store.map(SchedulerMetadataStore::snapshot).transpose()?;
            Self::enrich_task_with_metadata(task, metadata.as_deref(), expected).map(Some)
        })
        .await
    }

    /// List all tasks
    pub async fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        let tasks = self.platform().await?.list_tasks().await?;
        let expected = self.metadata_db_path.is_some();
        self.with_metadata(move |store| {
            let metadata = store.map(SchedulerMetadataStore::snapshot).transpose()?;
            tasks
                .into_iter()
                .map(|task| Self::enrich_task_with_metadata(task, metadata.as_deref(), expected))
                .collect()
        })
        .await
    }

    async fn runnable_platform(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<(Arc<dyn SystemScheduler>, RegistrationTarget)> {
        let scheduler = self.platform().await?;
        let task = scheduler
            .get_task(id)
            .await?
            .ok_or_else(|| SchedulerError::TaskNotFound(id.into()))?;
        let mut target = self.registration_target(id, expected).await?;
        target.bind_action(&task)?;
        scheduler.capabilities().check_action(&task.action)?;
        Ok((scheduler, target))
    }

    /// Enable a task
    pub async fn enable_task(&self, id: &str) -> Result<bool> {
        self.enable_task_if_current(id, None).await
    }

    pub async fn enable_task_if_current(&self, id: &str, expected: Option<&str>) -> Result<bool> {
        let _mutation = self.mutations.lock().await;
        self.enable_locked(id, expected).await
    }

    async fn enable_locked(&self, id: &str, expected: Option<&str>) -> Result<bool> {
        let (scheduler, target) = self.runnable_platform(id, expected).await?;
        scheduler.set_target_enabled(target, true).await
    }

    /// Disable a task
    pub async fn disable_task(&self, id: &str) -> Result<bool> {
        self.disable_task_if_current(id, None).await
    }

    pub async fn disable_task_if_current(&self, id: &str, expected: Option<&str>) -> Result<bool> {
        let _mutation = self.mutations.lock().await;
        let target = self.registration_target(id, expected).await?;
        self.platform()
            .await?
            .set_target_enabled(target, false)
            .await
    }

    /// Run a task immediately
    pub async fn run_task_now(&self, id: &str) -> Result<TaskRunResult> {
        self.run_task_now_if_current(id, None).await
    }

    pub async fn run_task_now_if_current(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<TaskRunResult> {
        let launch = {
            let _mutation = self.mutations.lock().await;
            self.start_now_locked(id, expected).await?
        };
        launch.finish().await
    }

    async fn start_now_locked(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<service::TaskLaunch> {
        let (scheduler, target) = self.runnable_platform(id, expected).await?;
        scheduler.start_target(target).await
    }

    /// Request admin elevation
    pub async fn request_elevation(&self) -> Result<bool> {
        self.platform().await?.request_elevation().await
    }

    /// Summarize an action for display
    fn summarize_action(action: &SystemTaskAction) -> String {
        match action {
            SystemTaskAction::ExecuteScript { language, .. } => {
                format!("Execute {} script", language)
            }
            SystemTaskAction::RunCommand { command, args, .. } => {
                if args.is_empty() {
                    format!("Run command: {}", command)
                } else {
                    format!("Run command: {} {}", command, args.join(" "))
                }
            }
            SystemTaskAction::LaunchApp { path, .. } => {
                format!("Launch application: {}", path)
            }
            SystemTaskAction::OpenUrl { url } => format!("Open URL: {}", url),
        }
    }

    /// Summarize a trigger for display
    fn summarize_trigger(trigger: &SystemTaskTrigger) -> String {
        match trigger {
            SystemTaskTrigger::Cron { expression, .. } => {
                format!("Cron schedule: {}", expression)
            }
            SystemTaskTrigger::Interval { seconds, .. } => {
                if *seconds < 60 {
                    format!("Every {} seconds", seconds)
                } else if *seconds < 3600 {
                    format!("Every {} minutes", seconds / 60)
                } else {
                    format!("Every {} hours", seconds / 3600)
                }
            }
            SystemTaskTrigger::Once { run_at } => {
                format!("Once at {}", run_at)
            }
            SystemTaskTrigger::OnBoot { delay_seconds } => {
                if *delay_seconds > 0 {
                    format!("On system boot (after {} seconds delay)", delay_seconds)
                } else {
                    "On system boot".to_string()
                }
            }
            SystemTaskTrigger::OnLogon { user } => {
                if let Some(u) = user {
                    format!("On {} logon", u)
                } else {
                    "On user logon".to_string()
                }
            }
            SystemTaskTrigger::OnEvent { source, event_id } => {
                format!("On event {} from {}", event_id, source)
            }
        }
    }

    /// Get script preview (first few lines)
    fn get_script_preview(action: &SystemTaskAction) -> Option<String> {
        if let SystemTaskAction::ExecuteScript { code, .. } = action {
            let lines: Vec<&str> = code.lines().take(5).collect();
            let preview = lines.join("\n");
            if code.lines().count() > 5 {
                Some(format!("{}...", preview))
            } else {
                Some(preview)
            }
        } else {
            None
        }
    }
}

/// Build the full `SystemTask` metadata record from a creation input and
/// backend-assigned identifier.
#[allow(dead_code)]
pub(super) fn task_from_input(id: &str, input: CreateSystemTaskInput) -> SystemTask {
    let now = service::now_iso();
    let mut task = SystemTask {
        id: id.to_string(),
        name: input.name,
        description: input.description,
        trigger: input.trigger,
        action: input.action,
        run_level: input.run_level,
        status: SystemTaskStatus::from_enabled(input.enabled.unwrap_or(true)),
        requires_admin: false,
        tags: input.tags,
        created_at: Some(now.clone()),
        updated_at: Some(now),
        last_run_at: None,
        next_run_at: None,
        last_result: None,
        metadata_state: TaskMetadataState::Full,
        registration_revision: None,
        registration_identity: None,
        native_definition: None,
    };
    task.requires_admin = task.check_requires_admin();
    task
}

/// Return the value following a `--flag` key in a CLI argument vector.
#[allow(dead_code)]
pub(super) fn arg_value(args: &[String], key: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == key)
        .and_then(|index| args.get(index + 1).cloned())
}

impl Default for SchedulerState {
    fn default() -> Self {
        Self::new(None)
    }
}

/// No-op scheduler for unsupported platforms
#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub struct NoopScheduler;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
impl NoopScheduler {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
#[async_trait::async_trait]
impl SystemScheduler for NoopScheduler {
    fn capabilities(&self) -> SchedulerCapabilities {
        SchedulerCapabilities {
            os: std::env::consts::OS.to_string(),
            backend: "none".to_string(),
            available: false,
            can_elevate: false,
            supported_triggers: vec![],
            trigger_capabilities: vec![],
            supported_actions: vec![],
            max_tasks: 0,
        }
    }

    fn is_available(&self) -> bool {
        false
    }

    async fn create_task(&self, _input: CreateSystemTaskInput) -> Result<SystemTask> {
        Err(SchedulerError::NotAvailable(
            "System scheduler not available on this platform".to_string(),
        ))
    }

    async fn update_task(&self, _id: &str, _input: CreateSystemTaskInput) -> Result<SystemTask> {
        Err(SchedulerError::NotAvailable(
            "System scheduler not available on this platform".to_string(),
        ))
    }

    async fn delete_task(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }

    async fn get_task(&self, _id: &str) -> Result<Option<SystemTask>> {
        Ok(None)
    }

    async fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        Ok(vec![])
    }

    async fn enable_task(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }

    async fn disable_task(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }

    async fn run_task_now(&self, _id: &str) -> Result<TaskRunResult> {
        Err(SchedulerError::NotAvailable(
            "System scheduler not available on this platform".to_string(),
        ))
    }

    fn requires_admin(&self, _task: &SystemTask) -> bool {
        false
    }

    async fn request_elevation(&self) -> Result<bool> {
        Ok(false)
    }

    fn is_elevated(&self) -> bool {
        false
    }

    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
        derive_trigger_capabilities(|_kind| {
            (
                false,
                false,
                vec!["System scheduler not available on this platform".to_string()],
                vec![],
            )
        })
    }

    fn validate_trigger_translation(&self, _trigger: &SystemTaskTrigger) -> TranslationValidation {
        TranslationValidation {
            valid: false,
            errors: vec!["System scheduler not available on this platform".to_string()],
            warnings: vec![],
            native_representation: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MockScheduler {
        tasks: Mutex<HashMap<String, SystemTask>>,
        /// Answer an update the way a rename does on a real backend: the
        /// task comes back under a new id and the old id is gone.
        rename_on_update: bool,
        non_elevated: bool,
    }

    #[async_trait]
    impl SystemScheduler for MockScheduler {
        fn capabilities(&self) -> SchedulerCapabilities {
            SchedulerCapabilities {
                os: "test".to_string(),
                backend: "mock".to_string(),
                available: true,
                can_elevate: true,
                supported_triggers: vec!["interval".to_string()],
                trigger_capabilities: vec![],
                supported_actions: all_action_kinds(),
                max_tasks: 0,
            }
        }

        fn is_available(&self) -> bool {
            true
        }

        async fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask> {
            let id = SystemTask::generate_id();
            let task = SystemTask {
                id: id.clone(),
                name: input.name,
                description: input.description,
                trigger: input.trigger,
                action: input.action,
                run_level: input.run_level,
                status: SystemTaskStatus::Enabled,
                requires_admin: false,
                tags: input.tags,
                created_at: Some(SchedulerState::now_iso()),
                updated_at: Some(SchedulerState::now_iso()),
                last_run_at: None,
                next_run_at: None,
                last_result: None,
                metadata_state: TaskMetadataState::Full,
                registration_revision: None,
                registration_identity: None,
                native_definition: Some(service::native_definition(&[
                    uuid::Uuid::new_v4().as_bytes()
                ])),
            };
            self.tasks
                .lock()
                .expect("lock")
                .insert(id.clone(), task.clone());
            Ok(task)
        }

        async fn update_task(&self, id: &str, input: CreateSystemTaskInput) -> Result<SystemTask> {
            let mut tasks = self.tasks.lock().expect("lock");
            if !tasks.contains_key(id) {
                return Err(SchedulerError::TaskNotFound(id.to_string()));
            }
            let new_id = if self.rename_on_update {
                tasks.remove(id);
                format!("{id}-renamed")
            } else {
                id.to_string()
            };
            let task = SystemTask {
                id: new_id.clone(),
                name: input.name,
                description: input.description,
                trigger: input.trigger,
                action: input.action,
                run_level: input.run_level,
                status: SystemTaskStatus::Enabled,
                requires_admin: false,
                tags: input.tags,
                created_at: Some(SchedulerState::now_iso()),
                updated_at: Some(SchedulerState::now_iso()),
                last_run_at: None,
                next_run_at: None,
                last_result: None,
                metadata_state: TaskMetadataState::Full,
                registration_revision: None,
                registration_identity: None,
                native_definition: Some(service::native_definition(&[
                    uuid::Uuid::new_v4().as_bytes()
                ])),
            };
            tasks.insert(new_id, task.clone());
            Ok(task)
        }

        async fn delete_task(&self, id: &str) -> Result<bool> {
            Ok(self.tasks.lock().expect("lock").remove(id).is_some())
        }

        async fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
            Ok(self.tasks.lock().expect("lock").get(id).cloned())
        }

        async fn list_tasks(&self) -> Result<Vec<SystemTask>> {
            Ok(self
                .tasks
                .lock()
                .expect("lock")
                .values()
                .cloned()
                .collect::<Vec<_>>())
        }

        async fn enable_task(&self, _id: &str) -> Result<bool> {
            Ok(true)
        }

        async fn disable_task(&self, _id: &str) -> Result<bool> {
            Ok(true)
        }

        async fn run_task_now(&self, _id: &str) -> Result<TaskRunResult> {
            Ok(TaskRunResult {
                success: true,
                exit_code: Some(0),
                stdout: None,
                stderr: None,
                error: None,
                duration_ms: Some(1),
            })
        }

        fn requires_admin(&self, task: &SystemTask) -> bool {
            task.check_requires_admin()
        }

        async fn request_elevation(&self) -> Result<bool> {
            Ok(true)
        }

        fn is_elevated(&self) -> bool {
            !self.non_elevated
        }

        fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
            vec![TriggerCapability {
                trigger_type: "interval".to_string(),
                available: true,
                requires_admin: false,
                constraint_notes: vec![],
                backend_notes: vec![],
            }]
        }

        fn validate_trigger_translation(
            &self,
            _trigger: &SystemTaskTrigger,
        ) -> TranslationValidation {
            TranslationValidation {
                valid: true,
                errors: vec![],
                warnings: vec![],
                native_representation: Some("mock: test".to_string()),
            }
        }
    }

    fn mock_state(path: Option<PathBuf>, rename_on_update: bool) -> SchedulerState {
        let state = SchedulerState::new(path);
        let _ = state.scheduler.set(Arc::new(MockScheduler {
            rename_on_update,
            ..MockScheduler::default()
        }));
        state
    }

    fn build_state_with_mock() -> SchedulerState {
        mock_state(None, false)
    }

    fn build_state_with_mock_and_metadata(path: PathBuf) -> SchedulerState {
        mock_state(Some(path), false)
    }

    fn build_renaming_state_with_metadata(path: PathBuf) -> SchedulerState {
        mock_state(Some(path), true)
    }

    #[tokio::test]
    async fn t090_empty_actions_cannot_be_saved_or_overwrite_an_existing_task() {
        let state = build_state_with_mock();
        let current = state
            .create_task_with_confirmation(interval_command_input("original"), false)
            .await
            .unwrap()
            .unwrap();
        for action in [
            SystemTaskAction::RunCommand {
                command: "  ".into(),
                args: vec![],
                working_dir: None,
                env: HashMap::new(),
            },
            SystemTaskAction::LaunchApp {
                path: "\t".into(),
                args: vec![],
            },
            SystemTaskAction::OpenUrl {
                url: "file:///tmp/synthetic".into(),
            },
        ] {
            let input = CreateSystemTaskInput {
                action,
                ..interval_command_input("invalid")
            };
            assert!(matches!(
                state
                    .create_task_with_confirmation(input.clone(), false)
                    .await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            assert!(matches!(
                state.update_task(&current.id, input, false).await,
                Err(SchedulerError::InvalidConfig(_))
            ));
        }
        let rows = state.list_tasks().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "original");
    }

    #[tokio::test]
    async fn t090_registration_and_preview_observe_the_same_name_limit() {
        let state = build_state_with_mock();
        let name = "会".repeat(255);
        let current = state
            .create_task_with_confirmation(interval_command_input(&name), false)
            .await
            .unwrap()
            .unwrap();
        for invalid in [" ".into(), "会".repeat(256)] {
            let input = interval_command_input(&invalid);
            assert!(matches!(
                state
                    .create_task_with_confirmation(input.clone(), false)
                    .await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            assert!(matches!(
                state.update_task(&current.id, input, false).await,
                Err(SchedulerError::InvalidConfig(_))
            ));
        }
        let rows = state.list_tasks().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, name);
    }

    #[tokio::test]
    async fn renaming_update_drops_the_old_ids_metadata() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = build_renaming_state_with_metadata(dir.path().join("meta.sqlite"));
        let created = state
            .create_task_with_confirmation(interval_command_input("before"), true)
            .await
            .expect("create")
            .expect("created");
        let store = state.metadata().expect("store");
        let has = |id: &str| store.get_task_metadata(id, None).unwrap().is_some();
        assert!(has(&created.id));

        let updated = state
            .update_task(&created.id, interval_command_input("after"), true)
            .await
            .expect("update")
            .expect("updated");

        assert_ne!(updated.id, created.id);
        assert!(
            !has(&created.id),
            "the renamed task's old id still answers with a ghost"
        );
        assert_eq!(
            store
                .get_task_metadata(&updated.id, None)
                .unwrap()
                .map(|task| task.name),
            Some("after".to_string())
        );
    }

    #[tokio::test]
    async fn confirmed_renaming_update_drops_the_old_ids_metadata() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = build_renaming_state_with_metadata(dir.path().join("meta.sqlite"));
        let created = state
            .create_task_with_confirmation(interval_command_input("before"), true)
            .await
            .expect("create")
            .expect("created");
        let confirmation = state
            .update_task(&created.id, risky_script_input("after"), false)
            .await
            .expect("update")
            .expect_err("a script update asks for confirmation");

        let updated = state
            .confirm_task(&confirmation.confirmation_id)
            .await
            .expect("confirm")
            .expect("updated");

        let store = state.metadata().expect("store");
        let has = |id: &str| store.get_task_metadata(id, None).unwrap().is_some();
        assert_ne!(updated.id, created.id);
        assert!(!has(&created.id));
        assert!(has(&updated.id));
    }

    #[test]
    fn native_identity_and_initial_disable_are_independent_of_display_name() {
        let mut input = serde_json::to_value(interval_command_input("每日报告")).unwrap();
        input["enabled"] = false.into();
        let task = task_from_input("Cognia_123", serde_json::from_value(input).unwrap());
        assert_eq!(task.status, SystemTaskStatus::Disabled);
        let mut platform = task.clone();
        platform.name = "Cognia_123".into();
        assert_eq!(
            SchedulerState::merge_platform_with_metadata(&platform, &task).name,
            "每日报告"
        );
    }

    #[test]
    fn cached_metadata_cannot_make_an_unknown_native_recurrence_editable() {
        let cached = task_from_input("Cognia_monthly", interval_command_input("Monthly"));
        let mut native = cached.clone();
        native.metadata_state = TaskMetadataState::Degraded;
        let merged = SchedulerState::merge_platform_with_metadata(&native, &cached);
        assert_eq!(merged.metadata_state, TaskMetadataState::Degraded);
    }

    #[tokio::test]
    async fn missing_native_registration_is_not_filled_from_cached_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("meta.sqlite"));
        let task = state
            .create_task_with_confirmation(interval_command_input("rename"), true)
            .await
            .unwrap()
            .unwrap();
        assert!(state.scheduler().delete_task(&task.id).await.unwrap());
        assert!(state.get_task(&task.id).await.unwrap().is_none());
        assert!(state.list_tasks().await.unwrap().is_empty());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn listing_yields_during_first_platform_probe() {
        let state = Arc::new(SchedulerState::new(None));
        let worker = state.clone();
        let (started, ready) = tokio::sync::oneshot::channel();
        let probe = tokio::task::spawn_blocking(move || {
            worker.scheduler.get_or_init(|| {
                started.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(150));
                Arc::new(MockScheduler::default())
            });
        });
        ready.await.unwrap();
        service::assert_responsive_listing(state.list_tasks()).await;
        probe.await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn listing_yields_during_first_metadata_open() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(build_state_with_mock_and_metadata(
            dir.path().join("meta.sqlite"),
        ));
        let worker = state.clone();
        let (started, ready) = tokio::sync::oneshot::channel();
        let open = tokio::task::spawn_blocking(move || {
            worker.metadata_store.get_or_init(|| {
                started.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(150));
                Some(SchedulerMetadataStore::new(worker.metadata_db_path.clone().unwrap()).unwrap())
            });
        });
        ready.await.unwrap();
        service::assert_responsive_listing(state.list_tasks()).await;
        open.await.unwrap();
    }

    #[tokio::test]
    async fn registration_revision_identifies_the_reviewed_row_across_list_get_create_and_update() {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("metadata.sqlite"));
        let created = state
            .create_task_with_confirmation(interval_command_input("initial name"), true)
            .await
            .unwrap()
            .unwrap();
        let revision = |task: &SystemTask| {
            serde_json::to_value(task).unwrap()["registration_revision"]
                .as_str()
                .expect("the reviewed task must carry its registration revision")
                .to_owned()
        };
        let before = revision(&created);
        assert!(!before.contains("initial name"));
        assert_eq!(revision(&state.list_tasks().await.unwrap()[0]), before);
        assert_eq!(
            revision(&state.get_task(&created.id).await.unwrap().unwrap()),
            before
        );
        let edited = state
            .update_task(&created.id, interval_command_input("updated"), false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(edited.id, created.id);
        assert_ne!(revision(&edited), before);
        assert_eq!(
            revision(&state.list_tasks().await.unwrap()[0]),
            revision(&edited)
        );
        assert_eq!(
            revision(&state.get_task(&created.id).await.unwrap().unwrap()),
            revision(&edited)
        );
    }

    #[tokio::test]
    async fn every_reviewed_operation_refuses_a_same_id_replacement() {
        let state = build_state_with_mock();
        let original = state
            .create_task_with_confirmation(interval_command_input("original"), true)
            .await
            .unwrap()
            .unwrap();
        let id = &original.id;
        let old = Some(original.registration_revision.as_deref().unwrap());
        let next = state
            .update_task_if_current(id, interval_command_input("replacement"), old)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(old, next.registration_revision.as_deref());
        assert!(matches!(
            state.delete_task_if_current(id, old).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(matches!(
            state.enable_task_if_current(id, old).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(matches!(
            state.disable_task_if_current(id, old).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(matches!(
            state.run_task_now_if_current(id, old).await,
            Err(SchedulerError::TaskChanged)
        ));
        for input in [interval_command_input("late"), risky_script_input("late")] {
            assert!(matches!(
                state.update_task_if_current(id, input, old).await,
                Err(SchedulerError::TaskChanged)
            ));
        }
        assert!(state.get_pending_confirmations().await.is_empty());
        assert_eq!(
            state.get_task(id).await.unwrap().unwrap().name,
            "replacement"
        );
        let current = Some(next.registration_revision.as_deref().unwrap());
        assert!(
            state
                .run_task_now_if_current(id, current)
                .await
                .unwrap()
                .success
        );
        assert!(state.delete_task_if_current(id, current).await.unwrap());
    }

    #[tokio::test]
    async fn deletion_rechecks_the_revision_after_waiting_for_an_inflight_edit() {
        use std::future::Future;
        use std::task::{Context, Waker};
        let state = build_state_with_mock();
        let original = state
            .create_task_with_confirmation(interval_command_input("reviewed"), false)
            .await
            .unwrap()
            .unwrap();
        let mutation = state.mutations.lock().await;
        let mut deletion =
            std::pin::pin!(state
                .delete_task_if_current(&original.id, original.registration_revision.as_deref(),));
        assert!(deletion
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
        state
            .scheduler()
            .update_task(&original.id, interval_command_input("edited"))
            .await
            .unwrap();
        drop(mutation);
        assert!(matches!(deletion.await, Err(SchedulerError::TaskChanged)));
        assert_eq!(
            state.get_task(&original.id).await.unwrap().unwrap().name,
            "edited"
        );
    }

    #[tokio::test]
    async fn approval_rechecks_the_reviewed_registration_after_a_metadata_only_edit() {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("metadata.sqlite"));
        let mut task = state
            .create_task_with_confirmation(interval_command_input("base"), false)
            .await
            .unwrap()
            .unwrap();
        let approved = state
            .update_task_if_current(
                &task.id,
                risky_script_input("submitted"),
                task.registration_revision.as_deref(),
            )
            .await
            .unwrap()
            .unwrap_err();
        task.updated_at = Some("2026-01-01T00:00:00Z".to_owned());
        state.metadata().unwrap().upsert_task(&task).unwrap();
        assert!(matches!(
            state.confirm_task(&approved.confirmation_id).await,
            Err(SchedulerError::TaskChanged)
        ));
        let current = state.get_task(&task.id).await.unwrap().unwrap();
        assert_ne!(current.registration_revision, task.registration_revision);
        assert_eq!(current.name, "base");
        assert!(state.get_pending_confirmations().await.is_empty());
    }

    #[tokio::test]
    async fn changed_action_with_the_same_timestamp_invalidates_the_reviewed_row() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metadata.sqlite");
        let state = build_state_with_mock_and_metadata(path.clone());
        let mut task = state
            .create_task_with_confirmation(interval_command_input("base"), false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            state.list_tasks().await.unwrap()[0].registration_revision,
            task.registration_revision,
        );
        task.action = SystemTaskAction::OpenUrl {
            url: "cognia://scheduler/task/replacement?run=changed".into(),
        };
        SchedulerMetadataStore::new(path)
            .unwrap()
            .upsert_task(&task)
            .unwrap();
        let changed = state.get_task(&task.id).await.unwrap().unwrap();
        assert!(matches!(changed.action, SystemTaskAction::OpenUrl { .. }));
        assert_eq!(task.updated_at, changed.updated_at);
        assert!(matches!(
            state
                .delete_task_if_current(&task.id, task.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_ne!(changed.registration_revision, task.registration_revision);
    }

    #[tokio::test]
    async fn losing_authored_metadata_invalidates_prior_deletion_authority() {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("metadata.sqlite"));
        let task = state
            .create_task_with_confirmation(interval_command_input("base"), false)
            .await
            .unwrap()
            .unwrap();
        state.metadata().unwrap().delete_task(&task.id).unwrap();
        let degraded = state.list_tasks().await.unwrap().pop().unwrap();
        assert_eq!(degraded.metadata_state, TaskMetadataState::Degraded);
        assert_ne!(degraded.registration_revision, task.registration_revision);
        assert!(matches!(
            state
                .delete_task_if_current(&task.id, task.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(state
            .delete_task_if_current(&task.id, degraded.registration_revision.as_deref())
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn malformed_metadata_only_degrades_the_affected_native_registration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metadata.sqlite");
        let state = build_state_with_mock_and_metadata(path.clone());
        let good = state
            .create_task_with_confirmation(interval_command_input("good"), false)
            .await
            .unwrap()
            .unwrap();
        let bad = state
            .create_task_with_confirmation(interval_command_input("bad"), false)
            .await
            .unwrap()
            .unwrap();
        let connection = rusqlite::Connection::open(path).unwrap();
        for column in [
            "trigger_json",
            "tags_json",
            "action_json",
            "run_level_json",
            "native_definition",
        ] {
            state.metadata().unwrap().upsert_task(&bad).unwrap();
            connection.execute(&format!("UPDATE scheduler_task_metadata SET {column} = 'invalid' WHERE task_id = ?1"), [&bad.id]).unwrap();
            let listed = state.list_tasks().await.unwrap();
            assert_eq!(listed.len(), 2);
            let broken = listed.iter().find(|t| t.id == bad.id).unwrap();
            assert_eq!(broken.metadata_state, TaskMetadataState::Degraded);
            assert_ne!(broken.registration_revision, bad.registration_revision);
            assert!(matches!(
                state
                    .delete_task_if_current(&bad.id, bad.registration_revision.as_deref())
                    .await,
                Err(SchedulerError::TaskChanged)
            ));
            let healthy = state.get_task(&good.id).await.unwrap().unwrap();
            assert_eq!(healthy.metadata_state, TaskMetadataState::Full);
            assert_eq!(healthy.registration_revision, good.registration_revision);
        }
        assert!(state.scheduler().delete_task(&bad.id).await.unwrap());
        assert_eq!(state.list_tasks().await.unwrap().len(), 1);
        assert!(state
            .delete_task_if_current(&good.id, good.registration_revision.as_deref())
            .await
            .unwrap());
        connection
            .execute("DROP TABLE scheduler_task_metadata", [])
            .unwrap();
        assert!(matches!(
            state.list_tasks().await,
            Err(SchedulerError::Internal(_))
        ));
    }

    #[tokio::test]
    async fn registration_identity_tracks_replacement_with_same_id_and_action_independently_of_metadata(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("metadata.sqlite"));
        let first = state
            .create_task_with_confirmation(interval_command_input("wake"), false)
            .await
            .unwrap()
            .unwrap();
        let identity = |task: &SystemTask| {
            serde_json::to_value(task).unwrap()["registration_identity"]
                .as_str()
                .expect("identity on every receipt")
                .to_owned()
        };
        let old = identity(&first);
        let mut changed = interval_command_input("wake");
        changed.trigger = SystemTaskTrigger::Interval {
            seconds: 180,
            start_at: None,
        };
        let edited = state
            .update_task_if_current(&first.id, changed, first.registration_revision.as_deref())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(edited.id, first.id);
        assert_eq!(edited.metadata_state, TaskMetadataState::Full);
        assert_ne!(identity(&edited), old);
        assert_eq!(
            identity(&state.list_tasks().await.unwrap()[0]),
            identity(&edited)
        );
        state.metadata().unwrap().delete_task(&edited.id).unwrap();
        let degraded = state.get_task(&edited.id).await.unwrap().unwrap();
        assert_eq!(degraded.metadata_state, TaskMetadataState::Degraded);
        assert_eq!(identity(&degraded), identity(&edited));
        assert_ne!(degraded.registration_revision, edited.registration_revision);
    }

    #[tokio::test]
    async fn unchanged_100_task_listing_does_not_write_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let state = build_state_with_mock_and_metadata(dir.path().join("meta.sqlite"));
        for index in 0..100 {
            state
                .create_task_with_confirmation(
                    interval_command_input(&format!("任务 {index}")),
                    true,
                )
                .await
                .unwrap()
                .unwrap();
        }
        let store = state.metadata().unwrap();
        let before = store.writes();
        let first = state.list_tasks().await.unwrap();
        assert_eq!(first.len(), 100);
        let start = std::time::Instant::now();
        for _ in 0..20 {
            assert_eq!(state.list_tasks().await.unwrap().len(), 100);
        }
        let elapsed = start.elapsed();
        eprintln!(
            "100 tasks x 20 unchanged polls: {:?}, writes including first = {}",
            elapsed,
            store.writes() - before
        );
        assert_eq!(store.writes(), before);
        state
            .update_task(&first[0].id, interval_command_input("改名"), true)
            .await
            .unwrap()
            .unwrap();
        let changed = state.list_tasks().await.unwrap();
        assert_eq!(changed.iter().filter(|task| task.name == "改名").count(), 1);
        assert_eq!(store.writes(), before + 1);
    }

    #[test]
    fn metadata_store_opens_lazily() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("scheduler_metadata.sqlite");
        let state = build_state_with_mock_and_metadata(path.clone());
        // Construction must NOT open the SQLite file — that open used to run on
        // the synchronous Tauri startup path.
        assert!(!path.exists(), "metadata db opened before first access");
        // First metadata access opens it.
        assert!(state.metadata().is_some());
        assert!(path.exists(), "metadata db not opened on first access");
    }

    pub(super) fn interval_command_input(name: &str) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            enabled: None,
            name: name.to_string(),
            description: Some("desc".to_string()),
            trigger: SystemTaskTrigger::Interval {
                seconds: 60,
                start_at: None,
            },
            action: SystemTaskAction::RunCommand {
                command: "/bin/echo".to_string(),
                args: vec!["ok".to_string()],
                working_dir: None,
                env: HashMap::new(),
            },
            run_level: RunLevel::User,
            tags: vec!["test".to_string()],
        }
    }

    pub(super) fn risky_script_input(name: &str) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            enabled: None,
            name: name.to_string(),
            description: Some("script".to_string()),
            trigger: SystemTaskTrigger::Interval {
                seconds: 60,
                start_at: None,
            },
            action: SystemTaskAction::ExecuteScript {
                language: "python".to_string(),
                code: "print('x')".to_string(),
                working_dir: None,
                args: vec![],
                env: HashMap::new(),
                timeout_secs: 300,
                memory_mb: 512,
                use_sandbox: false,
            },
            run_level: RunLevel::User,
            tags: vec!["test".to_string()],
        }
    }

    #[test]
    fn fresh_state_has_no_alarm_until_installed() {
        let state = SchedulerState::new(None);
        assert!(state.alarm().is_none());
    }

    #[test]
    fn install_alarm_exposes_daemon_and_is_idempotent() {
        use super::daemon::RecordingEmitter;
        let state = SchedulerState::new(None);
        state.install_alarm_no_spawn(Arc::new(RecordingEmitter::default()));
        assert!(state.alarm().is_some());
        assert_eq!(state.alarm().map(|d| d.entry_count()), Some(0));
        // Arming through the installed daemon works.
        let future = (Utc::now() + ChronoDuration::hours(1)).timestamp_millis();
        state.alarm().expect("alarm").arm("task_1".into(), future);
        assert_eq!(state.alarm().map(|d| d.entry_count()), Some(1));
        // Second install is ignored — the already-armed entry survives.
        state.install_alarm_no_spawn(Arc::new(RecordingEmitter::default()));
        assert_eq!(state.alarm().map(|d| d.entry_count()), Some(1));
    }

    #[test]
    fn test_task_id_generation() {
        let id1 = SystemTask::generate_id();
        let id2 = SystemTask::generate_id();
        assert!(id1.starts_with("cognia-task-"));
        assert!(id2.starts_with("cognia-task-"));
        assert_ne!(id1, id2);
    }

    #[test]
    fn test_risk_level_calculation() {
        let task = SystemTask {
            id: "test".to_string(),
            name: "Test".to_string(),
            description: None,
            trigger: SystemTaskTrigger::Interval {
                seconds: 60,
                start_at: None,
            },
            action: SystemTaskAction::RunCommand {
                // A bare command (not under a privileged system dir like /usr,
                // /etc, C:\Windows) — `is_privileged_path` returns false, so a
                // plain interval RunCommand is Low risk.
                command: "echo".to_string(),
                args: vec!["hello".to_string()],
                working_dir: None,
                env: std::collections::HashMap::new(),
            },
            run_level: RunLevel::User,
            status: SystemTaskStatus::Enabled,
            requires_admin: false,
            tags: vec![],
            created_at: None,
            updated_at: None,
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state: TaskMetadataState::Full,
            registration_revision: None,
            registration_identity: None,
            native_definition: None,
        };

        assert_eq!(task.calculate_risk_level(), RiskLevel::Low);
    }

    #[test]
    fn summarize_action_describes_open_url() {
        let summary = SchedulerState::summarize_action(&SystemTaskAction::OpenUrl {
            url: "cognia://scheduler/task/1?run=t".to_string(),
        });
        assert_eq!(summary, "Open URL: cognia://scheduler/task/1?run=t");
    }

    #[test]
    fn test_admin_script_is_critical() {
        let task = SystemTask {
            id: "test".to_string(),
            name: "Test".to_string(),
            description: None,
            trigger: SystemTaskTrigger::OnBoot { delay_seconds: 0 },
            action: SystemTaskAction::ExecuteScript {
                language: "python".to_string(),
                code: "print('hello')".to_string(),
                working_dir: None,
                args: vec![],
                env: std::collections::HashMap::new(),
                timeout_secs: 300,
                memory_mb: 512,
                use_sandbox: false,
            },
            run_level: RunLevel::Administrator,
            status: SystemTaskStatus::Enabled,
            requires_admin: true,
            tags: vec![],
            created_at: None,
            updated_at: None,
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state: TaskMetadataState::Full,
            registration_revision: None,
            registration_identity: None,
            native_definition: None,
        };

        assert_eq!(task.calculate_risk_level(), RiskLevel::Critical);
    }

    #[tokio::test]
    async fn approval_never_substitutes_for_required_elevation() {
        let state = SchedulerState::new(None);
        assert!(state
            .scheduler
            .set(Arc::new(MockScheduler {
                non_elevated: true,
                ..Default::default()
            }))
            .is_ok());
        let mut input = interval_command_input("requested");
        input.run_level = RunLevel::Administrator;
        let request = state
            .create_task_with_confirmation(input, false)
            .await
            .unwrap()
            .unwrap_err();
        assert!(matches!(
            state.confirm_task(&request.confirmation_id).await,
            Err(SchedulerError::AdminRequired(_))
        ));
        assert!(state.list_tasks().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn legacy_confirmed_flag_cannot_authorize_a_new_request_or_an_edit() {
        let state = build_state_with_mock();
        let first = state
            .create_task_with_confirmation(risky_script_input("first"), true)
            .await
            .unwrap()
            .unwrap_err();
        assert!(state.list_tasks().await.unwrap().is_empty());
        let task = state
            .confirm_task(&first.confirmation_id)
            .await
            .unwrap()
            .unwrap();
        let edit = state
            .update_task(&task.id, risky_script_input("changed"), true)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(
            state.get_task(&task.id).await.unwrap().unwrap().name,
            "first"
        );
        assert!(state
            .confirm_task(&first.confirmation_id)
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            state
                .confirm_task(&edit.confirmation_id)
                .await
                .unwrap()
                .unwrap()
                .name,
            "changed"
        );
    }

    #[tokio::test]
    async fn native_script_registration_uses_only_an_available_runner() {
        let state = SchedulerState::default();
        assert!(!state
            .capabilities()
            .supported_actions
            .iter()
            .any(|kind| kind == "execute_script"));
        let result = state
            .create_task_with_confirmation(risky_script_input("unsupported"), false)
            .await;
        assert!(matches!(result, Err(SchedulerError::NotAvailable(_))));
        assert!(state.get_pending_confirmations().await.is_empty());
    }

    #[tokio::test]
    async fn confirmation_diagnostics_omit_private_fields_but_keep_them_for_review() {
        let state = build_state_with_mock();
        let request = state
            .create_task_with_confirmation(risky_script_input("private task"), false)
            .await
            .unwrap()
            .unwrap_err();
        let wire = serde_json::to_value(commands::TaskOperationResponse::ConfirmationRequired {
            confirmation: Box::new(request.clone()),
        })
        .unwrap();
        assert_eq!(
            wire["confirmation"]["confirmation_id"],
            request.confirmation_id
        );
        assert_eq!(
            wire["confirmation"]["details"]["script_preview"],
            "print('x')"
        );
        let diagnostic = format!("{request:?}");
        assert!(diagnostic.contains("Create"));
        assert!(!diagnostic.contains(&request.confirmation_id));
        assert!(!diagnostic.contains("private task"));
        assert!(!diagnostic.contains("print('x')"));
        assert!(!diagnostic.contains("action_summary"));
    }

    #[tokio::test]
    async fn expired_confirmation_errors_do_not_echo_the_approval_identifier() {
        let state = build_state_with_mock();
        let request = state
            .create_task_with_confirmation(risky_script_input("expired"), false)
            .await
            .unwrap()
            .unwrap_err();
        let key = request.confirmation_id;
        state
            .pending_confirmations
            .lock()
            .await
            .get_mut(&key)
            .unwrap()
            .request
            .expires_at = "2000-01-01T00:00:00Z".to_string();
        let error = state.confirm_task(&key).await.unwrap_err();
        assert!(matches!(error, SchedulerError::Timeout(_)));
        assert!(!error.to_string().contains(&key));
    }

    #[tokio::test]
    async fn an_approval_can_be_cancelled_while_waiting_for_an_earlier_mutation() {
        use std::future::Future;
        use std::task::{Context, Waker};
        let state = build_state_with_mock();
        let request = state
            .create_task_with_confirmation(risky_script_input("queued"), false)
            .await
            .unwrap()
            .unwrap_err();
        let mutation = state.mutations.lock().await;
        let mut approval = std::pin::pin!(state.confirm_task(&request.confirmation_id));
        assert!(approval
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
        assert!(state.cancel_confirmation(&request.confirmation_id).await);
        drop(mutation);
        assert!(approval.await.unwrap().is_none());
        assert!(state.list_tasks().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn pending_confirmation_create_confirm_flow_executes_operation() {
        let state = build_state_with_mock();
        let input = risky_script_input("pending-create");

        let create_result = state
            .create_task_with_confirmation(input, false)
            .await
            .expect("create");
        let confirmation = create_result.expect_err("should require confirmation");

        let pending = state.get_pending_confirmations().await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].confirmation_id, confirmation.confirmation_id);

        let confirmed = state
            .confirm_task(&confirmation.confirmation_id)
            .await
            .expect("confirm");
        assert!(confirmed.is_some());

        let pending_after = state.get_pending_confirmations().await;
        assert!(pending_after.is_empty());
    }

    #[tokio::test]
    async fn pending_confirmation_cannot_overwrite_a_newer_update() {
        let state = build_state_with_mock();
        let created = state
            .create_task_with_confirmation(interval_command_input("base"), true)
            .await
            .unwrap()
            .unwrap();
        let first = state
            .update_task(&created.id, risky_script_input("first"), false)
            .await
            .unwrap()
            .unwrap_err();
        let second = state
            .update_task(&created.id, risky_script_input("second"), false)
            .await
            .unwrap()
            .unwrap_err();
        assert_ne!(first.confirmation_id, second.confirmation_id);
        assert_eq!(
            state
                .confirm_task(&second.confirmation_id)
                .await
                .unwrap()
                .unwrap()
                .name,
            "second"
        );
        assert!(state.confirm_task(&first.confirmation_id).await.is_err());
        assert_eq!(
            state.get_task(&created.id).await.unwrap().unwrap().name,
            "second"
        );
    }

    #[tokio::test]
    async fn pending_confirmation_identifies_the_promoted_app_task() {
        let state = build_state_with_mock();
        let mut input = risky_script_input("first");
        input.tags = vec!["cognia-promoted".into(), "cognia-task:a1".into()];
        let first = state
            .create_task_with_confirmation(input, false)
            .await
            .unwrap()
            .unwrap_err();
        let value = serde_json::to_value(first).unwrap();
        assert_eq!(value["details"]["promoted_app_task_id"], "a1");
    }

    #[tokio::test]
    async fn pending_confirmation_update_cancel_flow_clears_record() {
        let state = build_state_with_mock();
        let created = state
            .create_task_with_confirmation(interval_command_input("seed"), true)
            .await
            .expect("seed create")
            .expect("no confirmation for low risk");

        let update_result = state
            .update_task(&created.id, risky_script_input("updated"), false)
            .await
            .expect("update");
        let confirmation = update_result.expect_err("update should require confirmation");

        let cancelled = state
            .cancel_confirmation(&confirmation.confirmation_id)
            .await;
        assert!(cancelled);

        let confirmed = state
            .confirm_task(&confirmation.confirmation_id)
            .await
            .expect("confirm after cancel");
        assert!(confirmed.is_none());
    }
}
