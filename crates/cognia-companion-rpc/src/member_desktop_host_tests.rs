use cognia_automation::cua_sandbox::managed::member_allocation::MemberDesktopAllocator;
use cognia_sandbox_pool::capacity::Budget;
use std::collections::BTreeMap;

use super::*;

/// The engine and the ledger, which outlive a Host process.
#[derive(Default)]
struct World {
    rows: Vec<Row>,
    settled: Vec<Row>,
    offers: BTreeMap<String, (FullCostDesktopQuote, Option<String>, bool)>,
    desktops: BTreeMap<String, Condition>,
    paused_at: BTreeMap<String, i64>,
    released: BTreeMap<String, Released>,
    domains: AllowedDomains,
    disks: Vec<Disk>,
    /// Until when the disks of people who left are kept; all others are used.
    kept: BTreeMap<(String, u64), i64>,
    /// Who was given permission to destroy whose disk.
    confirmed: Vec<(String, DiskRef)>,
    /// The volume service answers with an error.
    stuck: bool,
    /// Calls until the process dies, and whether the last one still arrives.
    dies: Option<(usize, bool)>,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<World>>);

impl Fake {
    /// Do `work`, unless the process is dead; `None` when it dies meanwhile.
    fn step<T>(&self, work: impl FnOnce(&mut World) -> T) -> Option<T> {
        let mut world = self.0.lock();
        match world.dies {
            None => Some(work(&mut world)),
            Some((0, arrives)) => {
                world.dies = Some((0, false));
                if arrives {
                    work(&mut world);
                }
                None
            }
            Some((left, arrives)) => {
                world.dies = Some((left - 1, arrives));
                Some(work(&mut world))
            }
        }
    }

    fn state(&self) -> Vec<MemberDesktopState> {
        self.0.lock().rows.iter().map(|row| row.state).collect()
    }
}

fn dead() -> Failure {
    Failure {
        code: "desktop_docker_unavailable",
        reason: "died".into(),
    }
}

#[async_trait]
impl Runner for Fake {
    async fn provision(&self, request: &Request) -> std::result::Result<Provisioned, Failure> {
        let id = request.allocation.clone();
        self.step(|world| {
            if world.released.contains_key(&id) {
                return Err(Failure {
                    code: "desktop_already_released",
                    reason: String::new(),
                });
            }
            world.desktops.insert(id, Condition::Running);
            Ok(Provisioned {
                container: "c".into(),
                image_digest: DIGEST.into(),
                address: [10, 213, 0, 3].into(),
                started_at_ms: 1,
            })
        })
        .unwrap_or_else(|| Err(dead()))
    }
    async fn observe(&self, id: &str) -> std::result::Result<Condition, Failure> {
        self.step(|world| {
            world
                .desktops
                .get(id)
                .copied()
                .unwrap_or(Condition::Missing)
        })
        .ok_or_else(dead)
    }
    async fn freeze(&self, id: &str) -> std::result::Result<Condition, Failure> {
        self.step(|world| {
            let Some(desktop) = world.desktops.get_mut(id) else {
                return Condition::Missing;
            };
            if *desktop == Condition::Running {
                *desktop = Condition::Frozen;
                world.paused_at.insert(id.into(), now_ms());
            }
            world.desktops[id]
        })
        .ok_or_else(dead)
    }
    async fn resume(&self, id: &str) -> std::result::Result<Condition, Failure> {
        self.step(|world| {
            world.paused_at.remove(id);
            match world.desktops.get_mut(id) {
                Some(desktop) if *desktop == Condition::Frozen => {
                    *desktop = Condition::Running;
                    Condition::Running
                }
                Some(desktop) => *desktop,
                None => Condition::Missing,
            }
        })
        .ok_or_else(dead)
    }
    async fn release(&self, request: &Request) -> std::result::Result<Released, Failure> {
        let id = request.allocation.clone();
        self.step(|world| {
            let made = world.desktops.remove(&id).is_some();
            let released = Released {
                receipt: format!("r-{id}"),
                cpu_millis: 2000,
                memory_mib: 2048,
                disk_mib: 10,
                started_at_ms: 1,
                ended_at_ms: 2,
                paused_ms: 0,
                disk: if made {
                    DiskOutcome::Closed
                } else {
                    DiskOutcome::NeverMade
                },
            };
            world.released.entry(id).or_insert(released).clone()
        })
        .ok_or_else(dead)
    }
    fn progress(&self, id: &str) -> std::result::Result<Option<Progress>, Failure> {
        let world = self.0.lock();
        Ok(world.desktops.get(id).map(|_| Progress {
            started_at_ms: Some(1),
            paused_at_ms: world.paused_at.get(id).copied(),
            paused_ms: 0,
        }))
    }
    async fn connect(
        &self,
        _: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), Failure> {
        Err(dead())
    }
    async fn allowed_domains(&self) -> std::result::Result<AllowedDomains, Failure> {
        Ok(self.0.lock().domains.clone())
    }
    async fn allow_domains(
        &self,
        revision: u64,
        domains: &[String],
    ) -> std::result::Result<AllowedDomains, Failure> {
        let mut world = self.0.lock();
        if revision != world.domains.revision {
            return Err(Failure {
                code: "desktop_domains_changed",
                reason: String::new(),
            });
        }
        world.domains = AllowedDomains {
            revision: revision + 1,
            domains: domains.to_vec(),
        };
        Ok(world.domains.clone())
    }
    fn disks(&self) -> std::result::Result<Vec<Disk>, Failure> {
        Ok(self.0.lock().disks.clone())
    }
    async fn discard_disk(&self, owner: &DiskOwner) -> std::result::Result<(), Failure> {
        self.step(|world| {
            for disk in world.disks.iter_mut().filter(|disk| disk.owner == *owner) {
                disk.doomed = true;
            }
            if world.stuck {
                return Err(Failure {
                    code: "desktop_volumes_unavailable",
                    reason: String::new(),
                });
            }
            world.disks.retain(|disk| disk.owner != *owner);
            Ok(())
        })
        .unwrap_or_else(|| Err(dead()))
    }
}

type Answer<T> = std::result::Result<T, LedgerError>;

fn unheard<T>(heard: Option<Answer<T>>) -> Answer<T> {
    heard.unwrap_or_else(|| Err(LedgerError::Unavailable("died".into())))
}

fn refuse<T>(code: &str) -> Answer<T> {
    Err(LedgerError::Refused(code.into()))
}

/// The rules of the collaboration server that matter here.
#[async_trait]
impl Book for Fake {
    async fn offer(&self, _: &str, quote: &FullCostDesktopQuote) -> Answer<()> {
        unheard(self.step(|world| {
            let kept = (quote.clone(), None, false);
            world.offers.insert(quote.quote_id.clone(), kept);
            Ok(())
        }))
    }
    async fn confirm(&self, offer: &Offer) -> Answer<(String, i64)> {
        unheard(
            self.step(|world| match world.offers.get_mut(&offer.quote_id) {
                Some((quote, consent, false)) if quote.owner_id == offer.owner_id => {
                    *consent = Some("yes".into());
                    Ok(("yes".into(), quote.expires_at_ms))
                }
                _ => refuse("member_desktop_consent_invalid"),
            }),
        )
    }
    async fn approved(&self, offer: &Offer, given: &str) -> Answer<(FullCostDesktopQuote, u64)> {
        unheard(self.step(|world| match world.offers.get(&offer.quote_id) {
            Some((quote, Some(consent), false)) if consent == given => Ok((quote.clone(), 1)),
            _ => refuse("member_desktop_consent_invalid"),
        }))
    }
    async fn reserve(&self, offer: &Offer, _: &str, limit: u32, row: &Row) -> Answer<()> {
        unheard(self.step(|world| {
            if world.rows.len() >= limit as usize {
                return refuse("host_undestroyed_desktop_cap_reached");
            }
            world.offers.get_mut(&offer.quote_id).unwrap().2 = true;
            world.rows.push(row.clone());
            Ok(())
        }))
    }
    async fn persist(&self, prior: MemberDesktopState, row: &Row) -> Answer<()> {
        unheard(self.step(|world| {
            let same = |kept: &&mut Row| kept.allocation_id == row.allocation_id;
            let Some(kept) = world.rows.iter_mut().find(same) else {
                let again = world.settled.contains(row);
                return if again {
                    Ok(())
                } else {
                    refuse("member_desktop_state_changed")
                };
            };
            if kept.state != prior && kept != row {
                return refuse("member_desktop_state_changed");
            }
            *kept = row.clone();
            if row.state == MemberDesktopState::Settled {
                assert!(row.destroy_receipt.is_some() && row.usage.is_some());
                assert!(row.provider_instance_id.is_some());
                world
                    .rows
                    .retain(|kept| kept.allocation_id != row.allocation_id);
                world.settled.push(row.clone());
            }
            Ok(())
        }))
    }
    async fn list(&self) -> Answer<Vec<Row>> {
        unheard(self.step(|world| Ok(world.rows.clone())))
    }
    async fn disks(&self, disks: &[DiskRef]) -> Answer<Vec<DiskStanding>> {
        unheard(self.step(|world| {
            let standing = |disk: &DiskRef| DiskStanding {
                owner_id: disk.owner_id.clone(),
                data_generation: disk.data_generation,
                display_name: disk.owner_id.to_uppercase(),
                kept_until_ms: world
                    .kept
                    .get(&(disk.owner_id.clone(), disk.data_generation))
                    .copied(),
            };
            Ok(disks.iter().map(standing).collect())
        }))
    }
    async fn discard(&self, actor: &str, disk: &DiskRef) -> Answer<()> {
        unheard(self.step(|world| {
            let kept = world.kept.get(&(disk.owner_id.clone(), disk.data_generation));
            match kept {
                None if actor != disk.owner_id => {
                    return refuse("member_desktop_disk_in_membership")
                }
                Some(until) if *until > now_ms() => return refuse("member_desktop_disk_retained"),
                _ => {}
            }
            world.confirmed.push((actor.into(), disk.clone()));
            Ok(())
        }))
    }
}

struct Shared(Option<CapacityLedger>);
#[async_trait]
impl Room for Shared {
    async fn ledger(&self) -> Result<Option<CapacityLedger>> {
        Ok(self.0.clone())
    }
}

const DIGEST: &str = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HOUR: u64 = 3600;

fn member(user: &str) -> DesktopMember {
    DesktopMember {
        org_id: "org_a".into(),
        user_id: user.into(),
        device_id: format!("{user}-phone"),
        host_id: "h1".into(),
    }
}

fn room(desktops: u64) -> CapacityLedger {
    let budget = Budget {
        memory_mib: Some(2048 * desktops),
        ..Budget::default()
    };
    CapacityLedger::new(budget, Resources::default())
}

struct Bench {
    fake: Fake,
    dir: tempfile::TempDir,
    host: HostDesktops,
}

fn host(fake: &Fake, dir: &Path, room: Option<CapacityLedger>) -> HostDesktops {
    let runner: Arc<dyn Runner> = Arc::new(fake.clone());
    HostDesktops {
        host: "h1".into(),
        org: "org_a".into(),
        image_digest: DIGEST.into(),
        size: Resources {
            memory_mib: 2048,
            cpu_millis: 2000,
            instances: 1,
            ..Resources::default()
        },
        limit: 2,
        policy: Policy::default(),
        screens: MemberScreens::new(Arc::new(Reach(runner.clone()))),
        runner,
        book: Arc::new(fake.clone()),
        room: Arc::new(Shared(room)),
        settings: dir.join("settings.json"),
        turns: Mutex::default(),
        leases: Mutex::default(),
        troubles: Mutex::default(),
    }
}

fn bench(room: Option<CapacityLedger>) -> Bench {
    let fake = Fake::default();
    let dir = tempfile::tempdir().unwrap();
    Bench {
        host: host(&fake, dir.path(), room),
        fake,
        dir,
    }
}

/// What the RPC does for a member who asks for a desktop.
async fn create(host: &HostDesktops, user: &str) -> Result<Row> {
    let member = member(user);
    let quote = MemberDesktopPool::quote(host, &member, PROVIDER_CONFIG_ID, HOUR).await?;
    let consent = host
        .confirm(&member, PROVIDER_CONFIG_ID, &quote.quote_id)
        .await?;
    let request = CreateManagedDesktop {
        provider_config_id: PROVIDER_CONFIG_ID.into(),
        quote_id: quote.quote_id,
        authorization_id: consent.id,
        idempotency_key: "k".into(),
    };
    let mut ledger = MemberDesktopAllocator::load(host, "h1").await?;
    ledger
        .claim(host, &member, &request, || async { Ok(()) })
        .await
}

async fn remove(host: &HostDesktops, user: &str, id: &str) -> Result<MemberDesktopState> {
    let mut ledger = MemberDesktopAllocator::load(host, "h1").await?;
    ledger.reclaim(host, &member(user), id, 1, false).await
}

fn code<T>(result: Result<T>) -> String {
    result.err().expect("refused").code
}

#[tokio::test]
async fn a_member_gets_a_desktop_and_gives_it_back() {
    let ledger = room(4);
    let b = bench(Some(ledger.clone()));
    let row = create(&b.host, "ana").await.unwrap();
    assert_eq!(row.state, MemberDesktopState::Active);
    assert_eq!(ledger.view().held.memory_mib, 2048);
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Active]);
    let seen = b.host.outlook(&row);
    assert!(
        seen["pausesAtMs"].as_i64() < seen["stopsAtMs"].as_i64(),
        "{seen}"
    );

    let state = remove(&b.host, "ana", &row.allocation_id).await.unwrap();
    assert_eq!(state, MemberDesktopState::Settled);
    let world = b.fake.0.lock();
    assert!(world.rows.is_empty() && world.desktops.is_empty());
    let usage = world.settled[0].usage.as_ref().unwrap();
    assert_eq!(
        world.settled[0].destroy_receipt.as_ref(),
        Some(&usage.receipt_id)
    );
    assert_eq!(usage.disk, DiskDisposition::Closed);
    assert_eq!(ledger.view().held.memory_mib, 0);
}

/// Die at every call, before it arrives or before it is answered. After the
/// next start each desktop is either active and running, or settled and gone.
#[tokio::test]
async fn a_restart_at_any_step_ends_in_an_active_or_a_settled_desktop() {
    for arrives in [true, false] {
        for step in 0.. {
            assert!(step < 100, "the sequence never ran to its end");
            let why = format!("arrives={arrives} step={step}");
            let mut b = bench(None);
            b.fake.0.lock().dies = Some((step, arrives));
            let finished = async {
                let row = create(&b.host, "ana").await?;
                b.host.pause_for(&row.allocation_id, 1).await?;
                b.host.wake(&member("ana"), &row.allocation_id).await?;
                remove(&b.host, "ana", &row.allocation_id).await
            }
            .await;
            b.fake.0.lock().dies = None;
            b.host = host(&b.fake, b.dir.path(), None);
            for _ in 0..2 {
                b.host.tend().await.unwrap();
            }
            let world = b.fake.0.lock();
            for row in &world.rows {
                let running = world.desktops[&row.allocation_id];
                match row.state {
                    MemberDesktopState::Active => assert_eq!(running, Condition::Running, "{why}"),
                    MemberDesktopState::Paused => assert_eq!(running, Condition::Frozen, "{why}"),
                    state => panic!("{why}: {state:?}"),
                }
            }
            assert_eq!(world.desktops.len(), world.rows.len(), "{why}: left behind");
            if finished.is_ok() {
                assert_eq!(world.settled.len(), 1);
                break;
            }
        }
    }
}

#[tokio::test]
async fn an_unused_desktop_is_paused_goes_on_and_is_shut_down_in_the_end() {
    let mut b = bench(None);
    let row = create(&b.host, "ana").await.unwrap();
    let id = &row.allocation_id;
    b.host.policy.pause_after = Duration::ZERO;
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Paused]);
    assert_eq!(b.host.screens.last_used_ms(id), None, "nobody sees it now");
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Paused]);

    // Somebody else's look does not wake it.
    b.host.wake(&member("bo"), id).await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Paused]);
    b.host.wake(&member("ana"), id).await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Active]);
    assert!(b.fake.0.lock().rows[0].freeze_receipt.is_none());
    assert!(b.host.screens.last_used_ms(id).is_some());

    b.host.policy.stop_after = Duration::ZERO;
    b.host.tend().await.unwrap();
    b.host.tend().await.unwrap();
    assert!(b.fake.state().is_empty());
    assert_eq!(b.fake.0.lock().settled.len(), 1);
}

#[tokio::test]
async fn a_desktop_whose_programs_are_gone_is_settled_and_not_shown_as_active() {
    let b = bench(None);
    let row = create(&b.host, "ana").await.unwrap();
    let id = row.allocation_id.clone();
    b.host.pause_for(&id, 1).await.unwrap();
    b.fake
        .0
        .lock()
        .desktops
        .insert(id.clone(), Condition::Stopped);
    let gone = b.host.wake(&member("ana"), &id).await;
    assert_eq!(code(gone), "member_desktop_programs_closed");
    b.host.tend().await.unwrap();
    assert!(b.fake.state().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_paused_desktop_keeps_its_share_until_somebody_needs_it() {
    let ledger = room(1);
    let b = bench(Some(ledger.clone()));
    let first = create(&b.host, "ana").await.unwrap();
    // A running desktop is not taken away. The next one waits and is refused.
    let refused = create(&b.host, "bo").await;
    assert_eq!(code(refused), "member_desktop_host_full");
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Active]);

    b.host.pause_for(&first.allocation_id, 1).await.unwrap();
    b.host.tend().await.unwrap();
    assert_eq!(
        ledger.view().held.memory_mib,
        2048,
        "it still holds its memory"
    );
    let (second, ()) = tokio::join!(create(&b.host, "bo"), async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        b.host.tend().await.unwrap();
    });
    assert_eq!(second.unwrap().state, MemberDesktopState::Active);
    let world = b.fake.0.lock();
    assert!(world.settled.iter().any(|row| row.owner_id == "ana"));
    assert_eq!(world.rows.len(), 1);
}

#[tokio::test]
async fn after_a_restart_what_runs_is_charged_before_a_task_can_take_its_place() {
    let mut b = bench(None);
    create(&b.host, "ana").await.unwrap();
    let ledger = room(4);
    b.host = host(&b.fake, b.dir.path(), Some(ledger.clone()));
    b.host.tend().await.unwrap();
    b.host.tend().await.unwrap();
    assert_eq!(ledger.view().held.memory_mib, 2048);
}

#[tokio::test]
async fn a_request_that_is_still_making_a_desktop_is_left_alone() {
    let b = bench(None);
    let row = create(&b.host, "ana").await.unwrap();
    b.fake.0.lock().rows[0].state = MemberDesktopState::Reserved;
    b.host.take_turn(&row.allocation_id, TURN);
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.state(), [MemberDesktopState::Reserved]);
    drop(Making(&b.host, row.allocation_id.clone()));
    assert!(b.host.busy(&row.allocation_id));
    b.host.turns.lock().clear();
    b.host.tend().await.unwrap();
    assert!(b.fake.state().is_empty());
}

#[tokio::test]
async fn an_organization_that_asks_for_more_isolation_gets_nothing_weaker() {
    let b = bench(None);
    let row = create(&b.host, "ana").await.unwrap();
    b.host.pause_for(&row.allocation_id, 1).await.unwrap();
    let change = json!({ "requiredIsolation": "microvm" });
    b.host
        .change(serde_json::from_value(change).unwrap())
        .await
        .unwrap();
    let refusal = "member_desktop_isolation_unavailable";
    assert_eq!(code(create(&b.host, "bo").await), refusal);
    let wake = b.host.wake(&member("ana"), &row.allocation_id).await;
    assert_eq!(code(wake), refusal);
    // Giving it back is always possible.
    remove(&b.host, "ana", &row.allocation_id).await.unwrap();
    std::fs::write(b.dir.path().join("settings.json"), "{").unwrap();
    let unreadable = create(&b.host, "bo").await;
    assert_eq!(code(unreadable), "member_desktop_settings_unreadable");
}

#[tokio::test]
async fn an_administrator_sees_who_has_a_desktop_and_nothing_of_it() {
    let b = bench(Some(room(4)));
    create(&b.host, "ana").await.unwrap();
    let change = |revision: u64| -> Change {
        let domains = json!({ "revision": revision, "domains": ["example.com"] });
        serde_json::from_value(json!({ "allowedDomains": domains })).unwrap()
    };
    b.host.change(change(0)).await.unwrap();
    let late = b.host.change(change(0)).await;
    assert_eq!(code(late), "desktop_domains_changed");
    let seen = b.host.overview().await.unwrap();
    assert_eq!(seen["allowedDomains"]["domains"], json!(["example.com"]));
    assert_eq!(
        seen["capacity"]["memoryMib"],
        json!({ "limit": 8192, "held": 2048 })
    );
    let desktop = seen["desktops"][0].as_object().unwrap();
    let keys: Vec<_> = desktop.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        [
            "deadlineMs",
            "generation",
            "id",
            "ownerId",
            "state",
            "usage"
        ]
    );
}

fn disk(who: &str, generation: u64) -> Disk {
    Disk {
        volume: format!("{who}-{generation}"),
        owner: DiskOwner {
            org: "org_a".into(),
            member: who.into(),
            generation,
        },
        made: true,
        doomed: false,
    }
}

fn fits_its_contract(command: &str, answer: &Value) {
    let contract = cognia_companion::command_manifest::headless_contract().unwrap();
    let checked = contract.validate_output(command, answer);
    checked.unwrap_or_else(|error| panic!("{command}: {error:?}"));
}

#[tokio::test]
async fn a_member_destroys_their_own_disk_and_only_the_current_one() {
    let b = bench(None);
    b.fake.0.lock().disks = vec![disk("ana", 1), disk("ana", 2), disk("bo", 1)];
    // Ana left once: what she had then is sealed and not shown to her.
    b.fake.0.lock().kept.insert(("ana".into(), 1), now_ms() + 1000);
    let own = b.host.own_disk(&member("ana")).await.unwrap();
    assert_eq!(own, json!({ "generation": 2, "deleting": false }));
    let sealed = b.host.discard("ana", "ana", 1).await;
    assert_eq!(code(sealed), "member_desktop_disk_retained");
    let unknown = b.host.discard("ana", "ana", 3).await;
    assert_eq!(code(unknown), "member_desktop_disk_not_found");

    assert!(b.host.discard("ana", "ana", 2).await.unwrap());
    assert_eq!(b.host.own_disk(&member("ana")).await.unwrap(), Value::Null);
    assert_eq!(b.fake.0.lock().disks, [disk("ana", 1), disk("bo", 1)]);
    for disk in [Value::Null, own] {
        fits_its_contract(
            "managed_desktop_list",
            &json!({ "scope": "member", "desktops": [], "disk": disk }),
        );
    }
    fits_its_contract("managed_desktop_disk_delete", &json!({ "deleted": true }));
}

#[tokio::test]
async fn an_administrator_sees_the_disks_of_people_who_left_and_when_they_may_go() {
    let b = bench(None);
    let mut elsewhere = disk("cy", 1);
    elsewhere.owner.org = "org_b".into();
    b.fake.0.lock().disks = vec![disk("ana", 1), disk("bo", 1), elsewhere];
    b.fake.0.lock().kept.insert(("bo".into(), 1), 5);
    let seen = b.host.overview().await.unwrap();
    assert_eq!(
        seen["disks"],
        json!([{ "ownerId": "bo", "ownerName": "BO", "generation": 1, "keptUntilMs": 5, "deleting": false }])
    );
    fits_its_contract("managed_desktop_org_get", &seen);

    let current = b.host.discard("admin", "ana", 1).await;
    assert_eq!(code(current), "member_desktop_disk_in_membership");
    assert!(b.host.discard("admin", "bo", 1).await.unwrap());
    let after = b.host.overview().await.unwrap();
    assert_eq!(after["disks"], json!([]));
    fits_its_contract("managed_desktop_org_disk_delete", &after);
}

/// A confirmed deletion does not need anybody again, not even the ledger.
#[tokio::test]
async fn a_deletion_that_could_not_finish_is_finished_by_the_next_round() {
    let mut b = bench(None);
    b.fake.0.lock().disks = vec![disk("ana", 1), disk("bo", 1)];
    b.fake.0.lock().stuck = true;
    assert!(!b.host.discard("ana", "ana", 1).await.unwrap());
    let own = b.host.own_disk(&member("ana")).await.unwrap();
    assert_eq!(own, json!({ "generation": 1, "deleting": true }));
    b.host.tend().await.unwrap();
    assert_eq!(b.fake.0.lock().disks.len(), 2);

    b.host = host(&b.fake, b.dir.path(), None);
    b.fake.0.lock().stuck = false;
    b.host.tend().await.unwrap();
    let world = b.fake.0.lock();
    assert_eq!(world.disks, [disk("bo", 1)]);
    assert_eq!(world.confirmed.len(), 1);
}

#[tokio::test]
async fn only_the_owner_is_given_a_viewer() {
    let b = bench(None);
    let row = create(&b.host, "ana").await.unwrap();
    for (who, target) in [("bo", &*row.allocation_id), ("ana", "alloc_other")] {
        let viewer = b.host.viewer(&member(who), target, SessionMode::View).await;
        assert_eq!(code(viewer), "managed_desktop_viewer_refused", "{who}");
    }
}

#[test]
fn a_host_that_is_half_set_up_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let install = |set: &[(&str, &str)]| {
        let set: HashMap<String, String> = set
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        install(dir.path(), "h1", move |key| set.get(key).cloned(), || {})
    };
    assert_eq!(install(&[]), Ok(false));
    let socket = ("COGNIA_DESKTOP_DOCKER_SOCKET", "/run/s");
    assert!(install(&[socket])
        .unwrap_err()
        .contains("COGNIA_DESKTOP_IMAGE"));
    let image = format!("ghcr.io/acme/desktop@{DIGEST}");
    let other = install(&[
        socket,
        ("COGNIA_DESKTOP_IMAGE", &image),
        ("COGNIA_DEPLOYMENT_ID", "h2"),
        ("COGNIA_DESKTOP_SUBNET", "10.213.0.0/16"),
    ]);
    assert!(other.unwrap_err().contains("h2"));
    assert!(installed().is_none());
}
