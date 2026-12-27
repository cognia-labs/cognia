//! The Host's one standing authority — ADR-0253 §1–§3.
//!
//! A member's brain, turns, sandboxed runs and sockets all hang off their
//! standing in the organization, which the collaboration plane owns. Every
//! Host path that needs it asks [`StandingAuthority::actions`]: device
//! admission and event audiences with [`Freshness::Cached`], execution,
//! organization-policy writes and the departure sweep with
//! [`Freshness::Fresh`]. There is no other lookup.
//!
//! # Cache
//!
//! A cached answer lives at most five seconds (`AdmissionCache`). The
//! standing-change stream (`standing_stream`) invalidates entries the moment
//! the plane reports a change. Every invalidation bumps an epoch, and a lookup
//! that started before it never writes its answer back, so a slow response
//! cannot restore what a notice removed.
//!
//! # Revocation
//!
//! A definite refusal of a person's organization standing (`person_not_member`,
//! `org_suspended`) revokes them on this Host: their model tickets are
//! revoked and no new one is minted, their sockets close, the
//! installed [`DepartureEnforcer`] cancels their turns and runs as
//! `revoked_during_run` and stops their brain, and brain start refuses them
//! until a lookup that began after the revocation finds them a member again.
//! A refusal found by any lookup acts at once; a notice from the stream only
//! makes the lookup happen sooner. The 10-second sweep re-checks everyone this
//! Host is doing something for, so a missed notice is bounded.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use serde_json::json;
use tokio::time::Instant as Deadline;

use crate::host_surface_gate::{map_authority_error, AdmissionCache, Person, Refusal};

/// How fresh an answer the caller needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Freshness {
    /// Admission of reads and ordinary writes: at most five seconds old.
    Cached,
    /// Execution, organization-policy writes, the sweep: asked now.
    Fresh,
}

/// The run-end reason a member sees for work the Host stopped because their
/// standing ended mid-run.
pub const REVOKED_DURING_RUN: &str = "revoked_during_run";

/// How often everyone this Host acts for is re-checked.
pub const SWEEP_INTERVAL: Duration = crate::auth_lease::RUN_AUTH_RENEW_INTERVAL;

/// Revocations kept at once. An evicted one only loses its race fence: brain
/// start still asks the plane, which still refuses.
const REVOCATION_LIMIT: usize = 4096;

/// A standing change the collaboration plane reported (ADR-0253 §2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StandingChange {
    pub org: String,
    pub user: Option<String>,
    pub workspace: Option<String>,
    pub kind: ChangeKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChangeKind {
    Offboarded,
    RoleChanged,
    WorkspaceRemoved,
    OrgSuspended,
    OrgResumed,
}

impl ChangeKind {
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "offboarded" => Self::Offboarded,
            "role_changed" => Self::RoleChanged,
            "workspace_removed" => Self::WorkspaceRemoved,
            "org_suspended" => Self::OrgSuspended,
            "org_resumed" => Self::OrgResumed,
            _ => return None,
        })
    }
}

/// A socket the authority wants closed now, rather than at its next
/// 25-second audience re-check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SocketClosure {
    Person(Person),
    Org(String),
    Device(String),
    /// A browser origin the Owner removed from Browser Access: every socket a
    /// page or extension at that origin opened closes (B08).
    Origin(String),
}

impl SocketClosure {
    /// Whether this closes the socket of `device`, bound to `person`.
    pub fn closes(&self, device: &str, person: Option<&Person>) -> bool {
        match self {
            Self::Device(target) => target == device,
            Self::Person(target) => person == Some(target),
            Self::Org(org) => person.is_some_and(|person| &person.org == org),
            Self::Origin(_) => false,
        }
    }

    /// Whether this closes a socket that a browser at `origin` opened. A
    /// socket with no `Origin` (a native client) is never named by one.
    pub fn closes_origin(&self, origin: Option<&str>) -> bool {
        matches!((self, origin), (Self::Origin(target), Some(origin)) if target == origin)
    }
}

/// On a partial inventory the visible placements still need a standing
/// decision. A failed scan can never retire previously known placements.
#[derive(Default)]
pub struct WorkspaceInventory {
    pub placements: Vec<(Person, String)>,
    pub complete: bool,
}

/// What the Host does when a person's standing ends (ADR-0253 §3). Installed
/// by the multi-tenant server, which owns the brains, the chat runtime and the
/// execution backend. A Host without one (a desktop, unit tests) still closes
/// sockets and refuses admission.
#[async_trait::async_trait]
pub trait DepartureEnforcer: Send + Sync {
    /// The people with a running brain or a live run on this Host.
    fn active_people(&self) -> Vec<Person>;
    /// Cancel `person`'s tool-less turns and sandboxed runs as
    /// [`REVOKED_DURING_RUN`], each with an audit entry, then stop their
    /// brain. `code` is the standing refusal that caused it.
    async fn depart(&self, person: &Person, code: &'static str);
    /// Cancel `person`'s runs placed in `workspace`; their other work goes on.
    async fn workspace_removed(&self, person: &Person, workspace: &str) -> Result<(), &'static str>;
    /// Every (person, workspace) with a live run placed in an organization
    /// workspace on this Host. The sweep and a reconnect re-check each pair's
    /// workspace standing, so a `workspace_removed` notice the Host missed
    /// still stops the run.
    async fn active_workspaces(&self) -> WorkspaceInventory;
}

#[derive(Default)]
struct Monitoring {
    enforcer: Option<Arc<dyn DepartureEnforcer>>,
    synced: bool,
    last_sweep: Option<Deadline>,
}

impl Monitoring {
    fn ready(&self) -> bool {
        self.enforcer.is_some() && self.synced
            && self.last_sweep.is_some_and(|at| at.elapsed() < 2 * SWEEP_INTERVAL)
    }
}

static MONITOR: Lazy<RwLock<Monitoring>> = Lazy::new(Default::default);

pub fn install_enforcer(enforcer: Option<Arc<dyn DepartureEnforcer>>) {
    *MONITOR.write() = Monitoring { enforcer, ..Monitoring::default() };
}

fn enforcer() -> Option<Arc<dyn DepartureEnforcer>> {
    MONITOR.read().enforcer.clone()
}

/// Require both a live periodic monitor and an authoritative resync of the
/// current connection. In particular a listener can come up before either.
pub fn execution_ready() -> bool {
    MONITOR.read().ready() && !crate::host_surface_gate::standing_admission_gate().lock().is_frozen()
}

pub(crate) fn stream_offline(reason: &'static str) {
    let mut monitor = MONITOR.write();
    monitor.synced = false;
    crate::host_surface_gate::standing_admission_gate().lock().freeze(reason);
}

#[derive(Clone, Copy, Debug)]
struct Revocation {
    code: &'static str,
    /// The epoch the revocation bumped to. A lookup that started at or after
    /// it may clear it; an earlier one may not.
    epoch: u64,
}

#[derive(Default)]
struct Revocations {
    people: HashMap<Person, Revocation>,
    orgs: HashMap<String, Revocation>,
}

impl Revocations {
    fn bound(&mut self) {
        while self.people.len() > REVOCATION_LIMIT {
            let Some(oldest) = self.people.iter().min_by_key(|(_, rev)| rev.epoch).map(|(p, _)| p.clone()) else { break };
            self.people.remove(&oldest);
        }
        while self.orgs.len() > REVOCATION_LIMIT {
            let Some(oldest) = self.orgs.iter().min_by_key(|(_, rev)| rev.epoch).map(|(o, _)| o.clone()) else { break };
            self.orgs.remove(&oldest);
        }
    }
}

/// See the module docs.
pub struct StandingAuthority {
    cache: Mutex<AdmissionCache>,
    epoch: AtomicU64,
    revocations: Mutex<Revocations>,
    /// Bumped on every revocation; sandboxed-run watchdogs wake on it.
    revoked: tokio::sync::watch::Sender<u64>,
    closures: tokio::sync::broadcast::Sender<SocketClosure>,
    /// People with an open device socket, counted.
    present: Arc<Mutex<HashMap<Person, usize>>>,
    /// Retain active and newly admitted placements across inventory outages.
    /// A successful scan may retire entries older than the start of that scan.
    workspaces: Mutex<HashMap<(Person, String), Deadline>>,
}

static AUTHORITY: Lazy<StandingAuthority> = Lazy::new(StandingAuthority::new);

/// The process's standing authority.
pub fn authority() -> &'static StandingAuthority {
    &AUTHORITY
}

impl StandingAuthority {
    fn new() -> Self {
        Self {
            cache: Mutex::new(AdmissionCache::default()),
            epoch: AtomicU64::new(0),
            revocations: Mutex::new(Revocations::default()),
            revoked: tokio::sync::watch::channel(0).0,
            closures: tokio::sync::broadcast::channel(256).0,
            present: Arc::new(Mutex::new(HashMap::new())),
            workspaces: Mutex::new(HashMap::new()),
        }
    }

    /// The actions `person` holds in their organization (`workspace: None`) or
    /// in one workspace. `Ok` is standing; `person_not_member` and
    /// `org_suspended` are definite and not retryable; `host_authority_unavailable`
    /// means the plane could not say.
    pub async fn actions(&self, person: &Person, workspace: Option<&str>, freshness: Freshness) -> Result<Vec<String>, Refusal> {
        let key = (person.clone(), workspace.map(str::to_string));
        let started = Instant::now();
        if freshness == Freshness::Cached {
            if let Some(result) = self.cache.lock().get(&key, started) {
                return result;
            }
        }
        // Invalidation also fences an in-flight caller. Retry once because
        // this process-wide epoch can change for an unrelated member.
        let mut retried = false;
        let (epoch, result) = loop {
            let epoch = self.epoch.load(Ordering::SeqCst);
            let result = lookup(person, workspace).await;
            let mut cache = self.cache.lock();
            if self.epoch.load(Ordering::SeqCst) == epoch {
                cache.insert(key.clone(), started, Instant::now(), result.clone());
                break (epoch, result);
            }
            if retried { return Err(unavailable()); }
            retried = true;
        };
        if workspace.is_none() {
            self.observe(person, &result, epoch);
        }
        // A member answer from a lookup that began before a revocation does
        // not lift it: the caller is refused like everyone after it.
        match (result, self.revocation(person)) {
            (Ok(_), Some(code)) => Err(revoked_refusal(code)),
            (Ok(_), _) if self.epoch.load(Ordering::SeqCst) != epoch => Err(unavailable()),
            (result, _) => result,
        }
    }

    /// Whether `person` may have a brain started for them now: a member, and
    /// not revoked since the last lookup that found them one.
    pub async fn admit(&self, person: &Person) -> Result<(), &'static str> {
        self.actions(person, None, Freshness::Cached).await.map_err(|refusal| refusal.code)?;
        self.revocation(person).map_or(Ok(()), Err)
    }

    /// [`StandingAuthority::revocation`] for a person's partition. Checked
    /// under `PERSON_CREDENTIAL_FENCE` before any member credential is minted,
    /// so a mint either lands before a revocation (which then revokes it) or
    /// is refused.
    pub fn partition_revocation(&self, partition: &crate::person_partition::PersonPartition) -> Option<&'static str> {
        self.revocation(&Person { org: partition.org_id.clone(), user: partition.user_id.clone() })
    }

    /// The refusal standing `person` under a revocation on this Host, if any.
    pub fn revocation(&self, person: &Person) -> Option<&'static str> {
        let revocations = self.revocations.lock();
        revocations.people.get(person).or_else(|| revocations.orgs.get(&person.org)).map(|rev| rev.code)
    }

    fn observe(&self, person: &Person, result: &Result<Vec<String>, Refusal>, epoch: u64) {
        match result {
            Ok(_) => {
                let mut revocations = self.revocations.lock();
                if self.epoch.load(Ordering::SeqCst) != epoch { return; }
                if revocations.people.get(person).is_some_and(|rev| rev.epoch <= epoch) {
                    revocations.people.remove(person);
                }
                // A member of the organization proves it is not suspended.
                if revocations.orgs.get(&person.org).is_some_and(|rev| rev.epoch <= epoch) {
                    revocations.orgs.remove(&person.org);
                }
            }
            Err(refusal) if refusal.code == "person_not_member" => self.revoke(person, "person_not_member"),
            Err(refusal) if refusal.code == "org_suspended" => self.revoke_org(&person.org, "org_suspended"),
            Err(_) => {}
        }
    }

    /// Increment the epoch and change the cache under one lock, so a lookup
    /// either sees the new epoch or wrote before the change.
    fn bump(&self, change: impl FnOnce(&mut AdmissionCache)) -> u64 {
        let mut cache = self.cache.lock();
        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        change(&mut cache);
        epoch
    }

    pub fn invalidate_person(&self, person: &Person) {
        self.bump(|cache| cache.forget_person(person));
    }

    pub fn invalidate_org(&self, org: &str) {
        self.bump(|cache| cache.forget_org(org));
    }

    pub fn invalidate_all(&self) {
        self.bump(AdmissionCache::clear);
    }

    /// Revoke `person` on this Host (see the module docs). A person already
    /// revoked for the same reason is left as is: their refusal stays cached
    /// and nothing is departed twice.
    pub fn revoke(&self, person: &Person, code: &'static str) {
        {
            // Lock order: revocations, then the cache (inside `bump`).
            let mut revocations = self.revocations.lock();
            if revocations.people.get(person).is_some_and(|rev| rev.code == code)
                || revocations.orgs.get(&person.org).is_some_and(|rev| rev.code == code)
            {
                return;
            }
            let epoch = self.bump(|cache| cache.forget_person(person));
            revocations.people.insert(person.clone(), Revocation { code, epoch });
            revocations.bound();
        }
        // Model access ends now, whatever is still running.
        crate::host_surface_gate::revoke_member_leases(&person.org, Some(&person.user));
        crate::org_policy::person_revoke_member(&person.org, Some(&person.user));
        self.revoked.send_modify(|generation| *generation = generation.wrapping_add(1));
        let _ = self.closures.send(SocketClosure::Person(person.clone()));
        crate::audit::record("person_standing_revoked", "standing-authority", "service", "deny",
            json!({ "orgId": person.org, "userId": person.user, "code": code }));
        if let Some(enforcer) = enforcer() {
            let person = person.clone();
            spawn(async move { enforcer.depart(&person, code).await });
        }
    }

    /// Revoke every member of `org` on this Host.
    pub fn revoke_org(&self, org: &str, code: &'static str) {
        {
            let mut revocations = self.revocations.lock();
            if revocations.orgs.get(org).is_some_and(|rev| rev.code == code) {
                return;
            }
            let epoch = self.bump(|cache| cache.forget_org(org));
            revocations.orgs.insert(org.to_string(), Revocation { code, epoch });
            revocations.bound();
        }
        // Fleet includes members with only a run, using the live lease list.
        // Snapshot them before draining that list.
        let departures = enforcer().map(|enforcer| {
            let mut people = enforcer.active_people();
            people.retain(|p| p.org == org);
            people.sort_by(|a, b| a.user.cmp(&b.user));
            people.dedup();
            (enforcer, people)
        });
        crate::host_surface_gate::revoke_member_leases(org, None);
        crate::org_policy::person_revoke_member(org, None);
        self.revoked.send_modify(|generation| *generation = generation.wrapping_add(1));
        let _ = self.closures.send(SocketClosure::Org(org.to_string()));
        crate::audit::record("org_standing_revoked", "standing-authority", "service", "deny",
            json!({ "orgId": org, "code": code }));
        if let Some((enforcer, people)) = departures {
            for person in people {
                let enforcer = enforcer.clone();
                spawn(async move { enforcer.depart(&person, code).await });
            }
        }
    }

    /// A paired device lost its authority (suspended, revoked): close its
    /// sockets on every transport now.
    pub fn close_device(&self, device: &str) {
        let _ = self.closures.send(SocketClosure::Device(device.to_string()));
    }

    /// The Owner removed `origin` from Browser Access: close every socket a
    /// browser at that origin opened, on every transport, now.
    pub fn close_origin(&self, origin: &str) {
        let _ = self.closures.send(SocketClosure::Origin(origin.to_string()));
    }

    /// Sockets subscribe here and close when a closure names them.
    pub fn closures(&self) -> tokio::sync::broadcast::Receiver<SocketClosure> {
        self.closures.subscribe()
    }

    /// Changes on every revocation. A watchdog re-checks its run then.
    pub fn revocations(&self) -> tokio::sync::watch::Receiver<u64> {
        self.revoked.subscribe()
    }

    /// Count `person` as present (an open device socket) while the guard lives.
    pub fn presence(&self, person: Person) -> Presence {
        *self.present.lock().entry(person.clone()).or_default() += 1;
        Presence { person, present: self.present.clone() }
    }

    /// Everyone this Host is doing something for: a brain, a run, a socket.
    pub fn active_people(&self) -> Vec<Person> {
        let mut people: Vec<Person> = self.present.lock().keys().cloned().collect();
        if let Some(enforcer) = enforcer() {
            people.extend(enforcer.active_people());
        }
        people.sort_by(|a, b| (&a.org, &a.user).cmp(&(&b.org, &b.user)));
        people.dedup();
        people
    }

    /// Apply one reported change (ADR-0253 §3). A notice only invalidates and
    /// asks again: a change replayed after the person was re-added acts on
    /// what the plane says now, not on the old row.
    pub async fn notice(&self, change: &StandingChange) -> bool {
        let person = change.user.as_ref().map(|user| Person { org: change.org.clone(), user: user.clone() });
        let deadline = Deadline::now() + SWEEP_INTERVAL;
        match (change.kind, person) {
            (ChangeKind::Offboarded, Some(person)) => {
                self.invalidate_person(&person);
                self.recheck(vec![person], deadline).await
            }
            (ChangeKind::RoleChanged, Some(person)) => {
                self.invalidate_person(&person);
                true
            }
            (ChangeKind::WorkspaceRemoved, Some(person)) => {
                self.invalidate_person(&person);
                let Some(workspace) = change.workspace.clone() else { return false };
                let Some(enforcer) = enforcer() else { return false };
                self.check_placements(enforcer, vec![(person, workspace)], deadline).await
            }
            (ChangeKind::OrgSuspended, _) => {
                self.invalidate_org(&change.org);
                let people = self.active_people().into_iter().filter(|p| p.org == change.org).collect();
                self.recheck(people, deadline).await
            }
            (ChangeKind::OrgResumed, _) => {
                self.invalidate_org(&change.org);
                true
            }
            // A partial notice requires a full resync before acknowledgment.
            (_, None) => {
                self.invalidate_org(&change.org);
                false
            }
        }
    }

    /// The stream lost its place. Forget everything and re-check everyone
    /// and every workspace. The caller may advance its cursor only on success.
    pub async fn flush(&self) -> bool {
        self.invalidate_all();
        self.sweep().await
    }

    pub(crate) async fn resync(&self) -> bool {
        stream_offline("standing_stream_gap");
        let Some(current) = enforcer() else { return false };
        if !self.flush().await { return false; }
        let mut monitor = MONITOR.write();
        if !monitor.enforcer.as_ref().is_some_and(|e| Arc::ptr_eq(&current, e)) { return false; }
        monitor.synced = true;
        crate::host_surface_gate::standing_admission_gate().lock().clear_freeze_after_authoritative_resync();
        true
    }

    /// Include a launch even before its binding appears in an inventory scan.
    pub fn track_workspace(&self, person: Person, workspace: String) {
        self.workspaces.lock().insert((person, workspace), Deadline::now());
    }

    /// A single absolute deadline covers enumeration, queueing and all
    /// requests. A slow first batch cannot extend later placements' authority.
    pub async fn sweep(&self) -> bool {
        self.sweep_until(Deadline::now() + SWEEP_INTERVAL).await
    }

    async fn sweep_until(&self, deadline: Deadline) -> bool {
        let (members, workspaces) = tokio::join!(
            self.recheck(self.active_people(), deadline),
            self.recheck_workspaces(deadline),
        );
        members && workspaces
    }

    async fn recheck_workspaces(&self, deadline: Deadline) -> bool {
        let Some(enforcer) = enforcer() else { return false };
        let started = Deadline::now();
        let WorkspaceInventory { placements: active, complete } =
            tokio::time::timeout_at(deadline, enforcer.active_workspaces()).await.unwrap_or_default();
        let placements = {
            let mut known = self.workspaces.lock();
            if complete {
                // Never erase a concurrent admission or a newer scan.
                known.retain(|_, at| *at >= started);
            } else {
                log::warn!("standing sweep could not confirm active workspace placements");
            }
            known.extend(active.into_iter().map(|key| (key, Deadline::now())));
            known.keys().cloned().collect()
        };
        // Even during an inventory outage, previously known placements still
        // have to prove standing by the same deadline.
        self.check_placements(enforcer, placements, deadline).await && complete
    }

    async fn check_placements(&self, enforcer: Arc<dyn DepartureEnforcer>,
        placements: Vec<(Person, String)>, deadline: Deadline) -> bool {
        use futures_util::StreamExt;
        let mut checks = futures_util::stream::iter(placements)
            .map(|(person, workspace)| async move {
                let result = self.check_until(&person, Some(&workspace), deadline).await;
                (person, workspace, result)
            }).buffer_unordered(8);
        let mut complete = true;
        let mut stops = Vec::new();
        while let Some((person, workspace, result)) = checks.next().await {
            complete &= authoritative(&result);
            if !matches!(result, Ok(actions) if actions.iter().any(|a| a == "execution.request")) {
                // Start each stop independently. A slow backend must not stall
                // the remaining lookups, or be cancelled at the deadline.
                let enforcer = enforcer.clone();
                stops.push(tokio::spawn(async move {
                    enforcer.workspace_removed(&person, &workspace).await
                }));
            }
        }
        for stop in stops {
            complete &= matches!(tokio::time::timeout_at(deadline, stop).await, Ok(Ok(Ok(()))));
        }
        complete
    }

    async fn check_until(&self, person: &Person, workspace: Option<&str>,
        deadline: Deadline) -> Result<Vec<String>, Refusal> {
        if Deadline::now() >= deadline { return Err(unavailable()); }
        let result = tokio::time::timeout_at(deadline, self.actions(person, workspace, Freshness::Fresh))
            .await.map_err(|_| unavailable())?;
        if Deadline::now() >= deadline { return Err(unavailable()); }
        result
    }

    async fn recheck(&self, people: Vec<Person>, deadline: Deadline) -> bool {
        use futures_util::StreamExt;
        futures_util::stream::iter(people)
            .map(|person| async move { authoritative(&self.check_until(&person, None, deadline).await) })
            .buffer_unordered(8)
            .fold(true, |ok, fresh| async move { ok && fresh })
            .await
    }

    /// Run independently of the stream, even while the stream reconnects.
    pub fn spawn_sweep(&'static self) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let started = Deadline::now();
                let fresh = self.sweep_until(started + SWEEP_INTERVAL).await;
                MONITOR.write().last_sweep = fresh.then_some(started);
            }
        })
    }
}

fn authoritative(result: &Result<Vec<String>, Refusal>) -> bool {
    match result {
        Ok(_) => true,
        Err(refusal) => matches!(refusal.code, "person_not_member" | "org_suspended"),
    }
}

fn unavailable() -> Refusal {
    Refusal { status: axum::http::StatusCode::SERVICE_UNAVAILABLE, code: "host_authority_unavailable" }
}

fn revoked_refusal(code: &'static str) -> Refusal {
    Refusal { status: axum::http::StatusCode::FORBIDDEN, code }
}

fn spawn(future: impl std::future::Future<Output = ()> + Send + 'static) {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(future);
        }
        Err(_) => log::warn!("standing: no runtime to apply a revocation on"),
    }
}

/// Counts one open socket of a person; see [`StandingAuthority::presence`].
pub struct Presence {
    person: Person,
    present: Arc<Mutex<HashMap<Person, usize>>>,
}

impl Drop for Presence {
    fn drop(&mut self) {
        let mut present = self.present.lock();
        if let Some(count) = present.get_mut(&self.person) {
            *count -= 1;
            if *count == 0 {
                present.remove(&self.person);
            }
        }
    }
}

async fn lookup(person: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(result) = test_support::get(&person.org) {
        return result;
    }
    crate::workspace_access::standing_actions(&person.org, workspace, &person.user)
        .await
        .map_err(map_authority_error)
}

/// Stand-in standing for an organization in tests: every lookup for it
/// answers here instead of asking a collaboration plane.
#[cfg(any(test, feature = "test-support"))]
pub mod test_support {
    use super::*;
    use axum::http::StatusCode;

    /// Per organization: how many guards are alive, and the refusal if any.
    type StandIn = (usize, Option<&'static str>);
    static RESULTS: Lazy<Mutex<HashMap<String, StandIn>>> = Lazy::new(Default::default);

    /// While alive, `org`'s people are members with no actions, or refused
    /// with the code given to [`Installed::refuse`]. Guards for one
    /// organization nest: the stand-in lasts until the last one drops.
    pub struct Installed(String);
    impl Installed {
        pub fn new(org: &str) -> Self {
            RESULTS.lock().entry(org.into()).or_insert((0, None)).0 += 1;
            Self(org.into())
        }
        pub fn refuse(&self, code: &'static str) {
            if let Some(entry) = RESULTS.lock().get_mut(&self.0) {
                entry.1 = Some(code);
            }
        }
        pub fn admit(&self) {
            if let Some(entry) = RESULTS.lock().get_mut(&self.0) {
                entry.1 = None;
            }
        }
    }
    impl Drop for Installed {
        fn drop(&mut self) {
            let mut results = RESULTS.lock();
            if let Some(entry) = results.get_mut(&self.0) {
                entry.0 -= 1;
                if entry.0 == 0 {
                    results.remove(&self.0);
                }
            }
        }
    }
    pub(super) fn get(org: &str) -> Option<Result<Vec<String>, Refusal>> {
        RESULTS.lock().get(org).map(|(_, code)| match code {
            Some(code) => Err(Refusal {
                status: if *code == "host_authority_unavailable" { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::FORBIDDEN },
                code,
            }),
            None => Ok(vec![]),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person(org: &str, user: &str) -> Person {
        Person { org: org.into(), user: user.into() }
    }

    /// Records only its own organization's departures: the enforcer slot is
    /// global, and another test's revocation may reach it.
    struct Recorder {
        org: &'static str,
        active: Vec<Person>,
        departed: Mutex<Vec<(Person, &'static str)>>,
        workspaces: Mutex<Vec<(Person, String)>>,
        placements: Vec<(Person, String)>,
    }

    #[async_trait::async_trait]
    impl DepartureEnforcer for Recorder {
        fn active_people(&self) -> Vec<Person> {
            self.active.clone()
        }
        async fn depart(&self, person: &Person, code: &'static str) {
            if person.org == self.org { self.departed.lock().push((person.clone(), code)); }
        }
        async fn workspace_removed(&self, person: &Person, workspace: &str) -> Result<(), &'static str> {
            if person.org == self.org { self.workspaces.lock().push((person.clone(), workspace.into())); }
            Ok(())
        }
        async fn active_workspaces(&self) -> WorkspaceInventory {
            WorkspaceInventory { placements: self.placements.clone(), complete: true }
        }
    }

    /// The enforcer is process-global; tests that install one take turns.
    static ENFORCER_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    struct Installed;
    impl Drop for Installed {
        fn drop(&mut self) {
            install_enforcer(None);
        }
    }

    async fn settle() {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cold_start_disconnect_and_a_stalled_sweep_all_refuse_execution() {
        let org = "org_standing_ready";
        let mut monitor = Monitoring::default();
        assert!(!monitor.ready());
        monitor.enforcer = Some(Arc::new(Recorder {
            org, active: vec![], departed: Mutex::default(), workspaces: Mutex::default(), placements: vec![],
        }));
        assert!(!monitor.ready());
        monitor.last_sweep = Some(Deadline::now());
        assert!(!monitor.ready());
        monitor.synced = true;
        assert!(monitor.ready());
        monitor.synced = false;
        assert!(!monitor.ready());
        monitor.synced = true;
        tokio::time::advance(2 * SWEEP_INTERVAL).await;
        assert!(!monitor.ready());
    }

    #[tokio::test(start_paused = true)]
    async fn one_deadline_covers_slow_inventory_and_every_queued_placement() {
        struct SlowScan(Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl DepartureEnforcer for SlowScan {
            fn active_people(&self) -> Vec<Person> { vec![] }
            async fn depart(&self, _: &Person, _: &'static str) { panic!("no membership refusal"); }
            async fn workspace_removed(&self, _: &Person, workspace: &str) -> Result<(), &'static str> {
                self.0.lock().push(workspace.into());
                Ok(())
            }
            async fn active_workspaces(&self) -> WorkspaceInventory {
                std::future::pending().await
            }
        }
        let _turn = ENFORCER_TURN.lock().await;
        let recorder = Arc::new(SlowScan(Mutex::default()));
        install_enforcer(Some(recorder.clone()));
        let _installed = Installed;
        let authority = StandingAuthority::new();
        for n in 0..25 {
            authority.track_workspace(person("org_standing_deadline", "usr_ada"), format!("ws_{n}"));
        }
        let started = Deadline::now();
        assert!(!authority.flush().await);
        settle().await;
        assert_eq!(started.elapsed(), SWEEP_INTERVAL);
        assert_eq!(recorder.0.lock().len(), 25);
        assert_eq!(authority.workspaces.lock().len(), 25);
    }

    #[tokio::test]
    async fn resync_requires_an_enforcer_and_authoritative_membership() {
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_failure";
        let standing = test_support::Installed::new(org);
        let authority = StandingAuthority::new();
        assert!(!authority.flush().await);
        let ada = person(org, "usr_ada");
        install_enforcer(Some(Arc::new(Recorder {
            org, active: vec![ada.clone()], departed: Mutex::default(), workspaces: Mutex::default(), placements: vec![],
        })));
        let _installed = Installed;
        standing.refuse("host_authority_unavailable");
        assert!(!authority.flush().await);
        assert_eq!(authority.revocation(&ada), None);
        standing.refuse("person_not_member");
        assert!(authority.flush().await);
        assert_eq!(authority.revocation(&ada), Some("person_not_member"));
    }

    #[tokio::test]
    async fn a_lookup_that_started_before_an_invalidation_never_writes_back() {
        let org = "org_standing_epoch";
        let standing = test_support::Installed::new(org);
        let authority = StandingAuthority::new();
        let ada = person(org, "usr_ada");
        assert!(authority.actions(&ada, None, Freshness::Cached).await.is_ok());
        // Cached: the refusal is not seen until the entry goes.
        standing.refuse("host_authority_unavailable");
        assert!(authority.actions(&ada, None, Freshness::Cached).await.is_ok());
        assert_eq!(authority.actions(&ada, None, Freshness::Fresh).await.unwrap_err().code, "host_authority_unavailable");
        standing.admit();
        authority.invalidate_person(&ada);
        assert!(authority.actions(&ada, None, Freshness::Cached).await.is_ok());
        // An answer measured against an older epoch is dropped.
        let started = authority.epoch.load(Ordering::SeqCst);
        authority.invalidate_org(org);
        {
            let mut cache = authority.cache.lock();
            if authority.epoch.load(Ordering::SeqCst) == started {
                cache.insert((ada.clone(), None), Instant::now(), Instant::now(), Ok(vec!["stale".into()]));
            }
        }
        assert!(authority.cache.lock().get(&(ada.clone(), None), Instant::now()).is_none());
    }

    #[tokio::test]
    async fn a_definite_refusal_revokes_closes_sockets_and_departs_once() {
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_depart";
        let standing = test_support::Installed::new(org);
        let ada = person(org, "usr_ada");
        let recorder = Arc::new(Recorder { org, active: vec![ada.clone()], departed: Mutex::new(vec![]), workspaces: Mutex::new(vec![]), placements: vec![] });
        install_enforcer(Some(recorder.clone()));
        let _installed = Installed;
        let authority = StandingAuthority::new();
        let mut closures = authority.closures();
        let mut revocations = authority.revocations();
        standing.refuse("person_not_member");
        assert_eq!(authority.actions(&ada, None, Freshness::Fresh).await.unwrap_err().code, "person_not_member");
        assert_eq!(authority.revocation(&ada), Some("person_not_member"));
        assert_eq!(closures.try_recv().unwrap(), SocketClosure::Person(ada.clone()));
        assert!(revocations.has_changed().unwrap());
        revocations.mark_unchanged();
        // Asking again does not depart twice, and the refusal stays cached
        // instead of every request asking the plane.
        let _ = authority.actions(&ada, None, Freshness::Fresh).await;
        settle().await;
        assert!(authority.cache.lock().get(&(ada.clone(), None), Instant::now()).is_some_and(|cached| cached.is_err()));
        assert_eq!(recorder.departed.lock().clone(), vec![(ada.clone(), "person_not_member")]);
        assert_eq!(authority.admit(&ada).await, Err("person_not_member"));
        // A workspace refusal is not a departure.
        let bob = person(org, "usr_bob");
        let _ = authority.actions(&bob, Some("ws_a"), Freshness::Fresh).await;
        assert_eq!(authority.revocation(&bob), None);
        // Rejoined: once the cached refusal is gone (five seconds at most), a
        // lookup that began after the revocation clears it.
        standing.admit();
        assert_eq!(authority.admit(&ada).await, Err("person_not_member"));
        authority.invalidate_person(&ada);
        assert!(authority.admit(&ada).await.is_ok());
        assert_eq!(authority.revocation(&ada), None);
    }

    #[tokio::test]
    async fn a_lookup_that_began_before_a_revocation_cannot_clear_it() {
        let org = "org_standing_race";
        let _standing = test_support::Installed::new(org);
        let authority = StandingAuthority::new();
        let ada = person(org, "usr_ada");
        let before = authority.epoch.load(Ordering::SeqCst);
        authority.revoke(&ada, "person_not_member");
        authority.observe(&ada, &Ok(vec![]), before);
        assert_eq!(authority.revocation(&ada), Some("person_not_member"));
        let before_invalidation = authority.epoch.load(Ordering::SeqCst);
        authority.invalidate_person(&ada);
        authority.observe(&ada, &Ok(vec![]), before_invalidation);
        assert_eq!(authority.revocation(&ada), Some("person_not_member"));
        // Whoever asked is refused too, not handed the stale member answer.
        assert_eq!(authority.partition_revocation(&ada.partition()), Some("person_not_member"));
        authority.observe(&ada, &Ok(vec![]), authority.epoch.load(Ordering::SeqCst));
        assert_eq!(authority.revocation(&ada), None);
    }

    #[tokio::test]
    async fn suspension_revokes_the_whole_organization_and_resumption_only_invalidates() {
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_suspend";
        let standing = test_support::Installed::new(org);
        // Every organization the enforcer reports has a stand-in: no test
        // asks a real plane.
        let _other = test_support::Installed::new("org_standing_other");
        let (ada, bob, other) = (person(org, "usr_ada"), person(org, "usr_bob"), person("org_standing_other", "usr_cy"));
        let recorder = Arc::new(Recorder { org, active: vec![ada.clone(), bob.clone(), other.clone()], departed: Mutex::new(vec![]), workspaces: Mutex::new(vec![]), placements: vec![] });
        install_enforcer(Some(recorder.clone()));
        let _installed = Installed;
        let authority = StandingAuthority::new();
        let mut closures = authority.closures();
        standing.refuse("org_suspended");
        authority.notice(&StandingChange { org: org.into(), user: None, workspace: None, kind: ChangeKind::OrgSuspended }).await;
        settle().await;
        let mut departed = recorder.departed.lock().clone();
        departed.sort_by(|a, b| a.0.user.cmp(&b.0.user));
        assert_eq!(departed, vec![(ada.clone(), "org_suspended"), (bob.clone(), "org_suspended")]);
        assert_eq!(closures.try_recv().unwrap(), SocketClosure::Org(org.into()));
        assert!(SocketClosure::Org(org.into()).closes("any", Some(&bob)));
        assert!(!SocketClosure::Org(org.into()).closes("any", Some(&other)));
        assert_eq!(authority.revocation(&person(org, "usr_new")), Some("org_suspended"));
        // Resuming starts nothing; the next lookup that finds a member clears it.
        standing.admit();
        authority.notice(&StandingChange { org: org.into(), user: None, workspace: None, kind: ChangeKind::OrgResumed }).await;
        assert_eq!(recorder.departed.lock().len(), 2);
        assert!(authority.admit(&ada).await.is_ok());
        assert_eq!(authority.revocation(&bob), None);
    }

    #[tokio::test]
    async fn a_workspace_removal_stops_on_denial_or_failed_renewal() {
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_workspace";
        let standing = test_support::Installed::new(org);
        let ada = person(org, "usr_ada");
        let recorder = Arc::new(Recorder { org, active: vec![], departed: Mutex::new(vec![]), workspaces: Mutex::new(vec![]), placements: vec![] });
        install_enforcer(Some(recorder.clone()));
        let _installed = Installed;
        let authority = StandingAuthority::new();
        let change = StandingChange { org: org.into(), user: Some("usr_ada".into()), workspace: Some("ws_a".into()), kind: ChangeKind::WorkspaceRemoved };
        // The stand-in answers a member with no actions: execution is gone.
        authority.notice(&change).await;
        assert_eq!(recorder.workspaces.lock().clone(), vec![(ada.clone(), "ws_a".to_string())]);
        // Unavailable standing cannot renew execution authority.
        standing.refuse("host_authority_unavailable");
        authority.notice(&change).await;
        assert_eq!(recorder.workspaces.lock().len(), 2);
        assert!(recorder.departed.lock().is_empty());
        assert_eq!(authority.revocation(&ada), None);
    }

    /// F38: a `workspace_removed` notice the Host never received (the stream
    /// was down, or replayed past it) is found by the sweep and by a
    /// reconnect's flush, which re-check every workspace a live run was placed
    /// in — not only each person's organization standing.
    #[tokio::test]
    async fn the_sweep_and_a_flush_stop_runs_in_a_workspace_whose_removal_was_missed() {
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_missed_workspace";
        let standing = test_support::Installed::new(org);
        let ada = person(org, "usr_ada");
        let recorder = Arc::new(Recorder {
            org,
            active: vec![],
            departed: Mutex::new(vec![]),
            workspaces: Mutex::new(vec![]),
            placements: vec![(ada.clone(), "ws_a".into())],
        });
        install_enforcer(Some(recorder.clone()));
        let _installed = Installed;
        let authority = StandingAuthority::new();
        // The stand-in answers a member with no actions in ws_a: no
        // `execution.request`, so the run placed there has lost its standing.
        authority.sweep().await;
        assert_eq!(recorder.workspaces.lock().clone(), vec![(ada.clone(), "ws_a".to_string())]);
        authority.flush().await;
        assert_eq!(recorder.workspaces.lock().len(), 2);
        // Failure to renew fences only the affected workspace.
        standing.refuse("host_authority_unavailable");
        assert!(!authority.sweep().await);
        assert_eq!(recorder.workspaces.lock().len(), 3);
        // The workspace check never departs the person from the organization.
        assert!(recorder.departed.lock().is_empty());
    }

    #[tokio::test]
    async fn a_role_change_only_drops_the_cached_answer() {
        let org = "org_standing_role";
        let standing = test_support::Installed::new(org);
        let authority = StandingAuthority::new();
        let ada = person(org, "usr_ada");
        assert!(authority.actions(&ada, None, Freshness::Cached).await.is_ok());
        standing.refuse("host_authority_unavailable");
        assert!(authority.actions(&ada, None, Freshness::Cached).await.is_ok());
        authority.notice(&StandingChange { org: org.into(), user: Some("usr_ada".into()), workspace: None, kind: ChangeKind::RoleChanged }).await;
        assert_eq!(authority.actions(&ada, None, Freshness::Cached).await.unwrap_err().code, "host_authority_unavailable");
        assert_eq!(authority.revocation(&ada), None);
    }

    #[tokio::test]
    async fn presence_counts_sockets_and_the_sweep_rechecks_them() {
        // The sweep also re-checks the people an installed enforcer reports.
        let _turn = ENFORCER_TURN.lock().await;
        let org = "org_standing_presence";
        let standing = test_support::Installed::new(org);
        let authority = StandingAuthority::new();
        let ada = person(org, "usr_ada");
        let first = authority.presence(ada.clone());
        let second = authority.presence(ada.clone());
        assert!(authority.active_people().contains(&ada));
        drop(first);
        assert!(authority.active_people().contains(&ada));
        standing.refuse("person_not_member");
        authority.sweep().await;
        assert_eq!(authority.revocation(&ada), Some("person_not_member"));
        drop(second);
        assert!(!authority.active_people().contains(&ada));
    }

    #[test]
    fn change_kinds_parse_the_planes_names_only() {
        for (name, kind) in [("offboarded", ChangeKind::Offboarded), ("role_changed", ChangeKind::RoleChanged),
            ("workspace_removed", ChangeKind::WorkspaceRemoved), ("org_suspended", ChangeKind::OrgSuspended),
            ("org_resumed", ChangeKind::OrgResumed)] {
            assert_eq!(ChangeKind::parse(name), Some(kind));
        }
        assert_eq!(ChangeKind::parse("Offboarded"), None);
        assert!(SocketClosure::Device("d".into()).closes("d", None));
        // B08: an origin closure names sockets by the origin that opened them,
        // never a native client's, and never by device or person.
        let origin = SocketClosure::Origin("http://localhost:3000".into());
        assert!(origin.closes_origin(Some("http://localhost:3000")));
        assert!(!origin.closes_origin(Some("http://127.0.0.1:3000")));
        assert!(!origin.closes_origin(None));
        assert!(!origin.closes("d", Some(&person("o", "u"))));
        assert!(!SocketClosure::Device("d".into()).closes_origin(Some("http://localhost:3000")));
        assert!(!SocketClosure::Person(person("o", "u")).closes("d", None));
    }
}
