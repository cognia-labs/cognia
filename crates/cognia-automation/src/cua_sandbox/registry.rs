//! Registry of cua desktop sandboxes (ADR-0020 remote-target). Keyed by
//! sandbox connection id.
//!
//! A connection name discovers a candidate. A separate private receipt
//! binds the native account, Docker daemon, immutable ID and generation.
//! Every attachment rechecks the guest against that receipt.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use super::desktop_session::{self, AgentLooks, AgentView, DesktopPreemption, Look, RemoteDesktop};
use tokio::sync::{Mutex, OwnedMutexGuard};

use super::hardening::{
    enforce_cua_client_local_only, verify_a12_container_integrity, A12ExpectedContainer,
    A12ObservedContainer,
};
use super::lifecycle::{
    docker_exec, docker_health, docker_inspect, docker_pause, docker_read_file, docker_remove,
    docker_start, docker_stop, docker_unpause, resolve_port, ContainerPolicy, ContainerState,
    ExecOutcome,
};
use super::remote_client::CuaRemoteClient;
use crate::automation::types::{Action, ActionOutput, AutomationError, Result};

const MAX_DOCKER_CONTAINER_NAME_LEN: usize = 63;
const CONTAINER_NAME_PREFIX: &str = "cua-";

type DesktopConnections = HashMap<String, (Arc<Mutex<RemoteDesktop>>, Arc<DesktopPreemption>)>;

static MANAGED_SERVICE: once_cell::sync::Lazy<
    parking_lot::RwLock<Option<std::sync::Weak<super::managed::ManagedDesktopService>>>,
> = once_cell::sync::Lazy::new(|| parking_lot::RwLock::new(None));

/// The installed Host service owns managed clients and control, across all
/// renderer registry instances. A weak reference cannot keep shutdown alive.
pub fn install_managed_agent_service(service: Option<&Arc<super::managed::ManagedDesktopService>>) {
    *MANAGED_SERVICE.write() = service.map(Arc::downgrade);
}

/// The installed service is process-wide, so the tests that need one take turns.
#[cfg(test)]
pub(crate) async fn install_for_test(
    service: &Arc<super::managed::ManagedDesktopService>,
) -> impl Drop {
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    struct Installed(#[allow(dead_code)] tokio::sync::MutexGuard<'static, ()>);
    impl Drop for Installed {
        fn drop(&mut self) {
            install_managed_agent_service(None);
        }
    }
    let turn = TURN.lock().await;
    install_managed_agent_service(Some(service));
    Installed(turn)
}

fn managed_service() -> Result<Arc<super::managed::ManagedDesktopService>> {
    MANAGED_SERVICE
        .read()
        .as_ref()
        .and_then(std::sync::Weak::upgrade)
        .ok_or_else(|| backend_err("managed_desktop_host_unavailable"))
}

fn managed_target(id: &str) -> Result<(&str, u64)> {
    let (desktop, generation) = id
        .strip_prefix("managed:")
        .and_then(|s| s.rsplit_once(':'))
        .ok_or_else(|| backend_err("managed_desktop_invalid_target"))?;
    if desktop.is_empty() || desktop.contains(':') {
        return Err(backend_err("managed_desktop_invalid_target"));
    }
    let generation = generation
        .parse::<u64>()
        .ok()
        .filter(|g| *g > 0)
        .ok_or_else(|| backend_err("managed_desktop_invalid_target"))?;
    Ok((desktop, generation))
}

/// What a lifecycle call did, so the renderer can record the resulting state
/// without a second round-trip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPlacement {
    pub container_id: String,
    /// A mapped host port exists only for a running, explicitly networked desktop.
    pub port: u16,
}

#[derive(Default, Clone)]
pub struct CuaSandboxRegistry {
    pub(crate) lume: Arc<Mutex<HashMap<String, Arc<super::lume::service::Service>>>>,
    pub(crate) lume_principal: Arc<parking_lot::RwLock<Option<super::lume::NativePrincipal>>>,
    /// Live driver connections only. Rebuildable at any time from Docker.
    clients: Arc<Mutex<HashMap<String, Arc<CuaRemoteClient>>>>,
    #[cfg(test)]
    test_clients: Arc<Mutex<HashMap<String, Arc<CuaRemoteClient>>>>,
    desktops: Arc<Mutex<DesktopConnections>>,
    // Restored by inspecting the local connection directory on main-window
    // startup. This is only a candidate list; admission and Docker state are
    // both checked again before a target can appear.
    native_candidates: Arc<parking_lot::RwLock<std::collections::BTreeSet<String>>>,
    /// Selkies session tables (ADR-0234), one writer per connection.
    pub(crate) streams: super::stream::StreamSlots,
    pub(crate) stream_backend: super::stream::StreamBackendHandle,
    /// What agents were shown of managed desktops, the last used one at the end.
    managed_looks: Arc<Mutex<Vec<(String, Arc<Mutex<AgentLooks>>)>>>,
}

/// Each keeps screenshots. An agent that comes back to an older one looks again.
const MAX_MANAGED_LOOKS: usize = 4;

fn backend_err(msg: impl Into<String>) -> AutomationError {
    AutomationError::BackendError {
        message: msg.into(),
    }
}

/// Docker can publish its port before Xvfb and the authenticated server are
/// ready. Only read-only readiness attempts are retried, under one deadline.
async fn connect_desktop_ready(
    host: &str,
    port: u16,
    token: &str,
    timeout: Duration,
) -> Result<Arc<CuaRemoteClient>> {
    tokio::time::timeout(timeout, async {
        loop {
            match CuaRemoteClient::connect(host, port, token).await {
                Ok(client) => match super::desktop_session::capture(&client).await {
                    Ok(_) => return Ok(client),
                    Err(error @ AutomationError::PermissionDenied { .. }) => return Err(error),
                    Err(_) => {},
                },
                Err(error @ AutomationError::PermissionDenied { .. }) => return Err(error),
                Err(_) => {},
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }).await.map_err(|_| backend_err(format!(
        "sandbox desktop was not ready within {} seconds; check the secured desktop server and display startup",
        timeout.as_secs()
    )))?
}

/// Docker's networkless namespace cannot publish a port. Forward only the
/// driver's authenticated WebSocket over an unprivileged, bounded exec pipe.
/// Stop accepting connections immediately after the authentication challenge
/// and capture. Dropping either socket terminates the corresponding child.
async fn connect_offline(
    id: &str,
    token: &str,
    timeout: Duration,
) -> Result<(Arc<CuaRemoteClient>, u16)> {
    use std::process::Stdio;
    const FORWARD: &str = r#"import os,select,socket
with socket.create_connection(("127.0.0.1",8000),timeout=3) as s:
 s.settimeout(None)
 while True:
  readable,_,_=select.select([0,s],[],[])
  if 0 in readable:
   data=os.read(0,65536)
   if not data: break
   s.sendall(data)
  if s in readable:
   data=s.recv(65536)
   if not data: break
   while data: data=data[os.write(1,data):]
"#;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| backend_err("cua_loopback_unavailable"))?;
    let port = listener
        .local_addr()
        .map_err(|_| backend_err("cua_loopback_unavailable"))?
        .port();
    let connecting = connect_desktop_ready("127.0.0.1", port, token, timeout);
    tokio::pin!(connecting);
    let slots = Arc::new(tokio::sync::Semaphore::new(4));
    loop {
        tokio::select! {
            result = &mut connecting => return Ok((result?, 0)),
            accepted = listener.accept() => {
                let (socket, _) = accepted.map_err(|_| backend_err("cua_loopback_unavailable"))?;
                let Ok(permit) = slots.clone().try_acquire_owned() else { continue };
                let mut child = tokio::process::Command::from(cognia_core::process_probe::background_command("docker"))
                    .args(["exec", "-i", "--user", super::lifecycle::DEFAULT_EXEC_USER,
                           "--env", "COGNIA_CUA_AUTH_TOKEN=", "--env", "COGNIA_SELKIES_MASTER_TOKEN=",
                           id, "/usr/local/bin/python3", "-I", "-c", FORWARD])
                    .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true)
                    .spawn().map_err(|_| backend_err("cua_loopback_exec_failed"))?;
                tokio::spawn(async move {
                    let _permit = permit;
                    let (mut read, mut write) = socket.into_split();
                    let (Some(mut input), Some(mut output)) = (child.stdin.take(), child.stdout.take()) else { return };
                    tokio::select! {
                        _ = tokio::io::copy(&mut read, &mut input) => {}
                        _ = tokio::io::copy(&mut output, &mut write) => {}
                        _ = tokio::time::sleep(Duration::from_secs(super::hardening::DEFAULT_CUA_MAX_DURATION_SECS)) => {}
                    }
                    let _ = child.kill().await;
                });
            }
        }
    }
}

impl CuaSandboxRegistry {
    fn local_principal(&self) -> Result<super::lume::NativePrincipal> {
        self.lume_principal
            .read()
            .clone()
            .filter(|principal| {
                !principal.local_account_id.is_empty()
                    && !principal.revoked.load(std::sync::atomic::Ordering::SeqCst)
            })
            .ok_or_else(|| backend_err("cua_account_locked"))
    }

    /// Name lookup only discovers candidates. Every operation from here on
    /// targets the receipt's immutable ID, including stop and removal.
    async fn attest(
        &self,
        connection: &str,
        state: &ContainerState,
        requested: Option<(&str, &ContainerPolicy)>,
    ) -> Result<()> {
        let principal = self.local_principal()?;
        let receipt = super::admission::Receipt::load(connection, &principal.local_account_id)?;
        if receipt.expected.container_id != state.id
            || requested
                .is_some_and(|(image, policy)| image != receipt.image || *policy != receipt.policy)
        {
            return Err(backend_err("cua_owner_receipt_mismatch"));
        }
        if state.exec_user.as_deref() != Some(super::lifecycle::DEFAULT_EXEC_USER) {
            return Err(backend_err("cua_exec_user_changed"));
        }
        let doc = super::lifecycle::inspect_document(&state.id).await?;
        receipt.verify(&super::lifecycle::daemon_id().await?, &doc)?;
        if principal.revoked.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(backend_err("cua_account_changed"));
        }
        Ok(())
    }

    async fn provision(
        &self,
        connection: &str,
        image: &str,
        policy: ContainerPolicy,
        name: String,
    ) -> Result<String> {
        let principal = self.local_principal()?;
        let receipt = super::admission::Receipt::new(
            &principal.local_account_id,
            super::lifecycle::daemon_id().await?,
            image.into(),
            policy,
        )?;
        let id = super::lifecycle::create_bound(connection, name, receipt).await?;
        if principal.revoked.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(backend_err("cua_account_changed"));
        }
        Ok(id)
    }

    async fn connect_bound(
        &self,
        connection: &str,
        state: &ContainerState,
        timeout: Duration,
    ) -> Result<(Arc<CuaRemoteClient>, u16)> {
        let principal = self.local_principal()?;
        self.attest(connection, state, None).await?;
        let id = &state.id;
        super::lifecycle::docker_probe_execution(id, state.exec_user.as_deref()).await?;
        let token = super::lifecycle::docker_auth_token(id).await?;
        let (client, port) = if state.network_mode == "none" {
            connect_offline(id, &token, timeout).await?
        } else {
            let port = resolve_port(id).await?;
            (
                connect_desktop_ready("127.0.0.1", port, &token, timeout).await?,
                port,
            )
        };
        self.attest(connection, state, None).await?;
        if principal.revoked.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(backend_err("cua_account_changed"));
        }
        self.clients
            .lock()
            .await
            .insert(connection.to_owned(), client.clone());
        self.stream_reset_on_connect(connection, id).await;
        Ok((client, port))
    }

    async fn bring_up(&self, connection: &str, id: String) -> Result<SandboxPlacement> {
        let state = docker_inspect(&id)
            .await?
            .ok_or_else(|| backend_err("sandbox disappeared during connection"))?;
        self.attest(connection, &state, None).await?;
        if state.paused {
            docker_unpause(&id).await?;
        } else if !state.running {
            docker_start(&id).await?;
        }
        let (_, state) = self.require_running(connection).await?;
        if state.id != id {
            return Err(backend_err("cua_owner_receipt_mismatch"));
        }
        let (_, port) = self
            .connect_bound(connection, &state, Duration::from_secs(60))
            .await?;
        Ok(SandboxPlacement {
            container_id: id,
            port,
        })
    }

    /// Original ids held by this registry. Never reverse Docker's lossy name
    /// normalization; inspect/admission at the frame provider filters live CUA.
    pub(crate) async fn native_connection_ids(&self) -> Vec<String> {
        let mut ids: std::collections::BTreeSet<_> =
            self.clients.lock().await.keys().cloned().collect();
        ids.extend(self.native_candidates.read().iter().cloned());
        ids.into_iter()
            .filter(|id| {
                !id.starts_with("managed:")
                    && !id.starts_with("lume:")
                    && !id.starts_with("lume-binding:")
            })
            .collect()
    }
    pub(crate) async fn managed_operation(
        &self,
        connection_id: &str,
        action: Action,
    ) -> Result<ActionOutput> {
        let (id, generation) = managed_target(connection_id)?;
        let (session, character) = crate::automation::cua_route::agent_identity();
        managed_service()?
            .agent_operation(id, generation, session, character, action)
            .await
    }

    /// The whole managed desktop, with what an action compares its target to.
    pub(super) async fn managed_look(&self, connection_id: &str) -> Result<Look> {
        let look = Action::Screenshot {
            opts: Default::default(),
        };
        match self.managed_operation(connection_id, look).await? {
            ActionOutput::Screenshot(shot) => desktop_session::decode(shot.bytes).await,
            _ => Err(backend_err("managed desktop result mismatch")),
        }
    }

    /// Where this agent's looks at a desktop are kept, if it may use it now.
    pub(crate) async fn agent_view(&self, connection_id: &str) -> Result<AgentView> {
        if !connection_id.starts_with("managed:") {
            return self
                .agent_guard(connection_id)
                .await
                .map(AgentView::Sandbox);
        }
        let (id, generation) = managed_target(connection_id)?;
        let (session, character) = crate::automation::cua_route::agent_identity();
        let admitted = managed_service()?
            .agent_epoch(id, generation, session, character)
            .await;
        let slot = {
            let mut kept = self.managed_looks.lock().await;
            let known = kept.iter().position(|(known, _)| known == connection_id);
            let entry = known.map(|at| kept.remove(at));
            if admitted.is_ok() {
                let entry = entry.unwrap_or_else(|| (connection_id.into(), Default::default()));
                if kept.len() >= MAX_MANAGED_LOOKS {
                    kept.remove(0);
                }
                kept.push(entry.clone());
                Some(entry.1)
            } else {
                None
            }
        };
        let epoch = admitted?;
        let mut looks = slot.expect("kept while admitted").lock_owned().await;
        // A person had the desktop, or the delegation was given anew.
        if looks.epoch != epoch {
            looks.forget();
            looks.epoch = epoch;
        }
        Ok(AgentView::Managed(looks))
    }
    #[cfg(test)]
    pub(crate) async fn insert_test_client(&self, id: &str, client: Arc<CuaRemoteClient>) {
        self.clients.lock().await.insert(id.into(), client.clone());
        self.test_clients.lock().await.insert(id.into(), client);
    }

    pub(crate) async fn desktop_slot(
        &self,
        connection_id: &str,
    ) -> (Arc<Mutex<RemoteDesktop>>, Arc<DesktopPreemption>) {
        if connection_id.starts_with("managed:") {
            // Managed ids are never registered as local/Docker/Lume slots.
            // Legacy slot callers receive a sealed, non-operational projection.
            let preempt = Arc::new(DesktopPreemption::default());
            preempt.pending.store(true, std::sync::atomic::Ordering::SeqCst);
            let mut desktop = RemoteDesktop::for_target(connection_id.into(), preempt.clone());
            desktop.begin_mutation();
            return (Arc::new(Mutex::new(desktop)), preempt);
        }
        let resolved_id = if let Some(lume) = self.existing_lume_service().await {
            lume.resolve_target(connection_id)
                .await
                .ok()
                .flatten()
                .map(|(reference, _, id)| format!("{id}:{}", reference.boot_epoch))
        } else {
            None
        };
        let connection_id = resolved_id.as_deref().unwrap_or(connection_id);
        self.desktops
            .lock()
            .await
            .entry(connection_id.to_owned())
            .or_insert_with(|| {
                if resolved_id.is_none() {
                    self.native_candidates
                        .write()
                        .insert(connection_id.to_owned());
                }
                let preempt = Arc::new(DesktopPreemption::default());
                let desktop = RemoteDesktop::for_target(connection_id.to_owned(), preempt.clone());
                (Arc::new(Mutex::new(desktop)), preempt)
            })
            .clone()
    }
    pub(crate) async fn desktop_guard(
        &self,
        connection_id: &str,
    ) -> OwnedMutexGuard<RemoteDesktop> {
        self.desktop_slot(connection_id).await.0.lock_owned().await
    }

    pub(crate) async fn agent_guard(
        &self,
        connection_id: &str,
    ) -> Result<OwnedMutexGuard<RemoteDesktop>> {
        if connection_id.starts_with("managed:") {
            return Err(backend_err("managed_desktop_delegation_required"));
        }
        let mut guard = self.desktop_guard(connection_id).await;
        guard.agent_epoch = guard
            .preempt
            .epoch
            .load(std::sync::atomic::Ordering::SeqCst);
        guard.require_agent()?;
        // A controller grant left behind by an expired lease is revoked and
        // confirmed before the agent may touch the desktop.
        self.stream_settle(connection_id, guard.current_fence())
            .await?;
        Ok(guard)
    }

    /// Verify all 8 ADR-0272 A12 container attributes before adopting or
    /// reconnecting to a local Docker CUA container.
    pub fn verify_a12_adoption(
        expected: &A12ExpectedContainer,
        observed: &A12ObservedContainer,
    ) -> Result<()> {
        verify_a12_container_integrity(expected, observed).map_err(|violations| {
            backend_err(format!(
                "a12_container_integrity_failed: {}",
                violations.join(", ")
            ))
        })
    }

    /// Provision the container without starting it. Adopts an existing
    /// container of the same name rather than failing on a name collision.
    pub async fn create(
        &self,
        connection_id: &str,
        image: &str,
        policy: ContainerPolicy,
    ) -> Result<SandboxPlacement> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = container_name_for_connection(connection_id)?;
        if let Some(state) = docker_inspect(&name).await? {
            if state.running {
                desktop.require_quiescent()?;
            } else {
                desktop.confirm_quiescence();
            }
            self.attest(connection_id, &state, Some((image, &policy)))
                .await?;
            let port = if state.running && state.network_mode != "none" {
                resolve_port(&state.id).await?
            } else {
                0
            };
            return Ok(SandboxPlacement {
                container_id: state.id,
                port,
            });
        }
        desktop.confirm_quiescence(); // Docker confirmed the old container is absent.
        let container_id = self.provision(connection_id, image, policy, name).await?;
        Ok(SandboxPlacement {
            container_id,
            port: 0,
        })
    }

    /// Bring the container to running and connect a driver client.
    ///
    /// Adopts whatever Docker already has: a paused container is unpaused, a
    /// stopped or merely created one is started, a running one is reused, and
    /// only a genuinely absent one is created.
    pub async fn start(
        &self,
        connection_id: &str,
        image: &str,
        policy: ContainerPolicy,
    ) -> Result<SandboxPlacement> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = container_name_for_connection(connection_id)?;
        let container_id = match docker_inspect(&name).await? {
            Some(state) => {
                if state.running {
                    desktop.require_quiescent()?;
                } else {
                    desktop.confirm_quiescence();
                }
                self.attest(connection_id, &state, Some((image, &policy)))
                    .await?;
                state.id
            }
            None => {
                desktop.confirm_quiescence();
                self.provision(connection_id, image, policy, name).await?
            }
        };
        self.bring_up(connection_id, container_id).await
    }

    /// Suspend the machine with `docker pause`, keeping memory resident so the
    /// desktop session survives. `docker stop` is not a suspend and is not used
    /// here. The driver client is dropped because its peer is frozen.
    pub async fn suspend(&self, connection_id: &str) -> Result<()> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = self.require_container(connection_id).await?;
        docker_pause(&name).await?;
        self.native_candidates.write().remove(connection_id);
        Ok(())
    }

    pub async fn resume(&self, connection_id: &str) -> Result<SandboxPlacement> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = self.require_container(connection_id).await?;
        let state = docker_inspect(&name)
            .await?
            .ok_or_else(|| backend_err(format!("sandbox '{connection_id}' no longer exists")))?;
        if state.running {
            desktop.require_quiescent()?;
        } else {
            desktop.confirm_quiescence();
        }
        self.bring_up(connection_id, state.id).await
    }

    /// Stop the container. It keeps existing, along with everything written
    /// inside it. Use `delete` to destroy it.
    pub async fn stop(&self, connection_id: &str) -> Result<()> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = container_name_for_connection(connection_id)?;
        // A container that is already gone is already stopped. Reporting that
        // as a failure would leave the user unable to settle the row.
        if let Some(state) = docker_inspect(&name).await? {
            self.attest(connection_id, &state, None).await?;
            if state.paused {
                docker_unpause(&state.id).await?;
            }
            docker_stop(&state.id).await?;
        }
        self.native_candidates.write().remove(connection_id);
        desktop.confirm_quiescence();
        Ok(())
    }

    /// Destroy the container and everything in it that is not on a bind mount.
    pub async fn delete(&self, connection_id: &str) -> Result<()> {
        require_unmanaged(connection_id)?;
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.invalidate();
        self.clients.lock().await.remove(connection_id);
        self.stream_forget(connection_id).await;
        let name = container_name_for_connection(connection_id)?;
        if let Some(state) = docker_inspect(&name).await? {
            self.attest(connection_id, &state, None).await?;
            docker_remove(&state.id).await?;
        }
        self.native_candidates.write().remove(connection_id);
        desktop.confirm_quiescence();
        Ok(())
    }

    /// Docker's own view of the container, or `None` when it does not exist.
    pub async fn inspect(&self, connection_id: &str) -> Result<Option<ContainerState>> {
        require_unmanaged(connection_id)?;
        let name = container_name_for_connection(connection_id)?;
        self.native_candidates
            .write()
            .insert(connection_id.to_owned());
        let state = docker_inspect(&name).await?;
        if let Some(state) = &state {
            if let Err(error) = self.attest(connection_id, state, None).await {
                self.native_candidates.write().remove(connection_id);
                return Err(error);
            }
        }
        if !state
            .as_ref()
            .is_some_and(|state| state.running && !state.paused)
        {
            self.native_candidates.write().remove(connection_id);
        }
        Ok(state)
    }

    /// Both workspace execution and GUI capture must answer. Cold driver
    /// reconnect also validates the execution supervisor and image contract.
    pub async fn health(&self, connection_id: &str) -> bool {
        if require_unmanaged(connection_id).is_err() {
            return false;
        }
        let desktop = self.desktop_guard(connection_id).await;
        if desktop.require_quiescent().is_err() {
            return false;
        }
        let Ok((name, _)) = self.require_running(connection_id).await else {
            return false;
        };
        if !docker_health(&name).await {
            return false;
        }
        match self.client(connection_id).await {
            Ok(client) => super::desktop_session::capture(&client).await.is_ok(),
            Err(_) => false,
        }
    }

    async fn managed_workspace(
        &self,
        connection_id: &str,
        request: super::managed::operations::GuestOperation,
    ) -> Result<super::managed::operations::GuestOperationResult> {
        let (id, generation) = managed_target(connection_id)?;
        let service = managed_service()?;
        let (session, character) = crate::automation::cua_route::agent_identity();
        service
            .agent_workspace_operation(id, generation, session, character, request)
            .await
            .map_err(|e| AutomationError::PermissionDenied { reason: e.code })
    }
    async fn managed_file(
        &self,
        connection_id: &str,
        path: &str,
        bytes: Option<Vec<u8>>,
        expected_hash: Option<String>,
    ) -> Result<super::file_transfer::SandboxFileDownload> {
        self.managed_file_bounded(connection_id, path, bytes, expected_hash, None)
            .await
    }
    async fn managed_file_bounded(
        &self,
        connection_id: &str,
        path: &str,
        bytes: Option<Vec<u8>>,
        expected_hash: Option<String>,
        max_bytes: Option<usize>,
    ) -> Result<super::file_transfer::SandboxFileDownload> {
        let (id, generation) = managed_target(connection_id)?;
        let service = managed_service()?;
        let (session, character) = crate::automation::cua_route::agent_identity();
        let result = match max_bytes {
            Some(limit) => {
                service
                    .agent_file_transfer_bounded(
                        id,
                        generation,
                        session,
                        character,
                        path,
                        bytes,
                        expected_hash,
                        Some(limit),
                    )
                    .await
            }
            None => {
                service
                    .agent_file_transfer(
                        id,
                        generation,
                        session,
                        character,
                        path,
                        bytes,
                        expected_hash,
                    )
                    .await
            }
        };
        result.map_err(|e| AutomationError::PermissionDenied { reason: e.code })
    }
    /// Binary agent write through the same WP8 identity and desktop guard.
    pub async fn write_file(
        &self,
        connection_id: &str,
        path: &str,
        bytes: &[u8],
        expected_hash: Option<&str>,
    ) -> Result<super::file_transfer::SandboxFileInfo> {
        if bytes.len() > super::file_transfer::MAX_TRANSFER_BYTES {
            return Err(backend_err("managed_desktop_operation_limit"));
        }
        let result = self
            .managed_file(
                connection_id,
                path,
                Some(bytes.to_vec()),
                expected_hash.map(str::to_owned),
            )
            .await?;
        Ok(super::file_transfer::SandboxFileInfo {
            path: result.path,
            size: result.size,
            sha256: result.sha256,
        })
    }

    /// Run one command inside the machine. Commands run under the exec user
    /// recorded on the container at create time — the entrypoint's supervisord
    /// must boot as root, so the user bound lives on this channel, and the
    /// container's own label is what carries it across app restarts.
    pub async fn exec(
        &self,
        connection_id: &str,
        argv: &[String],
        cwd: Option<&str>,
        env: &BTreeMap<String, String>,
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<ExecOutcome> {
        if connection_id.starts_with("managed:") {
            use super::managed::operations::GuestOperation;
            if !env.is_empty() || stdin.is_some() {
                return Err(backend_err("managed_desktop_exec_env_stdin_unsupported"));
            }
            if timeout > Duration::from_secs(60) {
                return Err(backend_err("managed_desktop_exec_timeout_limit"));
            }
            let started = std::time::Instant::now();
            let result = self
                .managed_workspace(
                    connection_id,
                    GuestOperation::Exec {
                        argv: argv.into(),
                        cwd: cwd.unwrap_or("/home/cua").into(),
                        timeout_ms: timeout.as_millis() as u64,
                    },
                )
                .await?;
            return managed_exec_outcome(result, started.elapsed());
        }
        require_unmanaged(connection_id)?;
        let mut desktop = self.agent_guard(connection_id).await?;
        desktop.looks.forget();
        let (name, state) = self.require_running(connection_id).await?;
        desktop
            .run_mutation(docker_exec(
                &name,
                argv,
                cwd,
                env,
                stdin,
                timeout,
                state.exec_user.as_deref(),
            ))
            .await
    }

    /// Read one file from inside the machine, under the same exec-user bound
    /// as `exec`.
    pub async fn read_file(
        &self,
        connection_id: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<String> {
        if connection_id.starts_with("managed:") {
            if max_bytes == 0 || max_bytes > super::file_transfer::MAX_TRANSFER_BYTES {
                return Err(backend_err("managed_desktop_operation_limit"));
            }
            let result = self
                .managed_file_bounded(connection_id, path, None, None, Some(max_bytes))
                .await?;
            let bytes = super::file_transfer::decode_bytes(&result.data_base64)?;
            if bytes.len() > max_bytes {
                return Err(backend_err("managed_desktop_file_limit"));
            }
            return String::from_utf8(bytes)
                .map_err(|_| backend_err("managed_desktop_file_not_utf8"));
        }
        require_unmanaged(connection_id)?;
        let desktop = self.desktop_guard(connection_id).await;
        desktop.require_quiescent()?;
        let (_, state) = self.require_running(connection_id).await?;
        docker_read_file(&state.id, path, max_bytes, state.exec_user.as_deref()).await
    }

    /// Command routing lives here so managed hashes and generation checks are
    /// exercised without enabling Tauri's command macro.
    pub async fn upload_file_with_hash(
        &self,
        connection_id: &str,
        expected_container_id: &str,
        token: &str,
        path: &str,
        data_base64: &str,
        expected_hash: Option<&str>,
    ) -> Result<super::file_transfer::SandboxFileInfo> {
        if connection_id.starts_with("managed:") {
            if expected_container_id != connection_id {
                return Err(backend_err("managed_desktop_stale_generation"));
            }
            return self
                .write_file(
                    connection_id,
                    path,
                    &super::file_transfer::decode_bytes(data_base64)?,
                    expected_hash,
                )
                .await;
        }
        if expected_hash.is_some() {
            return Err(backend_err("managed_desktop_invalid_target"));
        }
        self.upload_file(
            connection_id,
            expected_container_id,
            token,
            path,
            data_base64,
        )
        .await
    }

    pub async fn upload_file(
        &self,
        connection_id: &str,
        expected_container_id: &str,
        token: &str,
        path: &str,
        data_base64: &str,
    ) -> Result<super::file_transfer::SandboxFileInfo> {
        if connection_id.starts_with("managed:") {
            if expected_container_id != connection_id {
                return Err(backend_err("managed_desktop_stale_generation"));
            }
            return self
                .write_file(
                    connection_id,
                    path,
                    &super::file_transfer::decode_bytes(data_base64)?,
                    None,
                )
                .await;
        }
        require_unmanaged(connection_id)?;
        use super::file_transfer;
        file_transfer::validate_path(path)?;
        if expected_container_id.starts_with("lume:") {
            let principal = self
                .lume_principal
                .read()
                .clone()
                .ok_or_else(|| backend_err("lume_account_locked"))?;
            let service = self
                .existing_lume_service()
                .await
                .ok_or_else(|| backend_err("lume_account_locked"))?;
            let (reference, _, _) = service
                .resolve_target(connection_id)
                .await
                .map_err(backend_err)?
                .ok_or_else(|| backend_err("lume_resource_missing"))?;
            super::lume::validate_transfer_reference(expected_container_id, &reference)
                .map_err(backend_err)?;
            let bytes = file_transfer::decode_bytes(data_base64)?;
            let size = bytes.len() as u64;
            let sha256 = file_transfer::sha256(&bytes);
            let mut desktop = self.desktop_guard(connection_id).await;
            desktop.require_controller(token)?;
            let deadline = desktop
                .controller_expiry()
                .ok_or_else(|| backend_err("lume_control_expired"))?;
            let preempt = desktop.preempt.clone();
            let epoch = preempt.epoch.load(std::sync::atomic::Ordering::SeqCst);
            let native = service.send_fence(&reference, None);
            let admission = Arc::new(move || {
                !principal.revoked.load(std::sync::atomic::Ordering::SeqCst)
                    && native()
                    && preempt.epoch.load(std::sync::atomic::Ordering::SeqCst) == epoch
                    && crate::automation::commands::now_ms() < deadline
            });
            desktop
                .run_mutation(async {
                    service
                        .transfer_file(&reference, path, Some(bytes), admission)
                        .await
                        .map_err(backend_err)
                })
                .await?;
            return Ok(file_transfer::SandboxFileInfo {
                path: path.into(),
                size,
                sha256,
            });
        }
        file_transfer::validate_container_id(expected_container_id)?;
        let bytes = file_transfer::decode_bytes(data_base64)?;
        let size = bytes.len();
        let hash = file_transfer::sha256(&bytes);
        drop(bytes);
        let mut desktop = self.desktop_guard(connection_id).await;
        desktop.require_controller(token)?;
        let state = self
            .require_transfer_target(connection_id, expected_container_id)
            .await?;
        // Docker admission can outlive the lease; authorization must still be
        // current when the guest mutation is actually dispatched.
        desktop.require_controller(token)?;
        desktop.looks.forget();
        let reply = desktop
            .run_mutation(file_transfer::execute(
                &state.id,
                state.exec_user.as_deref(),
                path,
                Some(data_base64),
            ))
            .await?;
        // Known file errors are interpreted only after confirmed process cleanup.
        reply.upload(path, size, &hash)
    }

    pub async fn download_file(
        &self,
        connection_id: &str,
        expected_container_id: &str,
        path: &str,
    ) -> Result<super::file_transfer::SandboxFileDownload> {
        if connection_id.starts_with("managed:") {
            if expected_container_id != connection_id {
                return Err(backend_err("managed_desktop_stale_generation"));
            }
            return self.managed_file(connection_id, path, None, None).await;
        }
        require_unmanaged(connection_id)?;
        use super::file_transfer;
        file_transfer::validate_path(path)?;
        if expected_container_id.starts_with("lume:") {
            let principal = self
                .lume_principal
                .read()
                .clone()
                .ok_or_else(|| backend_err("lume_account_locked"))?;
            let service = self
                .existing_lume_service()
                .await
                .ok_or_else(|| backend_err("lume_account_locked"))?;
            let (reference, _, _) = service
                .resolve_target(connection_id)
                .await
                .map_err(backend_err)?
                .ok_or_else(|| backend_err("lume_resource_missing"))?;
            super::lume::validate_transfer_reference(expected_container_id, &reference)
                .map_err(backend_err)?;
            let desktop = self.desktop_guard(connection_id).await;
            desktop.require_quiescent()?;
            let native = service.send_fence(&reference, None);
            let admission = Arc::new(move || {
                !principal.revoked.load(std::sync::atomic::Ordering::SeqCst) && native()
            });
            let bytes = service
                .transfer_file(&reference, path, None, admission)
                .await
                .map_err(backend_err)?;
            use base64::Engine;
            return Ok(file_transfer::SandboxFileDownload {
                path: path.into(),
                size: bytes.len() as u64,
                sha256: file_transfer::sha256(&bytes),
                data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            });
        }
        file_transfer::validate_container_id(expected_container_id)?;
        let desktop = self.desktop_guard(connection_id).await;
        desktop.require_quiescent()?;
        let state = self
            .require_transfer_target(connection_id, expected_container_id)
            .await?;
        file_transfer::execute(&state.id, state.exec_user.as_deref(), path, None)
            .await?
            .download(path)
    }

    async fn require_transfer_target(
        &self,
        connection_id: &str,
        expected_id: &str,
    ) -> Result<ContainerState> {
        let (_, state) = self.require_running(connection_id).await?;
        verify_transfer_identity(expected_id, &state.id)?;
        // Attest and execute by immutable ID, so even an out-of-band Docker
        // replacement between these calls cannot retarget this operation.
        super::lifecycle::docker_attest_stored_image(&state.id).await?;
        Ok(state)
    }

    /// Resolve the driver client, reconnecting when the cache is cold.
    ///
    /// The cache is always cold right after an app restart, and the container
    /// it belongs to may well still be running. Refusing on a cache miss would
    /// make a perfectly healthy machine look dead.
    pub async fn client(&self, connection_id: &str) -> Result<Arc<CuaRemoteClient>> {
        require_unmanaged(connection_id)?;
        if connection_id.starts_with("managed:") {
            return Err(backend_err("managed_desktop_delegation_required"));
        }
        let principal = self.lume_principal.read().clone();
        if let Some(lume) = self.existing_lume_service().await {
            if let Some((reference, binding, _)) = lume
                .resolve_target(connection_id)
                .await
                .map_err(backend_err)?
            {
                let account_fence: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
                    principal.as_ref().is_some_and(|principal| {
                        !principal.revoked.load(std::sync::atomic::Ordering::SeqCst)
                    })
                });
                let key = format!("lume:{}:{}", connection_id, reference.boot_epoch);
                if let Some(client) = self
                    .clients
                    .lock()
                    .await
                    .get(&key)
                    .filter(|client| !client.is_closed())
                {
                    return Ok(client.fenced_preemptible(account_fence));
                }
                let client = lume
                    .desktop_client(reference, binding)
                    .await
                    .map_err(backend_err)?;
                self.clients.lock().await.insert(key, client.clone());
                return Ok(client.fenced_preemptible(account_fence));
            }
        }
        if connection_id.starts_with("lume-binding:") {
            return Err(backend_err("lume_binding_revoked"));
        }
        let services: Vec<_> = self.lume.lock().await.values().cloned().collect();
        for service in services {
            if service
                .resolve_target(connection_id)
                .await
                .map_err(backend_err)?
                .is_some()
            {
                return Err(backend_err("lume_account_locked"));
            }
        }
        #[cfg(test)]
        if let Some(client) = self.test_clients.lock().await.get(connection_id) {
            return Ok(client.clone());
        }
        let principal = self.local_principal()?;
        let (_, state) = self.require_running(connection_id).await?;
        let cached = self
            .clients
            .lock()
            .await
            .get(connection_id)
            .filter(|client| !client.is_closed())
            .cloned();
        let client = match cached {
            Some(client) => client,
            None => {
                self.connect_bound(connection_id, &state, Duration::from_secs(30))
                    .await?
                    .0
            }
        };
        Ok(client.fenced_preemptible(Arc::new(move || {
            !principal.revoked.load(std::sync::atomic::Ordering::SeqCst)
        })))
    }

    /// Drop every cached driver client at the application exit boundary.
    ///
    /// Containers are deliberately left running. A machine the user started is
    /// expected to still be there when the app comes back, and `start` adopts
    /// it rather than creating a second one.
    pub async fn disconnect_all(&self) {
        let services: Vec<_> = self.lume.lock().await.values().cloned().collect();
        for lume in services {
            lume.shutdown().await;
        }
        self.clients.lock().await.clear();
        self.native_candidates.write().clear();
        self.streams.lock().await.clear();
        let desktops: Vec<_> = self.desktops.lock().await.values().cloned().collect();
        for (desktop, _) in desktops {
            desktop.lock().await.invalidate();
        }
    }

    /// The container name for a connection that must already exist.
    async fn require_container(&self, connection_id: &str) -> Result<String> {
        require_unmanaged(connection_id)?;
        let name = container_name_for_connection(connection_id)?;
        let state = docker_inspect(&name).await?.ok_or_else(|| {
            backend_err(format!("sandbox '{connection_id}' has no container yet"))
        })?;
        self.attest(connection_id, &state, None).await?;
        Ok(state.id)
    }

    /// The container name and its inspected state for a connection that must
    /// be running right now. Callers need the state as well as the name: the
    /// exec-user bound is recorded on the container, not in this process.
    pub(crate) async fn require_running(
        &self,
        connection_id: &str,
    ) -> Result<(String, ContainerState)> {
        require_unmanaged(connection_id)?;
        let name = container_name_for_connection(connection_id)?;
        match docker_inspect(&name).await? {
            Some(state) if state.paused => Err(backend_err(format!(
                "sandbox '{connection_id}' is suspended. Resume it first."
            ))),
            Some(state) if state.running => {
                self.attest(connection_id, &state, None).await?;
                Ok((state.id.clone(), state))
            }
            Some(state) => Err(backend_err(format!(
                "sandbox '{connection_id}' is not running (docker reports '{}')",
                state.status
            ))),
            None => Err(backend_err(format!(
                "sandbox '{connection_id}' has no container"
            ))),
        }
    }
}

fn managed_exec_outcome(
    result: super::managed::operations::GuestOperationResult,
    elapsed: Duration,
) -> Result<ExecOutcome> {
    if let super::managed::operations::GuestOperationResult::Exec {
        output,
        truncated,
        timed_out,
        exit_code,
        signal,
    } = result
    {
        let mut stdout = String::from_utf8_lossy(&output).into_owned();
        let expanded = stdout.len() > super::managed::operations::TEXT_BYTES;
        if expanded {
            let mut end = super::managed::operations::TEXT_BYTES;
            while !stdout.is_char_boundary(end) {
                end -= 1;
            }
            stdout.truncate(end);
        }
        return Ok(ExecOutcome {
            exit_code: exit_code.unwrap_or_else(|| 128 + signal.unwrap_or(0)),
            stdout,
            stderr: String::new(),
            duration_ms: elapsed.as_millis() as u64,
            timed_out,
            stdout_truncated: truncated || expanded,
            stderr_truncated: false,
        });
    }
    Err(backend_err("managed_desktop_operation_protocol"))
}

fn verify_transfer_identity(expected: &str, actual: &str) -> Result<()> {
    if expected != actual {
        return Err(backend_err(
            "sandbox container was replaced; refresh its placement before transferring files",
        ));
    }
    Ok(())
}

/// Derive the stable Docker container name for a connection id. Determinism is
/// what makes adoption possible: the same connection always maps to the same
/// container, across restarts and across app versions.
fn require_unmanaged(connection_id: &str) -> Result<()> {
    let is_org_remote = cognia_core::deployment::deployment_mode()
        == cognia_core::deployment::DeploymentMode::MultiTenant;
    let is_managed = connection_id.starts_with("managed:");
    if is_managed {
        // Keep the canonical error code while routing through the unified A12/F12 client.local guard.
        let _ = enforce_cua_client_local_only(is_org_remote, true);
        return Err(backend_err("managed_desktop_delegation_required"));
    }
    enforce_cua_client_local_only(is_org_remote, false).map_err(backend_err)?;
    Ok(())
}

pub fn container_name_for_connection(connection_id: &str) -> Result<String> {
    require_unmanaged(connection_id)?;
    let mut suffix = String::new();
    let mut last_separator = false;
    for ch in connection_id.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            suffix.push(ch.to_ascii_lowercase());
            last_separator = false;
        } else if !last_separator && !suffix.is_empty() {
            suffix.push('-');
            last_separator = true;
        }
    }
    let mut suffix = suffix.trim_matches('-').to_string();
    if suffix.is_empty() {
        suffix = "sandbox".to_string();
    }

    let max_suffix_len = MAX_DOCKER_CONTAINER_NAME_LEN - CONTAINER_NAME_PREFIX.len();
    if suffix.len() > max_suffix_len {
        let hash = stable_hash_suffix(connection_id);
        let keep = max_suffix_len - 9;
        suffix = suffix.chars().take(keep).collect::<String>();
        suffix = suffix.trim_matches('-').to_string();
        suffix.push('-');
        suffix.push_str(&hash);
    }

    Ok(format!("{CONTAINER_NAME_PREFIX}{suffix}"))
}

fn stable_hash_suffix(value: &str) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:08x}", hash as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_exec_bounds_lossy_utf8_and_converts_signals_and_protocol_errors() {
        use super::super::managed::operations::{GuestOperationResult as Reply, TEXT_BYTES};
        let result = managed_exec_outcome(
            Reply::Exec {
                output: vec![255; TEXT_BYTES],
                truncated: false,
                timed_out: false,
                exit_code: None,
                signal: Some(9),
            },
            Duration::ZERO,
        )
        .unwrap();
        assert_eq!(result.exit_code, 137);
        assert!(result.stdout_truncated);
        assert_eq!(result.stdout.len(), TEXT_BYTES - TEXT_BYTES % 3);
        assert!(result.stdout.chars().all(|c| c == '\u{fffd}'));
        assert!(managed_exec_outcome(
            Reply::ClipboardGet {
                text: String::new()
            },
            Duration::ZERO
        )
        .unwrap_err()
        .to_string()
        .contains("managed_desktop_operation_protocol"));
    }
    #[tokio::test]
    async fn managed_limits_generation_and_upload_hash_routing_refuse_before_dispatch() {
        let registry = CuaSandboxRegistry::default();
        for size in [0, super::super::file_transfer::MAX_TRANSFER_BYTES + 1] {
            assert!(registry
                .read_file("managed:desktop:1", "/home/cua/a", size)
                .await
                .unwrap_err()
                .to_string()
                .contains("managed_desktop_operation_limit"));
        }
        assert!(registry
            .exec(
                "managed:desktop:1",
                &["true".into()],
                None,
                &BTreeMap::new(),
                None,
                Duration::from_secs(61)
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("managed_desktop_exec_timeout_limit"));
        assert!(registry
            .upload_file(
                "managed:desktop:1",
                "managed:desktop:2",
                "",
                "/home/cua/a",
                ""
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("managed_desktop_stale_generation"));
        assert!(registry
            .download_file("managed:desktop:1", "managed:desktop:2", "/home/cua/a")
            .await
            .unwrap_err()
            .to_string()
            .contains("managed_desktop_stale_generation"));
        assert!(registry
            .upload_file_with_hash(
                "managed:desktop:1",
                "managed:desktop:2",
                "",
                "/home/cua/a",
                "invalid",
                Some("hash")
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("managed_desktop_stale_generation"));
        assert!(registry
            .upload_file_with_hash("docker", "docker", "", "/home/cua/a", "", Some("hash"))
            .await
            .unwrap_err()
            .to_string()
            .contains("managed_desktop_invalid_target"));
    }
    #[tokio::test]
    async fn managed_reads_stop_at_max_bytes_and_hash_upload_uses_the_same_channel() {
        use super::super::managed::{
            operations::{GuestOperation as Op, GuestOperationResult as Reply, FILE_BYTES},
            service::control::workspace_test_fixture,
        };
        let lengths = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = lengths.clone();
        let (directory, service, row) =
            workspace_test_fixture(Arc::new(move |request, admission| {
                let lengths = observed.clone();
                Box::pin(async move {
                    admission()?;
                    match request {
                        Op::FileRead { path, length, .. } => {
                            lengths.lock().unwrap().push(length);
                            if path.ends_with("hashed") {
                                Ok(Reply::FileRead {
                                    chunk: b"x".to_vec(),
                                    eof: true,
                                })
                            } else {
                                Ok(Reply::FileRead {
                                    chunk: vec![
                                        if path.ends_with("binary") { 255 } else { b'x' };
                                        length
                                    ],
                                    eof: false,
                                })
                            }
                        }
                        Op::FileWrite { chunk, r#final, .. } => Ok(Reply::FileWrite {
                            bytes: chunk.len(),
                            r#final,
                        }),
                        _ => unreachable!(),
                    }
                })
            }))
            .await;
        let installed = install_for_test(&service).await;
        let id = format!("managed:{}:{}", row.id, row.generation);
        let registry = CuaSandboxRegistry::default();
        crate::automation::cua_route::with_agent_identity(Some("session".into()), None, async {
            assert_eq!(
                registry
                    .read_file(&id, "/home/cua/large", 1024)
                    .await
                    .unwrap()
                    .len(),
                1024
            );
            assert_eq!(*lengths.lock().unwrap(), vec![1024]);
            assert!(registry
                .read_file(&id, "/home/cua/binary", 1)
                .await
                .unwrap_err()
                .to_string()
                .contains("managed_desktop_file_not_utf8"));
            assert!(registry
                .read_file(&id, "/home/cua/large", FILE_BYTES)
                .await
                .unwrap_err()
                .to_string()
                .contains("managed_desktop_file_limit"));
            let wrong_hash = "0".repeat(64);
            assert!(registry
                .upload_file_with_hash(&id, &id, "", "/home/cua/hashed", "eA==", Some(&wrong_hash))
                .await
                .unwrap_err()
                .to_string()
                .contains("managed_desktop_file_changed"));
            let correct_hash = super::super::file_transfer::sha256(b"x");
            assert_eq!(
                registry
                    .upload_file_with_hash(
                        &id,
                        &id,
                        "",
                        "/home/cua/hashed",
                        "eA==",
                        Some(&correct_hash)
                    )
                    .await
                    .unwrap()
                    .size,
                1
            );
            // An empty write without a hash still uses the managed route.
            assert_eq!(
                registry
                    .upload_file_with_hash(&id, &id, "", "/home/cua/new", "", None)
                    .await
                    .unwrap()
                    .size,
                0
            );
        })
        .await;
        drop((installed, directory, service));
    }
    #[test]
    fn transfers_reject_a_replaced_container_identity() {
        assert!(verify_transfer_identity(&"a".repeat(64), &"b".repeat(64)).is_err());
        assert!(verify_transfer_identity(&"a".repeat(64), &"a".repeat(64)).is_ok());
    }

    #[tokio::test]
    async fn managed_prefix_never_resolves_a_docker_or_lume_client() {
        let registry = CuaSandboxRegistry::default();
        for id in ["managed:unknown:1", "managed:", "managed:unknown:0", "managed:unknown:bad"] {
            assert!(container_name_for_connection(id).is_err());
            assert!(registry.create(id, "image", ContainerPolicy::default()).await.is_err());
            assert!(registry.start(id, "image", ContainerPolicy::default()).await.is_err());
            assert!(registry.suspend(id).await.is_err());
            assert!(registry.resume(id).await.is_err());
            assert!(registry.stop(id).await.is_err());
            assert!(registry.delete(id).await.is_err());
            assert!(registry.inspect(id).await.is_err());
            assert!(!registry.health(id).await);
            assert!(registry.exec(id, &["true".into()], None, &BTreeMap::new(), None, Duration::from_secs(1)).await.is_err());
            assert!(registry.read_file(id, "/home/cua/file", 1).await.is_err());
            for expected in ["lume:test:1".to_owned(), "a".repeat(64)] {
                assert!(registry.upload_file(id, &expected, "token", "/home/cua/file", "AP8=").await.is_err());
                assert!(registry.download_file(id, &expected, "/home/cua/file").await.is_err());
            }
            assert!(registry.desktop_guard(id).await.require_agent().is_err());
            assert!(registry.require_container(id).await.is_err());
            assert!(registry.require_running(id).await.is_err());
            assert!(registry.client(id).await.is_err());
            assert!(registry.agent_guard(id).await.is_err());
            assert!(registry.managed_operation(id, crate::automation::types::Action::CursorPosition).await.is_err());
        }
        assert!(registry.clients.lock().await.is_empty());
        assert!(registry.desktops.lock().await.is_empty());
        assert!(managed_target("managed:desktop:1").is_ok());
    }

    #[tokio::test]
    async fn file_boundaries_reject_invalid_leases_and_quarantine_before_docker() {
        let registry = CuaSandboxRegistry::default();
        let id = "file-boundary-test";
        let expected = "a".repeat(64);
        let result = registry
            .upload_file(id, &expected, "wrong", "/home/cua/file", "AP8=")
            .await;
        assert!(result.unwrap_err().to_string().contains("control lease"));
        assert!(registry
            .upload_file(id, &expected, "wrong", "/home/cua/file", "!!!!")
            .await
            .unwrap_err()
            .to_string()
            .contains("base64"));
        let mut desktop = registry.desktop_guard(id).await;
        let failure: Result<()> = desktop
            .run_mutation(async { Err(backend_err("unconfirmed cleanup")) })
            .await;
        assert!(failure.is_err());
        drop(desktop);
        assert!(registry
            .download_file(id, &expected, "/home/cua/file")
            .await
            .unwrap_err()
            .to_string()
            .contains("cleanup is unconfirmed"));
        assert!(registry
            .read_file(id, "/home/cua/file", 100)
            .await
            .unwrap_err()
            .to_string()
            .contains("cleanup is unconfirmed"));
    }

    #[tokio::test]
    async fn existing_text_reads_and_binary_downloads_wait_for_the_desktop_lock() {
        let registry = CuaSandboxRegistry::default();
        let guard = registry.desktop_guard("locked-read").await;
        assert!(tokio::time::timeout(
            Duration::from_millis(10),
            registry.read_file("locked-read", "/file", 100)
        )
        .await
        .is_err());
        assert!(tokio::time::timeout(
            Duration::from_millis(10),
            registry.download_file("locked-read", &"a".repeat(64), "/file")
        )
        .await
        .is_err());
        drop(guard);
    }

    #[tokio::test]
    async fn inventory_keeps_original_ids_but_does_not_relist_retired_slots() {
        let registry = CuaSandboxRegistry::default();
        registry.desktop_slot("Former/VM").await;
        registry.native_candidates.write().remove("Former/VM");
        registry
            .native_candidates
            .write()
            .insert("Active/VM".into());
        assert_eq!(registry.native_connection_ids().await, ["Active/VM"]);
        assert!(registry.desktops.lock().await.contains_key("Former/VM"));
    }
    #[test]
    fn container_name_sanitizes_connection_id_for_docker() {
        assert_eq!(
            container_name_for_connection(" Team/Alpha\r\n../demo ").unwrap(),
            "cua-team-alpha-demo"
        );
    }

    #[test]
    fn container_name_uses_fallback_for_empty_sanitized_id() {
        assert_eq!(container_name_for_connection(" \r\n\t ").unwrap(), "cua-sandbox");
    }

    #[test]
    fn container_name_is_bounded_and_hashes_truncated_ids() {
        let first = format!("{}A", "a".repeat(100));
        let second = format!("{}B", "a".repeat(100));

        let first_name = container_name_for_connection(&first).unwrap();
        let second_name = container_name_for_connection(&second).unwrap();

        assert!(first_name.len() <= 63);
        assert!(second_name.len() <= 63);
        assert_ne!(first_name, second_name);
        assert!(first_name.starts_with("cua-"));
        assert!(second_name.starts_with("cua-"));
    }

    #[test]
    fn container_name_is_stable_across_calls() {
        // Adoption depends on this. If the name drifted, every restart would
        // orphan the previous container and create a second machine.
        let id = "3f2a1b0c-1111-2222-3333-444455556666";
        assert_eq!(
            container_name_for_connection(id).unwrap(),
            container_name_for_connection(id).unwrap()
        );
    }
    #[tokio::test]
    async fn readiness_retries_starting_server_until_authenticated_capture_is_available() {
        use super::super::remote_client::{accept_test_client, TestHandshake, TEST_AUTH_TOKEN};
        use base64::Engine as _;
        use futures_util::{SinkExt, StreamExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            // Port is published but startup has not installed the desktop app.
            let (starting, _) = listener.accept().await.unwrap();
            assert!(tokio_tungstenite::accept_hdr_async(
                starting,
                TestHandshake(|_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 _: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    Err(Box::new(tokio_tungstenite::tungstenite::http::Response::builder()
                        .status(503)
                        .body(None)
                        .unwrap()))
                })
            )
            .await
            .is_err());
            tokio::time::sleep(Duration::from_millis(25)).await;
            let mut ws = accept_test_client(&listener).await;
            let request = ws.next().await.unwrap().unwrap();
            assert!(request.to_text().unwrap().contains("screenshot"));
            let mut png = std::io::Cursor::new(Vec::new());
            xcap::image::RgbaImage::new(10, 8)
                .write_to(&mut png, xcap::image::ImageFormat::Png)
                .unwrap();
            let bytes = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
            ws.send(tokio_tungstenite::tungstenite::Message::Text(
                serde_json::json!({"image_data":bytes}).to_string().into(),
            ))
            .await
            .unwrap();
        });
        let result =
            connect_desktop_ready("127.0.0.1", port, TEST_AUTH_TOKEN, Duration::from_secs(2)).await;
        assert!(result.is_ok());
        drop(result);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn readiness_deadline_bounds_an_unresponsive_handshake() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let started = std::time::Instant::now();
        let result = connect_desktop_ready(
            "127.0.0.1",
            listener.local_addr().unwrap().port(),
            super::super::remote_client::TEST_AUTH_TOKEN,
            Duration::from_millis(40),
        )
        .await;
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn readiness_never_retries_an_unauthenticated_desktop() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(socket).await.unwrap();
        });
        let result = connect_desktop_ready(
            "127.0.0.1",
            port,
            super::super::remote_client::TEST_AUTH_TOKEN,
            Duration::from_secs(5),
        )
        .await;
        assert!(matches!(
            result,
            Err(AutomationError::PermissionDenied { .. })
        ));
        server.await.unwrap();
    }
    #[tokio::test]
    async fn managed_exec_explicitly_refuses_env_and_stdin_without_falling_back() {
        let registry = CuaSandboxRegistry::default();
        for (env, stdin) in [
            (BTreeMap::from([("CI".into(), "1".into())]), None),
            (BTreeMap::new(), Some("content")),
        ] {
            let error = registry
                .exec(
                    "managed:desktop:1",
                    &["id".into()],
                    None,
                    &env,
                    stdin,
                    Duration::from_secs(1),
                )
                .await
                .unwrap_err();
            assert!(error
                .to_string()
                .contains("managed_desktop_exec_env_stdin_unsupported"));
        }
    }
}
