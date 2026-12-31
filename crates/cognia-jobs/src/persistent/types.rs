//! What a persistent process is, as stored and as reported.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// What one instance belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessScope {
    /// One workspace root.
    Workspace,
    /// This installation.
    App,
}

impl ProcessScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Workspace => "workspace",
            Self::App => "app",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "workspace" => Some(Self::Workspace),
            "app" => Some(Self::App),
            _ => None,
        }
    }
}

/// Which instance is meant. Two requests with equal keys mean the same process.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceKey {
    pub account_id: String,
    /// Who declared the process. Opaque here.
    pub owner_id: String,
    pub declaration_id: String,
    pub scope: ProcessScope,
    /// The directory that the scope stands for.
    pub root: String,
    /// Allows several instances in one scope. Empty without one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessState {
    Starting,
    Ready,
    /// Runs, but its check fails. Never stopped or restarted for that.
    Unhealthy,
    Stopping,
    /// Ended because somebody stopped it.
    Stopped,
    /// Ended on its own after it had been ready.
    Exited,
    /// Never became ready, broke a rule, or could not be proven to have ended.
    Failed,
}

impl ProcessState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Unhealthy => "unhealthy",
            Self::Stopping => "stopping",
            Self::Stopped => "stopped",
            Self::Exited => "exited",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [
            Self::Starting,
            Self::Ready,
            Self::Unhealthy,
            Self::Stopping,
            Self::Stopped,
            Self::Exited,
            Self::Failed,
        ]
        .into_iter()
        .find(|state| state.as_str() == raw)
    }

    /// Whether a process of this instance runs.
    pub fn is_live(self) -> bool {
        matches!(
            self,
            Self::Starting | Self::Ready | Self::Unhealthy | Self::Stopping
        )
    }

    /// Whether the instance is checked: live, and nobody is stopping it.
    pub fn is_watched(self) -> bool {
        matches!(self, Self::Starting | Self::Ready | Self::Unhealthy)
    }
}

/// Why a start was refused, or why an instance is in its state. A closed list
/// that the interface translates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessReason {
    /// Not on this system or in this kind of session.
    NotSupported,
    PermissionDenied,
    ApprovalDeclined,
    ProgramNotFound,
    DirectoryOutsideWorkspace,
    SandboxedSession,
    LimitReached,
    PortsExhausted,
    PortInUse,
    RunningWithOtherOptions,
    StartTimeout,
    ExitedBeforeReady,
    ExposedWithoutDeclaration,
    ListenerNotOwned,
    ListenerToolMissing,
    CheckFailed,
    OutputFlood,
    /// The app that ran it ended without stopping it.
    Interrupted,
    HandoverExpired,
    StopUnconfirmed,
    /// Its plugin, account or workspace is gone.
    OwnerRemoved,
    /// The process takes no input: it never did, or its input has ended.
    InputClosed,
}

impl ProcessReason {
    pub fn as_str(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_default()
    }

    pub fn parse(raw: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(raw.to_string())).ok()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Exposure {
    /// Reachable from this machine only.
    #[default]
    Loopback,
    /// May listen on other interfaces. Needs a warning at every start.
    Network,
}

/// How the Host finds out that the process is up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReadyCheck {
    #[serde(rename_all = "camelCase")]
    Http {
        port: String,
        path: String,
        /// Any status from 200 to 399 when absent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body_includes: Option<String>,
    },
    Listen {
        port: String,
    },
    Output {
        pattern: String,
    },
    #[serde(rename_all = "camelCase")]
    Alive {
        after_ms: u64,
    },
}

impl ReadyCheck {
    /// The port that answers the check, if one does.
    pub fn port(&self) -> Option<&str> {
        match self {
            Self::Http { port, .. } | Self::Listen { port } => Some(port),
            Self::Output { .. } | Self::Alive { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum StopSignal {
    #[default]
    #[serde(rename = "SIGTERM")]
    Terminate,
    #[serde(rename = "SIGINT")]
    Interrupt,
}

/// Whether the owner writes to the process.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stdin {
    /// The process finds the end of its input at once.
    #[default]
    Closed,
    /// The Host holds the other end of the pipe, and of the one for standard
    /// output. The process therefore cannot outlive it.
    Open,
}

/// What a reader wants to see.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputStream {
    /// Standard output and error together, as the user sees them.
    #[default]
    Log,
    /// Standard output alone, of a process with an open input.
    Stdout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputQuery {
    pub stream: OutputStream,
    pub from_offset: u64,
    pub max_bytes: usize,
    /// How long to wait for text when there is none yet.
    pub wait: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortRequest {
    pub name: String,
    /// Tried first, then a leased port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred: Option<u16>,
    /// For a program whose port cannot be changed. No other port is tried.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed: Option<u16>,
}

/// The leased ports of the scope's directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortBlock {
    pub first: u16,
    pub count: u16,
}

/// Text that may contain an assigned port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Template {
    Text(String),
    Port { name: String, prefix: String },
}

impl Template {
    pub(crate) fn render(&self, ports: &BTreeMap<String, u16>) -> Option<String> {
        match self {
            Self::Text(text) => Some(text.clone()),
            Self::Port { name, prefix } => ports.get(name).map(|port| format!("{prefix}{port}")),
        }
    }
}

/// What outlives the start: it is stored, so that the next Host can go on
/// checking and stopping the process. Holds no argument and no environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRules {
    pub ready: ReadyCheck,
    #[serde(default)]
    pub exposure: Exposure,
    pub start_timeout_ms: u64,
    #[serde(default)]
    pub stop_signal: StopSignal,
    pub stop_timeout_ms: u64,
    #[serde(default)]
    pub stdin: Stdin,
}

/// One start, resolved by the caller. The caller has checked the grant and the
/// approval, and knows what the program and its arguments mean.
#[derive(Debug, Clone)]
pub struct StartPlan {
    pub key: InstanceKey,
    pub label: String,
    /// Names the declaration's content. The next Host compares it before it
    /// lets a process go on that an earlier one started.
    pub declaration_digest: String,
    /// Names the parameter values. A running instance with other values is not
    /// the one that was asked for.
    pub options_digest: String,
    /// The parameter values, kept for whoever wants to repeat the start.
    pub options: Option<serde_json::Value>,
    pub program: String,
    pub args: Vec<Template>,
    pub cwd: PathBuf,
    /// Complete: the child inherits nothing but the Host's proxy settings.
    pub env: BTreeMap<String, Template>,
    pub ports: Vec<PortRequest>,
    pub port_block: Option<PortBlock>,
    pub rules: ProcessRules,
}

/// An instance as stored and as returned over every surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRecord {
    pub instance_id: String,
    #[serde(flatten)]
    pub key: InstanceKey,
    pub label: String,
    /// The command line, for display.
    pub command: String,
    pub cwd: String,
    pub declaration_digest: String,
    pub options_digest: String,
    /// See [`StartPlan::options`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<serde_json::Value>,
    pub state: ProcessState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProcessReason>,
    /// Technical text that explains the reason. Not translated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub ports: BTreeMap<String, u16>,
    pub rules: ProcessRules,
    /// The job that runs or ran it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    /// Unknown after a handover, and for a process that was stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// Bytes at the start of the output that can no longer be read.
    pub output_offset: u64,
    /// Set while the process waits for the next Host to confirm it. It is
    /// stopped when nobody does before then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released_until: Option<i64>,
    /// Grows with every change, so that a reader can drop an older event.
    pub revision: u64,
    /// This state is not stored yet, so a crash now would forget it. It is
    /// stored again and again until that works.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unsaved: bool,
}

/// A slice of an instance's output, addressed by byte offset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessOutput {
    pub text: String,
    pub from_offset: u64,
    pub next_offset: u64,
    pub has_more: bool,
    /// The process has ended, and nothing follows after `next_offset`.
    pub ended: bool,
    /// The start that wrote it. Offsets begin at 0 with every start.
    pub started_at: i64,
}

/// A start or stop that was refused. An instance that exists carries its reason
/// itself, so this is only for requests that lead to none.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{}: {detail}", .reason.as_str())]
pub struct ProcessRefusal {
    pub reason: ProcessReason,
    pub detail: String,
}

impl ProcessRefusal {
    pub fn new(reason: ProcessReason, detail: impl Into<String>) -> Self {
        Self {
            reason,
            detail: detail.into(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PersistentError {
    #[error(transparent)]
    Refused(#[from] ProcessRefusal),
    #[error("no persistent process with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Job(#[from] crate::types::JobError),
}

pub type PersistentResult<T> = std::result::Result<T, PersistentError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states_and_reasons_keep_their_names() {
        for state in [
            "starting",
            "ready",
            "unhealthy",
            "stopping",
            "stopped",
            "exited",
            "failed",
        ] {
            assert_eq!(ProcessState::parse(state).unwrap().as_str(), state);
        }
        assert_eq!(ProcessState::parse("other"), None);
        for reason in [
            "port_in_use",
            "exposed_without_declaration",
            "stop_unconfirmed",
            "input_closed",
        ] {
            assert_eq!(ProcessReason::parse(reason).unwrap().as_str(), reason);
        }
        assert_eq!(ProcessReason::parse("other"), None);
    }

    #[test]
    fn only_a_process_that_nobody_stops_is_watched() {
        assert!(ProcessState::Stopping.is_live());
        assert!(!ProcessState::Stopping.is_watched());
        assert!(ProcessState::Unhealthy.is_watched());
        assert!(!ProcessState::Failed.is_live());
    }

    #[test]
    fn the_declared_check_reads_the_manifest_form() {
        let check: ReadyCheck = serde_json::from_value(serde_json::json!({
            "kind": "http", "port": "http", "path": "/status", "bodyIncludes": "ok"
        }))
        .unwrap();
        assert_eq!(check.port(), Some("http"));
        let check: ReadyCheck =
            serde_json::from_value(serde_json::json!({ "kind": "alive", "afterMs": 500 })).unwrap();
        assert_eq!(check, ReadyCheck::Alive { after_ms: 500 });
        assert_eq!(check.port(), None);
    }

    #[test]
    fn rules_from_before_the_open_input_read_as_closed() {
        let rules: ProcessRules = serde_json::from_value(serde_json::json!({
            "ready": { "kind": "alive", "afterMs": 1 },
            "startTimeoutMs": 1,
            "stopTimeoutMs": 1
        }))
        .unwrap();
        assert_eq!(rules.stdin, Stdin::Closed);
        assert_eq!(serde_json::to_value(Stdin::Open).unwrap(), "open");
        assert_eq!(
            serde_json::to_value(OutputStream::Stdout).unwrap(),
            "stdout"
        );
    }

    #[test]
    fn a_template_puts_the_port_behind_its_prefix() {
        let ports = BTreeMap::from([("http".to_string(), 4100)]);
        let token = Template::Port {
            name: "http".into(),
            prefix: "--port=".into(),
        };
        assert_eq!(token.render(&ports).as_deref(), Some("--port=4100"));
        assert_eq!(token.render(&BTreeMap::new()), None);
    }
}
