use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use async_trait::async_trait;
use cognia_host_service::member_desktop::{DEPLOYMENT_ENV, IMAGE_ENV, RANGE_ENV};

use super::*;

const GATEWAY: &str = "dep1-desktop-gateway-1";

fn shape() -> DesktopShape {
    let image = format!("ghcr.io/acme/desktop@sha256:{}", "a".repeat(64));
    DesktopShape::from_lookup(|key| match key {
        IMAGE_ENV => Some(image.clone()),
        DEPLOYMENT_ENV => Some("dep1".into()),
        RANGE_ENV => Some("10.213.0.0/24".into()),
        _ => None,
    })
    .unwrap()
}

/// Docker, the volume service and the gateway, as far as the engine sees them.
#[derive(Default)]
struct World {
    image: bool,
    containers: BTreeMap<String, Value>,
    /// The create body, and the address of the gateway on it.
    networks: BTreeMap<String, (Value, Option<String>)>,
    /// State, and whether the size was reserved.
    volumes: BTreeMap<String, &'static str>,
    taken: BTreeSet<String>,
    created: usize,
    calls: Vec<String>,
    /// Requests until the caller dies, and whether the last one still arrived.
    dies: Option<(usize, bool)>,
    /// Operations that are answered and not carried out.
    ignored: Option<&'static str>,
    unhealthy: bool,
    exits: bool,
    /// Unpaused to go on, and not to be removed.
    resuming: bool,
    domains: AllowedDomains,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<World>>);

impl World {
    fn message(status: u16, message: &str) -> (u16, Value) {
        (status, json!({ "message": message }))
    }

    fn docker(&mut self, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        match (method, segments.as_slice()) {
            ("GET", ["images", ..]) if self.image => (200, json!({})),
            ("GET", ["images", ..]) => Self::message(404, "no such image"),
            ("POST", ["images", "create"]) => {
                self.image = true;
                (200, Value::Null)
            }
            ("POST", ["networks", "create"]) => {
                let body = body.unwrap().clone();
                let name = text(&body, "/Name").to_string();
                let cidr = text(&body, "/IPAM/Config/0/Subnet").to_string();
                if self.networks.contains_key(&name) {
                    return Self::message(409, "already exists");
                }
                let used = |(b, _): &(Value, _)| text(b, "/IPAM/Config/0/Subnet") == cidr;
                if self.taken.contains(&cidr) || self.networks.values().any(used) {
                    return Self::message(
                        403,
                        "Pool overlaps with other one on this address space",
                    );
                }
                self.networks.insert(name, (body, None));
                (201, json!({ "Id": "n" }))
            }
            ("GET", ["networks", name]) => match self.networks.get(*name) {
                None => Self::message(404, "not found"),
                Some((body, gateway)) => {
                    let mut shown = body.clone();
                    let mut members = serde_json::Map::new();
                    if let Some(at) = gateway {
                        members.insert(
                            "g".into(),
                            json!({ "Name": GATEWAY, "IPv4Address": format!("{at}/29") }),
                        );
                    }
                    if self
                        .containers
                        .get(*name)
                        .is_some_and(|c| condition(Some(c)) != Condition::Stopped)
                    {
                        members.insert("d".into(), json!({ "Name": name, "IPv4Address": "x" }));
                    }
                    shown["Containers"] = Value::Object(members);
                    (200, shown)
                }
            },
            ("POST", ["networks", name, "connect"]) => match self.networks.get_mut(*name) {
                Some((_, gateway @ None)) => {
                    let at = text(body.unwrap(), "/EndpointConfig/IPAMConfig/IPv4Address");
                    *gateway = Some(at.to_string());
                    (200, Value::Null)
                }
                Some(_) => Self::message(403, "endpoint already exists"),
                None => Self::message(404, "not found"),
            },
            ("POST", ["networks", name, "disconnect"]) => {
                if let Some(network) = self.networks.get_mut(*name) {
                    network.1 = None;
                }
                (200, Value::Null)
            }
            ("DELETE", ["networks", name]) => {
                if self.networks.get(*name).is_some_and(|n| n.1.is_some())
                    || self.containers.contains_key(*name)
                {
                    return Self::message(403, "has active endpoints");
                }
                self.networks.remove(*name);
                (204, Value::Null)
            }
            ("POST", ["containers", "create"]) => {
                let name = query.strip_prefix("name=").unwrap().to_string();
                let body = body.unwrap();
                assert!(shape().read_container_body(body).is_some(), "{body}");
                if self.containers.contains_key(&name) {
                    return Self::message(409, "name in use");
                }
                self.created += 1;
                let id = format!("c{}", self.created);
                self.containers.insert(
                    name,
                    json!({
                        "Id": id,
                        "Config": { "Image": body["Image"], "Env": body["Env"], "Labels": body["Labels"] },
                        "HostConfig": body["HostConfig"],
                        "State": {
                            "Status": "created",
                            "StartedAt": "0001-01-01T00:00:00Z",
                            "FinishedAt": "0001-01-01T00:00:00Z",
                        },
                    }),
                );
                (201, json!({ "Id": id }))
            }
            (method, ["containers", name, rest @ ..]) => {
                let volume = shape().named(name).unwrap().to_string();
                let gateway = self.networks.get(*name).is_some_and(|n| n.1.is_some());
                let Some(container) = self.containers.get_mut(*name) else {
                    return Self::message(404, "no such container");
                };
                let now = || json!(chrono::Utc::now().to_rfc3339());
                match (method, rest) {
                    ("GET", ["json"]) => return (200, container.clone()),
                    // What gVisor does with one that is paused.
                    ("DELETE", []) if condition(Some(container)) == Condition::Frozen => {
                        return Self::message(500, "is zombie and can not be killed")
                    }
                    ("DELETE", []) => {
                        self.containers.remove(*name);
                    }
                    ("POST", ["start"]) => {
                        if self.volumes.get(&volume) != Some(&"open") {
                            return Self::message(400, "bind source path does not exist");
                        }
                        container["State"]["StartedAt"] = now();
                        container["State"]["Status"] = json!("running");
                        if self.exits {
                            container["State"]["FinishedAt"] = now();
                            container["State"]["Status"] = json!("exited");
                        }
                    }
                    ("POST", ["unpause"]) => {
                        assert!(
                            !gateway || self.resuming,
                            "a desktop to be removed ran beside the gateway"
                        );
                        container["State"]["Status"] = json!("running");
                    }
                    ("POST", ["pause"]) => container["State"]["Status"] = json!("paused"),
                    _ => panic!("{method} {path}"),
                }
                (204, Value::Null)
            }
            _ => panic!("{method} {path}"),
        }
    }

    fn volume(&mut self, op: &str, id: &str) -> Value {
        let refuse = |code: &str| json!({ "ok": false, "error": code });
        let held = self
            .containers
            .get(&shape().name(id))
            .is_some_and(|c| condition(Some(c)) != Condition::Stopped);
        let next = match (op, self.volumes.get(id).copied()) {
            ("create", None) => "closed",
            (_, None) => return refuse("volume_not_found"),
            ("create" | "status", Some(state)) => state,
            ("open", Some("closed")) => "open",
            ("open", Some("open")) => return refuse("volume_open"),
            ("close", Some("open")) if held => return refuse("volume_busy"),
            ("close", Some("open")) => "closed",
            ("close", Some(state)) => state,
            ("destroy", Some("closed" | "destroyed")) => "destroyed",
            ("destroy", Some("open")) => return refuse("volume_open"),
            _ => return refuse("volume_destroyed"),
        };
        self.volumes.insert(id.into(), next);
        let mut status = json!({ "volume": id, "state": next, "sizeMib": 64 });
        if next == "open" {
            status["mountPath"] = json!(shape().home_source(id));
        }
        json!({ "ok": true, "volume": status })
    }

    /// Count a request; `Err` when its caller does not live to hear of it, and
    /// `Ok(false)` when it never left.
    fn request(&mut self, what: String) -> (bool, bool) {
        self.calls.push(what);
        match self.dies {
            Some((0, arrives)) => {
                self.dies = Some((0, false));
                (arrives, false)
            }
            Some((left, arrives)) => {
                self.dies = Some((left - 1, arrives));
                (true, true)
            }
            None => (true, true),
        }
    }
}

#[async_trait]
impl HostPort for Fake {
    async fn docker(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String> {
        let mut world = self.0.lock();
        let what = format!("{method} {path}");
        let (arrives, heard) = world.request(what.clone());
        let mut answer = (204, Value::Null);
        if arrives && !world.ignored.is_some_and(|part| what.contains(part)) {
            answer = world.docker(method, path, body.as_ref());
        }
        heard.then_some(answer).ok_or_else(|| "died".into())
    }

    async fn volumes(&self, request: Value) -> Result<Value, String> {
        let mut world = self.0.lock();
        let (op, id) = (text(&request, "/op"), text(&request, "/volume"));
        let (arrives, heard) = world.request(format!("volume {op}"));
        let mut answer = Value::Null;
        if arrives {
            answer = if world.ignored == Some(op) {
                world.volume("status", id)
            } else {
                world.volume(op, id)
            };
        }
        heard.then_some(answer).ok_or_else(|| "died".into())
    }

    async fn gateway(&self, request: Value) -> Result<Value, String> {
        let mut world = self.0.lock();
        if request["op"] == "set_domains" {
            let revision = request["revision"].as_u64().unwrap();
            if request["domains"][0] == "localhost" {
                return Ok(json!({ "ok": false, "error": "domains_invalid" }));
            }
            if revision <= world.domains.revision {
                return Ok(json!({ "ok": false, "error": "domains_revision_stale" }));
            }
            world.domains = serde_json::from_value(request).unwrap();
        }
        let AllowedDomains { revision, domains } = &world.domains;
        Ok(json!({ "ok": true, "revision": revision, "domains": domains }))
    }

    async fn connect(&self, _: Ipv4Addr, _: u16) -> Result<Box<dyn GuestStream>, String> {
        Ok(Box::new(tokio::io::duplex(8).0))
    }

    async fn healthy(&self, _: Ipv4Addr, token: &str) -> bool {
        assert_eq!(token.len(), 64);
        !self.0.lock().unhealthy
    }
}

fn engine(fake: &Fake, dir: &Path) -> Engine {
    let short = Duration::from_millis(3);
    Engine::new(
        shape(),
        Arc::new(fake.clone()),
        Journal::open(dir).unwrap(),
        Timing {
            ready: short,
            removal: short,
            poll: Duration::from_millis(1),
        },
    )
}

fn request(allocation: &str, keep_disk: bool) -> Request {
    Request {
        allocation: allocation.into(),
        owner: DiskOwner {
            org: "o".into(),
            member: "a".into(),
            generation: 1,
        },
        keep_disk,
    }
}

struct Bench {
    dir: tempfile::TempDir,
    fake: Fake,
    engine: Engine,
}

fn bench() -> Bench {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    Bench {
        engine: engine(&fake, dir.path()),
        dir,
        fake,
    }
}

impl Bench {
    /// The Host process dies and starts again; what it made stays.
    fn restart(&mut self) {
        self.fake.0.lock().dies = None;
        self.engine = engine(&self.fake, self.dir.path());
    }

    fn nothing_is_left(&self, why: &str) {
        let world = self.fake.0.lock();
        assert!(world.containers.is_empty(), "{why}");
        assert!(world.networks.is_empty(), "{why}");
        assert!(
            world.volumes.values().all(|state| *state != "open"),
            "{why}"
        );
    }
}

#[tokio::test]
async fn a_desktop_is_made_frozen_and_released_and_its_disk_comes_back() {
    let b = bench();
    let made = b.engine.provision(&request("x", true)).await.unwrap();
    assert_eq!(made.container, "c1");
    assert_eq!(made.image_digest, format!("sha256:{}", "a".repeat(64)));
    assert_eq!(b.engine.observe("x").await, Ok(Condition::Running));
    // Asking twice changes nothing.
    assert_eq!(
        b.engine.provision(&request("x", true)).await,
        Ok(made.clone())
    );
    assert!(b.engine.connect("x", 8000).await.is_ok());
    assert_eq!(b.engine.freeze("x").await, Ok(Condition::Frozen));
    assert_eq!(b.engine.freeze("x").await, Ok(Condition::Frozen));
    let refused = b.engine.connect("x", 8000).await.err().unwrap();
    assert_eq!(refused.code, "desktop_not_running");
    let released = b.engine.release(&request("x", true)).await.unwrap();
    assert_eq!(released.disk, DiskOutcome::Closed);
    assert_eq!(released.disk_mib, 64);
    assert_eq!(released.started_at_ms, made.started_at_ms);
    b.nothing_is_left("released");
    // The receipt is issued once.
    assert_eq!(b.engine.release(&request("x", true)).await, Ok(released));
    assert_eq!(b.engine.observe("x").await, Ok(Condition::Missing));
    let late = b.engine.provision(&request("x", true)).await.unwrap_err();
    assert_eq!(late.code, "desktop_already_released");
    b.engine.provision(&request("y", true)).await.unwrap();
    assert_eq!(b.fake.0.lock().volumes.len(), 1);
    // The next desktop has the same name; the old one is still gone.
    assert_eq!(b.engine.observe("x").await, Ok(Condition::Missing));
}

#[tokio::test]
async fn a_disk_that_was_not_to_be_kept_is_destroyed_and_never_reused() {
    let b = bench();
    for (allocation, disks) in [("x", 1), ("y", 2)] {
        b.engine
            .provision(&request(allocation, false))
            .await
            .unwrap();
        let released = b.engine.release(&request(allocation, false)).await.unwrap();
        assert_eq!(released.disk, DiskOutcome::Destroyed);
        let world = b.fake.0.lock();
        assert_eq!(world.volumes.len(), disks);
        assert!(world.volumes.values().all(|state| *state == "destroyed"));
    }
}

#[tokio::test]
async fn a_member_has_one_disk_in_one_desktop_and_a_new_generation_has_another() {
    let b = bench();
    b.engine.provision(&request("x", true)).await.unwrap();
    let second = b.engine.provision(&request("y", true)).await.unwrap_err();
    assert_eq!(second.code, "desktop_disk_in_use");
    let changed = b.engine.provision(&request("x", false)).await.unwrap_err();
    assert_eq!(changed.code, "desktop_request_changed");
    let mut returned = request("z", true);
    returned.owner.generation = 2;
    b.engine.provision(&returned).await.unwrap();
    let mut other = request("w", true);
    other.owner.member = "b".into();
    b.engine.provision(&other).await.unwrap();
    assert_eq!(b.fake.0.lock().volumes.len(), 3);
}

#[tokio::test]
async fn a_kept_disk_is_destroyed_on_request_and_only_when_no_desktop_holds_it() {
    let b = bench();
    let request = request("x", true);
    b.engine.provision(&request).await.unwrap();
    let held = b.engine.discard_disk(&request.owner).await.unwrap_err();
    assert_eq!(held.code, "desktop_disk_in_use");
    assert!(!b.engine.disks().unwrap()[0].doomed);

    b.engine.release(&request).await.unwrap();
    b.engine.discard_disk(&request.owner).await.unwrap();
    assert_eq!(b.engine.disks().unwrap(), []);
    assert_eq!(b.fake.0.lock().volumes.values().collect::<Vec<_>>(), [&"destroyed"]);
    // Asked again, there is nothing to do, and nobody else's is touched.
    b.engine.discard_disk(&request.owner).await.unwrap();

    let mut next = request.clone();
    next.allocation = "y".into();
    b.engine.provision(&next).await.unwrap();
    assert_eq!(b.fake.0.lock().volumes.len(), 2);
}

/// Die at every request of the deletion. The disk is never opened again, and
/// the next start finishes it.
#[tokio::test]
async fn a_deletion_that_was_interrupted_is_finished_and_never_undone() {
    for arrives in [true, false] {
        for step in 0.. {
            assert!(step < 20, "the sequence never ran to its end");
            let why = format!("arrives={arrives} step={step}");
            let mut b = bench();
            let request = request("x", true);
            b.engine.provision(&request).await.unwrap();
            b.engine.release(&request).await.unwrap();
            b.fake.0.lock().dies = Some((step, arrives));
            let finished = b.engine.discard_disk(&request.owner).await.is_ok();
            b.fake.0.lock().dies = None;
            b.engine = engine(&b.fake, b.dir.path());
            if !finished {
                assert!(b.engine.disks().unwrap()[0].doomed, "{why}");
                let mut next = request.clone();
                next.allocation = "y".into();
                let refused = b.engine.provision(&next).await.unwrap_err();
                assert_eq!(refused.code, "desktop_disk_being_deleted", "{why}");
                b.engine.discard_disk(&request.owner).await.unwrap();
            }
            assert_eq!(b.engine.disks().unwrap(), [], "{why}");
            let world = b.fake.0.lock();
            assert!(world.volumes.values().all(|state| *state == "destroyed"), "{why}");
            if finished {
                break;
            }
        }
    }
}

#[tokio::test]
async fn a_disk_that_is_still_there_is_not_forgotten() {
    let b = bench();
    let request = request("x", true);
    b.engine.provision(&request).await.unwrap();
    b.engine.release(&request).await.unwrap();
    b.fake.0.lock().ignored = Some("destroy");
    let refused = b.engine.discard_disk(&request.owner).await.unwrap_err();
    assert_eq!(refused.code, "desktop_disk_not_put_away");
    assert!(b.engine.disks().unwrap()[0].doomed);
}

/// Die at every request, both before it arrives and before its answer does,
/// then start again and go on.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn a_crash_at_any_step_loses_nothing_and_leaves_nothing() {
    let mut runs = tokio::task::JoinSet::new();
    for variant in 0..8 {
        let bit = |n: u32| variant & (1 << n) != 0;
        runs.spawn(crash_at_every_step(bit(0), bit(1), bit(2)));
    }
    while let Some(run) = runs.join_next().await {
        run.unwrap();
    }
}

async fn crash_at_every_step(keep: bool, arrives: bool, again: bool) {
    for step in 0..200 {
        let why = format!("keep={keep} arrives={arrives} again={again} step={step}");
        let mut b = bench();
        b.fake.0.lock().dies = Some((step, arrives));
        let request = request("x", keep);
        let first = b.engine.provision(&request).await;
        let ended = match &first {
            Ok(_) => match b.engine.freeze("x").await {
                Ok(_) => b.engine.release(&request).await.ok(),
                Err(_) => None,
            },
            Err(_) => None,
        };
        b.restart();
        if again && ended.is_none() {
            if let Err(e) = b.engine.provision(&request).await {
                // Only a release that had begun is not turned back.
                assert_eq!(e.code, "desktop_already_released", "{why}");
                assert!(first.is_ok(), "{why}");
            }
            assert!(b.fake.0.lock().networks.len() <= 1, "{why}");
        }
        let released = b
            .engine
            .release(&request)
            .await
            .unwrap_or_else(|e| panic!("{why}: {e}"));
        b.nothing_is_left(&why);
        assert_eq!(b.engine.release(&request).await, Ok(released.clone()));
        assert!(released.ended_at_ms >= released.started_at_ms, "{why}");
        if let Some(ended) = ended {
            assert_eq!(released, ended);
            return;
        }
        // The member can go on, with the files if they were kept.
        let mut next = request.clone();
        next.allocation = "y".into();
        b.engine
            .provision(&next)
            .await
            .unwrap_or_else(|e| panic!("{why}: {e}"));
        let made = b.fake.0.lock().volumes.len();
        assert!(made <= if keep { 1 } else { 2 }, "{why}: {made}");
    }
    panic!("the sequence never ran to its end");
}

#[tokio::test]
async fn an_answer_is_not_taken_for_the_deed() {
    for (ignored, freeze, release) in [
        ("/pause", Some("desktop_not_frozen"), None),
        ("DELETE /containers", None, Some("desktop_not_removed")),
        (
            "DELETE /networks",
            None,
            Some("desktop_network_not_removed"),
        ),
        ("close", None, Some("desktop_disk_not_put_away")),
        ("destroy", None, Some("desktop_disk_not_put_away")),
    ] {
        let b = bench();
        let request = request("x", ignored != "destroy");
        b.engine.provision(&request).await.unwrap();
        b.fake.0.lock().ignored = Some(ignored);
        let frozen = b.engine.freeze("x").await;
        assert_eq!(frozen.err().map(|e| e.code), freeze, "{ignored}");
        let released = b.engine.release(&request).await;
        assert_eq!(released.err().map(|e| e.code), release, "{ignored}");
        b.fake.0.lock().ignored = None;
        b.engine.release(&request).await.unwrap();
        b.nothing_is_left(ignored);
    }
}

#[tokio::test]
async fn a_desktop_that_does_not_come_up_is_reported_and_can_be_released() {
    for (exits, code) in [
        (true, "desktop_stopped_early"),
        (false, "desktop_not_ready"),
    ] {
        let b = bench();
        {
            let mut world = b.fake.0.lock();
            world.exits = exits;
            world.unhealthy = true;
        }
        let failed = b.engine.provision(&request("x", true)).await.unwrap_err();
        assert_eq!(failed.code, code);
        if exits {
            // It stands still by itself, which freezing may say.
            assert_eq!(b.engine.freeze("x").await, Ok(Condition::Stopped));
        }
        b.engine.release(&request("x", true)).await.unwrap();
        b.nothing_is_left(code);
    }
}

#[tokio::test]
async fn a_desktop_given_up_before_its_first_step_never_starts() {
    let b = bench();
    let released = b.engine.release(&request("x", true)).await.unwrap();
    assert_eq!(released.disk, DiskOutcome::NeverMade);
    assert_eq!(released.started_at_ms, released.ended_at_ms);
    assert!(b.fake.0.lock().calls.is_empty());
    let late = b.engine.provision(&request("x", true)).await.unwrap_err();
    assert_eq!(late.code, "desktop_already_released");
}

#[tokio::test]
async fn taken_networks_are_passed_over_until_the_range_is_used_up() {
    let b = bench();
    let all: Vec<_> = (0..32).map(|n| shape().subnet(n).unwrap().cidr()).collect();
    b.fake.0.lock().taken = all[..31].iter().cloned().collect();
    let made = b.engine.provision(&request("x", true)).await.unwrap();
    assert_eq!(made.address, shape().subnet(31).unwrap().desktop());
    b.engine.release(&request("x", true)).await.unwrap();
    b.fake.0.lock().taken = all.into_iter().collect();
    let full = b.engine.provision(&request("y", true)).await.unwrap_err();
    assert_eq!(full.code, "desktop_networks_exhausted");
}

#[tokio::test]
async fn a_replaced_gateway_joins_again_before_a_connection() {
    let b = bench();
    b.engine.provision(&request("x", true)).await.unwrap();
    b.fake.0.lock().networks.values_mut().next().unwrap().1 = None;
    assert!(b.engine.connect("x", 8000).await.is_ok());
    assert!(b
        .fake
        .0
        .lock()
        .networks
        .values()
        .next()
        .unwrap()
        .1
        .is_some());
}

#[tokio::test]
async fn what_runs_is_compared_with_what_was_asked_for() {
    type Change = fn(&mut World);
    let changes: [Change; 4] = [
        |w| container(w)["Config"]["Image"] = json!("other"),
        |w| container(w)["HostConfig"]["Runtime"] = json!("runc"),
        |w| container(w)["Config"]["Labels"]["cognia.desktop"] = json!("0".repeat(32)),
        |w| w.networks.values_mut().next().unwrap().0["Internal"] = json!(false),
    ];
    for change in changes {
        let b = bench();
        b.engine.provision(&request("x", true)).await.unwrap();
        change(&mut b.fake.0.lock());
        let refused = b.engine.provision(&request("x", true)).await.unwrap_err();
        assert_eq!(refused.code, "desktop_entity_mismatch");
    }
}

fn container(world: &mut World) -> &mut Value {
    world.containers.values_mut().next().unwrap()
}

#[tokio::test]
async fn a_lost_disk_is_not_replaced_by_an_empty_one() {
    let b = bench();
    b.engine.provision(&request("x", true)).await.unwrap();
    b.engine.release(&request("x", true)).await.unwrap();
    b.fake.0.lock().volumes.clear();
    let lost = b.engine.provision(&request("y", true)).await.unwrap_err();
    assert_eq!(lost.code, "desktop_disk_missing");
    assert!(b.fake.0.lock().volumes.is_empty());
}

#[tokio::test]
async fn a_frozen_desktop_goes_on_and_its_pause_is_accounted_for() {
    let b = bench();
    b.engine.provision(&request("x", true)).await.unwrap();
    b.engine.freeze("x").await.unwrap();
    b.fake.0.lock().resuming = true;
    let paused = b.engine.progress("x").unwrap().unwrap();
    assert!(paused.started_at_ms.is_some() && paused.paused_at_ms.is_some());
    tokio::time::sleep(Duration::from_millis(5)).await;
    b.fake.0.lock().ignored = Some("/unpause");
    let refused = b.engine.resume("x").await.unwrap_err();
    assert_eq!(refused.code, "desktop_not_resumed");
    b.fake.0.lock().ignored = None;
    assert_eq!(b.engine.resume("x").await, Ok(Condition::Running));
    assert_eq!(b.engine.resume("x").await, Ok(Condition::Running));
    assert!(b.engine.connect("x", 8000).await.is_ok());
    tokio::time::sleep(Duration::from_millis(20)).await;
    b.fake.0.lock().resuming = false;
    let released = b.engine.release(&request("x", true)).await.unwrap();
    assert!(released.paused_ms >= 5, "{released:?}");
    let ran = released.ended_at_ms - released.started_at_ms - released.paused_ms;
    assert!(ran >= 20, "{released:?}");
    assert_eq!(b.engine.resume("x").await, Ok(Condition::Missing));
    assert_eq!(b.engine.progress("x"), Ok(None));
}

#[tokio::test]
async fn allowed_domains_change_only_from_what_was_seen() {
    let b = bench();
    let seen = b.engine.allowed_domains().await.unwrap();
    assert_eq!(seen, AllowedDomains::default());
    let next = ["example.com".to_string()];
    let changed = b.engine.allow_domains(seen.revision, &next).await.unwrap();
    assert_eq!((changed.revision, &*changed.domains), (1, &next[..]));
    for (revision, domain, code) in [
        (0, "other.com", "desktop_domains_changed"),
        (1, "localhost", "desktop_domains_invalid"),
    ] {
        let refused = b.engine.allow_domains(revision, &[domain.into()]).await;
        assert_eq!(refused.unwrap_err().code, code);
    }
    assert_eq!(b.engine.allowed_domains().await, Ok(changed));
}

#[tokio::test]
async fn a_desktop_that_lost_its_programs_while_frozen_is_not_called_running() {
    let b = bench();
    b.engine.provision(&request("x", true)).await.unwrap();
    b.engine.freeze("x").await.unwrap();
    container(&mut b.fake.0.lock())["State"]["Status"] = json!("exited");
    assert_eq!(b.engine.resume("x").await, Ok(Condition::Stopped));
    b.engine.release(&request("x", true)).await.unwrap();
    b.nothing_is_left("released");
}
