//! Before it pulls, the agent checks that the release's image was built by
//! Cognia's release workflow from the commit the signed catalog names
//! (ADR-0265 §2).
//!
//! The catalog pins the image index; BuildKit attached its SLSA provenance
//! to that index, so the agent reads it straight from the registry it is
//! about to pull from and applies the rule the signer applied
//! ([`cognia_update_catalog::provenance`]). A digest that names one
//! platform's manifest, a registry mirror that flattened the index, or a
//! build from anywhere but the release workflow is refused with a stable code
//! the owner's device explains (`provenance_missing`, `provenance_mismatch`).

use std::path::PathBuf;

use async_trait::async_trait;
use cognia_environment::image::ImageReference;
use cognia_environment::registry::attestation::SLSA_PROVENANCE_PREFIX;
use cognia_environment::registry::http::ReqwestTransport;
use cognia_environment::registry::manifest::Platform;
use cognia_environment::registry::{RegistryClient, RegistryCredentials, RegistryEndpoint};
use cognia_update_catalog::provenance::{admit_provenance, ProvenanceRefusal, ReleaseBuilder};
use cognia_update_catalog::{HostArtifact, HostRelease};

/// Why the agent refused a request: what happened, and for a refusal the
/// owner's device explains in its own words, its stable code
/// (`cognia_host_service::update_agent::REFUSAL_CODES`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub error: String,
    pub code: Option<&'static str>,
}

impl From<String> for Refusal {
    fn from(error: String) -> Self {
        Self { error, code: None }
    }
}

impl From<&str> for Refusal {
    fn from(error: &str) -> Self {
        Self::from(error.to_string())
    }
}

impl From<ProvenanceRefusal> for Refusal {
    fn from(refusal: ProvenanceRefusal) -> Self {
        Self {
            code: Some(refusal.code()),
            error: refusal.to_string(),
        }
    }
}

/// Whether a release's image may be pulled.
#[async_trait]
pub trait ProvenanceCheck: Send + Sync {
    async fn admit(&self, release: &HostRelease) -> Result<(), Refusal>;
}

/// `oci-full-amd64` → linux/amd64.
pub fn platform_of(target: &str) -> Option<Platform> {
    let architecture = target.strip_prefix("oci-")?.rsplit('-').next()?;
    matches!(architecture, "amd64" | "arm64").then(|| Platform::linux(architecture))
}

/// The check against the registry the release is pulled from.
pub struct RegistryProvenance {
    builder: ReleaseBuilder,
    /// Docker's client config, for a registry that needs credentials (the
    /// same file `docker compose pull` reads).
    docker_config: Option<PathBuf>,
}

impl RegistryProvenance {
    pub fn new(builder: ReleaseBuilder, docker_config: Option<PathBuf>) -> Self {
        Self {
            builder,
            docker_config,
        }
    }

    /// `$DOCKER_CONFIG/config.json`, else `$HOME/.docker/config.json`.
    pub fn docker_config_path(lookup: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
        lookup("DOCKER_CONFIG")
            .filter(|dir| !dir.trim().is_empty())
            .map(|dir| PathBuf::from(dir).join("config.json"))
            .or_else(|| {
                lookup("HOME")
                    .filter(|home| !home.trim().is_empty())
                    .map(|home| PathBuf::from(home).join(".docker").join("config.json"))
            })
    }

    fn credentials(&self) -> Result<RegistryCredentials, String> {
        match &self.docker_config {
            Some(path) if path.exists() => RegistryCredentials::load_file(path)
                .map_err(|error| format!("cannot read registry credentials: {error}")),
            _ => Ok(RegistryCredentials::empty()),
        }
    }
}

#[async_trait]
impl ProvenanceCheck for RegistryProvenance {
    async fn admit(&self, release: &HostRelease) -> Result<(), Refusal> {
        let HostArtifact::Image {
            repository, digest, ..
        } = &release.artifact
        else {
            return Err("the release is not a server image".into());
        };
        let platform = platform_of(&release.target)
            .ok_or_else(|| format!("{} is not an image target", release.target))?;
        let reference = ImageReference::parse(&format!("{repository}@{digest}"))
            .map_err(|error| format!("the release names an unreadable image: {error}"))?;
        let endpoint = RegistryEndpoint {
            registry: reference.registry.clone(),
            insecure: false,
        };
        let client = RegistryClient::new(ReqwestTransport::default(), self.credentials()?);
        let attestations = client
            .read_attestations(
                &endpoint,
                &reference.repository,
                digest,
                &platform,
                SLSA_PROVENANCE_PREFIX,
            )
            .await
            .map_err(|error| {
                format!("could not read the build provenance of {repository}@{digest}: {error}")
            })?;
        if !attestations.is_index {
            return Err(ProvenanceRefusal::Missing(format!(
                "{repository}@{digest} is one platform's manifest, not the image index its provenance is attached to"
            ))
            .into());
        }
        admit_provenance(
            &attestations.statements,
            &attestations.manifest_digest,
            &release.source_revision,
            &self.builder,
        )
        .map_err(Refusal::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_image_target_names_its_platform() {
        assert_eq!(
            platform_of("oci-full-amd64"),
            Some(Platform::linux("amd64"))
        );
        assert_eq!(
            platform_of("oci-slim-arm64"),
            Some(Platform::linux("arm64"))
        );
        assert_eq!(platform_of("darwin-arm64"), None);
        assert_eq!(platform_of("oci-full-riscv64"), None);
    }

    #[test]
    fn reads_dockers_own_client_config() {
        let lookup = |pairs: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| v.to_string())
            }
        };
        assert_eq!(
            RegistryProvenance::docker_config_path(lookup(&[
                ("DOCKER_CONFIG", "/etc/docker-client"),
                ("HOME", "/var/lib/cognia-host-updates"),
            ])),
            Some(PathBuf::from("/etc/docker-client/config.json"))
        );
        assert_eq!(
            RegistryProvenance::docker_config_path(lookup(&[(
                "HOME",
                "/var/lib/cognia-host-updates"
            )])),
            Some(PathBuf::from(
                "/var/lib/cognia-host-updates/.docker/config.json"
            ))
        );
        assert_eq!(RegistryProvenance::docker_config_path(lookup(&[])), None);
    }

    #[test]
    fn a_provenance_refusal_keeps_its_code() {
        let refusal = Refusal::from(ProvenanceRefusal::Mismatch("built elsewhere".into()));
        assert_eq!(refusal.code, Some("provenance_mismatch"));
        assert_eq!(refusal.error, "provenance_mismatch: built elsewhere");
        assert_eq!(Refusal::from("plain").code, None);
    }

    #[tokio::test]
    async fn an_archive_release_is_refused() {
        let release = HostRelease {
            version: "1.5.0".into(),
            channel: "stable".into(),
            target: "darwin-arm64".into(),
            criticality: "routine".into(),
            released_at: None,
            release_notes: None,
            contract_version: 3,
            catalog_hash: "c".repeat(64),
            source_revision: "0".repeat(40),
            artifact: HostArtifact::Archive {
                url: "https://example.test/a.tar.gz".into(),
                sha256: "a".repeat(64),
                size_bytes: None,
            },
            rollout: None,
        };
        let check = RegistryProvenance::new(ReleaseBuilder::default(), None);
        assert_eq!(check.admit(&release).await.unwrap_err().code, None);
    }
}
