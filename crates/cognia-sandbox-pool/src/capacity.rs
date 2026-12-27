//! Capacity leases (ADR-0269).
//!
//! Each provider member owns one [`CapacityLedger`]: a budget per resource
//! dimension and the leases charged against it. A start takes its [`Lease`]
//! before anything is prepared, and a full ledger makes it wait in a visible,
//! cancellable queue instead of failing late.
//!
//! - **Release on drop.** A [`Lease`] gives its charge back when its last
//!   handle drops. A driver keeps the handle in the entry it removes only once
//!   the runtime is confirmed gone, the way `remote_prep` already keeps an
//!   instance's slot, so a delete that was merely requested keeps the charge.
//! - **Cancel by dropping.** Dropping the future [`CapacityLedger::acquire`]
//!   returns withdraws the start from the queue, and gives back a lease it was
//!   granted but never received.
//! - **A person goes first (ADR-0248).** Derived starts never use the reserved
//!   share, and while a person's start waits at the head, no derived start is
//!   admitted.
//! - **Fair within each priority.** Starts are ordered by their owner's dominant
//!   share of the budget (the largest fraction of any budgeted dimension the
//!   owner holds), lowest first, then by arrival. The order is strict: a start
//!   that does not fit holds back the ones behind it, so a large request is
//!   never starved by a stream of small ones.
//!
//! Pure bookkeeping: nothing here talks to a driver.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use cognia_environment::catalog::SizeClass;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

/// A resource a ledger can budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Dimension {
    CpuMillis,
    MemoryMib,
    EphemeralStorageMib,
    VolumeMib,
    Instances,
}

impl Dimension {
    pub const ALL: [Dimension; 5] = [
        Dimension::CpuMillis,
        Dimension::MemoryMib,
        Dimension::EphemeralStorageMib,
        Dimension::VolumeMib,
        Dimension::Instances,
    ];
}

/// An amount of every dimension.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    pub cpu_millis: u64,
    pub memory_mib: u64,
    pub ephemeral_storage_mib: u64,
    pub volume_mib: u64,
    pub instances: u64,
}

impl Resources {
    /// Convert this capacity slice into a multi-tenant 4-dimension [`crate::org_quota::QuotaVector`]
    /// (ADR-0272 F10/F11) so `CapacityLedger` and `OrgQuotaLedger` share one budget model.
    pub fn to_quota_vector(
        self,
        pids: u64,
        inodes: u64,
        cost_cents: u64,
    ) -> crate::org_quota::QuotaVector {
        crate::org_quota::QuotaVector {
            cpu_millis: self.cpu_millis,
            memory_mib: self.memory_mib,
            pids,
            storage_mib: self.ephemeral_storage_mib.saturating_add(self.volume_mib),
            inodes,
            desktops: 0,
            bg_tasks: self.instances,
            cost_cents,
        }
    }

    /// The share a ledger keeps for one person's start (ADR-0269 §4): by
    /// default enough for the largest of the member's admitted `classes` in
    /// every dimension, else the class `choice` names, or nothing for
    /// [`NO_RESERVED_SHARE`]. A ledger too small to keep it keeps none and
    /// relies on ordering alone (see [`CapacityLedger::new`]).
    pub fn reserved_for(classes: &[SizeClass], choice: Option<&str>) -> Result<Self, String> {
        match choice.map(str::trim).filter(|choice| !choice.is_empty()) {
            Some(NO_RESERVED_SHARE) => Ok(Self::default()),
            Some(id) => classes
                .iter()
                .find(|class| class.id == id)
                .map(Self::instance_of)
                .ok_or_else(|| format!("{id:?} is not a size class this Host admits")),
            None => Ok(classes.iter().map(Self::instance_of).fold(Self::default(), |share, class| {
                Self {
                    cpu_millis: share.cpu_millis.max(class.cpu_millis),
                    memory_mib: share.memory_mib.max(class.memory_mib),
                    ephemeral_storage_mib: share.ephemeral_storage_mib.max(class.ephemeral_storage_mib),
                    volume_mib: share.volume_mib.max(class.volume_mib),
                    instances: share.instances.max(class.instances),
                }
            })),
        }
    }

    /// What one new instance of `size` asks for.
    pub fn instance_of(size: &SizeClass) -> Self {
        Self {
            cpu_millis: u64::from(size.cpu_millis),
            memory_mib: u64::from(size.memory_mib),
            ephemeral_storage_mib: u64::from(size.ephemeral_storage_mib),
            volume_mib: u64::from(size.volume_mib),
            instances: 1,
        }
    }

    pub fn get(&self, dimension: Dimension) -> u64 {
        match dimension {
            Dimension::CpuMillis => self.cpu_millis,
            Dimension::MemoryMib => self.memory_mib,
            Dimension::EphemeralStorageMib => self.ephemeral_storage_mib,
            Dimension::VolumeMib => self.volume_mib,
            Dimension::Instances => self.instances,
        }
    }

    fn slot(&mut self, dimension: Dimension) -> &mut u64 {
        match dimension {
            Dimension::CpuMillis => &mut self.cpu_millis,
            Dimension::MemoryMib => &mut self.memory_mib,
            Dimension::EphemeralStorageMib => &mut self.ephemeral_storage_mib,
            Dimension::VolumeMib => &mut self.volume_mib,
            Dimension::Instances => &mut self.instances,
        }
    }

    fn add(&mut self, other: &Resources) {
        for dimension in Dimension::ALL {
            let slot = self.slot(dimension);
            *slot = slot.saturating_add(other.get(dimension));
        }
    }

    fn subtract(&mut self, other: &Resources) {
        for dimension in Dimension::ALL {
            let slot = self.slot(dimension);
            *slot = slot.saturating_sub(other.get(dimension));
        }
    }

    fn is_zero(&self) -> bool {
        Dimension::ALL
            .iter()
            .all(|dimension| self.get(*dimension) == 0)
    }
}

/// A ledger's limit per dimension. `None` leaves the dimension unbudgeted:
/// the member cannot enforce or measure it (a disk the storage driver does not
/// cap), so it is reported as such rather than as free.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    pub cpu_millis: Option<u64>,
    pub memory_mib: Option<u64>,
    pub ephemeral_storage_mib: Option<u64>,
    pub volume_mib: Option<u64>,
    pub instances: Option<u64>,
}

impl Budget {
    pub fn limit(&self, dimension: Dimension) -> Option<u64> {
        match dimension {
            Dimension::CpuMillis => self.cpu_millis,
            Dimension::MemoryMib => self.memory_mib,
            Dimension::EphemeralStorageMib => self.ephemeral_storage_mib,
            Dimension::VolumeMib => self.volume_mib,
            Dimension::Instances => self.instances,
        }
    }
}

/// Who a start is for (ADR-0248). The door that admits the work sets it, and a
/// start that names none is `Derived`, which can only make a person wait.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum Origin {
    Person,
    #[default]
    Derived,
}

impl From<cognia_external_agent::spawn_authority::ExecutionOrigin> for Origin {
    /// The placement's stamped origin is the ledger band (ADR-0269 §4).
    fn from(origin: cognia_external_agent::spawn_authority::ExecutionOrigin) -> Self {
        match origin {
            cognia_external_agent::spawn_authority::ExecutionOrigin::Person => Origin::Person,
            cognia_external_agent::spawn_authority::ExecutionOrigin::Derived => Origin::Derived,
        }
    }
}

impl From<Origin> for cognia_external_agent::spawn_authority::ExecutionOrigin {
    /// The band a start waited in, as its run receipt names it (ADR-0269 C8).
    fn from(origin: Origin) -> Self {
        match origin {
            Origin::Person => Self::Person,
            Origin::Derived => Self::Derived,
        }
    }
}

impl Origin {
    /// How long a start waits for capacity before it is refused (ADR-0269
    /// defaults, confirmed 2026-12-12): a person is told within minutes,
    /// derived work may wait out a busy hour.
    pub fn queue_deadline(self) -> Duration {
        match self {
            Origin::Person => PERSON_QUEUE_DEADLINE,
            Origin::Derived => DERIVED_QUEUE_DEADLINE,
        }
    }
}

/// The reserved-share setting that keeps none ([`Resources::reserved_for`]).
pub const NO_RESERVED_SHARE: &str = "none";

/// See [`Origin::queue_deadline`].
pub const PERSON_QUEUE_DEADLINE: Duration = Duration::from_secs(10 * 60);
/// See [`Origin::queue_deadline`].
pub const DERIVED_QUEUE_DEADLINE: Duration = Duration::from_secs(60 * 60);

/// One start's claim on a ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseRequest {
    /// The placement's operation id. A second request for an id whose lease
    /// is still held shares that lease instead of being charged again.
    pub op_id: String,
    pub request: Resources,
    pub origin: Origin,
    /// The ADR-0253 partition the start belongs to: the unit of fair sharing.
    pub owner: String,
}

/// Why a start is waiting, reported when it starts waiting and whenever its
/// place or the dimension it waits on changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitReport {
    /// 1-based place among the starts still waiting, in admission order.
    pub position: usize,
    /// The first dimension the request does not fit in right now. `None` when
    /// it would fit but waits behind an earlier start.
    pub dimension: Option<Dimension>,
    pub band: Origin,
}

/// Why a start got no lease.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapacityRefusal {
    /// The request can never fit this member: larger than its budget, or, for
    /// derived work, larger than what the reserved share leaves.
    Oversized { dimension: Dimension },
    /// The queue deadline passed. Names the dimension it last waited on.
    Timeout { dimension: Option<Dimension> },
    /// A start with the same operation id is already waiting.
    AlreadyWaiting,
}

impl CapacityRefusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Oversized { .. } => "sandbox_capacity_oversized",
            Self::Timeout { .. } => "sandbox_capacity_timeout",
            Self::AlreadyWaiting => "sandbox_capacity_duplicate",
        }
    }
}

impl std::fmt::Display for CapacityRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Oversized { dimension } => {
                write!(
                    f,
                    "the request is larger than this provider can hold ({dimension:?})"
                )
            }
            Self::Timeout {
                dimension: Some(dimension),
            } => write!(f, "no capacity freed in time ({dimension:?})"),
            Self::Timeout { dimension: None } => {
                write!(
                    f,
                    "no capacity freed in time (queued behind earlier starts)"
                )
            }
            Self::AlreadyWaiting => write!(f, "this start is already waiting for capacity"),
        }
    }
}

/// What a console shows about one ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LedgerView {
    pub budget: Budget,
    pub held: Resources,
    /// The share derived work cannot take, as applied (zero where the member
    /// is too small to keep it).
    pub reserved: Resources,
    pub waiting_person: usize,
    pub waiting_derived: usize,
}

pub(crate) enum FillWait {
    Skip,
    Roomy { held: u64 },
    LastSlot,
    Full,
}

impl LedgerView {
    /// Number of equal-size blanks that fit after protecting foreground work.
    /// Before the first sample, require room for a positive unit in each budget.
    pub(crate) fn spare_slots(&self, size: Option<Resources>) -> u64 {
        if self.waiting_person != 0 || self.waiting_derived != 0 {
            return 0;
        }
        Dimension::ALL
            .into_iter()
            .filter_map(|d| {
                let unit = size.map_or(1, |request| request.get(d));
                let available = self.budget.limit(d)?.saturating_sub(self.held.get(d));
                let reserve = self.reserved.get(d).max(unit);
                // Even a zero-cost dimension must respect the existing reserve.
                if available < reserve {
                    return Some(0);
                }
                (available - reserve).checked_div(unit)
            })
            .min()
            .unwrap_or(u64::MAX)
    }
}

struct Held {
    request: Resources,
    owner: String,
    generation: u64,
    handle: Weak<LeaseInner>,
}

struct Waiter {
    op_id: String,
    request: Resources,
    origin: Origin,
    owner: String,
    seq: u64,
    notify: Arc<Notify>,
    /// Charged by [`State::pump`]; the waiting future turns it into a lease.
    granted: Option<u64>,
}

struct State {
    budget: Budget,
    reserve: Resources,
    held: Resources,
    by_owner: HashMap<String, Resources>,
    leases: HashMap<String, Held>,
    queue: Vec<Waiter>,
    seq: u64,
    generation: u64,
}

impl State {
    /// The reserve that applies in `dimension`: none where the member cannot
    /// keep it and still run one start of the reserved size for derived work.
    fn reserve(&self, dimension: Dimension) -> u64 {
        match self.budget.limit(dimension) {
            Some(limit) if self.reserve.get(dimension).saturating_mul(2) <= limit => {
                self.reserve.get(dimension)
            }
            _ => 0,
        }
    }

    fn cap(&self, dimension: Dimension, origin: Origin) -> Option<u64> {
        let limit = self.budget.limit(dimension)?;
        Some(match origin {
            Origin::Person => limit,
            Origin::Derived => limit - self.reserve(dimension),
        })
    }

    fn oversized(&self, request: &Resources, origin: Origin) -> Option<Dimension> {
        Dimension::ALL.into_iter().find(|dimension| {
            self.cap(*dimension, origin)
                .is_some_and(|cap| request.get(*dimension) > cap)
        })
    }

    fn blocking(&self, request: &Resources, origin: Origin) -> Option<Dimension> {
        Dimension::ALL.into_iter().find(|dimension| {
            self.cap(*dimension, origin).is_some_and(|cap| {
                self.held
                    .get(*dimension)
                    .saturating_add(request.get(*dimension))
                    > cap
            })
        })
    }

    fn dominant_share(&self, owner: &str) -> f64 {
        let Some(held) = self.by_owner.get(owner) else {
            return 0.0;
        };
        Dimension::ALL
            .into_iter()
            .filter_map(|dimension| {
                let limit = self.budget.limit(dimension).filter(|limit| *limit > 0)?;
                Some(held.get(dimension) as f64 / limit as f64)
            })
            .fold(0.0, f64::max)
    }

    /// Indices of the starts still waiting, in admission order.
    fn order(&self) -> Vec<usize> {
        let mut waiting: Vec<usize> = (0..self.queue.len())
            .filter(|index| self.queue[*index].granted.is_none())
            .collect();
        waiting.sort_by(|left, right| {
            let (a, b) = (&self.queue[*left], &self.queue[*right]);
            let band = |origin: Origin| match origin {
                Origin::Person => 0,
                Origin::Derived => 1,
            };
            band(a.origin)
                .cmp(&band(b.origin))
                .then_with(|| self.dominant_share(&a.owner).total_cmp(&self.dominant_share(&b.owner)))
                .then(a.seq.cmp(&b.seq))
        });
        waiting
    }

    fn charge(&mut self, op_id: &str, request: Resources, owner: &str) -> u64 {
        self.generation += 1;
        self.held.add(&request);
        self.by_owner
            .entry(owner.to_string())
            .or_default()
            .add(&request);
        self.leases.insert(
            op_id.to_string(),
            Held {
                request,
                owner: owner.to_string(),
                generation: self.generation,
                handle: Weak::new(),
            },
        );
        self.generation
    }

    /// Give back the charge of `op_id` if it is still the `generation` charged.
    fn uncharge(&mut self, op_id: &str, generation: u64) -> bool {
        let matches = self
            .leases
            .get(op_id)
            .is_some_and(|held| held.generation == generation);
        if !matches {
            return false;
        }
        let held = self.leases.remove(op_id).expect("checked above");
        self.held.subtract(&held.request);
        if let Some(owned) = self.by_owner.get_mut(&held.owner) {
            owned.subtract(&held.request);
            if owned.is_zero() {
                self.by_owner.remove(&held.owner);
            }
        }
        true
    }

    /// Admit waiting starts in order until one does not fit, then wake every
    /// waiter so each can read its grant or its new place.
    fn pump(&mut self) {
        while let Some(&next) = self.order().first() {
            let (request, origin) = (self.queue[next].request, self.queue[next].origin);
            if self.blocking(&request, origin).is_some() {
                // Strict order: a person at the head holds back every derived
                // start, and a derived start the ones behind it.
                break;
            }
            let (op_id, owner) = (
                self.queue[next].op_id.clone(),
                self.queue[next].owner.clone(),
            );
            let generation = self.charge(&op_id, request, &owner);
            self.queue[next].granted = Some(generation);
        }
        for waiter in &self.queue {
            waiter.notify.notify_one();
        }
    }

    fn report(&self, op_id: &str) -> Option<WaitReport> {
        let order = self.order();
        let position = order
            .iter()
            .position(|index| self.queue[*index].op_id == op_id)?;
        let waiter = &self.queue[order[position]];
        Some(WaitReport {
            position: position + 1,
            dimension: self.blocking(&waiter.request, waiter.origin),
            band: waiter.origin,
        })
    }

    fn view(&self) -> LedgerView {
        let mut reserved = Resources::default();
        for dimension in Dimension::ALL {
            *reserved.slot(dimension) = self.reserve(dimension);
        }
        let waiting = |origin: Origin| {
            self.queue
                .iter()
                .filter(|waiter| waiter.granted.is_none() && waiter.origin == origin)
                .count()
        };
        LedgerView {
            budget: self.budget,
            held: self.held,
            reserved,
            waiting_person: waiting(Origin::Person),
            waiting_derived: waiting(Origin::Derived),
        }
    }
}

struct Shared {
    state: Mutex<State>,
}

impl Shared {
    fn release(&self, op_id: &str, generation: u64) {
        let mut state = self.state.lock();
        if state.uncharge(op_id, generation) {
            state.pump();
        }
    }
}

/// One member's budget and the leases charged against it.
#[derive(Clone)]
pub struct CapacityLedger {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for CapacityLedger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CapacityLedger")
            .field("view", &self.view())
            .finish()
    }
}

struct LeaseInner {
    shared: Arc<Shared>,
    op_id: String,
    request: Resources,
    generation: u64,
}

impl Drop for LeaseInner {
    fn drop(&mut self) {
        self.shared.release(&self.op_id, self.generation);
    }
}

/// A start's charge on a ledger, given back when the last handle drops.
#[derive(Clone)]
pub struct Lease {
    inner: Arc<LeaseInner>,
}

impl std::fmt::Debug for Lease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lease")
            .field("op_id", &self.inner.op_id)
            .field("request", &self.inner.request)
            .finish()
    }
}

impl Lease {
    #[cfg(test)]
    pub(crate) fn owner(&self) -> String {
        self.inner.shared.state.lock().leases[self.op_id()]
            .owner
            .clone()
    }

    pub fn op_id(&self) -> &str {
        &self.inner.op_id
    }

    pub fn request(&self) -> Resources {
        self.inner.request
    }
}

/// Withdraws a start whose waiting future was dropped, giving back a grant it
/// never collected.
struct Withdraw<'a> {
    shared: &'a Arc<Shared>,
    op_id: &'a str,
    armed: bool,
}

impl Drop for Withdraw<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut state = self.shared.state.lock();
        let Some(index) = state.queue.iter().position(|w| w.op_id == self.op_id) else {
            return;
        };
        let waiter = state.queue.remove(index);
        if let Some(generation) = waiter.granted {
            state.uncharge(&waiter.op_id, generation);
        }
        state.pump();
    }
}

impl CapacityLedger {
    /// Construct a multi-tenant [`crate::org_quota::OrgQuotaLedger`] bounded by
    /// this ledger's physical compute/storage capacity and interactive reserve.
    pub fn to_org_quota_ledger(
        &self,
        max_pids: u64,
        max_inodes: u64,
        max_cost_cents: u64,
    ) -> Result<crate::org_quota::OrgQuotaLedger, &'static str> {
        let state = self.shared.state.lock();
        let total = Resources {
            cpu_millis: state.budget.cpu_millis.unwrap_or(0),
            memory_mib: state.budget.memory_mib.unwrap_or(0),
            ephemeral_storage_mib: state.budget.ephemeral_storage_mib.unwrap_or(0),
            volume_mib: state.budget.volume_mib.unwrap_or(0),
            instances: state.budget.instances.unwrap_or(0),
        }
        .to_quota_vector(max_pids, max_inodes, max_cost_cents);
        let interactive_reserve = state.reserve.to_quota_vector(0, 0, 0);
        crate::org_quota::OrgQuotaLedger::new(
            crate::org_quota::PoolBudget {
                total,
                system_reserve: crate::org_quota::QuotaVector::default(),
                interactive_reserve,
            },
            total,
            total,
        )
    }

    /// Evaluate a write-time byte/inode storage operation against ADR-0272 F11 limits.
    pub fn enforce_write_time_storage(
        guard: &mut crate::org_quota::WriteTimeStorageGuard,
        delta_bytes: u64,
        delta_inodes: u64,
    ) -> Result<(), &'static str> {
        guard.admit_write(delta_bytes, delta_inodes)
    }

    /// A ledger over `budget` that keeps `reserve` for a person's start.
    pub fn new(budget: Budget, reserve: Resources) -> Self {
        Self {
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    budget,
                    reserve,
                    held: Resources::default(),
                    by_owner: HashMap::new(),
                    leases: HashMap::new(),
                    queue: Vec::new(),
                    seq: 0,
                    generation: 0,
                }),
            }),
        }
    }

    /// Replace the budget (a daemon's resources read after boot). Leases
    /// already held stay held even if they now exceed it.
    pub fn set_budget(&self, budget: Budget) {
        let mut state = self.shared.state.lock();
        state.budget = budget;
        state.pump();
    }

    pub fn view(&self) -> LedgerView {
        self.shared.state.lock().view()
    }

    /// Charge what already runs (an instance found at boot, a leftover a
    /// failed provisioning could not remove), even past the budget: it is
    /// there and may be billed, so the capacity is taken whether it fits or
    /// not. New starts then wait until enough of it is released.
    pub fn charge_existing(&self, op_id: &str, request: Resources, owner: &str) -> Lease {
        let mut state = self.shared.state.lock();
        if let Some(held) = state.leases.get(op_id) {
            if let Some(inner) = held.handle.upgrade() {
                return Lease { inner };
            }
            let generation = held.generation;
            state.uncharge(op_id, generation);
        }
        self.charge_locked(&mut state, op_id, request, owner)
    }

    /// Decide from one snapshot whether a matching blank is worth waiting for.
    /// Derived starts can be blocked before a person uses the last reserve.
    pub(crate) fn fill_wait(&self, request: Resources, origin: Origin) -> FillWait {
        let state = self.shared.state.lock();
        if !state.queue.is_empty() {
            FillWait::Skip
        } else if state.blocking(&request, origin).is_some() {
            FillWait::Full
        } else if state.view().spare_slots(Some(request)) == 0 {
            FillWait::LastSlot
        } else {
            FillWait::Roomy {
                held: state.held.instances,
            }
        }
    }

    pub(crate) fn has_waiters_or_blocked_demand(
        &self,
        demand: Option<(&Resources, Origin)>,
    ) -> bool {
        let state = self.shared.state.lock();
        !state.queue.is_empty()
            || demand.is_some_and(|(request, origin)| {
                state.oversized(request, origin).is_none()
                    && state.blocking(request, origin).is_some()
            })
    }

    /// Return a bit per disposable reservation, in preference order. The
    /// provider offers at most four candidates. Checking all 16 subsets
    /// avoids evicting unrelated small Pods to satisfy a memory-heavy start.
    pub(crate) fn spare_evictions(
        &self,
        demand: Option<(&Resources, Origin)>,
        candidates: &[Resources],
    ) -> u8 {
        assert!(candidates.len() <= 4);
        let state = self.shared.state.lock();
        let all = (1u8 << candidates.len()) - 1;
        if state.queue.iter().any(|w| w.granted.is_none()) {
            return all;
        }
        let Some((request, origin)) = demand else {
            return 0;
        };
        if state.oversized(request, origin).is_some() {
            return 0;
        }
        (0..=all)
            .filter(|mask| {
                let mut held = state.held;
                for (index, candidate) in candidates.iter().enumerate() {
                    if mask & (1 << index) != 0 {
                        held.subtract(candidate);
                    }
                }
                Dimension::ALL.into_iter().all(|d| {
                    state
                        .cap(d, origin)
                        .is_none_or(|cap| held.get(d) <= cap.saturating_sub(request.get(d)))
                })
            })
            .min_by_key(|mask| mask.count_ones())
            .unwrap_or(all)
    }

    /// Admit speculative work without queueing. Check foreground headroom
    /// under the same lock as the charge so simultaneous starts cannot race it.
    pub(crate) fn try_spare(&self, op_id: &str, request: Resources, owner: &str) -> Option<Lease> {
        let mut state = self.shared.state.lock();
        // The queue includes granted waiters that have not resumed yet.
        if !state.queue.is_empty()
            || state.leases.contains_key(op_id)
            || state.view().spare_slots(Some(request)) == 0
        {
            return None;
        }
        Some(self.charge_locked(&mut state, op_id, request, owner))
    }

    fn charge_locked(
        &self,
        state: &mut State,
        op_id: &str,
        request: Resources,
        owner: &str,
    ) -> Lease {
        let generation = state.charge(op_id, request, owner);
        let inner = Arc::new(LeaseInner {
            shared: Arc::clone(&self.shared),
            op_id: op_id.to_string(),
            request,
            generation,
        });
        if let Some(held) = state.leases.get_mut(op_id) {
            held.handle = Arc::downgrade(&inner);
        }
        // Nothing new fits, but places and blocking dimensions may change.
        state.pump();
        Lease { inner }
    }

    /// Take a lease for `request`, waiting up to `deadline` for room.
    /// `on_wait` hears each change of place or blocking dimension. Dropping the
    /// returned future withdraws the start.
    pub async fn acquire(
        &self,
        request: LeaseRequest,
        deadline: Duration,
        mut on_wait: impl FnMut(&WaitReport),
    ) -> Result<Lease, CapacityRefusal> {
        let notify = {
            let mut state = self.shared.state.lock();
            if let Some(held) = state.leases.get(&request.op_id) {
                if let Some(inner) = held.handle.upgrade() {
                    return Ok(Lease { inner });
                }
                // The last handle is mid-drop. Settle its charge now; its own
                // release then finds a newer generation and does nothing.
                let generation = held.generation;
                let granted_waiting = state
                    .queue
                    .iter()
                    .any(|waiter| waiter.op_id == request.op_id);
                if !granted_waiting {
                    state.uncharge(&request.op_id, generation);
                }
            }
            if state
                .queue
                .iter()
                .any(|waiter| waiter.op_id == request.op_id)
            {
                return Err(CapacityRefusal::AlreadyWaiting);
            }
            if let Some(dimension) = state.oversized(&request.request, request.origin) {
                return Err(CapacityRefusal::Oversized { dimension });
            }
            state.seq += 1;
            let notify = Arc::new(Notify::new());
            let seq = state.seq;
            state.queue.push(Waiter {
                op_id: request.op_id.clone(),
                request: request.request,
                origin: request.origin,
                owner: request.owner.clone(),
                seq,
                notify: Arc::clone(&notify),
                granted: None,
            });
            state.pump();
            notify
        };

        let mut withdraw = Withdraw {
            shared: &self.shared,
            op_id: &request.op_id,
            armed: true,
        };
        let sleep = tokio::time::sleep(deadline);
        tokio::pin!(sleep);
        let mut last: Option<WaitReport> = None;
        loop {
            let (lease, report) = self.collect(&request);
            if let Some(lease) = lease {
                withdraw.armed = false;
                return Ok(lease);
            }
            if report.is_some() && report != last {
                last = report;
                if let Some(report) = last.as_ref() {
                    on_wait(report);
                }
            }
            tokio::select! {
                _ = notify.notified() => {}
                _ = &mut sleep => {
                    // A grant that landed with the deadline still counts.
                    if let (Some(lease), _) = self.collect(&request) {
                        withdraw.armed = false;
                        return Ok(lease);
                    }
                    return Err(CapacityRefusal::Timeout {
                        dimension: last.and_then(|report| report.dimension),
                    });
                }
            }
        }
    }

    /// The lease `request` was granted, or its current wait report.
    fn collect(&self, request: &LeaseRequest) -> (Option<Lease>, Option<WaitReport>) {
        let mut state = self.shared.state.lock();
        let Some(index) = state
            .queue
            .iter()
            .position(|waiter| waiter.op_id == request.op_id)
        else {
            return (None, None);
        };
        let Some(generation) = state.queue[index].granted else {
            return (None, state.report(&request.op_id));
        };
        state.queue.remove(index);
        let inner = Arc::new(LeaseInner {
            shared: Arc::clone(&self.shared),
            op_id: request.op_id.clone(),
            request: request.request,
            generation,
        });
        if let Some(held) = state.leases.get_mut(&request.op_id) {
            held.handle = Arc::downgrade(&inner);
        }
        (Some(Lease { inner }), None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(3600);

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
        assert_eq!(view.spare_slots(size), 3);
        view.held.cpu_millis = 600;
        assert_eq!(view.spare_slots(None), 0);
        view.held.cpu_millis = 0;
        view.held.memory_mib = 1024;
        assert_eq!(view.spare_slots(None), 0);
        view.held.memory_mib = 512;
        view.reserved.memory_mib = 384;
        assert_eq!(view.spare_slots(size), 1);
        // A zero-cost dimension can still have a protected foreground reserve.
        view.budget.volume_mib = Some(50);
        view.held.volume_mib = 48;
        view.reserved.volume_mib = 10;
        assert_eq!(view.spare_slots(size), 0);
        view.held.volume_mib = 40;
        assert_eq!(view.spare_slots(size), 1);
        view.waiting_person = 1;
        assert_eq!(view.spare_slots(size), 0);
        view.waiting_person = 0;
        view.waiting_derived = 1;
        assert_eq!(view.spare_slots(size), 0);
    }

    #[test]
    fn spare_keeps_a_foreground_slot_and_the_larger_reserved_share() {
        let request = Resources {
            instances: 1,
            memory_mib: 512,
            ..Default::default()
        };
        let reserve = Resources {
            memory_mib: 1024,
            ..Default::default()
        };
        let ledger = CapacityLedger::new(budget(4000, 2048, 4), reserve);
        let _live = ledger.charge_existing("live", request, "owner");
        let spare = ledger.try_spare("spare", request, "owner").unwrap();
        assert!(ledger.try_spare("second", request, "owner").is_none());
        drop(spare);
        assert_eq!(ledger.view().held, request);
        ledger.set_budget(budget(4000, 4096, 2));
        assert!(ledger.try_spare("last", request, "owner").is_none());
        assert_eq!(ledger.view().waiting_derived, 0);
    }

    #[test]
    fn standby_pressure_reclaims_only_the_necessary_dimensions() {
        let ledger = CapacityLedger::new(budget(4000, 2048, 5), Resources::default());
        let small = Resources {
            instances: 1,
            memory_mib: 128,
            ..Default::default()
        };
        let large = Resources {
            memory_mib: 1024,
            ..small
        };
        let _a = ledger.charge_existing("a", small, "o");
        let _b = ledger.charge_existing("b", large, "o");
        let _c = ledger.charge_existing("c", small, "o");
        let mask = |request: &Resources| {
            ledger.spare_evictions(Some((request, Origin::Derived)), &[small, large, small])
        };
        assert_eq!(mask(&small), 0);
        assert_eq!(mask(&large), 0b010);
        assert_eq!(
            mask(&Resources {
                instances: 4,
                ..large
            }),
            0b011
        );
        assert_eq!(
            mask(&Resources {
                instances: 6,
                ..small
            }),
            0
        );
        assert_eq!(ledger.view().held.instances, 3);
    }

    fn budget(cpu: u64, memory: u64, instances: u64) -> Budget {
        Budget {
            cpu_millis: Some(cpu),
            memory_mib: Some(memory),
            instances: Some(instances),
            ..Budget::default()
        }
    }

    fn class(id: &str, cpu_millis: u32, memory_mib: u32, storage: u32) -> SizeClass {
        SizeClass {
            id: id.into(),
            label: id.into(),
            cpu_millis,
            memory_mib,
            ephemeral_storage_mib: storage,
            volume_mib: 0,
            gpu: None,
        }
    }

    /// ADR-0269 §4 defaults (confirmed 2026-12-12): one start of the largest
    /// admitted class, a named class, or none at all; a typo is refused.
    #[test]
    fn the_reserved_share_covers_the_largest_admitted_class_unless_configured() {
        let classes = [class("small", 1000, 2048, 10240), class("large", 4000, 8192, 20480)];
        assert_eq!(
            Resources::reserved_for(&classes, None).unwrap(),
            Resources { cpu_millis: 4000, memory_mib: 8192, ephemeral_storage_mib: 20480, volume_mib: 0, instances: 1 }
        );
        // Classes that are not ordered in every dimension: enough for either.
        let skewed = [class("cpu", 8000, 1024, 0), class("memory", 1000, 16384, 0)];
        let share = Resources::reserved_for(&skewed, None).unwrap();
        assert_eq!((share.cpu_millis, share.memory_mib), (8000, 16384));
        assert_eq!(Resources::reserved_for(&classes, Some("small")).unwrap(), Resources::instance_of(&classes[0]));
        assert_eq!(Resources::reserved_for(&classes, Some(NO_RESERVED_SHARE)).unwrap(), Resources::default());
        assert_eq!(Resources::reserved_for(&classes, Some(" ")).unwrap(), Resources::reserved_for(&classes, None).unwrap());
        assert!(Resources::reserved_for(&classes, Some("huge")).unwrap_err().contains("\"huge\""));
        assert_eq!(Resources::reserved_for(&[], None).unwrap(), Resources::default());
    }

    #[test]
    fn a_stamped_origin_is_the_ledger_band() {
        use cognia_external_agent::spawn_authority::ExecutionOrigin;
        assert_eq!(Origin::from(ExecutionOrigin::Person), Origin::Person);
        assert_eq!(Origin::from(ExecutionOrigin::Derived), Origin::Derived);
        assert_eq!(Origin::from(ExecutionOrigin::default()), Origin::default());
        for band in [Origin::Person, Origin::Derived] {
            assert_eq!(Origin::from(ExecutionOrigin::from(band)), band);
        }
    }

    fn size(cpu: u64, memory: u64) -> Resources {
        Resources {
            cpu_millis: cpu,
            memory_mib: memory,
            instances: 1,
            ..Resources::default()
        }
    }

    fn start(op: &str, request: Resources, origin: Origin, owner: &str) -> LeaseRequest {
        LeaseRequest {
            op_id: op.into(),
            request,
            origin,
            owner: owner.into(),
        }
    }

    async fn take(ledger: &CapacityLedger, request: LeaseRequest) -> Lease {
        ledger.acquire(request, LONG, |_| {}).await.unwrap()
    }

    /// Lets every spawned waiter run until it is parked again.
    async fn settle() {
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
    }

    fn spawn_acquire(
        ledger: &CapacityLedger,
        request: LeaseRequest,
    ) -> tokio::task::JoinHandle<Result<Lease, CapacityRefusal>> {
        let ledger = ledger.clone();
        tokio::spawn(async move { ledger.acquire(request, LONG, |_| {}).await })
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_ledger_queues_and_a_dropped_lease_admits_the_next() {
        let ledger = CapacityLedger::new(budget(2000, 4096, 10), Resources::default());
        let first = take(&ledger, start("a", size(2000, 1024), Origin::Derived, "o")).await;
        let wait = || ledger.fill_wait(size(1000, 1024), Origin::Derived);
        assert!(matches!(wait(), FillWait::Full));
        let waiting = spawn_acquire(&ledger, start("b", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        assert!(!waiting.is_finished());
        assert_eq!(ledger.view().waiting_derived, 1);

        assert!(matches!(wait(), FillWait::Skip));
        drop(first);
        assert!(matches!(wait(), FillWait::Skip));
        let second = waiting.await.unwrap().unwrap();
        assert_eq!(second.op_id(), "b");
        assert_eq!(ledger.view().held, size(1000, 1024));
        drop(second);
        assert!(matches!(wait(), FillWait::Roomy { held: 0 }));
        assert_eq!(ledger.view().held, Resources::default());
    }

    #[tokio::test(start_paused = true)]
    async fn derived_work_never_takes_the_share_reserved_for_a_person() {
        let ledger = CapacityLedger::new(budget(4000, 8192, 10), size(2000, 4096));
        let derived = take(&ledger, start("d1", size(2000, 4096), Origin::Derived, "o")).await;
        assert!(matches!(
            ledger.fill_wait(size(1000, 1024), Origin::Derived),
            FillWait::Full
        ));
        assert!(matches!(
            ledger.fill_wait(size(1000, 1024), Origin::Person),
            FillWait::LastSlot
        ));
        let blocked = spawn_acquire(&ledger, start("d2", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        assert!(
            !blocked.is_finished(),
            "the remaining 2000m is the person's"
        );

        let person = take(&ledger, start("p", size(2000, 4096), Origin::Person, "o")).await;
        assert_eq!(
            ledger.view().held,
            Resources {
                cpu_millis: 4000,
                memory_mib: 8192,
                instances: 2,
                ..Resources::default()
            }
        );
        drop((derived, person));
        assert!(blocked.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_waiting_person_goes_before_every_waiting_derived_start() {
        let ledger = CapacityLedger::new(budget(3000, 8192, 10), Resources::default());
        let running = take(
            &ledger,
            start("run", size(2000, 1024), Origin::Derived, "o"),
        )
        .await;
        let person = spawn_acquire(&ledger, start("p", size(2000, 1024), Origin::Person, "o"));
        settle().await;
        // 1000m is free and would hold this derived start, but a person waits.
        let derived = spawn_acquire(&ledger, start("d", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        assert!(!person.is_finished());
        assert!(
            !derived.is_finished(),
            "no derived start jumps a waiting person"
        );

        drop(running);
        settle().await;
        assert!(person.is_finished(), "the person is admitted first");
        assert!(
            derived.is_finished(),
            "then the derived start fits beside it"
        );
        assert!(person.await.unwrap().is_ok());
        assert!(derived.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn derived_starts_are_ordered_by_their_owners_share() {
        check_owner_fairness(Origin::Derived).await;
    }

    #[tokio::test(start_paused = true)]
    async fn interactive_starts_are_ordered_by_their_owners_share() {
        check_owner_fairness(Origin::Person).await;
    }

    async fn check_owner_fairness(origin: Origin) {
        let ledger = CapacityLedger::new(budget(3000, 8192, 10), Resources::default());
        let heavy = take(
            &ledger,
            start("h1", size(2000, 1024), origin, "heavy"),
        )
        .await;
        let blocker = take(
            &ledger,
            start("x", size(1000, 1024), origin, "light"),
        )
        .await;
        // The heavy owner asks first, the light one second.
        let heavy_next = spawn_acquire(
            &ledger,
            start("h2", size(1000, 1024), origin, "heavy"),
        );
        settle().await;
        let light_next = spawn_acquire(
            &ledger,
            start("l2", size(1000, 1024), origin, "light"),
        );
        settle().await;

        drop(blocker);
        settle().await;
        assert!(
            light_next.is_finished(),
            "the owner holding less goes first"
        );
        assert!(!heavy_next.is_finished());
        drop((heavy, light_next.await.unwrap().unwrap()));
        assert!(heavy_next.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn the_order_is_strict_so_a_large_request_is_not_starved() {
        let ledger = CapacityLedger::new(budget(4000, 8192, 10), Resources::default());
        let running = take(
            &ledger,
            start("run", size(3000, 1024), Origin::Derived, "a"),
        )
        .await;
        let large = spawn_acquire(
            &ledger,
            start("large", size(2000, 1024), Origin::Derived, "b"),
        );
        settle().await;
        // 1000m is free, so a small request would fit, but it is behind `large`.
        let small = spawn_acquire(
            &ledger,
            start("small", size(1000, 1024), Origin::Derived, "b"),
        );
        settle().await;
        assert!(!small.is_finished());

        drop(running);
        assert!(large.await.unwrap().is_ok());
        assert!(small.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_a_waiting_start_withdraws_it() {
        let ledger = CapacityLedger::new(budget(1000, 8192, 10), Resources::default());
        let running = take(
            &ledger,
            start("run", size(1000, 1024), Origin::Derived, "o"),
        )
        .await;
        let cancelled = spawn_acquire(&ledger, start("c", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        let after = spawn_acquire(&ledger, start("n", size(1000, 1024), Origin::Derived, "o"));
        settle().await;

        cancelled.abort();
        settle().await;
        assert_eq!(ledger.view().waiting_derived, 1);
        drop(running);
        assert_eq!(after.await.unwrap().unwrap().op_id(), "n");
    }

    #[tokio::test(start_paused = true)]
    async fn the_queue_deadline_refuses_with_the_dimension_it_waited_on() {
        let ledger = CapacityLedger::new(budget(4000, 2048, 10), Resources::default());
        let _running = take(
            &ledger,
            start("run", size(1000, 2048), Origin::Derived, "o"),
        )
        .await;
        let mut reports = Vec::new();
        let refused = ledger
            .acquire(
                start("late", size(1000, 1024), Origin::Derived, "o"),
                Duration::from_secs(60),
                |report| reports.push(report.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(
            refused,
            CapacityRefusal::Timeout {
                dimension: Some(Dimension::MemoryMib)
            }
        );
        assert_eq!(refused.code(), "sandbox_capacity_timeout");
        assert_eq!(
            reports,
            vec![WaitReport {
                position: 1,
                dimension: Some(Dimension::MemoryMib),
                band: Origin::Derived,
            }]
        );
        assert_eq!(
            ledger.view().waiting_derived,
            0,
            "a refused start leaves the queue"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_that_can_never_fit_is_refused_at_once() {
        let ledger = CapacityLedger::new(budget(4000, 8192, 10), size(2000, 2048));
        let person = ledger
            .acquire(
                start("p", size(5000, 1024), Origin::Person, "o"),
                LONG,
                |_| {},
            )
            .await
            .unwrap_err();
        assert_eq!(
            person,
            CapacityRefusal::Oversized {
                dimension: Dimension::CpuMillis
            }
        );
        // Derived work can use only what the reserve leaves.
        let derived = ledger
            .acquire(
                start("d", size(3000, 1024), Origin::Derived, "o"),
                LONG,
                |_| {},
            )
            .await
            .unwrap_err();
        assert_eq!(derived.code(), "sandbox_capacity_oversized");
    }

    #[tokio::test(start_paused = true)]
    async fn the_same_operation_is_charged_once_and_released_with_its_last_handle() {
        let ledger = CapacityLedger::new(budget(4000, 8192, 10), Resources::default());
        let first = take(&ledger, start("op", size(1000, 1024), Origin::Derived, "o")).await;
        let again = take(&ledger, start("op", size(1000, 1024), Origin::Derived, "o")).await;
        assert_eq!(ledger.view().held, size(1000, 1024));
        drop(first);
        assert_eq!(
            ledger.view().held,
            size(1000, 1024),
            "one handle still holds it"
        );
        drop(again);
        assert_eq!(ledger.view().held, Resources::default());
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_start_with_a_waiting_operation_id_is_refused() {
        let ledger = CapacityLedger::new(budget(1000, 8192, 10), Resources::default());
        let _running = take(
            &ledger,
            start("run", size(1000, 1024), Origin::Derived, "o"),
        )
        .await;
        let _waiting = spawn_acquire(&ledger, start("w", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        let duplicate = ledger
            .acquire(
                start("w", size(1000, 1024), Origin::Derived, "o"),
                LONG,
                |_| {},
            )
            .await
            .unwrap_err();
        assert_eq!(duplicate, CapacityRefusal::AlreadyWaiting);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unbudgeted_dimension_never_blocks() {
        let ledger = CapacityLedger::new(budget(4000, 8192, 10), Resources::default());
        let huge_disk = Resources {
            ephemeral_storage_mib: u64::MAX / 4,
            ..size(1000, 1024)
        };
        let lease = take(&ledger, start("disk", huge_disk, Origin::Derived, "o")).await;
        assert_eq!(lease.request().ephemeral_storage_mib, u64::MAX / 4);
    }

    #[tokio::test(start_paused = true)]
    async fn a_member_too_small_for_the_reserve_reserves_nothing() {
        let ledger = CapacityLedger::new(budget(3000, 8192, 10), size(2000, 2048));
        assert_eq!(
            ledger.view().reserved.cpu_millis,
            0,
            "2 × 2000m does not fit 3000m"
        );
        assert_eq!(ledger.view().reserved.memory_mib, 2048);
        assert!(ledger
            .acquire(
                start("d", size(3000, 1024), Origin::Derived, "o"),
                LONG,
                |_| {}
            )
            .await
            .is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn what_already_runs_is_charged_past_the_budget_and_holds_new_starts() {
        let ledger = CapacityLedger::new(budget(2000, 8192, 1), Resources::default());
        let found = ledger.charge_existing("adopted:a", size(2000, 1024), "host");
        let extra = ledger.charge_existing("adopted:b", size(2000, 1024), "host");
        assert_eq!(ledger.view().held.instances, 2, "over the budget of one");
        assert_eq!(
            ledger
                .charge_existing("adopted:a", size(2000, 1024), "host")
                .op_id(),
            "adopted:a",
            "charging the same instance twice shares its lease"
        );
        assert_eq!(ledger.view().held.instances, 2);

        let waiting = spawn_acquire(
            &ledger,
            start("new", size(1000, 1024), Origin::Derived, "o"),
        );
        settle().await;
        drop(found);
        settle().await;
        assert!(
            !waiting.is_finished(),
            "one instance still runs, the budget is one"
        );
        drop(extra);
        assert!(waiting.await.unwrap().is_ok());
    }

    #[test]
    fn a_person_is_told_sooner_than_derived_work() {
        assert_eq!(Origin::Person.queue_deadline(), Duration::from_secs(600));
        assert_eq!(Origin::Derived.queue_deadline(), Duration::from_secs(3600));
        assert_eq!(Origin::default(), Origin::Derived);
    }

    #[tokio::test(start_paused = true)]
    async fn a_larger_budget_admits_waiting_starts() {
        let ledger = CapacityLedger::new(budget(1000, 8192, 10), Resources::default());
        let _running = take(
            &ledger,
            start("run", size(1000, 1024), Origin::Derived, "o"),
        )
        .await;
        let waiting = spawn_acquire(&ledger, start("w", size(1000, 1024), Origin::Derived, "o"));
        settle().await;
        ledger.set_budget(budget(2000, 8192, 10));
        assert!(waiting.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn wait_reports_follow_the_queue() {
        let ledger = CapacityLedger::new(budget(1000, 8192, 10), Resources::default());
        let running = take(
            &ledger,
            start("run", size(1000, 1024), Origin::Derived, "o"),
        )
        .await;
        let ahead = spawn_acquire(
            &ledger,
            start("ahead", size(1000, 1024), Origin::Derived, "o"),
        );
        settle().await;
        let reports = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&reports);
        let behind = {
            let ledger = ledger.clone();
            tokio::spawn(async move {
                ledger
                    .acquire(
                        start("behind", size(1000, 1024), Origin::Derived, "o"),
                        LONG,
                        move |report| sink.lock().push(report.position),
                    )
                    .await
            })
        };
        settle().await;
        ahead.abort();
        settle().await;
        assert_eq!(*reports.lock(), vec![2, 1]);
        drop(running);
        assert!(behind.await.unwrap().is_ok());
    }

    /// No admitted set ever exceeds the budget in any dimension, whatever the
    /// interleaving of acquires, cancels and releases.
    #[tokio::test(start_paused = true)]
    async fn no_interleaving_exceeds_the_budget() {
        let limit = budget(8000, 16384, 6);
        let ledger = CapacityLedger::new(limit, size(2000, 4096));
        let mut held: Vec<Lease> = Vec::new();
        let mut waiting: Vec<tokio::task::JoinHandle<Result<Lease, CapacityRefusal>>> = Vec::new();
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for step in 0..400 {
            match next() % 4 {
                0 | 1 => {
                    let origin = if next() % 3 == 0 {
                        Origin::Person
                    } else {
                        Origin::Derived
                    };
                    let request = size(1000 * (1 + next() % 3), 1024 * (1 + next() % 4));
                    let owner = format!("owner-{}", next() % 3);
                    waiting.push(spawn_acquire(
                        &ledger,
                        start(&format!("op-{step}"), request, origin, &owner),
                    ));
                }
                2 if !held.is_empty() => {
                    let index = (next() as usize) % held.len();
                    held.swap_remove(index);
                }
                _ if !waiting.is_empty() => {
                    let index = (next() as usize) % waiting.len();
                    waiting.swap_remove(index).abort();
                }
                _ => {}
            }
            settle().await;
            let mut still = Vec::new();
            for handle in waiting.drain(..) {
                if handle.is_finished() {
                    if let Ok(Ok(lease)) = handle.await {
                        held.push(lease);
                    }
                } else {
                    still.push(handle);
                }
            }
            waiting = still;
            let view = ledger.view();
            for dimension in Dimension::ALL {
                if let Some(cap) = limit.limit(dimension) {
                    assert!(
                        view.held.get(dimension) <= cap,
                        "{dimension:?} over budget at step {step}"
                    );
                }
            }
            let derived: Resources = held.iter().fold(Resources::default(), |mut sum, lease| {
                sum.add(&lease.request());
                sum
            });
            assert_eq!(
                view.held, derived,
                "the ledger matches the live leases at step {step}"
            );
        }
        for handle in waiting {
            handle.abort();
        }
        drop(held);
        settle().await;
        assert_eq!(ledger.view().held, Resources::default());
    }
}
