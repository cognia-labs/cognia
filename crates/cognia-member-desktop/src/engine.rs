//! Provision, freeze, connect to and release one desktop.
//!
//! Each step first looks at what is there, so any of the four may be repeated
//! after a crash, a lost answer or a restart of the Host, and goes on from
//! where things stand.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use cognia_host_service::member_desktop::{DesktopRequest, DesktopShape, DesktopSubnet, RUNTIME};
use parking_lot::Mutex;
use serde_json::{json, Value};

use crate::journal::{Disk, DiskOutcome, DiskOwner, Journal, Released, Run};
use crate::port::{GuestStream, HostPort};

/// How many networks are tried before the range counts as full.
const MAX_SUBNET_TRIES: u32 = 256;

/// `code` is for programs and members, `reason` for the operator's log.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub reason: String,
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.reason)
    }
}

impl std::error::Error for Failure {}

type Outcome<T> = Result<T, Failure>;

fn fail(code: &'static str, reason: impl std::fmt::Display) -> Failure {
    Failure {
        code,
        reason: reason.to_string(),
    }
}

fn journal_error(error: std::io::Error) -> Failure {
    fail("desktop_journal_unavailable", error)
}

/// What one desktop is made for.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    /// The allocation in the organization's ledger. Never used twice.
    pub allocation: String,
    pub owner: DiskOwner,
    /// Whether the disk outlives the desktop.
    pub keep_disk: bool,
}

/// What a container is doing, as Docker shows it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Condition {
    Running,
    /// Its processes are stopped and its memory is held.
    Frozen,
    /// It has no processes.
    Stopped,
    Missing,
}

/// A desktop that was looked at after it became ready.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Provisioned {
    pub container: String,
    /// `sha256:…` of the image it runs.
    pub image_digest: String,
    pub address: Ipv4Addr,
    pub started_at_ms: i64,
}

/// What a desktop used so far.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Progress {
    pub started_at_ms: Option<i64>,
    /// Since when it is frozen, if it is.
    pub paused_at_ms: Option<i64>,
    /// The pauses that are over.
    pub paused_ms: i64,
}

/// The domains desktops may reach, as the gateway applies them.
#[derive(Clone, Debug, Default, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AllowedDomains {
    /// Rises with every change.
    pub revision: u64,
    pub domains: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub ready: Duration,
    pub removal: Duration,
    pub poll: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            ready: Duration::from_secs(90),
            removal: Duration::from_secs(20),
            poll: Duration::from_millis(500),
        }
    }
}

pub struct Engine {
    shape: DesktopShape,
    /// The gateway's container: the other neighbour of every desktop.
    gateway: String,
    port: Arc<dyn HostPort>,
    journal: Journal,
    timing: Timing,
    /// Taken while a desktop claims a disk.
    claiming: Mutex<()>,
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn random_hex<const N: usize>() -> String {
    let mut bytes = [0u8; N];
    rand::fill(&mut bytes);
    hex::encode(bytes)
}

fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value.pointer(pointer).and_then(Value::as_str).unwrap_or("")
}

/// A time Docker reports. It writes year 1 for "never".
fn time_ms(container: &Value, pointer: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text(container, pointer))
        .ok()
        .map(|time| time.timestamp_millis())
        .filter(|ms| *ms > 0)
}

fn condition(container: Option<&Value>) -> Condition {
    match container.map(|container| text(container, "/State/Status")) {
        None => Condition::Missing,
        Some("paused") => Condition::Frozen,
        Some("created" | "exited" | "dead") => Condition::Stopped,
        // An unknown word is not proof that anything stopped.
        Some(_) => Condition::Running,
    }
}

impl Engine {
    pub fn new(
        shape: DesktopShape,
        port: Arc<dyn HostPort>,
        journal: Journal,
        timing: Timing,
    ) -> Self {
        Self {
            // Compose names the first container of a service this way, and the
            // Docker proxy checks that it is the gateway.
            gateway: format!("{}-desktop-gateway-1", shape.deployment),
            shape,
            port,
            journal,
            timing,
            claiming: Mutex::default(),
            turns: Mutex::default(),
        }
    }

    pub fn shape(&self) -> &DesktopShape {
        &self.shape
    }

    /// One operation at a time per desktop.
    async fn turn(&self, allocation: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut turns = self.turns.lock();
            turns.retain(|_, lock| Arc::strong_count(lock) > 1);
            turns.entry(allocation.to_string()).or_default().clone()
        };
        lock.lock_owned().await
    }

    async fn docker(&self, method: &str, path: &str, body: Option<Value>) -> Outcome<(u16, Value)> {
        self.port
            .docker(method, path, body)
            .await
            .map_err(|e| fail("desktop_docker_unavailable", e))
    }

    /// `None` only when Docker says there is none.
    async fn inspect(&self, path: &str) -> Outcome<Option<Value>> {
        match self.docker("GET", path, None).await? {
            (200, value) => Ok(Some(value)),
            (404, _) => Ok(None),
            (status, value) => Err(refused("desktop_docker_refused", path, status, &value)),
        }
    }

    async fn container(&self, volume: &str) -> Outcome<Option<Value>> {
        let name = self.shape.name(volume);
        self.inspect(&format!("/containers/{name}/json")).await
    }

    async fn network(&self, volume: &str) -> Outcome<Option<Value>> {
        let name = self.shape.name(volume);
        self.inspect(&format!("/networks/{name}")).await
    }

    fn write(&self, run: &Run) -> Outcome<()> {
        self.journal.write_run(run).map_err(journal_error)
    }

    /// Make the desktop and wait until it answers. After a failure the same
    /// request may be repeated, or the desktop released.
    pub async fn provision(&self, request: &Request) -> Outcome<Provisioned> {
        let _turn = self.turn(&request.allocation).await;
        let mut run = self.claim(request)?;
        self.ensure_image().await?;
        let subnet = self.ensure_network(&run.volume).await?;
        self.join_gateway(&run.volume, subnet).await?;
        self.open_disk(&run).await?;
        self.ensure_container(&mut run, subnet).await?;
        self.wait_until_ready(&run, subnet).await?;
        self.verify(&mut run, subnet).await
    }

    /// Bind the member's disk to this desktop. Recorded before anything is
    /// made, so whatever a crash leaves behind can be found.
    fn claim(&self, request: &Request) -> Outcome<Run> {
        let _claiming = self.claiming.lock();
        if let Some(run) = self
            .journal
            .run(&request.allocation)
            .map_err(journal_error)?
        {
            if run.released.is_some() || run.ended_at_ms.is_some() {
                return Err(fail("desktop_already_released", &request.allocation));
            }
            if run.owner != request.owner || run.keep_disk != request.keep_disk {
                return Err(fail("desktop_request_changed", &request.allocation));
            }
            return Ok(run);
        }
        let disk = match self.journal.disk(&request.owner).map_err(journal_error)? {
            Some(disk) if disk.doomed => {
                return Err(fail("desktop_disk_being_deleted", &disk.volume));
            }
            Some(disk) => {
                if let Some(holder) = self.journal.holder(&disk.volume).map_err(journal_error)? {
                    return Err(fail("desktop_disk_in_use", holder.allocation));
                }
                disk
            }
            None => {
                let disk = Disk {
                    volume: random_hex::<16>(),
                    owner: request.owner.clone(),
                    made: false,
                    doomed: false,
                };
                self.journal.write_disk(&disk).map_err(journal_error)?;
                disk
            }
        };
        let run = new_run(request, disk.volume);
        self.write(&run)?;
        Ok(run)
    }

    async fn ensure_image(&self) -> Outcome<()> {
        let image = &self.shape.image;
        let path = format!("/images/{image}/json");
        if self.inspect(&path).await?.is_some() {
            return Ok(());
        }
        let (repository, digest) = image.split_once('@').unwrap_or((image, ""));
        tracing::info!(%image, "pulling the desktop image");
        let pull = format!("/images/create?fromImage={repository}&tag={digest}");
        let (status, value) = self.docker("POST", &pull, None).await?;
        // A pull that fails half-way has already answered 200.
        if self.inspect(&path).await?.is_none() {
            return Err(refused("desktop_image_unavailable", image, status, &value));
        }
        Ok(())
    }

    async fn ensure_network(&self, volume: &str) -> Outcome<DesktopSubnet> {
        let networks = self.shape.subnets();
        // Ids are random, so desktops rarely start from the same network.
        let start = u32::from_str_radix(&volume[..8], 16).unwrap_or(0) % networks;
        for attempt in 0..networks.min(MAX_SUBNET_TRIES) {
            if let Some(network) = self.network(volume).await? {
                let ours = self
                    .shape
                    .owned(network.get("Labels").and_then(Value::as_object))
                    == Some(volume);
                return ours
                    .then(|| self.shape.subnet_in(&network))
                    .flatten()
                    .ok_or_else(|| fail("desktop_network_foreign", self.shape.name(volume)));
            }
            let Some(subnet) = self.shape.subnet((start + attempt) % networks) else {
                break;
            };
            let body = self.shape.network_body(volume, subnet);
            match self.docker("POST", "/networks/create", Some(body)).await? {
                (201, _) => return Ok(subnet),
                (_, answer) if text(&answer, "/message").contains("overlap") => {}
                (status, answer) => {
                    return Err(refused(
                        "desktop_network_refused",
                        &subnet.cidr(),
                        status,
                        &answer,
                    ))
                }
            }
        }
        Err(fail(
            "desktop_networks_exhausted",
            "every network tried is taken",
        ))
    }

    /// Put the gateway on the desktop's network. A gateway that was replaced
    /// has left every network, so this is repeated before each connection.
    async fn join_gateway(&self, volume: &str, subnet: DesktopSubnet) -> Outcome<()> {
        if self.gateway_joined(volume, subnet).await? {
            return Ok(());
        }
        let name = self.shape.name(volume);
        // The place may be held by the endpoint of a gateway that is gone.
        self.leave_gateway(volume).await?;
        let (status, answer) = self
            .docker(
                "POST",
                &format!("/networks/{name}/connect"),
                Some(self.shape.gateway_connect_body(&self.gateway, subnet)),
            )
            .await?;
        if self.gateway_joined(volume, subnet).await? {
            Ok(())
        } else {
            Err(refused(
                "desktop_gateway_unavailable",
                &name,
                status,
                &answer,
            ))
        }
    }

    async fn gateway_joined(&self, volume: &str, subnet: DesktopSubnet) -> Outcome<bool> {
        let network = self
            .network(volume)
            .await?
            .ok_or_else(|| fail("desktop_network_missing", volume))?;
        let at = subnet.gateway().to_string();
        let joined = members(&network)
            .any(|(name, address)| name == self.gateway && address.split('/').next() == Some(&*at));
        Ok(joined)
    }

    /// The answer says nothing useful: a container that is not there is
    /// refused like one that may not leave.
    async fn leave_gateway(&self, volume: &str) -> Outcome<()> {
        let name = self.shape.name(volume);
        self.docker(
            "POST",
            &format!("/networks/{name}/disconnect"),
            Some(self.shape.gateway_disconnect_body(&self.gateway)),
        )
        .await
        .map(|_| ())
    }

    /// One operation on a volume: its status, or the service's refusal.
    async fn volume(&self, op: &str, volume: &str) -> Outcome<Result<Value, String>> {
        let answer = self
            .port
            .volumes(json!({ "op": op, "volume": volume }))
            .await
            .map_err(|e| fail("desktop_volumes_unavailable", e))?;
        if answer["ok"] == true && text(&answer, "/volume/volume") == volume {
            return Ok(Ok(answer["volume"].clone()));
        }
        Ok(Err(text(&answer, "/error").to_string()))
    }

    async fn open_disk(&self, run: &Run) -> Outcome<()> {
        let mut disk = self
            .journal
            .disk(&run.owner)
            .map_err(journal_error)?
            .filter(|disk| disk.volume == run.volume)
            .ok_or_else(|| fail("desktop_disk_missing", &run.volume))?;
        let unavailable = |code: String| fail("desktop_disk_unavailable", code);
        let mut status = match self.volume("status", &run.volume).await? {
            Ok(status) => status,
            Err(code) if code == "volume_not_found" && disk.made => {
                return Err(fail("desktop_disk_missing", &run.volume))
            }
            Err(code) if code == "volume_not_found" => self
                .volume("create", &run.volume)
                .await?
                .map_err(unavailable)?,
            Err(code) => return Err(unavailable(code)),
        };
        if !disk.made {
            disk.made = true;
            self.journal.write_disk(&disk).map_err(journal_error)?;
        }
        if text(&status, "/state") != "open" {
            status = self
                .volume("open", &run.volume)
                .await?
                .map_err(unavailable)?;
        }
        // The container names this path. Anywhere else, the two services were
        // configured apart.
        if text(&status, "/state") != "open"
            || text(&status, "/mountPath") != self.shape.home_source(&run.volume)
        {
            return Err(fail("desktop_disk_unavailable", status));
        }
        Ok(())
    }

    async fn ensure_container(&self, run: &mut Run, subnet: DesktopSubnet) -> Outcome<()> {
        if let Some(found) = self.container(&run.volume).await? {
            if condition(Some(&found)) == Condition::Running
                && run.container.as_deref() == Some(text(&found, "/Id"))
            {
                return Ok(());
            }
            // Left by an attempt that never became ready.
            self.remove_container(&run.volume).await?;
        }
        let name = self.shape.name(&run.volume);
        let body = self.shape.container_body(&DesktopRequest {
            desktop: run.volume.clone(),
            subnet,
            token: random_hex::<32>(),
        });
        let (status, answer) = self
            .docker(
                "POST",
                &format!("/containers/create?name={name}"),
                Some(body),
            )
            .await?;
        if status != 201 || text(&answer, "/Id").is_empty() {
            return Err(refused("desktop_not_created", &name, status, &answer));
        }
        run.container = Some(text(&answer, "/Id").to_string());
        self.write(run)?;
        match self
            .docker("POST", &format!("/containers/{name}/start"), None)
            .await?
        {
            (204 | 304, _) => Ok(()),
            (status, answer) => Err(refused("desktop_not_started", &name, status, &answer)),
        }
    }

    async fn wait_until_ready(&self, run: &Run, subnet: DesktopSubnet) -> Outcome<()> {
        let deadline = tokio::time::Instant::now() + self.timing.ready;
        loop {
            let container = self.container(&run.volume).await?;
            if condition(container.as_ref()) != Condition::Running {
                let state = container.map_or(Value::Null, |c| c["State"].clone());
                return Err(fail("desktop_stopped_early", state));
            }
            let token = container.as_ref().and_then(DesktopShape::token_in);
            let token = token.ok_or_else(|| fail("desktop_entity_mismatch", "no token"))?;
            if self.port.healthy(subnet.desktop(), token).await {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(fail("desktop_not_ready", "its server does not answer"));
            }
            tokio::time::sleep(self.timing.poll).await;
        }
    }

    /// Look at the finished desktop, instead of trusting what was asked for.
    async fn verify(&self, run: &mut Run, subnet: DesktopSubnet) -> Outcome<Provisioned> {
        let mismatch = |what: &str| fail("desktop_entity_mismatch", what);
        let container = self
            .container(&run.volume)
            .await?
            .ok_or_else(|| mismatch("the container is gone"))?;
        let id = text(&container, "/Id");
        let labels = container
            .pointer("/Config/Labels")
            .and_then(Value::as_object);
        if condition(Some(&container)) != Condition::Running
            || run.container.as_deref() != Some(id)
            || self.shape.owned(labels) != Some(&*run.volume)
        {
            return Err(mismatch("another container"));
        }
        if text(&container, "/Config/Image") != self.shape.image {
            return Err(mismatch("another image"));
        }
        if text(&container, "/HostConfig/Runtime") != RUNTIME {
            return Err(mismatch("another runtime"));
        }
        let network = self
            .network(&run.volume)
            .await?
            .ok_or_else(|| mismatch("the network is gone"))?;
        let name = self.shape.name(&run.volume);
        if network["Internal"] != true
            || text(
                &network,
                "/Options/com.docker.network.bridge.gateway_mode_ipv4",
            ) != "isolated"
            || !members(&network).all(|(member, _)| member == name || member == self.gateway)
        {
            return Err(mismatch("the network is not isolated"));
        }
        let started_at_ms =
            time_ms(&container, "/State/StartedAt").ok_or_else(|| mismatch("no start time"))?;
        run.started_at_ms = Some(started_at_ms);
        self.write(run)?;
        Ok(Provisioned {
            container: id.to_string(),
            image_digest: self
                .shape
                .image
                .split_once('@')
                .map_or("", |(_, digest)| digest)
                .to_string(),
            address: subnet.desktop(),
            started_at_ms,
        })
    }

    fn existing(&self, allocation: &str) -> Outcome<Run> {
        self.journal
            .run(allocation)
            .map_err(journal_error)?
            .ok_or_else(|| fail("desktop_not_found", allocation))
    }

    /// `None` for a desktop that never began, or that was released.
    pub fn progress(&self, allocation: &str) -> Outcome<Option<Progress>> {
        let run = self.journal.run(allocation).map_err(journal_error)?;
        Ok(run.filter(|run| run.released.is_none()).map(|run| Progress {
            started_at_ms: run.started_at_ms,
            paused_at_ms: run.paused_at_ms,
            paused_ms: run.paused_ms,
        }))
    }

    pub async fn allowed_domains(&self) -> Outcome<AllowedDomains> {
        self.domains(json!({ "op": "domains" })).await
    }

    /// Replace the allowed domains. `revision` is the one the caller saw: a
    /// change made since then is not overwritten.
    pub async fn allow_domains(
        &self,
        revision: u64,
        domains: &[String],
    ) -> Outcome<AllowedDomains> {
        let next = revision.saturating_add(1);
        let set = json!({ "op": "set_domains", "revision": next, "domains": domains });
        self.domains(set).await
    }

    async fn domains(&self, request: Value) -> Outcome<AllowedDomains> {
        let unavailable = |e: String| fail("desktop_domains_unavailable", e);
        let answer = self.port.gateway(request).await.map_err(unavailable)?;
        if answer["ok"] == true {
            return serde_json::from_value(answer).map_err(|e| unavailable(e.to_string()));
        }
        Err(match text(&answer, "/error") {
            "domains_invalid" => fail("desktop_domains_invalid", "not a list of domains"),
            "domains_revision_stale" => fail("desktop_domains_changed", "changed meanwhile"),
            other => unavailable(other.to_string()),
        })
    }

    pub async fn observe(&self, allocation: &str) -> Outcome<Condition> {
        let run = self.existing(allocation)?;
        if run.released.is_some() {
            // The name may belong to the member's next desktop by now.
            return Ok(Condition::Missing);
        }
        Ok(condition(self.container(&run.volume).await?.as_ref()))
    }

    /// Stop everything in the desktop. Whatever is returned was seen after the
    /// request, and is never [`Condition::Running`].
    pub async fn freeze(&self, allocation: &str) -> Outcome<Condition> {
        let _turn = self.turn(allocation).await;
        let mut run = self.existing(allocation)?;
        if run.released.is_some() {
            return Ok(Condition::Missing);
        }
        let mut seen = condition(self.container(&run.volume).await?.as_ref());
        if seen == Condition::Running {
            let path = format!("/containers/{}/pause", self.shape.name(&run.volume));
            let (status, answer) = self.docker("POST", &path, None).await?;
            seen = condition(self.container(&run.volume).await?.as_ref());
            if seen == Condition::Running {
                return Err(refused("desktop_not_frozen", allocation, status, &answer));
            }
        }
        if seen == Condition::Frozen && run.paused_at_ms.is_none() {
            run.paused_at_ms = Some(now_ms());
            self.write(&run)?;
        }
        Ok(seen)
    }

    /// Let a frozen desktop go on. Like [`Self::freeze`], it returns what was
    /// seen afterwards. [`Condition::Stopped`] and [`Condition::Missing`] mean
    /// its programs are gone, as after a restart of the Host: only a release
    /// is left for it then.
    pub async fn resume(&self, allocation: &str) -> Outcome<Condition> {
        let _turn = self.turn(allocation).await;
        let mut run = self.existing(allocation)?;
        if run.released.is_some() || run.ended_at_ms.is_some() {
            return Ok(Condition::Missing);
        }
        let mut seen = condition(self.container(&run.volume).await?.as_ref());
        if seen == Condition::Stopped || seen == Condition::Missing {
            return Ok(seen);
        }
        let frozen = run.clone();
        if let Some(at) = run.paused_at_ms.take() {
            // Written before it runs again. After a crash the member may be
            // shown as having used a little more, never less.
            run.paused_ms += (now_ms() - at).max(0);
            self.write(&run)?;
        }
        if seen == Condition::Frozen {
            let path = format!("/containers/{}/unpause", self.shape.name(&run.volume));
            let (status, answer) = self.docker("POST", &path, None).await?;
            seen = condition(self.container(&run.volume).await?.as_ref());
            if seen == Condition::Frozen {
                self.write(&frozen)?;
                return Err(refused("desktop_not_resumed", allocation, status, &answer));
            }
        }
        Ok(seen)
    }

    /// Connect to a port of a running desktop. Also returns the secret its
    /// server expects.
    pub async fn connect(
        &self,
        allocation: &str,
        port: u16,
    ) -> Outcome<(Box<dyn GuestStream>, String)> {
        let (run, subnet) = {
            // Not beside a release, which takes the gateway off the network.
            let _turn = self.turn(allocation).await;
            let run = self.existing(allocation)?;
            if run.released.is_some() || run.ended_at_ms.is_some() {
                return Err(fail("desktop_not_running", allocation));
            }
            let subnet = self
                .network(&run.volume)
                .await?
                .and_then(|network| self.shape.subnet_in(&network))
                .ok_or_else(|| fail("desktop_network_missing", &run.volume))?;
            self.join_gateway(&run.volume, subnet).await?;
            (run, subnet)
        };
        let container = self.container(&run.volume).await?;
        if condition(container.as_ref()) != Condition::Running {
            return Err(fail("desktop_not_running", allocation));
        }
        let token = container
            .as_ref()
            .and_then(DesktopShape::token_in)
            .ok_or_else(|| fail("desktop_entity_mismatch", "no token"))?
            .to_string();
        let stream = self
            .port
            .connect(subnet.desktop(), port)
            .await
            .map_err(|e| fail("desktop_unreachable", e))?;
        Ok((stream, token))
    }

    /// Remove the desktop and account for it. An error means something is, or
    /// may be, left: the same call takes up from there.
    pub async fn release(&self, request: &Request) -> Outcome<Released> {
        let _turn = self.turn(&request.allocation).await;
        let mut run = match self
            .journal
            .run(&request.allocation)
            .map_err(journal_error)?
        {
            Some(run) => run,
            // Given up before the first step, so there is nothing to remove.
            // The record keeps a late attempt from starting it after all.
            None => {
                let mut run = new_run(request, random_hex::<16>());
                return self.settle(&mut run, DiskOutcome::NeverMade, 0);
            }
        };
        if let Some(released) = run.released {
            return Ok(released);
        }
        if let Some(container) = self.container(&run.volume).await? {
            if run.started_at_ms.is_none() {
                run.started_at_ms = time_ms(&container, "/State/StartedAt");
            }
            let finished = (condition(Some(&container)) == Condition::Stopped)
                .then(|| time_ms(&container, "/State/FinishedAt"))
                .flatten();
            self.remove_container(&run.volume).await?;
            run.ended_at_ms
                .get_or_insert(finished.unwrap_or_else(now_ms));
        }
        run.ended_at_ms.get_or_insert_with(now_ms);
        self.write(&run)?;
        self.remove_network(&run.volume).await?;
        let (outcome, size) = self.put_disk_away(&run).await?;
        if outcome != DiskOutcome::Closed {
            // Before the desktop counts as released: a record of a disk that
            // is gone would keep the member from ever getting another.
            self.journal
                .forget_disk(&run.owner)
                .map_err(journal_error)?;
        }
        self.settle(&mut run, outcome, size)
    }

    fn settle(&self, run: &mut Run, disk: DiskOutcome, disk_mib: u64) -> Outcome<Released> {
        let ended = run.ended_at_ms.unwrap_or(run.begun_at_ms);
        // One that never ran used nothing, however long it took to give up.
        let started = run.started_at_ms.unwrap_or(ended).min(ended);
        let paused = run.paused_ms + run.paused_at_ms.map_or(0, |at| (ended - at).max(0));
        let released = Released {
            receipt: random_hex::<16>(),
            cpu_millis: self.shape.cpu_millis,
            memory_mib: self.shape.memory_mib,
            disk_mib,
            started_at_ms: started,
            ended_at_ms: ended,
            paused_ms: paused.min(ended - started),
            disk,
        };
        run.ended_at_ms = Some(ended);
        run.released = Some(released.clone());
        self.write(run)?;
        Ok(released)
    }

    async fn remove_container(&self, volume: &str) -> Outcome<()> {
        let name = self.shape.name(volume);
        if condition(self.container(volume).await?.as_ref()) == Condition::Frozen {
            // gVisor does not reliably kill a paused container. Without the
            // gateway it can reach nobody in the moment it runs again.
            self.leave_gateway(volume).await?;
            self.docker("POST", &format!("/containers/{name}/unpause"), None)
                .await?;
        }
        let deadline = tokio::time::Instant::now() + self.timing.removal;
        loop {
            let (status, answer) = self
                .docker("DELETE", &format!("/containers/{name}?force=1"), None)
                .await?;
            if self.container(volume).await?.is_none() {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(refused("desktop_not_removed", &name, status, &answer));
            }
            tokio::time::sleep(self.timing.poll).await;
        }
    }

    async fn remove_network(&self, volume: &str) -> Outcome<()> {
        if self.network(volume).await?.is_none() {
            return Ok(());
        }
        self.leave_gateway(volume).await?;
        let name = self.shape.name(volume);
        let (status, answer) = self
            .docker("DELETE", &format!("/networks/{name}"), None)
            .await?;
        if self.network(volume).await?.is_some() {
            return Err(refused(
                "desktop_network_not_removed",
                &name,
                status,
                &answer,
            ));
        }
        Ok(())
    }

    async fn put_disk_away(&self, run: &Run) -> Outcome<(DiskOutcome, u64)> {
        let made = self
            .journal
            .disk(&run.owner)
            .map_err(journal_error)?
            .is_some_and(|disk| disk.volume == run.volume && disk.made);
        self.close_disk(&run.volume, made, run.keep_disk).await
    }

    /// Every disk on this Host, also while no desktop uses it.
    pub fn disks(&self) -> Outcome<Vec<Disk>> {
        self.journal.disks().map_err(journal_error)
    }

    /// Destroy a member's disk and every file on it. Recorded first, so from
    /// then on nothing opens it, and after an error the same call finishes it.
    pub async fn discard_disk(&self, owner: &DiskOwner) -> Outcome<()> {
        let disk = {
            let _claiming = self.claiming.lock();
            let Some(mut disk) = self.journal.disk(owner).map_err(journal_error)? else {
                return Ok(());
            };
            if let Some(holder) = self.journal.holder(&disk.volume).map_err(journal_error)? {
                return Err(fail("desktop_disk_in_use", holder.allocation));
            }
            if !disk.doomed {
                disk.doomed = true;
                self.journal.write_disk(&disk).map_err(journal_error)?;
            }
            disk
        };
        let _turn = self.turn(&disk.volume).await;
        // Another call may have finished meanwhile, and the member may have a
        // new disk since.
        let current = self.journal.disk(owner).map_err(journal_error)?;
        if current.is_none_or(|current| current.volume != disk.volume) {
            return Ok(());
        }
        self.close_disk(&disk.volume, disk.made, false).await?;
        self.journal.forget_disk(owner).map_err(journal_error)
    }

    async fn close_disk(
        &self,
        volume: &str,
        made: bool,
        keep: bool,
    ) -> Outcome<(DiskOutcome, u64)> {
        match self.volume("status", volume).await? {
            Ok(_) => {}
            Err(code) if code == "volume_not_found" && !made => {
                return Ok((DiskOutcome::NeverMade, 0))
            }
            Err(code) => return Err(fail("desktop_disk_missing", code)),
        }
        // Closing a closed volume succeeds, and so does destroying a destroyed
        // one; the state in the answer is what counts.
        let steps: &[&str] = if keep {
            &["close"]
        } else {
            &["close", "destroy"]
        };
        let mut refusal = String::new();
        for step in steps {
            if let Err(code) = self.volume(step, volume).await? {
                refusal = code;
            }
        }
        let status = self
            .volume("status", volume)
            .await?
            .map_err(|code| fail("desktop_disk_missing", code))?;
        let size = status["sizeMib"].as_u64().unwrap_or(0);
        match text(&status, "/state") {
            "closed" if keep => Ok((DiskOutcome::Closed, size)),
            "destroyed" => Ok((DiskOutcome::Destroyed, size)),
            state => Err(fail(
                "desktop_disk_not_put_away",
                format!("{volume} is {state} {refusal}"),
            )),
        }
    }
}

fn new_run(request: &Request, volume: String) -> Run {
    Run {
        allocation: request.allocation.clone(),
        owner: request.owner.clone(),
        volume,
        keep_disk: request.keep_disk,
        begun_at_ms: now_ms(),
        container: None,
        started_at_ms: None,
        paused_at_ms: None,
        paused_ms: 0,
        ended_at_ms: None,
        released: None,
    }
}

/// The running containers of a network: name and address.
fn members(network: &Value) -> impl Iterator<Item = (&str, &str)> {
    network
        .get("Containers")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|members| members.values())
        .map(|member| (text(member, "/Name"), text(member, "/IPv4Address")))
}

fn refused(code: &'static str, what: &str, status: u16, answer: &Value) -> Failure {
    fail(
        code,
        format!(
            "{what}: Docker answered {status} {}",
            text(answer, "/message")
        ),
    )
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
