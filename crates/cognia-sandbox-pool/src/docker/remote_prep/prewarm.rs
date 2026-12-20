//! Single-use blank Pods. Only successful eligible starts can trigger work.
//! The demand window influences sizing, never the authorization to claim.
use super::*;
use crate::capacity::{Dimension, LedgerView};
use cognia_external_agent::container_backend::AGENT_ID_LABEL;
use tokio::time::Instant;

const MAX_PODS: usize = 4;
const MAX_SCOPES: usize = 32;
const MAX_FILLS: usize = 2;
// Coalesce removals from the same wave. A new arrival cancels the retry.
const RELEASE_QUIET: Duration = Duration::from_millis(250);

enum Refill<'a> {
    Start,
    Continue(usize),
    AfterRelease(&'a tokio::sync::watch::Receiver<()>),
}

// Stop on a new start, a newer retry, backoff or drain (sender dropped).
// A stream of releases cannot extend the original demand window.
async fn after_release(
    mut signal: tokio::sync::watch::Receiver<()>,
    until: Instant,
    batch_fits: impl Fn() -> bool,
    mut attempt: impl FnMut(Refill<'_>),
) {
    let wait = async {
        while signal.changed().await.is_ok() {
            // Under pressure coalesce partial releases. Once a whole batch
            // and the normal foreground window fit, overlap the remaining
            // cleanup instead of restarting the quiet period on every exit.
            while !batch_fits() {
                match tokio::time::timeout(RELEASE_QUIET, signal.changed()).await {
                    Ok(Ok(())) => continue,
                    Ok(Err(_)) => return,
                    Err(_) => break,
                }
            }
            attempt(Refill::AfterRelease(&signal));
            // A consumed or canceled intent drops its sender. A racing or
            // partial release waits for another change under the same deadline.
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
}

#[derive(Default)]
struct Policy {
    generation: u64,
    blocked_until: Option<Instant>,
    recent: HashMap<String, Burst>,
    // One signal per provider. No reservation, credentials or live session.
    release: Option<tokio::sync::watch::Sender<()>>,
    // Idle permits above the normal window, never a lease or a waiting task.
    parked: Vec<tokio::sync::OwnedSemaphorePermit>,
    last_size: Option<Resources>,
    // Expected instance count once the most recent loans reach admission.
    projected_instances: u64,
}

struct Burst {
    arrivals: Vec<Instant>,
    peak: usize,
    until: Instant,
}

impl Policy {
    // Limit history even for a stream of never-repeated branches. Keep a
    // high-water mark for at most half of a standby's idle lifetime.
    fn observe(&mut self, scope: &str, cap: usize, ttl: u64) -> usize {
        self.release = None;
        let now = Instant::now();
        if self.blocked_until.is_some_and(|end| end > now) {
            return 0;
        }
        if cap <= 1 {
            return 1;
        }
        self.recent.retain(|_, b| b.until > now);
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
                arrivals: Vec::with_capacity(cap),
                peak: 0,
                until: now,
            });
        b.arrivals
            .retain(|t| now.duration_since(*t) < Duration::from_secs(1));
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

    fn back_off(&mut self) {
        self.release = None;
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
    pub(super) fn observe(&self, scope: &str, provider: &dyn RemoteProvisioner) -> usize {
        self.policy.lock().observe(
            scope,
            usize::from(provider.prewarm_max_pods()).clamp(1, MAX_PODS),
            provider.prewarm_secs().unwrap_or_default(),
        )
    }

    #[cfg(test)]
    pub(super) async fn ready(&self) -> bool {
        let mut any = false;
        for slot in &self.slots {
            any |= slot.entry.lock().await.is_some();
        }
        any
    }

    pub(super) fn capacity_released(&self) {
        if let Some(release) = &self.policy.lock().release {
            let _ = release.send(());
        }
    }

    pub(super) fn shutdown(&self, provider: &Arc<dyn RemoteProvisioner>) {
        self.policy.lock().release = None;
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

// Like try_spare, leave the larger of one request and the existing reserve.
// This estimate can only throttle lending. Real admission always uses the
// actual request under the ledger lock, including for a different size.
fn headroom(view: &LedgerView, size: Option<Resources>) -> u64 {
    if view.waiting_person != 0 || view.waiting_derived != 0 {
        return 0;
    }
    Dimension::ALL
        .into_iter()
        .filter_map(|d| {
            // Until the first sample, even the smallest positive charge
            // must fit. A known zero-cost dimension imposes no constraint.
            let unit = size.map_or(1, |request| request.get(d));
            view.budget
                .limit(d)?
                .saturating_sub(view.held.get(d))
                .saturating_sub(view.reserved.get(d).max(unit))
                .checked_div(unit)
        })
        .min()
        .unwrap_or(u64::MAX)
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
    // an active preparation. Only a caller about to queue can borrow one.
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
        if headroom(&view, policy.last_size) > pending {
            policy.projected_instances = view.held.instances.saturating_add(pending + 1);
            policy.parked.pop();
        }
    }

    pub(in crate::docker) fn cancel_standby_retry(&self) {
        if let Some(remote) = &self.remote {
            remote.standby.policy.lock().release = None;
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

    // Never queue for a lease or permit. Two workers at most, each subject to a
    // fresh capacity check before starting another Pod. Leave at least one
    // preparation permit available to foreground callers.
    fn fill_batch(
        &self,
        scope: &str,
        request: &ProvisionRequest,
        resources: Resources,
        owner: &str,
        generation: u64,
        refill: Refill<'_>,
    ) {
        let remote = self.remote.as_ref().expect("remote");
        let Some(ttl) = remote.provisioner.prewarm_secs() else {
            return;
        };
        let pool = &remote.standby;
        let mut policy = pool.policy.lock();
        if policy.generation != generation {
            return;
        }
        let can_defer = matches!(refill, Refill::Start);
        let remaining = match refill {
            Refill::Continue(n) => n,
            Refill::Start => {
                policy.release = None;
                MAX_PODS
            }
            Refill::AfterRelease(signal) => {
                // Check under the same lock as observe/back_off/drain. A stale
                // timer cannot cancel a newer intent or restart after shutdown.
                if !matches!(signal.has_changed(), Ok(false)) || policy.target(scope) < 2 {
                    return;
                }
                MAX_PODS
            }
        };
        let cap = usize::from(remote.provisioner.prewarm_max_pods()).min(MAX_PODS);
        let slots = &pool.slots[..cap];
        let mut active = 0;
        let mut held = 0;
        for cell in slots {
            if let Some(fill) = cell.fill.lock().as_ref() {
                active += 1;
                held += usize::from(fill.scope == scope);
            } else {
                // A just-published Pod may already have a waiter on its
                // mutex. Count it until a claim or discard actually finishes.
                held += usize::from(cell.entry.try_lock().map_or(true, |entry| {
                    entry.as_ref().is_some_and(|pod| pod.scope == scope)
                }));
            }
        }
        let desired = policy.target(scope);
        let mut target = desired;
        if let Some(ceiling) = elastic_ceiling(remote) {
            policy.last_size = Some(resources);
            let view = remote.ledger.view();
            // A second speculative batch can occupy the very slots needed
            // by the next burst. Count published blanks as well as fills.
            // Once foreground instances leave, restore the full idle target.
            let required = ceiling + desired.saturating_sub(held);
            if view.held.instances > held as u64
                && headroom(&view, Some(resources)) < required as u64
            {
                target = target.min(MAX_FILLS);
            }
        }
        let mut deferred = target < desired && held < desired;
        // A partial release can make room for just one blank. Use that
        // capacity without losing the original, time-bounded notification
        // for the rest of the wave. Never extend it or retry on a timer.
        if matches!(refill, Refill::AfterRelease(_))
            && (!deferred
                || self.prepare_slots.available_permits() < 2
                || remote.ledger.has_waiters_or_blocked_demand(None))
        {
            policy.release = None;
        }
        // A release can arrive before these workers finish. Carry the
        // original deficit forward, rechecking the live cap on completion.
        let mut need = desired.saturating_sub(held).min(remaining);
        for (index, cell) in slots.iter().enumerate() {
            if held >= target
                || need == 0
                || active >= MAX_FILLS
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
            *cell.fill.lock() = Some(Fill {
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
                let provision = remote
                    .provisioner
                    .provision_standby(&next, Some(interrupted))
                    .await;
                let interrupted = cell.fill.lock().take().is_none();
                let (id, uid) = match provision {
                    Ok((id, uid)) => (id, Some(uid)),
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
        // A partial batch can succeed while foreground work still owns
        // capacity. Restore the original target on confirmed releases.
        if can_defer
            && deferred
            && desired >= 2
            && !remote.ledger.has_waiters_or_blocked_demand(None)
        {
            // Never retain a foreground runtime key in a pending retry.
            let Some(template) = rekey(request, &self.config.deployment_id, "", String::new())
            else {
                return;
            };
            let until = policy.recent[scope].until;
            let (release, signal) = tokio::sync::watch::channel(());
            policy.release = Some(release);
            let weak = self.own.clone();
            let owner = owner.to_owned();
            let scope = scope.to_owned();
            let capacity = weak.clone();
            let batch_fits = move || {
                let Some(backend) = capacity.upgrade() else {
                    return false;
                };
                let remote = backend.remote.as_ref().expect("remote");
                elastic_ceiling(remote).is_some()
                    && backend.prepare_slots.available_permits() > MAX_FILLS
                    && headroom(&remote.ledger.view(), Some(resources))
                        >= (MAX_CONCURRENT_PREPARES + MAX_FILLS) as u64
            };
            tokio::spawn(after_release(signal, until, batch_fits, move |refill| {
                if let Some(backend) = weak.upgrade() {
                    backend.fill_batch(&scope, &template, resources, &owner, generation, refill);
                }
            }));
        }
    }

    pub(super) async fn claim_standby(
        &self,
        scope: &str,
        request: &mut ProvisionRequest,
    ) -> Option<String> {
        let remote = self.remote.as_ref()?;
        // A slow control plane gets a single verification budget per start.
        use futures_util::stream::{FuturesUnordered, StreamExt};

        let start = Instant::now();
        let deadline = start + Duration::from_secs(2);
        let mut cells = remote.standby.slots.iter();
        let mut pending = FuturesUnordered::new();
        let mut grace = Duration::from_millis(300);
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
                // When a duplicate cold start would eat the last reserve,
                // give matching fills a single age-based grace period.
                if pending.is_empty() || elastic_ceiling(remote).is_none() {
                    return None;
                }
                let view = remote.ledger.view();
                let size = Resources::instance_of(&request.size);
                if view.waiting_person != 0
                    || view.waiting_derived != 0
                    || headroom(&view, Some(size)) > 0
                {
                    return None;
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
            policy.release = None;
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

    #[test]
    fn queue_and_tightest_budget_bound_lending_even_before_the_first_sample() {
        let mut view = LedgerView {
            budget: crate::capacity::Budget {
                cpu_millis: Some(600),
                memory_mib: Some(1024),
                instances: Some(17),
                ..Default::default()
            },
            held: Resources::default(),
            reserved: Resources::default(),
            waiting_person: 0,
            waiting_derived: 0,
        };
        let size = Some(Resources {
            instances: 1,
            cpu_millis: 150,
            memory_mib: 128,
            ..Default::default()
        });
        assert_eq!(headroom(&view, size), 3);
        view.held.cpu_millis = 600;
        assert_eq!(headroom(&view, None), 0);
        view.held.cpu_millis = 0;
        view.held.memory_mib = 1024;
        assert_eq!(headroom(&view, None), 0);
        view.held.memory_mib = 512;
        view.reserved.memory_mib = 384;
        assert_eq!(headroom(&view, size), 1);
        view.waiting_person = 1;
        assert_eq!(headroom(&view, size), 0);
        view.waiting_person = 0;
        view.waiting_derived = 1;
        assert_eq!(headroom(&view, size), 0);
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
        let (tx, rx) = tokio::sync::watch::channel(());
        let wait = tokio::spawn(after_release(
            rx,
            Instant::now() + RELEASE_QUIET * 2,
            || false,
            |_| panic!("retry past deadline"),
        ));
        tx.send(()).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        tx.send(()).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        assert!(!wait.is_finished());
        tx.send(()).unwrap();
        tokio::time::sleep(RELEASE_QUIET / 2).await;
        tx.send(()).unwrap();
        wait.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_release_racing_the_policy_lock_gets_another_quiet_period() {
        let (tx, rx) = tokio::sync::watch::channel(());
        let start = Instant::now();
        let mut attempts = 0;
        let mut admissions = 0;
        tx.send(()).unwrap();
        after_release(
            rx,
            start + Duration::from_secs(2),
            || false,
            |refill| {
                let Refill::AfterRelease(signal) = refill else {
                    unreachable!()
                };
                attempts += 1;
                if attempts == 1 {
                    tx.send(()).unwrap();
                }
                if matches!(signal.has_changed(), Ok(false)) {
                    admissions += 1;
                }
            },
        )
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
