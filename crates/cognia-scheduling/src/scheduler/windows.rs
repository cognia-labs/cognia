//! Windows Task Scheduler implementation
//!
//! Uses schtasks.exe command-line tool for compatibility.
//! For production, consider using Windows COM API via windows-rs crate.

// cfg(target_os = "windows") is already applied at module level in mod.rs

use async_trait::async_trait;
use chrono::Timelike;
use log::{debug, error, info, warn};
use regex::Regex;
use std::process::Command;

use super::error::{Result, SchedulerError};
use super::service::{generate_task_name, is_cognia_task, now_iso, SystemScheduler, TASK_PREFIX};
use super::types::{
    derive_trigger_capabilities, validate_open_url, CreateSystemTaskInput, RunLevel,
    SchedulerCapabilities, SystemTask, SystemTaskAction, SystemTaskStatus, SystemTaskTrigger,
    SystemTriggerKind, TaskMetadataState, TaskRunResult, TranslationValidation, TriggerCapability,
};

/// How an update reaches the new definition (see `update_task`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdatePlan {
    /// Same task name: `/Create /F` replaces it in place.
    Replace,
    /// New name: create the new task, then retire the old one.
    Rename,
}

/// Windows Task Scheduler implementation
pub struct WindowsScheduler {
    /// Whether the scheduler is available
    available: bool,
    /// Whether running elevated
    elevated: bool,
}

impl WindowsScheduler {
    /// Create a new Windows scheduler instance
    pub fn new() -> Self {
        let available = Self::check_schtasks_available();
        let elevated = Self::check_elevated();

        info!(
            "Windows scheduler initialized: available={}, elevated={}",
            available, elevated
        );

        Self {
            available,
            elevated,
        }
    }

    /// Check if schtasks.exe is available
    fn check_schtasks_available() -> bool {
        Command::new("schtasks")
            .arg("/Query")
            .arg("/TN")
            .arg("\\")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// Check if running with elevated privileges
    fn check_elevated() -> bool {
        // Try to query SYSTEM folder - only works if elevated
        Command::new("schtasks")
            .args(["/Query", "/TN", "\\Microsoft\\Windows\\"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// Convert trigger to schtasks schedule parameters
    fn trigger_to_schtasks_args(trigger: &SystemTaskTrigger) -> Result<Vec<String>> {
        match trigger {
            SystemTaskTrigger::Cron { expression, .. } => {
                // Parse cron and convert to schtasks format
                // schtasks supports: MINUTE, HOURLY, DAILY, WEEKLY, MONTHLY, ONCE, ONSTART, ONLOGON
                Self::cron_to_schtasks(expression)
            }
            SystemTaskTrigger::Interval { seconds } => {
                let minutes = (*seconds / 60).max(1);
                Ok(vec![
                    "/SC".to_string(),
                    "MINUTE".to_string(),
                    "/MO".to_string(),
                    minutes.to_string(),
                ])
            }
            SystemTaskTrigger::Once { run_at } => {
                let start = Self::once_local_start(run_at)?;
                Ok(vec![
                    "/SC".to_string(),
                    "ONCE".to_string(),
                    "/SD".to_string(),
                    start.format("%m/%d/%Y").to_string(),
                    "/ST".to_string(),
                    start.format("%H:%M").to_string(),
                ])
            }
            SystemTaskTrigger::OnBoot { delay_seconds } => {
                let mut args = vec!["/SC".to_string(), "ONSTART".to_string()];
                if *delay_seconds > 0 {
                    args.push("/DELAY".to_string());
                    let mins = (*delay_seconds / 60).max(1);
                    args.push(format!("0000:{:02}:00", mins.min(59)));
                }
                Ok(args)
            }
            SystemTaskTrigger::OnLogon { user } => {
                let mut args = vec!["/SC".to_string(), "ONLOGON".to_string()];
                if let Some(u) = user {
                    args.push("/RU".to_string());
                    args.push(u.clone());
                }
                Ok(args)
            }
            SystemTaskTrigger::OnEvent { source, event_id } => {
                // ONEVENT requires XML task definition, use workaround
                warn!("OnEvent trigger requires XML, falling back to manual setup");
                Err(SchedulerError::InvalidConfig(format!(
                    "OnEvent trigger (source={}, id={}) requires manual XML configuration",
                    source, event_id
                )))
            }
        }
    }

    /// The Task Scheduler path a task with this display name is created at.
    fn full_task_name(name: &str) -> String {
        format!("\\{}", generate_task_name(name))
    }

    /// Task Scheduler names are case-insensitive and rooted at `\`.
    fn same_task_name(a: &str, b: &str) -> bool {
        a.trim_start_matches('\\')
            .eq_ignore_ascii_case(b.trim_start_matches('\\'))
    }

    fn plan_update(id: &str, new_full_name: &str) -> UpdatePlan {
        if Self::same_task_name(id, new_full_name) {
            UpdatePlan::Replace
        } else {
            UpdatePlan::Rename
        }
    }

    /// The complete `schtasks /Create … /F` argument list for a definition.
    /// Pure: a definition schtasks cannot express fails here, before any
    /// existing task is touched. `/F` replaces a task of the same name in
    /// place, which is what makes a same-name update atomic.
    fn build_create_args(full_name: &str, input: &CreateSystemTaskInput) -> Result<Vec<String>> {
        let mut args = vec![
            "/Create".to_string(),
            "/TN".to_string(),
            full_name.to_string(),
        ];

        // Add trigger arguments
        args.extend(Self::trigger_to_schtasks_args(&input.trigger)?);

        // Add action
        let (program, prog_args) = Self::build_action_command(&input.action)?;
        args.push("/TR".to_string());
        if prog_args.is_empty() {
            args.push(format!("\"{}\"", program));
        } else {
            args.push(format!("\"{}\" {}", program, prog_args.join(" ")));
        }

        // Run level
        if input.run_level == RunLevel::Administrator {
            args.push("/RL".to_string());
            args.push("HIGHEST".to_string());
        }

        // Force create (overwrite)
        args.push("/F".to_string());
        Ok(args)
    }

    fn run_create(args: &[String]) -> Result<()> {
        debug!("Creating task with args: {:?}", args);
        let output = Command::new("schtasks").args(args).output()?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            error!("Failed to create task: {}", stderr);

            if stderr.contains("Access is denied") {
                return Err(SchedulerError::AdminRequired(
                    "Administrator privileges required to create this task".to_string(),
                ));
            }

            return Err(SchedulerError::Platform(stderr.to_string()));
        }
        Ok(())
    }

    fn task_exists(&self, full_name: &str) -> Result<bool> {
        let check = Command::new("schtasks")
            .args(["/Query", "/TN", full_name])
            .output()?;
        Ok(check.status.success())
    }

    /// The task a definition describes, registered under `full_name`.
    fn task_from_input(full_name: &str, input: CreateSystemTaskInput) -> SystemTask {
        let mut task = SystemTask {
            id: full_name.to_string(),
            name: input.name,
            description: input.description,
            trigger: input.trigger,
            action: input.action,
            run_level: input.run_level,
            status: SystemTaskStatus::Enabled,
            requires_admin: false,
            tags: input.tags,
            created_at: Some(now_iso()),
            updated_at: Some(now_iso()),
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state: TaskMetadataState::Full,
        };
        task.requires_admin = task.check_requires_admin();
        task
    }

    /// The local wall-clock minute a one-time trigger starts at.
    ///
    /// `/SD` and `/ST` are read in the machine's local time, so formatting the
    /// input in its own offset moved the run by the difference between that
    /// offset and the machine's. The instant is converted to local time, and
    /// an instant with seconds is rounded up to the next minute (`/ST` has
    /// minute precision) so the task never starts early.
    fn once_local_start(run_at: &str) -> Result<chrono::DateTime<chrono::Local>> {
        let dt = chrono::DateTime::parse_from_rfc3339(run_at)
            .map_err(|e| SchedulerError::InvalidConfig(format!("Invalid datetime: {}", e)))?;
        let epoch = dt.timestamp() + i64::from(dt.timestamp_subsec_nanos() != 0);
        let minute = epoch.div_euclid(60) * 60 + if epoch.rem_euclid(60) != 0 { 60 } else { 0 };
        chrono::DateTime::from_timestamp(minute, 0)
            .map(|utc| utc.with_timezone(&chrono::Local))
            .ok_or_else(|| {
                SchedulerError::InvalidConfig("Datetime is outside the schtasks range".to_string())
            })
    }

    /// The months a cron month field names, as schtasks `/M` values, or
    /// `None` when it names every month.
    ///
    /// Accepts numbers 1-12 and JAN-DEC, as single values, `a-b` ranges,
    /// comma lists and `/n` steps. Anything else is rejected rather than
    /// widened: a month restriction that is dropped runs the task in months
    /// the user excluded (ADR-0079: unsupported cron is rejected, never
    /// approximated).
    fn parse_month_field(field: &str) -> Result<Option<Vec<&'static str>>> {
        const MONTHS: [&str; 12] = [
            "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
        ];
        let month = |token: &str| -> Result<u32> {
            if let Some(index) = MONTHS
                .iter()
                .position(|name| name.eq_ignore_ascii_case(token))
            {
                return Ok(index as u32 + 1);
            }
            Self::parse_cron_number(token, "month", 1, 12)
        };
        if field == "*" {
            return Ok(None);
        }
        let mut selected = [false; 12];
        for part in field.split(',') {
            let (range, step) = match part.split_once('/') {
                Some((range, step)) => (range, Self::parse_cron_number(step, "month step", 1, 12)?),
                None => (part, 1),
            };
            let (start, end) = if range == "*" {
                (1, 12)
            } else if let Some((start, end)) = range.split_once('-') {
                (month(start)?, month(end)?)
            } else {
                let single = month(range)?;
                // `5/2` is "from May every second month", as in cron.
                (single, if part.contains('/') { 12 } else { single })
            };
            if start > end {
                return Err(SchedulerError::InvalidCron(format!(
                    "Invalid month range: {range}"
                )));
            }
            let mut value = start;
            while value <= end {
                selected[(value - 1) as usize] = true;
                value += step;
            }
        }
        if selected.iter().all(|&on| on) {
            return Ok(None);
        }
        Ok(Some(
            MONTHS
                .iter()
                .zip(selected)
                .filter_map(|(name, on)| on.then_some(*name))
                .collect(),
        ))
    }

    /// Days in each month schtasks validates `/D` against (February: 29).
    fn month_length(month: &str) -> u32 {
        match month {
            "FEB" => 29,
            "APR" | "JUN" | "SEP" | "NOV" => 30,
            _ => 31,
        }
    }

    /// Convert simplified cron expression to schtasks format
    fn cron_to_schtasks(expression: &str) -> Result<Vec<String>> {
        let parts: Vec<&str> = expression.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(SchedulerError::InvalidCron(format!(
                "Expected 5 parts, got {}",
                parts.len()
            )));
        }

        let (minute, hour, dom, month, dow) = (parts[0], parts[1], parts[2], parts[3], parts[4]);

        // A month restriction is expressible only as a MONTHLY schedule on a
        // fixed day (`/SC MONTHLY /M … /D n`); every other pattern would run
        // in every month, so it is refused instead of silently widened.
        if let Some(months) = Self::parse_month_field(month)? {
            if !(Self::is_cron_number(minute)
                && Self::is_cron_number(hour)
                && Self::is_cron_number(dom)
                && dow == "*")
            {
                return Err(SchedulerError::InvalidCron(format!(
                    "Unsupported cron pattern: {expression} (a month restriction is only \
                     supported with a fixed minute, hour and day of month)"
                )));
            }
            let minute = Self::parse_minute(minute)?;
            let hour = Self::parse_hour(hour)?;
            let day = Self::parse_day_of_month(dom)?;
            if let Some(short) = months.iter().find(|m| day > Self::month_length(m)) {
                return Err(SchedulerError::InvalidCron(format!(
                    "Unsupported cron pattern: {expression} (day {day} does not exist in {short})"
                )));
            }
            return Ok(vec![
                "/SC".to_string(),
                "MONTHLY".to_string(),
                "/M".to_string(),
                months.join(","),
                "/D".to_string(),
                day.to_string(),
                "/ST".to_string(),
                format!("{hour:02}:{minute:02}"),
            ]);
        }

        // Common patterns
        match (minute, hour, dom, dow) {
            // Every minute
            ("*", "*", "*", "*") => Ok(vec!["/SC".to_string(), "MINUTE".to_string()]),
            // Every N minutes
            (m, "*", "*", "*") if m.starts_with("*/") => {
                let interval = Self::parse_minute_interval(m)?;
                Ok(vec![
                    "/SC".to_string(),
                    "MINUTE".to_string(),
                    "/MO".to_string(),
                    interval.to_string(),
                ])
            }
            // Every hour at specific minute
            (m, "*", "*", "*") if Self::is_cron_number(m) => {
                let minute = Self::parse_minute(m)?;
                Ok(vec![
                    "/SC".to_string(),
                    "HOURLY".to_string(),
                    "/ST".to_string(),
                    format!("00:{minute:02}"),
                ])
            }
            // Daily at specific time
            (m, h, "*", "*") if Self::is_cron_number(m) && Self::is_cron_number(h) => {
                let minute = Self::parse_minute(m)?;
                let hour = Self::parse_hour(h)?;
                Ok(vec![
                    "/SC".to_string(),
                    "DAILY".to_string(),
                    "/ST".to_string(),
                    format!("{hour:02}:{minute:02}"),
                ])
            }
            // Weekly on specific days
            (m, h, "*", days) if Self::is_cron_number(m) && Self::is_cron_number(h) => {
                let minute = Self::parse_minute(m)?;
                let hour = Self::parse_hour(h)?;
                let day_str = Self::convert_dow(days)?;
                Ok(vec![
                    "/SC".to_string(),
                    "WEEKLY".to_string(),
                    "/D".to_string(),
                    day_str,
                    "/ST".to_string(),
                    format!("{hour:02}:{minute:02}"),
                ])
            }
            // Monthly on specific day
            (m, h, day, "*")
                if Self::is_cron_number(m)
                    && Self::is_cron_number(h)
                    && Self::is_cron_number(day) =>
            {
                let minute = Self::parse_minute(m)?;
                let hour = Self::parse_hour(h)?;
                let day = Self::parse_day_of_month(day)?;
                Ok(vec![
                    "/SC".to_string(),
                    "MONTHLY".to_string(),
                    "/D".to_string(),
                    day.to_string(),
                    "/ST".to_string(),
                    format!("{hour:02}:{minute:02}"),
                ])
            }
            _ => Err(SchedulerError::InvalidCron(format!(
                "Unsupported cron pattern: {}",
                expression
            ))),
        }
    }

    fn is_cron_number(value: &str) -> bool {
        !value.is_empty() && value.chars().all(|c| c.is_ascii_digit())
    }

    fn parse_cron_number(value: &str, label: &str, min: u32, max: u32) -> Result<u32> {
        let parsed = value
            .parse::<u32>()
            .map_err(|_| SchedulerError::InvalidCron(format!("Invalid {label} value: {value}")))?;

        if (min..=max).contains(&parsed) {
            Ok(parsed)
        } else {
            Err(SchedulerError::InvalidCron(format!(
                "{label} value {parsed} out of range {min}-{max}"
            )))
        }
    }

    fn parse_minute(value: &str) -> Result<u32> {
        Self::parse_cron_number(value, "minute", 0, 59)
    }

    fn parse_hour(value: &str) -> Result<u32> {
        Self::parse_cron_number(value, "hour", 0, 23)
    }

    fn parse_day_of_month(value: &str) -> Result<u32> {
        Self::parse_cron_number(value, "day-of-month", 1, 31)
    }

    fn parse_minute_interval(value: &str) -> Result<u32> {
        let interval = value
            .strip_prefix("*/")
            .ok_or_else(|| SchedulerError::InvalidCron("Invalid minute interval".to_string()))?;

        Self::parse_cron_number(interval, "minute interval", 1, 59)
    }

    /// Convert cron day-of-week to schtasks format
    fn convert_dow(dow: &str) -> Result<String> {
        if dow == "*" {
            return Ok("*".to_string());
        }

        let days: Vec<&str> = if dow.contains(',') {
            dow.split(',').collect()
        } else if dow.contains('-') {
            // Range like 1-5 (Mon-Fri)
            let parts: Vec<&str> = dow.split('-').collect();
            if parts.len() != 2 {
                return Err(SchedulerError::InvalidCron("Invalid day range".to_string()));
            }
            let start: u32 = parts[0]
                .parse()
                .map_err(|_| SchedulerError::InvalidCron("Invalid day number".to_string()))?;
            let end: u32 = parts[1]
                .parse()
                .map_err(|_| SchedulerError::InvalidCron("Invalid day number".to_string()))?;
            if start > end {
                return Err(SchedulerError::InvalidCron("Invalid day range".to_string()));
            }
            let mut converted = Vec::new();
            for day in start..=end {
                converted.push(Self::num_to_day(day)?);
            }
            return Ok(converted.join(","));
        } else {
            vec![dow]
        };

        let converted: Result<Vec<String>> =
            days.iter().map(|day| Self::dow_token_to_day(day)).collect();

        Ok(converted?.join(","))
    }

    fn dow_token_to_day(day: &str) -> Result<String> {
        if let Ok(num) = day.parse::<u32>() {
            return Self::num_to_day(num);
        }

        let normalized = day.to_uppercase();
        match normalized.as_str() {
            "SUN" | "MON" | "TUE" | "WED" | "THU" | "FRI" | "SAT" => Ok(normalized),
            _ => Err(SchedulerError::InvalidCron(format!(
                "Invalid day of week: {day}"
            ))),
        }
    }

    /// Convert numeric day (0-6, Sunday=0) to schtasks format
    fn num_to_day(num: u32) -> Result<String> {
        match num {
            0 | 7 => Ok("SUN".to_string()),
            1 => Ok("MON".to_string()),
            2 => Ok("TUE".to_string()),
            3 => Ok("WED".to_string()),
            4 => Ok("THU".to_string()),
            5 => Ok("FRI".to_string()),
            6 => Ok("SAT".to_string()),
            _ => Err(SchedulerError::InvalidCron(format!(
                "Invalid day number: {num}"
            ))),
        }
    }

    /// Build the action command for schtasks
    fn powershell_action(
        program: &str,
        args: &[String],
        directory: Option<&str>,
        env: &std::collections::HashMap<String, String>,
    ) -> Result<(String, Vec<String>)> {
        if std::iter::once(program)
            .chain(args.iter().map(String::as_str))
            .chain(directory)
            .chain(env.values().map(String::as_str))
            .any(|value| value.contains(['\0', '\u{2018}', '\u{2019}', '\u{201a}', '\u{201b}']))
        {
            return Err(SchedulerError::SecurityViolation(
                "unsupported PowerShell quote or NUL".into(),
            ));
        }
        let literal = |value: &str| format!("'{}'", value.replace('\'', "''"));
        let mut script = String::from("$ErrorActionPreference='Stop'; ");
        for (key, value) in env {
            Self::validate_env_name(key)?;
            script.push_str(&format!("$env:{key}={}; ", literal(value)));
        }
        if let Some(dir) = directory {
            script.push_str(&format!("Set-Location -LiteralPath {}; ", literal(dir)));
        }
        script.push_str(&format!("& {}", literal(program)));
        for arg in args {
            script.push(' ');
            script.push_str(&literal(arg));
        }
        script.push_str("; exit $LASTEXITCODE");
        let encoded = base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            script
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        Ok((
            "powershell.exe".into(),
            vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-EncodedCommand".into(),
                encoded,
            ],
        ))
    }

    fn build_action_command(action: &SystemTaskAction) -> Result<(String, Vec<String>)> {
        match action {
            SystemTaskAction::ExecuteScript {
                language,
                code,
                working_dir,
                args,
                env,
                timeout_secs,
                memory_mb,
                use_sandbox,
            } => {
                let code_b64 =
                    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, code);
                let mut argv = vec![
                    "execute-script".to_string(),
                    "--language".into(),
                    language.clone(),
                    if *use_sandbox {
                        "--sandbox".into()
                    } else {
                        "--native".into()
                    },
                    "--timeout".into(),
                    timeout_secs.to_string(),
                    "--memory".into(),
                    memory_mb.to_string(),
                    "--code-b64".into(),
                    code_b64,
                ];
                argv.extend(args.iter().cloned());
                Self::powershell_action(
                    &Self::get_cognia_exe_path(),
                    &argv,
                    working_dir.as_deref(),
                    env,
                )
            }
            SystemTaskAction::RunCommand {
                command,
                args,
                working_dir,
                env,
            } => Self::powershell_action(command, args, working_dir.as_deref(), env),
            SystemTaskAction::LaunchApp { path, args } => Ok((path.clone(), args.clone())),
            SystemTaskAction::OpenUrl { url } => {
                validate_open_url(url).map_err(SchedulerError::InvalidConfig)?;
                // `start` is a cmd.exe builtin; the empty "" is the window
                // title argument so the URL is not mistaken for it. The URL is
                // quoted as well so `?`/`=` never reach cmd's parser unquoted
                // (`validate_open_url` bans `&|<>%^"` outright, so the quotes
                // cannot be broken out of).
                Ok((
                    "cmd.exe".to_string(),
                    vec![
                        "/C".to_string(),
                        "start".to_string(),
                        "\"\"".to_string(),
                        format!("\"{}\"", url),
                    ],
                ))
            }
        }
    }

    fn validate_env_name(name: &str) -> Result<()> {
        let mut chars = name.chars();
        let Some(first) = chars.next() else {
            return Err(SchedulerError::SecurityViolation(
                "environment variable name is empty".to_string(),
            ));
        };
        if !(first == '_' || first.is_ascii_alphabetic()) {
            return Err(SchedulerError::SecurityViolation(format!(
                "unsafe environment variable name: {name}"
            )));
        }
        if chars.any(|c| !(c == '_' || c.is_ascii_alphanumeric())) {
            return Err(SchedulerError::SecurityViolation(format!(
                "unsafe environment variable name: {name}"
            )));
        }
        Ok(())
    }

    /// Get path to Cognia executable
    fn get_cognia_exe_path() -> String {
        std::env::current_exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "cognia.exe".to_string())
    }

    fn decode_xml_entities(input: &str) -> String {
        input
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .trim()
            .to_string()
    }

    fn capture_tag(input: &str, tag: &str) -> Option<String> {
        let pattern = format!(r"(?s)<{0}>(.*?)</{0}>", tag);
        let regex = Regex::new(&pattern).ok()?;
        regex.captures(input).and_then(|cap| {
            cap.get(1)
                .map(|value| Self::decode_xml_entities(value.as_str()))
        })
    }

    fn parse_iso8601_interval_seconds(value: &str) -> Option<u64> {
        let interval = value.trim().trim_start_matches("PT");
        if interval.is_empty() {
            return None;
        }
        let mut total = 0_u64;
        let regex = Regex::new(r"(?i)(\d+)([HMS])").ok()?;
        for cap in regex.captures_iter(interval) {
            let n = cap.get(1)?.as_str().parse::<u64>().ok()?;
            match cap.get(2)?.as_str().to_ascii_uppercase().as_str() {
                "H" => total += n * 3600,
                "M" => total += n * 60,
                "S" => total += n,
                _ => {}
            }
        }
        if total > 0 {
            Some(total)
        } else {
            None
        }
    }

    fn parse_datetime_boundary(start_boundary: &str) -> Option<chrono::DateTime<chrono::Utc>> {
        chrono::DateTime::parse_from_rfc3339(start_boundary)
            .ok()
            .map(|dt| dt.with_timezone(&chrono::Utc))
    }

    fn parse_days_of_week(calendar_block: &str) -> Option<String> {
        let mut days = Vec::new();
        let day_map = [
            ("Sunday", "0"),
            ("Monday", "1"),
            ("Tuesday", "2"),
            ("Wednesday", "3"),
            ("Thursday", "4"),
            ("Friday", "5"),
            ("Saturday", "6"),
        ];

        for (tag, value) in day_map {
            let marker = format!("<{}/>", tag);
            if calendar_block.contains(&marker) {
                days.push(value.to_string());
            }
        }

        if days.is_empty() {
            None
        } else {
            Some(days.join(","))
        }
    }

    fn parse_trigger_from_xml(xml: &str) -> Option<SystemTaskTrigger> {
        if let Some(boot_block) = Self::capture_tag(xml, "BootTrigger") {
            let delay = Self::capture_tag(&boot_block, "Delay")
                .and_then(|v| Self::parse_iso8601_interval_seconds(&v))
                .unwrap_or(0);
            return Some(SystemTaskTrigger::OnBoot {
                delay_seconds: delay,
            });
        }

        if let Some(logon_block) = Self::capture_tag(xml, "LogonTrigger") {
            let user = Self::capture_tag(&logon_block, "UserId");
            return Some(SystemTaskTrigger::OnLogon { user });
        }

        if let Some(time_block) = Self::capture_tag(xml, "TimeTrigger") {
            if let Some(run_at) = Self::capture_tag(&time_block, "StartBoundary") {
                return Some(SystemTaskTrigger::Once { run_at });
            }
        }

        if let Some(calendar_block) = Self::capture_tag(xml, "CalendarTrigger") {
            if let Some(repetition_block) = Self::capture_tag(&calendar_block, "Repetition") {
                if let Some(interval) = Self::capture_tag(&repetition_block, "Interval")
                    .and_then(|v| Self::parse_iso8601_interval_seconds(&v))
                {
                    return Some(SystemTaskTrigger::Interval { seconds: interval });
                }
            }

            let start_boundary = Self::capture_tag(&calendar_block, "StartBoundary")?;
            let start = Self::parse_datetime_boundary(&start_boundary)?;
            let minute = start.minute();
            let hour = start.hour();

            if let Some(week_block) = Self::capture_tag(&calendar_block, "ScheduleByWeek") {
                let dow = Self::parse_days_of_week(&week_block).unwrap_or_else(|| "*".to_string());
                return Some(SystemTaskTrigger::Cron {
                    expression: format!("{minute} {hour} * * {dow}"),
                    timezone: Some("UTC".to_string()),
                });
            }

            if let Some(day_block) = Self::capture_tag(&calendar_block, "ScheduleByDay") {
                if let Some(days_interval) = Self::capture_tag(&day_block, "DaysInterval")
                    .and_then(|v| v.parse::<u64>().ok())
                {
                    if days_interval > 1 {
                        return Some(SystemTaskTrigger::Interval {
                            seconds: days_interval * 24 * 3600,
                        });
                    }
                }
                return Some(SystemTaskTrigger::Cron {
                    expression: format!("{minute} {hour} * * *"),
                    timezone: Some("UTC".to_string()),
                });
            }

            return Some(SystemTaskTrigger::Cron {
                expression: format!("{minute} {hour} * * *"),
                timezone: Some("UTC".to_string()),
            });
        }

        None
    }

    fn parse_action_from_xml(xml: &str) -> Option<SystemTaskAction> {
        let exec_block = Self::capture_tag(xml, "Exec")?;
        let command = Self::capture_tag(&exec_block, "Command")?;
        let arguments = Self::capture_tag(&exec_block, "Arguments").unwrap_or_default();
        let working_dir = Self::capture_tag(&exec_block, "WorkingDirectory");
        if command.to_ascii_lowercase().ends_with("powershell.exe") {
            if let Some(encoded) =
                arguments.strip_prefix("-NoProfile -NonInteractive -EncodedCommand ")
            {
                let bytes = base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    encoded.trim(),
                )
                .ok()?;
                if bytes.len() % 2 != 0 {
                    return None;
                }
                let words = bytes
                    .chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect::<Vec<_>>();
                let script = String::from_utf16(&words).ok()?;
                // Decode only the literal grammar emitted by powershell_action.
                // Reconstruct metadata without evaluating any PowerShell text.
                let mut rest = script.strip_prefix("$ErrorActionPreference='Stop'; ")?;
                let quoted = Regex::new(r"^'((?:''|[^'])*)'").ok()?;
                let parse = |input: &str| {
                    let value = quoted.captures(input)?;
                    Some((
                        value.get(1)?.as_str().replace("''", "'"),
                        value.get(0)?.end(),
                    ))
                };
                let mut env = std::collections::HashMap::new();
                while let Some(assignment) = rest.strip_prefix("$env:") {
                    let (name, value) = assignment.split_once('=')?;
                    Self::validate_env_name(name).ok()?;
                    let (value_text, len) = parse(value)?;
                    env.insert(name.to_owned(), value_text);
                    rest = value[len..].strip_prefix("; ")?;
                }
                let mut directory = working_dir.clone();
                if let Some(path) = rest.strip_prefix("Set-Location -LiteralPath ") {
                    let (value, len) = parse(path)?;
                    directory = Some(value);
                    rest = path[len..].strip_prefix("; ")?;
                }
                rest = rest
                    .strip_prefix("& ")?
                    .strip_suffix("; exit $LASTEXITCODE")?;
                let (program, len) = parse(rest)?;
                rest = &rest[len..];
                let mut args = Vec::new();
                while !rest.is_empty() {
                    let arg = rest.strip_prefix(' ')?;
                    let (value, len) = parse(arg)?;
                    args.push(value);
                    rest = &arg[len..];
                }
                if program == Self::get_cognia_exe_path()
                    && args.len() >= 10
                    && args[0] == "execute-script"
                    && args[1] == "--language"
                    && args[4] == "--timeout"
                    && args[6] == "--memory"
                    && args[8] == "--code-b64"
                {
                    return Some(SystemTaskAction::ExecuteScript {
                        language: args[2].clone(),
                        code: String::from_utf8(
                            base64::Engine::decode(
                                &base64::engine::general_purpose::STANDARD,
                                &args[9],
                            )
                            .ok()?,
                        )
                        .ok()?,
                        working_dir: directory,
                        timeout_secs: args[5].parse().ok()?,
                        memory_mb: args[7].parse().ok()?,
                        use_sandbox: args[3] == "--sandbox",
                        args: args.split_off(10),
                        env,
                    });
                }
                return Some(SystemTaskAction::RunCommand {
                    command: program,
                    args,
                    working_dir: directory,
                    env,
                });
            }
        }

        if command.to_ascii_lowercase().contains("powershell")
            && arguments.contains("execute-script")
        {
            let language = Regex::new(r"--language\s+([^\s]+)")
                .ok()
                .and_then(|re| re.captures(&arguments))
                .and_then(|cap| cap.get(1).map(|m| m.as_str().to_string()))
                .unwrap_or_else(|| "unknown".to_string());
            let code_b64 = Regex::new(r"--code-b64\s+'?([^'\s]+)'?")
                .ok()
                .and_then(|re| re.captures(&arguments))
                .and_then(|cap| cap.get(1).map(|m| m.as_str().to_string()))
                .unwrap_or_default();
            let timeout_secs = Regex::new(r"--timeout\s+(\d+)")
                .ok()
                .and_then(|re| re.captures(&arguments))
                .and_then(|cap| cap.get(1).and_then(|m| m.as_str().parse::<u64>().ok()))
                .unwrap_or(300);
            let memory_mb = Regex::new(r"--memory\s+(\d+)")
                .ok()
                .and_then(|re| re.captures(&arguments))
                .and_then(|cap| cap.get(1).and_then(|m| m.as_str().parse::<u64>().ok()))
                .unwrap_or(512);
            let use_sandbox = arguments.contains("--sandbox");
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
                env: std::collections::HashMap::new(),
                timeout_secs,
                memory_mb,
                use_sandbox,
            });
        }

        let args = arguments
            .split_whitespace()
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        Some(SystemTaskAction::RunCommand {
            command,
            args,
            working_dir,
            env: std::collections::HashMap::new(),
        })
    }

    fn enrich_from_xml(task: &SystemTask, xml: &str) -> Option<SystemTask> {
        let trigger = Self::parse_trigger_from_xml(xml)?;
        let action = Self::parse_action_from_xml(xml)?;
        let mut enriched = task.clone();
        enriched.trigger = trigger;
        enriched.action = action;
        enriched.metadata_state = TaskMetadataState::Full;
        enriched.requires_admin = enriched.check_requires_admin();
        Some(enriched)
    }

    /// Parse schtasks /Query output to extract task info
    fn parse_task_query(output: &str, task_name: &str) -> Option<SystemTask> {
        // Basic parsing of schtasks output
        let mut status = SystemTaskStatus::Unknown;
        let mut next_run = None;
        let mut last_run = None;

        for line in output.lines() {
            let line = line.trim();
            if line.starts_with("Status:") {
                let s = line.trim_start_matches("Status:").trim();
                status = match s {
                    "Ready" => SystemTaskStatus::Enabled,
                    "Running" => SystemTaskStatus::Running,
                    "Disabled" => SystemTaskStatus::Disabled,
                    _ => SystemTaskStatus::Unknown,
                };
            } else if line.starts_with("Next Run Time:") {
                let t = line.trim_start_matches("Next Run Time:").trim();
                if t != "N/A" {
                    next_run = Some(t.to_string());
                }
            } else if line.starts_with("Last Run Time:") {
                let t = line.trim_start_matches("Last Run Time:").trim();
                if t != "N/A" {
                    last_run = Some(t.to_string());
                }
            }
        }

        // Extract actual name from full path
        let name = task_name
            .trim_start_matches('\\')
            .trim_start_matches(TASK_PREFIX)
            .to_string();

        Some(SystemTask {
            id: task_name.to_string(),
            name,
            description: None,
            trigger: SystemTaskTrigger::Interval { seconds: 0 }, // Cannot determine from query
            action: SystemTaskAction::RunCommand {
                command: String::new(),
                args: vec![],
                working_dir: None,
                env: std::collections::HashMap::new(),
            },
            run_level: RunLevel::User,
            status,
            requires_admin: false,
            tags: vec![],
            created_at: None,
            updated_at: None,
            last_run_at: last_run,
            next_run_at: next_run,
            last_result: None,
            metadata_state: TaskMetadataState::Degraded,
        })
    }
}

impl Default for WindowsScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl SystemScheduler for WindowsScheduler {
    fn capabilities(&self) -> SchedulerCapabilities {
        let trigger_caps = self.get_trigger_capabilities();
        let supported_triggers = trigger_caps
            .iter()
            .filter(|tc| tc.available)
            .map(|tc| tc.trigger_type.clone())
            .collect();
        SchedulerCapabilities {
            os: "windows".to_string(),
            backend: "Task Scheduler".to_string(),
            available: self.available,
            can_elevate: true,
            supported_triggers,
            trigger_capabilities: trigger_caps,
            supported_actions: super::types::all_action_kinds(),
            max_tasks: 0, // Unlimited
        }
    }

    fn is_available(&self) -> bool {
        self.available
    }

    async fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".to_string(),
            ));
        }

        let full_name = Self::full_task_name(&input.name);
        let args = Self::build_create_args(&full_name, &input)?;

        // Check if task already exists
        if self.task_exists(&full_name)? {
            return Err(SchedulerError::TaskAlreadyExists(
                full_name.trim_start_matches('\\').to_string(),
            ));
        }

        Self::run_create(&args)?;
        info!("Created system task: {}", full_name);
        Ok(Self::task_from_input(&full_name, input))
    }

    /// Update a task without ever losing it (F11).
    ///
    /// Deleting first and then creating lost the original whenever the create
    /// failed: a rename onto an occupied name, a definition schtasks refused.
    /// The new arguments are built before anything is touched. A same-name
    /// update is one `schtasks /Create /F`, which replaces the definition in
    /// place and leaves the old one when it fails. A rename creates the new
    /// task first (refusing an occupied name) and only then retires the old.
    async fn update_task(&self, id: &str, input: CreateSystemTaskInput) -> Result<SystemTask> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".to_string(),
            ));
        }

        let full_name = Self::full_task_name(&input.name);
        let args = Self::build_create_args(&full_name, &input)?;
        match Self::plan_update(id, &full_name) {
            UpdatePlan::Replace => {
                Self::run_create(&args)?;
                info!("Updated system task: {}", id);
                Ok(Self::task_from_input(id, input))
            }
            UpdatePlan::Rename => {
                if self.task_exists(&full_name)? {
                    return Err(SchedulerError::TaskAlreadyExists(
                        full_name.trim_start_matches('\\').to_string(),
                    ));
                }
                Self::run_create(&args)?;
                if let Err(error) = self.delete_task(id).await {
                    if self.task_exists(id).unwrap_or(true) {
                        // The old task is still there: withdraw the new one so
                        // the update leaves exactly the definition it started
                        // from.
                        if let Err(rollback) = self.delete_task(&full_name).await {
                            error!(
                                "Could not withdraw {} after failing to retire {}: {}",
                                full_name, id, rollback
                            );
                        }
                        return Err(error);
                    }
                    warn!(
                        "Renamed {} to {}; retiring the old task reported: {}",
                        id, full_name, error
                    );
                }
                info!("Renamed system task {} to {}", id, full_name);
                Ok(Self::task_from_input(&full_name, input))
            }
        }
    }

    async fn delete_task(&self, id: &str) -> Result<bool> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".to_string(),
            ));
        }

        let output = Command::new("schtasks")
            .args(["/Delete", "/TN", id, "/F"])
            .output()?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("does not exist") {
                return Ok(false);
            }
            if stderr.contains("Access is denied") {
                return Err(SchedulerError::AdminRequired(
                    "Administrator privileges required to delete this task".to_string(),
                ));
            }
            return Err(SchedulerError::Platform(stderr.to_string()));
        }

        info!("Deleted system task: {}", id);
        Ok(true)
    }

    async fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".to_string(),
            ));
        }

        let output = Command::new("schtasks")
            .args(["/Query", "/TN", id, "/V", "/FO", "LIST"])
            .output()?;

        if !output.status.success() {
            return Ok(None);
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let base_task = match Self::parse_task_query(&stdout, id) {
            Some(task) => task,
            None => return Ok(None),
        };

        let xml_output = Command::new("schtasks")
            .args(["/Query", "/TN", id, "/XML"])
            .output()?;

        if xml_output.status.success() {
            let xml = String::from_utf8_lossy(&xml_output.stdout);
            if let Some(parsed) = Self::enrich_from_xml(&base_task, &xml) {
                return Ok(Some(parsed));
            }
        }

        Ok(Some(base_task))
    }

    async fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".to_string(),
            ));
        }

        let output = Command::new("schtasks")
            .args(["/Query", "/FO", "LIST"])
            .output()?;

        if !output.status.success() {
            return Ok(vec![]);
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut tasks = Vec::new();

        // Parse output to find Cognia tasks
        let mut current_task_name = String::new();
        for line in stdout.lines() {
            if line.starts_with("TaskName:") {
                current_task_name = line.trim_start_matches("TaskName:").trim().to_string();
            } else if !current_task_name.is_empty() && is_cognia_task(&current_task_name) {
                // Get detailed info for this task
                if let Ok(Some(task)) = self.get_task(&current_task_name).await {
                    tasks.push(task);
                }
                current_task_name.clear();
            }
        }

        Ok(tasks)
    }

    async fn enable_task(&self, id: &str) -> Result<bool> {
        let output = Command::new("schtasks")
            .args(["/Change", "/TN", id, "/ENABLE"])
            .output()?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(SchedulerError::Platform(stderr.to_string()));
        }

        Ok(true)
    }

    async fn disable_task(&self, id: &str) -> Result<bool> {
        let output = Command::new("schtasks")
            .args(["/Change", "/TN", id, "/DISABLE"])
            .output()?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(SchedulerError::Platform(stderr.to_string()));
        }

        Ok(true)
    }

    async fn run_task_now(&self, id: &str) -> Result<TaskRunResult> {
        let start = std::time::Instant::now();

        let output = Command::new("schtasks")
            .args(["/Run", "/TN", id])
            .output()?;

        let duration_ms = start.elapsed().as_millis() as u64;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Ok(TaskRunResult {
                success: false,
                exit_code: output.status.code(),
                stdout: None,
                stderr: Some(stderr.to_string()),
                error: Some(stderr.to_string()),
                duration_ms: Some(duration_ms),
            });
        }

        Ok(TaskRunResult {
            success: true,
            exit_code: Some(0),
            stdout: Some(String::from_utf8_lossy(&output.stdout).to_string()),
            stderr: None,
            error: None,
            duration_ms: Some(duration_ms),
        })
    }

    fn requires_admin(&self, task: &SystemTask) -> bool {
        task.check_requires_admin()
    }

    async fn request_elevation(&self) -> Result<bool> {
        // On Windows, we need to restart the process with elevation
        // This is typically done via ShellExecuteW with "runas" verb
        // For now, return false and let the UI handle elevation request
        warn!("Elevation request - application restart required");
        Err(SchedulerError::AdminRequired(
            "Please restart Cognia as Administrator to perform this operation".to_string(),
        ))
    }

    fn is_elevated(&self) -> bool {
        self.elevated
    }

    fn get_trigger_capabilities(&self) -> Vec<TriggerCapability> {
        derive_trigger_capabilities(|kind| {
            match kind {
            SystemTriggerKind::Cron => (true, false, vec![], vec!["Converted to schtasks schedule (MINUTE/HOURLY/DAILY/WEEKLY/MONTHLY). Patterns schtasks cannot express exactly are rejected, including a month restriction on anything but a fixed day of the month.".to_string()]),
            SystemTriggerKind::Interval => (true, false, vec![], vec!["Uses schtasks MINUTE schedule. Minimum granularity is 1 minute.".to_string()]),
            SystemTriggerKind::Once => (true, false, vec![], vec![]),
            SystemTriggerKind::OnBoot => (true, true, vec![], vec!["Uses schtasks ONSTART. Requires administrator privileges.".to_string()]),
            SystemTriggerKind::OnLogon => (true, false, vec![], vec!["Uses schtasks ONLOGON. Runs when the specified user logs in.".to_string()]),
            SystemTriggerKind::OnEvent => (false, false, vec!["Requires XML-based task creation; not yet supported via schtasks CLI. Will be enabled when XML round-trip parsing is implemented.".to_string()], vec![]),
        }
        })
    }

    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation {
        match trigger {
            SystemTaskTrigger::OnEvent { source, event_id } => TranslationValidation {
                valid: false,
                errors: vec![format!(
                    "Event triggers (source={}, id={}) are not supported on Windows via the schtasks CLI. XML-based task creation is required.",
                    source, event_id
                )],
                warnings: vec![],
                native_representation: None,
            },
            SystemTaskTrigger::Cron { expression, .. } => {
                match Self::cron_to_schtasks(expression) {
                    Ok(args) => {
                        let repr = args.join(" ");
                        TranslationValidation {
                            valid: true,
                            errors: vec![],
                            warnings: vec![],
                            native_representation: Some(format!("schtasks: /Create {}", repr)),
                        }
                    }
                    Err(e) => TranslationValidation {
                        valid: false,
                        errors: vec![format!(
                            "Cron pattern cannot be converted to schtasks schedule: {}",
                            e
                        )],
                        warnings: vec![],
                        native_representation: None,
                    },
                }
            }
            SystemTaskTrigger::Interval { seconds } => {
                let minutes = (*seconds / 60).max(1);
                let mut warnings = vec![];
                if *seconds < 60 {
                    warnings.push("Interval rounded up to 1 minute (schtasks minimum granularity).".to_string());
                }
                TranslationValidation {
                    valid: true,
                    errors: vec![],
                    warnings,
                    native_representation: Some(format!("schtasks: /SC MINUTE /MO {}", minutes)),
                }
            }
            SystemTaskTrigger::Once { run_at } => match Self::once_local_start(run_at) {
                Ok(start) => TranslationValidation {
                    valid: true,
                    errors: vec![],
                    warnings: vec![],
                    native_representation: Some(format!(
                        "schtasks: /SC ONCE /SD {} /ST {}",
                        start.format("%m/%d/%Y"),
                        start.format("%H:%M")
                    )),
                },
                Err(e) => TranslationValidation {
                    valid: false,
                    errors: vec![e.to_string()],
                    warnings: vec![],
                    native_representation: None,
                },
            },
            SystemTaskTrigger::OnBoot { delay_seconds } => {
                let repr = if *delay_seconds > 0 {
                    let mins = (*delay_seconds / 60).clamp(1, 59);
                    format!("schtasks: /SC ONSTART /DELAY 0000:{:02}:00", mins)
                } else {
                    "schtasks: /SC ONSTART".to_string()
                };
                TranslationValidation {
                    valid: true,
                    errors: vec![],
                    warnings: vec![],
                    native_representation: Some(repr),
                }
            }
            SystemTaskTrigger::OnLogon { .. } => TranslationValidation {
                valid: true,
                errors: vec![],
                warnings: vec![],
                native_representation: Some("schtasks: /SC ONLOGON".to_string()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_url_translates_to_cmd_start_and_rejects_bad_schemes() {
        let (program, args) = WindowsScheduler::build_action_command(&SystemTaskAction::OpenUrl {
            url: "cognia://scheduler/task/abc?run=tok".to_string(),
        })
        .unwrap();
        assert_eq!(program, "cmd.exe");
        assert_eq!(
            args,
            vec![
                "/C".to_string(),
                "start".to_string(),
                "\"\"".to_string(),
                "\"cognia://scheduler/task/abc?run=tok\"".to_string()
            ]
        );
        let err = WindowsScheduler::build_action_command(&SystemTaskAction::OpenUrl {
            url: "javascript://x".to_string(),
        })
        .unwrap_err();
        assert!(matches!(err, SchedulerError::InvalidConfig(_)));
        // cmd metacharacters (`%VAR%` expansion, `^` escape) never reach `start`.
        for bad in ["cognia://a%PATH%", "cognia://a^b", "cognia://a\"&calc"] {
            let err = WindowsScheduler::build_action_command(&SystemTaskAction::OpenUrl {
                url: bad.to_string(),
            })
            .unwrap_err();
            assert!(matches!(err, SchedulerError::InvalidConfig(_)));
        }
    }

    #[test]
    fn test_cron_to_schtasks_every_minute() {
        let result = WindowsScheduler::cron_to_schtasks("* * * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert!(args.contains(&"MINUTE".to_string()));
    }

    #[test]
    fn test_cron_to_schtasks_every_5_minutes() {
        let result = WindowsScheduler::cron_to_schtasks("*/5 * * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert!(args.contains(&"MINUTE".to_string()));
        assert!(args.contains(&"5".to_string()));
    }

    #[test]
    fn test_cron_to_schtasks_daily() {
        let result = WindowsScheduler::cron_to_schtasks("0 9 * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert!(args.contains(&"DAILY".to_string()));
        assert!(args.contains(&"09:00".to_string()));
    }

    #[test]
    fn cron_to_schtasks_rejects_invalid_numeric_fields() {
        for expression in ["60 * * * *", "0 24 * * *", "0 9 0 * *", "0 9 * * 8"] {
            assert!(
                matches!(
                    WindowsScheduler::cron_to_schtasks(expression),
                    Err(SchedulerError::InvalidCron(_))
                ),
                "expected invalid cron for {expression}"
            );
        }
    }

    #[test]
    fn configured_values_never_enter_the_task_command_line() {
        let (program, args) = WindowsScheduler::powershell_action(
            "tool",
            &["a'b".into()],
            Some("C:\\test folder"),
            &Default::default(),
        )
        .unwrap();
        assert_eq!(program, "powershell.exe");
        assert_eq!(args[2], "-EncodedCommand");
        let bytes =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &args[3]).unwrap();
        let script = String::from_utf16(
            &bytes
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert!(script.contains("'a''b'"));
        let xml = format!(
            "<Exec><Command>{program}</Command><Arguments>{}</Arguments></Exec>",
            args.join(" ")
        );
        let Some(SystemTaskAction::RunCommand {
            command,
            args,
            working_dir,
            ..
        }) = WindowsScheduler::parse_action_from_xml(&xml)
        else {
            panic!("expected action metadata");
        };
        assert_eq!(command, "tool");
        assert_eq!(args, ["a'b"]);
        assert_eq!(working_dir.as_deref(), Some("C:\\test folder"));
    }

    #[test]
    fn build_action_command_rejects_unsafe_environment_names() {
        let mut env = std::collections::HashMap::new();
        env.insert("SAFE&whoami".to_string(), "value".to_string());

        let run_command = SystemTaskAction::RunCommand {
            command: "cmd.exe".to_string(),
            args: vec![],
            working_dir: None,
            env: env.clone(),
        };
        let script = SystemTaskAction::ExecuteScript {
            language: "bash".to_string(),
            code: "echo ok".to_string(),
            working_dir: None,
            args: vec![],
            env,
            timeout_secs: 30,
            memory_mb: 128,
            use_sandbox: true,
        };

        for action in [run_command, script] {
            assert!(
                matches!(
                    WindowsScheduler::build_action_command(&action),
                    Err(SchedulerError::SecurityViolation(_))
                ),
                "expected unsafe env name to be rejected"
            );
        }
    }

    #[test]
    fn test_generate_task_name() {
        assert_eq!(generate_task_name("My Task"), "Cognia_My_Task");
        assert_eq!(generate_task_name("test-task"), "Cognia_test-task");
    }

    #[test]
    fn test_is_cognia_task() {
        assert!(is_cognia_task("Cognia_MyTask"));
        assert!(!is_cognia_task("OtherTask"));
    }

    #[test]
    fn parses_xml_trigger_and_action_for_legacy_task_backfill() {
        let base = SystemTask {
            id: "\\Cognia_Test".to_string(),
            name: "Test".to_string(),
            description: None,
            trigger: SystemTaskTrigger::Interval { seconds: 0 },
            action: SystemTaskAction::RunCommand {
                command: String::new(),
                args: vec![],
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
            metadata_state: TaskMetadataState::Degraded,
        };

        let xml = r#"
<Task>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>2026-02-18T09:30:00Z</StartBoundary>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/C echo hello</Arguments>
    </Exec>
  </Actions>
</Task>
"#;

        let parsed = WindowsScheduler::enrich_from_xml(&base, xml).expect("should parse XML");
        assert_eq!(parsed.metadata_state, TaskMetadataState::Full);
        assert!(matches!(parsed.trigger, SystemTaskTrigger::Cron { .. }));
        assert!(matches!(parsed.action, SystemTaskAction::RunCommand { .. }));
    }

    #[test]
    fn trigger_capabilities_report_on_event_unavailable() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let caps = scheduler.get_trigger_capabilities();
        let on_event = caps.iter().find(|c| c.trigger_type == "on_event").unwrap();
        assert!(!on_event.available);
        assert!(!on_event.constraint_notes.is_empty());
    }

    #[test]
    fn trigger_capabilities_report_on_boot_requires_admin() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let caps = scheduler.get_trigger_capabilities();
        let on_boot = caps.iter().find(|c| c.trigger_type == "on_boot").unwrap();
        assert!(on_boot.available);
        assert!(on_boot.requires_admin);
    }

    #[test]
    fn trigger_capabilities_report_cron_available() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let caps = scheduler.get_trigger_capabilities();
        let cron = caps.iter().find(|c| c.trigger_type == "cron").unwrap();
        assert!(cron.available);
        assert!(!cron.requires_admin);
        assert!(!cron.backend_notes.is_empty());
    }

    #[test]
    fn validate_translation_rejects_on_event() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let result = scheduler.validate_trigger_translation(&SystemTaskTrigger::OnEvent {
            source: "System".to_string(),
            event_id: 1,
        });
        assert!(!result.valid);
        assert!(!result.errors.is_empty());
        assert!(result.native_representation.is_none());
    }

    #[test]
    fn validate_translation_accepts_daily_cron() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let result = scheduler.validate_trigger_translation(&SystemTaskTrigger::Cron {
            expression: "0 9 * * *".to_string(),
            timezone: None,
        });
        assert!(result.valid);
        assert!(result.native_representation.is_some());
        assert!(result.native_representation.unwrap().contains("DAILY"));
    }

    #[test]
    fn validate_translation_warns_short_interval() {
        let scheduler = WindowsScheduler {
            available: true,
            elevated: false,
        };
        let result =
            scheduler.validate_trigger_translation(&SystemTaskTrigger::Interval { seconds: 30 });
        assert!(result.valid);
        assert!(!result.warnings.is_empty());
    }

    fn scheduler() -> WindowsScheduler {
        WindowsScheduler {
            available: true,
            elevated: false,
        }
    }

    fn command_input(name: &str, trigger: SystemTaskTrigger) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            name: name.to_string(),
            description: None,
            trigger,
            action: SystemTaskAction::RunCommand {
                command: "cmd.exe".to_string(),
                args: vec!["/C".to_string(), "echo".to_string(), "ok".to_string()],
                working_dir: None,
                env: std::collections::HashMap::new(),
            },
            run_level: RunLevel::User,
            tags: vec![],
        }
    }

    fn local_of(utc: &str) -> chrono::DateTime<chrono::Local> {
        chrono::DateTime::parse_from_rfc3339(utc)
            .unwrap()
            .with_timezone(&chrono::Local)
    }

    #[test]
    fn once_start_is_the_local_minute_of_the_absolute_instant() {
        // `/SD` `/ST` are local time; the input's own offset used to be
        // written as if it were the machine's.
        let start = WindowsScheduler::once_local_start("2026-11-18T09:00:00+08:00").unwrap();
        assert_eq!(start, local_of("2026-11-18T01:00:00Z"));
        // Seconds round up to the next minute: never early.
        let start = WindowsScheduler::once_local_start("2026-11-18T01:00:30Z").unwrap();
        assert_eq!(start, local_of("2026-11-18T01:01:00Z"));
        assert!(matches!(
            WindowsScheduler::once_local_start("tomorrow"),
            Err(SchedulerError::InvalidConfig(_))
        ));

        let expected = local_of("2026-11-18T01:00:00Z");
        let trigger = SystemTaskTrigger::Once {
            run_at: "2026-11-18T09:00:00+08:00".to_string(),
        };
        let args = WindowsScheduler::trigger_to_schtasks_args(&trigger).unwrap();
        assert_eq!(
            args,
            vec![
                "/SC".to_string(),
                "ONCE".to_string(),
                "/SD".to_string(),
                expected.format("%m/%d/%Y").to_string(),
                "/ST".to_string(),
                expected.format("%H:%M").to_string(),
            ]
        );
        let validation = scheduler().validate_trigger_translation(&trigger);
        assert_eq!(
            validation.native_representation,
            Some(format!(
                "schtasks: /SC ONCE /SD {} /ST {}",
                expected.format("%m/%d/%Y"),
                expected.format("%H:%M")
            ))
        );
    }

    #[test]
    fn cron_month_restriction_is_expressed_exactly_or_refused() {
        let monthly = |months: &str, day: &str| {
            vec![
                "/SC".to_string(),
                "MONTHLY".to_string(),
                "/M".to_string(),
                months.to_string(),
                "/D".to_string(),
                day.to_string(),
                "/ST".to_string(),
                "09:00".to_string(),
            ]
        };
        let convert = |expression: &str| WindowsScheduler::cron_to_schtasks(expression);
        assert_eq!(convert("0 9 15 1 *").unwrap(), monthly("JAN", "15"));
        assert_eq!(
            convert("0 9 15 jan,MAR *").unwrap(),
            monthly("JAN,MAR", "15")
        );
        assert_eq!(
            convert("0 9 1 */3 *").unwrap(),
            monthly("JAN,APR,JUL,OCT", "1")
        );
        assert_eq!(convert("0 9 1 5/3 *").unwrap(), monthly("MAY,AUG,NOV", "1"));
        assert_eq!(convert("0 9 30 3-4 *").unwrap(), monthly("MAR,APR", "30"));
        // Every month named is no restriction at all.
        assert_eq!(
            convert("0 9 1 1-12 *").unwrap(),
            convert("0 9 1 * *").unwrap()
        );

        // Daily-in-January used to equal daily-all-year: a schedule wider
        // than the one asked for. Every such pattern is now refused.
        for expression in [
            "0 9 * 1 *",
            "*/5 * * 1 *",
            "0 * * 6 *",
            "* * * 1 *",
            "0 9 * 1 1",
            "0 9 15 1 1",
            // schtasks refuses a /D that one of the /M months lacks.
            "0 9 31 2 *",
            "0 9 31 1,4 *",
            // Not months at all.
            "0 9 15 99 *",
            "0 9 15 0 *",
            "0 9 15 FOO *",
            "0 9 15 6-3 *",
            "0 9 15 1/0 *",
        ] {
            assert!(
                matches!(convert(expression), Err(SchedulerError::InvalidCron(_))),
                "expected {expression} to be refused, got {:?}",
                convert(expression)
            );
            let validation = scheduler().validate_trigger_translation(&SystemTaskTrigger::Cron {
                expression: expression.to_string(),
                timezone: None,
            });
            assert!(!validation.valid, "{expression} validated");
        }
        // An unrestricted month still converts as before.
        assert_eq!(
            convert("0 9 * * *").unwrap(),
            vec!["/SC", "DAILY", "/ST", "09:00"]
                .into_iter()
                .map(String::from)
                .collect::<Vec<_>>()
        );
        let validation = scheduler().validate_trigger_translation(&SystemTaskTrigger::Cron {
            expression: "0 9 15 1 *".to_string(),
            timezone: None,
        });
        assert!(validation.valid);
        assert!(validation
            .native_representation
            .unwrap()
            .contains("/SC MONTHLY /M JAN /D 15 /ST 09:00"));
    }

    #[test]
    fn update_replaces_in_place_only_for_the_same_task_name() {
        let daily = WindowsScheduler::full_task_name("daily");
        assert_eq!(daily, "\\Cognia_daily");
        assert_eq!(
            WindowsScheduler::plan_update("\\Cognia_daily", &daily),
            UpdatePlan::Replace
        );
        // Task Scheduler names are case-insensitive; a listed id may lack the
        // leading backslash.
        assert_eq!(
            WindowsScheduler::plan_update("Cognia_DAILY", &daily),
            UpdatePlan::Replace
        );
        let weekly = WindowsScheduler::full_task_name("weekly");
        assert_eq!(
            WindowsScheduler::plan_update("\\Cognia_daily", &weekly),
            UpdatePlan::Rename
        );
    }

    #[test]
    fn create_args_are_complete_and_validated_before_anything_runs() {
        let interval = SystemTaskTrigger::Interval { seconds: 600 };
        let args = WindowsScheduler::build_create_args("\\Cognia_x", &command_input("x", interval))
            .unwrap();
        assert_eq!(&args[..3], ["/Create", "/TN", "\\Cognia_x"]);
        assert_eq!(args.last().map(String::as_str), Some("/F"));
        assert!(args.windows(2).any(|w| w == ["/MO", "10"]), "{args:?}");

        // An update builds these first, so a definition schtasks cannot take
        // fails before the existing task is touched.
        let month_restricted = SystemTaskTrigger::Cron {
            expression: "0 9 * 1 *".to_string(),
            timezone: None,
        };
        let month_restricted = command_input("x", month_restricted);
        assert!(matches!(
            WindowsScheduler::build_create_args("\\Cognia_x", &month_restricted),
            Err(SchedulerError::InvalidCron(_))
        ));
        let bad_url = CreateSystemTaskInput {
            action: SystemTaskAction::OpenUrl {
                url: "javascript://x".to_string(),
            },
            ..command_input("x", SystemTaskTrigger::Interval { seconds: 600 })
        };
        assert!(matches!(
            WindowsScheduler::build_create_args("\\Cognia_x", &bad_url),
            Err(SchedulerError::InvalidConfig(_))
        ));
    }
}
