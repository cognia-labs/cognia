//! macOS launchd implementation
//!
//! Uses launchctl and plist files for task scheduling.

#![cfg(target_os = "macos")]

use async_trait::async_trait;
use log::{info, warn};
use plist::{Dictionary, Value};
use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::error::{Result, SchedulerError};
use super::service::{
    control_output, is_cognia_task, RegistrationFiles, RegistrationTarget, TASK_PREFIX,
};
use super::types::{
    derive_trigger_capabilities, validate_open_url, CreateSystemTaskInput, RunLevel,
    SchedulerCapabilities, SystemTask, SystemTaskAction, SystemTaskStatus, SystemTaskTrigger,
    SystemTriggerKind, TaskMetadataState, TaskRunResult, TranslationValidation, TriggerCapability,
};

// Arguments are data, never shell source. The persistent atomic claim makes
// calendar replay (including a later year or reboot) one scheduled attempt.
const ONCE_GUARD: &str = r#"[ "$(/bin/date +%s)" -ge "$1" ] || exit 0
/bin/mkdir -m 700 "$2" 2>/dev/null || exit 0
shift 2
exec "$@""#;

struct AgentPlist {
    xml: String,
    values: Dictionary,
}

impl AgentPlist {
    fn parse(xml: String, id: &str) -> Result<Self> {
        let values = Value::from_reader_xml(xml.as_bytes())
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?
            .into_dictionary()
            .ok_or(SchedulerError::TaskChanged)?;
        if values.get("Label").and_then(Value::as_string) != Some(id) {
            return Err(SchedulerError::TaskChanged);
        }
        for key in ["RunAtLoad", "Disabled"] {
            if values
                .get(key)
                .is_some_and(|value| value.as_boolean().is_none())
            {
                return Err(SchedulerError::InvalidConfig(format!(
                    "Invalid launchd {key} flag"
                )));
            }
        }
        Ok(Self { xml, values })
    }

    fn read(path: &Path, id: &str) -> Result<Self> {
        Self::parse(fs::read_to_string(path)?, id)
    }

    fn enabled_by_default(&self) -> bool {
        self.values.get("Disabled") != Some(&Value::Boolean(true))
    }

    fn on_login(&self) -> bool {
        self.values.get("RunAtLoad") == Some(&Value::Boolean(true))
    }

    fn launch_plan(&self) -> Dictionary {
        let mut plan = self.values.clone();
        for key in ["CogniaDisplayName", "CogniaRegistration", "Disabled"] {
            plan.remove(key);
        }
        plan
    }

    // A kill during bootstrap must leave the complete login job on disk.
    fn session_plist(&self) -> Result<Option<tempfile::TempPath>> {
        if !self.on_login() {
            return Ok(None);
        }
        let mut live = self.values.clone();
        live.remove("RunAtLoad");
        let mut file = tempfile::Builder::new().suffix(".plist").tempfile()?;
        Value::Dictionary(live)
            .to_writer_xml(&mut file)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
        Ok(Some(file.into_temp_path()))
    }
}

/// macOS launchd scheduler implementation
#[derive(Clone)]
pub struct MacOSScheduler {
    /// Whether launchctl is available
    available: bool,
    /// LaunchAgents directory path
    agents_dir: PathBuf,
    /// Command every agent operation runs as `<command…> <args>`. Always
    /// `["launchctl"]` outside tests, which point it at a stub script.
    launchctl_command: Vec<String>,
    definitions: super::service::TaskFileCache,
}

impl MacOSScheduler {
    /// Create a new macOS scheduler instance
    pub fn new() -> Self {
        let available = Self::check_launchctl_available();
        let agents_dir = Self::get_agents_dir();

        info!(
            "macOS scheduler initialized: available={}, dir={:?}",
            available, agents_dir
        );

        Self {
            available,
            agents_dir,
            definitions: Default::default(),
            launchctl_command: vec!["launchctl".to_string()],
        }
    }

    /// A `launchctl` invocation (see `launchctl_command`).
    fn launchctl(&self) -> Command {
        match self.launchctl_command.split_first() {
            Some((program, prefix)) => {
                let mut command = Command::new(program);
                command.args(prefix);
                command
            }
            None => Command::new("launchctl"),
        }
    }

    /// The task a definition describes, loaded under `label`.
    fn task_from_input(label: &str, input: CreateSystemTaskInput) -> SystemTask {
        super::task_from_input(label, input)
    }

    fn install_plist(
        &self,
        task: &mut SystemTask,
        plist_path: &Path,
        content: String,
        previous: Option<(&AgentPlist, bool)>,
    ) -> Result<()> {
        if matches!(&task.trigger, SystemTaskTrigger::Once { .. }) {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(Self::once_marker_root())?;
        }
        let enabled = task.status == SystemTaskStatus::Enabled;
        let login = matches!(task.trigger, SystemTaskTrigger::OnLogon { .. });
        let was_loaded = previous.is_some_and(|(_, loaded)| loaded);
        let load_now = enabled && (previous.is_none() || was_loaded || !login);
        let default_enabled = match previous {
            Some((old, _)) if old.on_login() == login => old.enabled_by_default(),
            _ => enabled,
        };
        let xml = if default_enabled {
            content
        } else {
            content.replacen("<dict>", "<dict>\n    <key>Disabled</key>\n    <true/>", 1)
        };
        let next = AgentPlist::parse(xml, &task.id)?;
        if previous.is_some()
            && !load_now
            && login
            && self.status(&task.id, false, &next)? != task.status
        {
            return Err(SchedulerError::TaskChanged);
        }
        let mut files = RegistrationFiles::default();
        files.stage(
            plist_path,
            previous.map(|(old, _)| old.xml.as_bytes()),
            Some(next.xml.as_bytes()),
        )?;
        let reload =
            previous.filter(|(old, loaded)| *loaded && old.launch_plan() != next.launch_plan());
        let (restore, replacement) = match reload {
            Some((old, _)) => (old.session_plist()?, next.session_plist()?),
            None => (None, None),
        };
        let restore_job = || {
            self.bootstrap(restore.as_deref().unwrap_or(plist_path))?;
            self.require_loaded(&task.id, true)
        };
        if reload.is_some() {
            files.check()?;
            if let Err(error) = self.bootout(&task.id) {
                let inventory = self.loaded_agents();
                files.check()?;
                if !inventory?.contains(&task.id) {
                    restore_job()?;
                    files.check()?;
                }
                return Err(error);
            }
        }

        let mut submitted = false;
        let mut accepted = false;
        let install = files.publish().and_then(|()| {
            if load_now && (!was_loaded || reload.is_some()) {
                submitted = true;
                self.bootstrap(replacement.as_deref().unwrap_or(plist_path))?;
                accepted = true;
                if !self.loaded_agents()?.contains(&task.id) {
                    accepted = false;
                    return Err(SchedulerError::TaskChanged);
                }
            } else if previous.is_some() && self.loaded_agents()?.contains(&task.id) != load_now {
                return Err(SchedulerError::TaskChanged);
            }
            files.check()
        });
        if let Err(error) = install {
            // launchd reads a login replacement from its session copy. A label
            // seen after an uncertain reply cannot authorize stopping that job.
            let allow_restart = !submitted
                || replacement.is_some()
                || files.prepare_rollback(
                    || {
                        self.loaded_agents()
                            .map(|labels| !labels.contains(&task.id))
                    },
                    || {
                        if !accepted {
                            return Err(SchedulerError::TaskChanged);
                        }
                        self.bootout(&task.id)
                    },
                )?;
            files.rollback()?;
            if reload.is_some() && allow_restart {
                if replacement.is_some() && self.loaded_agents()?.contains(&task.id) {
                    return Err(SchedulerError::TaskChanged);
                }
                files.check()?;
                restore_job()?;
                files.check()?;
            }
            return Err(error);
        }
        task.native_definition = Some(super::service::native_definition(&[next.xml.as_bytes()]));
        Ok(())
    }

    fn domain() -> String {
        format!("gui/{}", unsafe { libc::geteuid() })
    }

    fn control(
        &self,
        action: &str,
        args: impl IntoIterator<Item = impl AsRef<std::ffi::OsStr>>,
    ) -> Result<String> {
        if !self.available {
            return Err(SchedulerError::NotAvailable("launchd not available".into()));
        }
        let mut command = self.launchctl();
        command.arg(action).args(args);
        let output = control_output(command, None)?;
        if !output.status.success() {
            return Err(SchedulerError::Platform(format!(
                "launchctl {action} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn bootstrap(&self, path: &Path) -> Result<()> {
        self.control("bootstrap", [Path::new(&Self::domain()), path])?;
        Ok(())
    }

    fn bootout(&self, id: &str) -> Result<()> {
        self.control("bootout", [format!("{}/{id}", Self::domain())])?;
        self.require_loaded(id, false)
    }

    fn require_loaded(&self, id: &str, loaded: bool) -> Result<()> {
        if self.loaded_agents()?.contains(id) != loaded {
            return Err(SchedulerError::Platform(format!(
                "Unexpected launchd registration state for {id}"
            )));
        }
        Ok(())
    }

    fn overrides(&self) -> Result<HashMap<String, bool>> {
        let output = self.control("print-disabled", [Self::domain()])?;
        let malformed =
            || SchedulerError::Platform("Incomplete launchctl print-disabled response".into());
        let entries = output
            .trim()
            .strip_prefix("disabled services = {")
            .and_then(|rest| rest.strip_suffix('}'))
            .ok_or_else(malformed)?;
        let mut overrides = HashMap::new();
        for line in entries.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let (name, value) = line.rsplit_once(" => ").ok_or_else(malformed)?;
            let label = name
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .ok_or_else(malformed)?;
            if Self::label_to_task(label).is_some() {
                let enabled = match value {
                    "enabled" => true,
                    "disabled" => false,
                    _ => return Err(malformed()),
                };
                overrides.insert(label.to_string(), enabled);
            }
        }
        Ok(overrides)
    }

    fn loaded_agents(&self) -> Result<std::collections::HashSet<String>> {
        let text = self.control("list", std::iter::empty::<&str>())?;
        let mut lines = text.lines().filter(|l| !l.trim().is_empty());
        let malformed = || SchedulerError::Platform("Incomplete launchctl list response".into());
        if !lines
            .next()
            .is_some_and(|line| line.split_whitespace().eq(["PID", "Status", "Label"]))
        {
            return Err(malformed());
        }
        let mut agents = std::collections::HashSet::new();
        for line in lines {
            let mut fields = line.split_whitespace();
            let pid = fields.next().ok_or_else(malformed)?;
            let status = fields.next().ok_or_else(malformed)?;
            let label = fields.next().ok_or_else(malformed)?;
            if (pid != "-" && pid.parse::<u32>().is_err())
                || (status != "-" && status.parse::<i32>().is_err())
            {
                return Err(malformed());
            }
            if Self::label_to_task(label).is_some() {
                agents.insert(label.to_string());
            }
        }
        Ok(agents)
    }

    fn owned_plist(&self, id: &str) -> Result<PathBuf> {
        if Self::label_to_task(id).is_none() {
            return Err(SchedulerError::InvalidConfig(
                "Unknown launch agent label".into(),
            ));
        }
        Ok(self.agents_dir.join(format!("{id}.plist")))
    }

    fn agent_file(&self, id: &str) -> Result<Option<(PathBuf, bool)>> {
        let path = self.owned_plist(id)?;
        let loaded = self.loaded_agents()?.contains(id);
        match (path.try_exists()?, loaded) {
            (true, _) => Ok(Some((path, loaded))),
            (false, false) => Ok(None),
            (false, true) => Err(SchedulerError::Platform(
                "Loaded agent is missing its plist".into(),
            )),
        }
    }

    fn activation_status(
        &self,
        id: &str,
        loaded: bool,
        enabled_at_login: bool,
        cache: &mut Option<HashMap<String, bool>>,
    ) -> Result<SystemTaskStatus> {
        if loaded {
            return Ok(SystemTaskStatus::Enabled);
        }
        let overrides = match cache {
            Some(current) => current,
            None => cache.insert(self.overrides()?),
        };
        Ok(SystemTaskStatus::from_enabled(
            overrides.get(id).copied().unwrap_or(enabled_at_login),
        ))
    }

    fn status(&self, id: &str, loaded: bool, job: &AgentPlist) -> Result<SystemTaskStatus> {
        self.activation_status(
            id,
            loaded,
            job.on_login() && job.enabled_by_default(),
            &mut None,
        )
    }

    fn set_override(&self, id: &str, enabled: bool) -> Result<()> {
        let action = if enabled { "enable" } else { "disable" };
        self.control(action, [format!("{}/{id}", Self::domain())])?;
        if self.overrides()?.get(id) != Some(&enabled) {
            return Err(SchedulerError::Platform(format!(
                "launchctl {action} did not take effect for {id}"
            )));
        }
        Ok(())
    }

    fn supported_action(&self, job: &AgentPlist) -> Result<SystemTaskAction> {
        let action = Self::parse_action_from_plist(&job.values).ok_or_else(|| {
            SchedulerError::InvalidConfig(
                "This launch agent cannot be represented by a single scheduled action".into(),
            )
        })?;
        super::service::NativeScheduler::capabilities(self).check_action(&action)?;
        Ok(action)
    }

    fn set_enabled(&self, target: &RegistrationTarget, enabled: bool) -> Result<bool> {
        let id = &target.id;
        let Some((path, loaded)) = self.agent_file(id)? else {
            return target.missing();
        };
        let job = AgentPlist::read(&path, id)?;
        let overrides = self.overrides()?;
        let persistent = overrides
            .get(id)
            .copied()
            .unwrap_or_else(|| job.enabled_by_default());
        let status = self.activation_status(
            id,
            loaded,
            job.on_login() && job.enabled_by_default(),
            &mut Some(overrides),
        )?;
        target.verify_files(status, &[job.xml.as_bytes()])?;
        if enabled {
            self.supported_action(&job)?;
        }
        let session = if enabled && !loaded {
            job.session_plist()?
        } else {
            None
        };
        let mut files = RegistrationFiles::default();
        files.stage(&path, Some(job.xml.as_bytes()), Some(job.xml.as_bytes()))?;
        let apply = || {
            if persistent != enabled {
                self.set_override(id, enabled)?;
                files.check()?;
            }
            if enabled && !loaded {
                self.bootstrap(session.as_deref().unwrap_or(&path))?;
                self.require_loaded(id, true)?;
            } else if !enabled && loaded {
                self.bootout(id)?;
            }
            files.check()
        };
        if let Err(error) = apply() {
            if enabled
                && !persistent
                && !self.loaded_agents()?.contains(id)
                && self.overrides()?.get(id) == Some(&true)
            {
                files.check()?;
                self.set_override(id, false)?;
            }
            return Err(error);
        }
        Ok(true)
    }

    /// Remove the one-attempt claim of a one-time plist (only an empty
    /// directory at the exact owned UUID path), as deleting the plist does.
    fn remove_once_marker(content: &Dictionary) -> std::io::Result<()> {
        if let Some(marker) =
            Self::once_guard_marker(content, &Self::extract_program_arguments(content))
        {
            match fs::remove_dir(marker) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn cleanup_claim(id: &str, content: &Dictionary) {
        if let Err(error) = Self::remove_once_marker(content) {
            warn!("Could not remove the one-time claim of {id}: {error}");
        }
    }

    fn replace_plist(&self, task: &mut SystemTask, target: &RegistrationTarget) -> Result<()> {
        let path = self.owned_plist(&task.id)?;
        if !path.try_exists()? {
            return Err(SchedulerError::TaskNotFound(task.id.clone()));
        }
        let previous = AgentPlist::read(&path, &task.id)?;
        self.supported_action(&previous)?;
        let prior_trigger = Self::parse_trigger_from_plist(&previous.values);
        if let Some(trigger) = &prior_trigger {
            task.trigger.preserve_interval_start(trigger);
        }
        let claim = match (&prior_trigger, &task.trigger) {
            (
                Some(SystemTaskTrigger::Once { run_at: old }),
                SystemTaskTrigger::Once { run_at: new },
            ) if Self::once_datetime(old)? == Self::once_datetime(new)? => Self::once_guard_marker(
                &previous.values,
                &Self::extract_program_arguments(&previous.values),
            ),
            _ => None,
        };
        let keep_claim = claim.is_some();
        let content = Self::render_plist(task, claim)?;
        let was_loaded = self.loaded_agents()?.contains(&task.id);
        task.status = self.status(&task.id, was_loaded, &previous)?;
        target.verify_files(task.status, &[previous.xml.as_bytes()])?;
        self.install_plist(task, &path, content, Some((&previous, was_loaded)))?;
        self.definitions.remove(&task.id);
        if !keep_claim {
            Self::cleanup_claim(&task.id, &previous.values);
        }
        Ok(())
    }

    /// Check if launchctl is available
    fn check_launchctl_available() -> bool {
        let mut command = Command::new("launchctl");
        command.arg("list");
        control_output(command, None)
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// Get the LaunchAgents directory for current user
    fn get_agents_dir() -> PathBuf {
        dirs::home_dir()
            .map(|h| h.join("Library").join("LaunchAgents"))
            .unwrap_or_else(|| PathBuf::from("/tmp"))
    }

    /// Generate plist filename for a task
    fn plist_path(&self, task_name: &str) -> PathBuf {
        let label = Self::task_to_label(task_name);
        self.agents_dir.join(format!("{}.plist", label))
    }

    /// Convert task name to launchd label
    fn task_to_label(task_name: &str) -> String {
        format!("com.cognia.task.{}", task_name.replace(' ', "_"))
    }

    /// Convert a launchd label back to a Cognia task display name, or `None`
    /// when the label is not a Cognia-owned task. Applies the same
    /// `is_cognia_task` ownership gate the Windows backend uses when listing
    /// tasks, so foreign LaunchAgents that merely share our reverse-DNS prefix
    /// are skipped. The internal `TASK_PREFIX` (`Cognia_`) body marker is
    /// stripped from legacy display names.
    fn label_to_task(label: &str) -> Option<String> {
        let body = label.strip_prefix("com.cognia.task.")?;
        if !is_cognia_task(body) || body.contains(['/', '\\']) {
            return None;
        }
        Some(
            body.strip_prefix(TASK_PREFIX)
                .unwrap_or(body)
                .replace('_', " "),
        )
    }

    async fn capture_manual_output(
        stream: impl tokio::io::AsyncRead + Unpin,
    ) -> std::io::Result<String> {
        use tokio::io::AsyncReadExt;
        const LIMIT: usize = 64 * 1024;
        const TRUNCATED: &str = "\n[truncated]";
        let mut limited = stream.take((LIMIT + 1) as u64);
        let mut bytes = Vec::new();
        limited.read_to_end(&mut bytes).await?;
        if bytes.len() > LIMIT {
            tokio::io::copy(&mut limited.into_inner(), &mut tokio::io::sink()).await?;
        }
        let mut text = String::from_utf8_lossy(&bytes).into_owned();
        if text.len() > LIMIT {
            text.truncate(text.floor_char_boundary(LIMIT - TRUNCATED.len()));
            text.push_str(TRUNCATED);
        }
        Ok(text)
    }

    fn translate_trigger(trigger: &SystemTaskTrigger) -> Result<(String, String)> {
        let mut plist = String::new();
        let summary = match trigger {
            SystemTaskTrigger::Cron {
                expression,
                timezone,
            } => {
                super::service::require_local_timezone(timezone.as_deref())?;
                let calendar = Self::cron_to_calendar_interval(expression)?;
                plist.push_str("    <key>CogniaCronExpression</key>\n");
                plist.push_str(&format!(
                    "    <string>{}</string>\n",
                    Self::escape_xml(expression)
                ));
                plist.push_str("    <key>StartCalendarInterval</key>\n");
                plist.push_str(&calendar);
                format!("launchd: StartCalendarInterval from '{}'", expression)
            }
            SystemTaskTrigger::Interval { seconds, start_at } => {
                if let Some(start) = start_at {
                    let encoded = serde_json::to_string(trigger)
                        .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
                    plist.push_str("    <key>CogniaIntervalTrigger</key>\n");
                    plist.push_str(&format!(
                        "    <string>{}</string>\n",
                        Self::escape_xml(&encoded)
                    ));
                    plist.push_str("    <key>StartCalendarInterval</key>\n    <array>\n");
                    let minutes = Self::interval_minutes(*seconds, *start)?;
                    for minute in &minutes {
                        plist.push_str(&format!(
                            "        <dict><key>Minute</key><integer>{minute}</integer></dict>\n"
                        ));
                    }
                    plist.push_str("    </array>\n");
                    format!("launchd: StartCalendarInterval Minute={minutes:?}")
                } else {
                    if *seconds == 0 {
                        return Err(SchedulerError::InvalidConfig(
                            "StartInterval must be positive".into(),
                        ));
                    }
                    plist.push_str(&format!(
                        "    <key>StartInterval</key>\n    <integer>{}</integer>\n",
                        seconds
                    ));
                    format!("launchd: StartInterval = {}", seconds)
                }
            }
            SystemTaskTrigger::OnBoot { .. } => {
                return Err(SchedulerError::InvalidConfig(
                    "Boot-level triggers require system daemon scope (LaunchDaemons). Cognia operates as a user agent. Use 'on_logon' instead.".to_string(),
                ));
            }
            SystemTaskTrigger::OnLogon { user } => {
                if user.as_ref().is_some_and(|user| !user.trim().is_empty()) {
                    return Err(SchedulerError::InvalidConfig("macOS login tasks only support the current user. Leave the user field empty.".into()));
                }
                plist.push_str("    <key>RunAtLoad</key>\n    <true/>\n");
                "launchd: RunAtLoad = true".to_string()
            }
            SystemTaskTrigger::Once { run_at } => {
                let dt = Self::once_calendar_time(run_at)?;
                plist.push_str("    <key>CogniaOnceRunAt</key>\n");
                plist.push_str(&format!(
                    "    <string>{}</string>\n",
                    Self::escape_xml(run_at)
                ));
                plist.push_str("    <key>StartCalendarInterval</key>\n    <dict>\n");
                for (key, value) in [
                    ("Month", dt.month()),
                    ("Day", dt.day()),
                    ("Hour", dt.hour()),
                    ("Minute", dt.minute()),
                ] {
                    plist.push_str(&format!(
                        "        <key>{key}</key>\n        <integer>{value}</integer>\n"
                    ));
                }
                plist.push_str("    </dict>\n");
                format!(
                    "launchd: local StartCalendarInterval Month={} Day={} Hour={} Minute={} with absolute-time and persistent once guard",
                    dt.month(), dt.day(), dt.hour(), dt.minute()
                )
            }
            SystemTaskTrigger::OnEvent { .. } => {
                return Err(SchedulerError::InvalidConfig(
                    "Event-based triggers are not supported on macOS via launchd.".into(),
                ));
            }
        };
        Ok((plist, summary))
    }

    /// Generate plist content for a task
    fn generate_plist(task: &SystemTask) -> Result<String> {
        Self::render_plist(task, None)
    }

    fn render_plist(task: &SystemTask, claim: Option<PathBuf>) -> Result<String> {
        let label = &task.id;
        let (mut program, mut args) = Self::build_program_args(&task.action)?;
        if let SystemTaskTrigger::Once { run_at } = &task.trigger {
            let dt = Self::once_datetime(run_at)?;
            let marker = claim
                .unwrap_or_else(|| Self::once_marker_root().join(uuid::Uuid::new_v4().to_string()));
            let mut guarded = vec![
                "-c".to_string(),
                ONCE_GUARD.to_string(),
                "cognia-once".to_string(),
                Self::once_epoch(&dt).to_string(),
                marker.to_string_lossy().into_owned(),
                program,
            ];
            guarded.append(&mut args);
            program = "/bin/sh".to_string();
            args = guarded;
        }

        let mut plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{}</string>
    <key>CogniaDisplayName</key>
    <string>{}</string>
    <key>CogniaRegistration</key>
    <string>{}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{}</string>
"#,
            Self::escape_xml(label),
            Self::escape_xml(&task.name),
            uuid::Uuid::new_v4(),
            Self::escape_xml(&program)
        );

        for arg in args {
            plist.push_str(&format!(
                "        <string>{}</string>\n",
                Self::escape_xml(&arg)
            ));
        }

        plist.push_str("    </array>\n");

        let (trigger, _) = Self::translate_trigger(&task.trigger)?;
        plist.push_str(&trigger);

        // Working directory
        if let SystemTaskAction::RunCommand {
            working_dir: Some(dir),
            ..
        } = &task.action
        {
            plist.push_str(&format!(
                "    <key>WorkingDirectory</key>\n    <string>{}</string>\n",
                Self::escape_xml(dir)
            ));
        }

        // Environment variables
        let env = match &task.action {
            SystemTaskAction::RunCommand { env, .. } => Some(env),
            _ => None,
        };

        if let Some(env) = env {
            if !env.is_empty() {
                plist.push_str("    <key>EnvironmentVariables</key>\n    <dict>\n");
                for (k, v) in env {
                    plist.push_str(&format!(
                        "        <key>{}</key>\n        <string>{}</string>\n",
                        Self::escape_xml(k),
                        Self::escape_xml(v)
                    ));
                }
                plist.push_str("    </dict>\n");
            }
        }

        // Standard output/error logging
        let log_dir = dirs::home_dir()
            .map(|h| h.join("Library").join("Logs").join("Cognia"))
            .unwrap_or_else(|| PathBuf::from("/tmp"));

        plist.push_str(&format!(
            "    <key>StandardOutPath</key>\n    <string>{}/task-{}.stdout.log</string>\n",
            Self::escape_xml(&log_dir.to_string_lossy()),
            Self::escape_xml(&task.id)
        ));
        plist.push_str(&format!(
            "    <key>StandardErrorPath</key>\n    <string>{}/task-{}.stderr.log</string>\n",
            Self::escape_xml(&log_dir.to_string_lossy()),
            Self::escape_xml(&task.id)
        ));

        plist.push_str("</dict>\n</plist>\n");

        Ok(plist)
    }

    fn once_marker_root() -> PathBuf {
        dirs::data_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("Cognia/scheduler-once")
    }

    fn once_datetime(run_at: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
        chrono::DateTime::parse_from_rfc3339(run_at)
            .map_err(|e| SchedulerError::InvalidConfig(format!("Invalid datetime: {e}")))
    }

    fn once_epoch(dt: &chrono::DateTime<chrono::FixedOffset>) -> i64 {
        dt.timestamp() + i64::from(dt.timestamp_subsec_nanos() != 0)
    }

    fn interval_minutes(seconds: u64, start: chrono::DateTime<chrono::Utc>) -> Result<Vec<u32>> {
        if seconds == 0
            || !seconds.is_multiple_of(60)
            || 3600 % seconds != 0
            || start.second() != 0
            || start.nanosecond() != 0
        {
            return Err(SchedulerError::InvalidConfig(
                "An anchored launchd interval needs a whole-minute start and must divide an hour evenly".into()
            ));
        }
        let step = (seconds / 60) as u32;
        let first = start.with_timezone(&chrono::Local).minute() % step;
        Ok((first..60).step_by(step as usize).collect())
    }

    fn once_calendar_time(run_at: &str) -> Result<chrono::DateTime<chrono::Local>> {
        let dt = Self::once_datetime(run_at)?;
        let epoch = Self::once_epoch(&dt);
        let minute = epoch.div_euclid(60) * 60 + if epoch.rem_euclid(60) != 0 { 60 } else { 0 };
        chrono::DateTime::from_timestamp(minute, 0)
            .map(|utc| utc.with_timezone(&chrono::Local))
            .ok_or_else(|| {
                SchedulerError::InvalidConfig("Datetime is outside launchd range".to_string())
            })
    }

    fn once_guard_marker(content: &Dictionary, args: &[String]) -> Option<PathBuf> {
        let run_at = content.get("CogniaOnceRunAt")?.as_string()?;
        let epoch = Self::once_epoch(&Self::once_datetime(run_at).ok()?);
        if args.len() < 7
            || args[0] != "/bin/sh"
            || args[1] != "-c"
            || args[2] != ONCE_GUARD
            || args[3] != "cognia-once"
            || args[4] != epoch.to_string()
        {
            return None;
        }
        let marker = PathBuf::from(&args[5]);
        (marker.parent() == Some(Self::once_marker_root().as_path())
            && marker
                .file_name()
                .and_then(|s| s.to_str())
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
                .is_some())
        .then_some(marker)
    }

    /// Build program and arguments from action
    fn build_program_args(action: &SystemTaskAction) -> Result<(String, Vec<String>)> {
        match action {
            SystemTaskAction::ExecuteScript { .. } => Err(SchedulerError::NotAvailable(
                super::types::SCRIPT_UNAVAILABLE.into(),
            )),
            SystemTaskAction::RunCommand { command, args, .. } => {
                Ok((command.clone(), args.clone()))
            }
            SystemTaskAction::LaunchApp { path, args } => Ok((path.clone(), args.clone())),
            SystemTaskAction::OpenUrl { url } => {
                validate_open_url(url).map_err(SchedulerError::InvalidConfig)?;
                // `/usr/bin/open` routes to the registered handler: the Cognia
                // bundle for `cognia://`, the default browser for https.
                Ok(("/usr/bin/open".to_string(), vec![url.clone()]))
            }
        }
    }

    /// Escape XML special characters
    fn escape_xml(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;")
    }

    /// Convert cron expression to launchd CalendarInterval
    fn cron_to_calendar_interval(expression: &str) -> Result<String> {
        let parts: Vec<&str> = expression.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(SchedulerError::InvalidCron(format!(
                "launchd requires exactly 5 fields, got {}",
                parts.len()
            )));
        }

        let (minute, hour, day, month, weekday) =
            (parts[0], parts[1], parts[2], parts[3], parts[4]);

        let mut dict = String::from("    <dict>\n");
        for (key, field, min, max) in [
            ("Minute", minute, 0, 59),
            ("Hour", hour, 0, 23),
            ("Day", day, 1, 31),
            ("Month", month, 1, 12),
            ("Weekday", weekday, 0, 7),
        ] {
            if let Some(value) = Self::parse_cron_field(field, key, min, max)? {
                dict.push_str(&format!(
                    "        <key>{key}</key>\n        <integer>{value}</integer>\n"
                ));
            }
        }

        dict.push_str("    </dict>\n");
        Ok(dict)
    }

    /// Parse a launchd-representable cron field without treating parse failure
    /// as a wildcard. launchd's omitted keys mean wildcard, so accepting an
    /// unsupported range/list/step here would silently increase frequency.
    fn parse_cron_field(field: &str, name: &str, min: u32, max: u32) -> Result<Option<u32>> {
        if field == "*" {
            return Ok(None);
        }
        let value = field.parse::<u32>().map_err(|_| {
            SchedulerError::InvalidCron(format!(
                "launchd cannot represent {name} field '{field}'; only '*' or one fixed value is supported"
            ))
        })?;
        if !(min..=max).contains(&value) {
            return Err(SchedulerError::InvalidCron(format!(
                "{name} field '{field}' is outside {min}..={max}"
            )));
        }
        Ok(Some(value))
    }

    fn extract_program_arguments(job: &Dictionary) -> Vec<String> {
        job.get("ProgramArguments")
            .and_then(Value::as_array)
            .and_then(|argv| {
                argv.iter()
                    .map(|v| v.as_string().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn parse_env_vars(job: &Dictionary) -> HashMap<String, String> {
        job.get("EnvironmentVariables")
            .and_then(Value::as_dictionary)
            .into_iter()
            .flat_map(|env| env.iter())
            .filter_map(|(k, v)| Some((k.clone(), v.as_string()?.to_owned())))
            .collect()
    }

    fn arg_value(args: &[String], key: &str) -> Option<String> {
        super::arg_value(args, key)
    }

    fn parse_action_from_plist(content: &Dictionary) -> Option<SystemTaskAction> {
        let mut args = Self::extract_program_arguments(content);
        let scheduled = ["StartInterval", "StartCalendarInterval"]
            .iter()
            .filter(|key| content.contains_key(key))
            .count()
            + usize::from(content.get("RunAtLoad") == Some(&Value::Boolean(true)));
        if scheduled > 1
            || [
                "BundleProgram",
                "LaunchEvents",
                "MachServices",
                "Sockets",
                "WatchPaths",
                "QueueDirectories",
                "StartOnMount",
            ]
            .iter()
            .any(|key| content.contains_key(key))
            || content.get("OnDemand") == Some(&Value::Boolean(false))
            || content
                .get("KeepAlive")
                .is_some_and(|value| value.as_boolean() != Some(false))
        {
            return None;
        }
        if let Some(program) = content.get("Program") {
            let path = program.as_string()?;
            if !content.contains_key("ProgramArguments") {
                args.push(path.to_owned());
            } else if args.first()?.as_str() != path {
                return None;
            }
        }
        if Self::once_guard_marker(content, &args).is_some() {
            args = args.split_off(6);
        }
        if args.first()?.trim().is_empty() {
            return None;
        }

        let working_dir = content
            .get("WorkingDirectory")
            .and_then(Value::as_string)
            .map(str::to_owned);
        let env = Self::parse_env_vars(content);
        let command = args.first()?.clone();
        let command_args = args.get(1..).unwrap_or(&[]).to_vec();

        if command_args.iter().any(|arg| arg == "execute-script") {
            let language = Self::arg_value(&command_args, "--language")
                .unwrap_or_else(|| "unknown".to_string());
            let timeout_secs = Self::arg_value(&command_args, "--timeout")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(300);
            let memory_mb = Self::arg_value(&command_args, "--memory")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(512);
            let use_sandbox = command_args.iter().any(|arg| arg == "--sandbox");
            let code_b64 = Self::arg_value(&command_args, "--code-b64").unwrap_or_default();
            let code = if code_b64.is_empty() {
                String::new()
            } else {
                base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    code_b64.as_bytes(),
                )
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .unwrap_or_default()
            };

            return Some(SystemTaskAction::ExecuteScript {
                language,
                code,
                working_dir,
                args: vec![],
                env,
                timeout_secs,
                memory_mb,
                use_sandbox,
            });
        }

        Some(SystemTaskAction::RunCommand {
            command,
            args: command_args,
            working_dir,
            env,
        })
    }

    fn parse_trigger_from_plist(content: &Dictionary) -> Option<SystemTaskTrigger> {
        if content.get("RunAtLoad") == Some(&Value::Boolean(true)) {
            return Some(SystemTaskTrigger::OnLogon { user: None });
        }
        if let Some(encoded) = content
            .get("CogniaIntervalTrigger")
            .and_then(Value::as_string)
        {
            return serde_json::from_str(encoded).ok();
        }
        if let Some(interval) = content
            .get("StartInterval")
            .and_then(Value::as_unsigned_integer)
        {
            return Some(SystemTaskTrigger::Interval {
                seconds: interval,
                start_at: None,
            });
        }

        if let Some(expression) = content
            .get("CogniaCronExpression")
            .and_then(Value::as_string)
        {
            return Some(SystemTaskTrigger::Cron {
                expression: expression.to_owned(),
                // launchd evaluates calendar intervals in the host's local timezone.
                timezone: None,
            });
        }

        if let Some(run_at) = content.get("CogniaOnceRunAt").and_then(Value::as_string) {
            Self::once_datetime(run_at).ok()?;
            return Some(SystemTaskTrigger::Once {
                run_at: run_at.into(),
            });
        }

        let calendar = content.get("StartCalendarInterval")?.as_dictionary()?;
        let number = |key: &str| calendar.get(key).and_then(Value::as_unsigned_integer);
        let minute = number("Minute");
        let hour = number("Hour");
        let day = number("Day");
        let month = number("Month");

        if let (Some(minute), Some(hour), Some(day), Some(month)) = (minute, hour, day, month) {
            let year = chrono::Utc::now().year();
            let run_at = format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:00Z");
            return Some(SystemTaskTrigger::Once { run_at });
        }

        if let (Some(minute), Some(hour)) = (minute, hour) {
            return Some(SystemTaskTrigger::Cron {
                expression: format!("{minute} {hour} * * *"),
                timezone: None,
            });
        }

        None
    }

    fn load_task_from_plist(
        &self,
        path: &std::path::Path,
        label: &str,
        fallback_name: String,
        loaded: bool,
        overrides: &mut Option<HashMap<String, bool>>,
    ) -> Result<SystemTask> {
        let mut task = self.definitions.read(label, &[path], None, || {
            let job = AgentPlist::read(path, label)?;
            let status = SystemTaskStatus::from_enabled(job.enabled_by_default());
            let name = job
                .values
                .get("CogniaDisplayName")
                .and_then(Value::as_string)
                .map(str::to_owned)
                .unwrap_or(fallback_name);
            let parsed_trigger = Self::parse_trigger_from_plist(&job.values);
            let parsed_action = Self::parse_action_from_plist(&job.values);
            let metadata_state = if parsed_trigger.is_some() && parsed_action.is_some() {
                TaskMetadataState::Full
            } else {
                TaskMetadataState::Degraded
            };

            Ok(SystemTask {
                id: label.to_string(),
                name,
                description: None,
                trigger: parsed_trigger.unwrap_or(SystemTaskTrigger::Interval {
                    seconds: 0,
                    start_at: None,
                }),
                action: parsed_action.unwrap_or(SystemTaskAction::RunCommand {
                    command: String::new(),
                    args: vec![],
                    working_dir: None,
                    env: HashMap::new(),
                }),
                run_level: RunLevel::User,
                status,
                requires_admin: false,
                tags: vec![],
                created_at: None,
                updated_at: None,
                last_run_at: None,
                next_run_at: None,
                last_result: None,
                metadata_state,
                registration_revision: None,
                registration_identity: None,
                native_definition: Some(super::service::native_definition(&[job.xml.as_bytes()])),
            })
        })?;
        task.status = self.activation_status(
            label,
            loaded,
            matches!(task.trigger, SystemTaskTrigger::OnLogon { .. })
                && task.status == SystemTaskStatus::Enabled,
            overrides,
        )?;
        Ok(task)
    }
}

impl Default for MacOSScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl super::service::NativeScheduler for MacOSScheduler {
    fn capabilities(&self) -> SchedulerCapabilities {
        let trigger_caps = self.get_trigger_capabilities();
        let supported_triggers = trigger_caps
            .iter()
            .filter(|tc| tc.available)
            .map(|tc| tc.trigger_type.clone())
            .collect();
        SchedulerCapabilities {
            os: "macos".to_string(),
            backend: "launchd".to_string(),
            available: self.available,
            can_elevate: false, // User-level agents only
            supported_triggers,
            trigger_capabilities: trigger_caps,
            supported_actions: super::types::native_action_kinds(),
            max_tasks: 0,
        }
    }

    fn is_available(&self) -> bool {
        self.available
    }

    fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "launchd not available".to_string(),
            ));
        }

        // Ensure agents directory exists
        fs::create_dir_all(&self.agents_dir)?;

        let task_name = super::service::new_task_name();
        let label = Self::task_to_label(&task_name);
        let plist_path = self.plist_path(&task_name);

        // Check if already exists
        if plist_path.exists() {
            return Err(SchedulerError::TaskAlreadyExists(task_name));
        }

        let mut task = Self::task_from_input(&label, input);
        let plist_content = Self::generate_plist(&task)?;
        self.install_plist(&mut task, &plist_path, plist_content, None)?;

        info!("Created macOS task: {}", label);
        Ok(task)
    }

    fn update_task(
        &self,
        target: &RegistrationTarget,
        input: CreateSystemTaskInput,
    ) -> Result<SystemTask> {
        let id = &target.id;
        let mut task = Self::task_from_input(id, input);
        self.replace_plist(&mut task, target)?;
        info!("Updated macOS task: {}", id);
        Ok(task)
    }

    fn delete_task(&self, target: &RegistrationTarget) -> Result<bool> {
        let id = &target.id;
        let Some((path, loaded)) = self.agent_file(id)? else {
            return target.missing();
        };
        let job = AgentPlist::read(&path, id)?;
        target.verify_files(self.status(id, loaded, &job)?, &[job.xml.as_bytes()])?;
        let mut files = RegistrationFiles::default();
        files.stage(&path, Some(job.xml.as_bytes()), None)?;
        if loaded {
            self.bootout(id)?;
        }
        let removal = files.publish().and_then(|()| {
            if self.agent_file(id)?.is_some() {
                return Err(SchedulerError::TaskChanged);
            }
            files.check()
        });
        if let Err(error) = removal {
            files.rollback()?;
            return Err(error);
        }
        self.definitions.remove(id);
        Self::cleanup_claim(id, &job.values);
        info!("Deleted macOS task: {}", id);
        Ok(true)
    }

    fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        let Some((path, loaded)) = self.agent_file(id)? else {
            return Ok(None);
        };
        let name =
            Self::label_to_task(id).ok_or_else(|| SchedulerError::TaskNotFound(id.to_string()))?;
        self.load_task_from_plist(&path, id, name, loaded, &mut None)
            .map(Some)
    }

    fn definition_revision(&self, id: &str) -> Result<super::service::RegistrationDefinition> {
        let path = self.owned_plist(id)?;
        let loaded = self.loaded_agents()?.contains(id);
        let job = AgentPlist::read(&path, id)?;
        Ok(super::service::RegistrationDefinition::new(
            self.status(id, loaded, &job)?,
            super::service::native_definition(&[job.xml.as_bytes()]),
        ))
    }

    fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        let mut loaded = self.loaded_agents()?;
        let mut overrides = None;
        let mut tasks = Vec::new();
        if self.agents_dir.try_exists()? {
            for entry in fs::read_dir(&self.agents_dir)? {
                let path = entry?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("plist") {
                    continue;
                }
                let Some(label) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Some(name) = Self::label_to_task(label) else {
                    continue;
                };
                tasks.push(self.load_task_from_plist(
                    &path,
                    label,
                    name,
                    loaded.remove(label),
                    &mut overrides,
                )?);
            }
        }
        if !loaded.is_empty() {
            return Err(SchedulerError::Platform(
                "Loaded Cognia agent is missing its plist".into(),
            ));
        }
        tasks.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        self.definitions.retain_listed(&tasks);
        Ok(tasks)
    }

    fn set_task_enabled(&self, target: &RegistrationTarget, enabled: bool) -> Result<bool> {
        self.set_enabled(target, enabled)
    }

    async fn start_task_now(
        &self,
        target: RegistrationTarget,
    ) -> Result<super::service::TaskLaunch> {
        let id = target.id.clone();
        let start = std::time::Instant::now();

        // A login label can be unloaded or still have old argv. Manual runs
        // use the approved snapshot and never consume the one-time claim.
        let direct = self
            .with_task(&id, move |scheduler, id| {
                let path = scheduler.owned_plist(id)?;
                let loaded = if target.is_reviewed() {
                    Some(scheduler.loaded_agents()?.contains(id))
                } else {
                    None
                };
                let job = AgentPlist::read(&path, id)?;
                if let Some(loaded) = loaded {
                    target
                        .verify_files(scheduler.status(id, loaded, &job)?, &[job.xml.as_bytes()])?;
                }
                let action = scheduler.supported_action(&job)?;
                let direct = job.on_login()
                    || Self::once_guard_marker(
                        &job.values,
                        &Self::extract_program_arguments(&job.values),
                    )
                    .is_some();
                Ok(direct.then_some(action))
            })
            .await?;
        if let Some(SystemTaskAction::RunCommand {
            command: program,
            args,
            working_dir,
            env,
        }) = direct
        {
            let mut command = tokio::process::Command::new(program);
            command.args(args).envs(env);
            if let Some(dir) = working_dir {
                command.current_dir(dir);
            }
            let mut child = command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()?;
            return Ok(super::service::TaskLaunch::Pending(Box::pin(async move {
                let stdout = child.stdout.take().expect("piped child stdout");
                let stderr = child.stderr.take().expect("piped child stderr");
                let (status, stdout, stderr) = tokio::try_join!(
                    child.wait(),
                    Self::capture_manual_output(stdout),
                    Self::capture_manual_output(stderr),
                )?;
                Ok(TaskRunResult {
                    success: status.success(),
                    exit_code: status.code(),
                    stdout: Some(stdout),
                    stderr: Some(stderr),
                    error: (!status.success()).then(|| "Manual task action failed".to_string()),
                    duration_ms: Some(start.elapsed().as_millis() as u64),
                })
            })));
        }

        let mut command = self.launchctl();
        command.args(["start", &id]);
        let output = super::service::blocking(move || control_output(command, None)).await?;

        let duration_ms = start.elapsed().as_millis() as u64;

        Ok(super::service::TaskLaunch::Report(TaskRunResult {
            success: output.status.success(),
            exit_code: output.status.code(),
            stdout: Some(String::from_utf8_lossy(&output.stdout).to_string()),
            stderr: Some(String::from_utf8_lossy(&output.stderr).to_string()),
            error: if output.status.success() {
                None
            } else {
                Some(String::from_utf8_lossy(&output.stderr).to_string())
            },
            duration_ms: Some(duration_ms),
        }))
    }

    fn requires_admin(&self, task: &SystemTask) -> bool {
        task.check_requires_admin()
    }

    fn request_elevation(&self) -> Result<bool> {
        // macOS LaunchAgents are user-level, no elevation needed
        Ok(true)
    }

    fn is_elevated(&self) -> bool {
        // Check if running as root
        unsafe { libc::geteuid() == 0 }
    }

    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
        derive_trigger_capabilities(|kind| {
            match kind {
            SystemTriggerKind::Cron => (true, false, vec![], vec!["Uses launchd StartCalendarInterval. Step, range, and list expressions are not supported; only wildcards and fixed values.".to_string()]),
            SystemTriggerKind::Interval => (true, false, vec![], vec!["Relative intervals use StartInterval. Anchored intervals use calendar minutes and must divide one hour.".to_string()]),
            SystemTriggerKind::Once => (true, false, vec![], vec!["Uses local calendar minutes with a persistent one-attempt guard; rounds up to the next local minute, plus OS delivery latency. Does not wake sleeping hardware.".to_string()]),
            SystemTriggerKind::OnBoot => (false, false, vec!["Boot-level triggers require system daemon scope (LaunchDaemons). Cognia operates as a user agent (LaunchAgents). Use 'on_logon' instead.".to_string()], vec![]),
            SystemTriggerKind::OnLogon => (true, false, vec![], vec!["Maps to RunAtLoad — runs when your user agent loads at login or agent restart.".to_string()]),
            SystemTriggerKind::OnEvent => (false, false, vec!["Event-based triggers are not supported on macOS via launchd.".to_string()], vec![]),
        }
        })
    }

    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation {
        match Self::translate_trigger(trigger) {
            Ok((_, summary)) => {
                let mut warnings = Vec::new();
                if matches!(trigger, SystemTaskTrigger::Once { .. }) {
                    warnings = super::service::boundary_rounding_warnings(trigger, 60);
                    warnings.push("launchd has minute precision. The persistent guard permits one scheduled attempt. Delivery can be delayed while the device sleeps.".into());
                }
                TranslationValidation {
                    valid: true,
                    errors: vec![],
                    warnings,
                    native_representation: Some(summary),
                }
            }
            Err(error) => TranslationValidation {
                valid: false,
                errors: vec![match error {
                    SchedulerError::InvalidConfig(detail) => detail,
                    error => error.to_string(),
                }],
                warnings: vec![],
                native_representation: None,
            },
        }
    }
}

use chrono::{Datelike, Timelike};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::SystemScheduler;

    #[test]
    fn native_script_registration_never_places_code_in_process_arguments() {
        let input = crate::scheduler::tests::risky_script_input("legacy");
        assert!(matches!(
            MacOSScheduler::build_program_args(&input.action),
            Err(SchedulerError::NotAvailable(_))
        ));
    }

    #[test]
    fn open_url_translates_to_the_open_binary_and_rejects_bad_schemes() {
        let (program, args) = MacOSScheduler::build_program_args(&SystemTaskAction::OpenUrl {
            url: "cognia://scheduler/task/abc?run=tok".to_string(),
        })
        .unwrap();
        assert_eq!(program, "/usr/bin/open");
        assert_eq!(
            args,
            vec!["cognia://scheduler/task/abc?run=tok".to_string()]
        );
        let err = MacOSScheduler::build_program_args(&SystemTaskAction::OpenUrl {
            url: "file:///etc/passwd".to_string(),
        })
        .unwrap_err();
        assert!(matches!(err, SchedulerError::InvalidConfig(_)));
    }

    fn cron_task(expression: &str) -> SystemTask {
        SystemTask {
            id: "test-cron".to_string(),
            name: "cron-task".to_string(),
            description: None,
            trigger: SystemTaskTrigger::Cron {
                expression: expression.to_string(),
                timezone: None,
            },
            action: SystemTaskAction::RunCommand {
                command: "/bin/echo".to_string(),
                args: vec![],
                working_dir: None,
                env: HashMap::new(),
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
        }
    }

    fn once_task(run_at: &str) -> SystemTask {
        let mut task = cron_task("0 9 * * *");
        task.id = "com.cognia.task.Cognia_once_regression".to_string();
        task.trigger = SystemTaskTrigger::Once {
            run_at: run_at.to_string(),
        };
        task
    }

    fn plist_keys(xml: &str) -> Dictionary {
        Value::from_reader_xml(xml.as_bytes())
            .unwrap()
            .into_dictionary()
            .unwrap()
    }

    #[test]
    fn anchored_interval_repeats_on_local_calendar_minutes_without_phase_drift() {
        let mut task = cron_task("0 9 * * *");
        let input =
            serde_json::json!({"type":"interval","seconds":900,"start_at":"2027-01-01T09:07:00Z"});
        task.trigger = serde_json::from_value(input.clone()).unwrap();
        let plist = MacOSScheduler::generate_plist(&task).unwrap();
        assert!(!plist.contains("<key>StartInterval</key>"));
        let keys = plist_keys(&plist);
        let calendar = keys["StartCalendarInterval"].as_array().unwrap();
        assert_eq!(calendar.len(), 4);
        let first = super::super::service::parse_datetime("2027-01-01T09:07:00Z")
            .unwrap()
            .with_timezone(&chrono::Local);
        for index in 0..4 {
            let minute = (first.minute() + index * 15) % 60;
            assert!(calendar
                .iter()
                .any(
                    |entry| entry.as_dictionary().unwrap()["Minute"].as_unsigned_integer()
                        == Some(minute.into())
                ));
        }
        assert_eq!(
            serde_json::to_value(MacOSScheduler::parse_trigger_from_plist(&keys)).unwrap(),
            input
        );
        let mut subminute = input;
        subminute["start_at"] = "2027-01-01T09:07:15Z".into();
        task.trigger = serde_json::from_value(subminute).unwrap();
        assert!(MacOSScheduler::generate_plist(&task).is_err());
    }

    #[test]
    fn validation_exposes_the_native_once_rounding_delay() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let validation = scheduler.validate_trigger_translation(&SystemTaskTrigger::Once {
            run_at: "2027-01-01T09:00:35.100Z".into(),
        });
        assert!(validation.valid);
        assert!(validation.warnings.iter().any(|w| w.contains("24900 ms")));
    }

    #[test]
    fn once_calendar_is_offset_independent_and_preserves_the_original_instant() {
        let utc = once_task("2027-10-22T18:17:45Z");
        let offset = once_task("2027-10-23T02:17:45+08:00");
        let a = MacOSScheduler::generate_plist(&utc).unwrap();
        let b = MacOSScheduler::generate_plist(&offset).unwrap();
        assert_eq!(
            plist_keys(&a)["StartCalendarInterval"],
            plist_keys(&b)["StartCalendarInterval"]
        );
        assert!(
            matches!(MacOSScheduler::parse_trigger_from_plist(&plist_keys(&a)),
            Some(SystemTaskTrigger::Once { run_at }) if run_at == "2027-10-22T18:17:45Z")
        );
    }

    #[test]
    fn once_plist_uses_the_registered_id_and_rejects_invalid_dates() {
        let mut task = once_task("2027-10-22T18:17:45Z");
        let plist = MacOSScheduler::generate_plist(&task).unwrap();
        assert_eq!(
            plist_keys(&plist)["Label"].as_string(),
            Some(task.id.as_str())
        );
        task.trigger = SystemTaskTrigger::Once {
            run_at: "invalid".to_string(),
        };
        assert!(MacOSScheduler::generate_plist(&task).is_err());
    }

    #[test]
    fn once_guard_never_runs_early_and_claims_only_one_attempt() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(MacOSScheduler::once_marker_root())
            .unwrap();
        for (run_at, should_run) in [
            ("2999-01-01T00:00:00Z", false),
            ("2000-01-01T00:00:00Z", true),
        ] {
            let mut task = once_task(run_at);
            let literal = "$(touch /tmp/cognia-guard-must-not-execute) <&> \"quoted\"";
            task.action = SystemTaskAction::RunCommand {
                command: "/bin/echo".to_string(),
                args: vec![literal.to_string()],
                working_dir: None,
                env: HashMap::from([("PATH".to_string(), "/missing".to_string())]),
            };
            let plist = MacOSScheduler::generate_plist(&task).unwrap();
            let plist = plist_keys(&plist);
            let args = MacOSScheduler::extract_program_arguments(&plist);
            let marker = MacOSScheduler::once_guard_marker(&plist, &args).unwrap();
            let first = Command::new(&args[0])
                .args(&args[1..])
                .env("PATH", "/missing")
                .output()
                .unwrap();
            let second = Command::new(&args[0]).args(&args[1..]).output().unwrap();
            let claimed = marker.exists();
            if claimed {
                fs::remove_dir(&marker).unwrap();
            }
            assert!(first.status.success());
            assert!(second.status.success());
            assert_eq!(claimed, should_run);
            assert_eq!(
                String::from_utf8(first.stdout).unwrap(),
                if should_run {
                    format!("{literal}\n")
                } else {
                    String::new()
                }
            );
            assert!(second.stdout.is_empty());
            assert!(matches!(MacOSScheduler::parse_action_from_plist(&plist),
                Some(SystemTaskAction::RunCommand { command, args, .. }) if command == "/bin/echo" && args == vec![literal]));
        }
    }

    #[test]
    fn once_guard_records_failed_attempt_and_rounds_across_year_boundary() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(MacOSScheduler::once_marker_root())
            .unwrap();
        let mut task = once_task("2000-01-01T00:00:00Z");
        task.action = SystemTaskAction::RunCommand {
            command: "/missing/cognia-once-executable".to_string(),
            args: vec![],
            working_dir: None,
            env: HashMap::new(),
        };
        let plist = MacOSScheduler::generate_plist(&task).unwrap();
        let plist = plist_keys(&plist);
        let args = MacOSScheduler::extract_program_arguments(&plist);
        let marker = MacOSScheduler::once_guard_marker(&plist, &args).unwrap();
        let output = Command::new(&args[0]).args(&args[1..]).output().unwrap();
        let claimed = marker.exists();
        if claimed {
            fs::remove_dir(marker).unwrap();
        }
        assert!(!output.status.success());
        assert!(claimed, "a failed exec consumes the one scheduled attempt");
        let rounded = MacOSScheduler::once_calendar_time("2026-12-31T23:59:59.999Z").unwrap();
        assert_eq!(
            rounded.with_timezone(&chrono::Utc).to_rfc3339(),
            "2027-01-01T00:00:00+00:00"
        );
    }

    #[tokio::test]
    async fn once_manual_run_bypasses_guard_without_consuming_the_schedule() {
        let dir = tempfile::tempdir().unwrap();
        let mut task = once_task("2999-01-01T00:00:00Z");
        task.action = SystemTaskAction::RunCommand {
            command: "/bin/pwd".to_string(),
            args: vec![],
            working_dir: Some(dir.path().to_string_lossy().into_owned()),
            env: HashMap::new(),
        };
        let plist = MacOSScheduler::generate_plist(&task).unwrap();
        let keys = plist_keys(&plist);
        let args = MacOSScheduler::extract_program_arguments(&keys);
        let marker = MacOSScheduler::once_guard_marker(&keys, &args).unwrap();
        fs::write(dir.path().join(format!("{}.plist", task.id)), plist).unwrap();
        let scheduler = MacOSScheduler {
            available: true,
            agents_dir: dir.path().to_path_buf(),
            definitions: Default::default(),
            launchctl_command: vec!["launchctl".to_string()],
        };
        let result = scheduler.run_task_now(&task.id).await.unwrap();
        assert!(result.success);
        assert_eq!(
            result.stdout.unwrap().trim(),
            dir.path().canonicalize().unwrap().to_string_lossy()
        );
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn once_manual_run_preserves_whitespace_and_literal_xml_entities() {
        let dir = tempfile::tempdir().unwrap();
        let literal = "  &lt;literal&gt; &amp; \"quoted\"  ";
        let scheduler = MacOSScheduler {
            available: true,
            agents_dir: dir.path().to_path_buf(),
            definitions: Default::default(),
            launchctl_command: vec!["launchctl".to_string()],
        };
        for from_env in [false, true] {
            let mut task = once_task("2999-01-01T00:00:00Z");
            task.action = if from_env {
                SystemTaskAction::RunCommand {
                    command: "/bin/sh".to_string(),
                    args: vec![
                        "-c".to_string(),
                        "printf '%s' \"$COGNIA_ACCEPTANCE\"".to_string(),
                    ],
                    working_dir: None,
                    env: HashMap::from([("COGNIA_ACCEPTANCE".to_string(), literal.to_string())]),
                }
            } else {
                SystemTaskAction::RunCommand {
                    command: "/usr/bin/printf".to_string(),
                    args: vec!["%s".to_string(), literal.to_string()],
                    working_dir: None,
                    env: HashMap::new(),
                }
            };
            fs::write(
                dir.path().join(format!("{}.plist", task.id)),
                MacOSScheduler::generate_plist(&task).unwrap(),
            )
            .unwrap();
            let result = scheduler.run_task_now(&task.id).await.unwrap();
            assert!(result.success);
            assert_eq!(result.stdout.unwrap(), literal, "from_env={from_env}");
        }
    }

    // Opt-in: installs only uniquely named user LaunchAgents and removes them
    // before asserting the outcome. No existing schedule or app is touched.
    #[tokio::test]
    #[ignore = "real launchd calendar acceptance; waits up to 90 seconds"]
    async fn once_launchd_calendar_and_recreation() {
        let scheduler = MacOSScheduler::new();
        assert!(scheduler.available, "launchctl user domain unavailable");
        let fixture = tempfile::tempdir().unwrap();
        let output_path = fixture.path().join("attempts");
        let name = format!("scheduler_acceptance_{}", uuid::Uuid::new_v4().simple());
        let target = chrono::Utc::now() + chrono::Duration::seconds(3);
        let expected = MacOSScheduler::once_calendar_time(&target.to_rfc3339()).unwrap();
        let input = CreateSystemTaskInput {
            enabled: None,
            name,
            description: Some("isolated scheduler acceptance".to_string()),
            trigger: SystemTaskTrigger::Once {
                run_at: target.to_rfc3339(),
            },
            action: SystemTaskAction::RunCommand {
                command: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    "/bin/date +%s >> \"$1\"".to_string(),
                    "cognia-acceptance".to_string(),
                    output_path.to_string_lossy().into_owned(),
                ],
                working_dir: None,
                env: HashMap::new(),
            },
            run_level: RunLevel::User,
            tags: vec!["scheduler-acceptance".to_string()],
        };
        let task = scheduler.create_task(input.clone()).await.unwrap();
        let outcome: std::result::Result<serde_json::Value, String> = async {
            let loaded = scheduler.get_task(&task.id).await.map_err(|e| e.to_string())?.ok_or("created job not found")?;
            if !matches!(loaded.trigger, SystemTaskTrigger::Once { run_at } if run_at == target.to_rfc3339()) { return Err("absolute date failed round trip".to_string()); }
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
            while fs::read_to_string(&output_path).unwrap_or_default().trim().is_empty() && std::time::Instant::now() < deadline { tokio::time::sleep(std::time::Duration::from_millis(100)).await; }
            let first = fs::read_to_string(&output_path).map_err(|e| format!("calendar job did not produce output: {e}"))?;
            let fired = first.trim().parse::<i64>().map_err(|e| e.to_string())?;
            if fired < expected.timestamp() { return Err("launchd job fired early".to_string()); }
            scheduler.run_task_now(&task.id).await.map_err(|e| e.to_string())?;
            let after_manual = fs::read_to_string(&output_path).map_err(|e| e.to_string())?;
            if after_manual.lines().count() != 2 { return Err("explicit manual attempt did not run".to_string()); }
            let started = Command::new("launchctl").args(["start", &task.id]).output().map_err(|e| e.to_string())?;
            if !started.status.success() { return Err(String::from_utf8_lossy(&started.stderr).into_owned()); }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if fs::read_to_string(&output_path).map_err(|e| e.to_string())? != after_manual { return Err("duplicate OS wake executed twice".to_string()); }
            Ok(serde_json::json!({"id": task.id, "target": target.to_rfc3339(), "calendar": expected.to_rfc3339(), "firedEpoch": fired, "lateMs": fired * 1000 - target.timestamp_millis(), "scheduledAttempts": 1, "manualAttempts": 1}))
        }.await;
        let deleted = scheduler.delete_task(&task.id).await;
        let absent = !scheduler
            .agents_dir
            .join(format!("{}.plist", task.id))
            .exists();
        // Recreate with the same name: a fresh marker belongs to this lifecycle.
        let mut replacement = input;
        replacement.trigger = SystemTaskTrigger::Once {
            run_at: "2000-01-01T00:00:00Z".to_string(),
        };
        let recreated = scheduler.create_task(replacement).await;
        let mut recreation_ok = false;
        if let Ok(next) = &recreated {
            if let Ok(plist) =
                fs::read_to_string(scheduler.agents_dir.join(format!("{}.plist", next.id)))
            {
                let plist = plist_keys(&plist);
                let args = MacOSScheduler::extract_program_arguments(&plist);
                let output = Command::new(&args[0]).args(&args[1..]).output().unwrap();
                recreation_ok = output.status.success()
                    && fs::read_to_string(&output_path)
                        .unwrap_or_default()
                        .lines()
                        .count()
                        == 3;
            }
            scheduler.delete_task(&next.id).await.unwrap();
        }
        println!(
            "COGNIA_LAUNCHD_ACCEPTANCE {}",
            serde_json::json!({"outcome": outcome, "deleted": deleted.is_ok(), "absent": absent, "recreated": recreation_ok})
        );
        assert!(deleted.is_ok() && absent);
        assert!(outcome.is_ok(), "{outcome:?}");
        assert!(recreated.is_ok() && recreation_ok);
    }

    #[test]
    fn cron_local_only_translation_rejects_foreign_timezone() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let mut task = cron_task("0 9 * * *");
        task.trigger = SystemTaskTrigger::Cron {
            expression: "0 9 * * *".into(),
            timezone: Some("Bad/Zone".into()),
        };
        assert!(!scheduler.validate_trigger_translation(&task.trigger).valid);
        assert!(MacOSScheduler::generate_plist(&task).is_err());
    }

    #[test]
    fn cron_translation_keeps_every_fixed_field_including_month() {
        let calendar = MacOSScheduler::cron_to_calendar_interval("0 9 1 1 3").unwrap();

        assert!(calendar.contains("<key>Minute</key>\n        <integer>0</integer>"));
        assert!(calendar.contains("<key>Hour</key>\n        <integer>9</integer>"));
        assert!(calendar.contains("<key>Day</key>\n        <integer>1</integer>"));
        assert!(calendar.contains("<key>Month</key>\n        <integer>1</integer>"));
        assert!(calendar.contains("<key>Weekday</key>\n        <integer>3</integer>"));
    }

    #[test]
    fn cron_translation_rejects_unrepresentable_or_wrong_arity_expressions() {
        for expression in [
            "*/15 * * * *",
            "0 9 * * 1-5",
            "0 9 * * 1,3,5",
            "0 0 9 * * *",
        ] {
            let error = MacOSScheduler::cron_to_calendar_interval(expression)
                .expect_err("expression must be rejected instead of losing fields");
            assert!(matches!(error, SchedulerError::InvalidCron(_)));
        }
    }

    #[test]
    fn cron_generation_round_trips_the_original_expression() {
        let plist = MacOSScheduler::generate_plist(&cron_task("0 9 1 1 *")).unwrap();
        let trigger =
            MacOSScheduler::parse_trigger_from_plist(&plist_keys(&plist)).expect("trigger");

        match trigger {
            SystemTaskTrigger::Cron {
                expression,
                timezone,
            } => {
                assert_eq!(expression, "0 9 1 1 *");
                assert_eq!(timezone, None);
            }
            other => panic!("expected cron trigger, got {other:?}"),
        }
    }

    #[test]
    fn cron_validation_rejects_every_expression_the_translator_rejects() {
        let scheduler = MacOSScheduler {
            available: true,
            agents_dir: PathBuf::from("/tmp"),
            definitions: Default::default(),
            launchctl_command: vec!["launchctl".to_string()],
        };

        for expression in [
            "*/15 * * * *",
            "0 9 * * 1-5",
            "0 9 * * 1,3,5",
            "0 0 9 * * *",
        ] {
            let validation = scheduler.validate_trigger_translation(&SystemTaskTrigger::Cron {
                expression: expression.to_string(),
                timezone: None,
            });
            assert!(!validation.valid, "{expression} must not validate");
            assert!(!validation.errors.is_empty(), "{expression} needs a reason");
        }
    }

    #[test]
    fn parses_plist_trigger_and_action() {
        let plist = r#"
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/echo</string>
    <string>hello</string>
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
</dict>
</plist>
"#;

        let keys = plist_keys(plist);
        let trigger = MacOSScheduler::parse_trigger_from_plist(&keys).expect("trigger");
        let action = MacOSScheduler::parse_action_from_plist(&keys).expect("action");

        assert!(matches!(
            trigger,
            SystemTaskTrigger::Interval {
                seconds: 300,
                start_at: None
            }
        ));
        assert!(matches!(action, SystemTaskAction::RunCommand { .. }));
    }

    #[test]
    fn label_to_task_strips_prefix_and_gates_ownership() {
        // A genuine Cognia label round-trips to the user-facing name without
        // carrying the internal `Cognia_` body prefix.
        assert_eq!(
            MacOSScheduler::label_to_task("com.cognia.task.Cognia_daily_sync"),
            Some("daily sync".to_string())
        );
        // The recovered name re-generates the *same* label — no double prefix.
        let name = MacOSScheduler::label_to_task("com.cognia.task.Cognia_daily_sync").unwrap();
        assert_eq!(
            MacOSScheduler::task_to_label(&super::super::service::generate_task_name(&name)),
            "com.cognia.task.Cognia_daily_sync"
        );
        // A foreign LaunchAgent that shares our reverse-DNS prefix but is not a
        // Cognia task is rejected by the `is_cognia_task` gate.
        assert_eq!(
            MacOSScheduler::label_to_task("com.cognia.task.Other_thing"),
            None
        );
        // An empty body after the `Cognia_` marker is rejected.
        assert_eq!(
            MacOSScheduler::label_to_task("com.cognia.task.Cognia_"),
            None
        );
        // A label outside our namespace entirely is rejected.
        assert_eq!(MacOSScheduler::label_to_task("com.apple.something"), None);
    }

    fn command_input(name: &str, message: &str) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            enabled: None,
            name: name.to_string(),
            description: None,
            trigger: SystemTaskTrigger::Interval {
                seconds: 3600,
                start_at: None,
            },
            action: SystemTaskAction::RunCommand {
                command: "/bin/echo".to_string(),
                args: vec![message.to_string()],
                working_dir: None,
                env: HashMap::new(),
            },
            run_level: RunLevel::User,
            tags: vec![],
        }
    }

    fn starts_agent(line: &str) -> bool {
        line.starts_with("bootstrap ") || line.starts_with("load ")
    }

    /// A scheduler over a temporary agents directory whose `launchctl` is a
    /// shell script: it logs every call and then runs `body` (which may
    /// `exit 1` to fail a call). Run through `/bin/sh`, never exec'd.
    fn stub_scheduler(dir: &std::path::Path, body: &str) -> (MacOSScheduler, PathBuf) {
        let agents = dir.join("agents");
        fs::create_dir_all(&agents).unwrap();
        let log = dir.join("launchctl.log");
        let script = dir.join("launchctl.sh");
        fs::write(
            &script,
            format!(
                r#"echo "$@" >> '{}'
AGENTS='{}'
case "$1" in
  bootstrap)
    [ "$#" = 3 ] && [ "$2" = "gui/$(/usr/bin/id -u)" ] || exit 64
    set -- load "$2" "$3" ;;
  bootout)
    [ "$#" = 2 ] && [ "$2" = "gui/$(/usr/bin/id -u)/${{2##*/}}" ] || exit 64
    set -- unload "$2" "$AGENTS/${{2##*/}}.plist" ;;
  enable|disable)
    [ "$#" = 2 ] && [ "$2" = "gui/$(/usr/bin/id -u)/${{2##*/}}" ] || exit 64 ;;
  print-disabled) [ "$#" = 2 ] && [ "$2" = "gui/$(/usr/bin/id -u)" ] || exit 64 ;;
  load|unload) exit 64 ;;
esac
{}
case "$1" in
  load)
    label=$(/usr/bin/plutil -extract Label raw -n "$3") || exit 65
    : > "$AGENTS/$label.plist.loaded" ;;
  unload) rm -f "$3.loaded" ;;
  enable|disable) echo "${{1}}d" > "$AGENTS/${{2##*/}}.override" ;;
  print-disabled)
    echo 'disabled services = {{'
    for f in "$AGENTS"/*.override; do
      test -f "$f" || continue
      printf '  "%s" => %s\n' "$(basename "$f" .override)" "$(cat "$f")"
    done
    echo '}}' ;;
  list)
    if [ "$#" = 2 ]; then test -f "$AGENTS/$2.plist.loaded"; exit $?; fi
    printf 'PID\tStatus\tLabel\n'
    for f in "$AGENTS"/*.loaded; do
      test -e "$f" || continue
      name=$(basename "$f" .plist.loaded)
      printf -- '-\t0\t%s\n' "$name"
    done ;;
esac
exit 0
"#,
                log.display(),
                agents.display(),
                body
            ),
        )
        .unwrap();
        let scheduler = MacOSScheduler {
            available: true,
            agents_dir: agents,
            definitions: Default::default(),
            launchctl_command: vec!["/bin/sh".to_string(), script.display().to_string()],
        };
        (scheduler, log)
    }

    fn plist_of(scheduler: &MacOSScheduler, id: &str) -> Option<Vec<u8>> {
        fs::read(scheduler.agents_dir.join(format!("{id}.plist"))).ok()
    }

    #[tokio::test]
    async fn t091_refused_unload_keeps_the_definition_of_the_live_agent() {
        for refusal in [0, 1] {
            let dir = tempfile::tempdir().unwrap();
            let body = format!(
                r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then touch "$3.loaded"; exit 1; fi
if [ "$1" = unload ] && grep -q NEWDEF "$3"; then exit {refusal}; fi"#
            );
            let (scheduler, log) = stub_scheduler(dir.path(), &body);
            let task = scheduler
                .create_task(command_input("日报", "old"))
                .await
                .unwrap();
            fs::write(&log, "").unwrap();
            assert!(scheduler
                .update_task(&task.id, command_input("周报", "NEWDEF"))
                .await
                .is_err());
            let actual = scheduler.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(actual.status, SystemTaskStatus::Enabled);
            assert_eq!(actual.name, "周报");
            assert!(
                matches!(actual.action,SystemTaskAction::RunCommand{args,..} if args==["NEWDEF"])
            );
            assert_eq!(
                fs::read_to_string(log)
                    .unwrap()
                    .lines()
                    .filter(|l| starts_agent(l))
                    .count(),
                1
            );
        }
    }

    #[tokio::test]
    async fn t091_rejected_plist_restores_the_same_file_without_new_storage() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then exit 1; fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        let path = scheduler.owned_plist(&task.id).unwrap();
        let inode = fs::metadata(&path).unwrap().ino();
        assert!(scheduler
            .update_task(&task.id, command_input("周报", "NEWDEF"))
            .await
            .is_err());
        assert_eq!(fs::metadata(path).unwrap().ino(), inode);
        assert_eq!(fs::read_dir(&scheduler.agents_dir).unwrap().count(), 2);
    }

    #[tokio::test]
    async fn t091_list_cannot_authorize_replacing_a_peer_plist() {
        for enabled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ "$1" = list ] && [ -e "$AGENTS/replace" ]; then
    rm "$AGENTS/replace"
    for f in "$AGENTS"/*.plist; do echo '<!-- peer -->' >> "$f"; done
fi"#,
            );
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    ..command_input("日报", "old")
                })
                .await
                .unwrap();
            fs::write(&log, "").unwrap();
            fs::write(scheduler.agents_dir.join("replace"), "").unwrap();
            let result = scheduler
                .update_task(&task.id, command_input("新日报", "new"))
                .await;
            assert!(matches!(result, Err(SchedulerError::TaskChanged)));
            assert!(plist_of(&scheduler, &task.id)
                .unwrap()
                .ends_with(b"<!-- peer -->\n"));
            let mut expected = vec!["list".to_string()];
            if !enabled {
                expected.push(format!("print-disabled {}", MacOSScheduler::domain()));
            }
            assert_eq!(
                fs::read_to_string(log).unwrap().lines().collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[tokio::test]
    async fn t092_load_outcome_does_not_allow_reverting_a_peer_plist() {
        for create in [true, false] {
            for fail in [true, false] {
                let dir = tempfile::tempdir().unwrap();
                let (scheduler, log) = stub_scheduler(
                    dir.path(),
                    r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then
    echo '<!-- peer -->' >> "$3"
    echo peer >> "$AGENTS/../launchctl.log"
    if [ -e "$AGENTS/fail" ]; then exit 1; fi
fi"#,
                );
                if fail {
                    fs::write(scheduler.agents_dir.join("fail"), "").unwrap();
                }
                let input = command_input("新日报", "NEWDEF");
                let result = if create {
                    scheduler.create_task(input).await
                } else {
                    let task = scheduler
                        .create_task(command_input("日报", "old"))
                        .await
                        .unwrap();
                    scheduler.update_task(&task.id, input).await
                };
                assert!(matches!(result, Err(SchedulerError::TaskChanged)));
                let calls = fs::read_to_string(log).unwrap();
                assert!(calls
                    .split_once("peer\n")
                    .unwrap()
                    .1
                    .lines()
                    .all(|line| line == "list"));
                let row = scheduler.list_tasks().await.unwrap().pop().unwrap();
                assert!(plist_of(&scheduler, &row.id)
                    .unwrap()
                    .ends_with(b"<!-- peer -->\n"));
            }
        }
    }

    #[tokio::test]
    async fn t092_nonempty_claim_survives_a_committed_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                trigger: SystemTaskTrigger::Once {
                    run_at: "2000-01-01T00:00:00Z".into(),
                },
                ..command_input("一次", "ok")
            })
            .await
            .unwrap();
        let plist = String::from_utf8(plist_of(&scheduler, &task.id).unwrap()).unwrap();
        let plist = plist_keys(&plist);
        let marker = MacOSScheduler::once_guard_marker(
            &plist,
            &MacOSScheduler::extract_program_arguments(&plist),
        )
        .unwrap();
        fs::create_dir(&marker).unwrap();
        let entry = marker.join("retained");
        fs::write(&entry, "content").unwrap();
        let result = scheduler.delete_task(&task.id).await;
        assert_eq!(fs::read_to_string(&entry).unwrap(), "content");
        fs::remove_file(entry).unwrap();
        fs::remove_dir(marker).unwrap();
        assert!(result.unwrap());
        assert!(scheduler.get_task(&task.id).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn t091_renaming_a_consumed_once_preserves_its_claim_until_rescheduled() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let input = |name: &str, instant: &str| CreateSystemTaskInput {
            enabled: Some(false),
            trigger: SystemTaskTrigger::Once {
                run_at: instant.into(),
            },
            ..command_input(name, "once")
        };
        let task = scheduler
            .create_task(input("日报", "2000-01-01T00:00:00Z"))
            .await
            .unwrap();
        let marker = || {
            let plist = String::from_utf8(plist_of(&scheduler, &task.id).unwrap()).unwrap();
            let plist = plist_keys(&plist);
            MacOSScheduler::once_guard_marker(
                &plist,
                &MacOSScheduler::extract_program_arguments(&plist),
            )
            .unwrap()
        };
        let first = marker();
        fs::create_dir(&first).unwrap();
        let edit = scheduler
            .update_task(&task.id, input("周报", "2000-01-01T08:00:00+08:00"))
            .await
            .unwrap();
        let same_claim = marker() == first && first.exists();
        let path = scheduler.owned_plist(&task.id).unwrap();
        let check = Command::new("/usr/bin/plutil")
            .arg("-lint")
            .arg(&path)
            .output()
            .unwrap();
        scheduler
            .update_task(&task.id, input("周报", "2000-01-02T00:00:00Z"))
            .await
            .unwrap();
        let fresh = marker();
        assert_eq!(edit.status, SystemTaskStatus::Disabled);
        assert!(check.status.success(), "{check:?}");
        assert_ne!(fresh, first);
        assert!(!first.exists());
        assert!(!fresh.exists());
        assert!(
            same_claim,
            "editing a label discarded the original one-shot claim"
        );
        let preference = format!("print-disabled {}", MacOSScheduler::domain());
        assert_eq!(
            fs::read_to_string(log).unwrap().lines().collect::<Vec<_>>(),
            ["list", &preference, "list", "list", &preference, "list"]
        );
    }

    #[tokio::test]
    async fn t092_empty_or_malformed_inventory_cannot_authorize_removal() {
        for reply in [
            "",
            "this is incomplete",
            "PID Status Label\nbroken row data",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(
                dir.path(),
                &format!(
                    r#"if [ "$1" = list ] && [ -e "$AGENTS/broken" ]; then printf '%s' '{reply}'; exit 0; fi"#
                ),
            );
            let task = scheduler
                .create_task(command_input("日报", "hello"))
                .await
                .unwrap();
            let file = scheduler.owned_plist(&task.id).unwrap();
            fs::write(scheduler.agents_dir.join("broken"), "").unwrap();
            let read = scheduler.get_task(&task.id).await;
            let list = scheduler.list_tasks().await;
            let deleted = scheduler.delete_task(&task.id).await;
            assert!(deleted.is_err(), "{reply:?} returned {deleted:?}");
            assert!(file.exists() && file.with_extension("plist.loaded").exists());
            assert!(read.is_err() && list.is_err());
        }
    }

    #[tokio::test]
    async fn t092_a_misplaced_plist_cannot_control_the_other_agent() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let first = scheduler
            .create_task(command_input("日报", "A"))
            .await
            .unwrap();
        let other = scheduler
            .create_task(command_input("日报", "B"))
            .await
            .unwrap();
        let wrong = plist_of(&scheduler, &other.id).unwrap();
        let path = scheduler.owned_plist(&first.id).unwrap();
        fs::write(&path, &wrong).unwrap();
        fs::write(&log, "").unwrap();
        assert!(scheduler.get_task(&first.id).await.is_err());
        assert!(scheduler.definition_revision(&first.id).await.is_err());
        assert!(scheduler.list_tasks().await.is_err());
        assert!(scheduler.disable_task(&first.id).await.is_err());
        assert!(scheduler
            .update_task(&first.id, command_input("edit", "C"))
            .await
            .is_err());
        assert!(scheduler.delete_task(&first.id).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), wrong);
        assert_eq!(plist_of(&scheduler, &other.id).unwrap(), wrong);
        assert!(fs::read_to_string(log)
            .unwrap()
            .lines()
            .all(|cmd| cmd == "list"));
    }

    #[tokio::test]
    async fn t092_a_loaded_job_without_its_plist_is_not_absent_on_toggle() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("日报", "A"))
            .await
            .unwrap();
        let path = scheduler.owned_plist(&task.id).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(scheduler.enable_task(&task.id).await.is_err());
        assert!(scheduler.disable_task(&task.id).await.is_err());
        fs::remove_file(path.with_extension("plist.loaded")).unwrap();
        assert!(!scheduler.enable_task(&task.id).await.unwrap());
        assert!(!scheduler.disable_task(&task.id).await.unwrap());
    }

    #[tokio::test]
    async fn t091_unconfirmed_unload_cannot_replace_a_live_agent_with_old_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then touch "$AGENTS/offline"; fi
if [ -e "$AGENTS/offline" ]; then
    if [ "$1" = list ]; then exit 1; fi
    if [ "$1" = unload ]; then exit 0; fi
fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        fs::write(&log, "").unwrap();
        assert!(scheduler
            .update_task(&task.id, command_input("周报", "NEWDEF"))
            .await
            .is_err());
        fs::remove_file(scheduler.agents_dir.join("offline")).unwrap();
        let row = scheduler.get_task(&task.id).await.unwrap().unwrap();
        assert_eq!(row.status, SystemTaskStatus::Enabled);
        assert_eq!(row.name, "周报");
        assert!(matches!(row.action,SystemTaskAction::RunCommand{args,..} if args==["NEWDEF"]));
        assert_eq!(
            fs::read_to_string(log)
                .unwrap()
                .lines()
                .filter(|l| starts_agent(l))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn t091_lost_verification_restores_previous_plist_without_reloading_blindly() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then touch "$AGENTS/offline"; fi
if [ "$1" = list ] && [ -e "$AGENTS/offline" ]; then exit 1; fi
if [ "$1" = unload ]; then rm -f "$AGENTS/offline"; fi"#,
        );
        let task = scheduler
            .create_task(command_input("daily", "old"))
            .await
            .unwrap();
        let before = plist_of(&scheduler, &task.id).unwrap();
        fs::write(&log, "").unwrap();
        assert!(scheduler
            .update_task(&task.id, command_input("edit", "NEWDEF"))
            .await
            .is_err());
        assert_eq!(plist_of(&scheduler, &task.id).unwrap(), before);
        assert_eq!(
            scheduler.get_task(&task.id).await.unwrap().unwrap().status,
            SystemTaskStatus::Disabled
        );
        assert_eq!(
            fs::read_to_string(log)
                .unwrap()
                .lines()
                .filter(|l| starts_agent(l))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn t091_t092_edit_and_deletion_cannot_ignore_an_unexpected_load() {
        for (enabled, delete) in [(false, false), (false, true), (true, true)] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ "$1" = list ] && [ -f "$AGENTS/change" ]; then
    for f in "$AGENTS"/*.plist; do
        if [ -f "$f" ] && [ ! -f "$f.loaded" ]; then
            printf 'PID\tStatus\tLabel\n'
            touch "$f.loaded"
            rm "$AGENTS/change"
            exit 0
        fi
    done
fi"#,
            );
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    trigger: SystemTaskTrigger::Once {
                        run_at: "2000-01-01T00:00:00Z".into(),
                    },
                    ..command_input("日报", "hello")
                })
                .await
                .unwrap();
            let old = String::from_utf8(plist_of(&scheduler, &task.id).unwrap()).unwrap();
            let keys = plist_keys(&old);
            let marker = MacOSScheduler::once_guard_marker(
                &keys,
                &MacOSScheduler::extract_program_arguments(&keys),
            )
            .unwrap();
            fs::create_dir(&marker).unwrap();
            fs::write(&log, "").unwrap();
            fs::write(scheduler.agents_dir.join("change"), "").unwrap();
            let result = if delete {
                scheduler.delete_task(&task.id).await.map(|_| ())
            } else {
                scheduler
                    .update_task(&task.id, command_input("编辑", "NEWDEF"))
                    .await
                    .map(|_| ())
            };
            let kept_claim = marker.is_dir();
            if kept_claim {
                fs::remove_dir(marker).unwrap();
            }
            assert!(result.is_err(), "enabled={enabled} delete={delete}");
            assert!(kept_claim);
            assert_eq!(plist_of(&scheduler, &task.id).unwrap(), old.as_bytes());
            let calls = fs::read_to_string(log).unwrap();
            assert_eq!(
                calls
                    .lines()
                    .filter(|l| l.starts_with("bootout ") || l.starts_with("unload "))
                    .count(),
                usize::from(enabled)
            );
            assert!(!calls.lines().any(starts_agent));
            assert_eq!(
                scheduler.get_task(&task.id).await.unwrap().unwrap().status,
                SystemTaskStatus::Enabled
            );
        }
    }

    #[tokio::test]
    async fn t092_removal_rejects_a_recreated_agent_and_preserves_its_plist() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$1" = list ] && [ -f "$AGENTS/expected" ]; then
    read -r path < "$AGENTS/expected"
    if [ ! -e "$path" ]; then printf '%s' 'peer' > "$path"; fi
fi"#,
        );
        let task = scheduler
            .create_task(command_input("daily", "old"))
            .await
            .unwrap();
        let path = scheduler.owned_plist(&task.id).unwrap();
        fs::write(
            scheduler.agents_dir.join("expected"),
            format!("{}\n", path.display()),
        )
        .unwrap();
        assert!(matches!(
            scheduler.delete_task(&task.id).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_eq!(fs::read_to_string(path).unwrap(), "peer");
    }

    #[tokio::test]
    async fn t092_unload_cannot_authorize_removing_a_replacement_plist() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$1" = unload ]; then printf '\n<!-- updated -->\n' >> "$3"; fi"#,
        );
        let task = scheduler
            .create_task(command_input("daily", "old"))
            .await
            .unwrap();
        assert!(matches!(
            scheduler.delete_task(&task.id).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(String::from_utf8(plist_of(&scheduler, &task.id).unwrap())
            .unwrap()
            .contains("updated"));
    }

    #[tokio::test]
    async fn disabled_rename_keeps_stable_id_and_never_enables() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let other =
            crate::scheduler::service::assert_disabled_lifecycle(&scheduler, command_input).await;
        let calls = fs::read_to_string(&log).unwrap();
        assert!(!calls.lines().any(starts_agent), "{calls}");
        crate::scheduler::service::assert_toggle(&scheduler, &other.id).await;
    }

    fn read_only_scheduler(dir: &Path) -> (MacOSScheduler, PathBuf) {
        stub_scheduler(
            dir,
            r#"
case "$1" in
    list) [ "$#" = 1 ] || exit 64; exec /bin/launchctl list ;;
    print-disabled) [ "$#" = 2 ] && [ "$2" = "gui/$(/usr/bin/id -u)" ] || exit 64
                    exec /bin/launchctl print-disabled "$2" ;;
    *) exit 64 ;;
esac"#,
        )
    }

    #[tokio::test]
    #[ignore = "reads the current macOS launchd inventory, never loads an agent"]
    async fn t090_t091_t092_native_read_only_launchd_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = read_only_scheduler(dir.path());
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("tasks.sqlite")));
        assert!(state
            .scheduler
            .set(std::sync::Arc::new(scheduler.clone()))
            .is_ok());
        let create = |name: &str| {
            state.create_task_with_confirmation(
                CreateSystemTaskInput {
                    enabled: Some(false),
                    ..command_input(name, "hello")
                },
                false,
            )
        };
        let first = create("每日报告").await.unwrap().unwrap();
        let other = create("每周晨会").await.unwrap().unwrap();
        assert_ne!(first.id, other.id);
        let reviewed = state.get_task(&first.id).await.unwrap().unwrap();
        let previous = reviewed.registration_revision.as_deref().unwrap();
        let edit = state
            .update_task_if_current(
                &first.id,
                command_input("提醒妈妈", "edited"),
                Some(previous),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(edit.id, first.id);
        assert_eq!(edit.status, SystemTaskStatus::Disabled);
        assert!(matches!(
            state.delete_task_if_current(&edit.id, Some(previous)).await,
            Err(SchedulerError::TaskChanged)
        ));
        let path = scheduler.owned_plist(&edit.id).unwrap();
        for (key, expected) in [
            ("Label", edit.id.as_str()),
            ("CogniaDisplayName", "提醒妈妈"),
            ("Disabled", "true"),
        ] {
            let output = Command::new("/usr/bin/plutil")
                .args(["-extract", key, "raw", "-n"])
                .arg(&path)
                .output()
                .unwrap();
            assert!(output.status.success(), "{key}");
            assert_eq!(output.stdout, expected.as_bytes());
        }
        for (row, name) in [(edit, "提醒妈妈"), (other, "每周晨会")] {
            let actual = state.get_task(&row.id).await.unwrap().unwrap();
            assert_eq!(actual.name, name);
            assert_eq!(actual.status, SystemTaskStatus::Disabled);
            assert!(state
                .delete_task_if_current(
                    &row.id,
                    Some(actual.registration_revision.as_deref().unwrap())
                )
                .await
                .unwrap());
            assert!(state.get_task(&row.id).await.unwrap().is_none());
        }
        assert_eq!(fs::read_dir(&scheduler.agents_dir).unwrap().count(), 0);
        let calls = fs::read_to_string(log).unwrap();
        let list = calls.lines().filter(|line| *line == "list").count();
        let preference = format!("print-disabled {}", MacOSScheduler::domain());
        let reads = calls.lines().filter(|line| *line == preference).count();
        assert_eq!(list, 12);
        assert!((1..=list).contains(&reads));
        assert_eq!(calls.lines().count(), list + reads);
        eprintln!(
            "Read-only launchctl queries: {}, control commands: 0, plist keys verified: 3",
            calls.lines().count()
        );
    }

    #[tokio::test]
    async fn deletion_requires_verified_unregistration_before_removing_files() {
        for body in [
            r#"if [ "$1" = unload ]; then exit 1; fi"#,
            r#"if [ "$1" = unload ]; then exit 0; fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(dir.path(), body);
            let task = scheduler
                .create_task(command_input("daily", "hello"))
                .await
                .unwrap();
            assert!(scheduler.delete_task(&task.id).await.is_err());
            assert!(plist_of(&scheduler, &task.id).is_some());
        }
    }

    #[tokio::test]
    async fn lost_load_acknowledgement_does_not_leave_an_unmanaged_agent() {
        for body in [
            r#"if [ "$1" = list ] && [ ! -e "$AGENTS/failed" ]; then touch "$AGENTS/failed"; exit 1; fi"#,
            r#"if [ "$1" = list ]; then exit 1; fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(dir.path(), body);
            assert!(scheduler
                .create_task(command_input("daily", "hello"))
                .await
                .is_err());
            let entries: Vec<_> = fs::read_dir(&scheduler.agents_dir)
                .unwrap()
                .map(|e| e.unwrap().path())
                .collect();
            assert!(
                !entries
                    .iter()
                    .any(|path| path.extension().is_some_and(|ext| ext == "loaded")),
                "{entries:?}"
            );
        }
    }

    #[tokio::test]
    async fn disabled_plist_retains_metadata_after_create_and_edit() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("metadata.sqlite")));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input("one", "hello");
        input.enabled = Some(false);
        input.tags = vec!["cognia-promoted".into(), "cognia-task:owner".into()];
        input.description = Some("Original".into());
        let first = state
            .create_task_with_confirmation(input, true)
            .await
            .unwrap()
            .unwrap();
        let mut edited = command_input("renamed", "updated");
        edited.tags = first.tags.clone();
        edited.description = Some("Edited".into());
        let created = state.get_task(&first.id).await.unwrap().unwrap();
        let updated = state
            .update_task(&first.id, edited, false)
            .await
            .unwrap()
            .unwrap();
        let listed = state.list_tasks().await.unwrap().pop().unwrap();
        for (read, saved) in [(created, first), (listed, updated)] {
            assert_eq!(read.status, SystemTaskStatus::Disabled);
            assert_eq!(read.metadata_state, TaskMetadataState::Full);
            assert_eq!(read.tags, saved.tags);
            assert_eq!(read.description, saved.description);
            assert_eq!(read.native_definition, saved.native_definition);
        }
        assert!(!fs::read_to_string(log).unwrap().lines().any(starts_agent));
    }

    #[tokio::test]
    async fn manual_once_wait_releases_mutations_and_preserves_the_child_result() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input("long manual", "ignored");
        input.trigger = SystemTaskTrigger::Once {
            run_at: "2999-01-01T00:00:00Z".into(),
        };
        input.action = SystemTaskAction::RunCommand {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#": > ready
i=0
while [ ! -e done ] && [ "$i" -lt 200 ]; do sleep 0.02; i=$((i+1)); done
printf 'finished'
exit 7"#
                    .into(),
            ],
            working_dir: Some(dir.path().to_string_lossy().into_owned()),
            env: HashMap::new(),
        };
        let row = state
            .create_task_with_confirmation(input, false)
            .await
            .unwrap()
            .unwrap();
        let run = state.run_task_now_if_current(&row.id, row.registration_revision.as_deref());
        let concurrent = async {
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while !dir.path().join("ready").exists() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("fixture was launched");
            let change = tokio::time::timeout(
                std::time::Duration::from_secs(1),
                state.create_task_with_confirmation(command_input("concurrent", "ok"), false),
            )
            .await;
            fs::write(dir.path().join("done"), "").unwrap();
            change
        };
        let (result, change) = tokio::join!(run, concurrent);
        let result = result.unwrap();
        assert!(!result.success);
        assert_eq!(result.exit_code, Some(7));
        assert_eq!(result.stdout.as_deref(), Some("finished"));
        assert!(change
            .expect("running child must not block a separate registration")
            .unwrap()
            .is_ok());
    }

    #[tokio::test]
    async fn manual_once_output_is_bounded_and_both_pipes_are_drained() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let mut task = once_task("2999-01-01T00:00:00Z");
        task.action = SystemTaskAction::RunCommand {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf '%0131072d' 1; printf '%0131072d' 2 >&2".into(),
            ],
            working_dir: None,
            env: HashMap::new(),
        };
        fs::write(
            scheduler.agents_dir.join(format!("{}.plist", task.id)),
            MacOSScheduler::generate_plist(&task).unwrap(),
        )
        .unwrap();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            scheduler.run_task_now(&task.id),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.success);
        for text in [result.stdout.unwrap(), result.stderr.unwrap()] {
            assert!(text.len() <= 64 * 1024);
            assert!(text.starts_with("000"));
            assert!(text.ends_with("[truncated]"));
        }
    }

    #[tokio::test]
    async fn invalid_triggers_are_rejected_before_approval_or_launch_agent_changes() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state
            .scheduler
            .set(std::sync::Arc::new(native.clone()))
            .is_ok());
        let row = state
            .create_task_with_confirmation(command_input("valid", "ok"), false)
            .await
            .unwrap()
            .unwrap();
        let original = plist_of(&native, &row.id).unwrap();
        let before = fs::read_to_string(&log).unwrap();
        for trigger in [
            SystemTaskTrigger::OnEvent {
                source: "event".into(),
                event_id: 1,
            },
            SystemTaskTrigger::Interval {
                seconds: 0,
                start_at: None,
            },
        ] {
            let mut input = command_input("untranslatable", "ignored");
            input.trigger = trigger;
            assert!(!native.validate_trigger_translation(&input.trigger).valid);
            assert!(matches!(
                state
                    .create_task_with_confirmation(input.clone(), false)
                    .await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            assert!(matches!(
                state
                    .update_task_if_current(
                        &row.id,
                        input.clone(),
                        row.registration_revision.as_deref()
                    )
                    .await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            input.run_level = RunLevel::Administrator;
            assert!(matches!(
                state
                    .create_task_with_confirmation(input.clone(), false)
                    .await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            assert!(matches!(
                state.update_task(&row.id, input.clone(), false).await,
                Err(SchedulerError::InvalidConfig(_))
            ));
            assert!(native.create_task(input.clone()).await.is_err());
            assert!(native.update_task(&row.id, input).await.is_err());
            assert_eq!(plist_of(&native, &row.id).unwrap(), original);
        }
        assert!(state.get_pending_confirmations().await.is_empty());
        assert_eq!(fs::read_to_string(log).unwrap(), before);
    }

    #[tokio::test]
    async fn registered_plist_pins_metadata_across_enabled_toggles_only() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let agents = native.agents_dir.clone();
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("metadata.sqlite")));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input("one", "hello");
        input.tags = vec!["pinned".into()];
        let first = state
            .create_task_with_confirmation(input, true)
            .await
            .unwrap()
            .unwrap();
        let before = state.list_tasks().await.unwrap().pop().unwrap();
        assert_eq!(first.registration_revision, before.registration_revision);
        let reviewed = Some(before.registration_revision.as_deref().unwrap());
        assert!(state
            .disable_task_if_current(&first.id, reviewed)
            .await
            .unwrap());
        let disabled = state.get_task(&first.id).await.unwrap().unwrap();
        assert_eq!(disabled.tags, first.tags);
        assert_eq!(disabled.status, SystemTaskStatus::Disabled);
        assert_ne!(disabled.registration_revision, first.registration_revision);
        assert_eq!(
            state.task_revision(&first.id).await.unwrap(),
            disabled.registration_revision.as_deref().unwrap()
        );
        assert!(matches!(
            state.delete_task_if_current(&first.id, reviewed).await,
            Err(SchedulerError::TaskChanged)
        ));
        let path = agents.join(format!("{}.plist", first.id));
        let changed = fs::read_to_string(&path)
            .unwrap()
            .replace("hello", "other-value");
        fs::write(path, changed).unwrap();
        let edited = state.get_task(&first.id).await.unwrap().unwrap();
        assert!(
            matches!(edited.action,SystemTaskAction::RunCommand{args,..} if args==["other-value"])
        );
        assert_eq!(edited.metadata_state, TaskMetadataState::Degraded);
        assert_ne!(edited.registration_revision, disabled.registration_revision);
        assert!(matches!(
            state
                .delete_task_if_current(&first.id, disabled.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(edited.tags.is_empty());
    }

    #[tokio::test]
    async fn interval_rename_reuses_the_registered_phase_when_no_new_anchor_is_given() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let at = super::super::service::parse_datetime("2027-01-01T10:15:00Z").unwrap();
        let first = native
            .create_task(CreateSystemTaskInput {
                trigger: SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: Some(at),
                },
                ..command_input("initial", "a")
            })
            .await
            .unwrap();
        let renamed = native
            .update_task(&first.id, command_input("renamed", "a"))
            .await
            .unwrap();
        for task in [renamed, native.get_task(&first.id).await.unwrap().unwrap()] {
            assert!(
                matches!(task.trigger,SystemTaskTrigger::Interval{seconds:3600,start_at:Some(value)} if value==at)
            );
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn slow_native_list_leaves_the_alarm_loop_running() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "sleep 0.15");
        super::super::service::assert_responsive_listing(scheduler.list_tasks()).await;
    }

    #[tokio::test]
    async fn lists_100_tasks_in_one_query_and_propagates_query_failures() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        for i in 0..100 {
            let id = format!("com.cognia.task.Cognia_{i}");
            let task =
                MacOSScheduler::task_from_input(&id, command_input(&format!("任务 {i}"), "ok"));
            let plist = MacOSScheduler::generate_plist(&task).unwrap();
            fs::write(scheduler.agents_dir.join(format!("{id}.plist")), plist).unwrap();
            fs::write(scheduler.agents_dir.join(format!("{id}.plist.loaded")), "").unwrap();
        }
        let start = std::time::Instant::now();
        assert_eq!(scheduler.list_tasks().await.unwrap().len(), 100);
        let cold = start.elapsed();
        let start = std::time::Instant::now();
        assert_eq!(scheduler.list_tasks().await.unwrap().len(), 100);
        let warm = start.elapsed();
        let count = fs::read_to_string(&log).unwrap().lines().count();
        eprintln!("macos simulated 100 tasks: {cold:?} cold, {warm:?} warm, {count} commands for 2 listings");
        assert_eq!(count, 2);
        for i in 0..100 {
            fs::remove_file(
                scheduler
                    .agents_dir
                    .join(format!("com.cognia.task.Cognia_{i}.plist.loaded")),
            )
            .unwrap();
        }
        fs::write(&log, "").unwrap();
        let missing = scheduler.list_tasks().await.unwrap();
        assert_eq!(missing.len(), 100);
        assert!(missing
            .iter()
            .all(|row| row.status == SystemTaskStatus::Disabled));
        let commands = fs::read_to_string(&log).unwrap();
        assert_eq!(
            commands.lines().collect::<Vec<_>>(),
            [
                "list",
                &format!("print-disabled {}", MacOSScheduler::domain())
            ]
        );
        let (refused, _) = stub_scheduler(dir.path(), r#"if [ "$1" = list ]; then exit 1; fi"#);
        assert!(refused.list_tasks().await.is_err());
    }

    #[tokio::test]
    async fn matching_a_display_name_never_overwrites_the_other_agent() {
        // Update used to delete the original before the create failed
        // (the audit's full-source harness reproduced exactly this).
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _log) = stub_scheduler(dir.path(), "");
        let original = scheduler
            .create_task(command_input("original-a", "a"))
            .await
            .unwrap();
        let occupied = scheduler
            .create_task(command_input("occupied-b", "b"))
            .await
            .unwrap();
        let original_plist = plist_of(&scheduler, &original.id);
        let occupied_plist = plist_of(&scheduler, &occupied.id);

        let result = scheduler
            .update_task(&original.id, command_input("occupied-b", "renamed"))
            .await;

        let updated = result.unwrap();
        assert_eq!(updated.id, original.id);
        assert!(original_plist.is_some());
        assert_ne!(plist_of(&scheduler, &original.id), original_plist);
        assert_eq!(plist_of(&scheduler, &occupied.id), occupied_plist);
    }

    #[test]
    fn t091_environment_key_is_not_a_logon_trigger() {
        let mut task = cron_task("0 9 * * *");
        task.action = command_input("calendar", "hello").action;
        let SystemTaskAction::RunCommand { env, .. } = &mut task.action else {
            unreachable!()
        };
        env.insert("RunAtLoad".into(), "true".into());
        let plist = MacOSScheduler::generate_plist(&task).unwrap();
        assert!(matches!(
            MacOSScheduler::parse_trigger_from_plist(&plist_keys(&plist)),
            Some(SystemTaskTrigger::Cron { .. })
        ));
    }

    fn login_input(arg: &str) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            trigger: SystemTaskTrigger::OnLogon { user: None },
            ..command_input("登录", arg)
        }
    }

    #[tokio::test]
    async fn t091_missing_login_jobs_share_one_preference_query_per_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        for i in 0..100 {
            let label = format!("com.cognia.task.Cognia_login_{i}");
            let task = MacOSScheduler::task_from_input(&label, login_input("hello"));
            let path = native.owned_plist(&label).unwrap();
            fs::write(path, MacOSScheduler::generate_plist(&task).unwrap()).unwrap();
        }
        let changed = native
            .agents_dir
            .join("com.cognia.task.Cognia_login_10.override");
        for value in ["disabled", "enabled"] {
            fs::write(&changed, value).unwrap();
            fs::write(&log, "").unwrap();
            let start = std::time::Instant::now();
            let rows = native.list_tasks().await.unwrap();
            let elapsed = start.elapsed();
            assert_eq!(rows.len(), 100);
            assert_eq!(
                rows.iter()
                    .filter(|r| r.status == SystemTaskStatus::Disabled)
                    .count(),
                usize::from(value == "disabled")
            );
            let calls = fs::read_to_string(&log).unwrap();
            assert_eq!(calls.lines().count(), 2);
            assert_eq!(
                calls
                    .lines()
                    .filter(|s| s.starts_with("print-disabled "))
                    .count(),
                1
            );
            eprintln!("100 login jobs, {value} override, two queries: {elapsed:?}");
        }
    }

    #[tokio::test]
    #[ignore = "reads only launchctl list and print-disabled"]
    async fn t091_native_read_only_login_preference() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = read_only_scheduler(dir.path());
        let id = MacOSScheduler::task_to_label(&super::super::service::new_task_name());
        let row = MacOSScheduler::task_from_input(&id, login_input("only read"));
        let path = native.owned_plist(&id).unwrap();
        let xml = MacOSScheduler::generate_plist(&row).unwrap();
        fs::write(&path, &xml).unwrap();
        let actual = native.get_task(&id).await.unwrap().unwrap();
        assert_eq!(actual.status, SystemTaskStatus::Enabled);
        assert!(matches!(actual.trigger, SystemTaskTrigger::OnLogon { .. }));
        assert_eq!(
            native
                .definition_revision(&id)
                .await
                .unwrap()
                .issue(&id, None),
            super::super::service::RegistrationDefinition::try_from(&actual)
                .unwrap()
                .issue(&id, None)
        );
        let calls = fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().filter(|c| *c == "list").count(), 2);
        assert_eq!(
            calls
                .lines()
                .filter(|c| c.starts_with("print-disabled "))
                .count(),
            2
        );
        assert_eq!(calls.lines().count(), 4);
        assert_eq!(fs::read_to_string(&path).unwrap(), xml);
        eprintln!("Read-only inventory and preference queries: 4, control commands: 0");
    }

    #[tokio::test]
    async fn t091_after_a_crash_changing_trigger_keeps_the_visible_activation_state() {
        for to_login in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) = stub_scheduler(dir.path(), "");
            let interval = command_input("计时器", "run");
            let login = login_input("run");
            let (from, to) = if to_login {
                (interval, login)
            } else {
                (login, interval)
            };
            let row = native.create_task(from).await.unwrap();
            let path = native.owned_plist(&row.id).unwrap();
            fs::remove_file(path.with_extension("plist.loaded")).unwrap();
            let was = native.get_task(&row.id).await.unwrap().unwrap().status;
            assert_eq!(was, SystemTaskStatus::from_enabled(!to_login));
            fs::write(&log, "").unwrap();
            let edited = native.update_task(&row.id, to).await.unwrap();
            let actual = native.get_task(&row.id).await.unwrap().unwrap();
            assert_eq!(edited.status, was);
            assert_eq!(actual.status, was);
            assert_eq!(native.list_tasks().await.unwrap()[0].status, was);
            assert_eq!(path.with_extension("plist.loaded").exists(), !to_login);
            let job = AgentPlist::read(&path, &row.id).unwrap();
            assert_eq!(job.enabled_by_default(), !to_login);
            let calls = fs::read_to_string(&log).unwrap();
            assert!(!calls.contains(" -w "));
            assert_eq!(
                calls.lines().filter(|line| starts_agent(line)).count(),
                usize::from(!to_login)
            );
        }
    }

    #[tokio::test]
    async fn t091_uncertain_enable_cannot_leave_a_login_override() {
        for failure in [
            r#"if [ "$1" = enable ]; then
                echo enabled > "$AGENTS/${2##*/}.override"
                exit 1
            fi"#,
            r#"if [ "$1" = enable ]; then touch "$AGENTS/skip"; fi
            if [ "$1" = print-disabled ] && [ -f "$AGENTS/skip" ]; then
                rm "$AGENTS/skip"; exit 1
            fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) = stub_scheduler(dir.path(), failure);
            let row = native
                .create_task(CreateSystemTaskInput {
                    enabled: Some(false),
                    ..login_input("old")
                })
                .await
                .unwrap();
            let xml = plist_of(&native, &row.id);
            assert!(native.enable_task(&row.id).await.is_err());
            assert_eq!(
                native.get_task(&row.id).await.unwrap().unwrap().status,
                SystemTaskStatus::Disabled
            );
            assert_eq!(xml, plist_of(&native, &row.id));
            assert!(!fs::read_to_string(log).unwrap().lines().any(starts_agent));
        }
    }

    #[tokio::test]
    async fn t091_unloaded_interval_with_an_explicit_enable_can_be_edited_to_login() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let row = native
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                ..command_input("interval", "old")
            })
            .await
            .unwrap();
        native.enable_task(&row.id).await.unwrap();
        let path = native.owned_plist(&row.id).unwrap();
        fs::remove_file(path.with_extension("plist.loaded")).unwrap();
        fs::write(&log, "").unwrap();
        let prior = native.get_task(&row.id).await.unwrap().unwrap();
        assert_eq!(prior.status, SystemTaskStatus::Enabled);
        assert_eq!(native.list_tasks().await.unwrap()[0].status, prior.status);
        let updated = native
            .update_task(&row.id, login_input("new"))
            .await
            .unwrap();
        assert_eq!(updated.status, prior.status);
        assert_eq!(
            native.get_task(&row.id).await.unwrap().unwrap().status,
            prior.status
        );
        assert!(fs::read_to_string(&log)
            .unwrap()
            .lines()
            .all(|line| line == "list" || line.starts_with("print-disabled ")));
    }

    #[tokio::test]
    async fn t091_login_enable_refusal_does_not_enable_the_next_login() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), r#"if [ "$1" = load ]; then exit 1; fi"#);
        let row = native
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                ..login_input("old")
            })
            .await
            .unwrap();
        let xml = plist_of(&native, &row.id);
        assert!(native.enable_task(&row.id).await.is_err());
        assert_eq!(
            native.get_task(&row.id).await.unwrap().unwrap().status,
            SystemTaskStatus::Disabled
        );
        assert_eq!(xml, plist_of(&native, &row.id));
        assert!(!native.loaded_agents().unwrap().contains(&row.id));
    }

    #[tokio::test]
    async fn t091_login_activation_does_not_ignore_program_or_keep_alive() {
        for extra in [
            "<key>Program</key><string>/bin/pwd</string>",
            "<key>BundleProgram</key><string>unavailable</string>",
            "<key>KeepAlive</key><true/>",
            "<key>OnDemand</key><false/>",
            "<key>QueueDirectories</key><array><string>/tmp</string></array>",
            "<key>StartInterval</key><integer>600</integer>",
            "<key>StartCalendarInterval</key><dict><key>Minute</key><integer>12</integer></dict>",
            "<key>KeepAlive</key><dict><key>SuccessfulExit</key><true/></dict>",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) = stub_scheduler(dir.path(), "");
            let row = native.create_task(login_input("old")).await.unwrap();
            let path = native.owned_plist(&row.id).unwrap();
            let before =
                fs::read_to_string(&path)
                    .unwrap()
                    .replacen("<dict>", &format!("<dict>{extra}"), 1);
            fs::write(&path, &before).unwrap();
            fs::write(&log, "").unwrap();
            let status = native.get_task(&row.id).await.unwrap().unwrap();
            assert_eq!(status.metadata_state, TaskMetadataState::Degraded);
            assert!(native.run_task_now(&row.id).await.is_err());
            assert!(native
                .update_task(&row.id, login_input("changed"))
                .await
                .is_err());
            assert!(fs::read_to_string(&log)
                .unwrap()
                .lines()
                .all(|l| l == "list"));
            assert!(native.disable_task(&row.id).await.unwrap());
            assert!(native.enable_task(&row.id).await.is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), before);
            assert!(native.delete_task(&row.id).await.unwrap());
        }
    }

    #[tokio::test]
    async fn t091_manual_login_uses_the_approved_arguments_after_a_kill_or_external_edit() {
        for loaded in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) =
                stub_scheduler(dir.path(), r#"if [ "$1" = start ]; then exit 1; fi"#);
            let row = native.create_task(login_input("old")).await.unwrap();
            let path = native.owned_plist(&row.id).unwrap();
            if !loaded {
                fs::remove_file(path.with_extension("plist.loaded")).unwrap();
            }
            let updated = fs::read_to_string(&path)
                .unwrap()
                .replace("<string>old</string>", "<string>approved</string>")
                .replacen(
                    "<dict>",
                    "<dict><key>ThrottleInterval</key><integer>12</integer>",
                    1,
                );
            fs::write(&path, &updated).unwrap();
            fs::write(&log, "").unwrap();
            let view = native.get_task(&row.id).await.unwrap().unwrap();
            assert_eq!(view.status, SystemTaskStatus::Enabled);
            assert!(matches!(view.trigger, SystemTaskTrigger::OnLogon { .. }));
            let mut target = RegistrationTarget::new(&row.id);
            target.bind_action(&view).unwrap();
            let run = native
                .start_target(target)
                .await
                .unwrap()
                .finish()
                .await
                .unwrap();
            assert!(run.success);
            assert_eq!(run.stdout.as_deref(), Some("approved\n"));
            assert_eq!(updated, fs::read_to_string(&path).unwrap());
            assert!(fs::read_to_string(log)
                .unwrap()
                .lines()
                .all(|l| l == "list" || l.starts_with("print-disabled ")));
        }
    }

    #[tokio::test]
    async fn t091_login_rejects_a_different_user_before_registration() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let input = CreateSystemTaskInput {
            trigger: SystemTaskTrigger::OnLogon {
                user: Some("another account".into()),
            },
            ..login_input("other")
        };
        assert!(!native.validate_trigger_translation(&input.trigger).valid);
        assert!(native.create_task(input).await.is_err());
        assert!(!log.exists());
        assert_eq!(fs::read_dir(&native.agents_dir).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn t091_interrupted_bootout_is_not_a_persistent_login_preference() {
        for disable in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (first, log) = stub_scheduler(dir.path(), "");
            let row = first.create_task(login_input("old")).await.unwrap();
            let path = first.owned_plist(&row.id).unwrap();
            fs::remove_file(path.with_extension("plist.loaded")).unwrap();
            drop(first);
            let (next, _) = stub_scheduler(dir.path(), "");
            fs::write(&log, "").unwrap();
            let restored = next.get_task(&row.id).await.unwrap().unwrap();
            assert_eq!(restored.status, SystemTaskStatus::Enabled);
            assert_eq!(next.list_tasks().await.unwrap()[0].status, restored.status);
            let before = next
                .definition_revision(&row.id)
                .await
                .unwrap()
                .issue(&row.id, None);
            assert_eq!(
                before,
                super::super::service::RegistrationDefinition::try_from(&restored)
                    .unwrap()
                    .issue(&row.id, None)
            );
            if disable {
                assert!(next.disable_task(&row.id).await.unwrap());
                assert_ne!(
                    before,
                    next.definition_revision(&row.id)
                        .await
                        .unwrap()
                        .issue(&row.id, None)
                );
                assert!(fs::read_to_string(&log)
                    .unwrap()
                    .lines()
                    .any(|line| line
                        == format!("disable gui/{}/{}", unsafe { libc::geteuid() }, row.id)));
            }
            let edited = next.update_task(&row.id, login_input("new")).await.unwrap();
            assert_eq!(edited.status, SystemTaskStatus::from_enabled(!disable));
            assert_eq!(
                next.get_task(&row.id).await.unwrap().unwrap().status,
                edited.status
            );
            assert_eq!(next.list_tasks().await.unwrap()[0].status, edited.status);
            assert!(!fs::read_to_string(log).unwrap().lines().any(starts_agent));
            let xml = fs::read_to_string(&path).unwrap();
            assert!(!xml.contains("<key>Disabled</key>"));
            assert!(xml.contains("<key>RunAtLoad</key>"));
        }
    }

    #[tokio::test]
    async fn t091_rollback_reads_real_keys_and_never_arms_login_from_xml_comments() {
        for extra in [
            "<!-- <key>RunAtLoad</key><true/> --><key>RunAtLoad</key>",
            "<key>RunAtLoad</key><!-- retained flag -->",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(
                dir.path(),
                r#"
if [ "$1" = load ] && [ -e "$AGENTS/edit" ]; then
    if grep -q NEWDEF "$3"; then exit 1; fi
    run=$(/usr/bin/plutil -extract RunAtLoad raw -n "$3" 2>/dev/null) || run=false
    printf %s "$run" > "$AGENTS/rollback"
    /usr/bin/plutil -extract EnvironmentVariables.RunAtLoad raw -n "$3" > "$AGENTS/env" || exit 56
fi"#,
            );
            let mut original = login_input("old");
            let SystemTaskAction::RunCommand { env, .. } = &mut original.action else {
                unreachable!()
            };
            env.insert("RunAtLoad".into(), "literal".into());
            let row = scheduler.create_task(original).await.unwrap();
            let path = scheduler.owned_plist(&row.id).unwrap();
            let xml = fs::read_to_string(&path)
                .unwrap()
                .replacen("<key>RunAtLoad</key>", extra, 1);
            fs::write(&path, &xml).unwrap();
            fs::write(scheduler.agents_dir.join("edit"), "").unwrap();
            assert!(scheduler
                .update_task(&row.id, login_input("NEWDEF"))
                .await
                .is_err());
            assert_eq!(
                fs::read_to_string(scheduler.agents_dir.join("rollback")).unwrap(),
                "false"
            );
            assert_eq!(
                fs::read_to_string(scheduler.agents_dir.join("env")).unwrap(),
                "literal"
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), xml);
            let actual = scheduler.get_task(&row.id).await.unwrap().unwrap();
            assert!(matches!(actual.trigger, SystemTaskTrigger::OnLogon { .. }));
        }
    }

    #[tokio::test]
    async fn t092_a_comment_cannot_claim_another_login_label() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let row = scheduler.create_task(login_input("old")).await.unwrap();
        let path = scheduler.owned_plist(&row.id).unwrap();
        let xml = fs::read_to_string(&path).unwrap().replacen(
            "<key>Label</key>",
            &format!(
                "<!-- <key>Label</key><string>{}</string> --><key>Label</key>",
                row.id
            ),
            1,
        );
        let xml = xml.replace(
            &format!("    <string>{}</string>", row.id),
            "    <string>com.cognia.task.Cognia_other</string>",
        );
        fs::write(&path, &xml).unwrap();
        fs::write(&log, "").unwrap();
        assert!(matches!(
            scheduler.delete_task(&row.id).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_eq!(fs::read_to_string(path).unwrap(), xml);
        assert!(fs::read_to_string(log)
            .unwrap()
            .lines()
            .all(|line| line == "list"));
    }

    #[tokio::test]
    async fn t091_rejected_bootstrap_cannot_remove_a_peer_registration() {
        for observation in ["rejected", "missing", "unavailable", "truncated"] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ "$1" = load ] && grep -q NEWDEF "$3"; then
    label=$(/usr/bin/plutil -extract Label raw -n "$3") || exit 56
    if [ -e "$AGENTS/lose" ]; then
        echo "$label" > "$AGENTS/reuse"
    else
        echo peer > "$AGENTS/$label.plist.loaded"
        exit 1
    fi
fi
if [ "$1" = list ] && [ -e "$AGENTS/reuse" ]; then
    label=$(cat "$AGENTS/reuse")
    rm "$AGENTS/reuse"
    echo peer > "$AGENTS/$label.plist.loaded"
    case "$(cat "$AGENTS/lose")" in
      unavailable) exit 1 ;;
      truncated) exit 0 ;;
      missing) printf 'PID\tStatus\tLabel\n' ;;
    esac
    exit 0
fi"#,
            );
            let task = scheduler.create_task(login_input("old")).await.unwrap();
            let before = plist_of(&scheduler, &task.id).unwrap();
            if observation != "rejected" {
                fs::write(scheduler.agents_dir.join("lose"), observation).unwrap();
            }
            fs::write(&log, "").unwrap();
            assert!(scheduler
                .update_task(&task.id, login_input("NEWDEF"))
                .await
                .is_err());
            let path = scheduler.owned_plist(&task.id).unwrap();
            assert_eq!(
                fs::read_to_string(path.with_extension("plist.loaded")).unwrap(),
                "peer\n"
            );
            let calls = fs::read_to_string(&log).unwrap();
            assert_eq!(
                calls
                    .lines()
                    .filter(|line| line.starts_with("bootout "))
                    .count(),
                1
            );
            assert_eq!(calls.lines().filter(|line| starts_agent(line)).count(), 1);
            assert!(
                fs::read(path).unwrap() == before,
                "failed edit persisted the new command"
            );
        }
    }

    #[tokio::test]
    async fn t091_login_edit_keeps_the_persistent_job_intact_during_launchctl() {
        use std::os::unix::fs::PermissionsExt;
        for fault in ["commit", "reject", "lost-stop"] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ -f "$AGENTS/observe" ] && [ "$1" = load ]; then
    label=$(/usr/bin/plutil -extract Label raw -n "$3") || exit 10
    file="$AGENTS/$label.plist"
    persist=$(/usr/bin/plutil -extract RunAtLoad raw -n "$file" 2>/dev/null) || persist=missing
    saved=$(/usr/bin/plutil -extract ProgramArguments.1 raw -n "$file") || exit 11
    live=$(/usr/bin/plutil -extract ProgramArguments.1 raw -n "$3") || exit 12
    run=$(/usr/bin/plutil -extract RunAtLoad raw -n "$3" 2>/dev/null) || run=false
    printf '%s %s %s %s\n' "$persist" "$saved" "$run" "$live" >> "$AGENTS/observed"
    printf '%s\n' "$3" >> "$AGENTS/paths"
    /usr/bin/stat -f '%OLp' "$3" >> "$AGENTS/modes"
    if [ "$live" = new ] && grep -q reject "$AGENTS/observe"; then exit 1; fi
fi
if [ "$1" = unload ] && [ -e "$AGENTS/observe" ] && grep -q lost-stop "$AGENTS/observe"; then
    rm -f "$3.loaded"; exit 1
fi"#,
            );
            let task = scheduler.create_task(login_input("old")).await.unwrap();
            let path = scheduler.owned_plist(&task.id).unwrap();
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            fs::write(scheduler.agents_dir.join("observe"), fault).unwrap();
            fs::write(&log, "").unwrap();
            let edit = scheduler.update_task(&task.id, login_input("new")).await;
            let observed = fs::read_to_string(scheduler.agents_dir.join("observed")).unwrap();
            let expected = match fault {
                "commit" => "true new false new\n",
                "reject" => "true new false new\ntrue old false old\n",
                _ => "true old false old\n",
            };
            assert_eq!(observed, expected, "{fault}");
            assert_eq!(edit.is_ok(), fault == "commit", "{edit:?}");
            let commands = fs::read_to_string(log).unwrap();
            assert!(!commands.contains(" -w "), "{commands}");
            let paths = fs::read_to_string(scheduler.agents_dir.join("paths")).unwrap();
            for temporary in paths.lines().map(PathBuf::from) {
                assert!(!temporary.starts_with(&scheduler.agents_dir));
                assert!(!temporary.exists());
            }
            let modes = fs::read_to_string(scheduler.agents_dir.join("modes")).unwrap();
            assert_eq!(modes, "600\n".repeat(expected.lines().count()));
            assert!(AgentPlist::read(&path, &task.id).unwrap().on_login());
        }
    }

    #[tokio::test]
    async fn t091_logon_edits_and_rollback_replace_cached_argv_without_starting() {
        for fault in ["none", "rejected", "lost-stop"] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ -e "$AGENTS/mode" ]; then
    mode=$(cat "$AGENTS/mode")
    if [ "$1" = unload ] && [ "$mode" = lost-stop ]; then rm "$3.loaded"; exit 1; fi
    if [ "$1" = load ]; then
        program=$(/usr/bin/plutil -extract ProgramArguments.1 raw -n "$3") || exit 2
        if [ "$mode" = rejected ] && [ "$program" = new ]; then exit 1; fi
        run=$(/usr/bin/plutil -extract RunAtLoad raw -n "$3" 2>/dev/null) || run=false
        if [ "$run" = true ]; then echo "$program" >> "$AGENTS/started"; fi
        printf %s "$program" > "$AGENTS/cached"
    fi
fi"#,
            );
            let task = scheduler.create_task(login_input("old")).await.unwrap();
            let old = plist_of(&scheduler, &task.id).unwrap();
            fs::write(scheduler.agents_dir.join("mode"), fault).unwrap();
            fs::write(&log, "").unwrap();
            let edit = scheduler.update_task(&task.id, login_input("new")).await;
            assert_eq!(edit.is_ok(), fault == "none", "{edit:?}");
            let expected = if edit.is_ok() { "new" } else { "old" };
            assert_eq!(
                fs::read_to_string(scheduler.agents_dir.join("cached")).unwrap(),
                expected
            );
            assert!(!scheduler.agents_dir.join("started").exists(), "{fault}");
            let after = plist_of(&scheduler, &task.id).unwrap();
            if edit.is_err() {
                assert_eq!(after, old);
            }
            let final_load = Command::new("/usr/bin/plutil")
                .args(["-extract", "RunAtLoad", "raw", "-n"])
                .arg(scheduler.owned_plist(&task.id).unwrap())
                .output()
                .unwrap();
            assert!(final_load.status.success());
            assert_eq!(final_load.stdout, b"true");
            let row = scheduler.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(row.status, SystemTaskStatus::Enabled);
            assert!(matches!(row.action,SystemTaskAction::RunCommand{args,..} if args==[expected]));
            assert!(fs::read_dir(&scheduler.agents_dir).unwrap().all(|e| !e
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".cognia-")));
        }
    }

    #[tokio::test]
    async fn t091_active_logon_rename_does_not_invoke_run_at_load() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let input = CreateSystemTaskInput {
            trigger: SystemTaskTrigger::OnLogon { user: None },
            ..command_input("日报", "hello")
        };
        let calls =
            crate::scheduler::service::assert_active_metadata_edit(&scheduler, input, &log).await;
        assert!(calls.lines().all(|line| line == "list"), "{calls}");
    }

    #[tokio::test]
    async fn rename_preserves_agent_identity_and_registration() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let original = scheduler
            .create_task(command_input("original-a", "a"))
            .await
            .unwrap();
        fs::write(&log, "").unwrap();
        let renamed = scheduler
            .update_task(&original.id, command_input("renamed", "a"))
            .await
            .unwrap();
        assert_eq!(renamed.id, original.id);
        let listed = scheduler.list_tasks().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "renamed");
        assert_eq!(listed[0].status, SystemTaskStatus::Enabled);
        let rename_calls = fs::read_to_string(&log).unwrap();
        assert!(
            rename_calls.lines().all(|line| line == "list"),
            "{rename_calls}"
        );
        fs::write(&log, "").unwrap();
        scheduler
            .update_task(&original.id, command_input("renamed", "changed-action"))
            .await
            .unwrap();
        let calls = fs::read_to_string(&log).unwrap();
        let changes: Vec<_> = calls.lines().filter(|line| *line != "list").collect();
        let domain = format!("gui/{}", unsafe { libc::geteuid() });
        let path = scheduler.owned_plist(&original.id).unwrap();
        assert_eq!(
            changes,
            [
                format!("bootout {domain}/{}", original.id),
                format!("bootstrap {domain} {}", path.display()),
            ]
        );
    }

    #[tokio::test]
    async fn native_approval_includes_calendar_bytes_and_enabled_state() {
        for trigger in [
            SystemTaskTrigger::Cron {
                expression: "0 9 * * *".into(),
                timezone: None,
            },
            SystemTaskTrigger::Interval {
                seconds: 900,
                start_at: super::super::service::parse_datetime("2027-01-01T09:04:00Z"),
            },
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(dir.path(), "");
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    trigger,
                    ..command_input("calendar", "hello")
                })
                .await
                .unwrap();
            let path = scheduler.owned_plist(&task.id).unwrap();

            let state = crate::scheduler::SchedulerState::new(None);
            assert!(state.scheduler.set(std::sync::Arc::new(scheduler)).is_ok());
            let initial = state.task_revision(&task.id).await.unwrap();
            let edit = CreateSystemTaskInput {
                run_level: RunLevel::Administrator,
                ..command_input("new", "echo")
            };
            let confirmation = state
                .update_task(&task.id, edit, false)
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(initial, state.task_revision(&task.id).await.unwrap());
            let content = fs::read_to_string(&path).unwrap();
            let (header, calendar) = content
                .split_once("<key>StartCalendarInterval</key>")
                .unwrap();
            let (key, calendar) = calendar.split_once("<integer>").unwrap();
            let (value, rest) = calendar.split_once("</integer>").unwrap();
            let edited = format!(
                "{header}<key>StartCalendarInterval</key>{key}<integer>{}</integer>{rest}",
                value.parse::<u32>().unwrap() + 1
            );
            assert_ne!(edited, content);
            fs::write(&path, edited).unwrap();
            let modified = state.task_revision(&task.id).await.unwrap();
            assert_ne!(initial, modified);
            assert!(matches!(
                state.confirm_task(&confirmation.confirmation_id).await,
                Err(SchedulerError::TaskChanged)
            ));

            let active = state.task_revision(&task.id).await.unwrap();
            assert!(state.scheduler().disable_task(&task.id).await.unwrap());
            assert_ne!(active, state.task_revision(&task.id).await.unwrap());
        }
    }

    #[tokio::test]
    async fn lost_stop_receipt_restores_only_the_previously_active_job() {
        for enabled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"if [ "$1" = unload ]; then touch "$AGENTS/stopping"; fi
if [ "$1" = list ] && [ -f "$AGENTS/stopping" ]; then rm "$AGENTS/stopping"; exit 1; fi"#,
            );
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    ..command_input("original", "old")
                })
                .await
                .unwrap();
            let bytes = plist_of(&scheduler, &task.id);
            fs::write(&log, "").unwrap();
            let result = scheduler
                .update_task(&task.id, command_input("replacement", "new"))
                .await;
            if enabled {
                assert!(matches!(result, Err(SchedulerError::Platform(_))));
                assert_eq!(plist_of(&scheduler, &task.id), bytes);
            } else {
                assert_eq!(result.unwrap().status, SystemTaskStatus::Disabled);
                assert!(!fs::read_to_string(log).unwrap().lines().any(starts_agent));
            }
            assert_eq!(
                scheduler.get_task(&task.id).await.unwrap().unwrap().status,
                task.status
            );
        }
    }

    #[tokio::test]
    async fn failed_same_label_update_restores_the_previous_plist() {
        let dir = tempfile::tempdir().unwrap();
        // launchd refuses to load any definition that runs NEWDEF.
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            "if [ \"$1\" = load ] && grep -q NEWDEF \"$3\"; then exit 1; fi",
        );
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();
        let before = plist_of(&scheduler, &task.id);

        let result = scheduler
            .update_task(&task.id, command_input("keep", "NEWDEF"))
            .await;

        assert!(matches!(result, Err(SchedulerError::Platform(_))));
        assert!(before.is_some());
        assert_eq!(plist_of(&scheduler, &task.id), before);
        let calls = fs::read_to_string(&log).unwrap();
        let reload = format!(
            "bootstrap gui/{} {}",
            unsafe { libc::geteuid() },
            scheduler
                .agents_dir
                .join(format!("{}.plist", task.id))
                .display()
        );
        assert_eq!(
            calls.lines().rfind(|line| starts_agent(line)),
            Some(reload.as_str()),
            "the restored agent is loaded again: {calls}"
        );
    }

    #[tokio::test]
    async fn invalid_definition_never_touches_the_existing_agent() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();
        let before = plist_of(&scheduler, &task.id);
        fs::write(&log, "").unwrap();

        let result = scheduler
            .update_task(
                &task.id,
                CreateSystemTaskInput {
                    action: SystemTaskAction::OpenUrl {
                        url: "javascript://x".to_string(),
                    },
                    ..command_input("keep", "old")
                },
            )
            .await;

        assert!(matches!(result, Err(SchedulerError::InvalidConfig(_))));
        assert_eq!(plist_of(&scheduler, &task.id), before);
        assert_eq!(fs::read_to_string(&log).unwrap(), "", "launchd was touched");
    }

    #[tokio::test]
    async fn same_label_update_replaces_the_plist_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _log) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();

        let updated = scheduler
            .update_task(&task.id, command_input("keep", "new"))
            .await
            .unwrap();

        assert_eq!(updated.id, task.id);
        let plist = String::from_utf8(plist_of(&scheduler, &task.id).unwrap()).unwrap();
        assert!(plist.contains("<string>new</string>"), "{plist}");
        assert!(!plist.contains("<string>old</string>"), "{plist}");
    }
}
