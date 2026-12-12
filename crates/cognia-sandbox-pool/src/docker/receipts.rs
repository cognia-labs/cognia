//! Run receipts for the sandbox drivers (ADR-0269 C8).
//!
//! A start learns most of its receipt before the agent runs: the limits the
//! sandbox was created with, how long it waited for capacity, and whether it
//! started a new sandbox or joined a running runtime. That goes in a
//! [`ReceiptDraft`]. [`RunReceipt`] then samples the sandbox while the agent
//! runs and, told by the runner registry that the process exited (and before
//! the sandbox is removed), reads how it ended and emits the receipt. The
//! local Docker driver and every remote provider share it; each answers
//! [`SandboxDockerApi::exit_state`] and [`SandboxDockerApi::usage_sample`]
//! from its own API.
//!
//! What the local driver can read, and how sure it is:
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
//!
//! On every driver an end the provider names (an eviction, a deadline, a
//! sandbox it lost) comes first, whatever the process did; and a sandbox that
//! is gone when the process ended, with no exit code and no stop asked for,
//! was lost (`provider_lost`). A provider that reports CPU as a rate (the
//! Kubernetes metrics API, E2B) has its rate integrated over the sampling
//! interval, marked as sampled.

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

/// The limits a remote instance was provisioned with: its size class's CPU,
/// memory and disk, which the provider holds it to, and its hard lifetime.
pub(super) fn remote_limits(
    size: &cognia_environment::catalog::SizeClass,
    lifetime: Duration,
) -> Vec<ReceiptLimit> {
    let held = |dimension, value: u64| ReceiptLimit {
        dimension,
        requested: Some(value),
        effective: Some(value),
        enforced: true,
    };
    vec![
        held(LimitDimension::CpuMillis, u64::from(size.cpu_millis)),
        held(LimitDimension::MemoryMib, u64::from(size.memory_mib)),
        held(
            LimitDimension::DiskMib,
            u64::from(size.ephemeral_storage_mib),
        ),
        held(LimitDimension::LifetimeSecs, lifetime.as_secs()),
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
    /// CPU time estimated from reported rates, each held for one interval.
    cpu_from_rate_ms: Option<u64>,
}

impl Samples {
    fn add(&mut self, sample: UsageSample) {
        if sample.memory_used_bytes.is_none()
            && sample.cpu_total_ns.is_none()
            && sample.cpu_millicores.is_none()
        {
            return;
        }
        self.count += 1;
        if let Some(millicores) = sample.cpu_millicores {
            let interval_ms = u64::try_from(SAMPLE_EVERY.as_millis()).unwrap_or(u64::MAX);
            let used = millicores.saturating_mul(interval_ms) / 1000;
            self.cpu_from_rate_ms = Some(self.cpu_from_rate_ms.unwrap_or(0).saturating_add(used));
        }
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
        let cpu_ms = match (self.cpu_total_ns, self.cpu_from_rate_ms) {
            (Some(total), _) => Reading::Sampled {
                value: total / 1_000_000,
                samples: self.count,
            },
            (None, Some(estimate)) => Reading::Sampled {
                value: estimate,
                samples: self.count,
            },
            (None, None) => Reading::unavailable("no_samples"),
        };
        ReceiptUsage {
            peak_memory_mib,
            cpu_ms,
        }
    }
}

/// One run's receipt in the making: samples its sandbox while it runs and
/// emits the receipt once the runner registry says the process exited.
pub(super) struct RunReceipt {
    agent_id: String,
    /// The sandbox it measures and reads the end of. A remote runner's
    /// process handle need not carry the instance's id, so the receipt keeps
    /// the one it was started on.
    container: String,
    draft: ReceiptDraft,
    measured: Measured,
    api: Arc<dyn SandboxDockerApi>,
    sink: Arc<dyn ExternalAgentEventSink>,
    samples: Arc<Mutex<Samples>>,
    sampler: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl RunReceipt {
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
            container: container.to_string(),
            draft,
            measured,
            api,
            sink,
            samples,
            sampler: Mutex::new(sampler),
        })
    }

    /// The receipt for a run that ended as `exit` says, its sandbox in
    /// `state`; `gone` when the driver answered that the sandbox no longer
    /// exists (not when it could not be asked).
    fn receipt(
        &self,
        exit: RunnerExit,
        state: Option<ContainerExitState>,
        gone: bool,
    ) -> SandboxRunReceipt {
        let shared = matches!(self.measured, Measured::SharedRuntime);
        // A shared runtime's own exit code is not the session's.
        let code = exit.code.or(state
            .as_ref()
            .filter(|_| !shared)
            .and_then(|state| state.exit_code));
        let oom = state.as_ref().is_some_and(|state| state.oom_killed)
            && if shared {
                matches!(code, None | Some(SIGKILLED))
            } else {
                code != Some(0)
            };
        let (reason, detail) = match state.and_then(|state| state.ended) {
            Some(end) => (end.reason, end.detail),
            None if oom => (ExitReason::OomKilled, None),
            None if exit.stop_requested => (ExitReason::Stopped, None),
            None if gone && code.is_none() => {
                (ExitReason::ProviderLost, Some("instance_gone".to_string()))
            }
            None => (ExitReason::Completed, None),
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
                detail,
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
impl RunObserver for RunReceipt {
    async fn exited(&self, _runner: &str, exit: RunnerExit) {
        let container = self.container.as_str();
        if let Some(sampler) = self.sampler.lock().take() {
            sampler.abort();
        }
        // The container's removal, and with it the run's lease, waits on this
        // read, so a daemon that does not answer costs the receipt its exit
        // state, never the lease.
        let (state, gone) =
            match tokio::time::timeout(EXIT_STATE_TIMEOUT, self.api.exit_state(container)).await {
                Ok(Ok(state)) => {
                    let gone = state.is_none();
                    (state, gone)
                }
                Ok(Err(error)) => {
                    log::debug!("exit state of {container} could not be read: {error}");
                    (None, false)
                }
                Err(_) => {
                    log::debug!("exit state of {container} timed out");
                    (None, false)
                }
            };
        let receipt = self.receipt(exit, state, gone);
        self.sink.sandbox_receipt(&self.agent_id, &receipt);
    }
}

impl Drop for RunReceipt {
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

/// A start's draft, once its agent's process runs.
pub(super) fn draft(
    provider: &str,
    driver: &str,
    requested: Requested,
    limits: Vec<ReceiptLimit>,
    wait: Option<ReceiptWait>,
    kind: StartKind,
    files: FilesRecovery,
) -> ReceiptDraft {
    ReceiptDraft {
        provider: provider.to_string(),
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
                ..UsageSample::default()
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
            memory_used_bytes: Some(100 * MIB),
            memory_max_bytes: Some(700 * MIB),
            ..UsageSample::default()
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

    #[test]
    fn a_reported_cpu_rate_is_held_for_one_interval_each() {
        let mut rated = Samples::default();
        for millicores in [500, 1500] {
            rated.add(UsageSample {
                memory_used_bytes: Some(64 * MIB),
                cpu_millicores: Some(millicores),
                ..UsageSample::default()
            });
        }
        let interval_ms = u64::try_from(SAMPLE_EVERY.as_millis()).unwrap();
        assert_eq!(
            rated.usage().cpu_ms,
            Reading::Sampled {
                value: 2000 * interval_ms / 1000,
                samples: 2
            }
        );
    }

    #[test]
    fn a_remote_instance_is_held_to_its_size_class_and_lifetime() {
        let size = cognia_environment::catalog::SizeClass {
            id: "small".into(),
            label: "Small".into(),
            cpu_millis: 2000,
            memory_mib: 8192,
            ephemeral_storage_mib: 20480,
            volume_mib: 0,
            gpu: None,
        };
        let limits = remote_limits(&size, Duration::from_secs(7200));
        assert_eq!(
            limits
                .iter()
                .map(|limit| (limit.dimension, limit.effective, limit.enforced))
                .collect::<Vec<_>>(),
            vec![
                (LimitDimension::CpuMillis, Some(2000), true),
                (LimitDimension::MemoryMib, Some(8192), true),
                (LimitDimension::DiskMib, Some(20480), true),
                (LimitDimension::LifetimeSecs, Some(7200), true),
            ]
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
        super::draft(
            "local",
            "docker",
            Requested::now(),
            Vec::new(),
            None,
            StartKind::New,
            FilesRecovery::WorkspaceOnly,
        )
    }

    fn observed(measured: Measured) -> Arc<RunReceipt> {
        let api: Arc<dyn SandboxDockerApi> =
            cognia_external_agent::container_backend::test_support::FakeContainerApi::new();
        let sink: Arc<dyn ExternalAgentEventSink> = Arc::new(Recorded(Mutex::new(Vec::new())));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // The sampler is never polled: the runtime is not driven again.
        rt.block_on(async { RunReceipt::start("a", "c", draft(), measured, api, sink) })
    }

    const OOM: ContainerExitState = ContainerExitState {
        exit_code: Some(137),
        oom_killed: true,
        ended: None,
    };

    #[test]
    fn the_exit_reason_is_the_oom_killer_then_a_requested_stop_then_completion() {
        let own = observed(Measured::Container);
        // The container's own code stands in when the runner saw none.
        let killed = own.receipt(exit(None, true), Some(OOM), false);
        assert_eq!(
            (killed.exit.reason, killed.exit.code),
            (ExitReason::OomKilled, Some(137))
        );
        // A child killed for memory while the agent still exited cleanly.
        let clean = own.receipt(exit(Some(0), false), Some(OOM), false);
        assert_eq!(clean.exit.reason, ExitReason::Completed);
        let stopped = own.receipt(exit(Some(143), true), None, false);
        assert_eq!(
            (stopped.exit.reason, stopped.exit.code),
            (ExitReason::Stopped, Some(143))
        );
        let done = own.receipt(exit(Some(0), false), None, false);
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
            ended: None,
        };
        // Another session was killed; this one failed on its own.
        let failed = shared.receipt(exit(Some(1), false), Some(running.clone()), false);
        assert_eq!(
            (failed.exit.reason, failed.exit.code),
            (ExitReason::Completed, Some(1))
        );
        let killed = shared.receipt(exit(Some(137), false), Some(running.clone()), false);
        assert_eq!(killed.exit.reason, ExitReason::OomKilled);
        // The runtime's own code is never the session's.
        let silent = shared.receipt(exit(None, false), Some(running), false);
        assert_eq!(
            (silent.exit.reason, silent.exit.code),
            (ExitReason::OomKilled, None)
        );
        assert_eq!(
            silent.usage.peak_memory_mib,
            Reading::unavailable("shared_runtime")
        );
    }

    #[test]
    fn an_end_the_provider_names_comes_first_and_a_vanished_sandbox_was_lost() {
        let own = observed(Measured::Container);
        let evicted = ContainerExitState {
            exit_code: Some(137),
            oom_killed: true,
            ended: Some(cognia_external_agent::container_backend::ProviderEnd {
                reason: ExitReason::Evicted,
                detail: Some("The node was low on resource: memory.".into()),
            }),
        };
        let receipt = own.receipt(exit(None, true), Some(evicted), false);
        assert_eq!(receipt.exit.reason, ExitReason::Evicted);
        assert_eq!(
            receipt.exit.detail.as_deref(),
            Some("The node was low on resource: memory.")
        );
        // Gone, no code, nobody asked it to stop: the provider lost it.
        let lost = own.receipt(exit(None, false), None, true);
        assert_eq!(
            (lost.exit.reason, lost.exit.detail.as_deref()),
            (ExitReason::ProviderLost, Some("instance_gone"))
        );
        // A stop that removed it, or a state that could not be read, is not.
        assert_eq!(
            own.receipt(exit(None, true), None, true).exit.reason,
            ExitReason::Stopped
        );
        assert_eq!(
            own.receipt(exit(None, false), None, false).exit.reason,
            ExitReason::Completed
        );
    }
}
