//! Single-use blank Pods. Only successful eligible starts can trigger work.
//! The demand window influences sizing, never the authorization to claim.
use super::*;
use crate::capacity::FillWait;
use cognia_external_agent::container_backend::AGENT_ID_LABEL;
use tokio::time::Instant;

#[cfg(test)]
tokio::task_local! {
    pub(super) static REQUEUE_WAIT: std::cell::Cell<Option<Duration>>;
}

const MAX_PODS: usize = 4;
const MAX_SCOPES: usize = 32;
const BURST_WINDOW: Duration = Duration::from_secs(1);
const MAX_FILLS: usize = 2;
// Kubelet relists can add a second even on a healthy node. Allow two
// relists and scheduling jitter before treating unfinished work as slow.
const SLOW_CREATE: Duration = Duration::from_millis(2500);
const SAMPLE_TTL: u64 = 4;
// Coalesce removals from the same wave. A new arrival cancels the retry.
const RELEASE_QUIET: Duration = Duration::from_millis(250);

enum Refill<'a> {
    Start,
    Continue(usize),
    AfterRelease {
        signal: &'a tokio::sync::watch::Receiver<bool>,
        quiet: bool,
    },
}

enum RefillResult {
    Done,
    WaitForQuiet,
}

// Dropping the sender cancels this intent. Repeated releases cannot
// extend the original demand window.
async fn after_release(
    mut signal: tokio::sync::watch::Receiver<bool>,
    until: Instant,
    mut attempt: impl FnMut(Refill<'_>) -> RefillResult,
) {
    let wait = async {
        while signal.changed().await.is_ok() {
            loop {
                if let RefillResult::Done = attempt(Refill::AfterRelease {
                    signal: &signal,
                    quiet: false,
                }) {
                    break;
                }
                match tokio::time::timeout(RELEASE_QUIET, signal.changed()).await {
                    Ok(Ok(())) => continue,
                    Ok(Err(_)) => return,
                    Err(_) => {
                        attempt(Refill::AfterRelease {
                            signal: &signal,
                            quiet: true,
                        });
                        break;
                    }
                }
            }
        }
    };
    let _ = tokio::time::timeout_at(until, wait).await;
}

#[derive(Default)]
struct Slot {
    entry: Arc<tokio::sync::Mutex<Option<Standby>>>,
    fill: Mutex<Option<Fill>>,
}

struct Fill {
    // At most one foreground permit can be returned per active fill.
    yielded: bool,
    started: Instant,
    scope: String,
    cancel: tokio::sync::oneshot::Sender<()>,
}

impl Slot {
    fn interrupt(&self) {
        if let Some(fill) = self.fill.lock().take() {
            let _ = fill.cancel.send(());
        }
    }
}

#[derive(Default)]
pub(super) struct Pool {
    slots: [Slot; MAX_PODS],
    policy: Mutex<Policy>,
    pressure_file: std::sync::OnceLock<Option<PathBuf>>,
    last_read: tokio::sync::Mutex<Option<Instant>>,
}

#[derive(Default)]
struct Policy {
    generation: u64,
    blocked_until: Option<Instant>,
    recent: HashMap<String, Burst>,
    rotate_at: Option<Instant>,
    // At most one uncharged retry per participating scope in the current burst.
    releases: HashMap<String, tokio::sync::watch::Sender<bool>>,
    // Idle permits above the normal window, never a lease or a waiting task.
    parked: Vec<tokio::sync::OwnedSemaphorePermit>,
    last_size: Option<Resources>,
    // Expected instance count once the most recent loans reach admission.
    projected_instances: u64,
    feedback: CreationFeedback,
}

// Operator-supplied deltas over the worker pool. The sandbox credential
// never needs node metrics access. Feedback can pace starts and change
// claim timing, but cannot grant capacity or bypass the permit queue.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PressureSample {
    provider_id: String,
    sampled_at: u64,
    periods: u64,
    throttled: u64,
    memory_high: u64,
    memory_stall_pct: u8,
}

impl PressureSample {
    fn pressure(&self, provider: &str, now: u64) -> Option<(bool, bool)> {
        if self.provider_id != provider
            || now.checked_sub(self.sampled_at)? >= SAMPLE_TTL
            || self.throttled > self.periods
            || self.memory_stall_pct > 100
        {
            return None;
        }
        Some((
            self.periods >= 5 && self.throttled >= self.periods.div_ceil(4),
            self.memory_high > 0 || self.memory_stall_pct >= 1,
        ))
    }
}

#[derive(Default)]
struct CreationFeedback {
    sample: Option<PressureSample>,
    ready: Option<(Instant, Duration)>,
    burst: Option<(Instant, usize)>,
    #[cfg(test)]
    delayed: usize,
    #[cfg(test)]
    limited: usize,
}

impl CreationFeedback {
    fn ready_time(&self) -> Option<Duration> {
        self.ready
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
            .map(|(_, t)| t)
    }

    fn record(&mut self, elapsed: Duration) {
        // Smooth successful create-to-ready times only. A failed or
        // interrupted attempt is handled by the normal backoff path.
        let mean = self.ready_time().map_or(elapsed, |t| (t * 3 + elapsed) / 4);
        self.ready = Some((Instant::now(), mean));
    }

    fn pressure(&self, provider: &str) -> (bool, bool) {
        self.sample
            .as_ref()
            .and_then(|s| s.pressure(provider, unix_now()))
            .unwrap_or_default()
    }

    // Quota counters reflect the workload as well as the node. Do not
    // serialize a healthy recovery just because another workload was capped.
    fn limit_recovery(&self, pressured: bool, overdue: bool) -> bool {
        if overdue {
            return true;
        }
        match self.ready_time() {
            None => pressured,
            Some(t) if pressured => t >= Duration::from_secs(2),
            Some(t) => t >= SLOW_CREATE,
        }
    }

    // Under combined pressure, split simultaneous cold starts into a base
    // group and a short ramp. Never wait for a whole Pod to become ready.
    fn launch_delay(&mut self, provider: &str) -> Duration {
        // A blind delay on a cold pool can miss a kubelet relist.
        let Some(ready) = self.ready_time().filter(|t| *t > BURST_WINDOW) else {
            return Duration::ZERO;
        };
        if self.pressure(provider) != (true, true) {
            return Duration::ZERO;
        }
        let now = Instant::now();
        let interval = (ready / 64).clamp(Duration::from_millis(15), Duration::from_millis(50));
        let (until, count) = self.burst.get_or_insert((now + interval, 0));
        if now >= *until {
            *until = now + interval;
            *count = 0;
        }
        *count += 1;
        if *count <= MAX_CONCURRENT_PREPARES {
            Duration::ZERO
        } else {
            #[cfg(test)]
            {
                self.delayed += 1;
            }
            *until - now
        }
    }
}

struct Burst {
    // Freeze the tie-break for one burst so completion order cannot
    // reassign its last slot. Discard both counts with the short history.
    served: u64,
    prior: u64,
    arrivals: Vec<Instant>,
    peak: usize,
    until: Instant,
}

impl Policy {
    // Limit history even for a stream of never-repeated branches. Keep a
    // high-water mark for at most half of a standby's idle lifetime.
    fn observe(&mut self, scope: &str, cap: usize, ttl: u64) -> usize {
        self.releases.clear();
        let now = Instant::now();
        if self.blocked_until.is_some_and(|end| end > now) {
            return 0;
        }
        if cap <= 1 {
            return 1;
        }
        self.recent.retain(|_, b| b.until > now);
        // Rotate even if a busy stream never has a quiet second.
        if self.rotate_at.is_none_or(|end| now >= end) {
            for burst in self.recent.values_mut() {
                burst.prior = burst.served;
            }
            self.rotate_at = Some(now + BURST_WINDOW);
        }
        if self.recent.len() >= MAX_SCOPES && !self.recent.contains_key(scope) {
            if let Some(oldest) = self
                .recent
                .iter()
                .min_by_key(|(_, b)| b.until)
                .map(|(k, _)| k.clone())
            {
                self.recent.remove(&oldest);
            }
        }
        let b = self
            .recent
            .entry(scope.to_owned())
            .or_insert_with(|| Burst {
                served: 0,
                prior: 0,
                arrivals: Vec::with_capacity(cap),
                peak: 0,
                until: now,
            });
        b.arrivals.retain(|t| now.duration_since(*t) < BURST_WINDOW);
        if b.arrivals.len() >= cap {
            b.arrivals.remove(0);
        }
        b.arrivals.push(now);
        if b.arrivals.len() >= b.peak {
            b.peak = b.arrivals.len();
            b.until = now + Duration::from_secs((ttl / 2).min(30));
        }
        b.peak
    }

    fn target(&self, scope: &str) -> usize {
        let now = Instant::now();
        if self.blocked_until.is_some_and(|end| end > now) {
            return 0;
        }
        self.recent
            .get(scope)
            .filter(|b| b.until > now)
            .map_or(1, |b| b.peak)
    }

    // Share only overlapping bursts. Small peers need at most their own
    // peak and a historical peak must not pin idle slots indefinitely.
    fn refill_target(&self, scope: &str, demand: usize, cap: usize) -> usize {
        let Some(current) = self.recent.get(scope) else {
            return demand;
        };
        let last = current.arrivals.last().unwrap();
        // Allocate successive rounds, one blank per unsatisfied scope.
        // Break a partial round in favor of the least served peer.
        for level in 0..demand {
            let mut ahead = 0;
            for (key, peer) in &self.recent {
                let t = peer.arrivals.last().unwrap();
                if t.max(last).duration_since(*t.min(last)) >= BURST_WINDOW {
                    continue;
                }
                ahead += peer.peak.min(level);
                if peer.peak > level && (peer.prior, key.as_str()) < (current.prior, scope) {
                    ahead += 1;
                }
            }
            if ahead >= cap {
                return level;
            }
        }
        demand
    }

    fn back_off(&mut self) {
        self.releases.clear();
        self.recent.clear();
        self.blocked_until = Some(Instant::now() + Duration::from_secs(5));
    }
}

struct Standby {
    id: String,
    uid: Option<String>,
    scope: String,
    request: ProvisionRequest,
    expires: Instant,
    deadline: Instant,
    lease: Lease,
}

impl Pool {
    // Only an operator can select this local file. Coalesce reads across
    // scopes, outside the policy lock, and never query Kubernetes on admission.
    async fn refresh(&self, path: &Path) {
        use tokio::io::AsyncReadExt;
        let mut last = self.last_read.lock().await;
        if last.is_some_and(|t| t.elapsed() < Duration::from_millis(250)) {
            return;
        }
        let read = async {
            if !tokio::fs::metadata(path).await.ok()?.is_file() {
                return None;
            }
            let file = tokio::fs::File::open(path).await.ok()?;
            let mut bytes = Vec::new();
            file.take(1025).read_to_end(&mut bytes).await.ok()?;
            if bytes.len() > 1024 {
                return None;
            }
            serde_json::from_slice(&bytes).ok()
        };
        let sample = tokio::time::timeout(Duration::from_millis(20), read)
            .await
            .ok()
            .flatten();
        self.policy.lock().feedback.sample = sample;
        *last = Some(Instant::now());
    }

    pub(super) async fn refresh_pressure(&self, remote: &RemoteParts) {
        if elastic_ceiling(remote).is_some() {
            if let Some(path) = self
                .pressure_file
                .get_or_init(|| std::env::var_os("COGNIA_SANDBOX_PRESSURE_FILE").map(PathBuf::from))
            {
                self.refresh(path).await;
            }
        }
    }

    #[cfg(test)]
    pub(super) fn simulate_memory_pressure(&self) {
        self.pressure_file.set(None).unwrap();
        self.policy.lock().feedback.sample = Some(PressureSample {
            throttled: 0,
            ..tests::sample()
        });
    }

    #[cfg(test)]
    pub(super) fn pressure_from(&self, path: PathBuf) {
        self.pressure_file.set(Some(path)).unwrap();
    }

    #[cfg(test)]
    pub(super) fn decisions(&self) -> (usize, usize) {
        let policy = self.policy.lock();
        (policy.feedback.delayed, policy.feedback.limited)
    }

    pub(super) async fn before_create(&self, remote: &RemoteParts) {
        if elastic_ceiling(remote).is_none() {
            return;
        }
        self.refresh_pressure(remote).await;
        let delay = self
            .policy
            .lock()
            .feedback
            .launch_delay(&remote.provider_id);
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
    }

    pub(super) fn record_ready(&self, elapsed: Duration) {
        self.policy.lock().feedback.record(elapsed);
    }

    pub(super) fn observe(&self, scope: &str, provider: &dyn RemoteProvisioner) -> usize {
        let cap = usize::from(provider.prewarm_max_pods()).clamp(1, MAX_PODS);
        let mut policy = self.policy.lock();
        let peak = policy.observe(scope, cap, provider.prewarm_secs().unwrap_or_default());
        // A cold start can exceed the arrival window. A second start
        // overtaking its refill still demonstrates overlapping demand.
        if cap > 1
            && peak == 1
            && self.slots.iter().any(|cell| {
                cell.fill
                    .lock()
                    .as_ref()
                    .is_some_and(|fill| fill.scope == scope)
            })
        {
            policy.recent.get_mut(scope).unwrap().peak = 2;
            return 2;
        }
        peak
    }

    #[cfg(test)]
    pub(super) async fn ready(&self) -> bool {
        let mut any = false;
        for slot in &self.slots {
            any |= slot.entry.lock().await.is_some();
        }
        any
    }

    #[cfg(test)]
    pub(super) fn retry_pending(&self) -> bool {
        !self.policy.lock().releases.is_empty()
    }

    pub(super) fn capacity_released(&self) {
        for release in self.policy.lock().releases.values() {
            let _ = release.send(true);
        }
    }

    pub(super) fn shutdown(&self, provider: &Arc<dyn RemoteProvisioner>) {
        self.policy.lock().releases.clear();
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        for slot in &self.slots {
            let Ok(mut entry) = slot.entry.clone().try_lock_owned() else {
                continue;
            };
            if entry.is_some() {
                let provider = provider.clone();
                runtime.spawn(async move {
                    discard(provider.as_ref(), &mut entry).await;
                });
            }
        }
    }

    pub(super) fn count(&self) -> usize {
        self.slots
            .iter()
            .filter(|s| s.entry.try_lock().map_or(true, |entry| entry.is_some()))
            .count()
    }
}

/// Scope excludes the one-off run ID. The full effective provider request is
/// compared separately. No token, git URL or registry auth is kept in a key.
pub(super) fn scope(
    remote: &RemoteParts,
    request: &ProvisionRequest,
    source: &RemoteWorkspaceSource,
    ask: &LeaseAsk,
    persistent: bool,
) -> Option<String> {
    let ttl = remote.provisioner.prewarm_secs()?;
    if persistent
        || request.registry_auth.is_some()
        || request.bundle_registry_auth.is_some()
        || request.lifetime.as_secs() <= ttl + 60
    {
        return None;
    }
    Some(sha256_hex(
        serde_json::to_vec(&(
            &remote.provider_id,
            &ask.owner,
            &source.remote_url,
            &source.base_ref,
            &source.branch,
            request.labels.get(PROJECT_LABEL),
            request.labels.get("cognia.spec-digest"),
            &request.image,
            &request.bundle,
            &request.bundle_release_tag,
            request.tier,
            &request.size,
            request.egress.tier,
            &request.egress.domains,
        ))
        .ok()?
        .as_slice(),
    ))
}

/// A spare is created with its own unpredictable identity, already present
/// in the immutable Pod command. Never relabel a running or used container.
fn rekey(
    request: &ProvisionRequest,
    deployment: &str,
    key: &str,
    expiry: String,
) -> Option<ProvisionRequest> {
    let mut next = request.clone();
    let index = next
        .supervisor
        .iter()
        .position(|arg| arg == "--runtime-key")?
        + 1;
    *next.supervisor.get_mut(index)? = key.into();
    next.name = instance_name(deployment, key);
    for label in [RUNTIME_KEY_LABEL, AGENT_ID_LABEL] {
        next.labels.insert(label.into(), key.into());
    }
    next.labels.insert(EXPIRES_AT_LABEL.into(), expiry);
    Some(next)
}

fn elastic_ceiling(remote: &RemoteParts) -> Option<usize> {
    let ceiling = usize::from(remote.provisioner.max_concurrent_prepares()?);
    (ceiling > MAX_CONCURRENT_PREPARES
        && remote.provisioner.prewarm_secs().is_some()
        && remote.provisioner.prewarm_max_pods() > 1)
        .then_some(ceiling)
}

impl DockerSandboxBackend {
    // Keep one FIFO. Take back idle loans without ever waiting or revoking
    // an active preparation. Refills can return idle permits to this FIFO.
    pub(in crate::docker) fn adjust_preparations(&self) {
        let Some(remote) = &self.remote else { return };
        let Some(ceiling) = elastic_ceiling(remote) else {
            return;
        };
        let mut policy = remote.standby.policy.lock();
        while policy.parked.len() < ceiling - MAX_CONCURRENT_PREPARES {
            let Ok(permit) = self.prepare_slots.clone().try_acquire_owned() else {
                break;
            };
            policy.parked.push(permit);
        }
        if policy.parked.is_empty()
            || self.prepare_slots.available_permits() > 0
            || policy
                .blocked_until
                .is_some_and(|until| until > Instant::now())
        {
            return;
        }
        // Count a loan against headroom until ledger growth accounts for
        // it. Reclaimed permits cannot represent pending loans. This is a
        // hint only: the atomic ledger still charges the exact request.
        let view = remote.ledger.view();
        let lent = ceiling - MAX_CONCURRENT_PREPARES - policy.parked.len();
        let pending = policy
            .projected_instances
            .saturating_sub(view.held.instances)
            .min(lent as u64);
        if view.spare_slots(policy.last_size) > pending {
            policy.projected_instances = view.held.instances.saturating_add(pending + 1);
            policy.parked.pop();
        }
    }

    pub(in crate::docker) fn cancel_standby_retry(&self) {
        if let Some(remote) = &self.remote {
            remote.standby.policy.lock().releases.clear();
        }
    }

    pub(super) fn refill_standby(&self, scope: String, request: &ProvisionRequest, ask: &LeaseAsk) {
        let remote = self.remote.as_ref().expect("remote");
        let generation = remote.standby.policy.lock().generation;
        self.fill_batch(
            &scope,
            request,
            ask.request,
            &ask.owner,
            generation,
            Refill::Start,
        );
    }

    // Never queue for a lease or permit. During foreground activity use at
    // most two workers. An idle recovery can also use spare elastic slots.
    fn fill_batch(
        &self,
        scope: &str,
        request: &ProvisionRequest,
        resources: Resources,
        owner: &str,
        generation: u64,
        refill: Refill<'_>,
    ) -> RefillResult {
        let remote = self.remote.as_ref().expect("remote");
        let Some(ttl) = remote.provisioner.prewarm_secs() else {
            return RefillResult::Done;
        };
        let pool = &remote.standby;
        let mut policy = pool.policy.lock();
        if policy.generation != generation {
            return RefillResult::Done;
        }
        let can_defer = matches!(refill, Refill::Start);
        let demand = policy.target(scope);
        let remaining = match refill {
            Refill::Continue(n) => n,
            Refill::Start => {
                policy.releases.remove(scope);
                MAX_PODS
            }
            Refill::AfterRelease { signal, .. } => {
                // Check under the same lock as observe/back_off/drain. A stale
                // timer cannot cancel a newer intent or restart after shutdown.
                if !matches!(signal.has_changed(), Ok(false)) || demand == 0 {
                    return RefillResult::Done;
                }
                MAX_PODS
            }
        };
        let cap = usize::from(remote.provisioner.prewarm_max_pods()).min(MAX_PODS);
        let slots = &pool.slots[..cap];
        let mut active = 0;
        let mut overdue = false;
        let mut held = 0;
        let mut occupied = 0;
        let mut published = 0;
        for cell in slots {
            let matching = if let Some(fill) = cell.fill.lock().as_ref() {
                active += 1;
                overdue |= fill.started.elapsed() >= SLOW_CREATE;
                fill.scope == scope
            } else if let Ok(entry) = cell.entry.try_lock() {
                let Some(pod) = entry.as_ref() else { continue };
                let matching = pod.scope == scope;
                published += usize::from(matching);
                matching
            } else {
                // Publication, verification or disposal still owns this slot.
                // Avoid duplicating its blank while the scope is inaccessible.
                true
            };
            occupied += 1;
            held += usize::from(matching);
        }
        // Another scope's inventory consumes real slots. Never lend a permit
        // or arm a release timer for a blank we have nowhere to publish.
        let desired = policy
            .refill_target(scope, demand, cap)
            .min(held + (cap - occupied));
        let immediate = matches!(refill, Refill::AfterRelease { quiet: false, .. });
        let retry = matches!(refill, Refill::AfterRelease { .. });
        let mut target = desired;
        let mut fill_limit = MAX_FILLS;
        if let Some(ceiling) = elastic_ceiling(remote) {
            policy.last_size = Some(resources);
            let view = remote.ledger.view();
            let spare = view.spare_slots(Some(resources));
            let available = self.prepare_slots.available_permits();
            let idle = available + policy.parked.len();
            let preparing = idle + active < ceiling;
            // A slower recovery can finish in several batches. Only
            // inherit recovery headroom after a confirmed release.
            let continuing = matches!(refill, Refill::Continue(_))
                && policy.releases.get(scope).is_some_and(|tx| *tx.borrow());
            let recovering = (retry || continuing) && !preparing;
            let (cpu, memory) = policy.feedback.pressure(&remote.provider_id);
            let limited = policy.feedback.limit_recovery(cpu || memory, overdue);
            let reserve = if recovering {
                MAX_CONCURRENT_PREPARES
            } else {
                ceiling
            };
            let deficit = desired.saturating_sub(held);
            let foreground = view.held.instances.saturating_sub(occupied as u64);
            let fits = spare >= (reserve + deficit) as u64;
            if foreground > 0 && !fits {
                target = target.min(MAX_FILLS);
            } else if recovering && fits {
                if !limited {
                    fill_limit = MAX_FILLS.max(ceiling - MAX_CONCURRENT_PREPARES);
                } else {
                    #[cfg(test)]
                    {
                        policy.feedback.limited += 1;
                    }
                }
            }
            // Limit outstanding work per scope while preserving both
            // workers for different scopes and all already-ready blanks.
            let saturated = !fits && foreground >= ceiling as u64;
            if preparing && (saturated || memory || (cpu && limited)) {
                target = target.min(published + 1);
            }

            // Successful starts may still occupy the normal window. Return
            // idle permits to the same FIFO, leaving foreground priority and
            // the exact, atomic try_spare check intact.
            let batch = target
                .saturating_sub(held)
                .min(fill_limit.saturating_sub(active));
            // A release uses this same decision for timing and admission.
            // Overlap cleanup only when a batch and the base window fit.
            if immediate
                && deficit > 0
                && (batch == 0
                    || !recovering
                    || spare < (MAX_CONCURRENT_PREPARES + deficit.min(MAX_FILLS)) as u64)
            {
                return RefillResult::WaitForQuiet;
            }
            // Leave room for the next loan as well. Otherwise the next
            // arrival re-parks every returned permit behind a slow fill.
            if (can_defer || recovering) && batch > 0 && spare > batch as u64 {
                let needed = (batch + 1).saturating_sub(available);
                let keep = policy.parked.len().saturating_sub(needed);
                policy.parked.truncate(keep);
            }
        } else if immediate {
            return RefillResult::WaitForQuiet;
        }
        let mut deferred = target < desired && held < desired;
        // A release can arrive before these workers finish. Carry the
        // original deficit forward, rechecking the live cap on completion.
        let mut need = desired.saturating_sub(held).min(remaining);
        for (index, cell) in slots.iter().enumerate() {
            if held >= target
                || need == 0
                || active >= fill_limit
                || self.prepare_slots.available_permits() < 2
            {
                break;
            }
            let Ok(mut slot) = cell.entry.clone().try_lock_owned() else {
                continue;
            };
            if slot.is_some() {
                continue;
            }
            let Ok(permit) = self.prepare_slots.clone().try_acquire_owned() else {
                break;
            };
            if self.prepare_slots.available_permits() == 0 {
                break;
            }
            let key = sha256_hex(uuid::Uuid::new_v4().as_bytes());
            let lifetime = remote.limits.max_lifetime;
            let Some(mut next) = rekey(
                request,
                &self.config.deployment_id,
                &key,
                (unix_now() + lifetime.as_secs()).to_string(),
            ) else {
                break;
            };
            next.lifetime = lifetime;
            let Some(lease) = remote
                .ledger
                .try_spare(&format!("standby:{key}"), resources, owner)
            else {
                deferred = true;
                break;
            };
            let (cancel, interrupted) = tokio::sync::oneshot::channel();
            if let Some(burst) = policy.recent.get_mut(scope) {
                burst.served += 1;
            }
            *cell.fill.lock() = Some(Fill {
                yielded: false,
                started: Instant::now(),
                scope: scope.to_owned(),
                cancel,
            });
            active += 1;
            held += 1;
            need -= 1;
            let scope = scope.to_owned();
            let owner = owner.to_owned();
            let weak = self.own.clone();
            tokio::spawn(async move {
                let Some(backend) = weak.upgrade() else {
                    return;
                };
                let remote = backend.remote.as_ref().expect("remote");
                let pool = &remote.standby;
                let cell = &pool.slots[index];
                // Pressure can arrive before the task gets its first poll.
                // Avoid creating a Pod just to compensate for its creation.
                if pool.policy.lock().generation != generation || cell.fill.lock().is_none() {
                    cell.fill.lock().take();
                    return;
                }
                let deadline = deadline_from_labels(&next.labels, lifetime);
                let started = Instant::now();
                let provision = remote
                    .provisioner
                    .provision_standby(&next, Some(interrupted))
                    .await;
                let interrupted = cell.fill.lock().take().is_none();
                let (id, uid) = match provision {
                    Ok((id, uid)) => {
                        if !interrupted {
                            pool.record_ready(started.elapsed());
                        }
                        (id, Some(uid))
                    }
                    Err(error) => {
                        // A lost create response does not prove the Pod is absent.
                        if error.code != "sandbox_prewarm_interrupted" {
                            pool.policy.lock().back_off();
                            log::warn!("standby provision failed: {}", error.code);
                        }
                        (next.name.clone(), None)
                    }
                };
                let now = Instant::now();
                let expires =
                    (now + Duration::from_secs(ttl)).min(deadline - Duration::from_secs(60));
                let stale = interrupted
                    || uid.is_none()
                    || expires <= now
                    || pool.policy.lock().generation != generation
                    || remote.ledger.has_waiters_or_blocked_demand(None);
                *slot = Some(Standby {
                    id,
                    uid,
                    scope: scope.clone(),
                    request: next.clone(),
                    lease,
                    deadline,
                    expires,
                });
                if stale {
                    discard(remote.provisioner.as_ref(), &mut slot).await;
                    return;
                }
                drop(slot);
                drop(permit);
                // The last release may have woken more scopes than we
                // could serve. A freed worker can now cover a peer's gap.
                // A scope still waiting for its first release stays asleep.
                for (peer, tx) in &pool.policy.lock().releases {
                    if peer != &scope {
                        tx.send_if_modified(|released| *released);
                    }
                }
                if need > 0 {
                    backend.fill_batch(
                        &scope,
                        &next,
                        resources,
                        &owner,
                        generation,
                        Refill::Continue(need),
                    );
                }
            });
        }
        // A continuation can finish the target after a busy release. Never
        // retire a different scope's intent when that happens.
        let blocked = retry
            && ((active == 0 && self.prepare_slots.available_permits() < 2)
                || remote.ledger.has_waiters_or_blocked_demand(None));
        if held >= desired || blocked {
            policy.releases.remove(scope);
        }
        // A partial batch can succeed while foreground work still owns
        // capacity. Restore the original target on confirmed releases.
        if can_defer
            && held < desired
            && (deferred || active >= fill_limit)
            && (demand >= 2 || policy.recent.len() > 1)
            && policy.recent.contains_key(scope)
            && policy.releases.len() < cap
            && !remote.ledger.has_waiters_or_blocked_demand(None)
        {
            // Never retain a foreground runtime key in a pending retry.
            let Some(template) = rekey(request, &self.config.deployment_id, "", String::new())
            else {
                return RefillResult::Done;
            };
            let until = policy.recent[scope].until;
            let (release, signal) = tokio::sync::watch::channel(false);
            policy.releases.insert(scope.to_owned(), release);
            let weak = self.own.clone();
            let owner = owner.to_owned();
            let scope = scope.to_owned();
            tokio::spawn(after_release(signal, until, move |refill| {
                let Some(backend) = weak.upgrade() else {
                    return RefillResult::Done;
                };
                backend.fill_batch(&scope, &template, resources, &owner, generation, refill)
            }));
        }
        RefillResult::Done
    }

    pub(super) async fn claim_standby(
        &self,
        scope: &str,
        request: &mut ProvisionRequest,
        origin: Origin,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Option<String> {
        let remote = self.remote.as_ref()?;
        // A sequence of hits may never enter the foreground creation path.
        remote.standby.refresh_pressure(remote).await;
        // A slow control plane gets a single verification budget per start.
        use futures_util::stream::{FuturesUnordered, StreamExt};

        let start = Instant::now();
        let deadline = start + Duration::from_secs(2);
        let mut cells = remote.standby.slots.iter();
        let mut pending = FuturesUnordered::new();
        let mut grace = Duration::from_millis(300);
        let mut resumed = false;
        loop {
            // Never wait behind a fill while an already published blank
            // might work. No locks or reservations are taken by push().
            let mut slot = if let Some(cell) = cells.next() {
                match cell.entry.try_lock() {
                    Ok(slot) => slot,
                    Err(_) => {
                        if let Some(fill) = cell.fill.lock().as_ref().filter(|f| f.scope == scope) {
                            // A foreground permit can return before a sibling fill.
                            // Give older work up to half its elapsed time to finish,
                            // bounded by one second across all candidates and scans.
                            let age = start.saturating_duration_since(fill.started);
                            grace = grace.max((age / 2).min(Duration::from_secs(1)));
                            pending.push(cell.entry.lock());
                        }
                        continue;
                    }
                }
            } else {
                // A permit can return just before the corresponding blank.
                // Spending the last slot while every permit is busy can
                // force the next request to evict that same blank.
                if resumed || pending.is_empty() {
                    return None;
                }
                let ceiling = elastic_ceiling(remote)?;
                let saturated = self.prepare_slots.available_permits() == 0;
                // When the base window alone is busy, keep a roomy start
                // moving. In a second full wave, charged Pods and matching
                // workers already consume at least one preparation window.
                let wait = remote
                    .ledger
                    .fill_wait(Resources::instance_of(&request.size), origin);
                match wait {
                    FillWait::Skip => return None,
                    FillWait::Roomy { held } if !saturated || held < ceiling as u64 => return None,
                    _ => {}
                }
                let give_back = saturated
                    && prepare.is_some()
                    && remote.standby.slots.iter().any(|cell| {
                        let mut fill = cell.fill.lock();
                        let Some(fill) = fill.as_mut().filter(|f| f.scope == scope && !f.yielded)
                        else {
                            return false;
                        };
                        fill.yielded = true;
                        true
                    });
                if matches!(wait, FillWait::Roomy { .. }) && !give_back {
                    return None;
                }
                if saturated || matches!(wait, FillWait::Full) {
                    grace = Duration::from_secs(1);
                }
                if give_back {
                    // Race every matching worker. Never reserve a blank while
                    // rejoining the same FIFO, even after a timeout.
                    prepare.take();
                    // Once the permit is back, a charged matching Pod may
                    // be cheaper to finish than to delete at the quota edge.
                    // Preserve time for verification in the original budget.
                    let (cpu, memory) = remote
                        .standby
                        .policy
                        .lock()
                        .feedback
                        .pressure(&remote.provider_id);
                    if cpu || memory {
                        grace = Duration::from_millis(1750);
                    }
                    let _ = tokio::time::timeout_at(start + grace, pending.next()).await;
                    pending.clear();
                    #[cfg(test)]
                    let queued = Instant::now();
                    // A just-finished worker may have returned its permit.
                    // Reuse it before parking idle loans. Existing FIFO
                    // waiters still take precedence over try_acquire.
                    *prepare = Some(match self.prepare_slots.clone().try_acquire_owned() {
                        Ok(permit) => Arc::new(permit),
                        Err(_) => self.preparation_slot().await,
                    });
                    #[cfg(test)]
                    let _ = REQUEUE_WAIT.try_with(|wait| wait.set(Some(queued.elapsed())));
                    // Time spent in the FIFO is not a failed readiness check.
                    if Instant::now() >= deadline {
                        return None;
                    }
                    cells = remote.standby.slots.iter();
                    resumed = true;
                    continue;
                }
                let selected = tokio::time::timeout_at(start + grace, pending.next())
                    .await
                    .ok()??;
                // A mutex handoff can reserve another blank even when the
                // waiter is no longer polled. Release all other claims before
                // the network check, then rescan if this entry is stale.
                pending.clear();
                cells = remote.standby.slots.iter();
                selected
            };
            let Some(candidate) = slot.as_mut() else {
                continue;
            };
            if candidate.scope != scope || Instant::now() >= candidate.expires {
                continue;
            }
            let labels = &candidate.request.labels;
            if rekey(
                request,
                &self.config.deployment_id,
                labels.get(RUNTIME_KEY_LABEL)?,
                labels.get(EXPIRES_AT_LABEL)?.clone(),
            )? != candidate.request
            {
                continue;
            }
            let verified = tokio::time::timeout_at(
                deadline,
                remote.provisioner.standby_ready(
                    &candidate.id,
                    candidate.uid.as_deref()?,
                    &candidate.request,
                ),
            )
            .await;
            if !matches!(verified, Ok(Ok(true))) || Instant::now() >= candidate.expires {
                candidate.expires = Instant::now();
                if !matches!(verified, Ok(Ok(false))) || Instant::now() >= deadline {
                    return None;
                }
                continue;
            }
            // No await from removal through the caller's teardown guard.
            let ready = slot.take()?;
            *request = ready.request;
            request.lifetime = ready.deadline.saturating_duration_since(Instant::now());
            remote.instances.lock().insert(
                ready.id.clone(),
                Instance::new(ready.lease, false, ready.deadline, None),
            );
            return Some(ready.id);
        }
    }

    pub(super) fn reap_standby(&self, demand: Option<&LeaseAsk>) {
        let Some(remote) = &self.remote else { return };
        if remote.provisioner.prewarm_secs().is_none() {
            return;
        }
        let pool = &remote.standby;
        let mut policy = pool.policy.lock();
        let ask = demand.map(|ask| (&ask.request, ask.origin));
        let pressure = remote.ledger.has_waiters_or_blocked_demand(ask);
        let now = Instant::now();
        let mut candidates = Vec::new();
        let mut counts = HashMap::<String, usize>::new();
        for cell in &pool.slots {
            let Ok(entry) = cell.entry.clone().try_lock_owned() else {
                if pressure {
                    cell.interrupt();
                }
                continue;
            };
            let Some(candidate) = entry.as_ref() else {
                continue;
            };
            let count = counts.entry(candidate.scope.clone()).or_default();
            let expired = candidate.expires <= now;
            if !expired {
                *count += 1;
            }
            let surplus = *count > policy.target(&candidate.scope).max(1);
            candidates.push((
                expired || surplus,
                candidate.expires,
                candidate.lease.request(),
                entry,
            ));
        }
        if pressure {
            policy.back_off();
        }
        // First account for expired and surplus Pods. Among equal-size
        // feasible subsets prefer earlier expiries. The lease remains
        // charged until UID-guarded deletion is actually confirmed.
        candidates.sort_by_key(|(due, expires, _, _)| (!due, *expires));
        let eviction = if pressure {
            let sizes: Vec<_> = candidates.iter().map(|c| c.2).collect();
            remote.ledger.spare_evictions(ask, &sizes)
        } else {
            0
        };
        for (index, (due, _, _, mut entry)) in candidates.into_iter().enumerate() {
            if due || eviction & (1 << index) != 0 {
                let provider = remote.provisioner.clone();
                tokio::spawn(async move {
                    discard(provider.as_ref(), &mut entry).await;
                });
            }
        }
    }

    pub(super) fn provider_pressure(&self) {
        let Some(remote) = &self.remote else { return };
        if remote.provisioner.prewarm_secs().is_none() {
            return;
        }
        remote.standby.policy.lock().back_off();
        for cell in &remote.standby.slots {
            cell.interrupt();
            if let Ok(mut entry) = cell.entry.clone().try_lock_owned() {
                if entry.is_some() {
                    let provider = remote.provisioner.clone();
                    tokio::spawn(async move {
                        discard(provider.as_ref(), &mut entry).await;
                    });
                }
            }
        }
    }

    pub(in crate::docker) async fn drain_standby(&self) -> Result<(), String> {
        let Some(remote) = &self.remote else {
            return Ok(());
        };
        {
            let mut policy = remote.standby.policy.lock();
            policy.generation += 1;
            policy.releases.clear();
            policy.recent.clear();
        }
        for cell in &remote.standby.slots {
            cell.interrupt();
        }
        let drained =
            futures_util::future::join_all(remote.standby.slots.iter().map(|cell| async {
                let mut entry = tokio::time::timeout(Duration::from_secs(5), cell.entry.lock())
                    .await
                    .map_err(|_| "standby cleanup pending provisioning".to_string())?;
                discard(remote.provisioner.as_ref(), &mut entry).await;
                if entry.is_some() {
                    return Err("standby removal is unconfirmed".into());
                }
                Ok(())
            }))
            .await;
        drained.into_iter().collect()
    }
}

async fn discard(provider: &dyn RemoteProvisioner, slot: &mut Option<Standby>) {
    let Some(candidate) = slot.as_mut() else {
        return;
    };
    candidate.expires = Instant::now();
    // Keep the lease and retry from the sweep if the provider cannot prove removal.
    match provider
        .discard_standby(&candidate.id, candidate.uid.as_deref(), &candidate.request)
        .await
    {
        Ok(()) => *slot = None,
        Err(error) => log::warn!("standby removal unconfirmed: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn sample() -> PressureSample {
        PressureSample {
            provider_id: "cloud".into(),
            sampled_at: unix_now(),
            periods: 20,
            throttled: 5,
            memory_high: 1,
            memory_stall_pct: 0,
        }
    }

    #[test]
    fn pressure_requires_fresh_comparable_worker_measurements() {
        let mut s = sample();
        let now = s.sampled_at;
        assert_eq!(s.pressure("other", now), None);
        assert_eq!(s.pressure("cloud", now - 1), None);
        assert_eq!(s.pressure("cloud", now + SAMPLE_TTL), None);
        assert_eq!(s.pressure("cloud", now), Some((true, true)));
        s.memory_high = 0;
        assert_eq!(s.pressure("cloud", now), Some((true, false)));
        s.memory_stall_pct = 1;
        s.throttled = 4;
        assert_eq!(s.pressure("cloud", now), Some((false, true)));
        s.periods = 4;
        assert_eq!(s.pressure("cloud", now), Some((false, true)));
        s.periods = 3;
        assert_eq!(s.pressure("cloud", now), None);
    }

    #[tokio::test(start_paused = true)]
    async fn fast_readiness_restores_capacity_even_when_counters_remain_high() {
        let mut f = CreationFeedback::default();
        assert!(f.limit_recovery(true, false));
        assert!(!f.limit_recovery(false, false));
        f.record(Duration::from_millis(2100));
        assert!(f.limit_recovery(true, false));
        assert!(!f.limit_recovery(false, false));
        f.record(Duration::from_millis(900));
        assert!(!f.limit_recovery(true, false));
        assert!(f.limit_recovery(true, true));
        tokio::time::advance(Duration::from_secs(31)).await;
        assert!(f.limit_recovery(true, false));
    }

    #[test]
    fn a_cold_wave_does_not_pay_for_unobserved_readiness_delay() {
        let mut feedback = CreationFeedback {
            sample: Some(sample()),
            ..Default::default()
        };
        for _ in 0..MAX_CONCURRENT_PREPARES * 2 {
            assert_eq!(feedback.launch_delay("cloud"), Duration::ZERO);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pressure_ramp_never_waits_for_a_complete_cold_start() {
        let mut f = CreationFeedback {
            sample: Some(sample()),
            ..Default::default()
        };
        f.record(Duration::from_secs(4));
        for _ in 0..MAX_CONCURRENT_PREPARES {
            assert_eq!(f.launch_delay("cloud"), Duration::ZERO);
        }
        let first = f.launch_delay("cloud");
        assert!(first > Duration::ZERO && first <= Duration::from_millis(50));
        assert_eq!(f.launch_delay("cloud"), first);
        tokio::time::advance(first).await;
        f.record(Duration::from_secs(2));
        assert_eq!(f.ready_time(), Some(Duration::from_millis(3500)));
        for _ in 0..MAX_CONCURRENT_PREPARES {
            assert_eq!(f.launch_delay("cloud"), Duration::ZERO);
        }
        assert_eq!(f.launch_delay("cloud"), Duration::from_millis(50));
        tokio::time::advance(Duration::from_secs(31)).await;
        assert_eq!(f.ready_time(), None);
    }

    #[tokio::test]
    async fn malformed_or_missing_operator_input_does_not_block_a_create() {
        let file = tempfile::NamedTempFile::new().unwrap();
        for bytes in [b"{".to_vec(), vec![b' '; 4096], Vec::new()] {
            let pool = Pool::default();
            std::fs::write(file.path(), bytes).unwrap();
            pool.refresh(file.path()).await;
            assert!(pool.policy.lock().feedback.sample.is_none());
        }
        let pool = Pool::default();
        std::fs::write(
            file.path(),
            json!({
                "providerId":"cloud","sampledAt":unix_now(),"periods":12,
                "throttled":7,"memoryHigh":0,"memoryStallPct":2
            })
            .to_string(),
        )
        .unwrap();
        pool.refresh(file.path()).await;
        assert_eq!(pool.policy.lock().feedback.pressure("cloud"), (true, true));
        let path = file.path().to_path_buf();
        drop(file);
        *pool.last_read.lock().await = None;
        pool.refresh(&path).await;
        assert!(pool.policy.lock().feedback.sample.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_pressure_pipe_is_rejected_before_opening_it() {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("sample");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        let pool = Pool::default();
        pool.refresh(&fifo).await;
        assert!(pool.policy.lock().feedback.sample.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn residual_slots_rotate_even_without_a_quiet_second() {
        let mut policy = Policy::default();
        let scopes = ["a", "b", "c", "d", "e"];
        for _ in 0..10 {
            for scope in scopes {
                policy.observe(scope, 4, 30);
            }
            let mut assigned = 0;
            for scope in scopes {
                let count = policy.refill_target(scope, policy.target(scope), 4);
                policy.recent.get_mut(scope).unwrap().served += count as u64;
                assigned += count;
            }
            assert_eq!(assigned, 4);
            tokio::time::advance(Duration::from_millis(500)).await;
        }
        assert!(policy.recent.values().all(|burst| burst.served == 8));
    }

    #[tokio::test(start_paused = true)]
    async fn overlapping_bursts_split_remainders_and_lend_unused_shares() {
        let mut policy = Policy::default();
        let targets = |policy: &Policy, scopes: &[&str]| {
            let mut shares = scopes
                .iter()
                .map(|s| policy.refill_target(s, policy.target(s), 4))
                .collect::<Vec<_>>();
            shares.sort();
            shares
        };
        for _ in 0..4 {
            policy.observe("a", 4, 30);
        }
        policy.observe("b", 4, 30);
        assert_eq!(targets(&policy, &["a", "b"]), [1, 3]);
        for s in ["b", "c", "c"] {
            policy.observe(s, 4, 30);
        }
        assert_eq!(targets(&policy, &["a", "b", "c"]), [1, 1, 2]);
        for s in ["d", "e"] {
            policy.observe(s, 4, 30);
        }
        assert_eq!(
            targets(&policy, &["a", "b", "c", "d", "e"]),
            [0, 1, 1, 1, 1]
        );
        tokio::time::advance(Duration::from_secs(2)).await;
        policy.observe("a", 4, 30);
        assert_eq!(targets(&policy, &["a"]), [4]);
    }

    #[tokio::test(start_paused = true)]
    async fn peak_is_bounded_per_scope_and_decays_after_a_quiet_window() {
        let mut policy = Policy::default();
        for expected in [1, 2, 3, 4, 4] {
            assert_eq!(policy.observe("a", 4, 30), expected);
        }
        assert_eq!(policy.observe("b", 4, 30), 1);
        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(policy.observe("a", 4, 30), 4);
        tokio::time::advance(Duration::from_secs(14)).await;
        assert_eq!(policy.observe("a", 4, 30), 1);
        for n in 0..100 {
            policy.observe(&n.to_string(), 4, 30);
        }
        assert_eq!(policy.recent.len(), MAX_SCOPES);
        policy.back_off();
        assert_eq!(policy.target("a"), 0);
        assert_eq!(policy.observe("a", 1, 30), 0);
        assert_eq!(policy.observe("a", 4, 30), 0);
        tokio::time::advance(Duration::from_secs(6)).await;
        assert_eq!(policy.target("a"), 1);
        assert!(policy.recent.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn repeated_releases_coalesce_without_extending_the_deadline() {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let wait = tokio::spawn(after_release(
            rx,
            Instant::now() + RELEASE_QUIET * 2,
            |refill| match refill {
                Refill::AfterRelease { quiet: false, .. } => RefillResult::WaitForQuiet,
                _ => panic!("retry past deadline"),
            },
        ));
        tx.send(true).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        tx.send(true).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        assert!(!wait.is_finished());
        tx.send(true).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        tx.send(true).unwrap();
        wait.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_release_racing_the_policy_lock_gets_another_quiet_period() {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let start = Instant::now();
        let mut attempts = 0;
        let mut admissions = 0;
        tx.send(true).unwrap();
        after_release(rx, start + Duration::from_secs(2), |refill| {
            let Refill::AfterRelease {
                signal,
                quiet: true,
            } = refill
            else {
                return RefillResult::WaitForQuiet;
            };
            attempts += 1;
            if attempts == 1 {
                tx.send(true).unwrap();
            }
            if matches!(signal.has_changed(), Ok(false)) {
                admissions += 1;
            }
            RefillResult::Done
        })
        .await;
        assert_eq!((attempts, admissions), (2, 1));
        assert!(start.elapsed() >= RELEASE_QUIET * 2);
    }

    #[test]
    fn standby_is_disabled_until_a_provider_opts_in() {
        assert_eq!(Pool::default().count(), 0);
        let fake = crate::remote::fake::FakeRemote::new("fake");
        assert_eq!(fake.prewarm_secs(), None);
    }
}
