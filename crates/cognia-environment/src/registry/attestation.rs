//! Reading what BuildKit attached to an image (ADR-0265 §2, §3).
//!
//! A BuildKit build pushed with `provenance` or `sbom` is an image index whose
//! runnable manifests are joined by one *attestation manifest* per platform:
//! platform `unknown/unknown`, annotated `vnd.docker.reference.type:
//! attestation-manifest` and `vnd.docker.reference.digest: <platform
//! manifest>`. Its layers are in-toto statements
//! (`application/vnd.in-toto+json`), each annotated with its
//! `in-toto.io/predicate-type`: SLSA provenance, an SPDX SBOM.
//!
//! The index digest covers the attestation manifests and they cover their
//! layers, so a digest pinned elsewhere (the signed update catalog) pins the
//! statements too: every hop here is verified against the digest that named
//! it. Nothing is signed separately and nothing here judges a statement; the
//! caller decides what it must say.

use serde_json::Value;

use super::manifest::{
    self, attestation_layers, index_descriptors, Descriptor, Platform, REFERENCE_TYPE_ANNOTATION,
};
use super::{RegistryClient, RegistryEndpoint, RegistryError, RegistryTransport};

/// `vnd.docker.reference.type` of an attestation manifest.
pub const ATTESTATION_MANIFEST: &str = "attestation-manifest";
/// The platform manifest an attestation manifest describes.
pub const REFERENCE_DIGEST_ANNOTATION: &str = "vnd.docker.reference.digest";
/// The media type of one in-toto statement layer.
pub const IN_TOTO_MEDIA_TYPE: &str = "application/vnd.in-toto+json";
/// The annotation naming a statement layer's predicate type.
pub const PREDICATE_TYPE_ANNOTATION: &str = "in-toto.io/predicate-type";
/// SLSA provenance, any version (`v0.2`, `v1`).
pub const SLSA_PROVENANCE_PREFIX: &str = "https://slsa.dev/provenance/";
/// An SPDX SBOM.
pub const SPDX_PREDICATE: &str = "https://spdx.dev/Document";

/// A `mode=max` provenance holds the whole build graph; generous, still bounded.
const MAX_STATEMENT_BYTES: usize = 32 * 1024 * 1024;

/// What an image index says about one platform's build.
#[derive(Debug, Clone, PartialEq)]
pub struct Attestations {
    /// The digest asked for, verified against the bytes served.
    pub index_digest: String,
    /// Whether that digest names an index. A single-platform manifest
    /// carries no attestations at all.
    pub is_index: bool,
    /// The platform manifest the statements describe (the index digest
    /// itself when it is not an index).
    pub manifest_digest: String,
    /// The statements whose predicate type starts with the prefix asked for,
    /// parsed, in the attestation manifest's layer order. Empty when the
    /// index has no attestation manifest for the platform.
    pub statements: Vec<Value>,
}

fn is_attestation(descriptor: &Descriptor) -> bool {
    descriptor
        .annotations
        .get(REFERENCE_TYPE_ANNOTATION)
        .is_some_and(|kind| kind == ATTESTATION_MANIFEST)
}

impl<T: RegistryTransport + Sync> RegistryClient<T> {
    /// The in-toto statements attached for `platform` to the image index
    /// `digest` of `repository`, whose predicate type starts with
    /// `predicate_prefix` ([`SLSA_PROVENANCE_PREFIX`], [`SPDX_PREDICATE`]).
    ///
    /// The index, the attestation manifest and each statement are verified
    /// against the digest that named them. An index without the platform is
    /// [`RegistryError::PlatformUnavailable`]; an index without attestations
    /// for it, or a digest that names a single manifest, answers with no
    /// statements, for the caller to refuse.
    pub async fn read_attestations(
        &self,
        endpoint: &RegistryEndpoint,
        repository: &str,
        digest: &str,
        platform: &Platform,
        predicate_prefix: &str,
    ) -> Result<Attestations, RegistryError> {
        crate::image::validate_digest(digest).map_err(|error| RegistryError::ResponseInvalid {
            message: format!("image digest: {error}"),
        })?;
        let mut session = self.open_session(endpoint, repository)?;
        let top = session.get_manifest(digest).await?;
        manifest::verify_content(digest, None, &top.body)?;
        let index_digest = digest.to_ascii_lowercase();
        let Some(descriptors) = index_descriptors(top.content_type.as_deref(), &top.body)? else {
            return Ok(Attestations {
                manifest_digest: index_digest.clone(),
                index_digest,
                is_index: false,
                statements: Vec::new(),
            });
        };

        let runnable = descriptors
            .iter()
            .filter(|descriptor| !is_attestation(descriptor))
            .find(|descriptor| {
                descriptor.platform.as_ref().is_some_and(|offered| {
                    offered.os != "unknown" && platform.accepts(&Platform::from(offered))
                })
            })
            .ok_or_else(|| RegistryError::PlatformUnavailable {
                reference: format!("{}/{repository}@{index_digest}", endpoint.registry),
            })?;
        let manifest_digest = runnable.digest.to_ascii_lowercase();
        let attestation = descriptors.iter().filter(|d| is_attestation(d)).find(|d| {
            d.annotations
                .get(REFERENCE_DIGEST_ANNOTATION)
                .is_some_and(|named| named.eq_ignore_ascii_case(&manifest_digest))
        });
        let Some(attestation) = attestation else {
            return Ok(Attestations {
                index_digest,
                is_index: true,
                manifest_digest,
                statements: Vec::new(),
            });
        };

        let child = session.get_manifest(&attestation.digest).await?;
        manifest::verify_content(&attestation.digest, Some(attestation.size), &child.body)?;
        let mut statements = Vec::new();
        for layer in attestation_layers(&child.body)? {
            let in_toto = layer.media_type.as_deref() == Some(IN_TOTO_MEDIA_TYPE);
            let wanted = layer
                .annotations
                .get(PREDICATE_TYPE_ANNOTATION)
                .is_some_and(|predicate| predicate.starts_with(predicate_prefix));
            if !in_toto || !wanted {
                continue;
            }
            if layer.size > MAX_STATEMENT_BYTES as i64 {
                return Err(RegistryError::ResponseTooLarge {
                    limit: MAX_STATEMENT_BYTES,
                });
            }
            let url = session.api_url(&format!("blobs/{}", layer.digest))?;
            let response = session
                .get_authorized(url, Vec::new(), MAX_STATEMENT_BYTES)
                .await?;
            manifest::verify_content(&layer.digest, Some(layer.size), &response.body)?;
            let statement: Value = serde_json::from_slice(&response.body).map_err(|error| {
                RegistryError::ResponseInvalid {
                    message: format!("statement {} is not JSON: {error}", layer.digest),
                }
            })?;
            statements.push(statement);
        }
        Ok(Attestations {
            index_digest,
            is_index: true,
            manifest_digest,
            statements,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::future::Future;

    use serde_json::json;

    use super::super::manifest::{sha256_digest, OCI_INDEX, OCI_MANIFEST};
    use super::super::{RegistryCredentials, RegistryRequest, RegistryResponse};
    use super::*;

    /// A registry that answers from a path → (content type, body) table.
    struct Registry(BTreeMap<String, (String, Vec<u8>)>);

    impl RegistryTransport for Registry {
        fn send(
            &self,
            request: RegistryRequest,
        ) -> impl Future<Output = Result<RegistryResponse, RegistryError>> + Send {
            let answer = match self.0.get(request.url.path()) {
                Some((content_type, body)) => RegistryResponse {
                    status: 200,
                    headers: vec![("content-type".into(), content_type.clone())],
                    body: body.clone(),
                },
                None => RegistryResponse {
                    status: 404,
                    headers: Vec::new(),
                    body: Vec::new(),
                },
            };
            std::future::ready(Ok(answer))
        }
    }

    fn run<F: Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn endpoint() -> RegistryEndpoint {
        RegistryEndpoint {
            registry: "ghcr.io".into(),
            insecure: false,
        }
    }

    const REPO: &str = "cognia-labs/cognia-server";

    struct Image {
        registry: Registry,
        index: String,
        manifest: String,
    }

    type Table = BTreeMap<String, (String, Vec<u8>)>;

    /// Store `body` under its digest as both a blob and a manifest.
    fn put(table: &mut Table, content_type: &str, body: Vec<u8>) -> (String, i64) {
        let digest = sha256_digest(&body);
        let size = body.len() as i64;
        for kind in ["blobs", "manifests"] {
            table.insert(
                format!("/v2/{REPO}/{kind}/{digest}"),
                (content_type.to_string(), body.clone()),
            );
        }
        (digest, size)
    }

    /// An index as BuildKit pushes it: one amd64 manifest and its
    /// attestation manifest holding a provenance and an SBOM statement.
    fn image(tamper_statement: bool, with_attestation: bool) -> Image {
        let mut table = Table::new();
        let oci_config = "application/vnd.oci.image.config.v1+json";
        let (config, config_size) = put(&mut table, oci_config, br#"{"os":"linux"}"#.to_vec());
        let config_descriptor =
            json!({ "mediaType": oci_config, "digest": config, "size": config_size });
        let (manifest, manifest_size) = put(
            &mut table,
            OCI_MANIFEST,
            serde_json::to_vec(&json!({
                "schemaVersion": 2, "mediaType": OCI_MANIFEST,
                "config": config_descriptor, "layers": []
            }))
            .unwrap(),
        );
        let provenance = serde_json::to_vec(&json!({
            "_type": "https://in-toto.io/Statement/v0.1",
            "predicateType": "https://slsa.dev/provenance/v0.2",
            "subject": [{ "name": "x", "digest": { "sha256": &manifest["sha256:".len()..] } }],
            "predicate": { "builder": { "id": "https://github.com/cognia-labs/cognia-next/actions/runs/1" } }
        }))
        .unwrap();
        let (provenance_digest, provenance_size) = put(&mut table, IN_TOTO_MEDIA_TYPE, provenance);
        if tamper_statement {
            // The registry serves other bytes under the statement's digest.
            table.insert(
                format!("/v2/{REPO}/blobs/{provenance_digest}"),
                (IN_TOTO_MEDIA_TYPE.into(), b"{\"forged\":true}".to_vec()),
            );
        }
        let (sbom_digest, sbom_size) = put(
            &mut table,
            IN_TOTO_MEDIA_TYPE,
            serde_json::to_vec(&json!({ "predicateType": SPDX_PREDICATE, "predicate": {} }))
                .unwrap(),
        );
        let (attestation, attestation_size) = put(
            &mut table,
            OCI_MANIFEST,
            serde_json::to_vec(&json!({
                "schemaVersion": 2, "mediaType": OCI_MANIFEST,
                "config": config_descriptor,
                "layers": [
                    { "mediaType": IN_TOTO_MEDIA_TYPE, "digest": provenance_digest,
                      "size": provenance_size,
                      "annotations": { PREDICATE_TYPE_ANNOTATION: "https://slsa.dev/provenance/v0.2" } },
                    { "mediaType": IN_TOTO_MEDIA_TYPE, "digest": sbom_digest, "size": sbom_size,
                      "annotations": { PREDICATE_TYPE_ANNOTATION: SPDX_PREDICATE } }
                ]
            }))
            .unwrap(),
        );
        let mut manifests = vec![json!({
            "mediaType": OCI_MANIFEST, "digest": manifest, "size": manifest_size,
            "platform": { "os": "linux", "architecture": "amd64" }
        })];
        if with_attestation {
            manifests.push(json!({
                "mediaType": OCI_MANIFEST, "digest": attestation, "size": attestation_size,
                "platform": { "os": "unknown", "architecture": "unknown" },
                "annotations": {
                    REFERENCE_TYPE_ANNOTATION: ATTESTATION_MANIFEST,
                    REFERENCE_DIGEST_ANNOTATION: manifest
                }
            }));
        }
        let (index, _) = put(
            &mut table,
            OCI_INDEX,
            serde_json::to_vec(
                &json!({ "schemaVersion": 2, "mediaType": OCI_INDEX, "manifests": manifests }),
            )
            .unwrap(),
        );
        Image {
            registry: Registry(table),
            index,
            manifest,
        }
    }

    fn read(image: Image, digest: &str, prefix: &str) -> Result<Attestations, RegistryError> {
        let client = RegistryClient::new(image.registry, RegistryCredentials::empty());
        run(client.read_attestations(&endpoint(), REPO, digest, &Platform::linux("amd64"), prefix))
    }

    #[test]
    fn reads_the_provenance_buildkit_attached_to_the_platform() {
        let built = image(false, true);
        let (index, manifest) = (built.index.clone(), built.manifest.clone());
        let found = read(built, &index, SLSA_PROVENANCE_PREFIX).unwrap();
        assert!(found.is_index);
        assert_eq!(found.index_digest, index);
        assert_eq!(found.manifest_digest, manifest);
        assert_eq!(found.statements.len(), 1);
        assert_eq!(
            found.statements[0]["predicate"]["builder"]["id"],
            "https://github.com/cognia-labs/cognia-next/actions/runs/1"
        );
        // The SBOM is the other statement.
        let built = image(false, true);
        let index = built.index.clone();
        let sbom = read(built, &index, SPDX_PREDICATE).unwrap();
        assert_eq!(sbom.statements[0]["predicateType"], SPDX_PREDICATE);
    }

    #[test]
    fn an_index_without_attestations_or_a_platform_manifest_has_no_statements() {
        let built = image(false, false);
        let index = built.index.clone();
        let found = read(built, &index, SLSA_PROVENANCE_PREFIX).unwrap();
        assert!(found.is_index);
        assert!(found.statements.is_empty());

        let built = image(false, true);
        let manifest = built.manifest.clone();
        let single = read(built, &manifest, SLSA_PROVENANCE_PREFIX).unwrap();
        assert!(!single.is_index);
        assert!(single.statements.is_empty());
    }

    #[test]
    fn every_hop_is_verified_against_the_digest_that_named_it() {
        let built = image(true, true);
        let index = built.index.clone();
        assert!(matches!(
            read(built, &index, SLSA_PROVENANCE_PREFIX),
            Err(RegistryError::DigestMismatch { .. })
        ));
        // A digest the bytes do not hash to.
        let built = image(false, true);
        let other = format!("sha256:{}", "0".repeat(64));
        assert!(read(built, &other, SLSA_PROVENANCE_PREFIX).is_err());
        let built = image(false, true);
        let index = built.index.clone();
        let client = RegistryClient::new(built.registry, RegistryCredentials::empty());
        assert!(matches!(
            run(client.read_attestations(
                &endpoint(),
                REPO,
                &index,
                &Platform::linux("arm64"),
                SLSA_PROVENANCE_PREFIX
            )),
            Err(RegistryError::PlatformUnavailable { .. })
        ));
    }
}
