//! Which host release an always-on host may install.
//!
//! A host release ships as one unit: its server and brain come from one build
//! (ADR-0175's exact versions), so the catalog lists it as a `host-server`
//! entry carrying the artifact and a `host-brain` entry of the same version,
//! channel and target carrying the brain's identity. Both name the command
//! contract. [`host_releases`] keeps only matched pairs whose two halves name
//! the same contract and whose artifact is pinned (an archive's sha256, an
//! image's digest), so a release published half-way, or with a server and
//! brain that disagree, is never offered. Every host release names the commit
//! it was built from (`sourceRevision`), which an image's build provenance must
//! match (ADR-0265 §2), and an image release carries the vulnerability scan
//! its signer admitted it with (§3). The signer refuses to sign any of these
//! missing (`scripts/release/update-catalog.mjs`); this is the same rule on the
//! side that installs.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::verify::{CatalogEntry, Rollout, VulnerabilityScan};
use chrono::{DateTime, Utc};

/// The asset id every host release is published under.
pub const HOST_ASSET_ID: &str = "host";

const ROLLOUT_BUCKETS: f64 = 10_000.0;

/// What a host downloads, pinned by the signed catalog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostArtifact {
    /// A macOS install archive (`scripts/build/package-host-archive.mjs`).
    Archive {
        url: String,
        sha256: String,
        size_bytes: Option<u64>,
    },
    /// The Compose image (`Dockerfile.cognia-server`), by its index digest
    /// only, with the scan its signer admitted it with.
    Image {
        repository: String,
        digest: String,
        vulnerability_scan: VulnerabilityScan,
    },
}

impl HostArtifact {
    /// `repository@digest`, the only form a Compose host pulls.
    pub fn image_reference(&self) -> Option<String> {
        match self {
            Self::Image {
                repository, digest, ..
            } => Some(format!("{repository}@{digest}")),
            Self::Archive { .. } => None,
        }
    }
}

/// One installable host release for one platform.
#[derive(Debug, Clone, PartialEq)]
pub struct HostRelease {
    pub version: String,
    pub channel: String,
    pub target: String,
    pub criticality: String,
    pub released_at: Option<String>,
    pub release_notes: Option<String>,
    /// The command contract both the server and the brain serve.
    pub contract_version: u32,
    pub catalog_hash: String,
    /// The commit the release was built from (40 lowercase hex).
    pub source_revision: String,
    pub artifact: HostArtifact,
    pub rollout: Option<Rollout>,
}

/// Where a host stands, for [`select_host_release`].
#[derive(Debug, Clone, Copy)]
pub struct HostReleaseQuery<'a> {
    pub now: DateTime<Utc>,
    /// The channel the host follows (pushed by its owner's device).
    pub channel: &'a str,
    /// `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`,
    /// `oci-slim-amd64`, `oci-full-amd64`.
    pub target: &'a str,
    /// The installed release; `None` offers any.
    pub current_version: Option<&'a str>,
    /// The host's stable rollout bucket, 0..10000.
    pub bucket: u32,
    /// Someone asked for this update: skips the percentage gate only.
    pub manual: bool,
}

/// SemVer 2.0.0 §11 precedence compare tolerating a `v` prefix and short cores;
/// mirrors `compareVersions` in `lib/updates/catalog-lookup.ts`.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    fn parse(version: &str) -> ([u64; 3], Vec<&str>) {
        let version = version.trim();
        let version = version
            .strip_prefix('v')
            .or_else(|| version.strip_prefix('V'))
            .unwrap_or(version);
        let without_build = version.split('+').next().unwrap_or_default();
        let (core, pre_raw) = match without_build.split_once('-') {
            Some((c, p)) => (c, p),
            None => (without_build, ""),
        };
        let mut parts = [0u64; 3];
        for (slot, part) in parts.iter_mut().zip(core.split('.')) {
            let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
            *slot = digits.parse().unwrap_or(0);
        }
        let pre = if pre_raw.is_empty() {
            Vec::new()
        } else {
            pre_raw.split('.').collect()
        };
        (parts, pre)
    }
    let (left, left_pre) = parse(a);
    let (right, right_pre) = parse(b);
    left.cmp(&right).then_with(|| {
        if left_pre.is_empty() && right_pre.is_empty() {
            return Ordering::Equal;
        }
        // A release outranks any prerelease of the same core version.
        if left_pre.is_empty() {
            return Ordering::Greater;
        }
        if right_pre.is_empty() {
            return Ordering::Less;
        }
        let len = left_pre.len().max(right_pre.len());
        for i in 0..len {
            let Some(l) = left_pre.get(i) else {
                return Ordering::Less;
            };
            let Some(r) = right_pre.get(i) else {
                return Ordering::Greater;
            };
            if l == r {
                continue;
            }
            let l_num = !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit());
            let r_num = !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit());
            return match (l_num, r_num) {
                (true, true) => {
                    let ln = l.parse::<u128>().unwrap_or(0);
                    let rn = r.parse::<u128>().unwrap_or(0);
                    match ln.cmp(&rn) {
                        Ordering::Equal => continue,
                        other => other,
                    }
                }
                (true, false) => Ordering::Less,
                (false, true) => Ordering::Greater,
                (false, false) => l.cmp(r),
            };
        }
        Ordering::Equal
    })
}

/// Channels a host on `channel` may see.
fn visible_channels(channel: &str) -> &'static [&'static str] {
    match channel {
        "canary" => &["stable", "beta", "canary"],
        "beta" => &["stable", "beta"],
        _ => &["stable"],
    }
}

/// Whether a rollout window offers this host the release now. A paused or
/// revoked rollout refuses even a manual request; `manual` skips only the
/// percentage, as `rolloutVerdict` in `lib/updates/rollout.ts` does.
fn rollout_offers(rollout: Option<&Rollout>, bucket: u32, manual: bool) -> bool {
    let Some(rollout) = rollout else {
        return true;
    };
    if rollout.revoked || rollout.paused {
        return false;
    }
    if manual {
        return true;
    }
    let percentage = rollout.percentage.clamp(0.0, 100.0);
    f64::from(bucket) < percentage / 100.0 * ROLLOUT_BUCKETS
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// A full git commit id.
fn is_commit(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn artifact_of(server: &CatalogEntry, target: &str, now: DateTime<Utc>) -> Option<HostArtifact> {
    if target.starts_with("oci-") {
        let repository = server.image.as_deref()?;
        let last = repository.rsplit('/').next().unwrap_or_default();
        let digest = server.digest.as_deref()?;
        let pinned = digest.strip_prefix("sha256:").is_some_and(is_sha256_hex);
        let scan = server
            .vulnerability_scan
            .as_ref()
            .filter(|scan| scan.admits(now))?;
        (!last.is_empty() && !repository.contains('@') && !last.contains(':') && pinned).then(
            || HostArtifact::Image {
                repository: repository.to_owned(),
                digest: digest.to_owned(),
                vulnerability_scan: scan.clone(),
            },
        )
    } else {
        let url = server.url.as_deref()?;
        let sha256 = server.sha256.as_deref()?;
        (url.starts_with("https://") && is_sha256_hex(sha256)).then(|| HostArtifact::Archive {
            url: url.to_owned(),
            sha256: sha256.to_owned(),
            size_bytes: server.size_bytes,
        })
    }
}

/// Every complete host release in `entries`: matched `host-server` and
/// `host-brain` pairs naming one contract, with a pinned artifact, neither
/// revoked.
pub fn host_releases(entries: &[CatalogEntry], now: DateTime<Utc>) -> Vec<HostRelease> {
    type Unit<'a> = (&'a str, &'a str, &'a str);
    let mut servers: BTreeMap<Unit<'_>, Vec<&CatalogEntry>> = BTreeMap::new();
    let mut brains: BTreeMap<Unit<'_>, Vec<&CatalogEntry>> = BTreeMap::new();
    for entry in entries.iter().filter(|e| e.asset_id == HOST_ASSET_ID) {
        let Some(target) = entry.target.as_deref() else {
            continue;
        };
        let unit = (entry.channel.as_str(), entry.version.as_str(), target);
        match entry.kind.as_str() {
            "host-server" => servers.entry(unit).or_default().push(entry),
            "host-brain" => brains.entry(unit).or_default().push(entry),
            _ => {}
        }
    }

    let mut releases = Vec::new();
    for (unit @ (channel, version, target), server) in servers {
        // A unit listed twice is ambiguous: which artifact was meant?
        let ([server], Some([brain])) = (server.as_slice(), brains.get(&unit).map(Vec::as_slice))
        else {
            continue;
        };
        if server.revoked || brain.revoked {
            continue;
        }
        let (Some(contract_version), Some(catalog_hash)) =
            (server.contract_version, server.catalog_hash.as_deref())
        else {
            continue;
        };
        if brain.contract_version != Some(contract_version)
            || brain.catalog_hash.as_deref() != Some(catalog_hash)
            || !is_sha256_hex(catalog_hash)
        {
            continue;
        }
        let Some(source_revision) = server
            .source_revision
            .as_deref()
            .filter(|revision| is_commit(revision))
        else {
            continue;
        };
        let Some(artifact) = artifact_of(server, target, now) else {
            continue;
        };
        releases.push(HostRelease {
            version: version.to_owned(),
            channel: channel.to_owned(),
            target: target.to_owned(),
            criticality: server
                .criticality
                .clone()
                .unwrap_or_else(|| "routine".to_owned()),
            released_at: server.released_at.clone(),
            release_notes: server.release_notes.clone(),
            contract_version,
            catalog_hash: catalog_hash.to_owned(),
            source_revision: source_revision.to_owned(),
            artifact,
            rollout: server.rollout.clone(),
        });
    }
    releases
}

/// The newest release this host may install now, or `None` when it is
/// current. Checks the channel, platform, version and rollout window.
pub fn select_host_release(
    entries: &[CatalogEntry],
    query: &HostReleaseQuery<'_>,
) -> Option<HostRelease> {
    let channels = visible_channels(query.channel);
    host_releases(entries, query.now)
        .into_iter()
        .filter(|release| release.target == query.target)
        .filter(|release| channels.contains(&release.channel.as_str()))
        .filter(|release| {
            query.current_version.is_none_or(|current| {
                compare_versions(&release.version, current) == Ordering::Greater
            })
        })
        .filter(|release| rollout_offers(release.rollout.as_ref(), query.bucket, query.manual))
        .max_by(|a, b| compare_versions(&a.version, &b.version))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::verify::tests::fixture;
    use crate::verify::verify_signed_catalog;
    use serde_json::json;

    fn host_releases(entries: &[CatalogEntry]) -> Vec<HostRelease> {
        super::host_releases(entries, fixture().2)
    }

    fn verified_entries() -> Vec<CatalogEntry> {
        let (bundle, trust, now) = fixture();
        verify_signed_catalog(&bundle, &trust, now)
            .expect("fixture verifies")
            .targets
            .entries
    }

    fn query<'a>(
        channel: &'a str,
        target: &'a str,
        current: Option<&'a str>,
    ) -> HostReleaseQuery<'a> {
        HostReleaseQuery {
            now: fixture().2,
            channel,
            target,
            current_version: current,
            bucket: 0,
            manual: false,
        }
    }

    fn entry(kind: &str, extra: serde_json::Value) -> CatalogEntry {
        let mut value = json!({
            "assetId": "host",
            "kind": kind,
            "version": "2.0.0",
            "channel": "stable",
            "target": "darwin-arm64",
            "contractVersion": 3,
            "catalogHash": "c".repeat(64),
        });
        if kind == "host-server" {
            value["url"] = json!("https://example.test/host.tar.gz");
            value["sha256"] = json!("a".repeat(64));
            value["sourceRevision"] = json!("e".repeat(40));
            value["vulnerabilityScan"] = scan();
        }
        for (key, field) in extra.as_object().expect("object") {
            value[key] = field.clone();
        }
        serde_json::from_value(value).expect("entry")
    }

    #[test]
    fn reads_the_signed_fixture_as_four_complete_releases() {
        let releases = host_releases(&verified_entries());
        assert_eq!(releases.len(), 4);
        let image = releases
            .iter()
            .find(|r| r.target == "oci-full-amd64" && r.channel == "stable")
            .expect("stable image");
        assert_eq!(image.version, "1.4.0");
        assert!(image
            .artifact
            .image_reference()
            .expect("image")
            .starts_with("ghcr.io/maxqian888/cognia-server@sha256:"));
    }

    #[test]
    fn offers_the_newest_release_on_the_hosts_channel_and_platform() {
        let entries = verified_entries();
        let stable = select_host_release(&entries, &query("stable", "darwin-arm64", Some("1.3.0")))
            .expect("stable update");
        assert_eq!(stable.version, "1.4.0");
        assert!(matches!(stable.artifact, HostArtifact::Archive { .. }));
        // Beta sees stable and beta.
        let beta = select_host_release(&entries, &query("beta", "darwin-arm64", Some("1.3.0")))
            .expect("beta update");
        assert_eq!(beta.version, "1.5.0-beta.1");
        // Current, or another platform: nothing.
        assert!(
            select_host_release(&entries, &query("stable", "darwin-arm64", Some("1.4.0")))
                .is_none()
        );
        assert!(select_host_release(&entries, &query("stable", "darwin-x64", None)).is_none());
    }

    #[test]
    fn never_offers_half_a_release_or_one_whose_halves_disagree() {
        let server = entry("host-server", json!({}));
        let brain = entry("host-brain", json!({}));
        assert_eq!(host_releases(&[server.clone(), brain.clone()]).len(), 1);
        assert!(host_releases(std::slice::from_ref(&server)).is_empty());
        assert!(host_releases(std::slice::from_ref(&brain)).is_empty());
        let split = entry("host-brain", json!({ "contractVersion": 4 }));
        assert!(host_releases(&[server.clone(), split]).is_empty());
        let revoked = entry("host-brain", json!({ "revoked": true }));
        assert!(host_releases(&[server.clone(), revoked]).is_empty());
        // Listed twice: ambiguous, so neither.
        assert!(host_releases(&[server.clone(), server, brain]).is_empty());
    }

    /// A scan with one waived high finding.
    fn scan() -> serde_json::Value {
        json!({
            "scannedAt": "2026-12-01T00:00:00Z",
            "scanner": "grype 0.87.0",
            "failOn": "high",
            "findings": { "critical": 0, "high": 1, "medium": 4, "low": 9 },
            "waivers": [{ "id": "CVE-2026-0001", "reason": "not reachable", "expires": "2027-01-01" }]
        })
    }

    fn image_release(extra: serde_json::Value) -> Vec<HostRelease> {
        let mut server = json!({
            "target": "oci-full-amd64",
            "image": "ghcr.io/o/cognia-server",
            "digest": format!("sha256:{}", "d".repeat(64)),
        });
        for (key, field) in extra.as_object().expect("object") {
            server[key] = field.clone();
        }
        host_releases(&[
            entry("host-server", server),
            entry("host-brain", json!({ "target": "oci-full-amd64" })),
        ])
    }

    #[test]
    fn needs_the_commit_it_was_built_from() {
        assert_eq!(image_release(json!({})).len(), 1);
        assert_eq!(image_release(json!({}))[0].source_revision, "e".repeat(40));
        for revision in [
            json!(null),
            json!("e".repeat(39)),
            json!("E".repeat(40)),
            json!("v1.4.0"),
        ] {
            assert!(
                image_release(json!({ "sourceRevision": revision })).is_empty(),
                "{revision}"
            );
        }
        // An archive release names its commit too.
        let brain = entry("host-brain", json!({}));
        let unnamed = entry("host-server", json!({ "sourceRevision": null }));
        assert!(host_releases(&[unnamed, brain]).is_empty());
    }

    #[test]
    fn an_image_needs_the_scan_its_signer_admitted_it_with() {
        let release = image_release(json!({}));
        let HostArtifact::Image {
            vulnerability_scan, ..
        } = &release[0].artifact
        else {
            panic!("an image release");
        };
        assert_eq!(vulnerability_scan.findings.high, 1);
        assert_eq!(vulnerability_scan.waivers[0].id, "CVE-2026-0001");

        let mut expired = scan();
        expired["waivers"][0]["expires"] = json!("2001-01-01");
        assert!(image_release(json!({ "vulnerabilityScan": expired })).is_empty());
        let mut unwaived = scan();
        unwaived["waivers"] = json!([]);
        let mut reasonless = scan();
        reasonless["waivers"][0]["reason"] = json!(" ");
        let mut unknown_threshold = scan();
        unknown_threshold["failOn"] = json!("severe");
        let mut undated = scan();
        undated["scannedAt"] = json!("yesterday");
        let mut critical = scan();
        critical["findings"]["critical"] = json!(1);
        for bad in [
            json!(null),
            unwaived,
            reasonless,
            unknown_threshold,
            undated,
            critical,
        ] {
            assert!(
                image_release(json!({ "vulnerabilityScan": bad })).is_empty(),
                "{bad}"
            );
        }
        // Below the threshold nothing needs a waiver.
        let mut clean = scan();
        clean["findings"]["high"] = json!(0);
        clean["waivers"] = json!([]);
        assert_eq!(
            image_release(json!({ "vulnerabilityScan": clean })).len(),
            1
        );
        // An archive carries no image SBOM, so no scan.
        let archive = entry("host-server", json!({ "vulnerabilityScan": null }));
        assert_eq!(
            host_releases(&[archive, entry("host-brain", json!({}))]).len(),
            1
        );
    }

    #[test]
    fn needs_a_pinned_artifact() {
        let brain = entry("host-brain", json!({}));
        for bad in [
            json!({ "url": "http://example.test/host.tar.gz" }),
            json!({ "sha256": "not-a-digest" }),
            json!({ "url": null }),
        ] {
            assert!(host_releases(&[entry("host-server", bad), brain.clone()]).is_empty());
        }
        let oci_brain = entry("host-brain", json!({ "target": "oci-full-amd64" }));
        let digest = format!("sha256:{}", "d".repeat(64));
        for (image, digest) in [
            ("ghcr.io/o/cognia-server:latest", digest.as_str()),
            ("ghcr.io/o/cognia-server", "latest"),
            ("ghcr.io/o/cognia-server@sha256:x", digest.as_str()),
        ] {
            let server = entry(
                "host-server",
                json!({ "target": "oci-full-amd64", "image": image, "digest": digest }),
            );
            assert!(
                host_releases(&[server, oci_brain.clone()]).is_empty(),
                "{image} {digest}"
            );
        }
        // A registry with a port is still a repository.
        let ported = entry(
            "host-server",
            json!({ "target": "oci-full-amd64", "image": "registry.local:5000/cognia-server", "digest": digest }),
        );
        assert_eq!(host_releases(&[ported, oci_brain]).len(), 1);
    }

    #[test]
    fn follows_the_rollout_window_and_lets_a_request_skip_only_its_percentage() {
        let brain = entry("host-brain", json!({}));
        let partial = entry("host-server", json!({ "rollout": { "percentage": 10 } }));
        let entries = [partial, brain.clone()];
        let mut at = query("stable", "darwin-arm64", Some("1.0.0"));
        at.bucket = 999;
        assert!(select_host_release(&entries, &at).is_some());
        at.bucket = 1000;
        assert!(select_host_release(&entries, &at).is_none());
        at.manual = true;
        assert!(select_host_release(&entries, &at).is_some());

        let paused = entry(
            "host-server",
            json!({ "rollout": { "percentage": 100, "paused": true } }),
        );
        assert!(select_host_release(&[paused, brain], &at).is_none());
    }

    #[test]
    fn orders_versions_like_the_app() {
        assert_eq!(compare_versions("1.10.0", "1.9.9"), Ordering::Greater);
        assert_eq!(compare_versions("v1.2.0", "1.2.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.2.0", "1.2.0-beta.1"), Ordering::Greater);
        assert_eq!(
            compare_versions("1.2.0-beta.2", "1.2.0-beta.1"),
            Ordering::Greater
        );
        // SemVer 2.0.0 §11: numeric prerelease identifiers compare numerically, not lexically (A06).
        assert_eq!(
            compare_versions("1.2.0-beta.10", "1.2.0-beta.2"),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("1.0.0-alpha.1", "1.0.0-alpha.beta"),
            Ordering::Less
        );
        assert_eq!(
            compare_versions("1.0.0-alpha", "1.0.0-alpha.1"),
            Ordering::Less
        );
        assert_eq!(
            compare_versions("1.0.0+build.1", "1.0.0+build.2"),
            Ordering::Equal
        );
        assert_eq!(compare_versions("1.2", "1.2.0"), Ordering::Equal);
    }
}
