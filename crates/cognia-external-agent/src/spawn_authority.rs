//! Server-owned origin context; it never crosses the caller's spawn payload.
use std::future::Future;

/// Identity stamped by Host admission, never accepted as caller authority.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlacementBinding {
    pub org_id: String,
    pub workspace_id: String,
    pub actor_user_id: String,
    pub run_id: String,
}

impl PlacementBinding {
    /// The provisioner's project directory is independent of member and run.
    /// The Docker proxy recomputes this name from the stamped placement.
    pub fn workspace_subpath(&self) -> String {
        use sha2::{Digest, Sha256};
        format!("{}/{}", hex::encode(Sha256::digest(self.org_id.as_bytes())),
            hex::encode(Sha256::digest(self.workspace_id.as_bytes())))
    }

    pub fn shared_workspace_root(&self, base: &std::path::Path) -> Result<std::path::PathBuf, &'static str> {
        if self.org_id.is_empty() || self.workspace_id.is_empty() || self.workspace_id.starts_with("person:")
            || !base.is_absolute() || base.canonicalize().ok().as_deref() != Some(base) {
            return Err("workspace_mount_forbidden");
        }
        let expected = base.join(self.workspace_subpath());
        if !expected.is_dir() || expected.canonicalize().ok().as_ref() != Some(&expected) {
            return Err("workspace_root_unprovisioned");
        }
        Ok(expected)
    }

    /// Container names and private scratch share a run identity. Length
    /// prefixes keep different combinations of IDs distinct.
    pub fn run_scope_digest(&self) -> String {
        use sha2::{Digest, Sha256};
        let mut digest = Sha256::new();
        for id in [&self.org_id, &self.workspace_id, &self.actor_user_id, &self.run_id] {
            digest.update((id.len() as u64).to_be_bytes());
            digest.update(id.as_bytes());
        }
        hex::encode(digest.finalize())
    }

    pub fn scratch_path(&self) -> String {
        format!("/scratch/{}", self.run_scope_digest())
    }
}

/// Who caused a start (ADR-0248): a person's own act, or work derived from
/// one (a schedule, a bot, a workflow, a team, a coordinator thread, a retry).
///
/// The door that admits the work declares it, and the Host takes that
/// declaration only from code it ships itself: a person's brain, and a
/// single-user Host's own app. A device on a multi-user Host that declares
/// one is refused (ADR-0269 §4, decided 2026-12-12). The Host then stamps it
/// on the placement, never accepting it there from a caller. A start that
/// names none is derived, which can only make a person wait.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionOrigin {
    Person,
    #[default]
    Derived,
}

/// A standing decision carried in process memory from admission to dispatch.
/// Deliberately not deserializable: renderer args cannot grant mount or
/// credential permissions. Later commands obtain a fresh standing decision.
#[derive(Clone, Debug)]
pub struct ExecutionAdmission {
    pub binding: PlacementBinding,
    pub actions: Vec<String>,
}

impl ExecutionAdmission {
    pub fn has(&self, action: &str) -> bool {
        self.actions.iter().any(|value| value == action)
    }

    pub fn workspace_read_only(&self) -> Result<bool, &'static str> {
        if !self.has("execution.request") { return Err("execution_request_forbidden"); }
        if self.has("workspace.write") { return Ok(false); }
        if self.has("workspace.read") { return Ok(true); }
        Err("workspace_read_forbidden")
    }

    pub fn authorize_credentials<'a>(&self, names: impl IntoIterator<Item = &'a str>) -> Result<(), &'static str> {
        self.authorize_inputs(names, std::iter::empty(), false)
    }

    pub fn authorize_inputs<'a>(&self, names: impl IntoIterator<Item = &'a str>, args: impl IntoIterator<Item = &'a str>, config_files: bool) -> Result<(), &'static str> {
        if CredentialDelivery::for_inputs(names, args, config_files) != CredentialDelivery::None && !self.has("credential.use") {
            return Err("credential_use_forbidden");
        }
        Ok(())
    }
}

/// Installed by the headless Host. A queued placement must come back to
/// the authority after scheduling, immediately before external dispatch.
type AdmissionFuture = std::pin::Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;
/// Runtime-selected artifacts remain local to the Host. A different provider
/// cannot borrow a Docker probe even if it offers the same container image.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExecutionEvidence {
    Docker { image_digest: String, bundle_digest: String },
    Kubernetes,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionCharge {
    #[serde(skip)]
    pub evidence: ExecutionEvidence,
    pub cpu_millis: i64,
    pub memory_mib: i64,
    pub pids: i64,
    pub storage_mib: i64,
    pub inodes: i64,
}

pub type CommitAuthority = fn(ExecutionAdmission, ExecutionCharge) -> AdmissionFuture;
pub type Settlement = fn(PlacementBinding) -> AdmissionFuture;
static SETTLEMENT: std::sync::OnceLock<Settlement> = std::sync::OnceLock::new();
static COMMIT_AUTHORITY: std::sync::OnceLock<CommitAuthority> = std::sync::OnceLock::new();

pub fn install_commit_authority(check: CommitAuthority, settle: Settlement) -> Result<(), &'static str> {
    SETTLEMENT.set(settle).map_err(|_| "execution_settlement_already_installed")?;
    COMMIT_AUTHORITY.set(check).map_err(|_| "execution_authority_already_installed")
}

pub async fn recheck_execution(admission: &ExecutionAdmission, charge: ExecutionCharge) -> Result<(), &'static str> {
    let check = COMMIT_AUTHORITY.get().ok_or("execution_authority_unavailable")?;
    check(admission.clone(), charge).await
}

/// Called only with proof the provider is absent or was never invoked.
/// Success means the local handoff is durable. The plane alone releases
/// capacity, idempotently, for this exact operation and digest.
pub async fn settle_execution(binding: &PlacementBinding) -> Result<(), &'static str> {
    let journal = SETTLEMENT_JOURNAL.get().ok_or("execution_settlement_unavailable")?;
    let binding = binding.clone();
    tokio::task::spawn_blocking(move || journal.enqueue(&binding))
        .await.map_err(|_| SETTLEMENT_IO)?.map_err(|_| SETTLEMENT_IO)
}

const SETTLEMENT_IO: &str = "execution_settlement_storage_unavailable";
static SETTLEMENT_JOURNAL: std::sync::OnceLock<SettlementJournal> = std::sync::OnceLock::new();

/// Install after the Host has locked and checked its physical volume. The
/// first pass drains acknowledged removals left by the previous process.
pub fn start_settlement_replay(data: &std::path::Path, deployment: &str, volume: &str, generation: u64)
    -> Result<(), &'static str> {
    let settle = *SETTLEMENT.get().ok_or("execution_settlement_unavailable")?;
    let journal = SettlementJournal::open(data, deployment, volume, generation).map_err(|_| SETTLEMENT_IO)?;
    SETTLEMENT_JOURNAL.set(journal).map_err(|_| "execution_settlement_already_installed")?;
    let journal = SETTLEMENT_JOURNAL.get().ok_or(SETTLEMENT_IO)?;
    tokio::spawn(async move {
        loop {
            if let Err(code) = journal.replay(settle).await {
                log::warn!("execution settlement pending: {code}");
            }
            tokio::select! {
                _ = journal.pending.notified() => {}
                _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => {}
            }
        }
    });
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SettlementReceipt {
    deployment: String,
    volume: String,
    generation: u64,
    binding: PlacementBinding,
    container: Option<String>,
}

struct SettlementJournal {
    root: std::path::PathBuf,
    deployment: String,
    volume: String,
    generation: u64,
    pending: tokio::sync::Notify,
}

impl SettlementJournal {
    fn open(data: &std::path::Path, deployment: &str, volume: &str, generation: u64) -> std::io::Result<Self> {
        use std::fs;
        if deployment.is_empty() || volume.is_empty() || generation == 0 {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let data = data.canonicalize()?;
        let root = data.join("execution-settlements");
        let mut create = fs::DirBuilder::new();
        #[cfg(unix)] {
            use std::os::unix::fs::DirBuilderExt;
            create.mode(0o700);
        }
        match create.create(&root) {
            Ok(()) => Self::sync(&data)?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        if root.canonicalize()? != root || !root.is_dir() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)] {
            use std::os::unix::fs::MetadataExt;
            let meta = root.metadata()?;
            if meta.mode() & 0o077 != 0 || meta.uid() != data.metadata()?.uid() {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
        }
        Ok(Self {
            root, deployment: deployment.into(), volume: volume.into(), generation,
            pending: tokio::sync::Notify::new(),
        })
    }

    fn sync(directory: &std::path::Path) -> std::io::Result<()> {
        #[cfg(unix)]
        std::fs::File::open(directory)?.sync_all()?;
        #[cfg(not(unix))]
        let _ = directory;
        Ok(())
    }

    // Live associations are deliberately disjoint from receipts. A restart,
    // timer, lost attach stream or process exit cannot promote a live record.
    fn active_path(&self, id: &str) -> std::path::PathBuf {
        use sha2::Digest;
        self.root.join(format!("{}.active", hex::encode(sha2::Sha256::digest(id))))
    }

    fn path(&self, binding: &PlacementBinding, container: Option<&str>) -> std::path::PathBuf {
        use sha2::Digest;
        match container {
            Some(id) => self.active_path(id),
            None => self.root.join(format!("{}.json", hex::encode(sha2::Sha256::digest(binding.scratch_path())))),
        }
    }

    fn write(&self, binding: &PlacementBinding, container: Option<&str>) -> std::io::Result<()> {
        use std::io::Write;
        let path = self.path(binding, container);
        let mut file = tempfile::NamedTempFile::new_in(&self.root)?;
        let bytes = serde_json::to_vec(&SettlementReceipt {
            deployment: self.deployment.clone(), volume: self.volume.clone(), generation: self.generation,
            binding: binding.clone(), container: container.map(str::to_owned),
        })?;
        if bytes.len() > 16384 { return Err(std::io::ErrorKind::InvalidData.into()); }
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        match file.persist_noclobber(&path) {
            Ok(_) => {}
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                if self.read(&path, container)? != *binding {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
            }
            Err(e) => return Err(e.error),
        }
        Self::sync(&self.root)
    }

    fn read(&self, path: &std::path::Path, container: Option<&str>) -> std::io::Result<PlacementBinding> {
        let meta = path.symlink_metadata()?;
        if !meta.is_file() || meta.len() > 16384 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let record: SettlementReceipt = serde_json::from_slice(&std::fs::read(path)?)?;
        // The exclusive volume lease advances the boot generation each time.
        // A verified previous boot may leave work behind. A future boot cannot.
        if record.deployment != self.deployment || record.volume != self.volume
            || record.generation == 0 || record.generation > self.generation
            || record.container.as_deref() != container
            || self.path(&record.binding, container) != path {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(record.binding)
    }

    fn enqueue(&self, binding: &PlacementBinding) -> std::io::Result<()> {
        self.write(binding, None)?;
        self.pending.notify_one();
        Ok(())
    }

    #[cfg(any(feature = "container-exec", feature = "k8s-exec", test))]
    fn removed(&self, id: &str, known: Option<PlacementBinding>) -> std::io::Result<()> {
        let active = self.active_path(id);
        let binding = match self.read(&active, Some(id)) {
            Ok(binding) if known.as_ref().is_none_or(|expected| *expected == binding) => binding,
            Ok(_) => return Err(std::io::ErrorKind::InvalidData.into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // A failure to persist the association prevents start and
                // invokes the same physical removal path.
                return known.map_or(Ok(()), |binding| self.enqueue(&binding));
            }
            Err(e) => return Err(e),
        };
        self.enqueue(&binding)?;
        std::fs::remove_file(active)?;
        Self::sync(&self.root)
    }

    async fn replay(&self, settle: Settlement) -> Result<(), &'static str> {
        let mut failed = false;
        let mut entries = tokio::fs::read_dir(&self.root).await.map_err(|_| SETTLEMENT_IO)?;
        while let Some(entry) = entries.next_entry().await.map_err(|_| SETTLEMENT_IO)? {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") { continue; }
            let Ok(binding) = self.read(&path, None) else {
                failed = true;
                continue;
            };
            if !matches!(tokio::time::timeout(std::time::Duration::from_secs(10), settle(binding)).await, Ok(Ok(())))
                || tokio::fs::remove_file(path).await.is_err() {
                failed = true;
            }
        }
        if failed { Err("execution_settlement_incomplete") } else { Ok(()) }
    }
}

#[cfg(any(feature = "container-exec", feature = "k8s-exec"))]
pub(crate) async fn remember_container(id: String, binding: PlacementBinding) -> Result<(), &'static str> {
    let journal = SETTLEMENT_JOURNAL.get().ok_or(SETTLEMENT_IO)?;
    tokio::task::spawn_blocking(move || journal.write(&binding, Some(&id)))
        .await.map_err(|_| SETTLEMENT_IO)?.map_err(|_| SETTLEMENT_IO)
}

#[cfg(any(feature = "container-exec", feature = "k8s-exec"))]
pub(crate) async fn container_removed(id: String, known: Option<PlacementBinding>) -> Result<(), &'static str> {
    let Some(journal) = SETTLEMENT_JOURNAL.get() else {
        return if known.is_none() { Ok(()) } else { Err(SETTLEMENT_IO) };
    };
    tokio::task::spawn_blocking(move || journal.removed(&id, known))
        .await.map_err(|_| SETTLEMENT_IO)?.map_err(|_| SETTLEMENT_IO)
}

tokio::task_local! { static EXECUTION_ADMISSION: Option<ExecutionAdmission>; }
pub async fn with_execution_admission<T>(admission: Option<ExecutionAdmission>, future: impl Future<Output = T>) -> T {
    EXECUTION_ADMISSION.scope(admission, future).await
}
pub fn execution_admission() -> Option<ExecutionAdmission> {
    EXECUTION_ADMISSION.try_with(Clone::clone).ok().flatten()
}

/// How credentials reach a sandbox. A process receiving an injected
/// credential can read it: `credential.use` without `credential.read` is
/// promised only for Brokered delivery (Rule 7).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialDelivery {
    Brokered,
    InjectedEnv,
    None,
}

/// The same name filter used to redact process inspection. This classifies
/// explicit spawn environment values; it does not inspect secret values.
pub fn credential_env_name(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    ["TOKEN", "PASSWORD", "SECRET", "API_KEY"].iter().any(|part| name.contains(part))
}

impl CredentialDelivery {
    pub fn for_env<'a>(names: impl IntoIterator<Item = &'a str>) -> Self {
        Self::for_inputs(names, std::iter::empty(), false)
    }

    /// Conservative multi-tenant classification shared by admission and reports.
    /// Structured env payloads, config/auth file selectors, JSON CLI payloads,
    /// credential/config CLI options and lifecycle-written configuration can
    /// carry secrets without secret-looking env names. Their presence requires
    /// credential.use; parsing provider-specific schemas would miss new fields.
    pub fn for_inputs<'a>(names: impl IntoIterator<Item = &'a str>, args: impl IntoIterator<Item = &'a str>, config_files: bool) -> Self {
        if config_files || args.into_iter().any(|arg| {
            let option = arg.split('=').next().unwrap_or(arg).to_ascii_lowercase();
            let normalized: String = option.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            (arg.starts_with('-') && (matches!(option.as_str(), "-c" | "-e")
                || ["apikey", "token", "password", "secret", "credential", "auth", "config", "settings", "header", "envfile", "profile"]
                    .iter().any(|part| normalized.contains(part))))
                || arg.trim_start().starts_with('{') || arg.trim_start().starts_with('[')
                || (arg.contains('=') && (credential_env_name(arg.split('=').next().unwrap_or(arg)) || normalized.contains("apikey")))
        }) { return Self::InjectedEnv; }
        let mut brokered = false;
        for name in names {
            if matches!(name, "COGNIA_GATEWAY_TASK_CONFIG" | "COGNIA_GATEWAY_TOKEN") {
                brokered = true;
            } else if credential_env_name(name) || {
                let name = name.to_ascii_uppercase();
                name.contains("CONFIG") || name.ends_with("_JSON") || name.contains("CREDENTIAL")
                    || name.ends_with("_AUTH")
                    || matches!(name.as_str(), "COGNIA_ENGINE_MCP_SERVERS" | "COGNIA_GATEWAY_RUNTIME_ENV")
                    // An engine's state root holds its logins.
                    || crate::launch_descriptor::is_state_env(&name)
                    || crate::launch_descriptor::is_secret_env(&name)
            } {
                return Self::InjectedEnv;
            }
        }
        if brokered { Self::Brokered } else { Self::None }
    }
}

tokio::task_local! { static REMOTE_ORIGIN: String; }
/// Authenticated Host listener, never reconstructed from renderer environment values.
#[derive(Clone)]
pub struct GatewayAuthority {
    pub port: u16,
    pub device_id: Option<String>,
    pub task_id: String,
    /// Host-admitted immutable source; never decoded from the spawn payload.
    pub delivery_source: Option<DeliverySource>,
    pub authorized: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}
/// Durable source authority issued by the Host before remote execution.
/// Origin references are owner-admitted labels, not credentials or authority.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverySource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<PlacementBinding>,
    pub version: u32,
    pub id: String,
    pub owner_account_id: String,
    pub host_id: String,
    pub task_id: String,
    pub device_id: String,
    pub conversation_id: String,
    pub coding_run_id: String,
    pub origin_run_ref: String,
    pub repository_url: String,
    pub base_ref: String,
    pub branch: String,
    pub credential_ref: Option<String>,
}

/// Declared during the original authenticated operation, never at handoff.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverySourceDeclaration {
    pub conversation_id: String,
    pub origin_run_ref: String,
}
pub const DELIVERY_SOURCE_ENV: &str = "COGNIA_DELIVERY_SOURCE";

tokio::task_local! { static GATEWAY: Option<GatewayAuthority>; }
pub async fn with_gateway<T>(
    authority: Option<GatewayAuthority>,
    future: impl Future<Output = T>,
) -> T {
    GATEWAY.scope(authority, future).await
}
pub fn gateway() -> Option<GatewayAuthority> {
    GATEWAY.try_with(Clone::clone).ok().flatten()
}

pub async fn with_remote_origin<T>(device_id: &str, future: impl Future<Output = T>) -> T {
    REMOTE_ORIGIN.scope(device_id.to_owned(), future).await
}

pub fn current_origin() -> Option<String> {
    REMOTE_ORIGIN.try_with(Clone::clone).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement_evidence_stays_out_of_the_capacity_protocol() {
        let charge = ExecutionCharge {
            evidence: ExecutionEvidence::Docker { image_digest: "image".into(), bundle_digest: "bundle".into() },
            cpu_millis: 1, memory_mib: 2, pids: 3, storage_mib: 4, inodes: 5,
        };
        assert_eq!(serde_json::to_value(charge).unwrap(), serde_json::json!({
            "cpuMillis":1,"memoryMib":2,"pids":3,"storageMib":4,"inodes":5
        }));
    }

    #[tokio::test]
    async fn settlement_requires_physical_confirmation_and_retries_across_restart() {
        let data = tempfile::tempdir().unwrap();
        let open = |generation| SettlementJournal::open(data.path(), "host", "volume", generation).unwrap();
        let journal = open(1);
        let binding = PlacementBinding {
            org_id: "org".into(), workspace_id: "project".into(),
            actor_user_id: "member".into(), run_id: "run-1".into(),
        };
        let sibling = PlacementBinding { run_id: "run-2".into(), ..binding.clone() };
        journal.write(&binding, Some("docker-id")).unwrap();
        journal.write(&sibling, Some("another-id")).unwrap();
        assert!(journal.removed("docker-id", Some(sibling)).is_err());
        drop(journal);
        let journal = open(2);
        journal.replay(|_| panic!("an active reservation must stay charged")).await.unwrap();
        journal.removed("docker-id", None).unwrap();
        journal.removed("docker-id", None).unwrap();
        let receipt = journal.path(&binding, None);
        assert!(receipt.exists());
        assert!(journal.replay(|_| Box::pin(async { Err("unreachable") })).await.is_err());
        assert!(receipt.exists());
        drop(journal);
        for (host, volume, generation) in [
            ("other", "volume", 3), ("host", "different", 3), ("host", "volume", 1),
        ] {
            let foreign = SettlementJournal::open(data.path(), host, volume, generation).unwrap();
            assert!(foreign.replay(|_| panic!("foreign receipt")).await.is_err());
            assert!(receipt.exists());
        }
        let journal = open(3);
        journal.replay(|binding| Box::pin(async move {
            assert_eq!(binding.run_id, "run-1");
            assert_eq!(binding.actor_user_id, "member");
            Ok(())
        })).await.unwrap();
        assert!(!receipt.exists());
        assert!(journal.active_path("another-id").exists());
        journal.replay(|_| panic!("already acknowledged")).await.unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn settlement_refuses_redirected_journal_and_forged_receipt_names() {
        let data = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let root = data.path().join("execution-settlements");
        std::os::unix::fs::symlink(target.path(), &root).unwrap();
        assert!(SettlementJournal::open(data.path(), "host", "volume", 1).is_err());
        std::fs::remove_file(root).unwrap();
        let journal = SettlementJournal::open(data.path(), "host", "volume", 1).unwrap();
        let binding = PlacementBinding {
            org_id: "org".into(), workspace_id: "w".into(), actor_user_id: "u".into(), run_id: "r".into(),
        };
        journal.enqueue(&binding).unwrap();
        let path = journal.path(&binding, None);
        let swapped = journal.root.join("forged.json");
        std::fs::rename(&path, &swapped).unwrap();
        assert!(journal.read(&swapped, None).is_err());
        std::os::unix::fs::symlink(&swapped, &path).unwrap();
        assert!(journal.read(&path, None).is_err());
    }

    #[test]
    fn p4_review_structured_credential_channels_share_admission_and_report_classification() {
        let mut decision = ExecutionAdmission { binding: PlacementBinding { org_id: "o".into(), workspace_id: "w".into(), actor_user_id: "u".into(), run_id: "r".into() }, actions: vec!["execution.request".into(), "workspace.read".into()] };
        for name in ["OPENCODE_CONFIG_CONTENT", "PROVIDER_CONFIG_CONTENT", "AGENT_CONFIG_JSON", "JSON_CONFIG",
            "COGNIA_ENGINE_MCP_SERVERS", "GOOGLE_APPLICATION_CREDENTIALS", "AWS_SHARED_CREDENTIALS_FILE",
            "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COGNIA_GATEWAY_RUNTIME_ENV"] {
            assert_eq!(CredentialDelivery::for_env([name]), CredentialDelivery::InjectedEnv, "{name}");
            assert_eq!(decision.authorize_credentials([name]), Err("credential_use_forbidden"), "{name}");
        }
        for args in [vec!["--api-key=fixture"], vec!["--token", "fixture"], vec!["--config", "/workspace/provider.json"],
            vec!["-c", "provider.apiKey=fixture"], vec!["--header", "Authorization: Bearer fixture"], vec![r#"{"provider":{"options":{"apiKey":"fixture"}}}"#]] {
            assert_eq!(CredentialDelivery::for_inputs([], args.iter().copied(), false), CredentialDelivery::InjectedEnv);
            assert_eq!(decision.authorize_inputs([], args.iter().copied(), false), Err("credential_use_forbidden"));
        }
        assert_eq!(decision.authorize_inputs([], [], true), Err("credential_use_forbidden"));
        decision.actions.push("credential.use".into());
        assert_eq!(decision.authorize_inputs(["OPENCODE_CONFIG_CONTENT"], ["--config=auth.json"], true), Ok(()));
    }

    #[test]
    fn an_origin_reads_as_the_steer_queue_writes_it_and_defaults_to_derived() {
        assert_eq!(serde_json::to_value(ExecutionOrigin::Person).unwrap(), serde_json::json!("person"));
        assert_eq!(serde_json::from_value::<ExecutionOrigin>(serde_json::json!("derived")).unwrap(), ExecutionOrigin::Derived);
        assert!(serde_json::from_value::<ExecutionOrigin>(serde_json::json!("interactive")).is_err());
        assert_eq!(ExecutionOrigin::default(), ExecutionOrigin::Derived);
    }

    #[test]
    fn p4_execution_admission_requires_execution_mount_and_credential_standing() {
        let mut admission = ExecutionAdmission {
            binding: PlacementBinding { org_id: "org_a".into(), workspace_id: "w".into(), actor_user_id: "usr_a".into(), run_id: "run".into() },
            actions: vec!["workspace.read".into()],
        };
        assert_eq!(admission.workspace_read_only(), Err("execution_request_forbidden"));
        admission.actions.push("execution.request".into());
        assert_eq!(admission.workspace_read_only(), Ok(true));
        assert_eq!(admission.authorize_credentials(["API_KEY"]), Err("credential_use_forbidden"));
        assert_eq!(admission.authorize_credentials(["PATH"]), Ok(()));
        admission.actions.extend(["workspace.write".into(), "credential.use".into()]);
        assert_eq!(admission.workspace_read_only(), Ok(false));
        assert_eq!(admission.authorize_credentials(["API_KEY"]), Ok(()));
    }

    #[test]
    fn p4_credential_delivery_labels_plain_injection() {
        assert_eq!(CredentialDelivery::for_env(["PATH"]), CredentialDelivery::None);
        assert_eq!(CredentialDelivery::for_env(["COGNIA_GATEWAY_TOKEN"]), CredentialDelivery::Brokered);
        for name in ["api_key", "MY_TOKEN", "DB_PASSWORD", "service_SECRET"] {
            assert_eq!(CredentialDelivery::for_env([name]), CredentialDelivery::InjectedEnv);
            assert_eq!(CredentialDelivery::for_env(["COGNIA_GATEWAY_TOKEN", name]), CredentialDelivery::InjectedEnv);
        }
        assert!(serde_json::from_str::<CredentialDelivery>("\"gateway-lease\"").is_err());
        assert_eq!(serde_json::to_string(&CredentialDelivery::Brokered).unwrap(), "\"brokered\"");
        for mode in [CredentialDelivery::Brokered, CredentialDelivery::InjectedEnv, CredentialDelivery::None] {
            assert_eq!(serde_json::from_value::<CredentialDelivery>(serde_json::to_value(mode).unwrap()).unwrap(), mode);
        }
    }

    #[tokio::test]
    async fn p4_private_scratch_is_actor_task_scoped_and_authority_does_not_leak() {
        let a = PlacementBinding { org_id: "org_a".into(), workspace_id: "w".into(), actor_user_id: "usr_a".into(), run_id: "task".into() };
        let b = PlacementBinding { actor_user_id: "usr_b".into(), ..a.clone() };
        let c = PlacementBinding { run_id: "another-task".into(), ..a.clone() };
        assert_ne!(a.scratch_path(), b.scratch_path());
        assert_ne!(a.scratch_path(), c.scratch_path());
        assert_eq!(a.scratch_path().len(), "/scratch/".len() + 64);
        assert!(execution_admission().is_none());
        with_execution_admission(Some(ExecutionAdmission { binding: a.clone(), actions: vec![] }), async {
            assert_eq!(execution_admission().unwrap().binding, a);
            assert!(tokio::spawn(async { execution_admission() }).await.unwrap().is_none());
        }).await;
        assert!(execution_admission().is_none());
    }

    #[tokio::test]
    async fn origin_is_scoped_and_not_inherited_by_unrelated_tasks() {
        assert_eq!(current_origin(), None);
        with_remote_origin("device-a", async {
            assert_eq!(current_origin().as_deref(), Some("device-a"));
            assert_eq!(
                tokio::spawn(async { current_origin() }).await.unwrap(),
                None
            );
        })
        .await;
        assert_eq!(current_origin(), None);
    }
}
