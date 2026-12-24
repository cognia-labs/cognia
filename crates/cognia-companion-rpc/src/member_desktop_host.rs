//! Member desktops on this organization's own Host (ADR-0276): what the
//! allocator asks of a provider, and the care a desktop needs while nobody
//! asks anything.
//!
//! The ledger says what each desktop should be, the engine what it is. Every
//! change is written to the ledger from the state it was in, so of two that
//! collide one is refused and nothing is undone. What a crash leaves behind is
//! taken up by [`HostDesktops::tend`], which runs from the start.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use cognia_automation::cua_sandbox::managed::{
    member_allocation::{
        AuthorizedViewer, DesktopMember, DestroyAttemptOutcome, FreezeReceipt,
        FullCostDesktopQuote, MemberDesktopAllocation, MemberDesktopPool, MemberDesktopState,
        PersistenceMode, VerifiedGuest, MAX_HARD_DEADLINE_SECS, MAX_IDLE_TIMEOUT_SECS,
        MAX_QUOTE_VALIDITY_MS,
    },
    refused, retryable,
    settlement::{
        host_account_ref, DiskDisposition, ResourceDisposition, SettlementKind, UsageReceipt,
        UsageSubject,
    },
    AuthorizationPurpose, CreateManagedDesktop, DesktopAuthorization, ManagedDesktopError, Result,
};
use cognia_automation::cua_sandbox::member_screen::{GuestPort, GuestStream, MemberScreens};
use cognia_companion::member_desktop_ledger::{
    DiskRef, DiskStanding, LedgerError, MemberDesktopLedger, Offer,
};
use cognia_host_service::member_desktop::DesktopShape;
use cognia_member_desktop::{
    engine::{AllowedDomains, Condition, Engine, Failure, Progress, Provisioned, Request, Timing},
    idle::{first_to_go, Policy, Step, Use},
    journal::{Disk, DiskOutcome, DiskOwner, Journal, Released},
    port::{Sockets, SERVER_PORT},
};
use cognia_remote_desktop::{
    assistance::{ActiveControlHolder, AssistanceSessionGuard, ProjectionScope},
    session::SessionMode,
};
use cognia_sandbox_pool::capacity::{
    CapacityLedger, Dimension, Lease, LeaseRequest, Origin, Resources,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The one offer of this provider.
pub const PROVIDER_CONFIG_ID: &str = "organization-host";
/// How many desktops this Host holds at most, beside what its CPU and memory
/// allow.
pub const LIMIT_ENV: &str = "COGNIA_DESKTOP_MAX";
const DEFAULT_LIMIT: u32 = 2;
/// How often desktops are looked after.
const ROUND: Duration = Duration::from_secs(15);
/// How long a request waits for room. A paused desktop can be shut down for it
/// meanwhile.
const ROOM_WAIT: Duration = Duration::from_secs(45);
/// How long after a step of a request its desktop is left to that request.
const TURN: Duration = Duration::from_secs(60);
/// The longest a desktop may take to be made, with its image fetched.
const LONGEST_START: Duration = Duration::from_secs(20 * 60);
/// A session is opened anew after this long, which checks everything again.
const SESSION: Duration = Duration::from_secs(cognia_core::deployment::Q1_ASSISTANCE_MAX_SECS);

type Row = MemberDesktopAllocation;

/// What is asked of the engine.
#[async_trait]
trait Runner: Send + Sync {
    async fn provision(&self, request: &Request) -> std::result::Result<Provisioned, Failure>;
    async fn observe(&self, id: &str) -> std::result::Result<Condition, Failure>;
    async fn freeze(&self, id: &str) -> std::result::Result<Condition, Failure>;
    async fn resume(&self, id: &str) -> std::result::Result<Condition, Failure>;
    async fn release(&self, request: &Request) -> std::result::Result<Released, Failure>;
    fn progress(&self, id: &str) -> std::result::Result<Option<Progress>, Failure>;
    async fn connect(
        &self,
        id: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), Failure>;
    async fn allowed_domains(&self) -> std::result::Result<AllowedDomains, Failure>;
    async fn allow_domains(
        &self,
        revision: u64,
        domains: &[String],
    ) -> std::result::Result<AllowedDomains, Failure>;
    fn disks(&self) -> std::result::Result<Vec<Disk>, Failure>;
    async fn discard_disk(&self, owner: &DiskOwner) -> std::result::Result<(), Failure>;
}

#[async_trait]
impl Runner for Engine {
    async fn provision(&self, request: &Request) -> std::result::Result<Provisioned, Failure> {
        Engine::provision(self, request).await
    }
    async fn observe(&self, id: &str) -> std::result::Result<Condition, Failure> {
        match Engine::observe(self, id).await {
            // The record of a desktop is written before anything is made.
            Err(failure) if failure.code == "desktop_not_found" => Ok(Condition::Missing),
            seen => seen,
        }
    }
    async fn freeze(&self, id: &str) -> std::result::Result<Condition, Failure> {
        Engine::freeze(self, id).await
    }
    async fn resume(&self, id: &str) -> std::result::Result<Condition, Failure> {
        Engine::resume(self, id).await
    }
    async fn release(&self, request: &Request) -> std::result::Result<Released, Failure> {
        Engine::release(self, request).await
    }
    fn progress(&self, id: &str) -> std::result::Result<Option<Progress>, Failure> {
        Engine::progress(self, id)
    }
    async fn connect(
        &self,
        id: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), Failure> {
        let (stream, token) = Engine::connect(self, id, SERVER_PORT).await?;
        Ok((Box::new(stream), token))
    }
    async fn allowed_domains(&self) -> std::result::Result<AllowedDomains, Failure> {
        Engine::allowed_domains(self).await
    }
    async fn allow_domains(
        &self,
        revision: u64,
        domains: &[String],
    ) -> std::result::Result<AllowedDomains, Failure> {
        Engine::allow_domains(self, revision, domains).await
    }
    fn disks(&self) -> std::result::Result<Vec<Disk>, Failure> {
        Engine::disks(self)
    }
    async fn discard_disk(&self, owner: &DiskOwner) -> std::result::Result<(), Failure> {
        Engine::discard_disk(self, owner).await
    }
}

/// What is asked of the organization's ledger.
#[async_trait]
trait Book: Send + Sync {
    async fn offer(
        &self,
        device: &str,
        quote: &FullCostDesktopQuote,
    ) -> std::result::Result<(), LedgerError>;
    async fn confirm(&self, offer: &Offer) -> std::result::Result<(String, i64), LedgerError>;
    async fn approved(
        &self,
        offer: &Offer,
        authorization: &str,
    ) -> std::result::Result<(FullCostDesktopQuote, u64), LedgerError>;
    async fn reserve(
        &self,
        offer: &Offer,
        authorization: &str,
        limit: u32,
        row: &Row,
    ) -> std::result::Result<(), LedgerError>;
    async fn persist(
        &self,
        prior: MemberDesktopState,
        row: &Row,
    ) -> std::result::Result<(), LedgerError>;
    async fn list(&self) -> std::result::Result<Vec<Row>, LedgerError>;
    async fn disks(
        &self,
        disks: &[DiskRef],
    ) -> std::result::Result<Vec<DiskStanding>, LedgerError>;
    async fn discard(&self, actor: &str, disk: &DiskRef) -> std::result::Result<(), LedgerError>;
}

#[async_trait]
impl Book for MemberDesktopLedger {
    async fn offer(
        &self,
        device: &str,
        quote: &FullCostDesktopQuote,
    ) -> std::result::Result<(), LedgerError> {
        MemberDesktopLedger::offer(self, device, PROVIDER_CONFIG_ID, quote).await
    }
    async fn confirm(&self, offer: &Offer) -> std::result::Result<(String, i64), LedgerError> {
        let confirmed = MemberDesktopLedger::confirm(self, offer).await?;
        Ok((confirmed.authorization_id, confirmed.expires_at_ms))
    }
    async fn approved(
        &self,
        offer: &Offer,
        authorization: &str,
    ) -> std::result::Result<(FullCostDesktopQuote, u64), LedgerError> {
        let approved = MemberDesktopLedger::approved(self, offer, authorization).await?;
        Ok((approved.quote, approved.data_generation))
    }
    async fn reserve(
        &self,
        offer: &Offer,
        authorization: &str,
        limit: u32,
        row: &Row,
    ) -> std::result::Result<(), LedgerError> {
        MemberDesktopLedger::reserve(self, offer, authorization, limit, row).await
    }
    async fn persist(
        &self,
        prior: MemberDesktopState,
        row: &Row,
    ) -> std::result::Result<(), LedgerError> {
        MemberDesktopLedger::persist(self, &prior, row).await
    }
    async fn list(&self) -> std::result::Result<Vec<Row>, LedgerError> {
        MemberDesktopLedger::list(self).await
    }
    async fn disks(
        &self,
        disks: &[DiskRef],
    ) -> std::result::Result<Vec<DiskStanding>, LedgerError> {
        MemberDesktopLedger::disks(self, disks).await
    }
    async fn discard(&self, actor: &str, disk: &DiskRef) -> std::result::Result<(), LedgerError> {
        MemberDesktopLedger::discard(self, actor, disk).await
    }
}

/// The ledger of this machine's CPU and memory, which tasks are charged to too.
#[async_trait]
trait Room: Send + Sync {
    /// `None` when no task runs here, so there is nothing to share with.
    async fn ledger(&self) -> Result<Option<CapacityLedger>>;
}

struct PoolRoom;

#[async_trait]
impl Room for PoolRoom {
    async fn ledger(&self) -> Result<Option<CapacityLedger>> {
        let Some(pool) = cognia_companion::environment_pool::installed() else {
            return Ok(None);
        };
        pool.status.host_ledger().await.map_err(|error| {
            log::warn!("member desktops: this Host's capacity cannot be read: {error}");
            retryable("member_desktop_capacity_unknown")
        })
    }
}

struct Reach(Arc<dyn Runner>);

#[async_trait]
impl GuestPort for Reach {
    async fn connect(
        &self,
        desktop: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), String> {
        self.0
            .connect(desktop)
            .await
            .map_err(|error| error.to_string())
    }
}

/// How strongly desktops have to be separated from the Host.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Isolation {
    #[default]
    Gvisor,
    Microvm,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    required_isolation: Isolation,
}

fn read_settings(path: &Path) -> std::result::Result<Settings, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn write_settings(path: &Path, settings: Settings) -> std::io::Result<()> {
    use std::io::Write as _;
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(&serde_json::to_vec(&settings)?)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// What an administrator changes. Absent fields stay as they are.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub required_isolation: Option<Isolation>,
    pub allowed_domains: Option<DomainChange>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainChange {
    /// The revision the administrator looked at.
    pub revision: u64,
    pub domains: Vec<String>,
}

pub struct HostDesktops {
    host: String,
    org: String,
    image_digest: String,
    size: Resources,
    limit: u32,
    policy: Policy,
    runner: Arc<dyn Runner>,
    book: Arc<dyn Book>,
    room: Arc<dyn Room>,
    screens: MemberScreens,
    settings: PathBuf,
    /// Desktops a request is busy with, and until when they are left to it.
    turns: Mutex<HashMap<String, Instant>>,
    leases: Mutex<HashMap<String, Lease>>,
    /// What went wrong last, so it is logged once and not every round.
    troubles: Mutex<HashMap<String, String>>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The name of a desktop outside this Host. Known from the reservation on, so
/// one that was never made can be accounted for as well.
fn instance(allocation: &str) -> String {
    format!("desktop-{allocation}")
}

fn request(row: &Row) -> Request {
    Request {
        allocation: row.allocation_id.clone(),
        owner: DiskOwner {
            org: row.org_id.clone(),
            member: row.owner_id.clone(),
            generation: row.data_generation,
        },
        keep_disk: row.persistence_mode == PersistenceMode::EncryptedMemberVolume,
    }
}

fn disk_ref(owner: &DiskOwner) -> DiskRef {
    DiskRef {
        owner_id: owner.member.clone(),
        data_generation: owner.generation,
    }
}

fn engine_error(failure: Failure) -> ManagedDesktopError {
    log::warn!("member desktop: {failure}");
    retryable(failure.code)
}

fn ledger_error(error: LedgerError) -> ManagedDesktopError {
    match &error {
        LedgerError::Refused(code) => refused(code),
        LedgerError::Unavailable(_) => {
            log::warn!("{error}");
            retryable(error.code())
        }
    }
}

fn offer_of(member: &DesktopMember, config: &str, quote: &str) -> Offer {
    Offer {
        owner_id: member.user_id.clone(),
        device_id: member.device_id.clone(),
        provider_config_id: config.into(),
        quote_id: quote.into(),
    }
}

fn usage(row: &Row, released: &Released) -> UsageReceipt {
    UsageReceipt {
        receipt_id: released.receipt.clone(),
        provider_account_ref: row.provider_account_ref.clone(),
        provider_instance_id: instance(&row.allocation_id),
        data_generation: row.data_generation,
        cpu_millis: released.cpu_millis,
        memory_mib: released.memory_mib,
        disk_mib: released.disk_mib,
        started_at_ms: released.started_at_ms,
        ended_at_ms: released.ended_at_ms,
        paused_ms: released.paused_ms,
        // The engine issues no receipt while either is still there.
        container: ResourceDisposition::Removed,
        network: ResourceDisposition::Removed,
        disk: match released.disk {
            DiskOutcome::Closed => DiskDisposition::Closed,
            // There is no disk of it either way.
            DiskOutcome::Destroyed | DiskOutcome::NeverMade => DiskDisposition::Destroyed,
        },
    }
}

/// Leaves a desktop to the request that is making it, also when that request
/// is given up in the middle.
struct Making<'a>(&'a HostDesktops, String);
impl Drop for Making<'_> {
    fn drop(&mut self) {
        self.0.take_turn(&self.1, TURN);
    }
}

impl HostDesktops {
    fn take_turn(&self, id: &str, lasts: Duration) {
        self.turns
            .lock()
            .insert(id.to_string(), Instant::now() + lasts);
    }

    fn busy(&self, id: &str) -> bool {
        let mut turns = self.turns.lock();
        turns.retain(|_, until| Instant::now() < *until);
        turns.contains_key(id)
    }

    fn is_ours(&self, row: &Row) -> bool {
        row.org_id == self.org && row.host_id == self.host
    }

    /// An organization that asks for more than this Host can give gets no
    /// desktop here, instead of a weaker one.
    fn offered(&self, member: &DesktopMember) -> Result<()> {
        if member.org_id != self.org || member.host_id != self.host {
            return Err(refused("managed_desktop_member_identity_required"));
        }
        let settings = read_settings(&self.settings).map_err(|error| {
            log::error!("the member desktop settings cannot be read: {error}");
            refused("member_desktop_settings_unreadable")
        })?;
        match settings.required_isolation {
            Isolation::Gvisor => Ok(()),
            Isolation::Microvm => Err(refused("member_desktop_isolation_unavailable")),
        }
    }

    async fn persist(&self, prior: MemberDesktopState, row: &Row) -> Result<()> {
        let mut row = row.clone();
        if row.state == MemberDesktopState::Settled {
            // The proof that a desktop of this Host is gone is its receipt.
            let receipt = row.usage.as_ref().map(|usage| usage.receipt_id.clone());
            row.destroy_receipt = row.destroy_receipt.or(receipt);
        }
        self.book.persist(prior, &row).await.map_err(ledger_error)?;
        if row.state == MemberDesktopState::Settled {
            self.forget(&row.allocation_id);
        }
        Ok(())
    }

    fn forget(&self, id: &str) {
        self.leases.lock().remove(id);
        self.turns.lock().remove(id);
        self.troubles.lock().remove(id);
    }

    /// Take the CPU and memory of a desktop. It keeps them while it is paused.
    async fn make_room(&self, row: &Row) -> Result<()> {
        let Some(ledger) = self.room.ledger().await? else {
            return Ok(());
        };
        let request = LeaseRequest {
            op_id: instance(&row.allocation_id),
            request: self.size,
            origin: Origin::Person,
            owner: row.owner_id.clone(),
        };
        let lease = ledger.acquire(request, ROOM_WAIT, |_| {}).await;
        let lease = lease.map_err(|refusal| {
            log::info!("no room for a member desktop: {refusal}");
            retryable("member_desktop_host_full")
        })?;
        self.leases.lock().insert(row.allocation_id.clone(), lease);
        Ok(())
    }

    async fn rows(&self) -> Result<Vec<Row>> {
        self.book.list().await.map_err(ledger_error)
    }

    /// Look after every desktop once. An error concerns the ledger; what goes
    /// wrong with one desktop does not keep the others waiting.
    pub async fn tend(&self) -> Result<()> {
        self.finish_deletions().await;
        let rows = self.rows().await?;
        let room = self.room.ledger().await?;
        if let Some(ledger) = &room {
            // After a restart, what runs still takes its share.
            let mut leases = self.leases.lock();
            for row in &rows {
                if !leases.contains_key(&row.allocation_id) && !self.busy(&row.allocation_id) {
                    let id = instance(&row.allocation_id);
                    let lease = ledger.charge_existing(&id, self.size, &row.owner_id);
                    leases.insert(row.allocation_id.clone(), lease);
                }
            }
        }
        let mut paused = Vec::new();
        for row in rows.iter().filter(|row| self.is_ours(row)) {
            let id = &row.allocation_id;
            if self.busy(id) {
                continue;
            }
            match self.look_after(row).await {
                Ok(since) => {
                    self.troubles.lock().remove(id);
                    paused.extend(since.map(|since| (row, since)));
                }
                Err(error) => {
                    let last = self.troubles.lock().insert(id.clone(), error.code.clone());
                    if last.as_deref() != Some(&*error.code) {
                        log::warn!("member desktop {id}: {}", error.code);
                    }
                }
            }
        }
        // Somebody waits for room: the desktop left alone longest makes it.
        if room.is_some_and(|ledger| ledger.view().waiting_person > 0) {
            let ids = paused
                .iter()
                .map(|(row, since)| (&*row.allocation_id, *since));
            let first = first_to_go(ids).map(str::to_owned);
            if let Some((row, _)) = paused
                .iter()
                .find(|(row, _)| Some(&row.allocation_id) == first.as_ref())
            {
                self.shut_down(row).await?;
            }
        }
        Ok(())
    }

    /// One desktop. Returns since when it is paused, if it stays so.
    async fn look_after(&self, row: &Row) -> Result<Option<i64>> {
        use MemberDesktopState::{Active, Paused, Settled};
        let id = &row.allocation_id;
        if !matches!(row.state, Active | Paused | Settled) {
            // No request is busy with it, so what it began is not going on.
            return self.shut_down(row).await.map(|()| None);
        }
        let seen = self.runner.observe(id).await.map_err(engine_error)?;
        let desktop = match (row.state, seen) {
            (Settled, _) => return Ok(None),
            // Its programs are gone, as after a restart of the machine.
            (_, Condition::Stopped | Condition::Missing) => {
                return self.shut_down(row).await.map(|()| None);
            }
            (Active, Condition::Running) => {
                self.screens.show(id);
                Use::Running {
                    last_used_ms: self.screens.last_used_ms(id).unwrap_or_else(now_ms),
                }
            }
            (Active, Condition::Frozen) => return self.pause(row).await.map(|()| None),
            (_, Condition::Running) => {
                self.screens.hide(id);
                self.runner.freeze(id).await.map_err(engine_error)?;
                return Ok(None);
            }
            (_, Condition::Frozen) => Use::Paused {
                since_ms: self.paused_since(id)?.unwrap_or_else(now_ms),
            },
        };
        match self.policy.step(desktop, row.deadline_ms, now_ms()) {
            Step::Keep => {}
            Step::Pause => self.pause(row).await?,
            Step::ShutDown => {
                self.shut_down(row).await?;
                return Ok(None);
            }
        }
        Ok(match desktop {
            Use::Paused { since_ms } => Some(since_ms),
            Use::Running { .. } => None,
        })
    }

    fn paused_since(&self, id: &str) -> Result<Option<i64>> {
        let progress = self.runner.progress(id).map_err(engine_error)?;
        Ok(progress.and_then(|progress| progress.paused_at_ms))
    }

    async fn frozen(&self, row: &Row) -> Result<FreezeReceipt> {
        let id = &row.allocation_id;
        // First, so nobody sees a picture that no longer moves as a live one.
        self.screens.hide(id);
        self.runner.freeze(id).await.map_err(engine_error)?;
        let since = self.paused_since(id)?.unwrap_or_else(now_ms);
        Ok(FreezeReceipt {
            account_ref: row.provider_account_ref.clone(),
            instance_id: instance(id),
            generation: row.data_generation,
            // The engine returns only once it has seen that nothing runs.
            guest_execution_stopped: true,
            receipt_id: format!("freeze-{id}-{since}"),
        })
    }

    async fn pause(&self, row: &Row) -> Result<()> {
        let receipt = self.frozen(row).await?;
        let mut paused = row.clone();
        paused.state = MemberDesktopState::Paused;
        paused.freeze_receipt = Some(receipt.receipt_id);
        self.persist(row.state, &paused).await
    }

    /// Remove a desktop, keeping the member's disk, and settle it.
    async fn shut_down(&self, row: &Row) -> Result<()> {
        self.screens.hide(&row.allocation_id);
        let mut row = row.clone();
        row.provider_instance_id
            .get_or_insert_with(|| instance(&row.allocation_id));
        if row.state != MemberDesktopState::Destroying {
            // Written first: from here on nothing starts it again.
            let prior = std::mem::replace(&mut row.state, MemberDesktopState::Destroying);
            self.persist(prior, &row).await?;
        }
        let receipt = self.released(&row).await?;
        row.state = MemberDesktopState::Settled;
        row.usage = Some(receipt);
        row.billing_active = false;
        row.last_cleanup_error = None;
        self.persist(MemberDesktopState::Destroying, &row).await
    }

    async fn released(&self, row: &Row) -> Result<UsageReceipt> {
        let released = self
            .runner
            .release(&request(row))
            .await
            .map_err(engine_error)?;
        let receipt = usage(row, &released);
        let id = instance(&row.allocation_id);
        receipt
            .validate(&UsageSubject {
                host_id: &self.host,
                provider_account_ref: &row.provider_account_ref,
                provider_instance_id: Some(&id),
                data_generation: row.data_generation,
                persistence: row.persistence_mode,
            })
            .map_err(refused)?;
        Ok(receipt)
    }

    /// Let a member's paused desktop go on, before they look at it. One that is
    /// not paused is left as it is.
    pub async fn wake(&self, member: &DesktopMember, id: &str) -> Result<()> {
        let rows = self.rows().await?;
        let Some(row) = rows.into_iter().find(|row| {
            row.allocation_id == id
                && member.owns(row)
                && row.state == MemberDesktopState::Paused
                && row.deadline_ms > now_ms()
        }) else {
            return Ok(());
        };
        self.offered(member)?;
        self.take_turn(id, TURN);
        let outcome = self.go_on(&row).await;
        self.turns.lock().remove(id);
        outcome
    }

    async fn go_on(&self, row: &Row) -> Result<()> {
        let id = &row.allocation_id;
        match self.runner.resume(id).await.map_err(engine_error)? {
            Condition::Running => {}
            // The next round settles it.
            _ => return Err(refused("member_desktop_programs_closed")),
        }
        let mut active = row.clone();
        active.state = MemberDesktopState::Active;
        active.freeze_receipt = None;
        self.persist(row.state, &active).await?;
        self.screens.show(id);
        Ok(())
    }

    /// Destroy what a person already confirmed, also when the ledger is out of
    /// reach.
    async fn finish_deletions(&self) {
        let disks = self.runner.disks().unwrap_or_else(|failure| {
            log::warn!("member desktop disks cannot be read: {failure}");
            Vec::new()
        });
        for disk in disks.into_iter().filter(|disk| disk.doomed) {
            match self.runner.discard_disk(&disk.owner).await {
                Ok(()) => {
                    self.troubles.lock().remove(&disk.volume);
                }
                Err(failure) => {
                    let code = failure.code.to_string();
                    let last = self.troubles.lock().insert(disk.volume, code.clone());
                    if last != Some(code) {
                        log::warn!("a member desktop disk is not destroyed yet: {failure}");
                    }
                }
            }
        }
    }

    /// The disks here with what the organization knows of them, for one member
    /// or for all.
    async fn disks_of(&self, member: Option<&str>) -> Result<Vec<(Disk, DiskStanding)>> {
        let mut disks = self.runner.disks().map_err(engine_error)?;
        disks.retain(|disk| {
            disk.owner.org == self.org && member.is_none_or(|member| disk.owner.member == member)
        });
        if disks.is_empty() {
            return Ok(Vec::new());
        }
        let asked: Vec<_> = disks.iter().map(|disk| disk_ref(&disk.owner)).collect();
        let known = self.book.disks(&asked).await.map_err(ledger_error)?;
        Ok(known
            .into_iter()
            .filter_map(|standing| {
                let of = |disk: &Disk| {
                    disk.owner.member == standing.owner_id
                        && disk.owner.generation == standing.data_generation
                };
                let at = disks.iter().position(of)?;
                Some((disks.swap_remove(at), standing))
            })
            .collect())
    }

    /// The disk a member's next desktop would get, if they have one. A disk
    /// from before they left is not theirs any more.
    pub async fn own_disk(&self, member: &DesktopMember) -> Result<Value> {
        let disks = self.disks_of(Some(&member.user_id)).await?;
        let own = disks.iter().find(|(_, of)| of.kept_until_ms.is_none());
        Ok(own.map_or(Value::Null, |(disk, _)| {
            json!({ "generation": disk.owner.generation, "deleting": disk.doomed })
        }))
    }

    /// Destroy the disk of `owner`. The organization decides whether `actor`
    /// may, and keeps the record. `false` when it is not finished yet: then it
    /// can no longer be opened, and the next rounds go on with it.
    pub async fn discard(&self, actor: &str, owner: &str, generation: u64) -> Result<bool> {
        let disks = self.runner.disks().map_err(engine_error)?;
        let disk = disks
            .into_iter()
            .find(|disk| {
                disk.owner.org == self.org
                    && disk.owner.member == owner
                    && disk.owner.generation == generation
            })
            .ok_or_else(|| refused("member_desktop_disk_not_found"))?;
        if !disk.doomed {
            let permission = self.book.discard(actor, &disk_ref(&disk.owner)).await;
            permission.map_err(ledger_error)?;
        }
        let Err(failure) = self.runner.discard_disk(&disk.owner).await else {
            return Ok(true);
        };
        if failure.code == "desktop_disk_in_use" {
            return Err(refused("member_desktop_disk_in_use"));
        }
        let recorded = self.runner.disks().is_ok_and(|disks| {
            let same = |left: &&Disk| left.volume == disk.volume;
            disks.iter().find(same).is_none_or(|left| left.doomed)
        });
        if !recorded {
            return Err(engine_error(failure));
        }
        log::warn!("a member desktop disk is destroyed later: {failure}");
        Ok(false)
    }

    pub fn image_digest(&self) -> &str {
        &self.image_digest
    }

    /// What a member is told about their desktop, beside its state.
    pub fn outlook(&self, row: &Row) -> Value {
        let id = &row.allocation_id;
        let progress = self.runner.progress(id).ok().flatten();
        let paused_at = progress.and_then(|progress| progress.paused_at_ms);
        let desktop = match row.state {
            MemberDesktopState::Active => self
                .screens
                .last_used_ms(id)
                .map(|last_used_ms| Use::Running { last_used_ms }),
            MemberDesktopState::Paused => paused_at.map(|since_ms| Use::Paused { since_ms }),
            _ => None,
        };
        let outlook = desktop.map(|desktop| self.policy.outlook(desktop, row.deadline_ms));
        json!({
            "pausesAtMs": outlook.and_then(|outlook| outlook.pauses_at_ms),
            "stopsAtMs": outlook.map(|outlook| outlook.stops_at_ms),
            "startedAtMs": progress.and_then(|progress| progress.started_at_ms),
            "pausedAtMs": paused_at,
            "pausedMs": progress.map_or(0, |progress| progress.paused_ms),
            "cpuMillis": self.size.cpu_millis,
            "memoryMib": self.size.memory_mib,
        })
    }

    /// For an administrator: who has a desktop and what the Host has left,
    /// never what is on a screen.
    pub async fn overview(&self) -> Result<Value> {
        let rows = self.rows().await?;
        let settings = read_settings(&self.settings)
            .map_err(|_| refused("member_desktop_settings_unreadable"))?;
        // Either may be out of reach while the rest is still worth showing.
        let domains = self.runner.allowed_domains().await.ok();
        let room = self.room.ledger().await.ok().flatten();
        // Only the disks nobody can use any more: a member's own is theirs.
        let disks = self.disks_of(None).await.ok().map(|disks| {
            let sealed = disks.into_iter().filter_map(|(disk, standing)| {
                Some(json!({
                    "ownerId": standing.owner_id,
                    "ownerName": standing.display_name,
                    "generation": standing.data_generation,
                    "keptUntilMs": standing.kept_until_ms?,
                    "deleting": disk.doomed,
                }))
            });
            sealed.collect::<Vec<_>>()
        });
        let capacity = room.map(|ledger| {
            let view = ledger.view();
            let of = |dimension: Dimension| {
                json!({ "limit": view.budget.limit(dimension), "held": view.held.get(dimension) })
            };
            json!({
                "cpuMillis": of(Dimension::CpuMillis),
                "memoryMib": of(Dimension::MemoryMib),
                "waiting": view.waiting_person + view.waiting_derived,
            })
        });
        let desktops: Vec<Value> = rows
            .iter()
            .filter(|row| self.is_ours(row))
            .map(|row| {
                json!({
                    "id": row.allocation_id,
                    "generation": row.data_generation,
                    "ownerId": row.owner_id,
                    "state": row.state,
                    "deadlineMs": row.deadline_ms,
                    "usage": self.outlook(row),
                })
            })
            .collect();
        Ok(json!({
            "limit": self.limit,
            "desktopCpuMillis": self.size.cpu_millis,
            "desktopMemoryMib": self.size.memory_mib,
            "capacity": capacity,
            "isolation": Isolation::Gvisor,
            "requiredIsolation": settings.required_isolation,
            "allowedDomains": domains,
            "desktops": desktops,
            "disks": disks,
        }))
    }

    pub async fn change(&self, change: Change) -> Result<()> {
        if let Some(DomainChange { revision, domains }) = change.allowed_domains {
            let changed = self.runner.allow_domains(revision, &domains).await;
            changed.map_err(|failure| match failure.code {
                "desktop_domains_unavailable" => engine_error(failure),
                code => refused(code),
            })?;
        }
        if let Some(required_isolation) = change.required_isolation {
            write_settings(&self.settings, Settings { required_isolation }).map_err(|error| {
                log::error!("the member desktop settings were not saved: {error}");
                retryable("member_desktop_settings_unreadable")
            })?;
        }
        Ok(())
    }

    /// An administrator pauses a member's desktop. The member can go on with
    /// it, or it is shut down in time like any other.
    pub async fn pause_for(&self, id: &str, generation: u64) -> Result<()> {
        let rows = self.rows().await?;
        let row = rows.iter().find(|row| {
            self.is_ours(row) && row.allocation_id == id && row.data_generation == generation
        });
        match row {
            Some(row) if row.state == MemberDesktopState::Active => self.pause(row).await,
            Some(row) if row.state == MemberDesktopState::Paused => Ok(()),
            Some(_) => Err(refused("desktop_reconciliation_required")),
            None => Err(refused("managed_desktop_not_found")),
        }
    }

    pub fn screens(&self) -> MemberScreens {
        self.screens.clone()
    }
}

#[async_trait]
impl MemberDesktopPool for HostDesktops {
    fn host_limit(&self) -> usize {
        self.limit as usize
    }

    async fn quote(
        &self,
        member: &DesktopMember,
        config: &str,
        lifetime_secs: u64,
    ) -> Result<FullCostDesktopQuote> {
        self.offered(member)?;
        if config != PROVIDER_CONFIG_ID {
            return Err(refused("managed_desktop_not_found"));
        }
        if !(1..=MAX_HARD_DEADLINE_SECS).contains(&lifetime_secs) {
            return Err(refused("desktop_hard_deadline_exceeds_3600s"));
        }
        let now = now_ms();
        let quote = FullCostDesktopQuote {
            quote_id: uuid::Uuid::new_v4().to_string(),
            org_id: member.org_id.clone(),
            owner_id: member.user_id.clone(),
            host_id: self.host.clone(),
            provider_account_ref: host_account_ref(&self.host),
            template_digest: self.image_digest.clone(),
            compute_cents: 0,
            minimum_billing_cents: 0,
            persistent_volume_cents: 0,
            transfer_cents: 0,
            cleanup_tail_cents: 0,
            settlement: SettlementKind::Usage,
            // Required by the form. Every amount is zero.
            currency: "USD".into(),
            quoted_at_ms: now,
            expires_at_ms: now + MAX_QUOTE_VALIDITY_MS,
            hard_deadline_secs: lifetime_secs,
            idle_timeout_secs: self.policy.pause_after.as_secs().min(MAX_IDLE_TIMEOUT_SECS),
            // How every desktop here is made. The engine looks at each one, and
            // the Host qualifies as a whole before any is offered.
            egress_off_verified: true,
            provider_freeze_verified: true,
            provider_billing_receipt_verified: false,
            persistence_mode: PersistenceMode::EncryptedMemberVolume,
            owner_consented: false,
        };
        self.book
            .offer(&member.device_id, &quote)
            .await
            .map_err(ledger_error)?;
        Ok(quote)
    }

    async fn confirm(
        &self,
        member: &DesktopMember,
        config: &str,
        quote: &str,
    ) -> Result<DesktopAuthorization> {
        self.offered(member)?;
        let offer = offer_of(member, config, quote);
        let (id, expires_at) = self.book.confirm(&offer).await.map_err(ledger_error)?;
        Ok(DesktopAuthorization {
            id,
            provider_config_id: config.into(),
            owner_principal_id: member.user_id.clone(),
            principal_id: member.device_id.clone(),
            // The ledger binds the consent to the device and the quote.
            binding_digest: String::new(),
            purpose: AuthorizationPurpose::Create,
            quote_id: Some(quote.into()),
            source_id: None,
            expires_at,
            consumed_by: None,
        })
    }

    async fn approved_quote(
        &self,
        member: &DesktopMember,
        request: &CreateManagedDesktop,
    ) -> Result<(FullCostDesktopQuote, u64)> {
        self.offered(member)?;
        let offer = offer_of(member, &request.provider_config_id, &request.quote_id);
        let approved = self.book.approved(&offer, &request.authorization_id).await;
        let (mut quote, generation) = approved.map_err(ledger_error)?;
        // The ledger answers only with an offer its owner has confirmed.
        quote.owner_consented = true;
        Ok((quote, generation))
    }

    async fn allocations(&self, host_id: &str) -> Result<Vec<Row>> {
        if host_id != self.host {
            return Err(refused("member_desktop_journal_invalid"));
        }
        self.rows().await
    }

    async fn reserve(
        &self,
        member: &DesktopMember,
        request: &CreateManagedDesktop,
        row: &Row,
    ) -> Result<()> {
        self.take_turn(&row.allocation_id, TURN);
        let offer = offer_of(member, &request.provider_config_id, &request.quote_id);
        let authorization = &request.authorization_id;
        let reserved = self
            .book
            .reserve(&offer, authorization, self.limit, row)
            .await;
        reserved.map_err(ledger_error)
    }

    async fn provision(&self, member: &DesktopMember, row: &Row) -> Result<VerifiedGuest> {
        self.offered(member)?;
        self.take_turn(&row.allocation_id, LONGEST_START);
        let _making = Making(self, row.allocation_id.clone());
        self.make_room(row).await?;
        let made = self
            .runner
            .provision(&request(row))
            .await
            .map_err(engine_error)?;
        self.screens.show(&row.allocation_id);
        Ok(VerifiedGuest {
            instance_id: instance(&row.allocation_id),
            allocation_id: row.allocation_id.clone(),
            account_ref: row.provider_account_ref.clone(),
            generation: row.data_generation,
            template_digest: made.image_digest,
            deadline_ms: row.deadline_ms,
            // The engine refuses a desktop with another runtime or network.
            isolated: true,
            egress_off: true,
            disk: row.persistence_mode,
        })
    }

    async fn persist(&self, prior: MemberDesktopState, row: &Row) -> Result<()> {
        HostDesktops::persist(self, prior, row).await?;
        // The request is through with it, or has given it up.
        if matches!(
            row.state,
            MemberDesktopState::Active | MemberDesktopState::Quarantined
        ) {
            self.turns.lock().remove(&row.allocation_id);
        }
        Ok(())
    }

    async fn freeze(&self, row: &Row) -> Result<FreezeReceipt> {
        self.take_turn(&row.allocation_id, TURN);
        self.frozen(row).await
    }

    async fn destroy(&self, row: &Row) -> Result<DestroyAttemptOutcome> {
        self.take_turn(&row.allocation_id, TURN);
        self.screens.hide(&row.allocation_id);
        let receipt = self.released(row).await;
        // Left to the next round if this did not finish it.
        self.turns.lock().remove(&row.allocation_id);
        receipt.map(DestroyAttemptOutcome::HostReleased)
    }

    async fn viewer(
        &self,
        member: &DesktopMember,
        target: &str,
        mode: SessionMode,
    ) -> Result<AuthorizedViewer> {
        self.offered(member)?;
        let unavailable = || refused("managed_desktop_viewer_refused");
        let rows = self.rows().await?;
        let row = rows
            .iter()
            .find(|row| row.allocation_id == target && row.state == MemberDesktopState::Active)
            // Helping another member is not offered here.
            .filter(|row| self.is_ours(row) && member.owns(row))
            .ok_or_else(unavailable)?;
        let left = Duration::from_millis((row.deadline_ms - now_ms()).max(0) as u64);
        let expires = Instant::now() + SESSION.min(left);
        let store = cognia_companion::security_store::security_store().ok_or_else(unavailable)?;
        let tenant = store
            .active_device_tenant(&member.device_id)
            .ok()
            .flatten()
            .ok_or_else(unavailable)?;
        let principal =
            cognia_companion::ws_remote_desktop::device_principal(Some(tenant), &member.device_id);
        self.screens.show(target);
        let live = self
            .screens
            .grant(target, principal.id(), mode, expires)
            .ok_or_else(unavailable)?;
        let desktops = cognia_remote_desktop::commands::installed().map_err(|_| unavailable())?;
        let opened = desktops
            .host()
            .map_err(|_| unavailable())?
            .open_session(
                &principal,
                &format!("managed-desktop:{target}"),
                "native",
                mode,
                false,
            )
            .await
            .map_err(|error| refused(error.code))?;
        let mut guard = AssistanceSessionGuard::new(
            target,
            row.data_generation,
            row.owner_id.clone(),
            ProjectionScope::FullOwnerScreen,
        );
        if mode == SessionMode::Control {
            guard.holder = Some(ActiveControlHolder {
                controller_user_id: member.user_id.clone(),
                controller_device_id: member.device_id.clone(),
                control_epoch: guard.control_epoch,
                expires_at: expires,
            });
        }
        Ok(AuthorizedViewer {
            recipient: member.clone(),
            opened,
            guard,
            expires,
            live: Arc::new(move || live.load(Ordering::SeqCst)),
        })
    }
}

struct Installed {
    desktops: Arc<HostDesktops>,
    worker: tokio::task::JoinHandle<()>,
}
static INSTALLED: Mutex<Option<Installed>> = Mutex::new(None);

pub fn installed() -> Option<Arc<HostDesktops>> {
    INSTALLED
        .lock()
        .as_ref()
        .map(|installed| installed.desktops.clone())
}

/// Desktops stay as they are; the next start finds them in the ledger.
pub fn shutdown() {
    if let Some(installed) = INSTALLED.lock().take() {
        installed.worker.abort();
    }
}

/// Offer desktops when this Host is set up for them: `Ok(false)` when it is
/// not, an error when it is only half set up. `changed` is called when a
/// desktop's state changed without a request.
pub fn install(
    data_dir: &Path,
    host_id: &str,
    lookup: impl Fn(&str) -> Option<String>,
    changed: impl Fn() + Send + 'static,
) -> std::result::Result<bool, String> {
    let set = |key: &str| lookup(key).filter(|value| !value.trim().is_empty());
    if set(cognia_member_desktop::port::DOCKER_SOCKET_ENV).is_none() {
        return Ok(false);
    }
    let shape = DesktopShape::from_lookup(set)?;
    if shape.deployment != host_id {
        // The Docker proxy would refuse every request.
        return Err(format!(
            "this Host is {host_id}, and its desktops are set up for {}",
            shape.deployment
        ));
    }
    let limit = match set(LIMIT_ENV) {
        None => DEFAULT_LIMIT,
        Some(raw) => raw
            .trim()
            .parse()
            .map_err(|_| format!("{LIMIT_ENV}={raw:?} is not a number"))?,
    };
    let state = data_dir.join("member-desktops");
    let journal = Journal::open(&state).map_err(|e| format!("{}: {e}", state.display()))?;
    let book = MemberDesktopLedger::from_env(host_id).map_err(|e| e.to_string())?;
    let digest = shape.image.split_once('@').map_or("", |(_, digest)| digest);
    let (image_digest, size) = (digest.to_string(), size_of(&shape));
    let sockets = Arc::new(Sockets::from_lookup(set)?);
    let runner: Arc<dyn Runner> = Arc::new(Engine::new(shape, sockets, journal, Timing::default()));
    let desktops = Arc::new(HostDesktops {
        host: host_id.into(),
        org: book.org().into(),
        image_digest,
        size,
        limit,
        policy: Policy::default(),
        screens: MemberScreens::new(Arc::new(Reach(runner.clone()))),
        runner,
        book: Arc::new(book),
        room: Arc::new(PoolRoom),
        settings: state.join("settings.json"),
        turns: Mutex::default(),
        leases: Mutex::default(),
        troubles: Mutex::default(),
    });
    let tended = desktops.clone();
    let worker = tokio::spawn(async move {
        let mut rounds = tokio::time::interval(ROUND);
        rounds.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last = None;
        let mut trouble = None;
        loop {
            rounds.tick().await;
            let outcome = tended.tend().await.map_err(|error| error.code);
            if outcome.clone().err() != trouble {
                trouble = outcome.err();
                if let Some(code) = &trouble {
                    log::warn!("member desktops are not looked after: {code}");
                }
            }
            let Ok(rows) = tended.rows().await else {
                continue;
            };
            let states: Vec<_> = rows
                .into_iter()
                .map(|row| (row.allocation_id, row.state))
                .collect();
            if last.as_ref() != Some(&states) {
                last = Some(states);
                changed();
            }
        }
    });
    *INSTALLED.lock() = Some(Installed { desktops, worker });
    Ok(true)
}

fn size_of(shape: &DesktopShape) -> Resources {
    Resources {
        cpu_millis: shape.cpu_millis,
        memory_mib: shape.memory_mib,
        instances: 1,
        ..Resources::default()
    }
}

#[cfg(test)]
#[path = "member_desktop_host_tests.rs"]
mod tests;
