//! An in-memory remote provider for the driver's tests (ADR-0221).
//!
//! It answers exactly the commands the remote preparation branch sends —
//! `probe`, `health`, `bridge-service`, `connect-agent`, `renew-agent`,
//! `signal-agent` and the git commands under `init-agent` — and records every
//! provision, exec and removal so a test can assert what the driver asked for.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use async_trait::async_trait;
use cognia_environment::spec::{EgressTier, IsolationTier};
use cognia_external_agent::container_backend::{
    ContainerApi, ContainerExitState, OwnedContainer, OwnedVolume, RegistryAuth, RunnerEvent,
    RunnerExecSpec, RunnerRunError, RunnerSpec, RunningRunner, RuntimeContainerState,
    SandboxDockerApi, UsageSample, VolumeRemoval,
};
use cognia_external_agent::sandbox_routing_backend::SandboxSpawnError;
use parking_lot::Mutex;
use tokio::sync::mpsc;

use super::{ProvisionRequest, RemoteProvisioner};

/// A live exec the test can drive by pushing events into it. Its stdin
/// receiver is held only so the driver's writes are accepted, as a live
/// exec's would be.
pub(crate) struct FakeExec {
    pub events: mpsc::UnboundedSender<RunnerEvent>,
    _stdin: Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
}

/// A scripted git result: stdout and exit code.
#[derive(Clone)]
pub(crate) struct GitAnswer {
    pub stdout: String,
    pub code: i64,
}

pub(crate) type FakeInstance = (BTreeMap<String, String>, bool);

pub(crate) struct FakeRemote {
    pub kind: &'static str,
    pub tiers: Mutex<Result<Vec<IsolationTier>, SandboxSpawnError>>,
    pub enforces_allowlist: bool,
    pub delegated: Vec<String>,
    pub provision_error: Mutex<Option<SandboxSpawnError>>,
    /// A failing provision still creates its instance first (a Kubernetes
    /// Pod whose removal the node never confirmed).
    pub provision_leaves_instance: Mutex<bool>,
    /// How many instances the account holds at once, whichever Host asks
    /// (ADR-0269 §6); a provision past it is refused as the provider being
    /// full.
    pub quota: Mutex<Option<usize>>,
    /// Whether `start_runtime` works (E2B resumes; a Kubernetes pod cannot).
    pub restartable: bool,
    pub inspect_error: Mutex<Option<String>>,
    pub max_concurrent_prepares: Option<u8>,
    pub prewarm_secs: Mutex<Option<u64>>,
    pub prewarm_max_pods: Mutex<u8>,
    pub standby_latency: std::time::Duration,
    pub delay_standby: Mutex<bool>,
    pub delay_verification: Mutex<bool>,
    pub max_hot_idle: Mutex<Option<u32>>,
    pub active_connections: Mutex<u64>,
    pub pause_gate: Mutex<Option<Arc<tokio::sync::Notify>>>,
    /// Delay one provider listing after its snapshot has been taken.
    pub list_gate: Mutex<Option<Arc<tokio::sync::Notify>>>,
    /// What the provider declares it can preserve (E2B: pause and memory).
    pub snapshot: Mutex<crate::runtime::SnapshotCapabilities>,
    pub probe: Mutex<(Vec<u8>, i64)>,
    /// Answers by git subcommand (`clone`, `status`, `rev-parse`, `push`, …).
    /// `rev-parse` answers are consumed in order, the last one repeating.
    pub git: Mutex<HashMap<String, Vec<GitAnswer>>>,
    pub provisions: Mutex<Vec<ProvisionRequest>>,
    pub released: Mutex<Vec<String>>,
    pub release_health: Option<(bool, bool)>,
    pub execs: Mutex<Vec<RunnerExecSpec>>,
    pub removed: Mutex<Vec<String>>,
    /// How many more removals the provider refuses (a provider API that is
    /// down or rate-limiting).
    pub remove_failures: Mutex<u32>,
    /// Instance name → its labels and whether it is running.
    pub instances: Mutex<BTreeMap<String, FakeInstance>>,
    pub sessions: Mutex<HashMap<String, Arc<FakeExec>>>,
    pub bridges: Mutex<Vec<Arc<FakeExec>>>,
    /// How an instance ended, as its provider reports it (ADR-0269 C8).
    pub exit_states: Mutex<HashMap<String, ContainerExitState>>,
    /// What an instance's usage reads while it runs.
    pub usage: Mutex<HashMap<String, UsageSample>>,
    counter: Mutex<u64>,
}

impl FakeRemote {
    pub fn new(kind: &'static str) -> Arc<Self> {
        Arc::new(Self {
            kind,
            tiers: Mutex::new(Ok(vec![IsolationTier::Vm])),
            enforces_allowlist: true,
            delegated: Vec::new(),
            provision_error: Mutex::new(None),
            provision_leaves_instance: Mutex::new(false),
            quota: Mutex::new(None),
            restartable: true,
            inspect_error: Mutex::new(None),
            max_concurrent_prepares: None,
            prewarm_secs: Mutex::new(None),
            prewarm_max_pods: Mutex::new(1),
            standby_latency: std::time::Duration::ZERO,
            delay_standby: Mutex::new(false),
            delay_verification: Mutex::new(false),
            max_hot_idle: Mutex::new(None),
            active_connections: Mutex::new(0),
            pause_gate: Mutex::new(None),
            list_gate: Mutex::new(None),
            snapshot: Mutex::new(crate::runtime::SnapshotCapabilities {
                pause_resume: kind == "e2b",
                memory_resume: kind == "e2b",
                ..Default::default()
            }),
            probe: Mutex::new((Vec::new(), 0)),
            git: Mutex::new(HashMap::from([
                (
                    "rev-parse".to_string(),
                    vec![GitAnswer {
                        stdout: "a".repeat(40),
                        code: 0,
                    }],
                ),
                (
                    "status".to_string(),
                    vec![GitAnswer {
                        stdout: String::new(),
                        code: 0,
                    }],
                ),
            ])),
            provisions: Mutex::new(Vec::new()),
            released: Mutex::new(Vec::new()),
            release_health: None,
            execs: Mutex::new(Vec::new()),
            removed: Mutex::new(Vec::new()),
            remove_failures: Mutex::new(0),
            instances: Mutex::new(BTreeMap::new()),
            sessions: Mutex::new(HashMap::new()),
            bridges: Mutex::new(Vec::new()),
            exit_states: Mutex::new(HashMap::new()),
            usage: Mutex::new(HashMap::new()),
            counter: Mutex::new(0),
        })
    }

    pub fn with(kind: &'static str, configure: impl FnOnce(&mut FakeRemote)) -> Arc<Self> {
        let mut fake = Arc::try_unwrap(Self::new(kind)).ok().expect("fresh fake");
        configure(&mut fake);
        Arc::new(fake)
    }

    pub fn answer_git(&self, subcommand: &str, answers: Vec<GitAnswer>) {
        self.git.lock().insert(subcommand.to_string(), answers);
    }

    /// Every git subcommand the driver ran, in order.
    pub fn git_calls(&self) -> Vec<Vec<String>> {
        self.execs
            .lock()
            .iter()
            .filter_map(|exec| {
                let at = exec.command.iter().position(|arg| arg == "--")?;
                exec.command[at + 1]
                    .ends_with("/git")
                    .then(|| exec.command[at + 1..].to_vec())
            })
            .collect()
    }

    /// The sandboxd action of every exec, in order (`git` for git commands).
    pub fn actions(&self) -> Vec<String> {
        self.execs
            .lock()
            .iter()
            .map(|exec| match exec.command.get(1).map(String::as_str) {
                Some("init-agent") => "git".to_string(),
                Some(action) => action.to_string(),
                None => String::new(),
            })
            .collect()
    }

    fn git_answer(&self, args: &[String]) -> GitAnswer {
        // Skip `git -c k=v …` and `-C dir` to find the subcommand.
        let mut index = 1;
        while index < args.len() {
            match args[index].as_str() {
                "-c" | "-C" => index += 2,
                _ => break,
            }
        }
        let subcommand = args.get(index).cloned().unwrap_or_default();
        let mut git = self.git.lock();
        match git.get_mut(&subcommand) {
            Some(answers) if answers.len() > 1 => answers.remove(0),
            Some(answers) if answers.len() == 1 => answers[0].clone(),
            _ => GitAnswer {
                stdout: String::new(),
                code: 0,
            },
        }
    }
}

fn finished(stdout: Vec<u8>, code: i64) -> RunningRunner {
    let (events, receiver) = mpsc::unbounded_channel();
    let (stdin, _) = mpsc::unbounded_channel::<Vec<u8>>();
    if !stdout.is_empty() {
        let _ = events.send(RunnerEvent::Stdout(stdout));
    }
    let _ = events.send(RunnerEvent::Exited { code: Some(code) });
    RunningRunner {
        container_id: String::new(),
        events: receiver.into(),
        stdin: stdin.into(),
    }
}

#[async_trait]
impl RemoteProvisioner for FakeRemote {
    fn kind(&self) -> &'static str {
        self.kind
    }
    fn max_concurrent_prepares(&self) -> Option<u8> {
        self.max_concurrent_prepares
    }
    fn prewarm_secs(&self) -> Option<u64> {
        *self.prewarm_secs.lock()
    }
    fn prewarm_max_pods(&self) -> u8 {
        *self.prewarm_max_pods.lock()
    }
    fn max_hot_idle(&self) -> Option<u32> {
        *self.max_hot_idle.lock()
    }
    async fn pause_idle(
        &self,
        id: &str,
        labels: &BTreeMap<String, String>,
        _remaining: std::time::Duration,
        _idle_left: std::time::Duration,
    ) -> Result<bool, String> {
        let gate = self.pause_gate.lock().take();
        if let Some(gate) = gate {
            gate.notified().await;
        }
        if !self
            .instances
            .lock()
            .get(id)
            .is_some_and(|(actual, _)| actual == labels)
        {
            return Err("instance changed".into());
        }
        self.stop_runtime(id).await.map(|()| true)
    }
    fn snapshot_capabilities(&self) -> crate::runtime::SnapshotCapabilities {
        *self.snapshot.lock()
    }
    async fn tiers(&self) -> Result<Vec<IsolationTier>, SandboxSpawnError> {
        self.tiers.lock().clone()
    }
    fn egress_enforced(&self, tier: EgressTier) -> bool {
        !matches!(tier, EgressTier::Allowlist) || self.enforces_allowlist
    }
    fn may_receive_registry_credentials(&self, registry: &str) -> bool {
        self.delegated.iter().any(|allowed| allowed == registry)
    }
    async fn provision_standby(
        &self,
        request: &ProvisionRequest,
        interrupted: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Result<(String, String), SandboxSpawnError> {
        let id = self.provision(request).await?;
        if !self.standby_latency.is_zero() {
            tokio::time::sleep(self.standby_latency).await;
        }
        if *self.delay_standby.lock() {
            if let Some(cancel) = interrupted {
                let _ = cancel.await;
                self.remove(&id).await.unwrap();
                return Err(SandboxSpawnError::refused(
                    "sandbox_prewarm_interrupted",
                    "standby interrupted",
                ));
            }
            tokio::time::sleep(std::time::Duration::from_secs(180)).await;
        }
        Ok((id.clone(), id))
    }
    async fn standby_ready(
        &self,
        id: &str,
        uid: &str,
        request: &ProvisionRequest,
    ) -> Result<bool, String> {
        if *self.delay_verification.lock() {
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        }
        Ok(id == uid
            && self
                .instances
                .lock()
                .get(id)
                .is_some_and(|(labels, running)| *running && labels == &request.labels))
    }
    async fn discard_standby(
        &self,
        id: &str,
        _uid: Option<&str>,
        _request: &ProvisionRequest,
    ) -> Result<(), String> {
        self.remove(id).await
    }
    async fn provision(&self, request: &ProvisionRequest) -> Result<String, SandboxSpawnError> {
        self.provisions.lock().push(request.clone());
        let error = self.provision_error.lock().clone();
        if error.is_some() && !*self.provision_leaves_instance.lock() {
            return Err(error.expect("checked"));
        }
        if let Some(quota) = *self.quota.lock() {
            if self.instances.lock().len() >= quota {
                return Err(SandboxSpawnError::fault(
                    "sandbox_provider_capacity",
                    format!("quota exceeded: {quota} instances"),
                ));
            }
        }
        let id = {
            let mut counter = self.counter.lock();
            *counter += 1;
            format!("instance-{}", *counter)
        };
        self.instances
            .lock()
            .insert(id.clone(), (request.labels.clone(), true));
        match error {
            Some(error) => Err(error),
            None => Ok(id),
        }
    }
    async fn release_supervisor(
        &self,
        instance: &str,
        _request: &ProvisionRequest,
    ) -> Result<(), SandboxSpawnError> {
        self.released.lock().push(instance.to_string());
        Ok(())
    }

    async fn release_and_probe(
        &self,
        instance: &str,
        request: &ProvisionRequest,
    ) -> Result<Option<serde_json::Value>, SandboxSpawnError> {
        self.release_supervisor(instance, request).await?;
        Ok(self.release_health.map(|(ready, matches)| {
            let key = if matches {
                request.labels["cognia.runtime-key"].as_str()
            } else {
                "unrelated"
            };
            serde_json::json!({ "ready": ready, "runtimeKey": key })
        }))
    }
}

#[async_trait]
impl ContainerApi for FakeRemote {
    async fn run(&self, _spec: RunnerSpec) -> Result<RunningRunner, RunnerRunError> {
        Err(RunnerRunError::Other(
            "remote providers provision instances; they do not run containers".into(),
        ))
    }
    async fn pull_image(&self, _image: &str, _auth: Option<RegistryAuth>) -> Result<(), String> {
        Err("a remote provider pulls while provisioning".into())
    }
    async fn kill(&self, id: &str) -> Result<(), String> {
        self.remove(id).await
    }
    async fn remove(&self, id: &str) -> Result<(), String> {
        {
            let mut failures = self.remove_failures.lock();
            if *failures > 0 {
                *failures -= 1;
                return Err("the provider refused the deletion".into());
            }
        }
        if self.instances.lock().remove(id).is_some() {
            self.removed.lock().push(id.to_string());
        }
        Ok(())
    }
    async fn labels(&self, id: &str) -> Result<Option<BTreeMap<String, String>>, String> {
        Ok(self.instances.lock().get(id).map(|(labels, _)| labels.clone()))
    }
    async fn list_owned(&self) -> Result<Vec<OwnedContainer>, String> {
        let owned = self
            .instances
            .lock()
            .iter()
            .map(|(id, (labels, _))| OwnedContainer {
                id: id.clone(),
                labels: labels.clone(),
            })
            .collect();
        let gate = self.list_gate.lock().take();
        if let Some(gate) = gate {
            gate.notified().await;
        }
        Ok(owned)
    }
}

#[async_trait]
impl SandboxDockerApi for FakeRemote {
    async fn inspect_runtime(&self, id: &str) -> Result<Option<RuntimeContainerState>, String> {
        if let Some(error) = self.inspect_error.lock().clone() {
            return Err(error);
        }
        Ok(self
            .instances
            .lock()
            .get(id)
            .map(|(labels, running)| RuntimeContainerState {
                running: *running,
                labels: labels.clone(),
                network_mode: None,
                network_attachments: Default::default(),
                // A remote provider sizes its own disk; no Docker StorageOpt here.
                storage_limited: false,
            }))
    }
    async fn start_runtime(&self, id: &str) -> Result<(), String> {
        if !self.restartable {
            return Err("this provider cannot restart an instance".into());
        }
        match self.instances.lock().get_mut(id) {
            Some((_, running)) => {
                *running = true;
                Ok(())
            }
            None => Err("instance missing".into()),
        }
    }
    async fn stop_runtime(&self, id: &str) -> Result<(), String> {
        if let Some((_, running)) = self.instances.lock().get_mut(id) {
            *running = false;
        }
        Ok(())
    }
    /// A provider answers for an instance while it exists.
    async fn exit_state(&self, id: &str) -> Result<Option<ContainerExitState>, String> {
        if !self.instances.lock().contains_key(id) {
            return Ok(None);
        }
        Ok(Some(
            self.exit_states.lock().get(id).cloned().unwrap_or_default(),
        ))
    }
    async fn usage_sample(&self, id: &str) -> Result<Option<UsageSample>, String> {
        if !self.instances.lock().contains_key(id) {
            return Ok(None);
        }
        Ok(Some(self.usage.lock().get(id).cloned().unwrap_or_default()))
    }
    async fn exec_runtime(&self, spec: RunnerExecSpec) -> Result<RunningRunner, String> {
        if !self.instances.lock().contains_key(&spec.container_id) {
            return Err(format!("no instance {}", spec.container_id));
        }
        self.execs.lock().push(spec.clone());
        let action = spec.command.get(1).cloned().unwrap_or_default();
        let session = spec
            .command
            .windows(2)
            .find(|pair| pair[0] == "--session")
            .map(|pair| pair[1].clone());
        let mut running = match action.as_str() {
            "probe" => {
                let (stdout, code) = self.probe.lock().clone();
                finished(stdout, code)
            }
            "health" => {
                let labels = self
                    .instances
                    .lock()
                    .get(&spec.container_id)
                    .map(|(labels, _)| labels.clone())
                    .unwrap_or_default();
                let ready = self.released.lock().contains(&spec.container_id);
                finished(
                    serde_json::to_vec(&serde_json::json!({
                        "ready": ready,
                        "activeConnections": *self.active_connections.lock(),
                        "runtimeKey": labels.get("cognia.runtime-key"),
                    }))
                    .unwrap(),
                    0,
                )
            }
            "renew-agent" | "publish-gateway-ready" | "delete-gateway-task" => {
                finished(Vec::new(), 0)
            }
            "signal-agent" => {
                if let Some(session) = session.and_then(|id| self.sessions.lock().remove(&id)) {
                    let _ = session.events.send(RunnerEvent::Exited { code: Some(143) });
                }
                finished(Vec::new(), 0)
            }
            "init-agent" => {
                let at = spec.command.iter().position(|arg| arg == "--").unwrap_or(0);
                let answer = self.git_answer(&spec.command[at + 1..]);
                finished(answer.stdout.into_bytes(), answer.code)
            }
            "bridge-service" | "connect-agent" => {
                let (events, receiver) = mpsc::unbounded_channel();
                let (stdin, stdin_receiver) = mpsc::unbounded_channel();
                if action == "bridge-service" {
                    let port = spec
                        .command
                        .windows(2)
                        .find(|pair| pair[0] == "--listen-port")
                        .and_then(|pair| pair[1].parse::<u16>().ok())
                        .unwrap_or(34567)
                        .to_be_bytes();
                    let _ = events.send(RunnerEvent::Stdout(vec![
                        1, 0, 0, 0, 0, 0, 0, 0, 2, port[0], port[1],
                    ]));
                }
                let exec = Arc::new(FakeExec {
                    events,
                    _stdin: Mutex::new(Some(stdin_receiver)),
                });
                match session {
                    Some(session) if action == "connect-agent" => {
                        self.sessions.lock().insert(session, exec);
                    }
                    _ => self.bridges.lock().push(exec),
                }
                RunningRunner {
                    container_id: String::new(),
                    events: receiver.into(),
                    stdin: stdin.into(),
                }
            }
            other => return Err(format!("unscripted remote action {other}")),
        };
        running.container_id = spec.container_id;
        Ok(running)
    }
    async fn runtimes(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    async fn ensure_volume(
        &self,
        _name: &str,
        _labels: &BTreeMap<String, String>,
    ) -> Result<(), String> {
        Err("a remote provider has no named volumes".into())
    }
    async fn list_owned_volumes(&self) -> Result<Vec<OwnedVolume>, String> {
        Ok(Vec::new())
    }
    async fn remove_volume(&self, _name: &str) -> Result<VolumeRemoval, String> {
        Ok(VolumeRemoval::Gone)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(args: &[&str]) -> Vec<String> {
        std::iter::once("/cognia/common/bin/git")
            .chain(args.iter().copied())
            .map(str::to_string)
            .collect()
    }

    /// The driver's tests script git by subcommand; a misread subcommand
    /// would let a test pass on answers meant for another step.
    #[test]
    fn git_answers_follow_the_subcommand_past_global_options() {
        let fake = FakeRemote::new("fake");
        fake.answer_git(
            "rev-parse",
            vec![
                GitAnswer {
                    stdout: "first".into(),
                    code: 0,
                },
                GitAnswer {
                    stdout: "last".into(),
                    code: 0,
                },
            ],
        );
        fake.answer_git(
            "push",
            vec![GitAnswer {
                stdout: String::new(),
                code: 1,
            }],
        );
        let rev_parse = git(&["-c", "core.hooksPath=/dev/null", "-C", "/workspace", "rev-parse", "HEAD"]);
        assert_eq!(fake.git_answer(&rev_parse).stdout, "first");
        assert_eq!(fake.git_answer(&rev_parse).stdout, "last");
        assert_eq!(fake.git_answer(&rev_parse).stdout, "last", "the last answer repeats");
        assert_eq!(fake.git_answer(&git(&["push", "origin"])).code, 1);
        assert_eq!(fake.git_answer(&git(&["fetch"])).code, 0, "unscripted git succeeds");
    }
}
