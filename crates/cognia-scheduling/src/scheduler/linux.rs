//! Linux systemd implementation
//!
//! Uses systemd user services and timers for task scheduling.

use crate::timing::system_weekdays;
use async_trait::async_trait;
use cron::{Schedule, TimeUnitSpec};
use log::info;
use regex::Regex;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::LazyLock;

use super::error::{Result, SchedulerError};
use super::service::{control_output, RegistrationFiles, RegistrationTarget, TASK_PREFIX};
use super::types::{
    derive_trigger_capabilities, validate_open_url, CreateSystemTaskInput, RunLevel,
    SchedulerCapabilities, SystemTask, SystemTaskAction, SystemTaskStatus, SystemTaskTrigger,
    SystemTriggerKind, TaskMetadataState, TaskRunResult, TranslationValidation, TriggerCapability,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum EnableScope {
    Persistent,
    Runtime,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct TimerState {
    status: SystemTaskStatus,
    scope: EnableScope,
    targets_service: bool,
}

impl TimerState {
    fn matches_service(timer: &str, service: &str) -> bool {
        timer
            .strip_suffix(".timer")
            .is_some_and(|base| service.strip_suffix(".service") == Some(base))
    }

    fn file_targets_service(timer: &str, contents: &str) -> bool {
        contents
            .lines()
            .filter_map(|line| line.split_once('='))
            .filter(|(key, _)| key.trim() == "Unit")
            .all(|(_, unit)| Self::matches_service(timer, unit.trim()))
    }

    fn check_target(self, timer: &str, bytes: &[u8]) -> Result<()> {
        if self.targets_service
            && std::str::from_utf8(bytes)
                .is_ok_and(|contents| Self::file_targets_service(timer, contents))
        {
            Ok(())
        } else {
            Err(SchedulerError::TaskChanged)
        }
    }

    fn enabled(self) -> Result<bool> {
        match self.status {
            SystemTaskStatus::Enabled => Ok(true),
            SystemTaskStatus::Disabled => Ok(false),
            _ => Err(SchedulerError::Platform(
                "Cannot determine whether the timer is enabled".into(),
            )),
        }
    }
}

/// Linux systemd scheduler implementation
#[derive(Clone)]
pub struct LinuxScheduler {
    /// Whether systemctl is available
    available: bool,
    /// User systemd directory
    user_dir: PathBuf,
    /// Command every unit operation runs as `<command…> --user …`. Always
    /// `["systemctl"]` outside tests, which point it at a stub script.
    systemctl_command: Vec<String>,
    definitions: super::service::TaskFileCache,
}

impl LinuxScheduler {
    /// Create a new Linux scheduler instance
    pub fn new() -> Self {
        let available = Self::check_systemctl_available();
        let user_dir = Self::get_user_systemd_dir();

        info!(
            "Linux scheduler initialized: available={}, dir={:?}",
            available, user_dir
        );

        Self {
            available,
            user_dir,
            definitions: Default::default(),
            systemctl_command: vec!["systemctl".to_string()],
        }
    }

    /// Check if systemctl is available
    fn check_systemctl_available() -> bool {
        let mut command = Command::new("systemctl");
        command.args(["--user", "--version"]);
        control_output(command, None)
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// Get user systemd directory
    fn get_user_systemd_dir() -> PathBuf {
        Self::user_systemd_dir(
            std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from),
            std::env::var_os("HOME").map(PathBuf::from),
        )
    }

    fn user_systemd_dir(xdg_config_home: Option<PathBuf>, home: Option<PathBuf>) -> PathBuf {
        xdg_config_home
            .map(|path| path.join("systemd").join("user"))
            .or_else(|| home.map(|path| path.join(".config").join("systemd").join("user")))
            .unwrap_or_else(|| PathBuf::from("/tmp"))
    }

    fn parse_effective_uid(status: &str) -> Option<u32> {
        status.lines().find_map(|line| {
            let mut fields = line.strip_prefix("Uid:")?.split_whitespace();
            fields.nth(1)?.parse().ok()
        })
    }

    fn registration_id(id: &str) -> Result<&str> {
        if id.strip_prefix("cognia_").is_some_and(|body| {
            !body.is_empty()
                && body
                    .bytes()
                    .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
        }) {
            Ok(id)
        } else {
            Err(SchedulerError::InvalidConfig(
                "Unknown Linux task identifier".into(),
            ))
        }
    }

    fn service_name(id: &str) -> String {
        format!("cognia-task-{id}.service")
    }

    fn timer_name(id: &str) -> String {
        format!("cognia-task-{id}.timer")
    }

    fn directive(value: &str) -> Result<String> {
        if value.chars().any(char::is_control) || value.ends_with('\\') {
            return Err(SchedulerError::InvalidConfig(
                "unsafe unit directive".into(),
            ));
        }
        Ok(value.replace('%', "%%"))
    }

    fn exec_word(value: &str) -> Result<String> {
        let escaped = Self::directive(value)?.replace('$', "$$");
        Ok(
            if !escaped.is_empty()
                && escaped
                    .chars()
                    .all(|c| !c.is_whitespace() && !matches!(c, '\'' | '"' | '\\' | ';'))
            {
                escaped
            } else {
                format!("\"{}\"", escaped.replace('\\', "\\\\").replace('"', "\\\""))
            },
        )
    }

    fn exec_args(args: &[String]) -> Result<String> {
        Ok(args
            .iter()
            .map(|arg| Self::exec_word(arg))
            .collect::<Result<Vec<_>>>()?
            .join(" "))
    }

    /// Generate service unit content
    fn generate_service(task: &SystemTask) -> Result<String> {
        let (exec_start, working_dir, env) = Self::build_exec_start(&task.action)?;

        let mut unit = format!(
            r#"[Unit]
Description=Cognia Task: {}
After=network.target

[Service]
Type=oneshot
ExecStart={}
"#,
            Self::directive(&task.name)?,
            exec_start
        );

        if let Some(dir) = working_dir {
            unit.push_str(&format!("WorkingDirectory={}\n", Self::directive(&dir)?));
        }

        for (k, v) in env {
            if k.is_empty()
                || k.starts_with(|ch: char| ch.is_ascii_digit())
                || !k.bytes().all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
            {
                return Err(SchedulerError::InvalidConfig(
                    "invalid environment name".into(),
                ));
            }
            let value = Self::directive(&v)?
                .replace('\\', "\\\\")
                .replace('"', "\\\"");
            unit.push_str(&format!("Environment=\"{k}={value}\"\n"));
        }

        // Logging
        unit.push_str("StandardOutput=journal\n");
        unit.push_str("StandardError=journal\n");

        // Install section
        unit.push_str("\n[Install]\nWantedBy=default.target\n");

        Ok(unit)
    }

    /// Generate timer unit content. `unit_id` is the id the unit files are
    /// written under (`generate_task_name`), never the display name: `Unit=`
    /// must name the service file that actually exists.
    fn generate_timer(task: &SystemTask, unit_id: &str) -> Result<String> {
        let service_name = Self::service_name(unit_id);

        let mut timer = format!(
            r#"[Unit]
Description=Timer for Cognia Task: {}

[Timer]
"#,
            Self::directive(&task.name)?
        );

        let is_calendar_timer = match &task.trigger {
            SystemTaskTrigger::OnBoot { delay_seconds } => {
                timer.push_str(&format!("OnBootSec={}s\n", delay_seconds));
                false
            }
            SystemTaskTrigger::Interval { seconds, start_at } => {
                timer.push_str(&Self::interval_directives(*seconds, *start_at)?);
                start_at.is_some()
            }
            SystemTaskTrigger::Cron {
                expression,
                timezone,
            } => {
                let rows = Self::cron_to_calendar(expression, timezone.as_deref())?;
                for calendar in rows {
                    timer.push_str(&format!("OnCalendar={calendar}\n"));
                }
                true
            }
            SystemTaskTrigger::Once { run_at } => {
                timer.push_str(&format!("OnCalendar={}\n", Self::once_on_calendar(run_at)?));
                true
            }
            SystemTaskTrigger::OnEvent { .. } | SystemTaskTrigger::OnLogon { .. } => {
                return Err(SchedulerError::InvalidConfig(
                    "Trigger cannot be expressed by a systemd user timer".into(),
                ));
            }
        };

        if matches!(
            task.trigger,
            SystemTaskTrigger::Cron { .. }
                | SystemTaskTrigger::Interval {
                    start_at: Some(_),
                    ..
                }
        ) {
            let encoded = serde_json::to_string(&task.trigger)
                .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
            timer.push_str(&format!("X-CogniaTrigger={encoded}\n"));
        }
        // Persistent=true only meaningful for OnCalendar timers; systemd ignores it for monotonic timers
        if is_calendar_timer {
            timer.push_str("Persistent=true\n");
        }
        timer.push_str(&format!("Unit={}\n", service_name));
        timer.push_str("\n[Install]\nWantedBy=timers.target\n");

        Ok(timer)
    }

    fn interval_directives(
        seconds: u64,
        start_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<String> {
        use chrono::Timelike;
        use std::collections::BTreeMap;
        if seconds == 0 {
            return Err(SchedulerError::InvalidConfig(
                "An interval must be positive".into(),
            ));
        }
        let Some(start) = start_at else {
            return Ok(format!("OnUnitActiveSec={seconds}s\nOnBootSec=60s\n"));
        };
        if 86400 % seconds != 0 {
            return Err(SchedulerError::InvalidConfig(
                "An anchored interval must divide a UTC day evenly".into(),
            ));
        }
        let phase = u64::from(start.num_seconds_from_midnight()) % seconds;
        let fraction = if start.timestamp_subsec_micros() > 0 {
            format!(".{:06}", start.timestamp_subsec_micros())
        } else {
            String::new()
        };
        let mut rows = String::from("AccuracySec=1us\n");
        if 60 % seconds == 0 {
            let second = (phase..60)
                .step_by(seconds as usize)
                .map(|value| format!("{value:02}{fraction}"))
                .collect::<Vec<_>>()
                .join(",");
            rows.push_str(&format!("OnCalendar=*-*-* *:*:{second} UTC\n"));
        } else {
            // A single expression may combine hours only if the minute and
            // second are identical. A 90 s grid alternates the second field.
            let mut by_clock: BTreeMap<_, Vec<_>> = BTreeMap::new();
            for slot in (phase..86400).step_by(seconds as usize) {
                by_clock
                    .entry((slot / 60 % 60, slot % 60))
                    .or_default()
                    .push(slot / 3600);
            }
            for ((minute, second), hours) in by_clock {
                let hour = if hours.len() == 24 {
                    "*".to_owned()
                } else {
                    hours
                        .iter()
                        .map(|h| format!("{h:02}"))
                        .collect::<Vec<_>>()
                        .join(",")
                };
                rows.push_str(&format!(
                    "OnCalendar=*-*-* {hour}:{minute:02}:{second:02}{fraction} UTC\n"
                ));
            }
        }
        Ok(rows)
    }

    /// The absolute instant of a one-time trigger as an `OnCalendar=` value.
    ///
    /// A bare `YYYY-MM-DD HH:MM:SS` is read by systemd in the HOST's timezone,
    /// so writing the input's wall clock without its offset moved the run by
    /// the difference (`09:00+08:00` became 09:00 local). The instant is
    /// converted to UTC and written with the `UTC` suffix systemd accepts in
    /// calendar specifications since v228, and a sub-second instant is rounded
    /// up to the next second so the timer never fires early.
    fn once_on_calendar(run_at: &str) -> Result<String> {
        let dt = chrono::DateTime::parse_from_rfc3339(run_at)
            .map_err(|e| SchedulerError::InvalidConfig(format!("Invalid datetime: {}", e)))?;
        let seconds = dt.timestamp() + i64::from(dt.timestamp_subsec_nanos() != 0);
        let utc = chrono::DateTime::from_timestamp(seconds, 0).ok_or_else(|| {
            SchedulerError::InvalidConfig("Datetime is outside the systemd range".to_string())
        })?;
        Ok(format!("{} UTC", utc.format("%Y-%m-%d %H:%M:%S")))
    }

    fn cron_to_calendar(expression: &str, timezone: Option<&str>) -> Result<Vec<String>> {
        let parts: Vec<_> = expression.split_whitespace().collect();
        let [minute, hour, dom, month, dow] = parts.as_slice() else {
            return Err(SchedulerError::InvalidCron("Expected five fields".into()));
        };
        let weekdays = system_weekdays(dow).map_err(SchedulerError::InvalidCron)?;
        let schedule: Schedule = format!("0 {minute} {hour} {dom} {month} *")
            .parse()
            .map_err(|e: cron::error::Error| SchedulerError::InvalidCron(e.to_string()))?;
        let zone = match timezone {
            Some(zone) => {
                let zone: chrono_tz::Tz = zone.parse().map_err(|_| {
                    SchedulerError::InvalidConfig(format!("Unknown IANA timezone: {zone}"))
                })?;
                format!(" {zone}")
            }
            None => String::new(),
        };
        fn wildcard(field: &str) -> bool {
            matches!(field, "*" | "?")
        }
        fn numbers(field: &str, spec: &impl TimeUnitSpec) -> String {
            if wildcard(field) {
                return "*".to_string();
            }
            spec.iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(",")
        }
        let clock = format!(
            "{}:{}:00{zone}",
            numbers(hour, schedule.hours()),
            numbers(minute, schedule.minutes())
        );
        let months = numbers(month, schedule.months());
        let mut rows = Vec::new();
        if wildcard(dow) || !wildcard(dom) {
            let possible = schedule.months().iter().any(|month| {
                schedule
                    .days_of_month()
                    .iter()
                    .any(|day| chrono::NaiveDate::from_ymd_opt(2000, month, day).is_some())
            });
            if possible {
                rows.push(format!(
                    "*-{months}-{} {clock}",
                    numbers(dom, schedule.days_of_month())
                ));
            }
        }
        if !wildcard(dow) {
            let days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
            let selected = weekdays
                .into_iter()
                .map(|day| days[day as usize])
                .collect::<Vec<_>>()
                .join(",");
            rows.push(format!("{selected} *-{months}-* {clock}"));
        }
        if rows.is_empty() {
            return Err(SchedulerError::InvalidCron(
                "No matching calendar date".into(),
            ));
        }
        Ok(rows)
    }

    /// Build ExecStart command
    fn build_exec_start(
        action: &SystemTaskAction,
    ) -> Result<(String, Option<String>, HashMap<String, String>)> {
        match action {
            SystemTaskAction::ExecuteScript { .. } => Err(SchedulerError::NotAvailable(
                super::types::SCRIPT_UNAVAILABLE.into(),
            )),
            SystemTaskAction::RunCommand {
                command,
                args,
                working_dir,
                env,
            } => {
                let exec_start = Self::exec_word(command)?;
                let exec_start = if args.is_empty() {
                    exec_start
                } else {
                    format!("{exec_start} {}", Self::exec_args(args)?)
                };

                Ok((exec_start, working_dir.clone(), env.clone()))
            }
            SystemTaskAction::LaunchApp { path, args } => {
                let exec_start = Self::exec_word(path)?;
                let exec_start = if args.is_empty() {
                    exec_start
                } else {
                    format!("{exec_start} {}", Self::exec_args(args)?)
                };

                Ok((exec_start, None, HashMap::new()))
            }
            SystemTaskAction::OpenUrl { url } => {
                validate_open_url(url).map_err(SchedulerError::InvalidConfig)?;
                // `xdg-open` hands the URL to the registered handler (the
                // Cognia desktop app for `cognia://`, the browser for https).
                // Absolute path: systemd < 239 rejects a bare program name in
                // `ExecStart=`. `validate_open_url` already rejects `%`, so
                // no specifier escaping is needed on the URL.
                Ok((format!("/usr/bin/xdg-open {}", url), None, HashMap::new()))
            }
        }
    }

    fn parse_unit_value(content: &str, key: &str) -> Option<String> {
        for line in content.lines() {
            let line = line.trim();
            if line.starts_with('#') {
                continue;
            }
            if let Some(rest) = line.strip_prefix(&format!("{key}=")) {
                let value = rest.trim();
                return Some(
                    value
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                        .unwrap_or(value)
                        .to_owned(),
                );
            }
        }
        None
    }

    fn parse_duration_seconds(raw: &str) -> Option<u64> {
        let value = raw.trim().to_ascii_lowercase();
        if value.is_empty() {
            return None;
        }
        if let Ok(seconds) = value.parse::<u64>() {
            return Some(seconds);
        }

        let (num, unit) = value.split_at(value.find(|c: char| !c.is_ascii_digit())?);
        let num = num.parse::<u64>().ok()?;
        match unit {
            "s" | "sec" | "secs" | "second" | "seconds" => Some(num),
            "m" | "min" | "mins" | "minute" | "minutes" => Some(num * 60),
            "h" | "hr" | "hour" | "hours" => Some(num * 3600),
            "d" | "day" | "days" => Some(num * 24 * 3600),
            _ => None,
        }
    }

    fn parse_oncalendar_to_trigger(value: &str) -> Option<SystemTaskTrigger> {
        let trimmed = value.trim();
        // A one-time timer: `… UTC` is what `once_on_calendar` writes. A bare
        // datetime is what systemd reads in the host timezone, so that is the
        // instant it will fire at, and the instant reported back.
        if let Some(utc) = trimmed.strip_suffix(" UTC") {
            if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(utc.trim(), "%Y-%m-%d %H:%M:%S") {
                return Some(SystemTaskTrigger::Once {
                    run_at: dt
                        .and_utc()
                        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                });
            }
        }
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
            use chrono::TimeZone;
            if let Some(local) = chrono::Local.from_local_datetime(&dt).earliest() {
                return Some(SystemTaskTrigger::Once {
                    run_at: local.to_rfc3339(),
                });
            }
        }

        static CLOCK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(\d{1,2}):(\d{1,2}):00").expect("systemd calendar time expression")
        });
        let captures = CLOCK.captures(trimmed)?;
        let hour = captures.get(1)?.as_str().parse::<u32>().ok()?;
        let minute = captures.get(2)?.as_str().parse::<u32>().ok()?;
        let dow = if trimmed.starts_with("Mon")
            || trimmed.starts_with("Tue")
            || trimmed.starts_with("Wed")
            || trimmed.starts_with("Thu")
            || trimmed.starts_with("Fri")
            || trimmed.starts_with("Sat")
            || trimmed.starts_with("Sun")
        {
            let day = trimmed
                .split_whitespace()
                .next()
                .unwrap_or("*")
                .replace("..", "-")
                .replace("Sun", "0")
                .replace("Mon", "1")
                .replace("Tue", "2")
                .replace("Wed", "3")
                .replace("Thu", "4")
                .replace("Fri", "5")
                .replace("Sat", "6");
            day
        } else {
            "*".to_string()
        };

        Some(SystemTaskTrigger::Cron {
            expression: format!("{minute} {hour} * * {dow}"),
            timezone: None,
        })
    }

    fn parse_trigger_from_units(timer_content: &str) -> Option<SystemTaskTrigger> {
        if let Some(value) = Self::parse_unit_value(timer_content, "X-CogniaTrigger") {
            return serde_json::from_str(&value).ok();
        }
        if let Some(value) = Self::parse_unit_value(timer_content, "OnUnitActiveSec")
            .and_then(|v| Self::parse_duration_seconds(&v))
        {
            return Some(SystemTaskTrigger::Interval {
                seconds: value,
                start_at: None,
            });
        }

        if let Some(value) = Self::parse_unit_value(timer_content, "OnBootSec")
            .and_then(|v| Self::parse_duration_seconds(&v))
        {
            return Some(SystemTaskTrigger::OnBoot {
                delay_seconds: value,
            });
        }

        let on_calendar = Self::parse_unit_value(timer_content, "OnCalendar")?;
        Self::parse_oncalendar_to_trigger(&on_calendar)
    }

    fn arg_value(args: &[String], key: &str) -> Option<String> {
        super::arg_value(args, key)
    }

    fn parse_service_env(service_content: &str) -> HashMap<String, String> {
        let mut env = HashMap::new();
        for line in service_content.lines() {
            let line = line.trim();
            if let Some(value) = line.strip_prefix("Environment=") {
                let value = value.trim().trim_matches('"');
                if let Some((key, val)) = value.split_once('=') {
                    env.insert(key.to_string(), val.to_string());
                }
            }
        }
        env
    }

    fn parse_action_from_service(service_content: &str) -> Option<SystemTaskAction> {
        let exec = Self::parse_unit_value(service_content, "ExecStart")?;
        let mut parts = exec
            .split_whitespace()
            .map(|item| item.trim_matches('\'').trim_matches('"').to_string())
            .collect::<Vec<_>>();
        if parts.is_empty() {
            return None;
        }

        let command = parts.remove(0);
        let args = parts;
        let working_dir = Self::parse_unit_value(service_content, "WorkingDirectory");
        let env = Self::parse_service_env(service_content);

        if args.iter().any(|arg| arg == "execute-script") {
            let language =
                Self::arg_value(&args, "--language").unwrap_or_else(|| "unknown".to_string());
            let timeout_secs = Self::arg_value(&args, "--timeout")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(300);
            let memory_mb = Self::arg_value(&args, "--memory")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(512);
            let use_sandbox = args.iter().any(|arg| arg == "--sandbox");
            let code_b64 = Self::arg_value(&args, "--code-b64").unwrap_or_default();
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
            args,
            working_dir,
            env,
        })
    }

    /// Run systemctl command
    fn systemctl(&self, args: &[&str]) -> Result<std::process::Output> {
        let (program, prefix) = self
            .systemctl_command
            .split_first()
            .ok_or_else(|| std::io::Error::other("no systemctl command configured"))?;
        let mut command = Command::new(program);
        command.args(prefix).arg("--user").args(args);
        control_output(command, None)
    }

    /// The task a definition describes, written under `unit_id`.
    fn task_from_input(unit_id: &str, input: CreateSystemTaskInput) -> SystemTask {
        super::task_from_input(unit_id, input)
    }

    /// Both unit files for `task`, written as `unit_id`. Pure: a definition
    /// that cannot be expressed fails here, before anything on disk or in
    /// systemd is touched.
    fn render_units(task: &SystemTask, unit_id: &str) -> Result<(String, String)> {
        let mut service = Self::generate_service(task)?;
        service.push_str(&format!(
            "\n# Cognia registration {}\n",
            uuid::Uuid::new_v4()
        ));
        Ok((service, Self::generate_timer(task, unit_id)?))
    }

    fn timer_states(
        &self,
        timers: &[String],
        include_loaded: bool,
    ) -> Result<HashMap<String, Option<TimerState>>> {
        if !self.available {
            return Err(SchedulerError::NotAvailable("systemd not available".into()));
        }
        let mut states = HashMap::new();
        let mut args = vec![
            "show",
            "--property=Id,LoadState,UnitFileState,ActiveState,Unit,NeedDaemonReload",
        ];
        args.extend(timers.iter().map(String::as_str));
        if include_loaded {
            args.push("cognia-task-cognia_*.timer");
        }
        let output = self.systemctl(&args)?;
        if !output.status.success() && output.status.code() != Some(4) {
            return Err(SchedulerError::Platform(format!(
                "systemctl show failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for block in text.split("\n\n").filter(|block| !block.trim().is_empty()) {
            let values: HashMap<_, _> = block
                .lines()
                .filter_map(|line| line.split_once('='))
                .collect();
            let id = values.get("Id").ok_or_else(|| {
                SchedulerError::Platform("Incomplete systemctl show response".into())
            })?;
            let state = match (
                values.get("LoadState").copied(),
                values.get("UnitFileState").copied(),
                values.get("ActiveState").copied(),
            ) {
                (
                    Some("loaded"),
                    Some("enabled" | "enabled-runtime"),
                    Some("active" | "activating"),
                ) => Some(SystemTaskStatus::Enabled),
                (Some("loaded"), Some("disabled"), Some("inactive")) => {
                    Some(SystemTaskStatus::Disabled)
                }
                (Some("not-found"), _, Some("inactive")) => None,
                (_, _, Some("failed")) => Some(SystemTaskStatus::Failed),
                _ => Some(SystemTaskStatus::Unknown),
            };
            let scope = if values.get("UnitFileState") == Some(&"enabled-runtime") {
                EnableScope::Runtime
            } else {
                EnableScope::Persistent
            };
            let state = state.map(|status| TimerState {
                status,
                scope,
                targets_service: values.get("NeedDaemonReload") == Some(&"no")
                    && values
                        .get("Unit")
                        .is_some_and(|unit| TimerState::matches_service(id, unit)),
            });
            if states
                .insert((*id).to_string(), state)
                .is_some_and(|previous| previous != state)
            {
                return Err(SchedulerError::TaskChanged);
            }
        }
        if !output.status.success() && !states.values().any(Option::is_none) {
            return Err(SchedulerError::Platform(
                "systemctl could not determine unit state".into(),
            ));
        }
        if timers.iter().any(|unit| !states.contains_key(unit)) {
            return Err(SchedulerError::Platform(
                "systemctl did not report every requested timer".into(),
            ));
        }
        Ok(states)
    }

    fn probe_timer(&self, timer: &str) -> Result<Option<TimerState>> {
        Ok(self.timer_states(&[timer.to_string()], false)?[timer])
    }

    fn timer_state(&self, timer: &str) -> Result<TimerState> {
        self.probe_timer(timer)?.ok_or_else(|| {
            SchedulerError::Platform(format!("Timer file is not registered: {timer}"))
        })
    }

    fn require_absent(&self, timer: &str) -> Result<()> {
        let path = self.user_dir.join(timer);
        if self.probe_timer(timer)?.is_some()
            || path.try_exists()?
            || path.with_extension("service").try_exists()?
        {
            return Err(SchedulerError::Platform(format!(
                "Incomplete timer registration: {timer}"
            )));
        }
        Ok(())
    }

    fn enable_installed(
        &self,
        timer: &str,
        scope: EnableScope,
        files: &RegistrationFiles<'_>,
    ) -> Result<()> {
        let state = self.timer_state(timer)?;
        state.check_target(timer, &fs::read(self.user_dir.join(timer))?)?;
        files.check()?;
        self.set_enabled(timer, true, scope)
    }

    fn set_enabled(&self, timer: &str, enabled: bool, scope: EnableScope) -> Result<()> {
        let action = if enabled { "enable" } else { "disable" };
        let output = match scope {
            EnableScope::Persistent => self.systemctl(&[action, "--now", timer])?,
            EnableScope::Runtime => self.systemctl(&[action, "--now", "--runtime", timer])?,
        };
        if !output.status.success() {
            return Err(SchedulerError::Platform(format!(
                "systemctl {action} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )));
        }
        let state = self.timer_state(timer)?;
        if state.status != SystemTaskStatus::from_enabled(enabled)
            || enabled && (state.scope != scope || !state.targets_service)
        {
            return Err(SchedulerError::Platform(format!(
                "systemctl {action} did not take effect for {timer}"
            )));
        }
        Ok(())
    }

    fn can_reload_timer(before: &[u8], after: &str) -> bool {
        fn activation(unit: &str) -> impl Iterator<Item = &str> {
            unit.lines()
                .filter(|line| {
                    !line.is_empty() && !line.starts_with('#') && !line.starts_with("Description=")
                })
                // Reload waiting timers in place. A fresh activation replays an elapsed OnBootSec.
                .map(|line| match line.split_once('=') {
                    Some((key @ ("OnUnitActiveSec" | "OnBootSec"), _)) => key,
                    _ => line,
                })
        }
        std::str::from_utf8(before).is_ok_and(|old| activation(old).eq(activation(after)))
    }

    fn install_units(
        &self,
        unit_id: &str,
        service: &str,
        timer: &str,
        state: TimerState,
        previous: Option<(&[u8], &[u8])>,
    ) -> Result<()> {
        let name = Self::timer_name(unit_id);
        let path = self.user_dir.join(&name);
        let mut files = RegistrationFiles::default();
        files.stage(
            &path.with_extension("service"),
            previous.map(|p| p.0),
            Some(service.as_bytes()),
        )?;
        files.stage(&path, previous.map(|p| p.1), Some(timer.as_bytes()))?;
        let enabled = state.enabled()?;
        let keep_active = enabled
            && state.targets_service
            && previous.is_some_and(|(_, old_timer)| Self::can_reload_timer(old_timer, timer));
        let restart = previous.is_some() && enabled && !keep_active;
        if restart {
            if let Err(error) = self.set_enabled(&name, false, state.scope) {
                let actual = self.timer_state(&name);
                files.check()?;
                if actual?.status == SystemTaskStatus::Disabled {
                    self.enable_installed(&name, state.scope, &files)?;
                }
                return Err(error);
            }
        }
        let mut reloaded = false;
        let install = files.publish().and_then(|()| {
            reloaded = true;
            self.daemon_reload()?;
            files.check()?;
            if keep_active {
                if self.timer_state(&name)? != state {
                    return Err(SchedulerError::TaskChanged);
                }
            } else if enabled {
                self.enable_installed(&name, state.scope, &files)?;
            } else if self.timer_state(&name)?.status != SystemTaskStatus::Disabled {
                return Err(SchedulerError::Platform(format!(
                    "Timer did not remain disabled: {name}"
                )));
            }
            files.check()
        });
        if let Err(error) = install {
            let allow_restart = !reloaded
                || keep_active
                || files.prepare_rollback(
                    || match self.probe_timer(&name)? {
                        None => Ok(true),
                        Some(current) => Ok(!current.enabled()?),
                    },
                    || self.set_enabled(&name, false, state.scope),
                )?;
            files.rollback()?;
            if reloaded {
                self.daemon_reload()?;
            }
            files.check()?;
            if restart && allow_restart {
                self.enable_installed(&name, state.scope, &files)?;
                files.check()?;
            }
            return Err(error);
        }
        Ok(())
    }

    fn read_if_exists(path: &std::path::Path) -> Result<Option<Vec<u8>>> {
        match fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    fn replace_units(
        &self,
        task: &mut SystemTask,
        target: &RegistrationTarget,
    ) -> Result<SystemTaskStatus> {
        let unit_id = task.id.as_str();
        let service_path = self.user_dir.join(Self::service_name(unit_id));
        let timer_name = Self::timer_name(unit_id);
        let timer_path = self.user_dir.join(&timer_name);
        let previous_service = fs::read(&service_path)?;
        let previous_timer = Self::read_if_exists(&timer_path)?
            .ok_or_else(|| SchedulerError::TaskNotFound(unit_id.into()))?;
        if let Some(previous) = std::str::from_utf8(&previous_timer)
            .ok()
            .and_then(Self::parse_trigger_from_units)
        {
            task.trigger.preserve_interval_start(&previous);
        }
        let (service, timer) = Self::render_units(task, unit_id)?;
        let state = self.timer_state(&timer_name)?;
        target.verify_files(state.status, &[&previous_service, &previous_timer])?;
        self.install_units(
            unit_id,
            &service,
            &timer,
            state,
            Some((&previous_service, &previous_timer)),
        )?;
        task.native_definition = Some(super::service::native_definition(&[
            service.as_bytes(),
            timer.as_bytes(),
        ]));
        self.definitions.remove(unit_id);
        Ok(state.status)
    }

    fn load_units(&self, id: &str, state: TimerState) -> Result<SystemTask> {
        let status = state.status;
        let timer = Self::timer_name(id);
        let timer_path = self.user_dir.join(&timer);
        let service_path = self.user_dir.join(Self::service_name(id));
        let mut task = self
            .definitions
            .read(id, &[&timer_path, &service_path], status, || {
                let timer_content = fs::read_to_string(&timer_path)?;
                let service_content = fs::read_to_string(&service_path)?;
                let parsed_trigger = Self::parse_trigger_from_units(&timer_content);
                let parsed_action = Self::parse_action_from_service(&service_content);
                let metadata_state = if parsed_trigger.is_some()
                    && parsed_action.is_some()
                    && TimerState::file_targets_service(&timer, &timer_content)
                {
                    TaskMetadataState::Full
                } else {
                    TaskMetadataState::Degraded
                };

                Ok(SystemTask {
                    id: id.to_string(),
                    name: Self::parse_unit_value(&service_content, "Description")
                        .and_then(|v| {
                            v.strip_prefix("Cognia Task: ")
                                .map(|s| s.replace("%%", "%"))
                        })
                        .unwrap_or_else(|| id.trim_start_matches(TASK_PREFIX).to_string()),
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
                    native_definition: Some(super::service::native_definition(&[
                        service_content.as_bytes(),
                        timer_content.as_bytes(),
                    ])),
                })
            })?;
        if !state.targets_service {
            task.metadata_state = TaskMetadataState::Degraded;
        }
        Ok(task)
    }

    fn units_exist(&self, unit_id: &str) -> bool {
        self.unit_exists(&Self::service_name(unit_id))
            || self.unit_exists(&Self::timer_name(unit_id))
    }

    /// Check if a unit exists
    fn unit_exists(&self, unit_name: &str) -> bool {
        self.user_dir.join(unit_name).exists()
    }

    /// Reload systemd daemon
    fn daemon_reload(&self) -> Result<()> {
        let output = self.systemctl(&["daemon-reload"])?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(SchedulerError::Platform(format!(
                "daemon-reload failed: {}",
                stderr
            )));
        }
        Ok(())
    }
}

impl Default for LinuxScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl super::service::NativeScheduler for LinuxScheduler {
    fn capabilities(&self) -> SchedulerCapabilities {
        let trigger_caps = self.get_trigger_capabilities();
        let supported_triggers = trigger_caps
            .iter()
            .filter(|tc| tc.available)
            .map(|tc| tc.trigger_type.clone())
            .collect();
        SchedulerCapabilities {
            os: "linux".to_string(),
            backend: "systemd".to_string(),
            available: self.available,
            can_elevate: false, // User services only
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
                "systemd not available".to_string(),
            ));
        }

        // Ensure directory exists
        fs::create_dir_all(&self.user_dir)?;

        let task_name = super::service::new_task_name().to_ascii_lowercase();

        // Check if already exists
        if self.units_exist(&task_name) {
            return Err(SchedulerError::TaskAlreadyExists(task_name));
        }

        let mut task = Self::task_from_input(&task_name, input);
        let (service_content, timer_content) = Self::render_units(&task, &task_name)?;
        self.install_units(
            &task_name,
            &service_content,
            &timer_content,
            TimerState {
                status: task.status,
                scope: EnableScope::Persistent,
                targets_service: true,
            },
            None,
        )?;

        task.native_definition = Some(super::service::native_definition(&[
            service_content.as_bytes(),
            timer_content.as_bytes(),
        ]));
        info!("Created Linux task: {}", task_name);
        Ok(task)
    }

    fn update_task(
        &self,
        target: &RegistrationTarget,
        input: CreateSystemTaskInput,
    ) -> Result<SystemTask> {
        let id = Self::registration_id(&target.id)?;
        let mut task = Self::task_from_input(id, input);
        task.status = self.replace_units(&mut task, target)?;
        info!("Updated Linux task: {}", id);
        Ok(task)
    }

    fn delete_task(&self, target: &RegistrationTarget) -> Result<bool> {
        let id = Self::registration_id(&target.id)?;
        if !self.available {
            return Err(SchedulerError::NotAvailable("systemd not available".into()));
        }
        let timer = Self::timer_name(id);
        let timer_path = self.user_dir.join(&timer);
        let service_path = self.user_dir.join(Self::service_name(id));
        let Some(previous_timer) = Self::read_if_exists(&timer_path)? else {
            self.require_absent(&timer)?;
            return target.missing();
        };
        let previous_service = fs::read(&service_path)?;
        let state = self.timer_state(&timer)?;
        target.verify_files(state.status, &[&previous_service, &previous_timer])?;
        let mut files = RegistrationFiles::default();
        files.stage(&timer_path, Some(&previous_timer), None)?;
        files.stage(&service_path, Some(&previous_service), None)?;
        if state.status != SystemTaskStatus::Disabled {
            self.set_enabled(&timer, false, state.scope)?;
        }
        let removal = files.publish().and_then(|()| {
            self.daemon_reload()?;
            self.require_absent(&timer)
        });
        if let Err(error) = removal {
            files.rollback()?;
            self.daemon_reload()?;
            return Err(error);
        }
        self.definitions.remove(id);
        info!("Deleted Linux task: {}", id);
        Ok(true)
    }

    fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        let id = Self::registration_id(id)?;
        if !self.available {
            return Err(SchedulerError::NotAvailable("systemd not available".into()));
        }
        let timer = Self::timer_name(id);
        if !self.user_dir.join(&timer).try_exists()? {
            self.require_absent(&timer)?;
            return Ok(None);
        }
        self.load_units(id, self.timer_state(&timer)?).map(Some)
    }

    fn definition_revision(&self, id: &str) -> Result<super::service::RegistrationDefinition> {
        let id = Self::registration_id(id)?;
        let timer = Self::timer_name(id);
        let status = self.timer_state(&timer)?.status;
        let service = fs::read(self.user_dir.join(Self::service_name(id)))?;
        let timer = fs::read(self.user_dir.join(timer))?;
        Ok(super::service::RegistrationDefinition::new(
            status,
            super::service::native_definition(&[&service, &timer]),
        ))
    }

    fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        if !self.available {
            return Err(SchedulerError::NotAvailable("systemd not available".into()));
        }
        let mut ids = Vec::new();
        if self.user_dir.try_exists()? {
            for entry in fs::read_dir(&self.user_dir)? {
                let name = entry?.file_name();
                let name = name.to_string_lossy();
                let Some(unit) = name.strip_prefix("cognia-task-") else {
                    continue;
                };
                if !unit.starts_with("cognia_") {
                    continue;
                }
                if let Some(id) = unit
                    .strip_suffix(".timer")
                    .or_else(|| unit.strip_suffix(".service"))
                {
                    ids.push(Self::registration_id(id)?.to_owned());
                }
            }
        }
        ids.sort_unstable();
        ids.dedup();
        let timers: Vec<_> = ids.iter().map(|id| Self::timer_name(id)).collect();
        let mut states = self.timer_states(&timers, true)?;
        let mut tasks = Vec::with_capacity(timers.len());
        for (id, name) in ids.iter().zip(timers) {
            let state = states.remove(&name).flatten().ok_or_else(|| {
                SchedulerError::Platform(format!("Timer file is not registered: {name}"))
            })?;
            tasks.push(self.load_units(id, state)?);
        }
        if states.values().any(Option::is_some) {
            return Err(SchedulerError::Platform(
                "A registered timer is missing its file".into(),
            ));
        }
        self.definitions.retain_listed(&tasks);
        Ok(tasks)
    }

    fn set_task_enabled(&self, target: &RegistrationTarget, enabled: bool) -> Result<bool> {
        let timer = Self::timer_name(Self::registration_id(&target.id)?);
        let path = self.user_dir.join(&timer);
        if !path.try_exists()? {
            self.require_absent(&timer)?;
            return target.missing();
        }
        let state = self.timer_state(&timer)?;
        let service = path.with_extension("service");
        let previous_service = Self::read_if_exists(&service)?;
        if (enabled || target.is_reviewed()) && previous_service.is_none() {
            return Err(SchedulerError::Platform(format!(
                "Missing service for {timer}"
            )));
        }
        let previous_timer = fs::read(&path)?;
        if let Some(bytes) = &previous_service {
            target.verify_files(state.status, &[bytes, &previous_timer])?;
        }
        if enabled {
            state.check_target(&timer, &previous_timer)?;
        }
        if state.status != SystemTaskStatus::from_enabled(enabled) {
            self.set_enabled(&timer, enabled, state.scope)?;
            if fs::read(&path)? != previous_timer
                || Self::read_if_exists(&service)? != previous_service
            {
                return Err(SchedulerError::TaskChanged);
            }
        }
        Ok(true)
    }

    async fn start_task_now(
        &self,
        target: RegistrationTarget,
    ) -> Result<super::service::TaskLaunch> {
        let service_name = Self::service_name(Self::registration_id(&target.id)?);
        let start = std::time::Instant::now();
        let output = self
            .with_task(&service_name, move |s, name| {
                if target.is_reviewed() {
                    target.verify(s.definition_revision(&target.id)?)?;
                }
                s.systemctl(&["start", "--no-block", name])
            })
            .await?;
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
        // User services don't need elevation
        Ok(true)
    }

    fn is_elevated(&self) -> bool {
        fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|status| Self::parse_effective_uid(&status))
            == Some(0)
    }

    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
        derive_trigger_capabilities(|kind| {
            match kind {
            SystemTriggerKind::Cron => (true, false, vec![], vec!["Uses systemd OnCalendar directive. Persistent=true ensures missed runs are caught up.".to_string()]),
            SystemTriggerKind::Interval => (true, false, vec![], vec!["Uses systemd OnUnitActiveSec. First run triggered 60s after boot via OnBootSec.".to_string()]),
            SystemTriggerKind::Once => (true, false, vec![], vec!["Uses systemd OnCalendar with a fixed datetime. Persistent=true ensures the run happens even if missed.".to_string()]),
            SystemTriggerKind::OnBoot => (true, false, vec![], vec!["Uses systemd OnBootSec. Runs as a user service after the user's systemd instance starts.".to_string()]),
            SystemTriggerKind::OnLogon => (false, false, vec!["systemd user services start at user login automatically; use 'on_boot' with a short delay for equivalent behavior.".to_string()], vec![]),
            SystemTriggerKind::OnEvent => (false, false, vec!["Event-based triggers are not supported via systemd user timers.".to_string()], vec![]),
        }
        })
    }

    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation {
        match trigger {
            SystemTaskTrigger::OnEvent { .. } => TranslationValidation {
                valid: false,
                errors: vec![
                    "Event-based triggers are not supported via systemd user timers.".to_string(),
                ],
                warnings: vec![],
                native_representation: None,
            },
            SystemTaskTrigger::OnLogon { .. } => TranslationValidation {
                valid: false,
                errors: vec![
                    "systemd user services start at user login automatically; use 'on_boot' with a short delay for equivalent behavior.".to_string(),
                ],
                warnings: vec![],
                native_representation: None,
            },
            SystemTaskTrigger::Cron { expression, timezone } => {
                match Self::cron_to_calendar(expression, timezone.as_deref()) {
                    Ok(cal) => TranslationValidation {
                        valid: true,
                        errors: vec![],
                        warnings: vec![],
                        native_representation: Some(format!("systemd: OnCalendar={}", cal.join("\nOnCalendar="))),
                    },
                    Err(e) => TranslationValidation {
                        valid: false,
                        errors: vec![format!(
                            "Cron expression cannot be converted to systemd OnCalendar: {}",
                            e
                        )],
                        warnings: vec![],
                        native_representation: None,
                    },
                }
            }
            SystemTaskTrigger::Interval { seconds,start_at } => match Self::interval_directives(*seconds,*start_at){
                Ok(rows)=>TranslationValidation {
                    valid:true,errors:vec![],warnings:vec![],
                    native_representation:Some(format!("systemd: {}", rows.trim_end()))
                },
                Err(error)=>TranslationValidation {
                    valid:false,errors:vec![error.to_string()],warnings:vec![],native_representation:None
                }
            },
            SystemTaskTrigger::Once { run_at } => match Self::once_on_calendar(run_at) {
                Ok(calendar) => TranslationValidation {
                    valid: true,
                    errors: vec![],
                    warnings: super::service::boundary_rounding_warnings(trigger,1),
                    native_representation: Some(format!("systemd: OnCalendar={}", calendar)),
                },
                Err(e) => TranslationValidation {
                    valid: false,
                    errors: vec![e.to_string()],
                    warnings: vec![],
                    native_representation: None,
                },
            },
            SystemTaskTrigger::OnBoot { delay_seconds } => TranslationValidation {
                valid: true,
                errors: vec![],
                warnings: vec![],
                native_representation: Some(format!("systemd: OnBootSec={}s", delay_seconds)),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::SystemScheduler;

    fn cron_timer(expression: &str, timezone: Option<&str>) -> Result<String> {
        let mut task =
            LinuxScheduler::task_from_input("Cognia_123", command_input("每日报告", "hello"));
        task.trigger = SystemTaskTrigger::Cron {
            expression: expression.into(),
            timezone: timezone.map(String::from),
        };
        LinuxScheduler::generate_timer(&task, &task.id)
    }

    #[test]
    fn app_weekday_fields_agree_with_systemd() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../test-fixtures/scheduler/cron-dialect.json"
        ))
        .unwrap();
        let days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        for case in vectors["systemWeekdays"].as_array().unwrap() {
            let field = case["field"].as_str().unwrap();
            let selected = case["days"]
                .as_array()
                .unwrap()
                .iter()
                .map(|day| days[day.as_u64().unwrap() as usize])
                .collect::<Vec<_>>()
                .join(",");
            let timer = cron_timer(&format!("0 9 * * {field}"), Some("UTC")).unwrap();
            assert!(
                timer.contains(&format!("OnCalendar={selected} *-*-* 9:0:00 UTC\n")),
                "{field} -> {timer}"
            );
        }
    }

    #[test]
    fn anchored_interval_uses_the_utc_calendar_not_boot_or_previous_delivery_time() {
        let mut task =
            LinuxScheduler::task_from_input("Cognia_123", command_input("hourly", "hello"));
        let input =
            serde_json::json!({"type":"interval","seconds":3600,"start_at":"2027-01-01T09:00:00Z"});
        task.trigger = serde_json::from_value(input.clone()).unwrap();
        let timer = LinuxScheduler::generate_timer(&task, &task.id).unwrap();
        assert!(timer.contains("OnCalendar=*-*-* *:00:00 UTC\n"), "{timer}");
        assert!(!timer.contains("OnUnitActiveSec=") && !timer.contains("OnBootSec="));
        assert_eq!(
            serde_json::to_value(LinuxScheduler::parse_trigger_from_units(&timer)).unwrap(),
            input
        );
        let fractional = super::super::service::parse_datetime("2027-01-01T09:00:00.100Z").unwrap();
        assert!(LinuxScheduler::interval_directives(3600, Some(fractional))
            .unwrap()
            .contains("OnCalendar=*-*-* *:00:00.100000 UTC\n"));
        let mut unsupported = input;
        unsupported["seconds"] = 420.into();
        task.trigger = serde_json::from_value(unsupported).unwrap();
        assert!(LinuxScheduler::generate_timer(&task, &task.id).is_err());
    }

    #[test]
    fn cron_preserves_iana_timezone_and_rejects_unknown_zone() {
        use chrono::{TimeZone, Timelike};
        let timer = cron_timer("0 9 * * *", Some("America/New_York")).unwrap();
        assert!(
            timer.contains("OnCalendar=*-*-* 9:0:00 America/New_York\n"),
            "{timer}"
        );
        let line = LinuxScheduler::parse_unit_value(&timer, "OnCalendar").unwrap();
        let zone: chrono_tz::Tz = line.split_whitespace().last().unwrap().parse().unwrap();
        for (month, hour) in [(1, 14), (7, 13)] {
            assert_eq!(
                zone.with_ymd_and_hms(2026, month, 1, 9, 0, 0)
                    .unwrap()
                    .to_utc()
                    .hour(),
                hour
            );
        }
        assert!(cron_timer("0 9 * * *", Some("fake/zone")).is_err());
        assert!(
            matches!(LinuxScheduler::parse_trigger_from_units(&timer), Some(SystemTaskTrigger::Cron {timezone:Some(zone), ..}) if zone == "America/New_York")
        );
    }

    #[test]
    fn cron_calendar_uses_day_union_and_field_relative_steps() {
        use chrono::{Datelike, NaiveDate, Weekday};
        let timer = cron_timer("0 9 13 * 5", Some("UTC")).unwrap();
        let rows: Vec<_> = timer
            .lines()
            .filter_map(|line| line.strip_prefix("OnCalendar="))
            .collect();
        assert_eq!(rows, ["*-*-13 9:0:00 UTC", "Fri *-*-* 9:0:00 UTC"]);
        let start = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let expected: Vec<_> = start
            .iter_days()
            .filter(|d| d.day() == 13 || d.weekday() == Weekday::Fri)
            .take(20)
            .collect();
        let translated: Vec<_> = start
            .iter_days()
            .take(365)
            .filter(|d| {
                rows.iter().any(|row| {
                    row.starts_with(&format!("*-*-{} ", d.day()))
                        || row.starts_with(&format!("{} ", d.weekday()))
                })
            })
            .take(20)
            .collect();
        assert_eq!(translated, expected);
        let timer = cron_timer("0 9 */2 */2 1-5/2", None).unwrap();
        assert!(
            timer.contains(
                "OnCalendar=*-1,3,5,7,9,11-1,3,5,7,9,11,13,15,17,19,21,23,25,27,29,31 9:0:00\n"
            ),
            "{timer}"
        );
        assert!(
            timer.contains("OnCalendar=Mon,Wed,Fri *-1,3,5,7,9,11-* 9:0:00\n"),
            "{timer}"
        );
        assert!(cron_timer("0 9 * * */2", None)
            .unwrap()
            .contains("OnCalendar=Sun,Tue,Thu,Sat *-*-* 9:0:00\n"));
        for invalid in ["0 99 * * *", "*/0 9 * * *", "0 9 31 2 *", "0 9 * * 1-5/0"] {
            assert!(cron_timer(invalid, None).is_err(), "{invalid}");
        }
    }

    #[test]
    fn unit_value_boundaries_and_calendar_ranges() {
        assert!(LinuxScheduler::directive("first\nsecond").is_err());
        assert_eq!(
            LinuxScheduler::exec_word("two words").unwrap(),
            "\"two words\""
        );
        assert_eq!(LinuxScheduler::exec_word("$HOME%n").unwrap(), "$$HOME%%n");
        assert_eq!(
            LinuxScheduler::cron_to_calendar("10-12 8-10 * * 1-3,5", None).unwrap(),
            ["Mon,Tue,Wed,Fri *-*-* 8,9,10:10,11,12:00"]
        );
    }

    #[test]
    fn native_script_registration_never_places_code_in_process_arguments() {
        let input = crate::scheduler::tests::risky_script_input("legacy");
        assert!(matches!(
            LinuxScheduler::build_exec_start(&input.action),
            Err(SchedulerError::NotAvailable(_))
        ));
    }

    #[test]
    fn open_url_translates_to_xdg_open_and_rejects_bad_schemes() {
        let (exec_start, working_dir, env) =
            LinuxScheduler::build_exec_start(&SystemTaskAction::OpenUrl {
                url: "cognia://scheduler/task/abc?run=tok".to_string(),
            })
            .unwrap();
        assert_eq!(
            exec_start,
            "/usr/bin/xdg-open cognia://scheduler/task/abc?run=tok"
        );
        assert!(working_dir.is_none());
        assert!(env.is_empty());
        let err = LinuxScheduler::build_exec_start(&SystemTaskAction::OpenUrl {
            url: "cognia://a b".to_string(),
        })
        .unwrap_err();
        assert!(matches!(err, SchedulerError::InvalidConfig(_)));
        // `%` is a systemd specifier — refused before it can reach the unit.
        let err = LinuxScheduler::build_exec_start(&SystemTaskAction::OpenUrl {
            url: "cognia://a%h".to_string(),
        })
        .unwrap_err();
        assert!(matches!(err, SchedulerError::InvalidConfig(_)));
    }

    #[test]
    fn resolves_user_systemd_directory_from_linux_environment() {
        assert_eq!(
            LinuxScheduler::user_systemd_dir(
                Some(PathBuf::from("/xdg")),
                Some(PathBuf::from("/home/user")),
            ),
            PathBuf::from("/xdg/systemd/user")
        );
        assert_eq!(
            LinuxScheduler::user_systemd_dir(None, Some(PathBuf::from("/home/user"))),
            PathBuf::from("/home/user/.config/systemd/user")
        );
        assert_eq!(
            LinuxScheduler::user_systemd_dir(None, None),
            PathBuf::from("/tmp")
        );
    }

    #[test]
    fn parses_effective_uid_from_proc_status() {
        assert_eq!(
            LinuxScheduler::parse_effective_uid("Name:\tcognia\nUid:\t1000\t0\t1000\t1000\n"),
            Some(0)
        );
        assert_eq!(LinuxScheduler::parse_effective_uid("Name:\tcognia\n"), None);
    }

    #[test]
    fn parses_systemd_units_for_trigger_and_action() {
        let timer = r#"
[Timer]
OnUnitActiveSec=120s
"#;
        let service = r#"
[Service]
ExecStart=/bin/echo hello world
WorkingDirectory=/tmp
"#;

        let trigger = LinuxScheduler::parse_trigger_from_units(timer).expect("trigger");
        let action = LinuxScheduler::parse_action_from_service(service).expect("action");

        assert!(matches!(
            trigger,
            SystemTaskTrigger::Interval {
                seconds: 120,
                start_at: None
            }
        ));
        assert!(matches!(action, SystemTaskAction::RunCommand { .. }));
    }

    #[test]
    fn timer_generation_uses_persistent_only_for_calendar() {
        let cron_task = SystemTask {
            id: "test-cron".to_string(),
            name: "cron-task".to_string(),
            description: None,
            trigger: SystemTaskTrigger::Cron {
                expression: "0 9 * * *".to_string(),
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
        };

        let timer = LinuxScheduler::generate_timer(&cron_task, "test-cron").expect("cron timer");
        assert!(
            timer.contains("Persistent=true"),
            "Calendar timer must have Persistent=true"
        );

        let interval_task = SystemTask {
            trigger: SystemTaskTrigger::Interval {
                seconds: 300,
                start_at: None,
            },
            ..cron_task.clone()
        };
        let timer =
            LinuxScheduler::generate_timer(&interval_task, "test-cron").expect("interval timer");
        assert!(
            !timer.contains("Persistent=true"),
            "Interval timer must NOT have Persistent=true"
        );

        let boot_task = SystemTask {
            trigger: SystemTaskTrigger::OnBoot { delay_seconds: 60 },
            ..cron_task
        };
        let timer = LinuxScheduler::generate_timer(&boot_task, "test-cron").expect("boot timer");
        assert!(
            !timer.contains("Persistent=true"),
            "OnBoot timer must NOT have Persistent=true"
        );
    }

    #[test]
    fn trigger_capabilities_report_on_logon_unavailable() {
        let scheduler = LinuxScheduler {
            available: true,
            user_dir: std::path::PathBuf::from("/tmp"),
            definitions: Default::default(),
            systemctl_command: vec!["systemctl".to_string()],
        };
        let caps = scheduler.get_trigger_capabilities();
        let on_logon = caps.iter().find(|c| c.trigger_type == "on_logon").unwrap();
        assert!(!on_logon.available);
    }

    #[test]
    fn validate_translation_rejects_on_logon() {
        let scheduler = LinuxScheduler {
            available: true,
            user_dir: std::path::PathBuf::from("/tmp"),
            definitions: Default::default(),
            systemctl_command: vec!["systemctl".to_string()],
        };
        let result =
            scheduler.validate_trigger_translation(&SystemTaskTrigger::OnLogon { user: None });
        assert!(!result.valid);
        assert!(!result.errors.is_empty());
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

    /// A scheduler over a temporary unit directory whose `systemctl` is a
    /// shell script: it logs every call and then runs `body` (which may
    /// `exit 1` to fail a call). The script is run through `/bin/sh` rather
    /// than exec'd, so a freshly written file is never executed directly.
    fn stub_scheduler(dir: &std::path::Path, body: &str) -> (LinuxScheduler, PathBuf) {
        let units = dir.join("units");
        fs::create_dir_all(&units).unwrap();
        let log = dir.join("systemctl.log");
        let script = dir.join("systemctl.sh");
        fs::write(
            &script,
            format!(
                r#"echo "$@" >> '{}'
UNITS='{}'
{}
case "$2" in
  enable) : > "$UNITS/${{5:-$4}}.live" ;;
  disable) rm -f "$UNITS/${{5:-$4}}.live" ;;
  is-enabled|is-active) test -f "$UNITS/$3.live"; exit $? ;;
  show)
    for unit in "$@"; do
      case "$unit" in
        'cognia-task-cognia_*.timer')
          for f in "$UNITS"/cognia-task-cognia_*.timer.live; do
            test -e "$f" || continue
            name=$(basename "$f" .live)
            printf 'Id=%s\nUnit=%s.service\nNeedDaemonReload=no\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\n\n' "$name" "${{name%.timer}}"
          done ;;
        *.timer)
          printf 'Id=%s\nUnit=%s.service\nNeedDaemonReload=no\n' "$unit" "${{unit%.timer}}"
          if [ -e "$UNITS/$unit.live" ]; then
            printf 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n\n'
          elif [ -e "$UNITS/$unit" ]; then
            printf 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n\n'
          else
            printf 'LoadState=not-found\nActiveState=inactive\n\n'
          fi ;;
      esac
    done ;;
esac
exit 0
"#,
                log.display(),
                units.display(),
                body
            ),
        )
        .unwrap();
        let scheduler = LinuxScheduler {
            available: true,
            user_dir: units,
            definitions: Default::default(),
            systemctl_command: vec!["/bin/sh".to_string(), script.display().to_string()],
        };
        (scheduler, log)
    }

    fn rescheduled_command(name: &str, message: &str) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            trigger: SystemTaskTrigger::OnBoot {
                delay_seconds: 7200,
            },
            ..command_input(name, message)
        }
    }

    fn unit_bytes(scheduler: &LinuxScheduler, id: &str) -> (Vec<u8>, Vec<u8>) {
        (
            fs::read(scheduler.user_dir.join(LinuxScheduler::service_name(id))).unwrap(),
            fs::read(scheduler.user_dir.join(LinuxScheduler::timer_name(id))).unwrap(),
        )
    }

    fn legacy_unit_pair(native: &LinuxScheduler) -> &'static str {
        let id = "cognia_daily-job";
        let task = LinuxScheduler::task_from_input(id, command_input("日报", "hello"));
        let (service, timer) = LinuxScheduler::render_units(&task, id).unwrap();
        fs::write(
            native.user_dir.join(LinuxScheduler::service_name(id)),
            service,
        )
        .unwrap();
        fs::write(native.user_dir.join(LinuxScheduler::timer_name(id)), timer).unwrap();
        id
    }

    #[tokio::test]
    async fn t090_legacy_promotion_controls_the_exact_registered_pair_by_revision() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let id = legacy_unit_pair(&native);
        assert!(native.enable_task(id).await.unwrap());
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let task = state.get_task(id).await.unwrap().unwrap();
        assert_eq!(task.id, id);
        assert_eq!(task.status, SystemTaskStatus::Enabled);
        let revision = task.registration_revision.as_deref().unwrap();
        assert!(state
            .disable_task_if_current(id, Some(revision))
            .await
            .unwrap());
        assert!(matches!(
            state.delete_task_if_current(id, Some(revision)).await,
            Err(SchedulerError::TaskChanged)
        ));
        let inactive = state.get_task(id).await.unwrap().unwrap();
        assert_eq!(inactive.status, SystemTaskStatus::Disabled);
        assert!(state
            .delete_task_if_current(id, inactive.registration_revision.as_deref())
            .await
            .unwrap());
        assert!(state.get_task(id).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn t090_t092_mismatched_timer_target_cannot_arm_a_peer() {
        for mismatch in ["disk", "loaded", "stale", "missing"] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) = stub_scheduler(
                dir.path(),
                r#"
if [ "$2" = show ] && [ -e "$UNITS/override" ]; then
    printf 'Id=%s\nLoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n' "$4"
    cat "$UNITS/override"
    exit 0
fi"#,
            );
            let id = legacy_unit_pair(&native);
            let path = native.user_dir.join(LinuxScheduler::timer_name(id));
            let marker = native.user_dir.join("override");
            let service = LinuxScheduler::service_name(id);
            assert_eq!(
                native.get_task(id).await.unwrap().unwrap().metadata_state,
                TaskMetadataState::Full
            );
            match mismatch {
                "disk" => {
                    let old = fs::read_to_string(&path).unwrap();
                    let redefined = old.replace(
                        &format!("Unit={service}"),
                        "Unit = cognia-task-cognia_peer.service",
                    );
                    assert_ne!(old, redefined);
                    fs::write(&path, redefined).unwrap();
                }
                "loaded" => fs::write(
                    &marker,
                    "Unit=cognia-task-cognia_peer.service\nNeedDaemonReload=no\n",
                )
                .unwrap(),
                "stale" => {
                    fs::write(&marker, format!("Unit={service}\nNeedDaemonReload=yes\n")).unwrap()
                }
                _ => fs::write(&marker, "NeedDaemonReload=no\n").unwrap(),
            }
            let state = crate::scheduler::SchedulerState::new(None);
            assert!(state
                .scheduler
                .set(std::sync::Arc::new(native.clone()))
                .is_ok());
            let row = state.get_task(id).await.unwrap().unwrap();
            let result = state
                .enable_task_if_current(id, row.registration_revision.as_deref())
                .await;
            assert!(result.is_err(), "{mismatch}");
            assert!(
                !fs::read_to_string(log).unwrap().contains(" enable "),
                "{mismatch}"
            );
            assert_eq!(row.metadata_state, TaskMetadataState::Degraded);
            assert!(native.disable_task(id).await.unwrap());
            if marker.exists() {
                fs::remove_file(marker).unwrap();
            }
            let updated = native
                .update_task(id, command_input("恢复", "own"))
                .await
                .unwrap();
            assert_eq!(updated.status, SystemTaskStatus::Disabled);
            assert_eq!(
                native.get_task(id).await.unwrap().unwrap().metadata_state,
                TaskMetadataState::Full
            );
            assert!(native.enable_task(id).await.unwrap());
            assert!(native.delete_task(id).await.unwrap());
        }
    }

    #[tokio::test]
    async fn t090_t092_a_display_name_cannot_delete_the_legacy_id_it_resembles() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let id = legacy_unit_pair(&native);
        let before = unit_bytes(&native, id);
        fs::write(&log, "").unwrap();
        let error = native.delete_task("cognia_daily job").await;
        assert_eq!(fs::read_to_string(log).unwrap(), "");
        assert!(matches!(error, Err(SchedulerError::InvalidConfig(_))));
        assert_eq!(unit_bytes(&native, id), before);
        assert_eq!(native.list_tasks().await.unwrap()[0].id, id);
        assert!(native.delete_task(id).await.unwrap());
    }

    #[tokio::test]
    async fn t090_t092_unit_control_accepts_only_exact_registered_ids() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let id = legacy_unit_pair(&native);
        let before = unit_bytes(&native, id);
        fs::write(&log, "").unwrap();
        for alias in [
            "cognia_daily job",
            "cognia_daily/job",
            "Cognia_daily-job",
            "cognia_daily-job.timer",
            "cognia_",
            "foreign",
            "",
        ] {
            assert!(
                matches!(
                    native.get_task(alias).await,
                    Err(SchedulerError::InvalidConfig(_))
                ),
                "{alias}"
            );
            assert!(native.definition_revision(alias).await.is_err());
            assert!(native
                .update_task(alias, command_input("other", "new"))
                .await
                .is_err());
            assert!(native.enable_task(alias).await.is_err());
            assert!(native.disable_task(alias).await.is_err());
            assert!(native.run_task_now(alias).await.is_err());
            assert!(native.delete_task(alias).await.is_err());
        }
        assert_eq!(fs::read_to_string(log).unwrap(), "");
        assert_eq!(unit_bytes(&native, id), before);
    }

    #[tokio::test]
    async fn t092_inventory_never_maps_a_repeated_suffix_to_a_peer() {
        let dir = tempfile::tempdir().unwrap();
        let (native, log) = stub_scheduler(dir.path(), "");
        let id = legacy_unit_pair(&native);
        let name = LinuxScheduler::timer_name(id);
        fs::write(native.user_dir.join(format!("{name}.timer")), "unrelated").unwrap();
        fs::write(&log, "").unwrap();
        assert!(matches!(
            native.list_tasks().await,
            Err(SchedulerError::InvalidConfig(_))
        ));
        assert_eq!(fs::read_to_string(log).unwrap(), "");
    }

    #[tokio::test]
    async fn manual_oneshot_returns_the_queue_receipt_without_waiting_for_completion() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"if [ "$2" = start ]; then
                [ "$3" = --no-block ] || exit 12
                if [ "$4" = cognia-task-cognia_rejected.service ]; then
                    echo "Not queued" >&2
                    exit 5
                fi
            fi"#,
        );
        let accepted = scheduler.run_task_now("cognia_daily").await.unwrap();
        assert!(accepted.success);
        let rejected = scheduler.run_task_now("cognia_rejected").await.unwrap();
        assert!(!rejected.success);
        assert_eq!(rejected.exit_code, Some(5));
        assert_eq!(rejected.error.unwrap().trim(), "Not queued");
        assert_eq!(
            fs::read_to_string(log).unwrap().lines().collect::<Vec<_>>(),
            [
                "--user start --no-block cognia-task-cognia_daily.service",
                "--user start --no-block cognia-task-cognia_rejected.service"
            ]
        );
    }

    #[tokio::test]
    async fn timer_unit_names_the_service_file_create_writes() {
        // F8: `Unit=` was built from the display name ("daily") while the
        // files are written under the generated id ("Cognia_daily").
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _log) = stub_scheduler(dir.path(), "");
        for name in ["daily", "Morning report: v2!"] {
            let task = scheduler
                .create_task(command_input(name, "hello"))
                .await
                .unwrap();
            assert!(task.id.starts_with("cognia_"));
            assert_eq!(task.name, name);
            let timer = fs::read_to_string(
                scheduler
                    .user_dir
                    .join(LinuxScheduler::timer_name(&task.id)),
            )
            .unwrap();
            let unit = LinuxScheduler::parse_unit_value(&timer, "Unit").expect("Unit=");
            assert_eq!(unit, LinuxScheduler::service_name(&task.id), "{name}");
            assert!(
                scheduler.user_dir.join(&unit).exists(),
                "{name}: Unit={unit} names no file"
            );
        }
    }

    #[test]
    fn validation_exposes_the_native_once_rounding_delay() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let validation = scheduler.validate_trigger_translation(&SystemTaskTrigger::Once {
            run_at: "2027-01-01T09:00:35.100Z".into(),
        });
        assert!(validation.valid);
        assert!(validation.warnings.iter().any(|w| w.contains("900 ms")));
    }

    #[test]
    fn once_calendar_keeps_the_absolute_instant() {
        // The input's wall clock used to be written without its offset,
        // which systemd then reads in the host timezone.
        assert_eq!(
            LinuxScheduler::once_on_calendar("2026-11-18T09:00:00+08:00").unwrap(),
            "2026-11-18 01:00:00 UTC"
        );
        // A sub-second instant rounds up, never early.
        assert_eq!(
            LinuxScheduler::once_on_calendar("2026-11-18T01:00:00.250Z").unwrap(),
            "2026-11-18 01:00:01 UTC"
        );
        assert!(matches!(
            LinuxScheduler::once_on_calendar("tomorrow at nine"),
            Err(SchedulerError::InvalidConfig(_))
        ));

        let task = LinuxScheduler::task_from_input(
            "Cognia_once",
            CreateSystemTaskInput {
                trigger: SystemTaskTrigger::Once {
                    run_at: "2026-11-18T09:00:00+08:00".to_string(),
                },
                ..command_input("once", "hello")
            },
        );
        let timer = LinuxScheduler::generate_timer(&task, "Cognia_once").unwrap();
        assert!(
            timer.contains("OnCalendar=2026-11-18 01:00:00 UTC\n"),
            "{timer}"
        );

        let scheduler = LinuxScheduler {
            available: true,
            user_dir: PathBuf::from("/tmp"),
            definitions: Default::default(),
            systemctl_command: vec!["systemctl".to_string()],
        };
        let validation = scheduler.validate_trigger_translation(&SystemTaskTrigger::Once {
            run_at: "2026-11-18T09:00:00+08:00".to_string(),
        });
        assert_eq!(
            validation.native_representation.as_deref(),
            Some("systemd: OnCalendar=2026-11-18 01:00:00 UTC")
        );
    }

    #[test]
    fn once_calendar_round_trips_as_the_same_instant() {
        let instant = |run_at: &str| chrono::DateTime::parse_from_rfc3339(run_at).unwrap();
        let written = LinuxScheduler::once_on_calendar("2026-11-18T09:00:00+08:00").unwrap();
        match LinuxScheduler::parse_oncalendar_to_trigger(&written) {
            Some(SystemTaskTrigger::Once { run_at }) => assert_eq!(
                instant(&run_at).timestamp(),
                instant("2026-11-18T09:00:00+08:00").timestamp()
            ),
            other => panic!("expected a one-time trigger, got {other:?}"),
        }
        // A bare datetime is what systemd fires in the host timezone.
        use chrono::TimeZone;
        let naive = chrono::NaiveDate::from_ymd_opt(2026, 11, 18)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap();
        let expected = chrono::Local
            .from_local_datetime(&naive)
            .earliest()
            .unwrap()
            .timestamp();
        match LinuxScheduler::parse_oncalendar_to_trigger("2026-11-18 09:00:00") {
            Some(SystemTaskTrigger::Once { run_at }) => {
                assert_eq!(instant(&run_at).timestamp(), expected)
            }
            other => panic!("expected a one-time trigger, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn t091_failed_undo_keeps_the_definition_of_the_active_timer() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = enable ] && grep -q NEWDEF "$UNITS"/*.service; then touch "$UNITS/$4.live"; exit 1; fi
if [ "$2" = disable ] && grep -q NEWDEF "$UNITS"/*.service; then exit 1; fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        fs::write(&log, "").unwrap();
        assert!(scheduler
            .update_task(&task.id, rescheduled_command("周报", "NEWDEF"))
            .await
            .is_err());
        let actual = scheduler.get_task(&task.id).await.unwrap().unwrap();
        assert_eq!(actual.status, SystemTaskStatus::Enabled);
        assert_eq!(actual.name, "周报");
        assert!(matches!(actual.action,SystemTaskAction::RunCommand{args,..} if args==["NEWDEF"]));
        assert_eq!(
            fs::read_to_string(log).unwrap().matches(" enable ").count(),
            1
        );
    }

    #[tokio::test]
    async fn t092_toggle_checks_the_definition_after_systemd_reloads_it() {
        for enable in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let (native, log) = stub_scheduler(
                dir.path(),
                r#"
if [ -e "$UNITS/replace" ] && { [ "$2" = enable ] || [ "$2" = disable ]; }; then
    echo '# peer' >> "$UNITS/$(basename "$4" .timer).service"
fi"#,
            );
            let state = crate::scheduler::SchedulerState::new(None);
            assert!(state
                .scheduler
                .set(std::sync::Arc::new(native.clone()))
                .is_ok());
            let task = native
                .create_task(CreateSystemTaskInput {
                    enabled: Some(!enable),
                    ..command_input("日报", "old")
                })
                .await
                .unwrap();
            let row = state.get_task(&task.id).await.unwrap().unwrap();
            fs::write(&log, "").unwrap();
            fs::write(native.user_dir.join("replace"), "").unwrap();
            let revision = row.registration_revision.as_deref();
            let result = if enable {
                state.enable_task_if_current(&task.id, revision).await
            } else {
                state.disable_task_if_current(&task.id, revision).await
            };
            assert!(matches!(result, Err(SchedulerError::TaskChanged)));
            assert!(unit_bytes(&native, &task.id).0.ends_with(b"# peer\n"));
            let calls = fs::read_to_string(log).unwrap();
            assert_eq!(
                calls.matches(" enable ").count() + calls.matches(" disable ").count(),
                1
            );
        }
    }

    #[tokio::test]
    async fn t091_failed_install_restores_both_original_inodes_without_rewriting() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = daemon-reload ] && grep -q NEWDEF "$UNITS"/*.service; then exit 1; fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        let paths = [
            LinuxScheduler::service_name(&task.id),
            LinuxScheduler::timer_name(&task.id),
        ];
        let inodes = || {
            paths
                .each_ref()
                .map(|name| fs::metadata(scheduler.user_dir.join(name)).unwrap().ino())
        };
        let before = inodes();
        let mut edit = command_input("月报", "NEWDEF");
        edit.trigger = SystemTaskTrigger::Interval {
            seconds: 7200,
            start_at: None,
        };
        assert!(scheduler.update_task(&task.id, edit).await.is_err());
        assert_eq!(inodes(), before);
        assert_eq!(fs::read_dir(&scheduler.user_dir).unwrap().count(), 3);
    }

    #[tokio::test]
    async fn t092_control_queries_cannot_authorize_changes_to_replaced_units() {
        for enabled in [false, true] {
            for delete in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let (scheduler, log) = stub_scheduler(
                    dir.path(),
                    r#"
if [ "$2" = show ] && [ -e "$UNITS/replace" ]; then
  rm "$UNITS/replace"
  echo '# peer' >> "$UNITS/$4"
fi"#,
                );
                let task = scheduler
                    .create_task(CreateSystemTaskInput {
                        enabled: Some(enabled),
                        ..command_input("日报", "old")
                    })
                    .await
                    .unwrap();
                let (service, mut timer) = unit_bytes(&scheduler, &task.id);
                fs::write(&log, "").unwrap();
                fs::write(scheduler.user_dir.join("replace"), "").unwrap();
                let result = if delete {
                    scheduler.delete_task(&task.id).await.map(drop)
                } else {
                    scheduler
                        .update_task(&task.id, command_input("新日报", "new"))
                        .await
                        .map(drop)
                };
                assert!(matches!(result, Err(SchedulerError::TaskChanged)));
                timer.extend_from_slice(b"# peer\n");
                assert_eq!(unit_bytes(&scheduler, &task.id), (service, timer));
                assert!(fs::read_to_string(log)
                    .unwrap()
                    .lines()
                    .all(|line| line.contains(" show ")));
            }
        }
    }

    #[tokio::test]
    async fn t091_activation_probe_must_not_enable_a_concurrent_service_edit() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = show ] && [ -f "$UNITS/after-reload" ]; then
    echo '# peer' >> "$UNITS/$(basename "$4" .timer).service"
    rm "$UNITS/after-reload"
fi
if [ "$2" = daemon-reload ] && grep -q NEWDEF "$UNITS"/*.service; then
    touch "$UNITS/after-reload"
fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        fs::write(&log, "").unwrap();
        let result = scheduler
            .update_task(&task.id, rescheduled_command("更新", "NEWDEF"))
            .await;
        assert!(matches!(result, Err(SchedulerError::TaskChanged)));
        let calls = fs::read_to_string(log).unwrap();
        assert!(!calls.contains(" enable "), "{calls}");
        let service = unit_bytes(&scheduler, &task.id).0;
        assert!(service.ends_with(b"# peer\n"));
        assert!(String::from_utf8(service).unwrap().contains("NEWDEF"));
    }

    #[tokio::test]
    async fn t091_reload_must_not_enable_or_roll_back_a_peer_definition() {
        for fail in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ "$2" = daemon-reload ] && grep -q NEWDEF "$UNITS"/*.service; then
  for file in "$UNITS"/*.service; do echo '# peer' >> "$file"; done
  echo 'peer' >> "$UNITS/../systemctl.log"
  if [ -e "$UNITS/fail" ]; then
    for unit in "$UNITS"/*.timer; do touch "$unit.live"; done
    exit 1
  fi
fi"#,
            );
            let task = scheduler
                .create_task(command_input("日报", "old"))
                .await
                .unwrap();
            if fail {
                fs::write(scheduler.user_dir.join("fail"), "").unwrap();
            }
            let result = scheduler
                .update_task(&task.id, command_input("新日报", "NEWDEF"))
                .await;
            assert!(matches!(result, Err(SchedulerError::TaskChanged)));
            let calls = fs::read_to_string(log).unwrap();
            let after = calls.split_once("peer\n").unwrap().1;
            assert!(
                !after.contains(" enable ") && !after.contains(" disable "),
                "{after}"
            );
            assert!(unit_bytes(&scheduler, &task.id).0.ends_with(b"# peer\n"));
        }
    }

    #[tokio::test]
    async fn t092_unverified_stop_after_create_preserves_the_controlling_pair() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ ! -e "$UNITS/recovered" ]; then
    if [ "$2" = show ] && [ -e "$UNITS/$4.live" ]; then exit 1; fi
    if [ "$2" = disable ]; then exit 1; fi
fi"#,
        );
        assert!(scheduler
            .create_task(command_input("日报", "old"))
            .await
            .is_err());
        fs::write(scheduler.user_dir.join("recovered"), "").unwrap();
        let tasks = scheduler.list_tasks().await.unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].name, "日报");
        assert!(scheduler.delete_task(&tasks[0].id).await.unwrap());
    }

    #[tokio::test]
    async fn t092_final_probe_detects_a_recreated_pair() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = show ] && [ ! -f "$UNITS/$4" ] && [ -e "$UNITS/replace" ]; then
    echo peer > "$UNITS/$4"
    echo peer > "$UNITS/$(basename "$4" .timer).service"
    printf 'Id=%s\nLoadState=not-found\nActiveState=inactive\n\n' "$4"
    exit 0
fi"#,
        );
        let task = scheduler
            .create_task(command_input("日报", "old"))
            .await
            .unwrap();
        fs::write(scheduler.user_dir.join("replace"), "").unwrap();
        assert!(scheduler.delete_task(&task.id).await.is_err());
        let (service, timer) = unit_bytes(&scheduler, &task.id);
        assert_eq!(service, b"peer\n");
        assert_eq!(timer, b"peer\n");
    }

    #[tokio::test]
    async fn t090_unit_description_preserves_literal_trailing_quotes() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let mut ids = Vec::new();
        for name in ["每日\"总结\"", "每日\"总结", "每日\"总结\""] {
            let task = scheduler
                .create_task(command_input(name, "ok"))
                .await
                .unwrap();
            assert_eq!(
                scheduler.get_task(&task.id).await.unwrap().unwrap().name,
                name
            );
            assert!(!ids.contains(&task.id));
            ids.push(task.id);
        }
        assert!(scheduler.delete_task(&ids[0]).await.unwrap());
        let rows = scheduler.list_tasks().await.unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .any(|t| t.id == ids[2] && t.name == "每日\"总结\""));
    }

    #[tokio::test]
    async fn t092_a_service_left_without_its_timer_is_not_absent() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                ..command_input("日报", "old")
            })
            .await
            .unwrap();
        fs::remove_file(
            scheduler
                .user_dir
                .join(LinuxScheduler::timer_name(&task.id)),
        )
        .unwrap();
        assert!(scheduler.get_task(&task.id).await.is_err());
        assert!(scheduler.list_tasks().await.is_err());
        assert!(scheduler.enable_task(&task.id).await.is_err());
        assert!(scheduler.disable_task(&task.id).await.is_err());
        assert!(scheduler.delete_task(&task.id).await.is_err());
    }

    #[tokio::test]
    async fn t092_failed_delete_keeps_the_definition_for_a_verified_retry() {
        for fault in [
            r#"if [ "$2" = daemon-reload ] && [ -f "$UNITS/fail" ]; then rm "$UNITS/fail"; exit 1; fi"#,
            r#"if [ "$2" = show ] && [ -f "$UNITS/fail" ] && [ ! -f "$UNITS/$4" ]; then rm "$UNITS/fail"; exit 1; fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(dir.path(), fault);
            let task = scheduler
                .create_task(command_input("日报", "old"))
                .await
                .unwrap();
            let before = unit_bytes(&scheduler, &task.id);
            fs::write(&log, "").unwrap();
            fs::write(scheduler.user_dir.join("fail"), "").unwrap();
            assert!(scheduler.delete_task(&task.id).await.is_err());
            let row = scheduler
                .get_task(&task.id)
                .await
                .unwrap()
                .expect("lost definition");
            assert_eq!(row.status, SystemTaskStatus::Disabled);
            assert_eq!(unit_bytes(&scheduler, &task.id), before);
            assert!(scheduler.delete_task(&task.id).await.unwrap());
            assert!(scheduler.list_tasks().await.unwrap().is_empty());
            assert!(!fs::read_to_string(log).unwrap().contains(" enable "));
        }
    }

    #[tokio::test]
    async fn t091_edit_and_rollback_preserve_runtime_only_enablement() {
        for lost_stop in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"
if [ -f "$UNITS/runtime" ]; then
    case "$2" in
        enable|disable)
            case " $* " in *" --runtime "*) ;; *) exit 9 ;; esac
            for timer in "$@"; do :; done
            if [ "$2" = enable ]; then : > "$UNITS/$timer.live"; else
                rm -f "$UNITS/$timer.live"
                if [ -f "$UNITS/lost" ]; then exit 1; fi
            fi
            exit 0 ;;
        show)
            if [ -f "$UNITS/$4.live" ]; then
                printf 'Id=%s\nUnit=%s.service\nNeedDaemonReload=no\nLoadState=loaded\nUnitFileState=enabled-runtime\nActiveState=active\n\n' "$4" "${4%.timer}"
                exit 0
            fi ;;
    esac
fi"#,
            );
            let task = scheduler
                .create_task(command_input("daily", "old"))
                .await
                .unwrap();
            fs::write(scheduler.user_dir.join("runtime"), "").unwrap();
            if lost_stop {
                fs::write(scheduler.user_dir.join("lost"), "").unwrap();
            }
            fs::write(&log, "").unwrap();
            let edited = scheduler
                .update_task(&task.id, rescheduled_command("weekly", "new"))
                .await;
            assert_eq!(edited.is_err(), lost_stop, "{edited:?}");
            let row = scheduler.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(row.name, if lost_stop { "daily" } else { "weekly" });
            assert_eq!(row.status, SystemTaskStatus::Enabled);
            let calls = fs::read_to_string(log).unwrap();
            assert!(calls.contains(" enable "), "{calls}");
            assert!(
                calls
                    .lines()
                    .filter(|l| l.contains(" enable ") || l.contains(" disable "))
                    .all(|l| l.contains(" --runtime ")),
                "{calls}"
            );
        }
    }

    #[tokio::test]
    async fn t091_unconfirmed_stop_cannot_replace_a_live_timer_with_old_bytes() {
        for (enabled, lost_at) in [
            (false, "daemon-reload"),
            (true, "daemon-reload"),
            (true, "enable"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                &format!(
                    r#"
if [ "$2" = {lost_at} ] && grep -q NEWDEF "$UNITS"/*.service; then
    for f in "$UNITS"/*.timer;do touch "$f.live";done
    touch "$UNITS/offline"
fi
if [ -e "$UNITS/offline" ]; then
    if [ "$2" = show ]; then exit 1; fi
    if [ "$2" = disable ]; then exit 0; fi
fi"#
                ),
            );
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    ..command_input("日报", "old")
                })
                .await
                .unwrap();
            fs::write(&log, "").unwrap();
            assert!(scheduler
                .update_task(&task.id, rescheduled_command("周报", "NEWDEF"))
                .await
                .is_err());
            fs::remove_file(scheduler.user_dir.join("offline")).unwrap();
            let row = scheduler.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(row.status, SystemTaskStatus::Enabled);
            assert_eq!(row.name, "周报");
            assert!(matches!(row.action,SystemTaskAction::RunCommand{args,..} if args==["NEWDEF"]));
            let calls = fs::read_to_string(log).unwrap();
            assert_eq!(
                calls.matches(" enable ").count(),
                usize::from(lost_at == "enable")
            );
            assert_eq!(calls.matches(" disable ").count(), 1 + usize::from(enabled));
        }
    }

    #[tokio::test]
    async fn t091_lost_verification_cannot_abandon_the_replacement_definition() {
        for probe in [
            "exit 1",
            r#"printf 'Id=%s\nLoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n\n' "$4"; exit 0"#,
            r#"printf 'Id=%s\nLoadState=loaded\nActiveState=failed\nUnitFileState=enabled\n\n' "$4"; exit 0"#,
            r#"printf 'Id=%s\n' "$4"; exit 0"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                &format!(
                    r#"
if [ "$2" = enable ] && grep -q NEWDEF "$UNITS"/*.service; then touch "$UNITS/offline"; fi
if [ "$2" = show ] && [ -f "$UNITS/offline" ]; then {probe}; fi
if [ "$2" = disable ]; then rm -f "$UNITS/offline"; fi"#
                ),
            );
            let task = scheduler
                .create_task(command_input("daily", "old"))
                .await
                .unwrap();
            let before = unit_bytes(&scheduler, &task.id);
            fs::write(&log, "").unwrap();
            assert!(scheduler
                .update_task(&task.id, rescheduled_command("weekly", "NEWDEF"))
                .await
                .is_err());
            assert_eq!(unit_bytes(&scheduler, &task.id), before);
            assert_eq!(
                scheduler.get_task(&task.id).await.unwrap().unwrap().status,
                SystemTaskStatus::Disabled
            );
            let calls = fs::read_to_string(log).unwrap();
            assert_eq!(calls.matches(" enable ").count(), 1, "{calls}");
            assert_eq!(calls.matches(" disable ").count(), 2, "{calls}");
        }
    }

    #[tokio::test]
    async fn t091_disabled_edit_requires_post_reload_verification() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = show ] && grep -q NEWDEF "$UNITS"/*.service && [ ! -e "$UNITS/failed" ]; then touch "$UNITS/failed"; exit 1; fi"#,
        );
        let task = scheduler
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                ..command_input("daily", "old")
            })
            .await
            .unwrap();
        let before = unit_bytes(&scheduler, &task.id);
        assert!(scheduler
            .update_task(&task.id, command_input("weekly", "NEWDEF"))
            .await
            .is_err());
        assert_eq!(unit_bytes(&scheduler, &task.id), before);
        assert!(!fs::read_to_string(log).unwrap().contains(" enable "));
    }

    #[tokio::test]
    async fn t092_disable_cannot_authorize_removing_a_replacement_definition() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = disable ]; then printf '\n# updated\n' >> "$UNITS/$4"; fi"#,
        );
        let task = scheduler
            .create_task(command_input("daily", "old"))
            .await
            .unwrap();
        assert!(matches!(
            scheduler.delete_task(&task.id).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(String::from_utf8(unit_bytes(&scheduler, &task.id).1)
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
        assert!(!calls.contains("enable --now"), "{calls}");
        crate::scheduler::service::assert_toggle(&scheduler, &other.id).await;
    }

    #[tokio::test]
    #[ignore = "requires systemd-analyze and a read-only user manager query"]
    async fn t090_t091_t092_native_unit_verification_and_missing_probe() {
        let dir = tempfile::tempdir().unwrap();
        let (mut scheduler, log) = stub_scheduler(dir.path(), "");
        let other =
            crate::scheduler::service::assert_disabled_lifecycle(&scheduler, command_input).await;
        let timer = LinuxScheduler::timer_name(&other.id);
        let path = scheduler.user_dir.join(&timer);
        for trigger in [
            other.trigger,
            SystemTaskTrigger::Cron {
                expression: "15 9 * * 1-5".into(),
                timezone: Some("UTC".into()),
            },
            SystemTaskTrigger::Once {
                run_at: "2031-01-02T09:00:00+08:00".into(),
            },
        ] {
            let edited = scheduler
                .update_task(
                    &other.id,
                    CreateSystemTaskInput {
                        trigger,
                        ..command_input("每周晨会 100%", "hello")
                    },
                )
                .await
                .unwrap();
            assert_eq!(edited.status, SystemTaskStatus::Disabled);
            let output = Command::new("systemd-analyze")
                .args(["--user", "--man=no", "verify"])
                .arg(path.with_extension("service"))
                .arg(&path)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert!(scheduler.delete_task(&other.id).await.unwrap());
        assert!(!fs::read_to_string(log).unwrap().contains(" enable "));
        assert_eq!(fs::read_dir(&scheduler.user_dir).unwrap().count(), 0);
        scheduler.systemctl_command = vec!["systemctl".to_owned()];
        assert!(scheduler.probe_timer(&timer).unwrap().is_none());
    }

    #[tokio::test]
    async fn deletion_requires_verified_unregistration_before_removing_files() {
        for body in [
            r#"if [ "$2" = disable ]; then exit 1; fi"#,
            r#"if [ "$2" = disable ]; then exit 0; fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(dir.path(), body);
            let task = scheduler
                .create_task(command_input("daily", "hello"))
                .await
                .unwrap();
            assert!(scheduler.delete_task(&task.id).await.is_err());
            assert!(scheduler.units_exist(&task.id));
        }
    }

    #[tokio::test]
    async fn lost_enable_acknowledgement_does_not_leave_an_unmanaged_timer() {
        for body in [
            r#"if [ "$2" = show ] && [ ! -e "$UNITS/failed" ]; then touch "$UNITS/failed"; exit 1; fi"#,
            r#"if [ "$2" = show ]; then exit 1; fi"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, _) = stub_scheduler(dir.path(), body);
            assert!(scheduler
                .create_task(command_input("daily", "hello"))
                .await
                .is_err());
            let entries: Vec<_> = fs::read_dir(&scheduler.user_dir)
                .unwrap()
                .map(|e| e.unwrap().path())
                .collect();
            assert!(
                !entries
                    .iter()
                    .any(|path| path.extension().is_some_and(|ext| ext == "live")),
                "{entries:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_in_memory_timer_without_its_files_is_not_absent() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("daily", "hello"))
            .await
            .unwrap();
        fs::remove_file(
            scheduler
                .user_dir
                .join(LinuxScheduler::service_name(&task.id)),
        )
        .unwrap();
        fs::remove_file(
            scheduler
                .user_dir
                .join(LinuxScheduler::timer_name(&task.id)),
        )
        .unwrap();
        assert!(scheduler.get_task(&task.id).await.is_err());
        assert!(scheduler.delete_task(&task.id).await.is_err());
        assert!(scheduler.list_tasks().await.is_err());
        assert!(scheduler.get_task("cognia_absent").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_failed_disabled_update_does_not_start_either_definition() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"if [ "$2" = daemon-reload ] && grep -q NEWDEF "$UNITS"/*.service; then exit 1; fi"#,
        );
        let task = scheduler
            .create_task(CreateSystemTaskInput {
                enabled: Some(false),
                ..command_input("daily", "old")
            })
            .await
            .unwrap();
        let before = unit_bytes(&scheduler, &task.id);
        assert!(scheduler
            .update_task(&task.id, command_input("renamed", "NEWDEF"))
            .await
            .is_err());
        assert_eq!(unit_bytes(&scheduler, &task.id), before);
        assert_eq!(
            scheduler.get_task(&task.id).await.unwrap().unwrap().status,
            SystemTaskStatus::Disabled
        );
        assert!(!fs::read_to_string(log).unwrap().contains("enable --now"));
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

    #[tokio::test]
    async fn failed_initial_metadata_write_stays_degraded_until_successful_update() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let path = dir.path().join("metadata.sqlite");
        let state = crate::scheduler::SchedulerState::new(Some(path.clone()));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        state.list_tasks().await.unwrap();
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute_batch("CREATE TRIGGER reject_insert BEFORE INSERT ON scheduler_task_metadata BEGIN SELECT RAISE(FAIL, 'read only'); END;").unwrap();
        let input = command_input("new", "hello");
        let task = state
            .create_task_with_confirmation(input.clone(), true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(task.metadata_state, TaskMetadataState::Degraded);
        assert_eq!(
            state
                .get_task(&task.id)
                .await
                .unwrap()
                .unwrap()
                .metadata_state,
            TaskMetadataState::Degraded
        );
        assert_eq!(
            state.list_tasks().await.unwrap()[0].metadata_state,
            TaskMetadataState::Degraded
        );
        db.execute_batch("DROP TRIGGER reject_insert;").unwrap();
        state
            .update_task(&task.id, input, true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            state
                .get_task(&task.id)
                .await
                .unwrap()
                .unwrap()
                .metadata_state,
            TaskMetadataState::Full
        );
    }

    #[tokio::test]
    async fn stale_sqlite_metadata_never_overlays_a_changed_os_definition() {
        for tags_only in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (native, _) = stub_scheduler(dir.path(), "");
            let path = dir.path().join("metadata.sqlite");
            let state = crate::scheduler::SchedulerState::new(Some(path.clone()));
            assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
            let mut initial = command_input("A", "first");
            initial.tags = vec!["previous".into()];
            let task = state
                .create_task_with_confirmation(initial.clone(), true)
                .await
                .unwrap()
                .unwrap();
            let db = rusqlite::Connection::open(path).unwrap();
            db.execute_batch("CREATE TRIGGER reject_insert BEFORE INSERT ON scheduler_task_metadata BEGIN SELECT RAISE(FAIL, 'read only'); END;").unwrap();
            let mut input = if tags_only {
                initial
            } else {
                command_input("B", "second")
            };
            input.tags = vec!["current".into()];
            let actual = state
                .update_task(&task.id, input, true)
                .await
                .unwrap()
                .unwrap();
            let current = state.get_task(&task.id).await.unwrap().unwrap();
            let listed = state.list_tasks().await.unwrap().pop().unwrap();
            for task in [current, listed] {
                assert_eq!(task.name, actual.name);
                assert!(task.tags.is_empty());
                assert_eq!(task.metadata_state, TaskMetadataState::Degraded);
                assert_eq!(
                    serde_json::to_value(task.action).unwrap(),
                    serde_json::to_value(&actual.action).unwrap()
                );
            }
            assert_eq!(actual.metadata_state, TaskMetadataState::Degraded);
        }
    }

    #[tokio::test]
    async fn reviewed_unhealthy_user_timers_can_be_disabled_or_deleted_but_not_edited() {
        for (active, status) in [
            ("failed", SystemTaskStatus::Failed),
            ("inactive", SystemTaskStatus::Unknown),
        ] {
            for delete in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let (native, _) = stub_scheduler(
                    dir.path(),
                    r#"
if [ "$2" = show ] && [ -e "$UNITS/override" ]; then
    read -r state < "$UNITS/override"
    printf 'Id=%s\nLoadState=loaded\nActiveState=%s\nUnitFileState=enabled\n\n' "$4" "$state"
    exit 0
fi
if [ "$2" = disable ]; then rm -f "$UNITS/override"; fi
"#,
                );
                let units = native.user_dir.clone();
                let state = crate::scheduler::SchedulerState::new(None);
                assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
                let original = state
                    .create_task_with_confirmation(command_input("timer", "ok"), false)
                    .await
                    .unwrap()
                    .unwrap();
                fs::write(units.join("override"), format!("{active}\n")).unwrap();
                let row = state.get_task(&original.id).await.unwrap().unwrap();
                assert_eq!(row.status, status);
                let revision = row.registration_revision.as_deref().unwrap();
                assert_eq!(state.task_revision(&row.id).await.unwrap(), revision);
                let expected = Some(revision);
                assert!(matches!(
                    state
                        .delete_task_if_current(&row.id, original.registration_revision.as_deref())
                        .await,
                    Err(SchedulerError::TaskChanged)
                ));
                let service = units.join(LinuxScheduler::service_name(&row.id));
                let original_bytes = fs::read(&service).unwrap();
                assert!(matches!(state
                    .update_task_if_current(&row.id, command_input("changed", "other"), expected)
                    .await,
                    Err(SchedulerError::Platform(message)) if message.contains("whether the timer is enabled")
                ));
                assert_eq!(fs::read(service).unwrap(), original_bytes);
                if delete {
                    assert!(state
                        .delete_task_if_current(&row.id, expected)
                        .await
                        .unwrap());
                    assert!(state.get_task(&row.id).await.unwrap().is_none());
                } else {
                    assert!(state
                        .disable_task_if_current(&row.id, expected)
                        .await
                        .unwrap());
                    assert_eq!(
                        state.get_task(&row.id).await.unwrap().unwrap().status,
                        SystemTaskStatus::Disabled
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn linux_user_boot_and_installed_tools_require_review_without_requesting_root() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("meta.sqlite")));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        for boot in [true, false] {
            let mut input = command_input("user task", "ok");
            if boot {
                input.trigger = SystemTaskTrigger::OnBoot { delay_seconds: 30 };
            } else if let SystemTaskAction::RunCommand { command, .. } = &mut input.action {
                *command = "/usr/bin/printf".into();
            }
            let review = state
                .create_task_with_confirmation(input.clone(), false)
                .await
                .unwrap()
                .unwrap_err();
            assert!(!review.requires_admin);
            assert!(matches!(
                review.risk_level,
                crate::scheduler::RiskLevel::High | crate::scheduler::RiskLevel::Critical
            ));
            let created = state
                .confirm_task(&review.confirmation_id)
                .await
                .unwrap()
                .unwrap();
            let row = state.get_task(&created.id).await.unwrap().unwrap();
            assert!(!row.requires_admin);
            let update = state
                .update_task_if_current(&row.id, input, row.registration_revision.as_deref())
                .await
                .unwrap()
                .unwrap_err();
            assert!(!update.requires_admin);
            assert!(state
                .confirm_task(&update.confirmation_id)
                .await
                .unwrap()
                .is_some());
        }
    }

    #[tokio::test]
    async fn cached_native_metadata_survives_enabled_changes_but_not_external_edits() {
        let dir = tempfile::tempdir().unwrap();
        let (native, _) = stub_scheduler(dir.path(), "");
        let units = native.user_dir.clone();
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("metadata.sqlite")));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input("one", "hello");
        input.tags = vec!["private".into()];
        let task = state
            .create_task_with_confirmation(input, true)
            .await
            .unwrap()
            .unwrap();
        let before = state.list_tasks().await.unwrap().pop().unwrap();
        assert_eq!(task.registration_revision, before.registration_revision);
        let reviewed = Some(before.registration_revision.as_deref().unwrap());
        assert!(state
            .disable_task_if_current(&task.id, reviewed)
            .await
            .unwrap());
        let disabled = state.get_task(&task.id).await.unwrap().unwrap();
        assert_eq!(disabled.tags, task.tags);
        assert_eq!(disabled.status, SystemTaskStatus::Disabled);
        assert_ne!(disabled.registration_revision, task.registration_revision);
        assert_eq!(
            state.task_revision(&task.id).await.unwrap(),
            disabled.registration_revision.as_deref().unwrap()
        );
        assert!(matches!(
            state.delete_task_if_current(&task.id, reviewed).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_eq!(disabled.metadata_state, TaskMetadataState::Full);
        let path = units.join(LinuxScheduler::service_name(&task.id));
        let changed = fs::read_to_string(&path)
            .unwrap()
            .replace("hello", "other-value");
        fs::write(path, changed).unwrap();
        let edited = state.get_task(&task.id).await.unwrap().unwrap();
        assert!(
            matches!(edited.action,SystemTaskAction::RunCommand{args,..} if args==["other-value"])
        );
        assert_eq!(edited.metadata_state, TaskMetadataState::Degraded);
        assert_ne!(edited.registration_revision, disabled.registration_revision);
        assert!(matches!(
            state
                .delete_task_if_current(&task.id, disabled.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        assert!(edited.tags.is_empty());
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
            let id = format!("cognia_{i}");
            let task =
                LinuxScheduler::task_from_input(&id, command_input(&format!("任务 {i}"), "ok"));
            let (service, timer) = LinuxScheduler::render_units(&task, &id).unwrap();
            fs::write(
                scheduler.user_dir.join(LinuxScheduler::service_name(&id)),
                service,
            )
            .unwrap();
            fs::write(
                scheduler.user_dir.join(LinuxScheduler::timer_name(&id)),
                timer,
            )
            .unwrap();
        }
        let start = std::time::Instant::now();
        assert_eq!(scheduler.list_tasks().await.unwrap().len(), 100);
        let cold = start.elapsed();
        let start = std::time::Instant::now();
        assert_eq!(scheduler.list_tasks().await.unwrap().len(), 100);
        let warm = start.elapsed();
        let count = fs::read_to_string(&log).unwrap().lines().count();
        eprintln!("linux simulated 100 tasks: {cold:?} cold, {warm:?} warm, {count} commands for 2 listings");
        assert_eq!(count, 2);
        let (refused, _) = stub_scheduler(dir.path(), r#"if [ "$2" = show ]; then exit 1; fi"#);
        assert!(refused.list_tasks().await.is_err());
    }

    #[tokio::test]
    async fn matching_a_display_name_never_overwrites_the_other_timer() {
        // Update used to delete the original before the create failed.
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
        let original_units = unit_bytes(&scheduler, &original.id);
        let occupied_units = unit_bytes(&scheduler, &occupied.id);

        let result = scheduler
            .update_task(&original.id, command_input("occupied-b", "renamed"))
            .await;

        let updated = result.unwrap();
        assert_eq!(updated.id, original.id);
        assert_ne!(unit_bytes(&scheduler, &original.id), original_units);
        assert_eq!(unit_bytes(&scheduler, &occupied.id), occupied_units);
    }

    #[tokio::test]
    async fn t091_active_boot_rename_cannot_rearm_a_runtime_timer() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = show ] && [ -f "$UNITS/$4.live" ] && [ -f "$UNITS/runtime" ]; then
    printf 'Id=%s\nUnit=%s.service\nNeedDaemonReload=no\nLoadState=loaded\nUnitFileState=enabled-runtime\nActiveState=active\n\n' "$4" "${4%.timer}"
    exit 0
fi
if [ "$2" = show ] && [ -f "$UNITS/$4.live" ]; then touch "$UNITS/runtime"; fi
"#,
        );
        let input = CreateSystemTaskInput {
            trigger: SystemTaskTrigger::OnBoot { delay_seconds: 10 },
            ..command_input("日报", "hello")
        };
        let calls =
            crate::scheduler::service::assert_active_metadata_edit(&scheduler, input, &log).await;
        assert!(
            calls
                .lines()
                .all(|line| line.starts_with("--user show ") || line == "--user daemon-reload"),
            "{calls}"
        );
    }

    #[tokio::test]
    async fn t091_changing_the_interval_does_not_rearm_the_boot_trigger() {
        for (previous, next) in [
            (
                SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: None,
                },
                SystemTaskTrigger::Interval {
                    seconds: 7200,
                    start_at: None,
                },
            ),
            (
                SystemTaskTrigger::OnBoot { delay_seconds: 10 },
                SystemTaskTrigger::OnBoot { delay_seconds: 20 },
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(dir.path(), "");
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    trigger: previous,
                    ..command_input("daily", "hello")
                })
                .await
                .unwrap();
            fs::write(&log, "").unwrap();
            let edit = CreateSystemTaskInput {
                trigger: next.clone(),
                ..command_input("daily", "next")
            };
            scheduler.update_task(&task.id, edit).await.unwrap();
            let current = scheduler.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(current.status, SystemTaskStatus::Enabled);
            assert_eq!(
                serde_json::to_value(current.trigger).unwrap(),
                serde_json::to_value(next).unwrap()
            );
            let calls = fs::read_to_string(log).unwrap();
            assert_eq!(calls.matches("daemon-reload").count(), 1, "{calls}");
            assert!(!calls.contains(" --now "), "{calls}");
        }
    }

    #[tokio::test]
    async fn t091_metadata_reload_failure_restores_files_without_activation() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            r#"
if [ "$2" = daemon-reload ] && grep -q renamed "$UNITS"/*.service; then exit 1; fi"#,
        );
        let task = scheduler
            .create_task(command_input("daily", "hello"))
            .await
            .unwrap();
        let old = unit_bytes(&scheduler, &task.id);
        fs::write(&log, "").unwrap();
        assert!(scheduler
            .update_task(&task.id, command_input("renamed", "hello"))
            .await
            .is_err());
        assert_eq!(unit_bytes(&scheduler, &task.id), old);
        assert_eq!(
            scheduler.get_task(&task.id).await.unwrap().unwrap().status,
            SystemTaskStatus::Enabled
        );
        let calls = fs::read_to_string(log).unwrap();
        assert!(!calls.contains(" --now "), "{calls}");
    }

    #[tokio::test]
    async fn rename_preserves_timer_identity_and_registration() {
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
        assert!(!rename_calls.contains(" --now "), "{rename_calls}");
        fs::write(&log, "").unwrap();
        scheduler
            .update_task(&original.id, command_input("renamed", "changed-action"))
            .await
            .unwrap();
        let action_calls = fs::read_to_string(&log).unwrap();
        assert!(
            action_calls.contains("--user daemon-reload") && !action_calls.contains(" --now "),
            "{action_calls}"
        );
        assert!(
            matches!(scheduler.get_task(&original.id).await.unwrap().unwrap().action, SystemTaskAction::RunCommand {args,..} if args == ["changed-action"])
        );
        fs::write(&log, "").unwrap();
        scheduler
            .update_task(
                &original.id,
                rescheduled_command("renamed", "changed-action"),
            )
            .await
            .unwrap();
        let calls = fs::read_to_string(&log).unwrap();
        let changes: Vec<_> = calls
            .lines()
            .filter(|line| line.contains(" --now "))
            .collect();
        assert_eq!(changes.len(), 2);
        let timer = LinuxScheduler::timer_name(&original.id);
        assert_eq!(changes[0], format!("--user disable --now {timer}"));
        assert_eq!(changes[1], format!("--user enable --now {timer}"));
    }

    #[tokio::test]
    async fn native_approval_includes_calendar_bytes_and_enabled_state() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(CreateSystemTaskInput {
                trigger: SystemTaskTrigger::Cron {
                    expression: "0 9 * * *".into(),
                    timezone: None,
                },
                ..command_input("calendar", "hello")
            })
            .await
            .unwrap();
        let path = scheduler
            .user_dir
            .join(LinuxScheduler::timer_name(&task.id));
        let service = scheduler
            .user_dir
            .join(LinuxScheduler::service_name(&task.id));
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
        let edited = content.replace("9:0:00", "8:0:00");
        assert_ne!(edited, content);
        fs::write(&path, edited).unwrap();
        let modified = state.task_revision(&task.id).await.unwrap();
        assert_ne!(initial, modified);
        assert!(matches!(
            state.confirm_task(&confirmation.confirmation_id).await,
            Err(SchedulerError::TaskChanged)
        ));
        let before = fs::read_to_string(&service).unwrap();
        fs::write(
            &service,
            format!("{before}\n[Service]\nTimeoutStartSec=10\n"),
        )
        .unwrap();
        assert_ne!(modified, state.task_revision(&task.id).await.unwrap());
        let active = state.task_revision(&task.id).await.unwrap();
        assert!(state.scheduler().disable_task(&task.id).await.unwrap());
        assert_ne!(active, state.task_revision(&task.id).await.unwrap());
    }

    #[tokio::test]
    async fn lost_stop_receipt_restores_only_the_previously_active_job() {
        for enabled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (scheduler, log) = stub_scheduler(
                dir.path(),
                r#"if [ "$2" = disable ]; then touch "$UNITS/stopping"; fi
if [ "$2" = show ] && [ -f "$UNITS/stopping" ]; then rm "$UNITS/stopping"; exit 1; fi"#,
            );
            let task = scheduler
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    ..command_input("original", "old")
                })
                .await
                .unwrap();
            let bytes = unit_bytes(&scheduler, &task.id);
            fs::write(&log, "").unwrap();
            let result = scheduler
                .update_task(&task.id, rescheduled_command("replacement", "new"))
                .await;
            if enabled {
                assert!(matches!(result, Err(SchedulerError::Platform(_))));
                assert_eq!(unit_bytes(&scheduler, &task.id), bytes);
            } else {
                assert_eq!(result.unwrap().status, SystemTaskStatus::Disabled);
                assert!(!fs::read_to_string(log)
                    .unwrap()
                    .lines()
                    .any(|line| line.starts_with("--user enable --now")));
            }
            assert_eq!(
                scheduler.get_task(&task.id).await.unwrap().unwrap().status,
                task.status
            );
        }
    }

    #[tokio::test]
    async fn failed_same_id_update_restores_the_previous_definition() {
        let dir = tempfile::tempdir().unwrap();
        // systemd refuses to enable any definition that runs NEWDEF.
        let (scheduler, log) = stub_scheduler(
            dir.path(),
            "if [ \"$2\" = enable ] && grep -q NEWDEF \"$UNITS\"/*.service; then exit 1; fi",
        );
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();
        let before = unit_bytes(&scheduler, &task.id);

        let result = scheduler
            .update_task(&task.id, rescheduled_command("keep", "NEWDEF"))
            .await;

        assert!(matches!(result, Err(SchedulerError::Platform(_))));
        assert_eq!(unit_bytes(&scheduler, &task.id), before);
        let calls = fs::read_to_string(&log).unwrap();
        assert!(
            calls.lines().rfind(|line| line.contains("--now"))
                == Some(
                    format!(
                        "--user enable --now {}",
                        LinuxScheduler::timer_name(&task.id)
                    )
                    .as_str()
                ),
            "the restored timer is enabled again: {calls}"
        );
    }

    #[tokio::test]
    async fn invalid_definition_never_touches_the_existing_task() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, log) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();
        let before = unit_bytes(&scheduler, &task.id);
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
        assert_eq!(unit_bytes(&scheduler, &task.id), before);
        assert_eq!(fs::read_to_string(&log).unwrap(), "", "systemd was touched");
    }

    #[tokio::test]
    async fn same_id_update_replaces_the_definition_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let (scheduler, _log) = stub_scheduler(dir.path(), "");
        let task = scheduler
            .create_task(command_input("keep", "old"))
            .await
            .unwrap();
        let listed_id = task.id.to_lowercase();

        let updated = scheduler
            .update_task(&listed_id, command_input("keep", "new"))
            .await
            .unwrap();

        // The id the caller holds survives: it names the same unit pair.
        assert_eq!(updated.id, listed_id);
        let service = fs::read_to_string(
            scheduler
                .user_dir
                .join(LinuxScheduler::service_name(&task.id)),
        )
        .unwrap();
        assert!(service.contains("ExecStart=/bin/echo new"), "{service}");
    }
}
