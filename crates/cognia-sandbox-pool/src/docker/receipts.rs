//! Run receipts for the Docker driver (ADR-0269 C8).
//!
//! A start learns most of its receipt before the agent runs: the limits the
//! container was created with, how long it waited for capacity, and whether
//! it started a new container or joined a running runtime. That goes in a
//! [`ReceiptDraft`]. [`LocalRunReceipt`] then samples the container while the
//! agent runs and, told by the runner registry that the process exited (and
//! before the container is removed), reads how the container ended and emits
//! the receipt.
//!
//! What it can read, and how sure it is:
//!
//! - **Memory peak**: `max_usage`, the cgroup's own high-water mark, where the
//!   daemon reports it (cgroup v1; an exact reading). On cgroup v2 the daemon
//!   leaves it unset, so the receipt carries the largest sampled `usage` less
//!   the reclaimable page cache, marked as sampled. The container's
//!   `memory.peak` file is not read: a Host in a container cannot reach the
//!   sandbox's cgroup, and the cgroup is gone once the container stops.
//! - **CPU time**: `total_usage` from the last sample before the exit. It is a
//!   cumulative counter, but the tail after the last sample is missing, so it
//!   is marked as sampled.
//! - **A session in a persistent runtime** shares its container with every
//!   other session, so it has no usage of its own to report.
//! - **Exit**: `State.OOMKilled` and `State.ExitCode` from inspect; a stop the
//!   registry was asked for reads as `stopped`, anything else as `completed`.
//!   `OOMKilled` says some process in the container was killed for memory
//!   since it started, so it names the run's end only when the run did not
//!   exit cleanly, and, in a runtime other sessions share, only when the
//!   session was killed (137) or left no code: another session's process may
//!   have been the one killed.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cognia_external_agent::container_backend::{ContainerExitState, SandboxDockerApi, UsageSample};
use cognia_external_agent::process::ExternalAgentEventSink;
use cognia_external_agent::sandbox_receipt::{
    now_ms, ExitReason, FilesRecovery, LimitDimension, Reading, ReceiptExit, ReceiptLimit,
    ReceiptRecovery, ReceiptStart, ReceiptUsage, ReceiptWait, RunObserver, RunnerExit,
    SandboxRunReceipt, SessionRecovery, StartKind, WaitReason,
};
use parking_lot::Mutex;

use crate::capacity::WaitReport;

/// How often a running sandbox is sampled for its receipt: the cadence E2B
/// samples its own sandboxes at, so receipts from both read alike.
#[cfg(not(test))]
const SAMPLE_EVERY: Duration = Duration::from_secs(5);
#[cfg(test)]
const SAMPLE_EVERY: Duration = Duration::from_millis(20);

const MIB: u64 = 1024 * 1024;

/// How long the final inspect may take before the receipt goes without it.
const EXIT_STATE_TIMEOUT: Duration = Duration::from_secs(10);

/// The exit code of a process the kernel killed (128 + SIGKILL).
const SIGKILLED: i64 = 137;

/// When a start was asked for: the receipt's wall-clock request time and the
/// monotonic clock its preparation time is measured on.
#[derive(Clone, Copy, Debug)]
pub(super) struct Requested {
    pub at_ms: u64,
    at: std::time::Instant,
}

impl Requested {
    pub(super) fn now() -> Self {
        Self {
            at_ms: now_ms(),
            at: std::time::Instant::now(),
        }
    }

    /// From the request to now, in milliseconds.
    pub(super) fn elapsed_ms(&self) -> u64 {
        elapsed_ms(self.at)
    }
}

/// The name a waiting placement gives `reason` (`waiting_placement`).
pub(super) fn reason_name(reason: WaitReason) -> &'static str {
    match reason {
        WaitReason::Ledger => "ledger",
        WaitReason::ProviderFull => "provider_full",
        WaitReason::Sessions => "sessions",
    }
}

/// How a start waited, from the last report its ledger gave it.
pub(super) fn waited(
    queued: Duration,
    reason: WaitReason,
    last: Option<&WaitReport>,
) -> Option<ReceiptWait> {
    let last = last?;
    Some(ReceiptWait {
        queued_ms: u64::try_from(queued.as_millis()).unwrap_or(u64::MAX),
        reason,
        band: last.band.into(),
        dimension: last
            .dimension
            .and_then(|dimension| serde_json::to_value(dimension).ok())
            .and_then(|value| value.as_str().map(str::to_owned)),
    })
}

/// The limits a local container was created with: its size class's CPU and
/// memory, both hard caps, and its root disk where the daemon applies one.
pub(super) fn local_limits(
    size: &cognia_environment::catalog::SizeClass,
    disk_enforced_mib: Option<u32>,
) -> Vec<ReceiptLimit> {
    vec![
        ReceiptLimit {
            dimension: LimitDimension::CpuMillis,
            requested: Some(u64::from(size.cpu_millis)),
            effective: Some(u64::from(size.cpu_millis)),
            enforced: true,
        },
        ReceiptLimit {
            dimension: LimitDimension::MemoryMib,
            requested: Some(u64::from(size.memory_mib)),
            effective: Some(u64::from(size.memory_mib)),
            enforced: true,
        },
        ReceiptLimit {
            dimension: LimitDimension::DiskMib,
            requested: Some(u64::from(size.ephemeral_storage_mib)),
            effective: disk_enforced_mib.map(u64::from),
            enforced: disk_enforced_mib.is_some(),
        },
    ]
}

/// What a start knows of its receipt before the agent runs.
#[derive(Clone, Debug)]
pub(super) struct ReceiptDraft {
    pub provider: String,
    pub driver: String,
    pub requested_at_ms: u64,
    pub limits: Vec<ReceiptLimit>,
    pub wait: Option<ReceiptWait>,
    pub start: ReceiptStart,
    pub files: FilesRecovery,
    pub processes: bool,
}

/// What the run is measured on.
pub(super) enum Measured {
    /// The run has the container to itself: sample it.
    Container,
    /// The run is one session in a runtime other sessions share.
    SharedRuntime,
}

#[derive(Default)]
struct Samples {
    count: u32,
    peak_used_bytes: u64,
    peak_max_bytes: Option<u64>,
    cpu_total_ns: Option<u64>,
}

impl Samples {
    fn add(&mut self, sample: UsageSample) {
        if sample.memory_used_bytes.is_none() && sample.cpu_total_ns.is_none() {
            return;
        }
        self.count += 1;
        if let Some(used) = sample.memory_used_bytes {
            self.peak_used_bytes = self.peak_used_bytes.max(used);
        }
        if let Some(max) = sample.memory_max_bytes {
            self.peak_max_bytes = Some(self.peak_max_bytes.unwrap_or(0).max(max));
        }
        if let Some(total) = sample.cpu_total_ns {
            self.cpu_total_ns = Some(self.cpu_total_ns.unwrap_or(0).max(total));
        }
    }

    fn usage(&self) -> ReceiptUsage {
        let peak_memory_mib = match self.peak_max_bytes {
            Some(max) => Reading::Exact { value: max / MIB },
            None if self.count > 0 && self.peak_used_bytes > 0 => Reading::Sampled {
                value: self.peak_used_bytes / MIB,
                samples: self.count,
            },
            None => Reading::unavailable("no_samples"),
        };
        let cpu_ms = match self.cpu_total_ns {
            Some(total) => Reading::Sampled {
                value: total / 1_000_000,
                samples: self.count,
            },
            None => Reading::unavailable("no_samples"),
        };
        ReceiptUsage {
            peak_memory_mib,
            cpu_ms,
        }
    }
}

/// One run's receipt in the making: samples its container while it runs and
/// emits the receipt once the runner registry says the process exited.
pub(super) struct LocalRunReceipt {
    agent_id: String,
    draft: ReceiptDraft,
    measured: Measured,
    api: Arc<dyn SandboxDockerApi>,
    sink: Arc<dyn ExternalAgentEventSink>,
    samples: Arc<Mutex<Samples>>,
    sampler: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl LocalRunReceipt {
    /// Start sampling `container` (when the run has it to itself).
    pub(super) fn start(
        agent_id: &str,
        container: &str,
        draft: ReceiptDraft,
        measured: Measured,
        api: Arc<dyn SandboxDockerApi>,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Arc<Self> {
        let samples = Arc::new(Mutex::new(Samples::default()));
        let sampler = matches!(measured, Measured::Container).then(|| {
            let api = Arc::clone(&api);
            let samples = Arc::clone(&samples);
            let container = container.to_string();
            tokio::spawn(async move {
                let mut every = tokio::time::interval(SAMPLE_EVERY);
                every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    every.tick().await;
                    match api.usage_sample(&container).await {
                        Ok(Some(sample)) => samples.lock().add(sample),
                        // Gone or stopped: nothing more to read.
                        Ok(None) => return,
                        Err(error) => {
                            log::debug!("usage sample of {container} failed: {error}");
                        }
                    }
                }
            })
        });
        Arc::new(Self {
            agent_id: agent_id.to_string(),
            draft,
            measured,
            api,
            sink,
            samples,
            sampler: Mutex::new(sampler),
        })
    }

    fn receipt(&self, exit: RunnerExit, state: Option<ContainerExitState>) -> SandboxRunReceipt {
        let shared = matches!(self.measured, Measured::SharedRuntime);
        // A shared runtime's own exit code is not the session's.
        let code = exit
            .code
            .or(state.filter(|_| !shared).and_then(|state| state.exit_code));
        let oom = state.is_some_and(|state| state.oom_killed)
            && if shared {
                matches!(code, None | Some(SIGKILLED))
            } else {
                code != Some(0)
            };
        let reason = if oom {
            ExitReason::OomKilled
        } else if exit.stop_requested {
            ExitReason::Stopped
        } else {
            ExitReason::Completed
        };
        let code = code.and_then(|code| i32::try_from(code).ok());
        let usage = match self.measured {
            Measured::Container => self.samples.lock().usage(),
            Measured::SharedRuntime => ReceiptUsage {
                peak_memory_mib: Reading::unavailable("shared_runtime"),
                cpu_ms: Reading::unavailable("shared_runtime"),
            },
        };
        SandboxRunReceipt {
            provider: self.draft.provider.clone(),
            driver: self.draft.driver.clone(),
            requested_at_ms: self.draft.requested_at_ms,
            ended_at_ms: now_ms(),
            limits: self.draft.limits.clone(),
            wait: self.draft.wait.clone(),
            start: self.draft.start.clone(),
            usage,
            exit: ReceiptExit {
                reason,
                code,
                detail: None,
            },
            recovery: ReceiptRecovery {
                files: self.draft.files,
                agent_session: SessionRecovery::AgentProtocol,
                processes: self.draft.processes,
            },
        }
    }
}

#[async_trait]
impl RunObserver for LocalRunReceipt {
    async fn exited(&self, container: &str, exit: RunnerExit) {
        if let Some(sampler) = self.sampler.lock().take() {
            sampler.abort();
        }
        // The container's removal, and with it the run's lease, waits on this
        // read, so a daemon that does not answer costs the receipt its exit
        // state, never the lease.
        let state =
            match tokio::time::timeout(EXIT_STATE_TIMEOUT, self.api.exit_state(container)).await {
                Ok(Ok(state)) => state,
                Ok(Err(error)) => {
                    log::debug!("exit state of {container} could not be read: {error}");
                    None
                }
                Err(_) => {
                    log::debug!("exit state of {container} timed out");
                    None
                }
            };
        let receipt = self.receipt(exit, state);
        self.sink.sandbox_receipt(&self.agent_id, &receipt);
    }
}

impl Drop for LocalRunReceipt {
    fn drop(&mut self) {
        if let Some(sampler) = self.sampler.get_mut().take() {
            sampler.abort();
        }
    }
}

/// How long since `asked`, in milliseconds.
pub(super) fn elapsed_ms(asked: std::time::Instant) -> u64 {
    u64::try_from(asked.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// A start's draft on the local driver, once its agent's process runs.
pub(super) fn local_draft(
    driver: &str,
    requested: Requested,
    limits: Vec<ReceiptLimit>,
    wait: Option<ReceiptWait>,
    kind: StartKind,
    files: FilesRecovery,
) -> ReceiptDraft {
    ReceiptDraft {
        provider: super::leases::LOCAL_PROVIDER.to_string(),
        driver: driver.to_string(),
        requested_at_ms: requested.at_ms,
        limits,
        wait,
        start: ReceiptStart {
            kind,
            prepare_ms: requested.elapsed_ms(),
        },
        files,
        processes: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capacity::{Dimension, Origin};
    use cognia_external_agent::spawn_authority::ExecutionOrigin;

    fn exit(code: Option<i64>, stop_requested: bool) -> RunnerExit {
        RunnerExit {
            code,
            stop_requested,
        }
    }

    #[test]
    fn a_wait_reads_from_the_last_report_the_ledger_gave() {
        assert_eq!(
            waited(Duration::from_secs(3), WaitReason::Ledger, None),
            None
        );
        let report = WaitReport {
            position: 2,
            dimension: Some(Dimension::MemoryMib),
            band: Origin::Person,
        };
        assert_eq!(
            waited(
                Duration::from_millis(1500),
                WaitReason::Sessions,
                Some(&report)
            ),
            Some(ReceiptWait {
                queued_ms: 1500,
                reason: WaitReason::Sessions,
                band: ExecutionOrigin::Person,
                dimension: Some("memoryMib".into()),
            })
        );
        assert_eq!(reason_name(WaitReason::ProviderFull), "provider_full");
    }

    #[test]
    fn a_local_container_holds_cpu_and_memory_and_its_disk_only_where_capped() {
        let size = cognia_environment::catalog::SizeClass {
            id: "small".into(),
            label: "Small".into(),
            cpu_millis: 1500,
            memory_mib: 4096,
            ephemeral_storage_mib: 10240,
            volume_mib: 0,
            gpu: None,
        };
        let limits = local_limits(&size, None);
        assert_eq!(limits[0].effective, Some(1500));
        assert!(limits[0].enforced && limits[1].enforced);
        assert_eq!(
            (limits[2].requested, limits[2].effective, limits[2].enforced),
            (Some(10240), None, false)
        );
        assert!(local_limits(&size, Some(10240))[2].enforced);
    }

    #[test]
    fn usage_is_exact_where_the_cgroup_keeps_a_peak_and_sampled_otherwise() {
        let mut v2 = Samples::default();
        for used in [100, 300, 200] {
            v2.add(UsageSample {
                cpu_total_ns: Some(used * 10_000_000),
                memory_used_bytes: Some(used * MIB),
                memory_max_bytes: None,
            });
        }
        assert_eq!(
            v2.usage(),
            ReceiptUsage {
                peak_memory_mib: Reading::Sampled {
                    value: 300,
                    samples: 3
                },
                cpu_ms: Reading::Sampled {
                    value: 3000,
                    samples: 3
                },
            }
        );
        let mut v1 = Samples::default();
        v1.add(UsageSample {
            cpu_total_ns: None,
            memory_used_bytes: Some(100 * MIB),
            memory_max_bytes: Some(700 * MIB),
        });
        assert_eq!(v1.usage().peak_memory_mib, Reading::Exact { value: 700 });
        assert_eq!(v1.usage().cpu_ms, Reading::unavailable("no_samples"));
        // A stopped container's empty sample counts for nothing.
        let mut none = Samples::default();
        none.add(UsageSample::default());
        assert_eq!(
            none.usage().peak_memory_mib,
            Reading::unavailable("no_samples")
        );
    }

    struct Recorded(Mutex<Vec<SandboxRunReceipt>>);
    impl ExternalAgentEventSink for Recorded {
        fn stdout_line(&self, _: &str, _: &str) {}
        fn stderr_line(&self, _: &str, _: &str) {}
        fn exited(&self, _: &str, _: Option<i32>, _: Option<String>) {}
        fn sandbox_receipt(&self, _: &str, receipt: &SandboxRunReceipt) {
            self.0.lock().push(receipt.clone());
        }
    }

    fn draft() -> ReceiptDraft {
        local_draft(
            "docker",
            Requested::now(),
            Vec::new(),
            None,
            StartKind::New,
            FilesRecovery::WorkspaceOnly,
        )
    }

    fn observed(measured: Measured) -> Arc<LocalRunReceipt> {
        let api: Arc<dyn SandboxDockerApi> =
            cognia_external_agent::container_backend::test_support::FakeContainerApi::new();
        let sink: Arc<dyn ExternalAgentEventSink> = Arc::new(Recorded(Mutex::new(Vec::new())));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // The sampler is never polled: the runtime is not driven again.
        rt.block_on(async { LocalRunReceipt::start("a", "c", draft(), measured, api, sink) })
    }

    const OOM: ContainerExitState = ContainerExitState {
        exit_code: Some(137),
        oom_killed: true,
    };

    #[test]
    fn the_exit_reason_is_the_oom_killer_then_a_requested_stop_then_completion() {
        let own = observed(Measured::Container);
        // The container's own code stands in when the runner saw none.
        let killed = own.receipt(exit(None, true), Some(OOM));
        assert_eq!(
            (killed.exit.reason, killed.exit.code),
            (ExitReason::OomKilled, Some(137))
        );
        // A child killed for memory while the agent still exited cleanly.
        let clean = own.receipt(exit(Some(0), false), Some(OOM));
        assert_eq!(clean.exit.reason, ExitReason::Completed);
        let stopped = own.receipt(exit(Some(143), true), None);
        assert_eq!(
            (stopped.exit.reason, stopped.exit.code),
            (ExitReason::Stopped, Some(143))
        );
        let done = own.receipt(exit(Some(0), false), None);
        assert_eq!(done.exit.reason, ExitReason::Completed);
        assert_eq!(done.usage.cpu_ms, Reading::unavailable("no_samples"));
        assert_eq!(done.recovery.files, FilesRecovery::WorkspaceOnly);
        assert_eq!(done.recovery.agent_session, SessionRecovery::AgentProtocol);
    }

    #[test]
    fn a_shared_runtime_blames_memory_only_on_a_killed_session() {
        let shared = observed(Measured::SharedRuntime);
        let running = ContainerExitState {
            exit_code: Some(0),
            oom_killed: true,
        };
        // Another session was killed; this one failed on its own.
        let failed = shared.receipt(exit(Some(1), false), Some(running));
        assert_eq!(
            (failed.exit.reason, failed.exit.code),
            (ExitReason::Completed, Some(1))
        );
        let killed = shared.receipt(exit(Some(137), false), Some(running));
        assert_eq!(killed.exit.reason, ExitReason::OomKilled);
        // The runtime's own code is never the session's.
        let silent = shared.receipt(exit(None, false), Some(running));
        assert_eq!(
            (silent.exit.reason, silent.exit.code),
            (ExitReason::OomKilled, None)
        );
        assert_eq!(
            silent.usage.peak_memory_mib,
            Reading::unavailable("shared_runtime")
        );
    }
}
