//! Cloud-neutral deployment contracts shared by the controller and deploy agent.

use serde::{Deserialize, Serialize};
use url::Url;

pub mod agent_protocol;

const IMMUTABLE_DIGEST_LEN: usize = 64;

/// Top-level deployment target manifest describing a managed Cognia deployment.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeploymentTarget {
    #[serde(rename = "apiVersion")]
    pub api_version: DeploymentApiVersion,
    pub kind: DeploymentKind,
    pub metadata: DeploymentMetadata,
    pub spec: DeploymentSpec,
}

/// Supported API schema versions for [`DeploymentTarget`] manifests.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum DeploymentApiVersion {
    #[serde(rename = "deploy.cognia.dev/v1alpha1")]
    V1Alpha1,
}

/// Resource kind discriminator for deployment target manifests.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum DeploymentKind {
    DeploymentTarget,
}

/// Identifying metadata for a deployment target.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeploymentMetadata {
    pub id: String,
    pub label: String,
}

/// Full desired-state specification for a deployment target, validated against its topology.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeploymentSpec {
    pub topology: DeploymentTopology,
    pub public_url: Url,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compose: Option<ComposePlatformConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kubernetes: Option<KubernetesPlatformConfig>,
    pub controller: ControllerConfig,
    pub identity: IdentityConfig,
    pub object_store: ObjectStoreConfig,
    pub snapshots: SnapshotConfig,
    pub tls: TlsConfig,
    pub secrets: SecretConfig,
    pub images: ImageConfig,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawDeploymentSpec {
    topology: DeploymentTopology,
    public_url: Url,
    compose: Option<ComposePlatformConfig>,
    kubernetes: Option<KubernetesPlatformConfig>,
    controller: ControllerConfig,
    identity: IdentityConfig,
    object_store: ObjectStoreConfig,
    snapshots: SnapshotConfig,
    tls: TlsConfig,
    secrets: SecretConfig,
    images: ImageConfig,
}

impl<'de> Deserialize<'de> for DeploymentSpec {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = RawDeploymentSpec::deserialize(deserializer)?;
        match (
            raw.topology,
            raw.compose.is_some(),
            raw.kubernetes.is_some(),
        ) {
            (DeploymentTopology::Compose, true, false)
            | (DeploymentTopology::Kubernetes, false, true) => {}
            (DeploymentTopology::Compose, false, _) => {
                return Err(serde::de::Error::custom(
                    "compose configuration is required for compose topology",
                ));
            }
            (DeploymentTopology::Kubernetes, _, false) => {
                return Err(serde::de::Error::custom(
                    "kubernetes configuration is required for kubernetes topology",
                ));
            }
            (DeploymentTopology::Compose, true, true) => {
                return Err(serde::de::Error::custom(
                    "kubernetes configuration is not allowed for compose topology",
                ));
            }
            (DeploymentTopology::Kubernetes, true, true) => {
                return Err(serde::de::Error::custom(
                    "compose configuration is not allowed for kubernetes topology",
                ));
            }
        }
        Ok(Self {
            topology: raw.topology,
            public_url: raw.public_url,
            compose: raw.compose,
            kubernetes: raw.kubernetes,
            controller: raw.controller,
            identity: raw.identity,
            object_store: raw.object_store,
            snapshots: raw.snapshots,
            tls: raw.tls,
            secrets: raw.secrets,
            images: raw.images,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComposePlatformConfig {
    pub project_name: String,
    pub deployment_root: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KubernetesPlatformConfig {
    pub namespace: String,
    pub ingress_class_name: String,
    pub storage_class_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_class_name: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeploymentTopology {
    Compose,
    Kubernetes,
}

/// The provider names one topology's driver accepts in a [`DeploymentTarget`].
#[derive(Clone, Copy, Debug)]
pub struct SupportedProviders {
    pub snapshots: &'static [&'static str],
    pub secrets: &'static [&'static str],
    pub tls: &'static [&'static str],
}

impl DeploymentTopology {
    pub const ALL: [Self; 2] = [Self::Compose, Self::Kubernetes];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Compose => "compose",
            Self::Kubernetes => "kubernetes",
        }
    }

    /// The one capability matrix: the deploy agent's drivers refuse a target by
    /// it, production certification reports against it, and the controller
    /// serves it to clients. Add an entry only together with the driver code
    /// that carries it out.
    pub const fn supported_providers(self) -> SupportedProviders {
        match self {
            Self::Compose => SupportedProviders {
                snapshots: &["external-command", "none"],
                secrets: &["file"],
                tls: &["existing", "acme-http01", "ingress"],
            },
            Self::Kubernetes => SupportedProviders {
                snapshots: &["kubernetes-csi"],
                secrets: &["kubernetes"],
                tls: &["ingress", "existing"],
            },
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControllerConfig {
    pub url: Url,
    pub credential_ref: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IdentityConfig {
    pub provider: OidcProvider,
    pub issuer: Url,
    pub audience: String,
    pub tenant_claim: String,
    pub scopes: IdentityScopes,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum OidcProvider {
    #[serde(rename = "oidc")]
    Oidc,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct IdentityScopes {
    pub read: String,
    pub operate: String,
    pub admin: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObjectStoreConfig {
    pub provider: S3Provider,
    pub endpoint: Url,
    pub region: String,
    pub bucket: String,
    pub path_style: bool,
    pub credential_ref: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum S3Provider {
    #[serde(rename = "s3-compatible")]
    S3Compatible,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "provider", rename_all = "kebab-case", deny_unknown_fields)]
pub enum SnapshotConfig {
    KubernetesCsi {
        #[serde(rename = "className")]
        class_name: String,
    },
    ExternalCommand {
        #[serde(rename = "adapterRef")]
        adapter_ref: String,
    },
    None,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "provider", rename_all = "kebab-case", deny_unknown_fields)]
pub enum TlsConfig {
    Ingress {
        #[serde(rename = "secretRef")]
        secret_ref: String,
    },
    AcmeHttp01,
    AcmeDns01 {
        #[serde(rename = "credentialRef")]
        credential_ref: String,
    },
    Existing {
        #[serde(rename = "secretRef")]
        secret_ref: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "provider", rename_all = "kebab-case", deny_unknown_fields)]
pub enum SecretConfig {
    File {
        #[serde(rename = "rootRef")]
        root_ref: String,
    },
    Kubernetes {
        #[serde(rename = "rootRef")]
        root_ref: String,
    },
    Vault {
        #[serde(rename = "rootRef")]
        root_ref: String,
    },
    AwsSecretsManager {
        #[serde(rename = "rootRef")]
        root_ref: String,
    },
}

impl SnapshotConfig {
    pub const fn provider(&self) -> &'static str {
        match self {
            Self::KubernetesCsi { .. } => "kubernetes-csi",
            Self::ExternalCommand { .. } => "external-command",
            Self::None => "none",
        }
    }
}

impl TlsConfig {
    pub const fn provider(&self) -> &'static str {
        match self {
            Self::Ingress { .. } => "ingress",
            Self::AcmeHttp01 => "acme-http01",
            Self::AcmeDns01 { .. } => "acme-dns01",
            Self::Existing { .. } => "existing",
        }
    }
}

impl SecretConfig {
    pub const fn provider(&self) -> &'static str {
        match self {
            Self::File { .. } => "file",
            Self::Kubernetes { .. } => "kubernetes",
            Self::Vault { .. } => "vault",
            Self::AwsSecretsManager { .. } => "aws-secrets-manager",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageConfig {
    pub server: String,
    pub runner: String,
    pub workspace_runtime: String,
    /// The agent bundle injected into project images (ADR-0183), the fourth
    /// release image. Optional because the sandbox pool is off by default: a
    /// deployment that never runs project runtime environments has no bundle,
    /// and its target serializes exactly as it did before the field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_bundle: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ProductionCertificationIssue {
    MutableImage {
        image: &'static str,
    },
    SnapshotProviderMissing,
    /// No driver of this topology accepts the provider, so a deploy of the
    /// target is refused on the host.
    UnsupportedProvider {
        field: &'static str,
        provider: &'static str,
        topology: &'static str,
    },
}

impl DeploymentTarget {
    pub fn production_certification_issues(&self) -> Vec<ProductionCertificationIssue> {
        let mut issues = Vec::new();
        // An absent bundle is not an issue (the pool is opt-in); a present one
        // must be pinned like every other release image.
        for (name, image) in [
            ("server", Some(self.spec.images.server.as_str())),
            ("runner", Some(self.spec.images.runner.as_str())),
            (
                "workspaceRuntime",
                Some(self.spec.images.workspace_runtime.as_str()),
            ),
            ("agentBundle", self.spec.images.agent_bundle.as_deref()),
        ]
        .into_iter()
        .filter_map(|(name, image)| image.map(|image| (name, image)))
        {
            if !is_digest_image(image) {
                issues.push(ProductionCertificationIssue::MutableImage { image: name });
            }
        }
        if matches!(self.spec.snapshots, SnapshotConfig::None) {
            issues.push(ProductionCertificationIssue::SnapshotProviderMissing);
        }
        issues.extend(self.unsupported_providers().into_iter().filter(|issue| {
            // Already reported as the missing provider it is.
            !matches!(issue, ProductionCertificationIssue::UnsupportedProvider { provider, .. } if *provider == "none")
        }));
        issues
    }

    /// The providers this target names that its topology's driver refuses.
    pub fn unsupported_providers(&self) -> Vec<ProductionCertificationIssue> {
        let topology = self.spec.topology;
        let supported = topology.supported_providers();
        [
            (
                "snapshots",
                self.spec.snapshots.provider(),
                supported.snapshots,
            ),
            ("secrets", self.spec.secrets.provider(), supported.secrets),
            ("tls", self.spec.tls.provider(), supported.tls),
        ]
        .into_iter()
        .filter(|(_, provider, accepted)| !accepted.contains(provider))
        .map(
            |(field, provider, _)| ProductionCertificationIssue::UnsupportedProvider {
                field,
                provider,
                topology: topology.as_str(),
            },
        )
        .collect()
    }

    pub fn snapshot_class_name(&self) -> Option<&str> {
        match &self.spec.snapshots {
            SnapshotConfig::KubernetesCsi { class_name } => Some(class_name),
            _ => None,
        }
    }

    pub fn snapshot_adapter_ref(&self) -> Option<&str> {
        match &self.spec.snapshots {
            SnapshotConfig::ExternalCommand { adapter_ref } => Some(adapter_ref),
            _ => None,
        }
    }
}

fn is_digest_image(image: &str) -> bool {
    image_digest(image).is_some()
}

/// The `sha256:<hex>` digest an image reference is pinned to, lowercased, or
/// `None` for a tag-only or malformed reference. Two references to the same
/// bundle can differ in tag (`repo:v1@sha256:…` and `repo@sha256:…`), so bundle
/// identity compares this rather than the whole string.
pub fn image_digest(image: &str) -> Option<String> {
    let (_, digest) = image.rsplit_once("@sha256:")?;
    (digest.len() == IMMUTABLE_DIGEST_LEN && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| format!("sha256:{}", digest.to_ascii_lowercase()))
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperationKind {
    Preflight,
    Deploy,
    Upgrade,
    Rollback,
    Backup,
    Restore,
    RotateKey,
    CollectStatus,
    CollectLogs,
}

impl OperationKind {
    pub fn requires_admin_lease(self) -> bool {
        matches!(self, Self::Rollback | Self::Restore | Self::RotateKey)
    }

    /// Only reads the target, so running it again after a lost result is harmless.
    pub fn is_read_only(self) -> bool {
        matches!(
            self,
            Self::Preflight | Self::CollectStatus | Self::CollectLogs
        )
    }

    /// Decides which release the target runs.
    pub fn activates_release(self) -> bool {
        matches!(self, Self::Deploy | Self::Upgrade | Self::Rollback)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    Queued,
    Validating,
    Preparing,
    Executing,
    Verifying,
    /// An agent was given the operation and has not said how it ended. It may
    /// have changed the target, so it is neither cancellable nor put back in the
    /// queue, and it holds the target until that agent reports the result it
    /// saved under this operation id or an operator closes it.
    Reconciling,
    Succeeded,
    Failed,
    RolledBack,
    RollbackFailed,
    Cancelled,
}

impl OperationState {
    pub fn can_transition_to(self, next: Self) -> bool {
        use OperationState as S;
        matches!(
            (self, next),
            (S::Queued, S::Validating | S::Failed | S::Cancelled)
                | (S::Validating, S::Preparing | S::Failed | S::Cancelled)
                | (S::Preparing, S::Executing | S::Failed | S::Cancelled)
                | (
                    S::Executing,
                    S::Verifying
                        | S::Reconciling
                        | S::Failed
                        | S::RolledBack
                        | S::RollbackFailed
                )
                | (
                    S::Verifying,
                    S::Succeeded
                        | S::Reconciling
                        | S::Failed
                        | S::RolledBack
                        | S::RollbackFailed
                )
                | (
                    S::Reconciling,
                    S::Succeeded | S::Failed | S::RolledBack | S::RollbackFailed
                )
        )
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded
                | Self::Failed
                | Self::RolledBack
                | Self::RollbackFailed
                | Self::Cancelled
        )
    }
}
