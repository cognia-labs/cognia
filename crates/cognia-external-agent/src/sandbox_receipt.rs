//! What one sandboxed run got and did (ADR-0269 C8).
//!
//! The placement (ADR-0182) answers where a start runs and what it was
//! admitted with, before the agent does anything. The receipt closes the run:
//! the limits that actually held, how long the start queued for capacity,
//! whether it started cold, what it used, why it ended, and what of it
//! survives. A driver emits one per run through
//! [`crate::process::ExternalAgentEventSink::sandbox_receipt`], once the
//! agent's process has exited and while the driver can still read the
//! sandbox's final state.
//!
//! Every usage figure says where it came from: an exact counter, a sample, or
//! nothing at all with the reason. A receipt never shows a number the driver
//! did not read.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::spawn_authority::ExecutionOrigin;

/// One sandboxed run, as the driver that ran it saw it end.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxRunReceipt {
    /// `local` for the Host's own driver, else the provider member's id.
    pub provider: String,
    pub driver: String,
    /// Unix milliseconds when the start was asked for, and when the run ended.
    pub requested_at_ms: u64,
    pub ended_at_ms: u64,
    /// The limits the run was held to, one per dimension the driver applies.
    pub limits: Vec<ReceiptLimit>,
    /// How the start waited for capacity; absent when it did not wait.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<ReceiptWait>,
    pub start: ReceiptStart,
    pub usage: ReceiptUsage,
    pub exit: ReceiptExit,
    pub recovery: ReceiptRecovery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LimitDimension {
    CpuMillis,
    MemoryMib,
    DiskMib,
    LifetimeSecs,
}

/// One limit: what the admitted size class asked for, what the driver
/// applied, and whether the runtime holds the run to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptLimit {
    pub dimension: LimitDimension,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested: Option<u64>,
    /// Absent when the driver applied nothing in this dimension.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective: Option<u64>,
    pub enforced: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReason {
    /// This Host's share of the provider was full.
    Ledger,
    /// The provider itself said it was full.
    ProviderFull,
    /// The workspace runtime already served as many sessions as it may.
    Sessions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptWait {
    pub queued_ms: u64,
    pub reason: WaitReason,
    pub band: ExecutionOrigin,
    /// The ledger dimension it last waited on (`cpuMillis`, …); absent when it
    /// waited only behind earlier starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StartKind {
    /// A new sandbox was created for the run (cold).
    New,
    /// The run joined a persistent runtime that was already running (warm).
    WarmRuntime,
    /// The run started a persistent runtime that had stopped again: its
    /// files were there, its processes were not.
    ResumedRuntime,
    /// The sandbox was resumed or restored from a snapshot.
    RestoredSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptStart {
    pub kind: StartKind,
    /// From the start being asked for to the agent's process running, wait
    /// included.
    pub prepare_ms: u64,
}

/// One usage figure and where it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum Reading {
    /// A counter the runtime keeps for the run's whole life.
    Exact { value: u64 },
    /// The largest (or last) of periodic samples; the true figure may be
    /// higher.
    Sampled { value: u64, samples: u32 },
    /// Not read, and why: `no_samples`, `shared_runtime`, `not_reported`.
    Unavailable { reason: String },
}

impl Reading {
    pub fn unavailable(reason: &str) -> Self {
        Self::Unavailable {
            reason: reason.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptUsage {
    pub peak_memory_mib: Reading,
    /// CPU time consumed, in milliseconds.
    pub cpu_ms: Reading,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExitReason {
    /// The agent's process ended on its own.
    Completed,
    /// Someone asked for the run to stop.
    Stopped,
    /// The kernel killed it for exceeding its memory limit.
    OomKilled,
    /// The provider evicted it (node pressure).
    Evicted,
    /// It ran past its lifetime deadline.
    Deadline,
    /// It was idle and the driver reclaimed it.
    IdleReclaimed,
    /// The provider lost or removed the sandbox for its own reasons.
    ProviderLost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptExit {
    pub reason: ExitReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    /// What the driver reported, verbatim, for a reason it named.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilesRecovery {
    /// The sandbox's own files are kept (a stopped container, a paused VM).
    Kept,
    /// Only the mounted workspace outlives the sandbox.
    WorkspaceOnly,
    /// Nothing written in the sandbox survives it.
    Lost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRecovery {
    /// Whether the agent's conversation resumes is up to the agent's own
    /// protocol (a session id it can reopen), not the sandbox.
    AgentProtocol,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRecovery {
    pub files: FilesRecovery,
    pub agent_session: SessionRecovery,
    /// Whether the run's processes can continue where they stopped.
    pub processes: bool,
}

/// How a runner's process ended, as its registry saw it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunnerExit {
    pub code: Option<i64>,
    /// A kill was asked for before the process ended.
    pub stop_requested: bool,
}

/// Told once a runner's process exited, before its sandbox is cleaned up, so
/// the driver that started it can still read the sandbox's final state and
/// emit the run's receipt.
#[async_trait]
pub trait RunObserver: Send + Sync {
    async fn exited(&self, container_id: &str, exit: RunnerExit);
}

/// Now, in Unix milliseconds.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// A receipt with every part filled, for tests across the crate.
#[cfg(test)]
pub(crate) fn sample() -> SandboxRunReceipt {
    SandboxRunReceipt {
        provider: "local".into(),
        driver: "docker".into(),
        requested_at_ms: 1_000,
        ended_at_ms: 61_000,
        limits: vec![ReceiptLimit {
            dimension: LimitDimension::DiskMib,
            requested: Some(10_240),
            effective: None,
            enforced: false,
        }],
        wait: Some(ReceiptWait {
            queued_ms: 2_500,
            reason: WaitReason::ProviderFull,
            band: ExecutionOrigin::Person,
            dimension: Some("cpuMillis".into()),
        }),
        start: ReceiptStart {
            kind: StartKind::WarmRuntime,
            prepare_ms: 4_000,
        },
        usage: ReceiptUsage {
            peak_memory_mib: Reading::Sampled {
                value: 812,
                samples: 11,
            },
            cpu_ms: Reading::unavailable("shared_runtime"),
        },
        exit: ReceiptExit {
            reason: ExitReason::OomKilled,
            code: Some(137),
            detail: None,
        },
        recovery: ReceiptRecovery {
            files: FilesRecovery::WorkspaceOnly,
            agent_session: SessionRecovery::AgentProtocol,
            processes: false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn receipt() -> SandboxRunReceipt {
        sample()
    }

    // The TypeScript reader (`lib/sandbox/run-receipt.ts`) parses exactly
    // this shape; a renamed field here would show as a blank receipt there.
    #[test]
    fn a_receipt_has_the_wire_shape_the_app_reads() {
        let wire = serde_json::to_value(receipt()).unwrap();
        assert_eq!(
            wire,
            json!({
                "provider": "local",
                "driver": "docker",
                "requestedAtMs": 1000,
                "endedAtMs": 61000,
                "limits": [{"dimension": "diskMib", "requested": 10240, "enforced": false}],
                "wait": {
                    "queuedMs": 2500,
                    "reason": "provider_full",
                    "band": "person",
                    "dimension": "cpuMillis",
                },
                "start": {"kind": "warm_runtime", "prepareMs": 4000},
                "usage": {
                    "peakMemoryMib": {"source": "sampled", "value": 812, "samples": 11},
                    "cpuMs": {"source": "unavailable", "reason": "shared_runtime"},
                },
                "exit": {"reason": "oom_killed", "code": 137},
                "recovery": {
                    "files": "workspace_only",
                    "agentSession": "agent_protocol",
                    "processes": false,
                },
            })
        );
        let back: SandboxRunReceipt = serde_json::from_value(wire).unwrap();
        assert_eq!(back, receipt());
    }

    #[test]
    fn now_is_after_the_epoch() {
        assert!(now_ms() > 1_700_000_000_000);
    }
}
