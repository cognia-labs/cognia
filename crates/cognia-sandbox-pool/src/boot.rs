//! Installing the sandbox pool at boot (ADR-0182).
//!
//! [`wrap_exec_backend`] is the whole seam: a Host calls it with the execution
//! backend it already resolved, and gets either that same backend back or one
//! wrapped in the per-spawn router.
//!
//! # A deployment that has not opted in cannot be refused here
//!
//! With none of the runtime environment variables set, the baseline loads as
//! `Disabled` and this returns the caller's backend unchanged — the same
//! `Arc`, so nothing downstream can behave differently. Boot is refused only
//! when the operator set something: a baseline file that does not parse, an
//! unreadable `COGNIA_SANDBOX_POOL_ENABLED`, the switch on with no catalog, or
//! a switch on in a binary built without a driver. Every one of those is an
//! operator asking for sandboxes and not getting them, which is worth a loud
//! failure rather than a silent downgrade.
//!
//! # Remote providers join the same sandbox arm (ADR-0221)
//!
//! A providers file (`COGNIA_SANDBOX_PROVIDERS_FILE` on a server, the
//! "Remote sandboxes" settings on a desktop) adds remote members beside the
//! local Docker driver; the router then holds one [`ProviderSet`] instead of
//! the driver alone. A deployment with no providers installs exactly what it
//! did before. A providers file with the pool off is refused for the same
//! reason as everything above: it is an operator asking for sandboxes.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use crate::capability_proof::{CapabilityPath, CapabilityProof, ProbeReceipt};

static PROOF_CONTEXT: OnceLock<(String, u64)> = OnceLock::new();
static PROOF_POLICY: OnceLock<String> = OnceLock::new();

pub fn install_proof_context(deployment_id: &str, generation: u64) -> Result<(), String> {
    if deployment_id.is_empty() || generation == 0 { return Err("capability_proof_context_invalid".into()); }
    let requested = (deployment_id.to_owned(), generation);
    if PROOF_CONTEXT.get_or_init(|| requested.clone()) != &requested {
        return Err("capability_proof_context_mismatch".into());
    }
    Ok(())
}

/// The operator's proofs of what this Host isolates (F14). They are read again
/// for every answer, so one that is gone, stale or about another Host,
/// deployment or policy opens nothing from that moment on.
///
/// A path may be proven for several combinations of image and bundle, one file
/// each: `<path>.json`, or `<path>.<name>.json`. The name only keeps them apart;
/// what a file proves is written in it.
struct ProofSource<'a> {
    root: &'a Path,
    /// Who must own the directory and every proof in it.
    owner: u32,
    host: &'a str,
    generation: u64,
    policy: &'a str,
    kernel: &'a str,
}

impl ProofSource<'_> {
    /// The first current proof for `path` that `wanted` accepts, or the reason
    /// there is none: of a proof that was wanted before any other's.
    fn proof(
        &self,
        path: CapabilityPath,
        wanted: impl Fn(&ProbeReceipt) -> bool,
    ) -> Result<CapabilityProof, String> {
        let (mut refused, mut other) = (None, None);
        for receipt in self.receipts(path)? {
            match receipt {
                Ok(receipt) if wanted(&receipt) => match self.accept(path, receipt) {
                    Ok(proof) => return Ok(proof),
                    Err(reason) => refused = Some(reason),
                },
                Ok(_) => other = Some("capability_proof_context_mismatch"),
                Err(reason) => other = other.or(Some(reason)),
            }
        }
        Err(refused.or(other).unwrap_or("sandbox_probe_required").into())
    }

    /// Every image and bundle that is proven for `path` now.
    fn combinations(&self, path: CapabilityPath) -> Result<Vec<(String, String)>, String> {
        Ok(self
            .receipts(path)?
            .into_iter()
            .flatten()
            .filter_map(|receipt| self.accept(path, receipt).ok())
            .map(|proof| (proof.image_digest, proof.template_digest))
            .collect())
    }

    fn accept(
        &self,
        path: CapabilityPath,
        receipt: ProbeReceipt,
    ) -> Result<CapabilityProof, &'static str> {
        let wall = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "sandbox_clock_invalid")?
            .as_millis() as u64;
        let proof = receipt.into_proof(path, self.kernel, wall, std::time::Instant::now())?;
        if proof.host_id != self.host
            || proof.deployment_generation != self.generation
            || proof.policy_digest != self.policy
        {
            return Err("capability_proof_context_mismatch");
        }
        Ok(proof)
    }

    fn receipts(
        &self,
        path: CapabilityPath,
    ) -> Result<Vec<Result<ProbeReceipt, &'static str>>, &'static str> {
        if !self.root.is_absolute()
            || self.root.canonicalize().ok().as_deref() != Some(self.root)
        {
            return Err("sandbox_probe_required");
        }
        let directory = self.root.metadata().map_err(|_| "sandbox_probe_untrusted")?;
        if !self.trusted(&directory) {
            return Err("sandbox_probe_untrusted");
        }
        let name = serde_json::to_value(path).map_err(|_| "sandbox_probe_required")?;
        let prefix = format!("{}.", name.as_str().ok_or("sandbox_probe_required")?);
        let entries = std::fs::read_dir(self.root).map_err(|_| "sandbox_probe_required")?;
        Ok(entries
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".json"))
            })
            .map(|entry| self.receipt(&entry.path()))
            .collect())
    }

    fn receipt(&self, source: &Path) -> Result<ProbeReceipt, &'static str> {
        // Projected Kubernetes Secrets rotate via a ..data symlink inside
        // the read-only mount. Resolve once and open the contained generation.
        let source = source.canonicalize().map_err(|_| "sandbox_probe_required")?;
        if !source.starts_with(self.root) {
            return Err("sandbox_probe_untrusted");
        }
        let file = std::fs::File::open(&source).map_err(|_| "sandbox_probe_required")?;
        let metadata = file.metadata().map_err(|_| "sandbox_probe_required")?;
        if !metadata.is_file() || metadata.len() > 16_384 || !self.trusted(&metadata) {
            return Err("sandbox_probe_untrusted");
        }
        serde_json::from_reader(file).map_err(|_| "sandbox_probe_invalid")
    }

    #[cfg(unix)]
    fn trusted(&self, metadata: &std::fs::Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        metadata.uid() == self.owner && metadata.mode() & 0o022 == 0
    }

    #[cfg(not(unix))]
    fn trusted(&self, _: &std::fs::Metadata) -> bool {
        true
    }
}

fn with_proofs<T>(
    read: impl FnOnce(&ProofSource<'_>) -> Result<T, String>,
) -> Result<T, String> {
    let (host, generation) = PROOF_CONTEXT.get().ok_or("capability_proof_context_missing")?;
    let policy = PROOF_POLICY.get().ok_or("capability_proof_policy_missing")?;
    let root = std::env::var_os("COGNIA_ISOLATION_PROOFS_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/run/cognia/proofs".into());
    let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .map_err(|_| "sandbox_kernel_unknown")?;
    read(&ProofSource {
        root: &root,
        owner: 0,
        host,
        generation: *generation,
        policy,
        kernel: kernel.trim(),
    })
}

/// Whether anything is proven for `path` now. Asked on every entry; what then
/// runs needs the proof of its own image and bundle ([`execution_proof`]).
pub fn require_active_proof(path: CapabilityPath) -> Result<(), String> {
    with_proofs(|proofs| proofs.proof(path, |_| true)).map(|_| ())
}

/// For a path that runs one image: a proof of another one opens nothing.
pub fn require_active_proof_of(path: CapabilityPath, image_digest: &str) -> Result<(), String> {
    with_proofs(|proofs| proofs.proof(path, |receipt| receipt.image_digest == image_digest))
        .map(|_| ())
}

/// The current proof for running exactly this image with this bundle.
pub fn execution_proof(
    path: CapabilityPath,
    image_digest: &str,
    bundle_digest: &str,
) -> Result<CapabilityProof, String> {
    with_proofs(|proofs| {
        proofs.proof(path, |receipt| {
            receipt.image_digest == image_digest && receipt.template_digest == bundle_digest
        })
    })
}

/// The (image digest, bundle digest) pairs a run on `path` can use now.
pub fn proven_combinations(path: CapabilityPath) -> Result<Vec<(String, String)>, String> {
    with_proofs(|proofs| proofs.combinations(path))
}

/// Reopen the operator receipt at commit time, including after any wait on
/// the capacity authority. The baseline may have multiple approved images.
pub fn verify_execution_proof(path: CapabilityPath,
    charge: &cognia_external_agent::spawn_authority::ExecutionCharge) -> Result<(), String> {
    use cognia_external_agent::spawn_authority::ExecutionEvidence;
    let ExecutionEvidence::Docker { image_digest, bundle_digest } = &charge.evidence else {
        return Err("execution_isolation_unavailable".into());
    };
    let proof = execution_proof(path, image_digest, bundle_digest)?;
    match_execution_proof(path, &proof, &charge.evidence).map_err(str::to_owned)
}

fn match_execution_proof(path: CapabilityPath, proof: &CapabilityProof,
    evidence: &cognia_external_agent::spawn_authority::ExecutionEvidence) -> Result<(), &'static str> {
    use cognia_external_agent::spawn_authority::ExecutionEvidence;
    let ExecutionEvidence::Docker { image_digest, bundle_digest } = evidence else {
        return Err("execution_isolation_unavailable");
    };
    if !matches!(path, CapabilityPath::PersonalExecution | CapabilityPath::WorkspaceExecution)
        || proof.path != path || proof.provider != "docker" || !proof.local_runsc_mount_verified
        || proof.image_digest != *image_digest || proof.template_digest != *bundle_digest {
        return Err("capability_proof_context_mismatch");
    }
    if std::time::Instant::now() >= proof.expires_at {
        return Err("capability_proof_expired");
    }
    proof.satisfies_minimum_evidence()
}

use cognia_environment::baseline::{load_baseline_from, BaselineInputs};
use cognia_environment::store::EnvironmentStore;
use cognia_external_agent::exec_backend::ExecBackend;
use cognia_external_agent::sandbox_routing_backend::{
    FallbackConfinement, SandboxExecBackend, SandboxRoutingBackend, LOCAL_PROVIDER_ID,
};

use crate::admission::{EnvironmentSandboxAdmission, SandboxAdmission};
use crate::providers::{
    remote_member, CredentialLookups, ProviderMember, ProviderSet, SandboxProvidersFile,
};
use crate::runtime::SandboxRuntimeControl;
use crate::status::SandboxDriverStatus;

/// The tenant environment store, beside the other Rust-owned databases.
pub const STORE_FILE: &str = "environment.sqlite";

pub use cognia_environment::policy::ExecutionSetting;

/// Pure boot decision: probing is a distinct stage so no single-user or
/// control-plane-only deployment contacts a runtime as part of preflight.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Preflight { Legacy, ControlPlaneOnly, ProbeRuntime, Ready }

pub struct PreflightInput<'a> {
    pub multi_tenant: bool,
    pub execution: Option<&'a str>,
    pub baseline: &'a cognia_environment::catalog::EnvironmentBaseline,
    pub runtime: Option<Result<&'a [cognia_environment::spec::IsolationTier], &'a str>>,
}

pub fn preflight(input: PreflightInput<'_>) -> Result<Preflight, String> {
    if ExecutionSetting::parse(input.execution)? == ExecutionSetting::Disabled {
        return Ok(Preflight::ControlPlaneOnly);
    }
    if !input.multi_tenant { return Ok(Preflight::Legacy); }
    if !input.baseline.multi_tenant {
        return Err("COGNIA_DEPLOYMENT_MODE=multi-tenant requires multiTenant=true in COGNIA_ENVIRONMENT_BASELINE_FILE".into());
    }
    if !input.baseline.sandbox_pool.enabled {
        return Err("COGNIA_DEPLOYMENT_MODE=multi-tenant requires sandboxPool.enabled=true in COGNIA_ENVIRONMENT_BASELINE_FILE (COGNIA_SANDBOX_POOL_ENABLED applies only without a file)".into());
    }
    // Reuse the catalog validator, including its gVisor/VM minimum; do not
    // create a second definition of a conforming multi-tenant baseline.
    input.baseline.validate().map_err(|error| format!("COGNIA_ENVIRONMENT_BASELINE_FILE: {error}"))?;
    // Catalog checks cannot assert the effective UID, rootfs, or capabilities
    // of a future workload. Validate those on the actual Docker request.
    if input.baseline.entries.iter().any(|entry| entry.image_user.as_deref()
        .and_then(|user| user.trim().split(':').next())
        .is_some_and(|user| user.eq_ignore_ascii_case("root") || user.parse::<u32>() == Ok(0))) {
        return Err("COGNIA_ENVIRONMENT_BASELINE_FILE: sandbox_explicit_non_root_uid_gid_required".into());
    }
    let Some(runtime) = input.runtime else { return Ok(Preflight::ProbeRuntime); };
    let tiers = runtime.map_err(|error| format!("COGNIA_ENVIRONMENT_BASELINE_FILE isolationFloor runtime unavailable: {error}; configure a reachable sandbox runtime or COGNIA_EXECUTION=disabled"))?;
    if !tiers.iter().any(|tier| *tier >= input.baseline.isolation_floor) {
        return Err(format!("COGNIA_ENVIRONMENT_BASELINE_FILE isolationFloor={} has no available runtime; configure runsc for gvisor or a VM provider, or COGNIA_EXECUTION=disabled", input.baseline.isolation_floor.as_str()));
    }
    Ok(Preflight::Ready)
}

/// Headless boot boundary. Disabled execution skips pool configuration and
/// runtime probing entirely; the companion refuses execution entry points.
pub async fn install_for_deployment(
    existing: Arc<dyn ExecBackend>, data_dir: &Path, deployment_id: &str,
    multi_tenant: bool, execution: Option<&str>,
) -> Result<InstalledPool, String> {
    let setting = ExecutionSetting::parse(execution)?;
    if setting == ExecutionSetting::Disabled {
        return Ok(InstalledPool { backend: existing, services: None });
    }
    if !multi_tenant { return install(existing, data_dir, deployment_id); }
    let loaded = load_baseline_from(&BaselineInputs::from_process_env())
        .map_err(|error| format!("COGNIA_ENVIRONMENT_BASELINE_FILE: {error}"))?;
    preflight(PreflightInput { multi_tenant, execution, baseline: &loaded.baseline, runtime: None })?;
    let pool = install(existing, data_dir, deployment_id)?;
    let services = pool.services.as_ref().ok_or("COGNIA_ENVIRONMENT_BASELINE_FILE sandboxPool.enabled must install a sandbox driver")?;
    // Driver API is the same capability probe admission uses on first spawn:
    // Docker lists registered OCI runtimes (runsc); remote drivers probe tiers.
    let probe = match &services.providers {
        Some(providers) => providers.member(LOCAL_PROVIDER_ID)
            .ok_or("execution_isolation_unavailable: multi-tenant requires a local mount-capable driver")?
            .status.available_tiers().await,
        None => services.status.available_tiers().await,
    }.map_err(|error| error.to_string());
    preflight(PreflightInput { multi_tenant, execution, baseline: services.admission.baseline(),
        runtime: Some(probe.as_deref().map_err(String::as_str)) })?;
    if !pool.backend.routes_sandboxes() { return Err("COGNIA_SANDBOX_POOL_ENABLED did not install sandbox routing".into()); }
    if services.admission.baseline().bundle.is_some() {
        if PROOF_CONTEXT.get().is_none() { return Err("capability_proof_context_missing".into()); }
        let policy = format!("rev-{}", services.admission.baseline().revision);
        if PROOF_POLICY.get_or_init(|| policy.clone()) != &policy { return Err("capability_proof_context_mismatch".into()); }
        // Every path stays closed until its own live F14 probe attests it.
        for path in [CapabilityPath::PersonalExecution, CapabilityPath::WorkspaceExecution,
            CapabilityPath::MemberDesktop, CapabilityPath::Assistance] {
            if let Err(reason) = require_active_proof(path) {
                log::info!("isolation path {path:?} remains closed: {reason}");
            }
        }
    }
    Ok(pool)
}

/// What the pool put in place.
///
/// A Host needs two things out of this seam: the execution backend to hand to
/// its process manager, and — only when the pool is actually on — the services
/// its companion API serves the catalog, the approvals and the driver status
/// from. Keeping them in one return value is what makes "the pool is off" a
/// single `None` the API layer can answer uniformly instead of a flag every
/// command re-derives.
pub struct InstalledPool {
    /// The caller's own backend when the pool is off, the router when it is on.
    pub backend: Arc<dyn ExecBackend>,
    /// `None` when this deployment did not turn the pool on.
    pub services: Option<PoolServices>,
}

/// The read and write surfaces the companion API needs.
#[derive(Clone)]
pub struct PoolServices {
    /// Baseline, tenant store and registry credentials — the same instance
    /// admission uses, so the API can never disagree with a spawn.
    pub admission: Arc<EnvironmentSandboxAdmission>,
    /// The driver, narrowed to what a status read may ask.
    pub status: Arc<dyn SandboxDriverStatus>,
    pub runtime: Option<Arc<dyn SandboxRuntimeControl>>,
    /// Every driver the router can place on, when remote providers are
    /// configured (ADR-0221); `None` when the local driver is the only one.
    pub providers: Option<Arc<ProviderSet>>,
}

/// Which local driver a Host installs beside its remote providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalDriver {
    /// The Docker driver, when this binary was built with it. A binary built
    /// without it runs a remote-only pool when providers are configured, and
    /// refuses boot when none are (there would be no driver at all).
    IfBuilt,
    /// No local driver: a remote-only pool (ADR-0221 G7), as on a desktop whose
    /// `local_docker_enabled` is off.
    None,
}

/// Everything [`install_with_inputs`] decides from.
pub struct PoolInputs<'a> {
    pub baseline: BaselineInputs,
    /// The remote providers, when the Host configured any.
    pub providers: Option<SandboxProvidersFile>,
    /// Where provider credentials are read from.
    pub lookups: CredentialLookups<'a>,
    pub local: LocalDriver,
    /// A desktop admits repository declarations against the brain's own
    /// trust row rather than a server-side approval record.
    pub device_approvals: bool,
    /// How a spawn that falls back onto `existing` is confined first (the
    /// desktop's OS sandbox launcher); `None` on a Host whose existing path
    /// needs nothing added.
    pub fallback_confinement: Option<FallbackConfinement>,
}

/// Install the pool: wrap `existing` in the sandbox router when this
/// deployment enabled it, or hand it straight back when it did not.
///
/// A server names its remote providers in `COGNIA_SANDBOX_PROVIDERS_FILE`;
/// their credentials come from its environment or files.
pub fn install(
    existing: Arc<dyn ExecBackend>,
    data_dir: &Path,
    default_deployment_id: &str,
) -> Result<InstalledPool, String> {
    let env = |name: &str| std::env::var(name).ok();
    let no_secrets = |_: &str| None;
    let providers = SandboxProvidersFile::from_env_lookup(env)
        .map_err(|error| format!("sandbox providers: {error}"))?;
    install_with_inputs(
        existing,
        PoolInputs {
            baseline: BaselineInputs::from_process_env(),
            providers,
            lookups: CredentialLookups {
                env: &env,
                secrets: &no_secrets,
            },
            local: LocalDriver::IfBuilt,
            device_approvals: false,
            fallback_confinement: None,
        },
        data_dir,
        default_deployment_id,
    )
}

/// Wrap `existing` in the sandbox router when this deployment enabled the
/// pool, or return it untouched when it did not.
pub fn wrap_exec_backend(
    existing: Arc<dyn ExecBackend>,
    data_dir: &Path,
    default_deployment_id: &str,
) -> Result<Arc<dyn ExecBackend>, String> {
    wrap_exec_backend_with(
        existing,
        &BaselineInputs::from_process_env(),
        data_dir,
        default_deployment_id,
    )
}

/// [`wrap_exec_backend`] against captured inputs, so the decision is testable
/// without touching the process environment.
pub fn wrap_exec_backend_with(
    existing: Arc<dyn ExecBackend>,
    inputs: &BaselineInputs,
    data_dir: &Path,
    default_deployment_id: &str,
) -> Result<Arc<dyn ExecBackend>, String> {
    install_with(existing, inputs, data_dir, default_deployment_id).map(|pool| pool.backend)
}

/// [`install`] against captured baseline inputs and no remote providers, so
/// the decision is testable without touching the process environment.
pub fn install_with(
    existing: Arc<dyn ExecBackend>,
    inputs: &BaselineInputs,
    data_dir: &Path,
    default_deployment_id: &str,
) -> Result<InstalledPool, String> {
    let none = |_: &str| None;
    install_with_inputs(
        existing,
        PoolInputs {
            baseline: inputs.clone(),
            providers: None,
            lookups: CredentialLookups {
                env: &none,
                secrets: &none,
            },
            local: LocalDriver::IfBuilt,
            device_approvals: false,
            fallback_confinement: None,
        },
        data_dir,
        default_deployment_id,
    )
}

/// The whole decision: the baseline, the local driver and the remote
/// providers, from captured inputs.
pub fn install_with_inputs(
    existing: Arc<dyn ExecBackend>,
    inputs: PoolInputs<'_>,
    data_dir: &Path,
    default_deployment_id: &str,
) -> Result<InstalledPool, String> {
    let loaded = load_baseline_from(&inputs.baseline)
        .map_err(|error| format!("{}: {error}", error.code()))?;
    for note in &loaded.notes {
        log::warn!("environment baseline: {}", note.message);
    }
    let providers = inputs
        .providers
        .filter(|file| !file.providers.is_empty());
    if let Some(file) = providers.as_ref() {
        file.validate()
            .map_err(|error| format!("sandbox providers: {error}"))?;
    }
    if !loaded.baseline.sandbox_pool.enabled {
        if providers.is_some() {
            return Err(
                "sandbox_providers_without_pool: remote sandbox providers are configured but \
                 the sandbox pool is off"
                    .into(),
            );
        }
        log::info!(
            "runtime environment sandboxes: off (baseline {})",
            loaded.origin.as_str()
        );
        return Ok(InstalledPool {
            backend: existing,
            services: None,
        });
    }

    let store = EnvironmentStore::open(&data_dir.join(STORE_FILE))
        .map_err(|error| format!("environment store: {error}"))?;
    let admission = Arc::new(EnvironmentSandboxAdmission::new_with_registry_lookup(
        loaded.baseline,
        store,
        |name| std::env::var(name).ok(),
        inputs.device_approvals,
    )?);
    let multi_tenant = admission.baseline().multi_tenant;

    let local = match inputs.local {
        LocalDriver::IfBuilt if cfg!(feature = "docker") || providers.is_none() => Some(
            docker_driver(Arc::clone(&admission), default_deployment_id, data_dir)?,
        ),
        LocalDriver::IfBuilt | LocalDriver::None => None,
    };

    let Some(file) = providers else {
        let Some((sandbox, status, runtime)) = local else {
            return Err(
                "sandbox_pool_without_driver: the sandbox pool is enabled but this Host has \
                 neither a local driver nor a remote provider"
                    .into(),
            );
        };
        log::info!(
            "runtime environment sandboxes: on (docker driver, baseline {}, multi-tenant {multi_tenant})",
            loaded.origin.as_str()
        );
        return Ok(InstalledPool {
            backend: SandboxRoutingBackend::with_fallback_confinement(
                existing,
                sandbox,
                inputs.fallback_confinement,
            ),
            services: Some(PoolServices {
                admission,
                status,
                runtime: Some(runtime),
                providers: None,
            }),
        });
    };

    let mut members = Vec::with_capacity(file.providers.len() + 1);
    if let Some((exec, status, runtime)) = local {
        members.push(ProviderMember {
            id: LOCAL_PROVIDER_ID.to_string(),
            label: None,
            exec,
            status,
            runtime: Some(runtime),
            limits: None,
        });
    }
    for provider in &file.providers {
        members.push(remote_member(
            provider,
            Arc::clone(&admission) as Arc<dyn SandboxAdmission>,
            crate::docker::DockerSandboxConfig::remote(default_deployment_id)?,
            &inputs.lookups,
            data_dir,
        )?);
    }
    // A Host with exactly one remote provider places `auto` there without
    // the operator having to name it.
    let default_remote = file.default_provider_id.clone().or_else(|| {
        (file.providers.len() == 1).then(|| file.providers[0].id.clone())
    });
    let set = ProviderSet::new(members, default_remote)?;
    log::info!(
        "runtime environment sandboxes: on (providers {}, baseline {}, multi-tenant {multi_tenant})",
        set.member_ids().collect::<Vec<_>>().join(", "),
        loaded.origin.as_str()
    );
    Ok(InstalledPool {
        backend: SandboxRoutingBackend::with_fallback_confinement(
            existing,
            Arc::clone(&set) as Arc<dyn SandboxExecBackend>,
            inputs.fallback_confinement,
        ),
        services: Some(PoolServices {
            admission,
            status: Arc::clone(&set) as Arc<dyn SandboxDriverStatus>,
            runtime: Some(Arc::clone(&set) as Arc<dyn SandboxRuntimeControl>),
            providers: Some(set),
        }),
    })
}

/// The driver, as both halves the Host needs: the one that starts agents and
/// the one that answers what it can attest.
type Driver = (
    Arc<dyn SandboxExecBackend>,
    Arc<dyn SandboxDriverStatus>,
    Arc<dyn SandboxRuntimeControl>,
);

#[cfg(feature = "docker")]
fn docker_driver(
    admission: Arc<EnvironmentSandboxAdmission>,
    default_deployment_id: &str,
    data_dir: &Path,
) -> Result<Driver, String> {
    use cognia_external_agent::container_backend::bollard_api::BollardContainerApi;

    let api = BollardContainerApi::connect()?;
    let config = crate::docker::DockerSandboxConfig::from_env(default_deployment_id)?;
    let backend = crate::docker::DockerSandboxBackend::new(api, admission, config);
    backend.configure_retained_tasks(data_dir)?;
    Ok((
        Arc::clone(&backend) as Arc<dyn SandboxExecBackend>,
        Arc::clone(&backend) as Arc<dyn SandboxDriverStatus>,
        backend,
    ))
}

#[cfg(not(feature = "docker"))]
fn docker_driver(
    _admission: Arc<EnvironmentSandboxAdmission>,
    _default_deployment_id: &str,
    _data_dir: &Path,
) -> Result<Driver, String> {
    Err("the sandbox pool is enabled but this binary was built without the `docker` feature".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_external_agent::exec_backend::LocalProcessBackend;

    #[cfg(unix)]
    #[test]
    fn each_image_and_bundle_is_proven_on_its_own() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let digest = |fill: char| format!("sha256:{}", fill.to_string().repeat(64));
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, PermissionsExt::from_mode(0o755)).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let write = |name: &str, image: char, bundle: char, change: &[(&str, serde_json::Value)]| {
            let mut receipt = serde_json::json!({
                "path": "workspaceExecution", "hostId": "host", "deploymentGeneration": 3,
                "provider": "docker", "imageDigest": digest(image), "templateDigest": digest(bundle),
                "policyDigest": "rev-6", "kernelVersion": "6.1", "provedAtMs": now - 1_000,
                "expiresAtMs": now + 200_000, "storageHardQuotaEnforced": true,
                "localRunscMountVerified": true, "networkOffVerified": true,
                "providerFreezeAndReceiptVerified": false, "perRecipientStreamRevokeVerified": false,
            });
            for (field, value) in change {
                receipt[*field] = value.clone();
            }
            let file = root.join(name);
            std::fs::write(&file, receipt.to_string()).unwrap();
            std::fs::set_permissions(&file, PermissionsExt::from_mode(0o644)).unwrap();
        };
        let source = ProofSource {
            root: &root,
            owner: root.metadata().unwrap().uid(),
            host: "host",
            generation: 3,
            policy: "rev-6",
            kernel: "6.1",
        };
        let path = CapabilityPath::WorkspaceExecution;
        let proven = |image: char, bundle: char| {
            source
                .proof(path, |receipt| {
                    receipt.image_digest == digest(image) && receipt.template_digest == digest(bundle)
                })
                .map(|proof| (proof.image_digest, proof.template_digest))
        };
        let refused = |reason: &str| Err(reason.to_string());
        assert_eq!(proven('a', 'b'), refused("sandbox_probe_required"));

        // Two images with the current bundle and one with the retained one.
        write("workspaceExecution.json", 'a', 'b', &[]);
        write("workspaceExecution.python.json", 'c', 'b', &[]);
        write("workspaceExecution.retained.json", 'a', 'd', &[]);
        for (image, bundle) in [('a', 'b'), ('c', 'b'), ('a', 'd')] {
            assert_eq!(proven(image, bundle), Ok((digest(image), digest(bundle))));
        }
        // Both halves are proven, but not together.
        assert_eq!(proven('c', 'd'), refused("capability_proof_context_mismatch"));
        let mut combinations = source.combinations(path).unwrap();
        combinations.sort();
        assert_eq!(
            combinations,
            [('a', 'b'), ('a', 'd'), ('c', 'b')].map(|(i, b)| (digest(i), digest(b)))
        );
        // Proofs of one path open no other.
        let personal = source.proof(CapabilityPath::PersonalExecution, |_| true);
        assert_eq!(personal.unwrap_err(), "sandbox_probe_required");

        // One expires and says so; the others stay.
        write("workspaceExecution.python.json", 'c', 'b',
            &[("provedAtMs", (now - 240_000).into()), ("expiresAtMs", (now - 1).into())]);
        assert_eq!(proven('c', 'b'), refused("capability_proof_expired"));
        assert!(proven('a', 'b').is_ok() && proven('a', 'd').is_ok());

        // One nobody can trust neither counts nor closes the others.
        std::fs::set_permissions(root.join("workspaceExecution.retained.json"),
            PermissionsExt::from_mode(0o666)).unwrap();
        assert!(proven('a', 'd').is_err());
        assert!(proven('a', 'b').is_ok());
        for (field, value) in [("hostId", serde_json::json!("another")),
            ("deploymentGeneration", serde_json::json!(4)), ("policyDigest", serde_json::json!("rev-7")),
            ("kernelVersion", serde_json::json!("6.2"))] {
            write("workspaceExecution.json", 'a', 'b', &[(field, value)]);
            assert_eq!(proven('a', 'b'), refused("capability_proof_context_mismatch"), "{field}");
        }
        // A directory others may write to proves nothing.
        write("workspaceExecution.json", 'a', 'b', &[]);
        std::fs::set_permissions(&root, PermissionsExt::from_mode(0o777)).unwrap();
        assert_eq!(proven('a', 'b'), refused("sandbox_probe_untrusted"));
    }

    #[test]
    fn execution_proof_must_still_match_the_actual_runner_after_queueing() {
        use cognia_external_agent::spawn_authority::ExecutionEvidence;
        use std::time::{Duration, Instant};
        let now = Instant::now();
        let path = CapabilityPath::WorkspaceExecution;
        let mut proof = CapabilityProof {
            path, host_id: "host".into(), deployment_generation: 1, provider: "docker".into(),
            image_digest: format!("sha256:{}", "a".repeat(64)), policy_digest: "rev-42".into(),
            kernel_version: "linux".into(), storage_hard_quota_enforced: true,
            local_runsc_mount_verified: true, network_off_verified: true,
            provider_freeze_and_receipt_verified: false, per_recipient_stream_revoke_verified: false,
            template_digest: format!("sha256:{}", "b".repeat(64)),
            proved_at: now, expires_at: now + Duration::from_secs(60),
        };
        let evidence = ExecutionEvidence::Docker {
            image_digest: proof.image_digest.clone(), bundle_digest: proof.template_digest.clone(),
        };
        assert!(match_execution_proof(path, &proof, &evidence).is_ok());
        assert!(match_execution_proof(path, &proof, &ExecutionEvidence::Kubernetes).is_err());
        assert!(match_execution_proof(CapabilityPath::PersonalExecution, &proof, &evidence).is_err());
        let drift = format!("sha256:{}", "c".repeat(64));
        for changed in [
            CapabilityProof { image_digest: drift.clone(), ..proof.clone() },
            CapabilityProof { template_digest: drift, ..proof.clone() },
            CapabilityProof { provider: "remote".into(), ..proof.clone() },
            CapabilityProof { local_runsc_mount_verified: false, ..proof.clone() },
        ] {
            assert_eq!(match_execution_proof(path, &changed, &evidence), Err("capability_proof_context_mismatch"));
        }
        proof.expires_at = now;
        assert_eq!(match_execution_proof(path, &proof, &evidence), Err("capability_proof_expired"));
    }

    #[test]
    fn deployment_preflight_covers_every_branch_without_runtime_io() {
        use cognia_environment::{catalog::EnvironmentBaseline, spec::IsolationTier};
        let mut baseline = EnvironmentBaseline::disabled();
        let check = |baseline: &EnvironmentBaseline, multi_tenant, execution, runtime| {
            preflight(PreflightInput { baseline, multi_tenant, execution, runtime })
        };
        assert_eq!(check(&baseline, false, None, None).unwrap(), Preflight::Legacy);
        assert!(check(&baseline, true, Some("invalid"), None).unwrap_err().contains("COGNIA_EXECUTION"));
        assert_eq!(check(&baseline, true, Some("disabled"), None).unwrap(), Preflight::ControlPlaneOnly);
        assert!(check(&baseline, true, None, None).unwrap_err().contains("multiTenant"));
        baseline.multi_tenant = true;
        assert_eq!(check(&baseline, false, None, None).unwrap(), Preflight::Legacy);
        assert!(check(&baseline, true, None, None).unwrap_err().contains("sandboxPool.enabled"));
        baseline.sandbox_pool.enabled = true;
        assert!(check(&baseline, true, None, None).unwrap_err().contains("isolation"));
        baseline = load_baseline_from(&BaselineInputs {
            sandbox_pool_enabled: Some("true".into()),
            runner_image: Some(format!("ghcr.io/acme/runner@sha256:{}", "1".repeat(64))),
            agent_bundle_image: Some(format!("ghcr.io/acme/bundle@sha256:{}", "2".repeat(64))),
            ..BaselineInputs::default()
        }).unwrap().baseline;
        baseline.multi_tenant = true;
        baseline.isolation_floor = IsolationTier::Gvisor;
        baseline.validate().unwrap();
        assert_eq!(check(&baseline, true, None, None).unwrap(), Preflight::ProbeRuntime);
        assert!(check(&baseline, true, None, Some(Err("daemon offline"))).unwrap_err().contains("daemon offline"));
        assert!(check(&baseline, true, None, Some(Ok(&[]))).unwrap_err().contains("isolationFloor"));
        assert!(check(&baseline, true, None, Some(Ok(&[IsolationTier::Container]))).is_err());
        assert_eq!(check(&baseline, true, None, Some(Ok(&[IsolationTier::Gvisor]))).unwrap(), Preflight::Ready);
        assert_eq!(check(&baseline, true, None, Some(Ok(&[IsolationTier::Vm]))).unwrap(), Preflight::Ready);
        baseline.isolation_floor = IsolationTier::Vm;
        assert!(check(&baseline, true, None, Some(Ok(&[IsolationTier::Gvisor]))).is_err());
        assert_eq!(check(&baseline, false, Some("disabled"), Some(Err("must not probe"))).unwrap(), Preflight::ControlPlaneOnly);
        assert_eq!(check(&baseline, false, None, Some(Err("must not probe"))).unwrap(), Preflight::Legacy);
    }

    #[tokio::test]
    async fn control_plane_only_does_not_read_a_baseline_or_install_a_pool() {
        let dir = tempfile::tempdir().unwrap();
        let existing: Arc<dyn ExecBackend> = Arc::new(cognia_external_agent::exec_backend::DisabledExecBackend);
        let pool = install_for_deployment(existing.clone(), dir.path(), "deployment", true, Some("disabled")).await.unwrap();
        assert!(Arc::ptr_eq(&existing, &pool.backend));
        assert!(pool.services.is_none());
        assert_eq!(pool.backend.kind(), "disabled");
        assert!(pool.backend.list().await.is_empty());
        assert!(pool.backend.reap_orphans().await.unwrap().is_empty());
        assert!(!dir.path().join(STORE_FILE).exists());
    }

    /// `expect_err` needs `Debug` on the success type, and an execution
    /// backend is a trait object.
    fn refusal(result: Result<Arc<dyn ExecBackend>, String>, expectation: &str) -> String {
        match result {
            Ok(_) => panic!("{expectation}"),
            Err(error) => error,
        }
    }

    fn inputs(switch: Option<&str>) -> BaselineInputs {
        BaselineInputs {
            sandbox_pool_enabled: switch.map(str::to_string),
            ..BaselineInputs::default()
        }
    }

    /// The off path returns the caller's own backend, not a wrapper that
    /// happens to behave the same: a router installed on a pool-off
    /// deployment is the one way this slice could change existing behaviour.
    #[test]
    fn a_deployment_that_set_nothing_gets_its_own_backend_back() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let existing: Arc<dyn ExecBackend> = LocalProcessBackend::new();
        let wrapped =
            wrap_exec_backend_with(Arc::clone(&existing), &inputs(None), dir.path(), "dep1")
                .expect("an unconfigured deployment boots");
        assert!(Arc::ptr_eq(&existing, &wrapped));
        assert!(!wrapped.routes_sandboxes());
        // Nothing was created beside it either.
        assert!(!dir.path().join(STORE_FILE).exists());
    }

    /// The companion API's "the pool is off" answer comes from this `None`,
    /// not from a second reading of the switch — so an off deployment must
    /// hand out no services at all, including no open store handle.
    #[test]
    fn an_off_deployment_exposes_no_pool_services() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let pool = install_with(
            LocalProcessBackend::new(),
            &inputs(None),
            dir.path(),
            "dep1",
        )
        .expect("an unconfigured deployment boots");
        assert!(pool.services.is_none());
    }

    /// An explicit `off` is still the off path, and still refuses nothing.
    #[test]
    fn an_explicit_off_switch_needs_no_catalog() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let existing: Arc<dyn ExecBackend> = LocalProcessBackend::new();
        let wrapped = wrap_exec_backend_with(
            Arc::clone(&existing),
            &inputs(Some("false")),
            dir.path(),
            "d",
        )
        .expect("an explicitly disabled pool boots");
        assert!(Arc::ptr_eq(&existing, &wrapped));
    }

    #[test]
    fn the_switch_on_without_a_catalog_refuses_boot() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let error = refusal(
            wrap_exec_backend_with(
                LocalProcessBackend::new(),
                &inputs(Some("1")),
                dir.path(),
                "d",
            ),
            "an operator asking for sandboxes must not be ignored",
        );
        assert!(
            error.starts_with("baseline_pool_without_catalog:"),
            "{error}"
        );
    }

    #[test]
    fn an_unreadable_switch_refuses_boot_rather_than_defaulting_to_off() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let error = refusal(
            wrap_exec_backend_with(
                LocalProcessBackend::new(),
                &inputs(Some("maybe")),
                dir.path(),
                "d",
            ),
            "a switch nobody can read is not a switch that is off",
        );
        assert!(error.starts_with("baseline_env_invalid:"), "{error}");
    }

    /// The pool on in a binary with no driver is refused, not downgraded.
    #[cfg(not(feature = "docker"))]
    #[test]
    fn the_switch_on_without_a_driver_refuses_boot() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let error = refusal(
            wrap_exec_backend_with(
                LocalProcessBackend::new(),
                &BaselineInputs {
                    sandbox_pool_enabled: Some("1".to_string()),
                    runner_image: Some(format!("ghcr.io/acme/runner@sha256:{}", "1".repeat(64))),
                    agent_bundle_image: Some(format!(
                        "ghcr.io/acme/bundle@sha256:{}",
                        "2".repeat(64)
                    )),
                    ..BaselineInputs::default()
                },
                dir.path(),
                "dep1",
            ),
            "a build with no driver cannot serve sandboxes",
        );
        assert!(
            error.contains("built without the `docker` feature"),
            "{error}"
        );
    }

    fn desktop_pool(
        dir: &Path,
        providers: SandboxProvidersFile,
    ) -> Result<InstalledPool, String> {
        let settings = crate::desktop::DesktopRemoteSandboxes {
            version: 1,
            providers: providers.clone(),
            registry_allowlist: Vec::new(),
            local_docker_enabled: false,
        };
        let bundle = crate::desktop::pinned_bundle(Some(&format!(
            "ghcr.io/cognia/agent-bundle:v2.0.0@sha256:{}",
            "c".repeat(64)
        )));
        let baseline = crate::desktop::write_baseline(dir, &settings, bundle).unwrap();
        let none = |_: &str| None;
        let secrets = |id: &str| (id == "remote-sandbox:cloud").then(|| "e2b_test_key".to_string());
        install_with_inputs(
            LocalProcessBackend::new(),
            PoolInputs {
                baseline: BaselineInputs {
                    baseline_file: Some(baseline),
                    ..BaselineInputs::default()
                },
                providers: Some(providers),
                lookups: CredentialLookups {
                    env: &none,
                    secrets: &secrets,
                },
                local: LocalDriver::None,
                device_approvals: true,
                fallback_confinement: None,
            },
            dir,
            "dep1",
        )
    }

    fn cloud_provider() -> SandboxProvidersFile {
        SandboxProvidersFile::parse(
            br#"{"version":1,"providers":[{"id":"cloud","kind":"e2b",
                "credential":{"secretId":"remote-sandbox:cloud"},"settings":{}}]}"#,
        )
        .expect("a valid providers file")
    }

    fn install_refusal(result: Result<InstalledPool, String>, expectation: &str) -> String {
        match result {
            Ok(_) => panic!("{expectation}"),
            Err(error) => error,
        }
    }

    /// Providers with the pool off are an operator asking for sandboxes
    /// that would never start.
    #[test]
    fn providers_with_the_pool_off_refuse_boot() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let none = |_: &str| None;
        let error = install_refusal(
            install_with_inputs(
                LocalProcessBackend::new(),
                PoolInputs {
                    baseline: inputs(Some("false")),
                    providers: Some(cloud_provider()),
                    lookups: CredentialLookups {
                        env: &none,
                        secrets: &none,
                    },
                    local: LocalDriver::IfBuilt,
                    device_approvals: false,
                    fallback_confinement: None,
                },
                dir.path(),
                "dep1",
            ),
            "configured providers cannot be silently ignored",
        );
        assert!(error.starts_with("sandbox_providers_without_pool:"), "{error}");
    }

    /// An empty providers file is no providers: the off path is unchanged.
    #[test]
    fn an_empty_providers_file_keeps_the_off_path() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let none = |_: &str| None;
        let existing: Arc<dyn ExecBackend> = LocalProcessBackend::new();
        let pool = install_with_inputs(
            Arc::clone(&existing),
            PoolInputs {
                baseline: inputs(None),
                providers: Some(SandboxProvidersFile::empty()),
                lookups: CredentialLookups {
                    env: &none,
                    secrets: &none,
                },
                local: LocalDriver::IfBuilt,
                device_approvals: false,
                fallback_confinement: None,
            },
            dir.path(),
            "dep1",
        )
        .expect("an empty providers file boots");
        assert!(Arc::ptr_eq(&existing, &pool.backend));
        assert!(pool.services.is_none());
    }

    #[cfg(not(feature = "e2b"))]
    #[test]
    fn a_provider_kind_this_binary_lacks_refuses_boot_by_name() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let error = install_refusal(
            desktop_pool(dir.path(), cloud_provider()),
            "a provider this build cannot reach must not be dropped",
        );
        assert!(error.contains("provider cloud"), "{error}");
        assert!(error.contains("built without the `e2b` provider"), "{error}");
    }

    #[cfg(feature = "e2b")]
    #[tokio::test]
    async fn a_desktop_installs_a_remote_only_provider_set() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let pool = desktop_pool(dir.path(), cloud_provider()).expect("a desktop pool installs");
        assert!(pool.backend.routes_sandboxes());
        let services = pool.services.expect("the pool is on");
        assert!(services.admission.device_approvals());
        let set = services.providers.expect("remote providers form a set");
        assert!(!set.has_local());
        // The only remote provider is the default without being named.
        assert_eq!(set.default_remote(), Some("cloud"));
        assert_eq!(services.status.driver(), "e2b");
    }

    #[test]
    fn a_missing_provider_credential_refuses_boot() {
        let dir = tempfile::tempdir().expect("a temp data dir");
        let mut file = cloud_provider();
        file.providers[0].credential = Some(crate::providers::CredentialSource::SecretId(
            "remote-sandbox:missing".into(),
        ));
        let error = install_refusal(
            desktop_pool(dir.path(), file),
            "a provider without its credential cannot run",
        );
        assert!(error.contains("provider_credential_missing"), "{error}");
    }
}
