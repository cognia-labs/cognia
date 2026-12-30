//! System scheduler service trait and common functionality

use async_trait::async_trait;

use super::error::{Result, SchedulerError};
use super::types::{
    CreateSystemTaskInput, SchedulerCapabilities, SystemTask, SystemTaskStatus, SystemTaskTrigger,
    TaskRunResult, TranslationValidation, TriggerCapability,
};

/// Identity of a native registration, excluding run activity and display metadata.
#[derive(Clone, Copy)]
pub struct RegistrationDefinition {
    status: SystemTaskStatus,
    digest: [u8; 32],
}

impl RegistrationDefinition {
    pub(super) fn new(status: SystemTaskStatus, digest: [u8; 32]) -> Self {
        Self { status, digest }
    }

    pub(super) fn matching<'a>(
        &self,
        metadata: Option<&'a StoredRegistration>,
    ) -> Option<&'a StoredRegistration> {
        metadata.filter(|record| record.task.native_definition == Some(self.digest))
    }

    pub(super) fn identity(
        &self,
        normalized_id: &str,
        metadata: Option<&StoredRegistration>,
    ) -> String {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let issue =
            || URL_SAFE_NO_PAD.encode(native_definition(&[normalized_id.as_bytes(), &self.digest]));
        match self.matching(metadata) {
            Some(record) => record.identity.get_or_init(issue).clone(),
            None => issue(),
        }
    }

    pub(super) fn revision(
        &self,
        normalized_id: &str,
        metadata: Option<&StoredRegistration>,
    ) -> String {
        let issue = || self.issue(normalized_id, metadata.map(|record| record.digest));
        let Some(record) = self.matching(metadata) else {
            return issue();
        };
        let cached = match self.status {
            SystemTaskStatus::Enabled | SystemTaskStatus::Running => &record.active_revision,
            SystemTaskStatus::Disabled => &record.disabled_revision,
            _ => return issue(),
        };
        cached.get_or_init(issue).clone()
    }

    pub(super) fn issue(&self, normalized_id: &str, stored: Option<[u8; 32]>) -> String {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let status: &[u8] = match self.status {
            SystemTaskStatus::Enabled | SystemTaskStatus::Running => b"enabled",
            SystemTaskStatus::Disabled => b"disabled",
            SystemTaskStatus::Unknown => b"unknown",
            SystemTaskStatus::Failed => b"failed",
            SystemTaskStatus::Completed => b"completed",
        };
        URL_SAFE_NO_PAD.encode(native_definition(&[
            normalized_id.as_bytes(),
            &self.digest,
            status,
            stored
                .as_ref()
                .map(|bytes| bytes.as_slice())
                .unwrap_or_default(),
        ]))
    }
}

impl TryFrom<&SystemTask> for RegistrationDefinition {
    type Error = SchedulerError;

    fn try_from(task: &SystemTask) -> Result<Self> {
        let digest = match task.native_definition {
            Some(digest) => digest,
            None => authored_definition(task)?,
        };
        Ok(Self::new(task.status, digest))
    }
}

pub(super) struct StoredRegistration {
    pub(super) task: SystemTask,
    digest: [u8; 32],
    identity: std::sync::OnceLock<String>,
    active_revision: std::sync::OnceLock<String>,
    disabled_revision: std::sync::OnceLock<String>,
}

impl StoredRegistration {
    pub(super) fn new(task: SystemTask) -> Result<Self> {
        Ok(Self {
            digest: authored_definition(&task)?,
            task,
            identity: Default::default(),
            active_revision: Default::default(),
            disabled_revision: Default::default(),
        })
    }
}

pub(super) fn authored_definition(task: &SystemTask) -> Result<[u8; 32]> {
    let mut fields = serde_json::to_value((
        &task.name,
        &task.description,
        &task.trigger,
        &task.action,
        task.run_level,
        &task.tags,
        &task.updated_at,
    ))
    .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
    fields.sort_all_objects();
    let fields =
        serde_json::to_vec(&fields).map_err(|e| SchedulerError::Serialization(e.to_string()))?;
    Ok(native_definition(&[
        &fields,
        task.native_definition
            .as_ref()
            .map(|bytes| bytes.as_slice())
            .unwrap_or_default(),
    ]))
}

pub(super) fn native_definition(parts: &[&[u8]]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for bytes in parts {
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    hash.finalize().into()
}

/// Native launch has completed. Only a manually spawned action still has a result to collect.
pub enum TaskLaunch {
    Report(TaskRunResult),
    Pending(std::pin::Pin<Box<dyn std::future::Future<Output = Result<TaskRunResult>> + Send>>),
}

impl TaskLaunch {
    pub async fn finish(self) -> Result<TaskRunResult> {
        match self {
            Self::Report(result) => Ok(result),
            Self::Pending(wait) => wait.await,
        }
    }
}

pub struct RegistrationTarget {
    pub(super) id: String,
    review: Option<(String, Option<[u8; 32]>)>,
}

impl RegistrationTarget {
    pub(super) fn new(id: &str) -> Self {
        Self {
            id: id.into(),
            review: None,
        }
    }

    pub(super) fn reviewed(
        id: String,
        revision: String,
        record: Option<&StoredRegistration>,
    ) -> Self {
        Self {
            id,
            review: Some((revision, record.map(|entry| entry.digest))),
        }
    }

    pub(super) fn verify(&self, actual: RegistrationDefinition) -> Result<()> {
        if let Some((expected, stored)) = &self.review {
            let id = super::metadata_store::normalize_id(&self.id);
            if actual.issue(&id, *stored) != *expected {
                return Err(SchedulerError::TaskChanged);
            }
        }
        Ok(())
    }

    #[cfg(unix)]
    pub(super) fn verify_files(&self, status: SystemTaskStatus, parts: &[&[u8]]) -> Result<()> {
        if self.is_reviewed() {
            self.verify(RegistrationDefinition::new(
                status,
                native_definition(parts),
            ))?;
        }
        Ok(())
    }

    pub(super) fn bind_action(&mut self, task: &SystemTask) -> Result<()> {
        let definition = RegistrationDefinition::try_from(task)?;
        self.verify(definition)?;
        if self.review.is_none() {
            let id = super::metadata_store::normalize_id(&self.id);
            self.review = Some((definition.issue(&id, None), None));
        }
        Ok(())
    }

    pub(super) fn is_reviewed(&self) -> bool {
        self.review.is_some()
    }

    #[cfg(unix)]
    pub(super) fn missing(&self) -> Result<bool> {
        if self.is_reviewed() {
            Err(SchedulerError::TaskChanged)
        } else {
            Ok(false)
        }
    }

    pub(super) async fn check_on(&self, scheduler: &(impl SystemScheduler + ?Sized)) -> Result<()> {
        if self.is_reviewed() {
            self.verify(scheduler.definition_revision(&self.id).await?)?;
        }
        Ok(())
    }
}

/// Trait for platform-specific scheduler implementations
#[async_trait]
pub trait SystemScheduler: Send + Sync {
    /// Get scheduler capabilities for this platform
    fn capabilities(&self) -> SchedulerCapabilities;

    /// Check if the scheduler is available
    fn is_available(&self) -> bool;

    /// Create a new system task
    async fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask>;

    /// Update an existing task
    async fn update_task(&self, id: &str, input: CreateSystemTaskInput) -> Result<SystemTask>;

    /// Delete a task
    async fn delete_task(&self, id: &str) -> Result<bool>;

    async fn update_target(
        &self,
        target: RegistrationTarget,
        input: CreateSystemTaskInput,
    ) -> Result<SystemTask> {
        target.check_on(self).await?;
        self.update_task(&target.id, input).await
    }

    async fn delete_target(&self, target: RegistrationTarget) -> Result<bool> {
        target.check_on(self).await?;
        self.delete_task(&target.id).await
    }

    async fn set_target_enabled(&self, target: RegistrationTarget, enabled: bool) -> Result<bool> {
        target.check_on(self).await?;
        if enabled {
            self.enable_task(&target.id).await
        } else {
            self.disable_task(&target.id).await
        }
    }

    async fn start_target(&self, target: RegistrationTarget) -> Result<TaskLaunch> {
        target.check_on(self).await?;
        self.start_task_now(&target.id).await
    }

    /// Get a task by ID
    async fn get_task(&self, id: &str) -> Result<Option<SystemTask>>;

    async fn definition_revision(&self, id: &str) -> Result<RegistrationDefinition> {
        let task = self
            .get_task(id)
            .await?
            .ok_or_else(|| SchedulerError::TaskNotFound(id.into()))?;
        RegistrationDefinition::try_from(&task)
    }

    /// List all Cognia-managed tasks
    async fn list_tasks(&self) -> Result<Vec<SystemTask>>;

    /// Enable a task
    async fn enable_task(&self, id: &str) -> Result<bool>;

    /// Disable a task
    async fn disable_task(&self, id: &str) -> Result<bool>;

    /// Run a task immediately
    async fn run_task_now(&self, id: &str) -> Result<TaskRunResult>;

    async fn start_task_now(&self, id: &str) -> Result<TaskLaunch> {
        self.run_task_now(id).await.map(TaskLaunch::Report)
    }

    /// Check if admin elevation is required for an operation
    fn requires_admin(&self, task: &SystemTask) -> bool;

    /// Request admin elevation (platform-specific)
    async fn request_elevation(&self) -> Result<bool>;

    /// Check if currently running with admin privileges
    fn is_elevated(&self) -> bool;

    /// Get per-trigger capability descriptors for this platform
    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability>;

    /// Validate trigger translation fidelity on this platform
    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation;
}

pub(super) async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| SchedulerError::Internal(format!("Scheduler worker failed: {error}")))?
}

pub(super) fn control_output(
    mut command: std::process::Command,
    input: Option<&[u8]>,
) -> Result<std::process::Output> {
    use cognia_core::process_probe::{run_with_input, ProbeError};
    use std::process::Stdio;
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    run_with_input(command, input, std::time::Duration::from_secs(15)).map_err(
        |error| match error {
            ProbeError::TimedOut(_) => SchedulerError::Timeout(error.to_string()),
            ProbeError::Spawn(error) | ProbeError::Wait(error) => SchedulerError::Io(error),
        },
    )
}

/// A native operation owns one blocking job, including its files, status query
/// and any necessary rollback. Clones share the same definition cache.
#[async_trait]
pub(super) trait NativeScheduler: Clone + Send + Sync + 'static {
    fn capabilities(&self) -> SchedulerCapabilities;
    fn is_available(&self) -> bool;
    fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask>;
    fn update_task(
        &self,
        target: &RegistrationTarget,
        input: CreateSystemTaskInput,
    ) -> Result<SystemTask>;
    fn delete_task(&self, target: &RegistrationTarget) -> Result<bool>;
    fn get_task(&self, id: &str) -> Result<Option<SystemTask>>;
    fn definition_revision(&self, id: &str) -> Result<RegistrationDefinition>;
    fn list_tasks(&self) -> Result<Vec<SystemTask>>;
    fn set_task_enabled(&self, target: &RegistrationTarget, enabled: bool) -> Result<bool>;
    async fn start_task_now(&self, target: RegistrationTarget) -> Result<TaskLaunch>;
    fn requires_admin(&self, task: &SystemTask) -> bool;
    fn request_elevation(&self) -> Result<bool>;
    fn is_elevated(&self) -> bool;
    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability>;
    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation;

    async fn with_task<R: Send + 'static>(
        &self,
        id: &str,
        operation: impl for<'a, 'b> FnOnce(&'a Self, &'b str) -> Result<R> + Send + 'static,
    ) -> Result<R> {
        let scheduler = self.clone();
        let id = id.to_owned();
        blocking(move || operation(&scheduler, &id)).await
    }
}

#[async_trait]
impl<T: NativeScheduler> SystemScheduler for T {
    fn capabilities(&self) -> SchedulerCapabilities {
        NativeScheduler::capabilities(self)
    }

    fn is_available(&self) -> bool {
        NativeScheduler::is_available(self)
    }

    async fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask> {
        let scheduler = self.clone();
        blocking(move || scheduler.create_task(input)).await
    }

    async fn update_task(&self, id: &str, input: CreateSystemTaskInput) -> Result<SystemTask> {
        self.update_target(RegistrationTarget::new(id), input).await
    }

    async fn delete_task(&self, id: &str) -> Result<bool> {
        self.delete_target(RegistrationTarget::new(id)).await
    }

    async fn update_target(
        &self,
        target: RegistrationTarget,
        input: CreateSystemTaskInput,
    ) -> Result<SystemTask> {
        let scheduler = self.clone();
        blocking(move || scheduler.update_task(&target, input)).await
    }

    async fn delete_target(&self, target: RegistrationTarget) -> Result<bool> {
        let scheduler = self.clone();
        blocking(move || scheduler.delete_task(&target)).await
    }

    async fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        self.with_task(id, T::get_task).await
    }

    async fn definition_revision(&self, id: &str) -> Result<RegistrationDefinition> {
        self.with_task(id, T::definition_revision).await
    }

    async fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        let scheduler = self.clone();
        blocking(move || scheduler.list_tasks()).await
    }

    async fn enable_task(&self, id: &str) -> Result<bool> {
        self.set_target_enabled(RegistrationTarget::new(id), true)
            .await
    }

    async fn disable_task(&self, id: &str) -> Result<bool> {
        self.set_target_enabled(RegistrationTarget::new(id), false)
            .await
    }

    async fn set_target_enabled(&self, target: RegistrationTarget, enabled: bool) -> Result<bool> {
        let scheduler = self.clone();
        blocking(move || scheduler.set_task_enabled(&target, enabled)).await
    }

    async fn run_task_now(&self, id: &str) -> Result<TaskRunResult> {
        SystemScheduler::start_task_now(self, id)
            .await?
            .finish()
            .await
    }

    async fn start_task_now(&self, id: &str) -> Result<TaskLaunch> {
        self.start_target(RegistrationTarget::new(id)).await
    }

    async fn start_target(&self, target: RegistrationTarget) -> Result<TaskLaunch> {
        NativeScheduler::start_task_now(self, target).await
    }

    fn requires_admin(&self, task: &SystemTask) -> bool {
        NativeScheduler::requires_admin(self, task)
    }

    async fn request_elevation(&self) -> Result<bool> {
        NativeScheduler::request_elevation(self)
    }

    fn is_elevated(&self) -> bool {
        NativeScheduler::is_elevated(self)
    }

    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
        NativeScheduler::get_trigger_capabilities(self)
    }

    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation {
        NativeScheduler::validate_trigger_translation(self, trigger)
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
pub(super) fn require_local_timezone(timezone: Option<&str>) -> Result<()> {
    let Some(zone) = timezone else { return Ok(()) };
    let local = iana_time_zone::get_timezone()
        .map_err(|error| super::SchedulerError::Platform(error.to_string()))?;
    let utc_alias = |tz: &str| matches!(tz, "UTC" | "Etc/UTC" | "Etc/GMT" | "GMT");
    if zone == local || (utc_alias(zone) && utc_alias(&local)) {
        return Ok(());
    }
    Err(super::SchedulerError::InvalidConfig(format!(
        "This scheduler uses the local timezone {local} and cannot represent {zone}"
    )))
}

pub(super) fn validate_task_name(name: &str) -> std::result::Result<(), &'static str> {
    if name.trim().is_empty() {
        return Err("Task name is required");
    }
    if name.chars().nth(255).is_some() {
        return Err("Task name must be 255 characters or less");
    }
    Ok(())
}

pub(super) fn new_task_name() -> String {
    generate_task_name(&uuid::Uuid::new_v4().simple().to_string())
}

#[cfg(unix)]
mod registration_files {
    use super::{Result, SchedulerError};
    use std::fs;
    use std::path::{Path, PathBuf};

    #[derive(Default)]
    pub(in crate::scheduler) struct RegistrationFiles<'a>(Vec<Change<'a>>);

    struct Change<'a> {
        path: PathBuf,
        before: Option<&'a [u8]>,
        after: Option<&'a [u8]>,
        original: Option<PathBuf>,
        staged: Option<PathBuf>,
        published: bool,
    }

    impl Drop for Change<'_> {
        fn drop(&mut self) {
            for path in self.original.iter().chain(&self.staged) {
                if let Err(error) = fs::remove_file(path) {
                    log::warn!(
                        "Unable to remove scheduler staging file {}: {error}",
                        path.display()
                    );
                }
            }
        }
    }

    fn verify(path: &Path, bytes: Option<&[u8]>) -> Result<()> {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_file() && bytes == Some(fs::read(path)?.as_slice()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if bytes.is_none() {
                    Ok(())
                } else {
                    Err(SchedulerError::TaskChanged)
                }
            }
            Err(e) => Err(e.into()),
            _ => Err(SchedulerError::TaskChanged),
        }
    }

    impl<'a> RegistrationFiles<'a> {
        pub(in crate::scheduler) fn stage(
            &mut self,
            path: &Path,
            before: Option<&'a [u8]>,
            after: Option<&'a [u8]>,
        ) -> Result<()> {
            verify(path, before)?;
            let mut change = Change {
                path: path.into(),
                before,
                after,
                original: None,
                staged: None,
                published: false,
            };
            if before != after {
                let nonce = uuid::Uuid::new_v4();
                if before.is_some() {
                    let original = path.with_file_name(format!(".cognia-{nonce}.original"));
                    fs::hard_link(path, &original)?;
                    change.original = Some(original);
                }
                if let Some(contents) = after {
                    let staged = path.with_file_name(format!(".cognia-{nonce}.staged"));
                    cognia_core::fs_atomic::atomic_write_private_without_backup(
                        &staged,
                        contents,
                        "scheduler-tmp",
                    )?;
                    change.staged = Some(staged);
                }
            }
            self.0.push(change);
            Ok(())
        }

        pub(in crate::scheduler) fn check(&self) -> Result<()> {
            for change in &self.0 {
                verify(
                    &change.path,
                    if change.published {
                        change.after
                    } else {
                        change.before
                    },
                )?;
            }
            Ok(())
        }

        fn sync(&self) -> Result<()> {
            if let Some(dir) = self.0.first().and_then(|change| change.path.parent()) {
                fs::File::open(dir)?.sync_all()?;
            }
            Ok(())
        }

        pub(in crate::scheduler) fn publish(&mut self) -> Result<()> {
            self.check()?;
            for change in &mut self.0 {
                if change.before == change.after {
                    continue;
                }
                match &change.staged {
                    Some(staged) if change.before.is_none() => fs::hard_link(staged, &change.path)?,
                    Some(staged) => {
                        fs::rename(staged, &change.path)?;
                        change.staged = None;
                    }
                    None => fs::remove_file(&change.path)?,
                }
                change.published = true;
            }
            self.sync()
        }

        /// An initially unknown registration must not be restarted automatically,
        /// even when the stop can subsequently be verified.
        pub(in crate::scheduler) fn prepare_rollback(
            &self,
            is_inactive: impl FnOnce() -> Result<bool>,
            stop_and_verify: impl FnOnce() -> Result<()>,
        ) -> Result<bool> {
            self.check()?;
            let inactive = is_inactive();
            self.check()?;
            if !matches!(inactive, Ok(true)) {
                stop_and_verify()?;
            }
            Ok(inactive.is_ok())
        }

        pub(in crate::scheduler) fn rollback(&mut self) -> Result<()> {
            self.check()?;
            for change in self.0.iter_mut().rev().filter(|change| change.published) {
                if let Some(path) = change.original.take() {
                    verify(&path, change.before)?;
                    if change.after.is_none() {
                        fs::hard_link(&path, &change.path)?;
                        change.original = Some(path);
                    } else {
                        fs::rename(path, &change.path)?;
                    }
                } else {
                    fs::remove_file(&change.path)?;
                }
                change.published = false;
            }
            self.sync()
        }
    }
}

#[cfg(unix)]
pub(super) use registration_files::RegistrationFiles;

#[cfg(unix)]
#[derive(Clone, Default)]
pub(super) struct TaskFileCache {
    entries:
        std::sync::Arc<parking_lot::Mutex<std::collections::HashMap<String, CachedDefinition>>>,
}

#[cfg(unix)]
#[derive(PartialEq, Eq)]
struct FileStamp {
    inode: u64,
    modified: std::time::SystemTime,
    changed: (i64, i64),
    size: u64,
    coarse_time_digest: Option<[u8; 32]>,
}

#[cfg(unix)]
struct CachedDefinition {
    files: Vec<FileStamp>,
    task: SystemTask,
}

#[cfg(unix)]
impl TaskFileCache {
    pub(super) fn read(
        &self,
        id: &str,
        paths: &[&std::path::Path],
        status: impl Into<Option<super::SystemTaskStatus>>,
        load: impl FnOnce() -> Result<SystemTask>,
    ) -> Result<SystemTask> {
        use std::os::unix::fs::MetadataExt;
        let files = paths
            .iter()
            .map(|path| {
                let meta = path.metadata()?;
                Ok(FileStamp {
                    inode: meta.ino(),
                    modified: meta.modified()?,
                    changed: (meta.ctime(), meta.ctime_nsec()),
                    size: meta.len(),
                    coarse_time_digest: if meta.ctime_nsec() == 0 {
                        Some(native_definition(&[&std::fs::read(path)?]))
                    } else {
                        None
                    },
                })
            })
            .collect::<std::io::Result<Vec<_>>>()?;
        let mut entries = self.entries.lock();
        if let Some(cached) = entries.get(id) {
            if cached.files == files {
                let mut task = cached.task.clone();
                if let Some(status) = status.into() {
                    task.status = status;
                }
                return Ok(task);
            }
        }
        let task = load()?;
        entries.insert(
            id.into(),
            CachedDefinition {
                files,
                task: task.clone(),
            },
        );
        Ok(task)
    }

    pub(super) fn remove(&self, id: &str) {
        self.entries.lock().remove(id);
    }

    pub(super) fn retain_listed(&self, tasks: &[SystemTask]) {
        let ids: std::collections::HashSet<_> = tasks.iter().map(|task| task.id.as_str()).collect();
        self.entries
            .lock()
            .retain(|id, _| ids.contains(id.as_str()));
    }
}

/// Cognia task name prefix for identification
pub const TASK_PREFIX: &str = "Cognia_";
const MAX_TASK_NAME_BODY_CHARS: usize = 96;
const TRUNCATED_TASK_NAME_HASH_CHARS: usize = 8;

/// Generate a system-compatible task name
pub fn generate_task_name(name: &str) -> String {
    let sanitized = sanitize_task_name_body(name);
    format!("{}{}", TASK_PREFIX, sanitized)
}

/// Check if a task name belongs to Cognia
pub fn is_cognia_task(name: &str) -> bool {
    let task_name = name.rsplit(['\\', '/']).next().unwrap_or(name).trim();
    task_name.starts_with(TASK_PREFIX) && task_name.len() > TASK_PREFIX.len()
}

/// Parse ISO 8601 datetime string
pub fn parse_datetime(s: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&chrono::Utc))
}

pub(super) fn boundary_rounding_warnings(
    trigger: &SystemTaskTrigger,
    precision_seconds: i64,
) -> Vec<String> {
    let start = match trigger {
        SystemTaskTrigger::Once { run_at } => parse_datetime(run_at),
        SystemTaskTrigger::Interval { start_at, .. } => *start_at,
        _ => None,
    };
    let Some(start) = start else {
        return Vec::new();
    };
    let elapsed = start.timestamp().rem_euclid(precision_seconds) * 1_000_000_000
        + i64::from(start.timestamp_subsec_nanos());
    if elapsed == 0 {
        return Vec::new();
    }
    let delay_ms = (precision_seconds * 1_000_000_000 - elapsed) as f64 / 1_000_000.0;
    vec![format!(
        "The OS scheduler rounds this start up by {delay_ms} ms."
    )]
}

/// Format datetime to ISO 8601
pub fn format_datetime(dt: chrono::DateTime<chrono::Utc>) -> String {
    dt.to_rfc3339()
}

/// Get current datetime as ISO 8601
pub fn now_iso() -> String {
    format_datetime(chrono::Utc::now())
}

fn sanitize_task_name_body(name: &str) -> String {
    let mut body = String::new();
    for ch in name.chars() {
        let mapped = if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            ch
        } else {
            '_'
        };

        if mapped == '_' && (body.is_empty() || body.ends_with('_')) {
            continue;
        }

        body.push(mapped);
    }

    let mut body = body.trim_matches(['_', '-']).to_string();
    if body.is_empty() {
        body.push_str("task");
    }

    if body.len() > MAX_TASK_NAME_BODY_CHARS
        || name
            .chars()
            .any(|ch| !ch.is_ascii() && ch.is_alphanumeric())
    {
        let suffix = format!(
            "_{:01$x}",
            stable_task_name_hash(name),
            TRUNCATED_TASK_NAME_HASH_CHARS
        );
        let keep = MAX_TASK_NAME_BODY_CHARS.saturating_sub(suffix.len());
        body.truncate(keep);
        body.truncate(body.trim_end_matches(['_', '-']).len());
        if body.is_empty() {
            body.push_str("task");
        }
        body.push_str(&suffix);
    }

    body
}

fn stable_task_name_hash(value: &str) -> u32 {
    let mut hash = 0x811c_9dc5u32;
    for byte in value.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

#[cfg(test)]
pub(super) async fn assert_disabled_lifecycle(
    scheduler: &dyn SystemScheduler,
    input: impl Fn(&str, &str) -> CreateSystemTaskInput,
) -> SystemTask {
    let disabled = |name: &str| CreateSystemTaskInput {
        enabled: Some(false),
        ..input(name, "hello")
    };
    let task = scheduler.create_task(disabled("每日报告")).await.unwrap();
    let other = scheduler.create_task(disabled("每周晨会")).await.unwrap();
    assert_ne!(task.id, other.id);
    for row in [&task, &other] {
        let actual = scheduler.get_task(&row.id).await.unwrap().unwrap();
        assert_eq!(actual.id, row.id);
        assert_eq!(actual.name, row.name);
        assert_eq!(actual.status, SystemTaskStatus::Disabled);
        assert_eq!(row.status, SystemTaskStatus::Disabled);
    }
    let edited = scheduler
        .update_task(&task.id, input("提醒妈妈", "new"))
        .await
        .unwrap();
    assert_eq!(task.id, edited.id);
    assert_eq!(edited.status, SystemTaskStatus::Disabled);
    let listed = scheduler.list_tasks().await.unwrap();
    assert_eq!(listed.len(), 2);
    for (id, name) in [(&task.id, "提醒妈妈"), (&other.id, "每周晨会")] {
        assert!(listed.iter().any(|row| &row.id == id
            && row.name == name
            && row.status == SystemTaskStatus::Disabled));
    }
    assert!(scheduler.delete_task(&task.id).await.unwrap());
    assert!(!scheduler.delete_task(&task.id).await.unwrap());
    let remaining = scheduler.list_tasks().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, other.id);
    assert_eq!(remaining[0].name, other.name);
    other
}

#[cfg(all(test, unix))]
pub(super) async fn assert_active_metadata_edit(
    scheduler: &dyn SystemScheduler,
    mut input: CreateSystemTaskInput,
    log: &std::path::Path,
) -> String {
    let with_env = |pairs: [(&str, &str); 2]| {
        let mut input = input.clone();
        let super::types::SystemTaskAction::RunCommand { env, .. } = &mut input.action else {
            unreachable!()
        };
        *env = pairs
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        input
    };
    let task = scheduler
        .create_task(with_env([("A", "1"), ("Z", "2")]))
        .await
        .unwrap();
    input = with_env([("Z", "2"), ("A", "1")]);
    std::fs::write(log, "").unwrap();
    input.name = "周报".into();
    for tags in [vec![], vec!["工作".to_owned()]] {
        input.tags = tags;
        let updated = scheduler
            .update_task(&task.id, input.clone())
            .await
            .unwrap();
        assert_eq!(updated.id, task.id);
        let row = scheduler.get_task(&task.id).await.unwrap().unwrap();
        assert_eq!(row.name, "周报");
        assert_eq!(row.status, SystemTaskStatus::Enabled);
    }
    std::fs::read_to_string(log).unwrap()
}

#[cfg(all(test, unix))]
pub(super) async fn assert_toggle(scheduler: &dyn SystemScheduler, id: &str) {
    assert!(scheduler.enable_task(id).await.unwrap());
    assert_eq!(
        scheduler.get_task(id).await.unwrap().unwrap().status,
        SystemTaskStatus::Enabled
    );
    assert!(scheduler.disable_task(id).await.unwrap());
    assert_eq!(
        scheduler.get_task(id).await.unwrap().unwrap().status,
        SystemTaskStatus::Disabled
    );
}

#[cfg(test)]
pub(super) async fn assert_responsive_listing(
    listing: impl std::future::Future<Output = Result<Vec<SystemTask>>>,
) {
    tokio::pin!(listing);
    tokio::select! {
        biased;
        result = &mut listing => panic!("native listing stalled the runtime until {result:?}"),
        _ = tokio::time::sleep(std::time::Duration::from_millis(10)) => {}
    }
    assert!(listing.await.unwrap().is_empty());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authored_revision_is_independent_of_environment_order_and_run_activity() {
        use crate::scheduler::{
            task_from_input, tests::interval_command_input, SystemTaskAction, SystemTaskStatus,
        };
        let mut task = task_from_input("example", interval_command_input("test"));
        let set_environment = |task: &mut SystemTask, entries: &[(&str, &str)]| {
            let SystemTaskAction::RunCommand { env, .. } = &mut task.action else {
                panic!("expected a command");
            };
            *env = entries
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
        };
        set_environment(
            &mut task,
            &[("CITY", "杭州"), ("REGION", "浙江"), ("MODE", "daily")],
        );
        let first = RegistrationDefinition::try_from(&task)
            .unwrap()
            .revision("example", None);
        task.status = SystemTaskStatus::Running;
        task.last_run_at = Some("2026-10-24T00:00:00Z".into());
        set_environment(
            &mut task,
            &[("MODE", "daily"), ("REGION", "浙江"), ("CITY", "杭州")],
        );
        let active = RegistrationDefinition::try_from(&task).unwrap();
        assert_eq!(active.revision("example", None), first);
        assert_ne!(active.revision("another", None), first);
        set_environment(
            &mut task,
            &[("MODE", "weekly"), ("REGION", "浙江"), ("CITY", "杭州")],
        );
        assert_ne!(
            RegistrationDefinition::try_from(&task)
                .unwrap()
                .revision("example", None),
            first
        );
    }

    #[cfg(unix)]
    #[test]
    fn t091_partial_publication_restores_the_original_pair_and_cleans_staging() {
        use std::fs;
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let paths = ["a.service", "a.timer"].map(|name| dir.path().join(name));
        let mut files = RegistrationFiles::default();
        for path in &paths {
            fs::write(path, b"old").unwrap();
            files.stage(path, Some(b"old"), Some(b"new")).unwrap();
        }
        let inodes = || {
            paths
                .each_ref()
                .map(|path| fs::metadata(path).unwrap().ino())
        };
        let originals = inodes();
        let staged = fs::read_dir(dir.path())
            .unwrap()
            .map(|item| item.unwrap().path())
            .find(|p| {
                p.extension().is_some_and(|ext| ext == "original")
                    && fs::metadata(p).unwrap().ino() == originals[1]
            })
            .unwrap()
            .with_extension("staged");
        fs::remove_file(staged).unwrap();
        assert!(matches!(files.publish(), Err(SchedulerError::Io(_))));
        assert_eq!(fs::read(&paths[0]).unwrap(), b"new");
        assert_eq!(fs::read(&paths[1]).unwrap(), b"old");
        files.rollback().unwrap();
        drop(files);
        assert_eq!(inodes(), originals);
        for path in paths {
            assert_eq!(fs::read(path).unwrap(), b"old");
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn unchanged_100_definitions_are_reused_and_a_replaced_file_is_read_once() {
        use crate::scheduler::{task_from_input, tests::interval_command_input, SystemTaskStatus};
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let cache = TaskFileCache::default();
        let loads = std::cell::Cell::new(0);
        let files: Vec<_> = (0..100)
            .map(|index| {
                let file = dir.path().join(format!("task-{index}"));
                fs::write(&file, "old").unwrap();
                file
            })
            .collect();
        let list = |status| {
            let cache = cache.clone();
            files
                .iter()
                .enumerate()
                .map(|(index, path)| {
                    let id = index.to_string();
                    cache
                        .read(&id, &[path], status, || {
                            loads.set(loads.get() + 1);
                            let input = interval_command_input(&fs::read_to_string(path)?);
                            let mut task = task_from_input(&id, input);
                            task.status = status;
                            Ok(task)
                        })
                        .unwrap()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(list(SystemTaskStatus::Enabled).len(), 100);
        assert_eq!(loads.get(), 100);
        assert!(list(SystemTaskStatus::Disabled)
            .iter()
            .all(|row| row.status == SystemTaskStatus::Disabled));
        assert_eq!(loads.get(), 100);
        let replaced = &files[42];
        let incoming = dir.path().join("new");
        fs::write(&incoming, "new").unwrap();
        let modified = replaced.metadata().unwrap().modified().unwrap();
        fs::File::open(&incoming)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        fs::rename(&incoming, replaced).unwrap();
        assert_eq!(list(SystemTaskStatus::Enabled)[42].name, "new");
        assert_eq!(loads.get(), 101);
        fs::write(replaced, "now").unwrap();
        fs::File::open(replaced)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(list(SystemTaskStatus::Enabled)[42].name, "now");
        assert_eq!(loads.get(), 102);
    }

    #[test]
    fn generate_task_name_uses_portable_bounded_identifier() {
        let generated =
            generate_task_name(&format!("{}{}", "同步任务/../../evil\n🚀", "x".repeat(180)));

        assert!(generated.starts_with(TASK_PREFIX));
        assert!(generated.len() <= 128);
        assert!(generated
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'));
        assert!(!generated.contains(".."));
        assert!(!generated.contains('/'));
        assert!(!generated.contains('\\'));
        assert!(!generated.contains('\n'));
    }

    #[test]
    fn generated_ids_and_legacy_sanitization_distinguish_non_ascii_names() {
        assert_ne!(new_task_name(), new_task_name());
        assert_ne!(
            generate_task_name("每日报告"),
            generate_task_name("每周晨会")
        );
        assert_ne!(
            generate_task_name("Cognia: 每日报告"),
            generate_task_name("Cognia: 每周晨会")
        );
    }

    #[test]
    fn generate_task_name_uses_fallback_for_empty_sanitized_input() {
        assert_eq!(generate_task_name(" \t\n🚀/."), "Cognia_task");
    }

    #[test]
    fn is_cognia_task_accepts_windows_rooted_task_names() {
        assert!(is_cognia_task("Cognia_daily"));
        assert!(is_cognia_task("\\Cognia_daily"));
        assert!(is_cognia_task("\\Folder\\Cognia_daily"));
        assert!(!is_cognia_task("\\Folder\\Other_daily"));
    }

    #[test]
    fn local_cron_zone_accepts_host_and_rejects_another_zone() {
        let local = iana_time_zone::get_timezone().unwrap();
        let other = if local == "America/New_York" {
            "Asia/Tokyo"
        } else {
            "America/New_York"
        };
        assert!(require_local_timezone(None).is_ok());
        assert!(require_local_timezone(Some(&local)).is_ok());
        assert!(require_local_timezone(Some(other)).is_err());
    }

    #[test]
    fn parse_datetime_normalizes_offsets_to_utc() {
        let parsed = parse_datetime("2026-06-22T09:30:00+08:00").expect("valid datetime");

        assert_eq!(parsed.to_rfc3339(), "2026-06-22T01:30:00+00:00");
        assert!(parse_datetime("not-a-date").is_none());
    }
}
