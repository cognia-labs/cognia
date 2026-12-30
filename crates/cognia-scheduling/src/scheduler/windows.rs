//! Windows Task Scheduler implementation
//!
//! Registration and inventory use Task Scheduler COM through one noninteractive PowerShell request.

// cfg(target_os = "windows") is already applied at module level in mod.rs

use async_trait::async_trait;
use chrono::Timelike;
use cognia_core::process_probe::background_command;
use log::warn;
use regex::Regex;
use roxmltree::{Document, Node};
use std::sync::LazyLock;

use super::error::{Result, SchedulerError};
use super::service::{control_output, RegistrationTarget, TASK_PREFIX};
use super::types::{
    derive_trigger_capabilities, validate_open_url, CreateSystemTaskInput, RunLevel,
    SchedulerCapabilities, SystemTask, SystemTaskAction, SystemTaskStatus, SystemTaskTrigger,
    SystemTriggerKind, TaskMetadataState, TaskRunResult, TranslationValidation, TriggerCapability,
};

const TASK_API: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
function Find-OwnedTasks {
    if ($request.id) {
        try {
            $entry = $folder.GetTask($request.id)
        } catch {
            if ($_.Exception.GetBaseException().HResult -in 0x80070002, 0x80070003) { return }
            throw
        }
        if (!$entry -or $entry.Path -ne $request.id) { throw 'Unexpected task identity' }
        return $entry
    }
    foreach ($entry in $folder.GetTasks(1)) {
        if ($entry.Name.Length -gt 'Cognia_'.Length -and
            $entry.Name.StartsWith('Cognia_', [StringComparison]::OrdinalIgnoreCase)) { $entry }
    }
}
function Test-InteractiveOwner($entry) {
    $principal = $entry.Definition.Principal
    if ($principal.LogonType -ne 3) { return $false }
    if ($principal.UserId -eq [Security.Principal.WindowsIdentity]::GetCurrent().Name) { return $true }
    $sid = ([xml]$entry.Xml).Task.Principals.Principal.UserId
    return $sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}
function Get-LogonSid($account) {
    if (!$account -or $account -eq [Security.Principal.WindowsIdentity]::GetCurrent().Name) {
        return [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    }
    if ($account -match '^S-1-\d+(-\d+)+$') { return $account }
    return [Security.Principal.NTAccount]::new($account).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Test-LogonAccount($definition, $expectedSid) {
    if ($definition.Triggers.Count -ne 1) { return $null }
    $trigger = $definition.Triggers.Item(1)
    if ($trigger.Type -ne 9) { return $null }
    if (!$trigger.UserId) { return $false }
    if ($expectedSid) { return (Get-LogonSid $trigger.UserId) -eq $expectedSid }
    return $trigger.UserId -eq [Security.Principal.WindowsIdentity]::GetCurrent().Name -or
        $trigger.UserId -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}
function Get-TriggerEnabled($entry) {
    $definition = $entry.Definition
    if ($definition.Triggers.Count -eq 1 -and $definition.Actions.Count -eq 1) {
        return [bool]$definition.Triggers.Item(1).Enabled
    }
    return $null
}
function Assert-ExpectedTask($entry, $xml, $enabled) {
    if (!$entry -or $entry.Enabled -ne $enabled -or
        ![string]::Equals([string]$entry.Xml, $xml, [StringComparison]::Ordinal)) {
        throw 'system_task_changed'
    }
}
function Get-Target {
    $entry = Find-OwnedTasks
    if ($null -ne $request.expectedXml) {
        Assert-ExpectedTask $entry $request.expectedXml $request.expectedEnabled
    }
    if ($entry -and ($request.operation -eq 'run' -or ($request.operation -eq 'set' -and $request.enabled))) {
        $actions = $entry.Definition.Actions
        if ($actions.Count -ne 1 -or $actions.Item(1).Type -ne 0 -or !(Test-InteractiveOwner $entry)) { throw 'system_task_changed' }
    }
    return $entry
}
function Format-Date($time) {
    if (!$time -or $time.Year -le 1900) { return $null }
    $time.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture)
}
function Register-Definition {
    $inputTask = $request.definition
    $def = $service.NewTask(0)
    $def.RegistrationInfo.Description = [string]$inputTask.title
    $def.RegistrationInfo.Source = [string]$request.source
    $def.Principal.UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $def.Principal.LogonType = 3
    if ($inputTask.admin) { $def.Principal.RunLevel = 1 }
    $def.Settings.Enabled = [bool]$inputTask.enabled
    $command = $def.Actions.Create(0)
    $command.Path = $inputTask.program
    $command.Arguments = $inputTask.arguments
    $plan = $inputTask.schedule
    switch ($plan.kind) {
        'INTERVAL' {
            $trigger = $def.Triggers.Create(1)
            $start = [DateTimeOffset]::FromUnixTimeSeconds([long]$plan.epoch).UtcDateTime
            $trigger.StartBoundary = $start.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
            $trigger.Repetition.Interval = 'PT' + $plan.minutes + 'M'
        }
        'ONCE' {
            $trigger = $def.Triggers.Create(1)
            $trigger.StartBoundary = [DateTimeOffset]::FromUnixTimeSeconds([long]$plan.epoch).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
        }
        'DAILY' {
            $trigger = $def.Triggers.Create(2)
            $trigger.DaysInterval = 1
            if ($plan.minutes) {
                $trigger.Repetition.Interval = 'PT' + $plan.minutes + 'M'
                $trigger.Repetition.Duration = 'PT1439M'
            }
        }
        'WEEKLY' {
            $trigger = $def.Triggers.Create(3)
            $trigger.WeeksInterval = 1
            $trigger.DaysOfWeek = [int]$plan.weekdays
        }
        'MONTHLY' {
            $trigger = $def.Triggers.Create(4)
            $trigger.MonthsOfYear = [int]$plan.months
            $trigger.DaysOfMonth = [int]$plan.days
        }
        'BOOT' {
            $trigger = $def.Triggers.Create(8)
            if ($plan.delay) { $trigger.Delay = 'PT' + $plan.delay + 'S' }
        }
        'LOGON' {
            $trigger = $def.Triggers.Create(9)
            $logonSid = Get-LogonSid $plan.user
            $trigger.UserId = $logonSid
        }
        default { throw 'Unsupported schedule' }
    }
    if ($plan.at) { $trigger.StartBoundary = '2000-01-01T' + $plan.at + ':00' }
    $flags = if ($request.operation -eq 'create') { 2 } else { 4 }
    if (!$inputTask.enabled) { $flags = $flags -bor 8 }
    if ($request.operation -eq 'update') {
        $existing = Find-OwnedTasks
        Assert-ExpectedTask $existing $request.expectedXml $inputTask.enabled
        if (!(Test-InteractiveOwner $existing)) { throw 'system_task_changed' }
        if ((Get-TriggerEnabled $existing) -ne $inputTask.triggerEnabled) { throw 'system_task_changed' }
        $previous = $request.expectedXml
    }
    $trigger.Enabled = [bool]$inputTask.triggerEnabled
    $receipt = $folder.RegisterTaskDefinition($request.id, $def, $flags, $null, $null, 3, $null)
    $xml = [string]$receipt.Xml
    if (!$xml -or !(Test-InteractiveOwner $receipt) -or $receipt.Definition.RegistrationInfo.Source -ne $request.source -or
        $receipt.Enabled -ne $inputTask.enabled -or
        (Get-TriggerEnabled $receipt) -ne $inputTask.triggerEnabled) { throw 'system_task_changed' }
    try {
        $registered = Find-OwnedTasks
        Assert-ExpectedTask $registered $xml $inputTask.enabled
    } catch {
        if ($_.FullyQualifiedErrorId -eq 'system_task_changed') { throw }
        $current = Find-OwnedTasks
        Assert-ExpectedTask $current $xml $inputTask.enabled
        if ($current.Definition.RegistrationInfo.Source -eq $request.source) {
            if ($request.operation -eq 'create') {
                $folder.DeleteTask($current.Name, 0)
                if (Find-OwnedTasks) { throw 'Registration rollback failed' }
            } else {
                $restoreFlags = $flags -bor 0x20
                $restored = $folder.RegisterTask($request.id, $previous, $restoreFlags, $null, $null, 3, $null)
                try {
                    Assert-ExpectedTask $restored $previous $inputTask.enabled
                    $actual = Find-OwnedTasks
                    Assert-ExpectedTask $actual $previous $inputTask.enabled
                    if ((Get-TriggerEnabled $actual) -ne $inputTask.triggerEnabled) { throw 'system_task_changed' }
                } catch {
                    throw 'Registration rollback failed'
                }
            }
        }
        throw 'Registration could not be verified'
    }
    return [PSCustomObject]@{ xml = $xml; logon_matches = Test-LogonAccount $receipt.Definition $logonSid }
}
try {
switch ($request.operation) {
    'probe' {
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        $result = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    'list' {
        $taskHasNotRun = 0x41303
        $logonSid = if ($request.logonUser) { Get-LogonSid $request.logonUser } else { $null }
        $result = @(foreach ($task in (Find-OwnedTasks)) {
            $triggerEnabled = if ($request.id) { Get-TriggerEnabled $task } else { $null }
            $interactiveOwner = if ($request.id) { Test-InteractiveOwner $task } else { $null }
            $lastRun = if ($task.LastTaskResult -eq $taskHasNotRun) { $null } else { Format-Date $task.LastRunTime }
            $definition = $task.Definition
            [PSCustomObject]@{
                id = $task.Path
                enabled = [bool]$task.Enabled
                state = [int]$task.State
                trigger_enabled = $triggerEnabled
                interactive_owner = $interactiveOwner
                logon_matches = Test-LogonAccount $definition $logonSid
                title = $definition.RegistrationInfo.Description
                xml = $task.Xml
                last_run_at = $lastRun
                next_run_at = Format-Date $task.NextRunTime
            }
        })
    }
    'delete' {
        $task = Get-Target
        $result = $null -ne $task
        if ($result) {
            $folder.DeleteTask($task.Name, 0)
            if (Find-OwnedTasks) { throw 'Task remains registered after deletion' }
        }
    }
    'set' {
        $task = Get-Target
        $result = $null
        if ($task) {
            $before = [string]$task.Xml
            $task.Enabled = [bool]$request.enabled
            $current = Find-OwnedTasks
            if (!$current) { throw 'system_task_changed' }
            if ($current.Enabled -ne $request.enabled) { throw 'Task state did not change' }
            $result = @{before=$before; after=[string]$current.Xml}
        }
    }
    'run' {
        $task = Get-Target
        if (!$task) { throw 'Task not found' }
        $instance = $task.Run($null)
        $result = $null -ne $instance
    }
    'create' { $result = Register-Definition }
    'update' { $result = Register-Definition }
    default { throw 'Unknown task operation' }
}
} catch {
    if ($_.FullyQualifiedErrorId -ne 'system_task_changed') { throw }
    $result = @{conflict = $true}
}
[Console]::Write((ConvertTo-Json -InputObject $result -Compress -Depth 5))
"#;

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "UPPERCASE")]
enum WindowsSchedule {
    Interval {
        minutes: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        epoch: Option<i64>,
    },
    Once {
        start: String,
        epoch: i64,
    },
    Daily {
        at: String,
        minutes: Option<u32>,
    },
    Weekly {
        at: String,
        weekdays: u16,
    },
    Monthly {
        at: String,
        months: u16,
        days: u32,
    },
    Boot {
        delay: u64,
    },
    Logon {
        user: Option<String>,
    },
}

#[derive(serde::Deserialize)]
struct Registration {
    xml: String,
    logon_matches: Option<bool>,
}

#[derive(serde::Deserialize)]
struct ToggleReceipt {
    before: String,
    after: String,
}

#[derive(serde::Deserialize)]
struct NativeTask {
    id: String,
    title: Option<String>,
    enabled: bool,
    trigger_enabled: Option<bool>,
    interactive_owner: Option<bool>,
    logon_matches: Option<bool>,
    state: u32,
    xml: String,
    last_run_at: Option<String>,
    next_run_at: Option<String>,
}

fn child<'d, 'i>(parent: Node<'d, 'i>, name: &str) -> Option<Node<'d, 'i>> {
    parent.children().find(|n| n.has_tag_name(name))
}

fn text<'d>(parent: Node<'d, '_>, name: &str) -> Option<&'d str> {
    child(parent, name)?.text()
}

fn only_element<'d, 'i>(parent: Node<'d, 'i>) -> Option<Node<'d, 'i>> {
    let mut nodes = parent.children().filter(Node::is_element);
    let first = nodes.next()?;
    nodes.next().is_none().then_some(first)
}

fn executable<'d, 'i>(root: Node<'d, 'i>) -> Option<Node<'d, 'i>> {
    let exec = if let Some(actions) = child(root, "Actions") {
        only_element(actions)?
    } else if root.has_tag_name("Exec") {
        root
    } else {
        child(root, "Exec")?
    };
    exec.has_tag_name("Exec").then_some(exec)
}

fn matches_action(root: Node<'_, '_>, definition: &serde_json::Value) -> bool {
    executable(root).is_some_and(|exec| {
        text(exec, "Command") == definition["program"].as_str()
            && text(exec, "Arguments").unwrap_or_default() == definition["arguments"]
            && child(exec, "WorkingDirectory").is_none()
    }) && (run_level(root) == RunLevel::Administrator) == definition["admin"]
}

fn run_level(root: Node<'_, '_>) -> RunLevel {
    let level = child(root, "Principals")
        .and_then(only_element)
        .and_then(|p| text(p, "RunLevel"));
    if level == Some("HighestAvailable") {
        RunLevel::Administrator
    } else {
        RunLevel::User
    }
}

fn matches_registration(
    xml: &str,
    source: &str,
    definition: &serde_json::Value,
    logon_matches: Option<bool>,
) -> bool {
    let Ok(doc) = Document::parse(xml) else {
        return false;
    };
    let root = doc.root_element();
    if child(root, "RegistrationInfo").and_then(|info| text(info, "Source")) != Some(source)
        || !matches_action(root, definition)
    {
        return false;
    }
    if let Some(calendar) =
        child(root, "Triggers").and_then(|items| child(items, "CalendarTrigger"))
    {
        if !text(calendar, "StartBoundary").is_some_and(|start| start.starts_with("2000-01-01T")) {
            return false;
        }
    }
    let Some(trigger) = WindowsScheduler::trigger(root) else {
        return false;
    };
    if matches!(trigger, SystemTaskTrigger::OnLogon { .. }) {
        return definition["schedule"]["kind"] == "LOGON" && logon_matches == Some(true);
    }
    let schedule = WindowsScheduler::translate_trigger(&trigger)
        .ok()
        .and_then(|plan| serde_json::to_value(plan).ok());
    schedule.as_ref() == Some(&definition["schedule"])
}

impl NativeTask {
    fn definition(&self) -> super::service::RegistrationDefinition {
        super::service::RegistrationDefinition::new(
            self.status(),
            WindowsScheduler::definition_digest(&self.xml),
        )
    }

    fn matches_request(&self, source: &str, definition: &serde_json::Value) -> bool {
        self.interactive_owner == Some(true)
            && self.enabled == definition["enabled"]
            && self.trigger_enabled == definition["triggerEnabled"].as_bool()
            && self.title.as_deref() == definition["title"].as_str()
            && matches_registration(&self.xml, source, definition, self.logon_matches)
    }

    fn status(&self) -> SystemTaskStatus {
        if !self.enabled || self.state == 1 {
            return SystemTaskStatus::Disabled;
        }
        match self.state {
            2 | 4 => SystemTaskStatus::Running,
            3 => SystemTaskStatus::Enabled,
            _ => SystemTaskStatus::Unknown,
        }
    }
}

type TaskApi = std::sync::Arc<dyn Fn(serde_json::Value) -> Result<serde_json::Value> + Send + Sync>;

#[derive(Clone)]
pub struct WindowsScheduler {
    available: bool,
    elevated: bool,
    api: TaskApi,
    definitions:
        std::sync::Arc<parking_lot::Mutex<std::collections::HashMap<String, (String, SystemTask)>>>,
}

impl WindowsScheduler {
    pub fn new() -> Self {
        let probe = Self::invoke_os(serde_json::json!({"operation":"probe"}));
        Self {
            available: probe.is_ok(),
            elevated: matches!(probe, Ok(serde_json::Value::Bool(true))),
            api: std::sync::Arc::new(Self::invoke_os),
            definitions: Default::default(),
        }
    }

    fn invoke_os(request: serde_json::Value) -> Result<serde_json::Value> {
        Self::invoke_script(background_command("powershell.exe"), TASK_API, request)
    }

    fn invoke_script(
        mut command: std::process::Command,
        script: &str,
        request: serde_json::Value,
    ) -> Result<serde_json::Value> {
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ]);
        let output = control_output(command, Some(request.to_string().as_bytes()))?;
        if !output.status.success() {
            return Err(SchedulerError::Platform(format!(
                "Task Scheduler request failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )));
        }
        serde_json::from_slice(&output.stdout)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))
    }

    fn invoke<T: serde::de::DeserializeOwned>(&self, request: serde_json::Value) -> Result<T> {
        if !self.available {
            return Err(SchedulerError::NotAvailable(
                "Task Scheduler not available".into(),
            ));
        }
        let result = (self.api)(request)?;
        if result.get("conflict").and_then(serde_json::Value::as_bool) == Some(true) {
            return Err(SchedulerError::TaskChanged);
        }
        serde_json::from_value(result).map_err(|e| SchedulerError::Serialization(e.to_string()))
    }

    fn registration_id(id: &str) -> Result<String> {
        let name = id.strip_prefix('\\').unwrap_or(id);
        if name.contains(['\\', '/'])
            || name.len() <= TASK_PREFIX.len()
            || !name.as_bytes()[..TASK_PREFIX.len()].eq_ignore_ascii_case(TASK_PREFIX.as_bytes())
        {
            return Err(SchedulerError::InvalidConfig(
                "Unknown Windows task identifier".into(),
            ));
        }
        Ok(format!("\\{name}"))
    }

    fn translate_trigger(trigger: &SystemTaskTrigger) -> Result<WindowsSchedule> {
        match trigger {
            SystemTaskTrigger::Cron {
                expression,
                timezone,
            } => {
                super::service::require_local_timezone(timezone.as_deref())?;
                Self::translate_cron(expression)
            }
            SystemTaskTrigger::Interval { seconds, start_at } => {
                if *seconds == 0 || seconds % 60 != 0 || seconds / 60 > 44640 {
                    return Err(SchedulerError::InvalidConfig(
                        "Windows interval must be 1 to 44640 whole minutes".into(),
                    ));
                }
                Ok(WindowsSchedule::Interval {
                    minutes: seconds / 60,
                    epoch: start_at
                        .map(|dt| dt.timestamp() + i64::from(dt.timestamp_subsec_nanos() != 0)),
                })
            }
            SystemTaskTrigger::Once { run_at } => {
                let dt = chrono::DateTime::parse_from_rfc3339(run_at)
                    .map_err(|e| SchedulerError::InvalidConfig(e.to_string()))?;
                let epoch = dt.timestamp() + i64::from(dt.timestamp_subsec_nanos() != 0);
                let start = chrono::DateTime::from_timestamp(epoch, 0).ok_or_else(|| {
                    SchedulerError::InvalidConfig("Date outside the Task Scheduler range".into())
                })?;
                Ok(WindowsSchedule::Once {
                    start: start.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                    epoch,
                })
            }
            SystemTaskTrigger::OnBoot { delay_seconds } => Ok(WindowsSchedule::Boot {
                delay: *delay_seconds,
            }),
            SystemTaskTrigger::OnLogon { user } => {
                Ok(WindowsSchedule::Logon { user: user.clone() })
            }
            SystemTaskTrigger::OnEvent { .. } => Err(SchedulerError::InvalidConfig(
                "Event triggers are unsupported on Windows".into(),
            )),
        }
    }

    fn prepare_definition(input: &mut CreateSystemTaskInput) -> Result<serde_json::Value> {
        let mut schedule = Self::translate_trigger(&input.trigger)?;
        if let WindowsSchedule::Interval { minutes, epoch } = &mut schedule {
            epoch.get_or_insert_with(|| {
                let now = chrono::Utc::now();
                now.timestamp()
                    + (*minutes * 60) as i64
                    + i64::from(now.timestamp_subsec_nanos() != 0)
            });
        }
        let (program, arguments) = Self::build_action_command(&input.action)?;
        let arguments = if matches!(input.action, SystemTaskAction::LaunchApp { .. }) {
            Self::encode_arguments(&arguments)?
        } else {
            arguments.join(" ")
        };
        match (&schedule, &mut input.trigger) {
            (
                WindowsSchedule::Interval {
                    epoch: Some(epoch), ..
                },
                SystemTaskTrigger::Interval { start_at, .. },
            ) => {
                *start_at = Some(chrono::DateTime::from_timestamp(*epoch, 0).ok_or_else(|| {
                    SchedulerError::InvalidConfig("Date outside the Task Scheduler range".into())
                })?);
            }
            (WindowsSchedule::Once { start, .. }, SystemTaskTrigger::Once { run_at }) => {
                run_at.clone_from(start)
            }
            _ => {}
        }
        Ok(serde_json::json!({
            "title":input.name,
            "schedule":schedule,
            "program":program,
            "arguments":arguments,
            "admin":input.run_level==RunLevel::Administrator,
            "enabled":input.enabled.unwrap_or(true),
        }))
    }

    fn register(
        &self,
        id: &str,
        mut input: CreateSystemTaskInput,
        previous: Option<&NativeTask>,
    ) -> Result<SystemTask> {
        let operation = if previous.is_none() {
            "create"
        } else {
            "update"
        };
        let mut definition = Self::prepare_definition(&mut input)?;
        let trigger_enabled = match previous {
            None => true,
            Some(row) => row.trigger_enabled.ok_or_else(|| {
                SchedulerError::InvalidConfig(
                    "Editing a Windows task requires exactly one trigger and one action".into(),
                )
            })?,
        };
        definition["triggerEnabled"] = trigger_enabled.into();
        let source = format!("Cognia:{}", uuid::Uuid::new_v4());
        let receipt = self.invoke::<Registration>(serde_json::json!({
            "id":id, "operation":operation, "definition":definition, "source":source,
            "expectedXml":previous.map(|row|&row.xml),
        }));
        self.definitions.lock().remove(id);
        let xml = match receipt {
            Err(SchedulerError::TaskChanged) => return Err(SchedulerError::TaskChanged),
            Ok(result) => {
                if !matches_registration(&result.xml, &source, &definition, result.logon_matches) {
                    return Err(SchedulerError::TaskChanged);
                }
                result.xml
            }
            Err(error) => {
                // A reply can be lost after COM commits the change.
                self.native_rows(Some(id), definition["schedule"]["user"].as_str())
                    .map_err(|_|SchedulerError::Platform(
                        format!("Registration outcome unknown for {id}: unable to read the task after {operation}")
                    ))?
                    .pop()
                    .filter(|row| row.matches_request(&source, &definition))
                    .map(|row| row.xml)
                    .ok_or(error)?
            }
        };
        let mut task = super::task_from_input(id, input);
        task.native_definition = Some(Self::definition_digest(&xml));
        task.requires_admin = Self::requires_elevation(&task);
        Ok(task)
    }

    fn definition_digest(xml: &str) -> [u8; 32] {
        use super::service::native_definition;
        let Some((prefix, settings)) = xml.split_once("<Settings>") else {
            return native_definition(&[xml.as_bytes()]);
        };
        let Some((settings, suffix)) = settings.split_once("</Settings>") else {
            return native_definition(&[xml.as_bytes()]);
        };
        static ENABLED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\s*<Enabled>\s*(?:true|false|0|1)\s*</Enabled>")
                .expect("Task Scheduler enabled field")
        });
        let filtered = ENABLED.replace(settings, "");
        native_definition(&[prefix.as_bytes(), filtered.as_bytes(), suffix.as_bytes()])
    }

    const MONTHS: [&'static str; 12] = [
        "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
    ];

    /// The months a cron month field names, as schtasks `/M` values, or
    /// `None` when it names every month.
    ///
    /// Accepts numbers 1-12 and JAN-DEC, as single values, `a-b` ranges,
    /// comma lists and `/n` steps. Anything else is rejected rather than
    /// widened: a month restriction that is dropped runs the task in months
    /// the user excluded (ADR-0079: unsupported cron is rejected, never
    /// approximated).
    fn parse_month_field(field: &str) -> Result<Option<Vec<&'static str>>> {
        let month = |token: &str| -> Result<u32> {
            if let Some(index) = Self::MONTHS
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
            Self::MONTHS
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

    fn translate_cron(expression: &str) -> Result<WindowsSchedule> {
        let parts: Vec<_> = expression.split_whitespace().collect();
        let [minute, hour, dom, month, dow] = parts.as_slice() else {
            return Err(SchedulerError::InvalidCron("Expected five fields".into()));
        };
        let months = Self::parse_month_field(month)?;
        let unsupported = || {
            SchedulerError::InvalidCron(format!("Unsupported Windows cron pattern: {expression}"))
        };
        if months.is_some() && (*dom == "*" || *dow != "*") {
            return Err(unsupported());
        }
        if *hour == "*" && *dom == "*" && *dow == "*" {
            let (at, step) = if *minute == "*" {
                ("00:00".to_string(), 1)
            } else if minute.starts_with("*/") {
                let interval = Self::parse_minute_interval(minute)?;
                if 60 % interval != 0 {
                    return Err(SchedulerError::InvalidCron(
                        "Windows cannot preserve this cron step's hourly phase".into(),
                    ));
                }
                ("00:00".into(), interval)
            } else {
                (format!("00:{:02}", Self::parse_minute(minute)?), 60)
            };
            return Ok(WindowsSchedule::Daily {
                at,
                minutes: Some(step),
            });
        }
        let at = format!(
            "{:02}:{:02}",
            Self::parse_hour(hour)?,
            Self::parse_minute(minute)?
        );
        match (*dom, *dow) {
            ("*", "*") => Ok(WindowsSchedule::Daily { at, minutes: None }),
            ("*", days) => {
                let weekdays = crate::timing::system_weekdays(days)
                    .map_err(SchedulerError::InvalidCron)?
                    .into_iter()
                    .fold(0u16, |mask, day| mask | (1 << day));
                Ok(WindowsSchedule::Weekly { at, weekdays })
            }
            (day, "*") => {
                let days = day.split(',').try_fold(0u32, |mask, value| {
                    Self::parse_day_of_month(value).map(|day| mask | (1 << (day - 1)))
                })?;
                let months = if let Some(selected) = months {
                    if selected
                        .iter()
                        .any(|name| days >> Self::month_length(name) != 0)
                    {
                        return Err(unsupported());
                    }
                    Self::MONTHS
                        .iter()
                        .enumerate()
                        .filter(|(_, name)| selected.contains(name))
                        .fold(0, |mask, (i, _)| mask | (1 << i))
                } else {
                    0xfff
                };
                Ok(WindowsSchedule::Monthly { at, months, days })
            }
            _ => Err(unsupported()),
        }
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
            SystemTaskAction::ExecuteScript { .. } => Err(SchedulerError::NotAvailable(
                super::types::SCRIPT_UNAVAILABLE.into(),
            )),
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

    fn encode_arguments(args: &[String]) -> Result<String> {
        let mut encoded = String::new();
        for (index, arg) in args.iter().enumerate() {
            if arg.contains('\0') {
                return Err(SchedulerError::InvalidConfig(
                    "Windows arguments cannot contain NUL".into(),
                ));
            }
            if index > 0 {
                encoded.push(' ');
            }
            if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
                encoded.push_str(arg);
                continue;
            }
            encoded.push('"');
            let mut slashes = 0;
            for ch in arg.chars() {
                if ch == '\\' {
                    slashes += 1;
                    continue;
                }
                let count = if ch == '"' { slashes * 2 + 1 } else { slashes };
                encoded.extend(std::iter::repeat_n('\\', count));
                encoded.push(ch);
                slashes = 0;
            }
            encoded.extend(std::iter::repeat_n('\\', slashes * 2));
            encoded.push('"');
        }
        Ok(encoded)
    }

    fn decode_arguments(text: &str) -> Option<Vec<String>> {
        let mut chars = text.chars().peekable();
        let mut args = Vec::new();
        loop {
            while chars.next_if(|ch| matches!(ch, ' ' | '\t')).is_some() {}
            if chars.peek().is_none() {
                return Some(args);
            }
            let mut arg = String::new();
            let mut quoted = false;
            loop {
                let mut slashes = 0;
                while chars.next_if_eq(&'\\').is_some() {
                    slashes += 1;
                }
                let ch = chars.next();
                if ch == Some('"') {
                    arg.extend(std::iter::repeat_n('\\', slashes / 2));
                    if slashes % 2 == 1 || (quoted && chars.next_if_eq(&'"').is_some()) {
                        arg.push('"');
                    } else {
                        quoted = !quoted;
                    }
                    continue;
                }
                arg.extend(std::iter::repeat_n('\\', slashes));
                match ch {
                    None if quoted => return None,
                    None => break,
                    Some(' ' | '\t') if !quoted => break,
                    Some(ch) => arg.push(ch),
                }
            }
            args.push(arg);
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

    fn parse_iso8601_interval_seconds(value: &str) -> Option<u64> {
        static DURATION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^P(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)S)?)?$")
                .expect("Task Scheduler duration expression")
        });
        let value = value.trim();
        let parts = DURATION.captures(value)?;
        let mut total = 0_u64;
        for (index, multiplier) in [86400, 3600, 60, 1].into_iter().enumerate() {
            if let Some(part) = parts.get(index + 1) {
                let n = part.as_str().parse::<u64>().ok()?;
                total = total.checked_add(n.checked_mul(multiplier)?)?;
            }
        }
        (total > 0 && !value.ends_with('T')).then_some(total)
    }

    fn calendar_field(
        field: Node<'_, '_>,
        parse: impl Fn(Node<'_, '_>) -> Option<usize>,
    ) -> Option<String> {
        let values = field
            .children()
            .filter(Node::is_element)
            .map(parse)
            .collect::<Option<std::collections::BTreeSet<_>>>()?;
        (!values.is_empty()).then(|| {
            values
                .iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join(",")
        })
    }

    fn calendar_names(field: Node<'_, '_>, names: &[&str], first: usize) -> Option<String> {
        Self::calendar_field(field, |item| {
            names
                .iter()
                .position(|name| item.has_tag_name(*name))
                .map(|index| index + first)
        })
    }

    fn calendar_expression(calendar: Node<'_, '_>, hour: u32, minute: u32) -> Option<String> {
        if calendar
            .children()
            .filter(|node| node.is_element() && node.tag_name().name().starts_with("ScheduleBy"))
            .count()
            != 1
        {
            return None;
        }
        if let Some(daily) = child(calendar, "ScheduleByDay") {
            if text(daily, "DaysInterval")?.parse::<u32>().ok()? != 1 {
                return None;
            }
            if let Some(repeated) = child(calendar, "Repetition") {
                let seconds = Self::parse_iso8601_interval_seconds(text(repeated, "Interval")?)?;
                let duration = Self::parse_iso8601_interval_seconds(text(repeated, "Duration")?)?;
                if hour != 0 || duration != 1439 * 60 || seconds % 60 != 0 || 3600 % seconds != 0 {
                    return None;
                }
                return match (seconds / 60, minute) {
                    (60, min) => Some(format!("{min} * * * *")),
                    (1, 0) => Some("* * * * *".into()),
                    (step, 0) => Some(format!("*/{step} * * * *")),
                    _ => None,
                };
            }
            return Some(format!("{minute} {hour} * * *"));
        }
        if child(calendar, "Repetition").is_some() {
            return None;
        }
        if let Some(weekly) = child(calendar, "ScheduleByWeek") {
            if text(weekly, "WeeksInterval")?.parse::<u32>().ok()? != 1 {
                return None;
            }
            let weekdays = Self::calendar_names(
                child(weekly, "DaysOfWeek")?,
                &[
                    "Sunday",
                    "Monday",
                    "Tuesday",
                    "Wednesday",
                    "Thursday",
                    "Friday",
                    "Saturday",
                ],
                0,
            )?;
            return Some(format!("{minute} {hour} * * {weekdays}"));
        }
        let monthly = child(calendar, "ScheduleByMonth")?;
        let days = Self::calendar_field(child(monthly, "DaysOfMonth")?, |day| {
            if !day.has_tag_name("Day") {
                return None;
            }
            Self::parse_day_of_month(day.text()?.trim())
                .ok()
                .map(|n| n as usize)
        })?;
        let months = Self::calendar_names(
            child(monthly, "Months")?,
            &[
                "January",
                "February",
                "March",
                "April",
                "May",
                "June",
                "July",
                "August",
                "September",
                "October",
                "November",
                "December",
            ],
            1,
        )?;
        Some(format!("{minute} {hour} {days} {months} *"))
    }

    fn parse_trigger_from_xml(xml: &str) -> Option<SystemTaskTrigger> {
        let document = Document::parse(xml).ok()?;
        Self::trigger(document.root_element())
    }

    fn trigger(root: Node<'_, '_>) -> Option<SystemTaskTrigger> {
        let trigger = if let Some(triggers) = child(root, "Triggers") {
            only_element(triggers)?
        } else if root.has_tag_name("Task") {
            root.children()
                .find(|node| node.is_element() && node.tag_name().name().ends_with("Trigger"))?
        } else {
            root
        };
        if child(trigger, "EndBoundary").is_some() || child(trigger, "RandomDelay").is_some() {
            return None;
        }
        let repetition = child(trigger, "Repetition");
        if repetition
            .is_some_and(|repeat| matches!(text(repeat, "StopAtDurationEnd"), Some("true" | "1")))
        {
            return None;
        }
        match trigger.tag_name().name() {
            "BootTrigger" if repetition.is_none() && child(trigger, "StartBoundary").is_none() => {
                let delay_seconds = match text(trigger, "Delay") {
                    Some(duration) => Self::parse_iso8601_interval_seconds(duration)?,
                    None => 0,
                };
                return Some(SystemTaskTrigger::OnBoot { delay_seconds });
            }
            "LogonTrigger"
                if repetition.is_none()
                    && child(trigger, "Delay").is_none()
                    && child(trigger, "StartBoundary").is_none() =>
            {
                return Some(SystemTaskTrigger::OnLogon {
                    user: Some(
                        text(trigger, "UserId")
                            .filter(|u| !u.trim().is_empty())?
                            .to_owned(),
                    ),
                });
            }
            "TimeTrigger" => {
                let boundary = text(trigger, "StartBoundary")?;
                let start = super::service::parse_datetime(boundary)?;
                if let Some(repeated) = repetition {
                    if child(repeated, "Duration").is_some() {
                        return None;
                    }
                    let seconds =
                        Self::parse_iso8601_interval_seconds(text(repeated, "Interval")?)?;
                    return Some(SystemTaskTrigger::Interval {
                        seconds,
                        start_at: Some(start),
                    });
                }
                return Some(SystemTaskTrigger::Once {
                    run_at: boundary.into(),
                });
            }
            "CalendarTrigger" => {}
            _ => return None,
        }
        let calendar = trigger;
        let boundary = text(calendar, "StartBoundary")?;
        let (start, timezone) = if let Ok(zoned) = chrono::DateTime::parse_from_rfc3339(boundary) {
            if zoned.date_naive() != zoned.naive_utc().date()
                && child(calendar, "ScheduleByDay").is_none()
            {
                return None;
            }
            (zoned.naive_utc(), Some("UTC".to_owned()))
        } else {
            (
                chrono::NaiveDateTime::parse_from_str(boundary, "%Y-%m-%dT%H:%M:%S%.f").ok()?,
                None,
            )
        };
        let now = if timezone.is_some() {
            chrono::Utc::now().naive_utc()
        } else {
            chrono::Local::now().naive_local()
        };
        if start > now || start.second() != 0 || start.nanosecond() != 0 {
            return None;
        }
        Some(SystemTaskTrigger::Cron {
            expression: Self::calendar_expression(calendar, start.hour(), start.minute())?,
            timezone,
        })
    }

    #[cfg(test)]
    fn parse_action_from_xml(xml: &str) -> Option<SystemTaskAction> {
        let document = Document::parse(xml).ok()?;
        Self::action(document.root_element())
    }

    fn action(root: Node<'_, '_>) -> Option<SystemTaskAction> {
        let exec = executable(root)?;
        let command = text(exec, "Command")?.to_owned();
        let arguments = text(exec, "Arguments").unwrap_or_default().to_owned();
        let working_dir = text(exec, "WorkingDirectory").map(str::to_owned);
        if command.to_ascii_lowercase().ends_with("powershell.exe") {
            if let Some(encoded) =
                arguments.strip_prefix("-NoProfile -NonInteractive -EncodedCommand ")
            {
                let bytes = base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    encoded.trim(),
                )
                .ok()?;
                let (pairs, remainder) = bytes.as_chunks::<2>();
                if !remainder.is_empty() {
                    return None;
                }
                let words = pairs
                    .iter()
                    .copied()
                    .map(u16::from_le_bytes)
                    .collect::<Vec<_>>();
                let script = String::from_utf16(&words).ok()?;
                // Decode only the literal grammar emitted by powershell_action.
                // Reconstruct metadata without evaluating any PowerShell text.
                let mut rest = script.strip_prefix("$ErrorActionPreference='Stop'; ")?;
                static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
                    Regex::new(r"^'((?:''|[^'])*)'").expect("Task Scheduler argument expression")
                });
                let parse = |input: &str| {
                    let value = QUOTED.captures(input)?;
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

        let args = Self::decode_arguments(&arguments)?;
        Some(SystemTaskAction::RunCommand {
            command,
            args,
            working_dir,
            env: std::collections::HashMap::new(),
        })
    }

    fn requires_elevation(task: &SystemTask) -> bool {
        matches!(task.trigger, SystemTaskTrigger::OnBoot { .. }) || task.check_requires_admin()
    }

    fn enrich_from_xml(mut task: SystemTask, xml: &str) -> SystemTask {
        let doc = Document::parse(xml).ok();
        let root = doc.as_ref().map(Document::root_element);
        let trigger = root.and_then(Self::trigger);
        let action = root.and_then(Self::action);
        if let Some(root) = root {
            task.run_level = run_level(root);
        }
        task.metadata_state = if trigger.is_some() && action.is_some() {
            TaskMetadataState::Full
        } else {
            TaskMetadataState::Degraded
        };
        if let Some(trigger) = trigger {
            task.trigger = trigger;
        }
        if let Some(action) = action {
            task.action = action;
        }
        task.requires_admin = Self::requires_elevation(&task);
        task
    }

    fn native_rows(&self, id: Option<&str>, logon_user: Option<&str>) -> Result<Vec<NativeTask>> {
        let id = id.map(Self::registration_id).transpose()?;
        let mut rows: Vec<NativeTask> =
            self.invoke(serde_json::json!({"operation":"list","id":id,"logonUser":logon_user}))?;
        let count = rows.len();
        for row in &mut rows {
            row.id = Self::registration_id(&row.id)?;
            if id
                .as_deref()
                .is_some_and(|requested| count != 1 || !row.id.eq_ignore_ascii_case(requested))
            {
                return Err(SchedulerError::Platform(
                    "Unexpected task in the scheduler response".into(),
                ));
            }
        }
        Ok(rows)
    }

    fn query(&self, id: Option<&str>) -> Result<Vec<SystemTask>> {
        let rows = self.native_rows(id, None)?;
        let mut definitions = self.definitions.lock();
        let mut tasks = Vec::with_capacity(rows.len());
        for row in rows {
            let status = row.status();
            let name = row.id;
            let mut task = if let Some((_, task)) =
                definitions.get(&name).filter(|(xml, _)| xml == &row.xml)
            {
                task.clone()
            } else {
                let base = SystemTask {
                    id: name.clone(),
                    name: row
                        .title
                        .filter(|name| !name.is_empty())
                        .unwrap_or_else(|| {
                            name.trim_start_matches('\\')
                                .trim_start_matches(TASK_PREFIX)
                                .into()
                        }),
                    description: None,
                    trigger: SystemTaskTrigger::Interval {
                        seconds: 0,
                        start_at: None,
                    },
                    action: SystemTaskAction::RunCommand {
                        command: String::new(),
                        args: vec![],
                        working_dir: None,
                        env: Default::default(),
                    },
                    run_level: RunLevel::User,
                    status: SystemTaskStatus::Unknown,
                    requires_admin: false,
                    tags: vec![],
                    created_at: None,
                    updated_at: None,
                    last_run_at: None,
                    next_run_at: None,
                    last_result: None,
                    metadata_state: TaskMetadataState::Degraded,
                    registration_revision: None,
                    registration_identity: None,
                    native_definition: Some(Self::definition_digest(&row.xml)),
                };
                let mut task = Self::enrich_from_xml(base, &row.xml);
                if row.logon_matches == Some(true) {
                    if let SystemTaskTrigger::OnLogon { user } = &mut task.trigger {
                        *user = None;
                    }
                }
                definitions.insert(name, (row.xml, task.clone()));
                task
            };
            task.status = status;
            task.last_run_at = row.last_run_at;
            task.next_run_at = row.next_run_at;
            tasks.push(task);
        }
        if id.is_none() {
            let ids: std::collections::HashSet<_> =
                tasks.iter().map(|task| task.id.as_str()).collect();
            definitions.retain(|id, _| ids.contains(id.as_str()));
        }
        tasks.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        Ok(tasks)
    }

    fn read_target(&self, target: &RegistrationTarget) -> Result<NativeTask> {
        let row = self
            .native_rows(Some(&target.id), None)?
            .pop()
            .ok_or_else(|| SchedulerError::TaskNotFound(target.id.clone()))?;
        target.verify(row.definition())?;
        Ok(row)
    }

    fn control_request<T: serde::de::DeserializeOwned>(
        &self,
        target: &RegistrationTarget,
        operation: &str,
        enabled: Option<bool>,
    ) -> Result<T> {
        let mut request = serde_json::json!({"operation":operation, "id":Self::registration_id(&target.id)?, "enabled":enabled});
        let activates = operation == "run" || enabled == Some(true);
        if activates || target.is_reviewed() {
            let row = self.read_target(target)?;
            if activates {
                let doc = Document::parse(&row.xml)
                    .map_err(|e| SchedulerError::InvalidConfig(e.to_string()))?;
                let root = doc.root_element();
                if enabled == Some(true)
                    && child(root, "Triggers").is_some()
                    && Self::trigger(root).is_none()
                {
                    return Err(SchedulerError::InvalidConfig(
                        "This Windows task has unsupported trigger settings".into(),
                    ));
                }
                let action = Self::action(root).ok_or_else(|| {
                    SchedulerError::InvalidConfig(
                        "Task activation requires one recognizable executable action".into(),
                    )
                })?;
                super::service::NativeScheduler::capabilities(self).check_action(&action)?;
            }
            request["expectedXml"] = row.xml.into();
            request["expectedEnabled"] = row.enabled.into();
        }
        self.invoke(request)
    }
}

impl Default for WindowsScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl super::service::NativeScheduler for WindowsScheduler {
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
            supported_actions: super::types::native_action_kinds(),
            max_tasks: 0, // Unlimited
        }
    }

    fn is_available(&self) -> bool {
        self.available
    }

    fn create_task(&self, input: CreateSystemTaskInput) -> Result<SystemTask> {
        self.register(
            &format!("\\{}", super::service::new_task_name()),
            input,
            None,
        )
    }

    fn update_task(
        &self,
        target: &RegistrationTarget,
        mut input: CreateSystemTaskInput,
    ) -> Result<SystemTask> {
        let task = self.read_target(target)?;
        let previous = Self::parse_trigger_from_xml(&task.xml).ok_or_else(|| {
            SchedulerError::InvalidConfig(
                "Editing this Windows task would discard unsupported trigger settings".into(),
            )
        })?;
        input.trigger.preserve_interval_start(&previous);
        input.enabled = Some(match task.status() {
            SystemTaskStatus::Enabled | SystemTaskStatus::Running => true,
            SystemTaskStatus::Disabled => false,
            _ => {
                return Err(SchedulerError::Platform(
                    "Cannot determine whether the task is enabled".into(),
                ))
            }
        });
        self.register(&task.id, input, Some(&task))
    }

    fn delete_task(&self, target: &RegistrationTarget) -> Result<bool> {
        let id = Self::registration_id(&target.id)?;
        let removed = self.control_request(target, "delete", None)?;
        self.definitions.lock().remove(&id);
        Ok(removed)
    }

    fn get_task(&self, id: &str) -> Result<Option<SystemTask>> {
        Ok(self.query(Some(id))?.pop())
    }

    fn definition_revision(&self, id: &str) -> Result<super::service::RegistrationDefinition> {
        let row = self
            .native_rows(Some(id), None)?
            .pop()
            .ok_or_else(|| SchedulerError::TaskNotFound(id.into()))?;
        Ok(row.definition())
    }

    fn list_tasks(&self) -> Result<Vec<SystemTask>> {
        self.query(None)
    }

    fn set_task_enabled(&self, target: &RegistrationTarget, enabled: bool) -> Result<bool> {
        let receipt =
            match self.control_request::<Option<ToggleReceipt>>(target, "set", Some(enabled)) {
                Ok(Some(receipt)) => receipt,
                Ok(None) => return Ok(false),
                Err(SchedulerError::TaskNotFound(_)) if !target.is_reviewed() => return Ok(false),
                Err(error) => return Err(error),
            };
        if Self::definition_digest(&receipt.before) != Self::definition_digest(&receipt.after) {
            return Err(SchedulerError::TaskChanged);
        }
        Ok(true)
    }

    async fn start_task_now(
        &self,
        target: RegistrationTarget,
    ) -> Result<super::service::TaskLaunch> {
        let start = std::time::Instant::now();
        let scheduler = self.clone();
        let launched: bool =
            super::service::blocking(move || scheduler.control_request(&target, "run", None))
                .await?;
        Ok(super::service::TaskLaunch::Report(TaskRunResult {
            success: launched,
            exit_code: None,
            stdout: None,
            stderr: None,
            error: (!launched).then(|| "Task Scheduler did not return a running instance".into()),
            duration_ms: Some(start.elapsed().as_millis() as u64),
        }))
    }

    fn requires_admin(&self, task: &SystemTask) -> bool {
        Self::requires_elevation(task)
    }

    fn request_elevation(&self) -> Result<bool> {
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
            SystemTriggerKind::Cron => (true, false, vec![], vec!["Local Task Scheduler calendar. A month restriction requires a fixed day of month.".to_string()]),
            SystemTriggerKind::Interval => (true, false, vec![], vec!["Whole minutes from one minute through 31 days.".to_string()]),
            SystemTriggerKind::Once => (true, false, vec![], vec![]),
            SystemTriggerKind::OnBoot => (true, true, vec![], vec!["Uses a boot trigger. Requires administrator privileges.".to_string()]),
            SystemTriggerKind::OnLogon => (true, false, vec![], vec!["Uses a logon trigger. Runs when the specified user logs in.".to_string()]),
            SystemTriggerKind::OnEvent => (false, false, vec!["Event triggers are not supported on Windows.".to_string()], vec![]),
        }
        })
    }

    fn validate_trigger_translation(&self, trigger: &SystemTaskTrigger) -> TranslationValidation {
        match Self::translate_trigger(trigger) {
            Ok(schedule) => TranslationValidation {
                valid: true,
                errors: Vec::new(),
                warnings: super::service::boundary_rounding_warnings(trigger, 1),
                native_representation: Some(format!(
                    "Task Scheduler: {}",
                    serde_json::json!(schedule)
                )),
            },
            Err(error) => TranslationValidation {
                valid: false,
                errors: vec![error.to_string()],
                warnings: Vec::new(),
                native_representation: None,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::service::generate_task_name;
    use crate::scheduler::SystemScheduler;
    use serde_json::json;

    #[test]
    fn native_script_registration_never_places_code_in_process_arguments() {
        let input = crate::scheduler::tests::risky_script_input("legacy");
        assert!(matches!(
            WindowsScheduler::build_action_command(&input.action),
            Err(SchedulerError::NotAvailable(_))
        ));
    }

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
    fn cron_local_only_translation_rejects_foreign_timezone() {
        let trigger = SystemTaskTrigger::Cron {
            expression: "0 9 * * *".into(),
            timezone: Some("Bad/Zone".into()),
        };
        assert!(!scheduler().validate_trigger_translation(&trigger).valid);
        assert!(WindowsScheduler::translate_trigger(&trigger).is_err());
    }

    #[test]
    fn app_weekday_fields_agree_with_task_scheduler() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../test-fixtures/scheduler/cron-dialect.json"
        ))
        .unwrap();
        for case in vectors["systemWeekdays"].as_array().unwrap() {
            let field = case["field"].as_str().unwrap();
            let days = case["days"]
                .as_array()
                .unwrap()
                .iter()
                .fold(0u16, |mask, day| mask | (1u16 << day.as_u64().unwrap()));
            let schedule = WindowsScheduler::translate_cron(&format!("0 9 * * {field}")).unwrap();
            assert_eq!(
                schedule,
                WindowsSchedule::Weekly {
                    at: "09:00".into(),
                    weekdays: days
                },
                "{field}"
            );
        }
    }

    #[test]
    fn t091_calendar_limited_to_a_future_date_or_hard_stop_is_not_an_unbounded_cron() {
        let daily = calendar_xml("<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>");
        let future = daily.replace("2000-01-01", "2199-01-01");
        let hard_stop = daily.replace("09:30:00","00:30:00")
            .replace("<ScheduleByDay>","<Repetition><Interval>PT1H</Interval><Duration>PT23H59M</Duration><StopAtDurationEnd>true</StopAtDurationEnd></Repetition><ScheduleByDay>");
        for xml in [future, hard_stop] {
            assert!(WindowsScheduler::parse_trigger_from_xml(&xml).is_none());
        }
    }

    #[tokio::test]
    async fn t091_an_acknowledged_action_must_match_the_reviewed_action() {
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| match request["operation"].as_str().unwrap() {
            "create" => {
                let mut def = request["definition"].clone();
                def["program"] = "different.exe".into();
                Ok(json!({"xml":interval_receipt(&def,request["source"].as_str().unwrap())}))
            }
            "list" => Ok(json!([])),
            other => panic!("unexpected operation {other}"),
        });
        let input = command_input(
            "daily",
            SystemTaskTrigger::Interval {
                seconds: 3600,
                start_at: None,
            },
        );
        assert!(matches!(
            native.create_task(input).await,
            Err(SchedulerError::TaskChanged)
        ));
    }

    #[tokio::test]
    async fn t091_edit_does_not_erase_an_unrepresented_schedule_boundary() {
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| match request["operation"].as_str().unwrap() {
            "list" => {
                let xml =
                    calendar_xml("<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>")
                        .replace("2000-01-01", "2199-02-14");
                Ok(
                    json!([{"id":"\\Cognia_daily","title":"daily","enabled":true,"state":3,"interactive_owner":true,"trigger_enabled":true,"xml":xml}]),
                )
            }
            "update" => Ok(acknowledgement(&request)),
            other => panic!("unexpected operation {other}"),
        });
        let input = command_input(
            "renamed",
            SystemTaskTrigger::Cron {
                expression: "30 9 * * *".into(),
                timezone: None,
            },
        );
        assert!(matches!(
            native.update_task("Cognia_daily", input).await,
            Err(SchedulerError::InvalidConfig(_))
        ));
    }

    #[tokio::test]
    async fn t091_successful_receipt_must_match_the_requested_schedule() {
        for wrong in [false, true] {
            let mut native = scheduler();
            native.api = std::sync::Arc::new(move |request| {
                let mut def = request["definition"].clone();
                def["schedule"]["minutes"] = 11.into();
                let xml = interval_receipt(&def, request["source"].as_str().unwrap());
                let xml = if wrong {
                    xml
                } else {
                    let (head, rest) = xml.split_once("<Triggers>").unwrap();
                    format!("{head}{}", rest.split_once("</Triggers>").unwrap().1)
                };
                Ok(json!({"xml":xml}))
            });
            let result = native
                .create_task(command_input(
                    "daily",
                    SystemTaskTrigger::Interval {
                        seconds: 600,
                        start_at: None,
                    },
                ))
                .await;
            assert!(matches!(result, Err(SchedulerError::TaskChanged)));
        }
    }

    #[tokio::test]
    async fn t091_logon_receipt_requires_the_requested_account_even_after_a_lost_reply() {
        for lost in [false, true] {
            let explicit = Some("S-1-5-21-1-2-3-2222");
            for (requested, user, verified) in [
                (None, "", false),
                (None, "another", false),
                (None, "test-user", true),
                (explicit, "test-user", false),
                (explicit, "another", true),
            ] {
                let mut native = scheduler();
                let data = std::sync::Arc::new(parking_lot::Mutex::new(None::<serde_json::Value>));
                native.api = std::sync::Arc::new(move |request| {
                    if request["operation"] == "list" {
                        assert_eq!(request["logonUser"].as_str(), requested);
                        return Ok(json!([data.lock().clone().unwrap()]));
                    }
                    let def = &request["definition"];
                    assert_eq!(def["schedule"]["user"].as_str(), requested);
                    let program = def["program"].as_str().unwrap();
                    let args = def["arguments"].as_str().unwrap();
                    let source = request["source"].as_str().unwrap();
                    let xml=format!("<Task><RegistrationInfo><Source>{source}</Source></RegistrationInfo><Triggers><LogonTrigger><UserId>{user}</UserId></LogonTrigger></Triggers><Actions><Exec><Command>{program}</Command><Arguments>{args}</Arguments></Exec></Actions></Task>");
                    if !lost {
                        return Ok(json!({"xml":xml,"logon_matches":verified}));
                    }
                    *data.lock() = Some(
                        json!({"id":request["id"],"title":def["title"],"interactive_owner":true,"trigger_enabled":true,"enabled":true,"state":3,"xml":xml,"logon_matches":verified}),
                    );
                    Err(SchedulerError::Platform("reply lost".into()))
                });
                let computed = native
                    .create_task(command_input(
                        "login",
                        SystemTaskTrigger::OnLogon {
                            user: requested.map(String::from),
                        },
                    ))
                    .await;
                assert_eq!(computed.is_ok(), verified, "lost={lost}, user={user}");
            }
        }
    }

    #[tokio::test]
    async fn t091_legacy_any_user_logon_cannot_be_silently_enabled() {
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| {
            let xml="<Task><Triggers><LogonTrigger/></Triggers><Actions><Exec><Command>tool.exe</Command></Exec></Actions></Task>";
            match request["operation"].as_str().unwrap() {
                "list" => Ok(
                    json!([{"id":"\\Cognia_daily","enabled":false,"state":1,"xml":xml,"trigger_enabled":true,"interactive_owner":true}]),
                ),
                "delete" => Ok(json!(true)),
                op => panic!("unsupported change {op}"),
            }
        });
        let row = native.get_task("Cognia_daily").await.unwrap().unwrap();
        assert_eq!(row.metadata_state, TaskMetadataState::Degraded);
        assert!(native.enable_task(&row.id).await.is_err());
        assert!(native.delete_task(&row.id).await.unwrap());
    }

    #[test]
    fn t091_windows_normalized_triggers_preserve_type_and_whole_days() {
        assert!(WindowsScheduler::parse_trigger_from_xml(
            "<Task><Triggers><LogonTrigger /></Triggers></Task>"
        )
        .is_none());
        assert!(matches!(
            WindowsScheduler::parse_trigger_from_xml(
                "<Task><Triggers><BootTrigger /></Triggers></Task>"
            ),
            Some(SystemTaskTrigger::OnBoot { delay_seconds: 0 })
        ));
        for (duration, minutes) in [("P1D", 1440), ("P1DT2H", 1560), ("P31D", 44640)] {
            let xml = format!("<TimeTrigger><StartBoundary>2099-11-15T11:32:00+08:00</StartBoundary><Repetition><Interval>{duration}</Interval></Repetition></TimeTrigger>");
            let trigger = WindowsScheduler::parse_trigger_from_xml(&xml).unwrap();
            assert!(
                matches!(trigger, SystemTaskTrigger::Interval{seconds, start_at:Some(_)} if seconds==minutes*60),
                "{duration} {trigger:?}"
            );
        }
    }

    #[test]
    fn t091_receipt_cannot_turn_a_limited_or_invalid_repetition_into_a_regular_task() {
        let mut definition = WindowsScheduler::prepare_definition(&mut command_input(
            "daily",
            SystemTaskTrigger::Interval {
                seconds: 3600,
                start_at: None,
            },
        ))
        .unwrap();
        definition["triggerEnabled"] = true.into();
        let xml = interval_receipt(&definition, "synthetic");
        for changed in [
            xml.replace("</Repetition>", "<Duration>PT2H</Duration></Repetition>"),
            xml.replace(
                "</TimeTrigger>",
                "<EndBoundary>2099-12-31T15:30:00Z</EndBoundary></TimeTrigger>",
            ),
            xml.replace(
                "</TimeTrigger>",
                "<RandomDelay>PT5M</RandomDelay></TimeTrigger>",
            ),
            xml.replace("PT60M", "P1Y"),
            xml.replace("PT60M", "PT60Mgarbage"),
            xml.replace("PT60M", "P18446744073709551615D"),
        ] {
            assert_ne!(changed, xml);
            let row: NativeTask = serde_json::from_value(json!({"id":"\\Cognia_daily","title":"daily","enabled":true,"state":3,"xml":changed,"interactive_owner":true,"trigger_enabled":true})).unwrap();
            assert!(
                !row.matches_request("synthetic", &definition),
                "lossy receipt"
            );
            assert!(
                WindowsScheduler::parse_trigger_from_xml(&row.xml).is_none(),
                "lossy inventory"
            );
        }
    }

    #[tokio::test]
    async fn t090_inventory_keeps_principal_level_without_stored_metadata() {
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| {
            assert_eq!(request["operation"], "list");
            let xml = r#"<Task><Principals><Principal id="Author"><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Triggers><LogonTrigger><UserId>test-user</UserId></LogonTrigger></Triggers><Actions Context="Author"><Exec><Command>test.exe</Command></Exec></Actions></Task>"#;
            Ok(
                json!([{"id":"\\Cognia_daily","enabled":false,"state":1,"xml":xml,"logon_matches":true}]),
            )
        });
        for _ in 0..2 {
            let row = native.get_task("Cognia_daily").await.unwrap().unwrap();
            assert_eq!(row.run_level, RunLevel::Administrator);
            assert!(row.requires_admin);
            assert!(matches!(
                row.trigger,
                SystemTaskTrigger::OnLogon { user: None }
            ));
        }
    }

    #[tokio::test]
    async fn t092_activation_requires_one_reconstructable_action_but_unregistration_does_not() {
        for actions in [
            "<Exec><Command>first.exe</Command></Exec><Exec><Command>second.exe</Command></Exec>",
            "<Exec><Command>first.exe</Command></Exec><ComHandler/>",
            "<Exec><Command>first.exe</Command><Arguments>&quot;open</Arguments></Exec>",
            "<ComHandler/>",
        ] {
            let mut native = scheduler();
            let before = format!("<Task><Actions>{actions}</Actions></Task>");
            let activated = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let attempted = activated.clone();
            native.api =
                std::sync::Arc::new(
                    move |request| match request["operation"].as_str().unwrap() {
                        "list" => Ok(
                            json!([{"id":"\\Cognia_daily","enabled":true,"state":3,"xml":before}]),
                        ),
                        "set" if request["enabled"] == false => {
                            Ok(json!({"before":before,"after":before}))
                        }
                        "delete" => Ok(true.into()),
                        _ => {
                            attempted.store(true, std::sync::atomic::Ordering::SeqCst);
                            Err(SchedulerError::Internal("activation reached COM".into()))
                        }
                    },
                );
            let row = native.get_task("Cognia_daily").await.unwrap().unwrap();
            assert_eq!(row.metadata_state, TaskMetadataState::Degraded);
            let enabled = native.enable_task(&row.id).await;
            let launched = native.run_task_now(&row.id).await;
            assert!(!activated.load(std::sync::atomic::Ordering::SeqCst));
            assert!(matches!(enabled, Err(SchedulerError::InvalidConfig(_))));
            assert!(matches!(launched, Err(SchedulerError::InvalidConfig(_))));
            assert!(native.disable_task(&row.id).await.unwrap());
            assert!(native.delete_task(&row.id).await.unwrap());
        }
    }

    #[test]
    fn anchored_interval_keeps_the_app_boundary_across_registration_and_readback() {
        let input = json!({"type":"interval","seconds":3600,"start_at":"2027-01-01T09:00:00Z"});
        let target =
            super::super::service::parse_datetime(input["start_at"].as_str().unwrap()).unwrap();
        let trigger = serde_json::from_value(input.clone()).unwrap();
        let def =
            WindowsScheduler::prepare_definition(&mut command_input("hourly", trigger)).unwrap();
        assert_eq!(
            def["schedule"],
            json!({"kind":"INTERVAL","minutes":60,"epoch":target.timestamp()})
        );
        let fractional = super::super::service::parse_datetime("2027-01-01T09:00:00.100Z").unwrap();
        let trigger = SystemTaskTrigger::Interval {
            seconds: 3600,
            start_at: Some(fractional),
        };
        let def =
            WindowsScheduler::prepare_definition(&mut command_input("hourly", trigger)).unwrap();
        assert_eq!(
            def["schedule"]["epoch"].as_i64().unwrap() * 1000 - fractional.timestamp_millis(),
            900
        );
        let xml="<TimeTrigger><StartBoundary>2027-01-01T17:00:00+08:00</StartBoundary><Repetition><Interval>PT60M</Interval></Repetition></TimeTrigger>";
        assert_eq!(
            serde_json::to_value(WindowsScheduler::parse_trigger_from_xml(xml)).unwrap(),
            input
        );
    }

    #[test]
    fn validation_reports_the_exact_second_boundary_for_each_fractional_start() {
        for (milliseconds, delay) in [(0, 0), (100, 900), (999, 1)] {
            let at = format!("2027-01-01T09:00:00.{milliseconds:03}Z");
            for trigger in [
                SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: super::super::service::parse_datetime(&at),
                },
                SystemTaskTrigger::Once { run_at: at.clone() },
            ] {
                let validation = scheduler().validate_trigger_translation(&trigger);
                assert!(validation.valid);
                if delay == 0 {
                    assert!(validation.warnings.is_empty());
                } else {
                    assert!(validation
                        .warnings
                        .iter()
                        .any(|warning| warning.contains(&format!("{delay} ms"))));
                }
            }
        }
    }

    #[test]
    fn cron_step_preserves_phase_and_rejects_fractional_intervals() {
        assert!(WindowsScheduler::translate_cron("*/7 * * * *").is_err());
        for cron in ["*/5 * * * *", "* * * * *"] {
            let args = WindowsScheduler::translate_cron(cron).unwrap();
            assert!(matches!(args,WindowsSchedule::Daily{at,..} if at == "00:00"));
        }
        for seconds in [0, 30, 90] {
            let trigger = SystemTaskTrigger::Interval {
                seconds,
                start_at: None,
            };
            assert!(!scheduler().validate_trigger_translation(&trigger).valid);
            assert!(WindowsScheduler::translate_trigger(&trigger).is_err());
        }
    }

    #[test]
    fn test_cron_to_schtasks_every_minute() {
        let result = WindowsScheduler::translate_cron("* * * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert_eq!(
            args,
            WindowsSchedule::Daily {
                at: "00:00".into(),
                minutes: Some(1)
            }
        );
    }

    #[test]
    fn test_cron_to_schtasks_every_5_minutes() {
        let result = WindowsScheduler::translate_cron("*/5 * * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert_eq!(
            args,
            WindowsSchedule::Daily {
                at: "00:00".into(),
                minutes: Some(5)
            }
        );
    }

    #[test]
    fn test_cron_to_schtasks_daily() {
        let result = WindowsScheduler::translate_cron("0 9 * * *");
        assert!(result.is_ok());
        let args = result.unwrap();
        assert_eq!(
            args,
            WindowsSchedule::Daily {
                at: "09:00".into(),
                minutes: None
            }
        );
    }

    #[test]
    fn cron_to_schtasks_rejects_invalid_numeric_fields() {
        for expression in ["60 * * * *", "0 24 * * *", "0 9 0 * *", "0 9 * * 8"] {
            assert!(
                matches!(
                    WindowsScheduler::translate_cron(expression),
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
        let (pairs, remainder) = bytes.as_chunks::<2>();
        assert!(remainder.is_empty());
        let script = String::from_utf16(
            &pairs
                .iter()
                .copied()
                .map(u16::from_le_bytes)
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

        assert!(matches!(
            WindowsScheduler::build_action_command(&run_command),
            Err(SchedulerError::SecurityViolation(_))
        ));
        assert!(matches!(
            WindowsScheduler::build_action_command(&script),
            Err(SchedulerError::NotAvailable(_))
        ));
    }

    #[test]
    fn test_generate_task_name() {
        assert_eq!(generate_task_name("My Task"), "Cognia_My_Task");
        assert_eq!(generate_task_name("test-task"), "Cognia_test-task");
    }

    #[test]
    fn test_is_cognia_task() {
        assert!(WindowsScheduler::registration_id("Cognia_MyTask").is_ok());
        assert!(WindowsScheduler::registration_id("OtherTask").is_err());
    }

    #[test]
    fn registration_ids_follow_windows_case_insensitive_identity() {
        assert_eq!(
            WindowsScheduler::registration_id("cognia_Daily").unwrap(),
            r"\cognia_Daily"
        );
        assert!(WindowsScheduler::registration_id(r"\subfolder\cognia_Daily").is_err());
        assert!(WindowsScheduler::registration_id(r"\\cognia_Daily").is_err());
        assert!(WindowsScheduler::registration_id("Cognia_").is_err());
    }

    fn calendar_xml(rule: &str) -> String {
        format!("<Task><Triggers><CalendarTrigger><StartBoundary>2000-01-01T09:30:00</StartBoundary>{rule}</CalendarTrigger></Triggers><Actions><Exec><Command>echo</Command></Exec></Actions></Task>")
    }

    #[test]
    fn inventory_round_trips_month_and_day_masks_without_widening_the_schedule() {
        let xml=calendar_xml("<ScheduleByMonth><DaysOfMonth><Day>13</Day></DaysOfMonth><Months><January/><March /><December/></Months></ScheduleByMonth>");
        let trigger = WindowsScheduler::parse_trigger_from_xml(&xml).unwrap();
        assert!(
            matches!(&trigger,SystemTaskTrigger::Cron{expression,timezone:None} if expression=="30 9 13 1,3,12 *")
        );
        assert_eq!(
            WindowsScheduler::translate_trigger(&trigger).unwrap(),
            WindowsSchedule::Monthly {
                at: "09:30".into(),
                days: 1 << 12,
                months: 1 | 4 | 2048
            }
        );
        let multiple = xml.replace("<Day>13</Day>", "<Day>2</Day><Day>13</Day>");
        assert!(matches!(
            WindowsScheduler::parse_trigger_from_xml(&multiple),
            Some(SystemTaskTrigger::Cron{expression,timezone:None}) if expression=="30 9 2,13 1,3,12 *"
        ));
        assert_eq!(
            WindowsScheduler::translate_trigger(
                &WindowsScheduler::parse_trigger_from_xml(&multiple).unwrap()
            )
            .unwrap(),
            WindowsSchedule::Monthly {
                at: "09:30".into(),
                days: (1 << 12) | 2,
                months: 1 | 4 | 2048
            }
        );
    }

    #[test]
    fn calendar_repetition_keeps_the_daily_anchor_instead_of_becoming_a_relative_interval() {
        let xml=calendar_xml("<Repetition><Interval>PT60M</Interval><Duration>PT23H59M</Duration></Repetition><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>").replace("09:30","00:30");
        assert!(matches!(
            WindowsScheduler::parse_trigger_from_xml(&xml),
            Some(SystemTaskTrigger::Cron{expression,timezone:None}) if expression=="30 * * * *"
        ));
        let partial = xml.replace("PT23H59M", "PT1H");
        assert!(WindowsScheduler::parse_trigger_from_xml(&partial).is_none());
    }

    #[test]
    fn unknown_calendar_recurrences_are_not_daily_tasks() {
        for rule in [
            "<ScheduleByMonthDayOfWeek><Weeks><Week>1</Week></Weeks></ScheduleByMonthDayOfWeek>",
            "<ScheduleByWeek><WeeksInterval>1</WeeksInterval></ScheduleByWeek>",
            "<ScheduleByWeek><WeeksInterval>2</WeeksInterval><DaysOfWeek><Tuesday/></DaysOfWeek></ScheduleByWeek>",
            "<ScheduleByMonth><DaysOfMonth><Last/></DaysOfMonth><Months><March/></Months></ScheduleByMonth>",
            "<ScheduleByMonth><DaysOfMonth><Day>32</Day></DaysOfMonth><Months><December/></Months></ScheduleByMonth>",
            "<ScheduleByMonth><DaysOfMonth><Day>7</Day></DaysOfMonth></ScheduleByMonth>",
            "<ScheduleByDay><DaysInterval>0</DaysInterval></ScheduleByDay>",
            "<Unknown/>",
        ] {
            assert!(WindowsScheduler::parse_trigger_from_xml(&calendar_xml(rule)).is_none(),"{rule}");
        }
    }

    #[tokio::test]
    async fn native_approval_uses_definition_changes_and_ignores_run_activity() {
        let mut native = scheduler();
        let row = std::sync::Arc::new(parking_lot::Mutex::new(json!({
            "id":"\\Cognia_monthly","title":"Monthly","enabled":true,"state":3,
            "xml":calendar_xml("<ScheduleByMonthDayOfWeek><Weeks><Week>1</Week></Weeks></ScheduleByMonthDayOfWeek>")
        })));
        let stored = row.clone();
        native.api = std::sync::Arc::new(move |request| {
            assert_eq!(request["operation"], "list");
            Ok(json!([stored.lock().clone()]))
        });
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let id = "Cognia_monthly";
        let initial = state.task_revision(id).await.unwrap();
        let edit = command_input("new", SystemTaskTrigger::OnBoot { delay_seconds: 0 });
        let confirmation = state
            .update_task(id, edit, false)
            .await
            .unwrap()
            .unwrap_err();
        assert!(confirmation.requires_admin);
        row.lock()["state"] = json!(4);
        row.lock()["last_run_at"] = json!("2027-03-04T10:00:00Z");
        assert_eq!(initial, state.task_revision(id).await.unwrap());
        row.lock()["xml"] = json!(calendar_xml(
            "<ScheduleByMonthDayOfWeek><Weeks><Week>2</Week></Weeks></ScheduleByMonthDayOfWeek>"
        ));
        assert_ne!(initial, state.task_revision(id).await.unwrap());
        assert!(matches!(
            state.confirm_task(&confirmation.confirmation_id).await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_eq!(
            state.get_task(id).await.unwrap().unwrap().metadata_state,
            TaskMetadataState::Degraded
        );
        assert!(!initial.to_string().contains("CalendarTrigger"));
    }

    #[test]
    fn inventory_preserves_local_daily_boundaries_without_guessing_utc() {
        let xml = "<CalendarTrigger><StartBoundary>2000-01-01T09:30:00</StartBoundary><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>";
        assert!(
            matches!(WindowsScheduler::parse_trigger_from_xml(xml),Some(SystemTaskTrigger::Cron{expression,timezone:None}) if expression=="30 9 * * *")
        );
        let zoned = xml.replace("09:30:00", "09:30:00-04:00");
        assert!(
            matches!(WindowsScheduler::parse_trigger_from_xml(&zoned),Some(SystemTaskTrigger::Cron{expression,timezone:Some(zone)}) if expression=="30 13 * * *" && zone=="UTC")
        );
    }

    #[test]
    fn inventory_decodes_nested_argv_exactly_once() {
        let xml = "<Exec><Command>sample.exe</Command><Arguments>&amp;lt;item&amp;gt; &amp; &lt;next&gt;</Arguments></Exec>";
        assert!(
            matches!(WindowsScheduler::parse_action_from_xml(xml),Some(SystemTaskAction::RunCommand{args,..}) if args==["&lt;item&gt;","&","<next>"])
        );
    }

    #[test]
    fn parses_xml_trigger_and_action_for_legacy_task_backfill() {
        let base = SystemTask {
            id: "\\Cognia_Test".to_string(),
            name: "Test".to_string(),
            description: None,
            trigger: SystemTaskTrigger::Interval {
                seconds: 0,
                start_at: None,
            },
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
            registration_revision: None,
            registration_identity: None,
            native_definition: None,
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

        let parsed = WindowsScheduler::enrich_from_xml(base, xml);
        assert_eq!(parsed.metadata_state, TaskMetadataState::Full);
        assert!(matches!(parsed.trigger, SystemTaskTrigger::Cron { .. }));
        assert!(matches!(parsed.action, SystemTaskAction::RunCommand { .. }));
    }

    #[test]
    fn trigger_capabilities_report_on_event_unavailable() {
        let scheduler = scheduler();
        let caps = scheduler.get_trigger_capabilities();
        let on_event = caps.iter().find(|c| c.trigger_type == "on_event").unwrap();
        assert!(!on_event.available);
        assert!(!on_event.constraint_notes.is_empty());
    }

    #[tokio::test]
    async fn reviewed_program_files_launch_registers_in_user_context() {
        const PROGRAM: &str = r"C:\Program Files\Cognia\helper.exe";
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| {
            assert_eq!(request["operation"], "create");
            assert_eq!(request["definition"]["admin"], false);
            assert_eq!(request["definition"]["program"], PROGRAM);
            Ok(acknowledgement(&request))
        });
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input(
            "Installed tool",
            SystemTaskTrigger::Interval {
                seconds: 120,
                start_at: None,
            },
        );
        input.action = SystemTaskAction::LaunchApp {
            path: PROGRAM.into(),
            args: vec![],
        };
        let review = state
            .create_task_with_confirmation(input.clone(), false)
            .await
            .unwrap()
            .unwrap_err();
        assert!(!review.requires_admin);
        assert_eq!(review.risk_level, crate::scheduler::RiskLevel::High);
        assert!(review
            .warnings
            .iter()
            .any(|warning| warning.contains("system directories")));
        let created = state
            .confirm_task(&review.confirmation_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!created.requires_admin);
        assert_eq!(created.run_level, RunLevel::User);
        for boot in [false, true] {
            let mut elevated = input.clone();
            if boot {
                elevated.trigger = SystemTaskTrigger::OnBoot { delay_seconds: 0 };
            } else {
                elevated.run_level = RunLevel::Administrator;
            }
            let review = state
                .create_task_with_confirmation(elevated, false)
                .await
                .unwrap()
                .unwrap_err();
            assert!(review.requires_admin);
            assert!(matches!(
                state.confirm_task(&review.confirmation_id).await,
                Err(SchedulerError::AdminRequired(_))
            ));
        }
    }

    #[test]
    fn trigger_capabilities_report_on_boot_requires_admin() {
        let scheduler = scheduler();
        let caps = scheduler.get_trigger_capabilities();
        let on_boot = caps.iter().find(|c| c.trigger_type == "on_boot").unwrap();
        assert!(on_boot.available);
        assert!(on_boot.requires_admin);
    }

    #[test]
    fn trigger_capabilities_report_cron_available() {
        let scheduler = scheduler();
        let caps = scheduler.get_trigger_capabilities();
        let cron = caps.iter().find(|c| c.trigger_type == "cron").unwrap();
        assert!(cron.available);
        assert!(!cron.requires_admin);
        assert!(!cron.backend_notes.is_empty());
    }

    #[test]
    fn validate_translation_rejects_on_event() {
        let scheduler = scheduler();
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
        let scheduler = scheduler();
        let result = scheduler.validate_trigger_translation(&SystemTaskTrigger::Cron {
            expression: "0 9 * * *".to_string(),
            timezone: None,
        });
        assert!(result.valid);
        assert!(result.native_representation.is_some());
        assert!(result.native_representation.unwrap().contains("DAILY"));
    }

    #[test]
    fn validate_translation_rejects_short_interval() {
        let scheduler = scheduler();
        let result = scheduler.validate_trigger_translation(&SystemTaskTrigger::Interval {
            seconds: 30,
            start_at: None,
        });
        assert!(!result.valid);
        assert!(result.errors[0].contains("whole minutes"));
    }

    fn scheduler() -> WindowsScheduler {
        WindowsScheduler {
            available: true,
            elevated: false,
            api: std::sync::Arc::new(|_| panic!("Unexpected native call")),
            definitions: Default::default(),
        }
    }

    fn command_input(name: &str, trigger: SystemTaskTrigger) -> CreateSystemTaskInput {
        CreateSystemTaskInput {
            enabled: None,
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

    #[test]
    fn once_dates_do_not_depend_on_a_machine_locale() {
        let trigger = SystemTaskTrigger::Once {
            run_at: "2026-04-03T09:00:00+08:00".into(),
        };
        let validation = scheduler().validate_trigger_translation(&trigger);
        assert!(validation
            .native_representation
            .unwrap()
            .contains("2026-04-03T01:00:00Z"));
    }

    fn acknowledgement(request: &serde_json::Value) -> serde_json::Value {
        let source = request["source"].as_str().unwrap();
        let definition = &request["definition"];
        let schedule = &definition["schedule"];
        let trigger = match schedule["kind"].as_str().unwrap() {
            "INTERVAL" => return json!({"xml":interval_receipt(definition,source)}),
            "ONCE" => format!(
                "<TimeTrigger><StartBoundary>{}</StartBoundary></TimeTrigger>",
                schedule["start"].as_str().unwrap()
            ),
            "LOGON" => "<LogonTrigger><UserId>test-user</UserId></LogonTrigger>".to_owned(),
            other => panic!("unexpected schedule {other}"),
        };
        let escaped = |key: &str| {
            definition[key]
                .as_str()
                .unwrap()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        };
        let program = escaped("program");
        let args = escaped("arguments");
        let level = if definition["admin"] == true {
            "HighestAvailable"
        } else {
            "LeastPrivilege"
        };
        json!({"xml":format!("<Task><RegistrationInfo><Source>{source}</Source></RegistrationInfo><Principals><Principal><RunLevel>{level}</RunLevel></Principal></Principals><Triggers>{trigger}</Triggers><Actions><Exec><Command>{program}</Command><Arguments>{args}</Arguments></Exec></Actions></Task>"),"logon_matches":schedule["kind"]=="LOGON"})
    }

    #[tokio::test]
    async fn direct_registration_returns_the_same_boundary_that_windows_received() {
        let mut native = scheduler();
        let at = super::super::service::parse_datetime("2027-01-01T09:00:00.100Z").unwrap();
        let actual = super::super::service::parse_datetime("2027-01-01T09:00:01Z").unwrap();
        native.api = std::sync::Arc::new(move |request| {
            assert_eq!(
                request["definition"]["schedule"]["epoch"],
                actual.timestamp()
            );
            Ok(acknowledgement(&request))
        });
        let input = command_input(
            "test",
            SystemTaskTrigger::Interval {
                seconds: 3600,
                start_at: Some(at),
            },
        );
        let task = native.create_task(input).await.unwrap();
        assert!(
            matches!(task.trigger,SystemTaskTrigger::Interval{start_at:Some(value),..} if value==actual)
        );
        let input = command_input(
            "test",
            SystemTaskTrigger::Once {
                run_at: at.to_rfc3339(),
            },
        );
        let task = native.create_task(input).await.unwrap();
        assert!(
            matches!(task.trigger,SystemTaskTrigger::Once{run_at} if super::super::service::parse_datetime(&run_at)==Some(actual))
        );
    }

    fn interval_receipt(def: &serde_json::Value, source: &str) -> String {
        let minutes = def["schedule"]["minutes"].as_u64().unwrap();
        let epoch = def["schedule"]["epoch"].as_i64().unwrap();
        let start = chrono::DateTime::from_timestamp(epoch, 0)
            .unwrap()
            .to_rfc3339();
        let program = def["program"].as_str().unwrap();
        let args = def["arguments"].as_str().unwrap();
        format!("<Task><RegistrationInfo><Source>{source}</Source></RegistrationInfo><Triggers><TimeTrigger><StartBoundary>{start}</StartBoundary><Repetition><Interval>PT{minutes}M</Interval></Repetition></TimeTrigger></Triggers><Actions><Exec><Command>{program}</Command><Arguments>{args}</Arguments></Exec></Actions></Task>")
    }

    #[tokio::test]
    async fn lost_windows_registration_receipt_reconciles_committed_creates_and_updates() {
        for enabled in [true, false] {
            let mut native = scheduler();
            let row = std::sync::Arc::new(parking_lot::Mutex::new(None::<serde_json::Value>));
            let stored = row.clone();
            native.api = std::sync::Arc::new(move |request| {
                match request["operation"].as_str().unwrap() {
                    "list" => Ok(json!(stored.lock().iter().collect::<Vec<_>>())),
                    "create" | "update" => {
                        let def = &request["definition"];
                        assert_eq!(def["enabled"], enabled);
                        let source = request["source"].as_str().unwrap_or_default();
                        let xml = interval_receipt(def, source);
                        *stored.lock() = Some(
                            json!({"id":request["id"],"title":def["title"],"interactive_owner":true,"trigger_enabled":true,"enabled":enabled,"state":if enabled {3}else{1},"xml":xml}),
                        );
                        if request["operation"] == "create" {
                            Err(SchedulerError::Platform(
                                "task registered, reply lost".into(),
                            ))
                        } else {
                            Ok(json!("truncated receipt"))
                        }
                    }
                    other => panic!("unexpected operation {other}"),
                }
            });
            let input = |seconds| {
                command_input(
                    "hourly",
                    SystemTaskTrigger::Interval {
                        seconds,
                        start_at: None,
                    },
                )
            };
            let task = native
                .create_task(CreateSystemTaskInput {
                    enabled: Some(enabled),
                    ..input(3600)
                })
                .await
                .unwrap();
            let observed = native.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(observed.status, task.status);
            assert!(matches!(
                observed.trigger,
                SystemTaskTrigger::Interval { seconds: 3600, .. }
            ));
            let updated = native.update_task(&task.id, input(7200)).await.unwrap();
            let current = native.get_task(&task.id).await.unwrap().unwrap();
            assert_eq!(updated.id, task.id);
            assert_eq!(updated.status, task.status);
            assert_eq!(current.status, task.status);
            assert!(matches!(
                current.trigger,
                SystemTaskTrigger::Interval { seconds: 7200, .. }
            ));
        }
    }

    #[tokio::test]
    async fn lost_windows_registration_receipt_never_adopts_an_unrelated_definition() {
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| match request["operation"].as_str().unwrap() {
            "create" => Err(SchedulerError::Platform("registration failed".into())),
            "list" => Ok(
                json!([{"id":request["id"],"enabled":true,"state":3,"title":"hourly","xml":"<Task><RegistrationInfo><Source>other</Source></RegistrationInfo></Task>"}]),
            ),
            op => panic!("other task must not be changed by {op}"),
        });
        assert!(native
            .create_task(command_input(
                "hourly",
                SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: None
                }
            ))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn windows_registration_distinguishes_non_ascii_task_names() {
        let mut scheduler = scheduler();
        scheduler.api = std::sync::Arc::new(|request| {
            assert_eq!(request["operation"], "create");
            assert_eq!(request["definition"]["title"], "每日报告");
            assert_eq!(request["definition"]["enabled"], false);
            Ok(acknowledgement(&request))
        });
        let input = CreateSystemTaskInput {
            enabled: Some(false),
            ..command_input(
                "每日报告",
                SystemTaskTrigger::Interval {
                    seconds: 600,
                    start_at: None,
                },
            )
        };
        let first = scheduler.create_task(input.clone()).await.unwrap();
        let second = scheduler.create_task(input).await.unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(first.status, SystemTaskStatus::Disabled);
    }

    #[tokio::test]
    async fn t092_toggle_accepts_only_an_enabled_bit_change() {
        for replaced in [false, true] {
            let mut native = scheduler();
            native.api = std::sync::Arc::new(move |request| {
                let before="<Task><Settings><Enabled>false</Enabled></Settings><Actions><Exec><Command>first</Command></Exec></Actions></Task>";
                if request["operation"] == "list" {
                    return Ok(
                        json!([{"id":"\\Cognia_daily","enabled":false,"state":1,"xml":before}]),
                    );
                }
                assert_eq!(request["operation"], "set");
                assert_eq!(request["expectedXml"], before);
                assert_eq!(request["expectedEnabled"], false);
                let after = before
                    .replace("false", "true")
                    .replace("first", if replaced { "second" } else { "first" });
                Ok(json!({"before":before,"after":after}))
            });
            let result = native.enable_task("Cognia_daily").await;
            if replaced {
                assert!(matches!(result, Err(SchedulerError::TaskChanged)));
            } else {
                assert!(result.unwrap());
            }
        }
    }

    #[tokio::test]
    async fn t092_reviewed_delete_carries_the_expected_native_definition() {
        let mut native = scheduler();
        let writes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = writes.clone();
        native.api = std::sync::Arc::new(move |request| {
            match request["operation"].as_str().unwrap() {
                "list" => Ok(
                    json!([{"id":"\\Cognia_daily","enabled":false,"state":1,"xml":"<Task>reviewed</Task>"}]),
                ),
                "delete"
                    if request["expectedXml"] == "<Task>reviewed</Task>"
                        && request["expectedEnabled"] == false =>
                {
                    Err(SchedulerError::TaskChanged)
                }
                "delete" => {
                    observed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Ok(json!(true))
                }
                op => panic!("unexpected {op}"),
            }
        });
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let task = state.get_task("Cognia_daily").await.unwrap().unwrap();
        let deleted = state
            .delete_task_if_current(&task.id, task.registration_revision.as_deref())
            .await;
        assert_eq!(writes.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert!(matches!(deleted, Err(SchedulerError::TaskChanged)));
    }

    #[tokio::test]
    async fn t091_edit_preserves_a_disabled_trigger_and_refuses_multiple_triggers() {
        for single in [true, false] {
            let mut native = scheduler();
            native.api = std::sync::Arc::new(move |request| {
                match request["operation"].as_str().unwrap() {
                    "list" => {
                        let extra = if single { "" } else { "<LogonTrigger/>" };
                        let xml=format!("<Task><Triggers><BootTrigger><Enabled>false</Enabled></BootTrigger>{extra}</Triggers></Task>");
                        Ok(
                            json!([{"id":request["id"],"title":"日报","enabled":true,"state":3,"xml":xml,"interactive_owner":true,"trigger_enabled":single.then_some(false)}]),
                        )
                    }
                    "update" => {
                        assert!(single);
                        assert_eq!(request["definition"]["enabled"], true);
                        assert_eq!(request["definition"]["triggerEnabled"], false);
                        Ok(acknowledgement(&request))
                    }
                    op => panic!("unexpected {op}"),
                }
            });
            let result = native
                .update_task(
                    "Cognia_daily",
                    command_input("周报", SystemTaskTrigger::OnLogon { user: None }),
                )
                .await;
            if single {
                assert_eq!(result.unwrap().status, SystemTaskStatus::Enabled);
            } else {
                assert!(matches!(result, Err(SchedulerError::InvalidConfig(_))));
            }
        }
    }

    #[tokio::test]
    async fn t091_recovery_does_not_adopt_a_disabled_or_extra_trigger() {
        for single in [true, false] {
            let mut native = scheduler();
            let stored = std::sync::Arc::new(parking_lot::Mutex::new(json!([])));
            native.api = std::sync::Arc::new(move |request| {
                match request["operation"].as_str().unwrap() {
                    "create" => {
                        let xml = interval_receipt(
                            &request["definition"],
                            request["source"].as_str().unwrap(),
                        );
                        let xml = if single {
                            xml.replace("<TimeTrigger>", "<TimeTrigger><Enabled>false</Enabled>")
                        } else {
                            xml.replace("</Triggers>", "<LogonTrigger/></Triggers>")
                        };
                        *stored.lock() = json!([{"id":request["id"],"title":"日报","enabled":true,"state":3,"xml":xml,"interactive_owner":true,"trigger_enabled":single.then_some(false)}]);
                        Err(SchedulerError::Platform("lost receipt".into()))
                    }
                    "list" => Ok(stored.lock().clone()),
                    op => panic!("unexpected {op}"),
                }
            });
            let result = native
                .create_task(command_input(
                    "日报",
                    SystemTaskTrigger::Interval {
                        seconds: 3600,
                        start_at: None,
                    },
                ))
                .await;
            assert!(result.is_err());
        }
    }

    #[tokio::test]
    async fn t091_lost_receipt_cannot_adopt_another_action_with_the_same_source() {
        let mut native = scheduler();
        let stored = std::sync::Arc::new(parking_lot::Mutex::new(json!([])));
        native.api = std::sync::Arc::new(move |request| {
            match request["operation"].as_str().unwrap() {
                "create" => {
                    let source = request["source"].as_str().unwrap();
                    let mut def = request["definition"].clone();
                    def["program"] = "peer.exe".into();
                    let xml = interval_receipt(&def, source);
                    *stored.lock() = json!([{"id":request["id"],"enabled":true,"state":3,"interactive_owner":true,"trigger_enabled":true,"title":"日报","xml":xml}]);
                    Err(SchedulerError::Platform("lost receipt".into()))
                }
                "list" => Ok(stored.lock().clone()),
                op => panic!("unexpected {op}"),
            }
        });
        let result = native
            .create_task(command_input(
                "日报",
                SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: None,
                },
            ))
            .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn t091_registration_checks_the_exact_definition_seen_before_editing() {
        const ORIGINAL: &str =
            "<Task><RegistrationInfo><Source>first</Source></RegistrationInfo><Triggers><LogonTrigger><UserId>test-user</UserId></LogonTrigger></Triggers></Task>";
        let mut native = scheduler();
        native.api = std::sync::Arc::new(|request| match request["operation"].as_str().unwrap() {
            "list" => Ok(
                json!([{"id":request["id"],"enabled":true,"state":3,"interactive_owner":true,"trigger_enabled":true,"xml":ORIGINAL}]),
            ),
            "update" if request["expectedXml"] == ORIGINAL => Ok(json!({"conflict": true})),
            "update" => Ok(acknowledgement(&request)),
            other => panic!("unexpected operation {other}"),
        });
        let input = command_input("周报", SystemTaskTrigger::OnLogon { user: None });
        assert!(matches!(
            native.update_task("Cognia_daily", input).await,
            Err(SchedulerError::TaskChanged)
        ));
    }

    fn test_shell() -> std::process::Command {
        background_command(if cfg!(windows) {
            "powershell.exe"
        } else {
            "pwsh"
        })
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "requires PowerShell")]
    fn t090_system_powershell_parses_the_complete_task_api() {
        let mut command = test_shell();
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; [void][scriptblock]::Create([Console]::In.ReadToEnd())",
        ]);
        let output = control_output(command, Some(TASK_API.as_bytes())).unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    const TEST_SERVICE: &str = r#"
$service = [pscustomobject]@{}
$service | Add-Member ScriptMethod NewTask {
    function New-Collection {
        $items = [pscustomobject]@{current=$null}
        $items | Add-Member ScriptMethod Create { $this.current = @{}; $this.current }
        return $items
    }
    @{RegistrationInfo = @{}; Principal = @{}; Settings = @{}; Triggers = (New-Collection); Actions = (New-Collection)}
}
function New-Triggers($count, $enabled) {
    $triggers = [pscustomobject]@{Count = $count; enabled = $enabled}
    $triggers | Add-Member ScriptMethod Item {
        param($index)
        if ($index -ne 1) { throw 'trigger index must be 1' }
        @{Enabled = $this.enabled; Type = $this.kind; UserId = $this.user}
    }
    return $triggers
}
"#;

    fn test_operations() -> String {
        TASK_API
            .split_once("$folder = $service.GetFolder('\\')")
            .unwrap()
            .1
            .replace(
                "[Security.Principal.WindowsIdentity]::GetCurrent().Name",
                "'test-user'",
            )
            .replace(
                "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
                "'S-1-5-21-1-2-3-1111'",
            )
    }

    #[tokio::test]
    #[cfg_attr(
        not(windows),
        ignore = "requires PowerShell with a simulated task folder"
    )]
    async fn t090_t091_t092_powershell_utf8_roundtrip_and_disabled_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("registry.json");
        let (input, _) = TASK_API.split_once("$service = New-Object").unwrap();
        let fixture = r#"
$folder = [pscustomobject]@{rows=@{}}
if ([IO.File]::Exists($env:COGNIA_TEST_TASKS)) {
    foreach ($row in (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:COGNIA_TEST_TASKS)))) {
        $folder.rows[$row.id] = $row
    }
}
$folder | Add-Member ScriptMethod Save {
    [IO.File]::WriteAllText($env:COGNIA_TEST_TASKS,(ConvertTo-Json -InputObject @($this.rows.Values) -Compress))
}
$folder | Add-Member ScriptMethod GetTask {
    param($id)
    $row = $this.rows[$id]
    if (!$row) { throw [Runtime.InteropServices.COMException]::new('missing',0x80070002) }
    $triggers = New-Triggers 1 $true
    $triggers | Add-Member NoteProperty kind 9
    $triggers | Add-Member NoteProperty user 'test-user'
    [pscustomobject]@{
        Name = $id.Substring(1); Path = $id; Enabled = $false; State = 1
        LastTaskResult = 0x41303; LastRunTime = [datetime]::new(1999,11,30); NextRunTime = $null
        Xml = "<Task><RegistrationInfo><Source>$($row.source)</Source></RegistrationInfo><Triggers><LogonTrigger><UserId>test-user</UserId></LogonTrigger></Triggers><Actions><Exec><Command>$($row.program)</Command><Arguments>$($row.arguments)</Arguments></Exec></Actions></Task>"
        Definition = @{Principal = @{LogonType=3;UserId='test-user'}; RegistrationInfo = @{Source=$row.source;Description=$row.title}; Triggers=$triggers; Actions=@(1)}
    }
}
$folder | Add-Member ScriptMethod GetTasks {
    foreach ($id in $this.rows.Keys) { $this.GetTask($id) }
}
$folder | Add-Member ScriptMethod RegisterTaskDefinition {
    param($id,$definition,$flags)
    $expected = if ($this.rows.ContainsKey($id)) { 12 } else { 10 }
    if ($definition.Settings.Enabled -or $flags -ne $expected) { throw 'enabled or invalid registration' }
    if ($definition.Triggers.current.UserId -ne 'S-1-5-21-1-2-3-1111') { throw 'missing logon account' }
    $info = $definition.RegistrationInfo
    $this.rows[$id] = @{id=$id;source=$info.Source;title=$info.Description;program=$definition.Actions.current.Path;arguments=$definition.Actions.current.Arguments}
    $this.Save()
    return $this.GetTask($id)
}
$folder | Add-Member ScriptMethod DeleteTask {
    param($name)
    $this.rows.Remove("\" + $name)
    $this.Save()
}
"#;
        let script = [input, TEST_SERVICE, fixture, &test_operations()].join("\n");
        assert!(!script.contains("-ComObject"));
        let mut native = scheduler();
        native.api = std::sync::Arc::new(move |request| {
            let mut command = test_shell();
            command.env("COGNIA_TEST_TASKS", &path);
            WindowsScheduler::invoke_script(command, &script, request)
        });
        let other = crate::scheduler::service::assert_disabled_lifecycle(&native, |name, _| {
            command_input(name, SystemTaskTrigger::OnLogon { user: None })
        })
        .await;
        let row = native.get_task(&other.id).await.unwrap().unwrap();
        assert!(row.last_run_at.is_none());
        assert!(row.next_run_at.is_none());
        assert!(native.delete_task(&other.id).await.unwrap());
        assert!(native.list_tasks().await.unwrap().is_empty());
    }

    #[test]
    #[cfg_attr(
        not(windows),
        ignore = "requires PowerShell with a simulated task folder"
    )]
    fn t092_powershell_distinguishes_absence_denial_and_concurrent_edits() {
        let operations = test_operations();
        let (operations, _) = operations.split_once("[Console]::Write(").unwrap();
        let fixture = r#"
$ErrorActionPreference = 'Stop'
$folder = [pscustomobject]@{ writes = 0; runs = 0; restores = 0; enabled = $true; xml = 'before'; source = 'old'; fault = 0; triggerEnabled = $false; count = 1; peer = $false; transient = $false; once = $false; concurrentDisable = $false; wrongTrigger = $false; changedRestore = $false; changedReadback = $false; actionCount = 1; actionType = 0; owner = 'test-user'; logon = 3 }
$folder | Add-Member ScriptMethod GetTasks {
    @([pscustomobject]@{ Name = 'Cognia_'; Path = '\Cognia_'; Enabled = $false })
}
$folder | Add-Member ScriptMethod GetTask {
    param($id)
    if ($this.once) { $this.once = $false; throw 'interrupted read' }
    if ($this.fault) { throw [Runtime.InteropServices.COMException]::new('fixture', $this.fault) }
    $triggers = New-Triggers $this.count $this.triggerEnabled
    if ($this.logonAccount) {
        $triggers | Add-Member NoteProperty kind 9
        $triggers | Add-Member NoteProperty user $this.logonAccount
    }
    $actions = [pscustomobject]@{Count=$this.actionCount; kind=$this.actionType}
    $actions | Add-Member ScriptMethod Item { @{Type=$this.kind} }
    $task = [pscustomobject]@{
        Name = 'Cognia_daily'; Path = $id; Owner = $this; Xml = $this.xml; State = 3
        Definition = @{Principal = @{UserId=$this.owner; LogonType=$this.logon}; RegistrationInfo = @{Source = $this.source; Description = 'daily'}; Triggers = $triggers; Actions = $actions}
    }
    $task | Add-Member ScriptMethod Run {
        $this.Owner.runs++
        return [pscustomobject]@{InstanceGuid='fake'}
    }
    $task | Add-Member ScriptProperty Enabled { $this.Owner.enabled } {
        $this.Owner.enabled = $args[0]
        $this.Owner.xml = 'toggled peer'
        $this.Owner.writes++
    }
    return $task
}
$folder | Add-Member ScriptMethod DeleteTask {
    $this.writes++
    $this.fault = 0x80070005
}
$folder | Add-Member ScriptMethod RegisterTaskDefinition {
    param($id, $definition, $flags)
    $this.writes++
    $this.source = $definition.RegistrationInfo.Source
    $this.xml = 'new'
    $this.enabled = $definition.Settings.Enabled -and !$this.concurrentDisable
    if (!$definition.Settings.Enabled -and !($flags -band 8)) { throw 'no TASK_DISABLE' }
    if ($definition.Triggers.current.Enabled -ne $this.triggerEnabled) { throw 'disabled trigger re-enabled' }
    $receipt = $this.GetTask($id)
    if ($this.peer) { $this.xml = 'external edit' }
    $this.once = $this.transient
    return $receipt
}
$folder | Add-Member ScriptMethod RegisterTask {
    param($id, $previous, $flags)
    $this.writes++
    $expectedFlags = if ($this.enabled) { 36 } else { 44 }
    if ($flags -ne $expectedFlags) { throw 'unsafe restoration flags' }
    $this.restores++
    $this.source = 'restored'
    $this.xml = if ($this.changedRestore) { "different action" } else { $previous }
    $this.enabled = -not ($flags -band 8)
    $this.triggerEnabled = ($previous -eq 'previous true') -xor $this.wrongTrigger
    $saved = $this.GetTask($id)
    if ($this.changedReadback) { $this.xml = 'concurrent edit' }
    return $saved
}
function Invoke-FakeFolder($request) {
    #OPERATIONS
    return ,$result
}
function Expect-Failure($request) {
    try { $response = Invoke-FakeFolder $request } catch { return }
    if ($response.conflict) { return }
    throw "Expected refusal for $($request.operation)"
}
$single = @{ operation = 'list'; id = '\Cognia_daily' }
foreach ($code in @(0x80070002, 0x80070003)) {
    $folder.fault = $code
    if ((Invoke-FakeFolder $single).Count -ne 0) { throw 'missing task appeared present' }
}
$folder.fault = 0x80070005
Expect-Failure $single
$folder.fault = 0
if ((Invoke-FakeFolder @{operation = 'list'}).Count -ne 0) { throw 'empty name in inventory' }
foreach ($case in @('two','other')) {
    $folder.actionCount = if ($case -eq 'two') { 2 } else { 1 }
    $folder.actionType = if ($case -eq 'other') { 5 } else { 0 }
    foreach ($operation in @('set','run')) {
        Expect-Failure @{operation=$operation; id=$single.id; enabled=$true; expectedXml='before'; expectedEnabled=$true}
    }
    if ($folder.writes -or $folder.runs) { throw 'acted on an unsupported action list' }
}
$folder.actionCount = 1
$folder.actionType = 0
$known = Invoke-FakeFolder $single
if ($known.Count -ne 1) { throw 'known ID omitted from enumeration' }
if ($known[0].trigger_enabled -ne $false) { throw 'trigger enablement lost' }
$folder | Add-Member NoteProperty logonAccount 'S-1-5-21-1-2-3-2222'
if ((Invoke-FakeFolder $single)[0].logon_matches -ne $false) { throw 'different SID treated as current user' }
$otherUser = @{operation='list'; id=$single.id; logonUser=$folder.logonAccount}
if ((Invoke-FakeFolder $otherUser)[0].logon_matches -ne $true) { throw 'explicit SID mismatch' }
$folder.logonAccount = 'S-1-5-21-1-2-3-1111'
if ((Invoke-FakeFolder $otherUser)[0].logon_matches -ne $false) { throw 'changed SID accepted' }
$folder.logonAccount = $null
$folder.count = 2
if ($null -ne (Invoke-FakeFolder $single)[0].trigger_enabled) { throw 'multi-trigger task flattened' }
$folder.count = 1
Expect-Failure @{operation = 'delete'; id = $single.id}
if ($folder.writes -ne 1) { throw 'delete was not attempted' }
$folder.fault = 0
$edit = @{operation = 'update'; id = $single.id; definition = @{enabled = $true; triggerEnabled = $false; schedule = @{kind = 'BOOT'}}; source = 'edited'; expectedXml = 'before'}
$folder.logon = 5
Expect-Failure $edit
$folder.logon = 3
$folder.owner = 'test-other'
$folder.xml = '<Task><Principals><Principal><UserId>S-1-5-21-1-2-3-2222</UserId></Principal></Principals></Task>'
$edit.expectedXml = $folder.xml
Expect-Failure $edit
$folder.xml = 'before'
$edit.expectedXml = 'before'
$folder.owner = 'test-user'
if ($folder.writes -ne 1) { throw 'changed principal during edit' }
$folder.enabled = $false
Expect-Failure $edit
$folder.enabled = $true
$folder.xml = 'BEFORE'
Expect-Failure $edit
if ($folder.writes -ne 1) { throw 'stale edit replaced a newer registration' }
$folder.xml = 'before'
$folder.concurrentDisable = $true
Expect-Failure $edit
$folder.concurrentDisable = $false
if ($folder.writes -ne 2 -or $folder.enabled) { throw 'concurrent disable was reverted' }
$edit.definition.enabled = $false
$edit.expectedXml = 'new'
$edit.source = 'disabled'
$receipt = Invoke-FakeFolder $edit
if ($receipt.xml -ne 'new' -or $folder.writes -ne 3) { throw 'disabled edit was refused' }
$folder.peer = $true
foreach ($transient in @($false, $true)) {
    $folder.transient = $transient
    $folder.xml = 'new'
    $edit.source = [guid]::NewGuid().ToString()
    $before = $folder.writes
    Expect-Failure $edit
    if ($folder.writes -ne ($before + 1) -or $folder.xml -ne 'external edit') { throw 'rollback touched a peer edit' }
}
$before = $folder.writes
foreach ($op in @('delete','set','run')) {
    Expect-Failure @{ operation=$op; id=$single.id; expectedXml='new'; expectedEnabled=$false; enabled=$true }
}
if ($folder.writes -ne $before -or $folder.runs -ne 0) { throw 'stale request acted on a peer task' }
$change = Invoke-FakeFolder @{operation='set'; id=$single.id; expectedXml='external edit'; expectedEnabled=$false; enabled=$true}
if ($change.before -ne 'external edit' -or $change.after -ne 'toggled peer') { throw 'toggle lost the definition change' }
if (!$folder.enabled -or $folder.writes -ne ($before+1)) { throw 'attempted rollback of a peer task' }
$started = Invoke-FakeFolder @{operation='run'; id=$single.id; expectedXml=$folder.xml; expectedEnabled=$true}
if ($started -ne $true -or $folder.runs -ne 1) { throw 'current run request was lost or repeated' }
$folder.peer = $false
$folder.transient = $true
foreach ($enabled in @($false, $true)) {
  foreach ($triggerEnabled in @($false, $true)) {
    $folder.enabled = $enabled
    $folder.triggerEnabled = $triggerEnabled
    $folder.xml = "previous $triggerEnabled"
    $edit.definition.enabled = $enabled
    $edit.definition.triggerEnabled = $triggerEnabled
    $edit.expectedXml = $folder.xml
    $edit.source = 'unverified'
    $before = $folder.writes
    $previousRestores = $folder.restores
    try { Invoke-FakeFolder $edit; throw 'accepted unverified edit' } catch {
        if ($_.Exception.Message -ne 'Registration could not be verified') { throw }
    }
    if ($folder.restores -ne ($previousRestores + 1) -or $folder.writes -ne ($before+2) -or
        $folder.enabled -ne $enabled -or $folder.triggerEnabled -ne $triggerEnabled -or $folder.xml -ne $edit.expectedXml) {
        throw "registration enabled=$enabled trigger=$triggerEnabled was not restored exactly once without triggering"
    }
  }
}
$folder.wrongTrigger = $true
try { Invoke-FakeFolder $edit; throw 'accepted changed trigger' } catch {
    if ($_.Exception.Message -ne 'Registration rollback failed') { throw }
}
$folder.wrongTrigger = $false
foreach ($field in @('changedRestore','changedReadback')) {
    $folder.$field = $true
    $folder.xml = $edit.expectedXml
    $folder.triggerEnabled = $edit.definition.triggerEnabled
    try { Invoke-FakeFolder $edit; throw 'accepted wrong restoration' } catch {
        if ($_.Exception.Message -ne 'Registration rollback failed') { throw }
    }
    $folder.$field = $false
}
[Console]::Write($folder.restores)
"#;
        let mut command = test_shell();
        let script = [TEST_SERVICE, &fixture.replace("#OPERATIONS", operations)].join("\n");
        command
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(script);
        let output = control_output(command, None).unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.stdout, b"7");
    }

    #[tokio::test]
    async fn windows_query_distinguishes_unreadable_and_missing() {
        let mut scheduler = scheduler();
        scheduler.api = std::sync::Arc::new(|_| Err(SchedulerError::Platform("拒绝访问".into())));
        assert!(scheduler.list_tasks().await.is_err());
        assert!(scheduler.get_task("Cognia_task").await.is_err());
        assert!(scheduler.delete_task("Cognia_task").await.is_err());
        scheduler.api = std::sync::Arc::new(|_| Ok(json!("")));
        assert!(scheduler.list_tasks().await.is_err());
        scheduler.api = std::sync::Arc::new(|_| Ok(json!([])));
        assert!(scheduler.list_tasks().await.unwrap().is_empty());
        assert!(scheduler.get_task("Cognia_task").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn registered_windows_xml_pins_metadata_across_enabled_toggles_only() {
        const WAKE: &str = "cognia://scheduler/task/example?run=fixture";
        let mut native = scheduler();
        let row = std::sync::Arc::new(parking_lot::Mutex::new(json!({})));
        let stored = row.clone();
        native.api = std::sync::Arc::new(move |request| {
            match request["operation"].as_str().unwrap() {
                "create" => {
                    let source = request["source"].as_str().unwrap();
                    let xml=format!("<Task><RegistrationInfo><Source>{source}</Source></RegistrationInfo><TimeTrigger><StartBoundary>2027-01-01T10:15:00Z</StartBoundary></TimeTrigger><Settings><Enabled>true</Enabled></Settings><Exec><Command>cmd.exe</Command><Arguments>/C start &quot;&quot; &quot;{WAKE}&quot;</Arguments></Exec></Task>");
                    *stored.lock() = json!({"id":request["id"],"enabled":true,"state":3,"title":"test","xml":xml});
                    Ok(json!({"xml":xml}))
                }
                "list" => Ok(json!([stored.lock().clone()])),
                op => panic!("unexpected {op}"),
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let state = crate::scheduler::SchedulerState::new(Some(dir.path().join("metadata.sqlite")));
        assert!(state.scheduler.set(std::sync::Arc::new(native)).is_ok());
        let mut input = command_input(
            "test",
            SystemTaskTrigger::Once {
                run_at: "2027-01-01T10:15:00Z".into(),
            },
        );
        input.action = SystemTaskAction::OpenUrl { url: WAKE.into() };
        input.tags = vec!["pinned".to_owned()];
        let first = state
            .create_task_with_confirmation(input, true)
            .await
            .unwrap()
            .unwrap();
        assert!(!serde_json::to_string(&first)
            .unwrap()
            .contains("native_definition"));
        let identity = |task: &SystemTask| {
            serde_json::to_value(task).unwrap()["registration_identity"]
                .as_str()
                .expect("registration identity")
                .to_string()
        };
        let original_identity = identity(&first);
        let reviewed = first.registration_revision.as_deref().unwrap();
        assert_eq!(state.task_revision(&first.id).await.unwrap(), reviewed);
        row.lock()["state"] = json!(4);
        let running = state.list_tasks().await.unwrap().pop().unwrap();
        assert_eq!(running.status, SystemTaskStatus::Running);
        assert_eq!(running.registration_revision, first.registration_revision);
        row.lock()["state"] = json!(0);
        let unknown = state.get_task(&first.id).await.unwrap().unwrap();
        assert_eq!(unknown.status, SystemTaskStatus::Unknown);
        assert_ne!(unknown.registration_revision, first.registration_revision);
        assert_eq!(
            state.task_revision(&first.id).await.unwrap(),
            unknown.registration_revision.as_deref().unwrap()
        );
        row.lock()["state"] = json!(3);
        assert!(matches!(
            state
                .delete_task_if_current(&first.id, unknown.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        {
            let mut item = row.lock();
            item["xml"] = json!(item["xml"]
                .as_str()
                .unwrap()
                .replace("<Enabled>true", "<Enabled>false"));
            item["enabled"] = json!(false);
        }
        let disabled = state.get_task(&first.id).await.unwrap().unwrap();
        assert_eq!(disabled.tags, first.tags);
        assert_eq!(disabled.status, SystemTaskStatus::Disabled);
        assert_ne!(disabled.registration_revision, first.registration_revision);
        assert_eq!(identity(&disabled), original_identity);
        {
            let mut item = row.lock();
            item["xml"] = json!(item["xml"]
                .as_str()
                .unwrap()
                .replace("10:15:00", "10:30:00"));
        }
        let schedule_change = state.list_tasks().await.unwrap().pop().unwrap();
        assert_eq!(schedule_change.status, disabled.status);
        assert!(
            matches!(&schedule_change.action,SystemTaskAction::RunCommand { args,.. } if args.last().is_some_and(|arg| arg==WAKE))
        );
        assert_ne!(identity(&schedule_change), original_identity);
        assert_eq!(schedule_change.metadata_state, TaskMetadataState::Degraded);
        {
            let mut item = row.lock();
            item["xml"] = json!(item["xml"]
                .as_str()
                .unwrap()
                .replace("10:30:00", "10:15:00"));
        }
        assert_eq!(
            state.task_revision(&first.id).await.unwrap(),
            disabled.registration_revision.as_deref().unwrap()
        );
        assert!(matches!(
            state
                .delete_task_if_current(&first.id, Some(reviewed))
                .await,
            Err(SchedulerError::TaskChanged)
        ));
        assert_eq!(disabled.metadata_state, TaskMetadataState::Full);
        {
            let mut item = row.lock();
            item["xml"] = json!(item["xml"]
                .as_str()
                .unwrap()
                .replace("cmd.exe", "different.exe"));
        }
        let edited = state.list_tasks().await.unwrap().pop().unwrap();
        assert!(
            matches!(edited.action,SystemTaskAction::RunCommand{command,..} if command=="different.exe")
        );
        assert!(edited.tags.is_empty());
        assert_eq!(edited.metadata_state, TaskMetadataState::Degraded);
        assert_ne!(edited.registration_revision, disabled.registration_revision);
        assert!(matches!(
            state
                .delete_task_if_current(&first.id, disabled.registration_revision.as_deref())
                .await,
            Err(SchedulerError::TaskChanged)
        ));
    }

    #[test]
    fn launch_app_registration_and_xml_keep_exact_argument_boundaries() {
        let mut task = command_input(
            "app",
            SystemTaskTrigger::Interval {
                seconds: 3600,
                start_at: None,
            },
        );
        let args = vec![
            "",
            "two words",
            "\t",
            "你好",
            "before\"after",
            "trailing space \\",
            "plain\\",
            "a\\\"b",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>();
        task.action = SystemTaskAction::LaunchApp {
            path: "C:\\Program Files\\tool.exe".into(),
            args: args.clone(),
        };
        let def = WindowsScheduler::prepare_definition(&mut task).unwrap();
        let words = def["arguments"].as_str().unwrap();
        assert_eq!(words, "\"\" \"two words\" \"\t\" 你好 \"before\\\"after\" \"trailing space \\\\\" plain\\ \"a\\\\\\\"b\"");
        let xml = format!("<Task><Actions><Exec><Command>tool.exe</Command><Arguments>{words}</Arguments></Exec></Actions></Task>");
        match WindowsScheduler::parse_action_from_xml(&xml).unwrap() {
            SystemTaskAction::RunCommand { args: actual, .. }
            | SystemTaskAction::LaunchApp { args: actual, .. } => assert_eq!(actual, args),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn registration_supplies_the_initial_interval_epoch_and_preserves_it_on_rename() {
        let mut native = scheduler();
        let at = super::super::service::parse_datetime("2027-01-01T10:15:00Z").unwrap();
        native.api = std::sync::Arc::new(move |request| {
            match request["operation"].as_str().unwrap() {
                "list" => Ok(
                    json!([{"id":"\\Cognia_old","enabled":true,"state":3,"interactive_owner":true,"trigger_enabled":true,"title":"first","xml":"<Task><TimeTrigger><StartBoundary>2027-01-01T10:15:00Z</StartBoundary><Repetition><Interval>PT60M</Interval></Repetition></TimeTrigger><Exec><Command>tool.exe</Command></Exec></Task>"}]),
                ),
                "create" | "update" => {
                    let epoch = request["definition"]["schedule"]["epoch"].as_i64().unwrap();
                    if request["operation"] == "update" {
                        assert_eq!(epoch, at.timestamp());
                    }
                    Ok(acknowledgement(&request))
                }
                op => panic!("unexpected {op}"),
            }
        });
        let input = || {
            command_input(
                "rename",
                SystemTaskTrigger::Interval {
                    seconds: 3600,
                    start_at: None,
                },
            )
        };
        let before = chrono::Utc::now().timestamp();
        let first = native.create_task(input()).await.unwrap();
        assert!(
            matches!(first.trigger,SystemTaskTrigger::Interval{start_at:Some(value),..} if value.timestamp()>=before+3600&&value.timestamp()<=chrono::Utc::now().timestamp()+3601)
        );
        let renamed = native.update_task("Cognia_old", input()).await.unwrap();
        assert!(
            matches!(renamed.trigger,SystemTaskTrigger::Interval{start_at:Some(value),..} if value==at)
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn slow_native_list_leaves_the_alarm_loop_running() {
        let mut scheduler = scheduler();
        scheduler.api = std::sync::Arc::new(|_| {
            std::thread::sleep(std::time::Duration::from_millis(150));
            Ok(json!([]))
        });
        super::super::service::assert_responsive_listing(scheduler.list_tasks()).await;
    }

    #[tokio::test]
    async fn unknown_trigger_preserves_the_wake_action_without_claiming_full_metadata() {
        let mut scheduler = scheduler();
        scheduler.api = std::sync::Arc::new(|_| {
            Ok(json!([{
                "id": "\\Cognia_foreign", "enabled": true, "state": 3,
                "xml": r#"<Task><Triggers><IdleTrigger/></Triggers><Actions><Exec><Command>cmd.exe</Command><Arguments>/C start "" "cognia://scheduler/task/example?run=fixture"</Arguments></Exec></Actions></Task>"#
            }]))
        });
        let tasks = scheduler.list_tasks().await.unwrap();
        assert_eq!(tasks[0].metadata_state, TaskMetadataState::Degraded);
        assert!(
            matches!(&tasks[0].action, SystemTaskAction::RunCommand { args, .. }
            if args.last().is_some_and(|arg| arg == "cognia://scheduler/task/example?run=fixture"))
        );
    }

    #[tokio::test]
    async fn windows_lists_100_rows_per_query_without_english_text_or_extra_xml_requests() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let mut scheduler = scheduler();
        scheduler.api = Arc::new(move |request| {
            assert_eq!(request["operation"], "list");
            let poll = counter.fetch_add(1, Ordering::SeqCst);
            Ok(json!((0..100).map(|index|json!({
                "id":format!("\\Cognia_{index:03}"),"title":format!("任务 {index}"),
                "enabled":index!=1,"state":if index==0 && poll==1 {4}else{3},
                "xml":"<Task><Triggers><TimeTrigger><StartBoundary>2026-04-03T01:00:00Z</StartBoundary></TimeTrigger></Triggers><Actions><Exec><Command>echo</Command></Exec></Actions></Task>"
            })).collect::<Vec<_>>()))
        });
        let start = std::time::Instant::now();
        let first = scheduler.list_tasks().await.unwrap();
        let cold = start.elapsed();
        assert_eq!(first.len(), 100);
        assert_eq!(first[0].name, "任务 0");
        assert_eq!(first[0].status, SystemTaskStatus::Enabled);
        assert_eq!(first[1].status, SystemTaskStatus::Disabled);
        let start = std::time::Instant::now();
        let next = scheduler.list_tasks().await.unwrap();
        let warm = start.elapsed();
        assert_eq!(next[0].status, SystemTaskStatus::Running);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        eprintln!(
            "windows simulated 100 tasks: {cold:?} cold, {warm:?} warm, 2 requests for 2 listings"
        );
        let state = crate::scheduler::SchedulerState::new(None);
        assert!(state.scheduler.set(Arc::new(scheduler)).is_ok());
        let reviewed = state.list_tasks().await.unwrap();
        assert_eq!(
            reviewed
                .iter()
                .map(|task| task.registration_revision.as_deref().unwrap())
                .collect::<std::collections::HashSet<_>>()
                .len(),
            100
        );
        let start = std::time::Instant::now();
        for _ in 0..20 {
            let unchanged = state.list_tasks().await.unwrap();
            assert_eq!(unchanged.len(), reviewed.len());
            for (current, previous) in unchanged.iter().zip(&reviewed) {
                assert_eq!(
                    current.registration_revision,
                    previous.registration_revision
                );
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 23);
        eprintln!(
            "windows simulated 100 tasks x 20 state polls: {:?}, 20 requests",
            start.elapsed()
        );
    }

    #[test]
    fn once_start_preserves_the_absolute_instant_and_seconds() {
        let once = |run_at: &str| {
            WindowsScheduler::translate_trigger(&SystemTaskTrigger::Once {
                run_at: run_at.into(),
            })
        };
        for (given, expected) in [
            ("2026-11-18T09:00:00+08:00", "2026-11-18T01:00:00Z"),
            ("2026-11-18T01:00:30Z", "2026-11-18T01:00:30Z"),
            ("2026-11-18T01:00:30.250Z", "2026-11-18T01:00:31Z"),
        ] {
            assert_eq!(
                once(given).unwrap(),
                WindowsSchedule::Once {
                    start: expected.into(),
                    epoch: chrono::DateTime::parse_from_rfc3339(expected)
                        .unwrap()
                        .timestamp()
                }
            );
        }
        assert!(matches!(
            once("tomorrow"),
            Err(SchedulerError::InvalidConfig(_))
        ));
    }

    #[test]
    fn cron_month_restriction_is_expressed_exactly_or_refused() {
        let monthly = |months: u16, day: u32| WindowsSchedule::Monthly {
            at: "09:00".into(),
            months,
            days: 1 << (day - 1),
        };
        let convert = |expression: &str| WindowsScheduler::translate_cron(expression);
        assert_eq!(convert("0 9 15 1 *").unwrap(), monthly(1, 15));
        assert_eq!(convert("0 9 15 jan,MAR *").unwrap(), monthly(5, 15));
        assert_eq!(convert("0 9 1 */3 *").unwrap(), monthly(585, 1));
        assert_eq!(convert("0 9 1 5/3 *").unwrap(), monthly(1168, 1));
        assert_eq!(convert("0 9 30 3-4 *").unwrap(), monthly(12, 30));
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
            WindowsSchedule::Daily {
                at: "09:00".into(),
                minutes: None
            }
        );
        let validation = scheduler().validate_trigger_translation(&SystemTaskTrigger::Cron {
            expression: "0 9 15 1 *".to_string(),
            timezone: None,
        });
        assert!(validation.valid);
        assert!(validation
            .native_representation
            .unwrap()
            .contains("\"months\":1"));
    }

    #[tokio::test]
    async fn update_preserves_id_and_disabled_status_even_after_rename() {
        let mut scheduler = scheduler();
        scheduler.api = std::sync::Arc::new(|request| {
            match request["operation"].as_str().unwrap() {
                "list" => {
                    assert_eq!(request["id"], "\\Cognia_DAILY");
                    Ok(
                        json!([{"id":"\\Cognia_daily","enabled":false,"state":1,"interactive_owner":true,"trigger_enabled":true,"title":"每日任务","xml":"<Task><Triggers><TimeTrigger><StartBoundary>2027-01-01T10:15:00Z</StartBoundary><Repetition><Interval>PT10M</Interval></Repetition></TimeTrigger></Triggers><Actions><Exec><Command>test.exe</Command></Exec></Actions></Task>"}]),
                    )
                }
                "update" => {
                    assert_eq!(request["id"], "\\Cognia_daily");
                    assert_eq!(request["definition"]["title"], "周报");
                    assert!(request["expectedXml"]
                        .as_str()
                        .unwrap()
                        .contains("<Interval>PT10M</Interval>"));
                    assert_eq!(request["definition"]["schedule"]["minutes"], 10);
                    assert_eq!(request["definition"]["enabled"], false);
                    Ok(acknowledgement(&request))
                }
                _ => panic!("Unexpected call"),
            }
        });
        let input = command_input(
            "周报",
            SystemTaskTrigger::Interval {
                seconds: 600,
                start_at: None,
            },
        );
        let task = scheduler.update_task("Cognia_DAILY", input).await.unwrap();
        assert_eq!(task.id, "\\Cognia_daily");
        assert_eq!(task.status, SystemTaskStatus::Disabled);
    }

    #[test]
    fn definition_is_complete_and_validated_before_anything_runs() {
        let interval = SystemTaskTrigger::Interval {
            seconds: 600,
            start_at: None,
        };
        let mut input = command_input("x", interval);
        let def = WindowsScheduler::prepare_definition(&mut input).unwrap();
        let SystemTaskTrigger::Interval {
            start_at: Some(start),
            ..
        } = input.trigger
        else {
            panic!("no interval start")
        };
        assert_eq!(
            def["schedule"],
            json!({"kind":"INTERVAL","minutes":10,"epoch":start.timestamp()})
        );
        assert_eq!(def["title"], "x");
        assert!(def["enabled"].as_bool().unwrap());
        assert_eq!(def["program"], "powershell.exe");
        assert!(def["arguments"]
            .as_str()
            .unwrap()
            .contains("-EncodedCommand"));

        let month_restricted = SystemTaskTrigger::Cron {
            expression: "0 9 * 1 *".to_string(),
            timezone: None,
        };
        let mut month_restricted = command_input("x", month_restricted);
        assert!(matches!(
            WindowsScheduler::prepare_definition(&mut month_restricted),
            Err(SchedulerError::InvalidCron(_))
        ));
        let mut bad_url = CreateSystemTaskInput {
            action: SystemTaskAction::OpenUrl {
                url: "javascript://x".to_string(),
            },
            ..command_input(
                "x",
                SystemTaskTrigger::Interval {
                    seconds: 600,
                    start_at: None,
                },
            )
        };
        assert!(matches!(
            WindowsScheduler::prepare_definition(&mut bad_url),
            Err(SchedulerError::InvalidConfig(_))
        ));
    }
}
