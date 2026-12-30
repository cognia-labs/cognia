//! Cloud-neutral, application-encrypted headless backups.
//!
//! The transport speaks the S3 HTTP contract directly with SigV4, so AWS,
//! MinIO, R2, and other S3-compatible endpoints share one implementation.

use aes_gcm::aead::{AeadInOut, KeyInit as AeadKeyInit};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use chrono::{DateTime, Utc};
use cognia_core::process_probe::background_command;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use rusqlite::{backup::Backup, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tar::{Archive, Builder};
use tempfile::Builder as TempBuilder;
use url::Url;

const ENVELOPE_MAGIC: &[u8; 5] = b"CGBK1";
const DESKTOP_ENVELOPE_MAGIC: &[u8; 5] = b"CGDH1";
const DESKTOP_KDF_SALT_LEN: usize = 16;
const DESKTOP_KDF_ITERATIONS: u32 = 210_000;
const DESKTOP_MIN_KDF_ITERATIONS: u32 = 1;
const DESKTOP_MAX_KDF_ITERATIONS: u32 = 5_000_000;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
const RESTORE_STAGING_PREFIX: &str = ".cognia-restore-";
const BACKUP_SCHEMA: u32 = 1;

// The brain owns its codecs and recovery rules. Tests can inject the verifier
// while exercising the same archive, envelope and restore verification paths.
type BrainVerifier = dyn Fn(&Path) -> Result<(), String> + Send + Sync + 'static;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum VerifyMode {
    /// Headless Host volume: requires `cognia-server.sqlite` and
    /// `companion-signaling.sqlite` and validates any initialized brain roots.
    HeadlessHost,
    /// Desktop whole-machine data directory: validates every non-rebuildable
    /// SQLite database present without requiring headless-only stores.
    DesktopHost,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupManifest {
    pub schema: u32,
    pub build: String,
    pub backup_id: String,
    pub created_at: DateTime<Utc>,
    pub key_version: String,
    pub files: Vec<ManifestFile>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryPointReport {
    pub id: String,
    pub kind: String,
    pub manifest_sha256: String,
    pub size_bytes: i64,
    pub verified: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupResult {
    pub recovery_points: Vec<RecoveryPointReport>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreResult {
    pub recovery_point_id: String,
    pub destination: PathBuf,
    pub manifest_sha256: String,
    pub file_count: usize,
    pub read_only_smoke: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootVerificationResult {
    pub label: String,
    pub directory: PathBuf,
    pub ok: bool,
    pub file_count: usize,
    pub sqlite_integrity: bool,
    #[serde(default)]
    pub checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationResult {
    pub data_directory: PathBuf,
    pub file_count: usize,
    pub sqlite_integrity: bool,
    #[serde(default)]
    pub checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub root_results: Vec<RootVerificationResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopHotBackupReport {
    pub backup_id: String,
    pub archive_path: PathBuf,
    pub manifest_sha256: String,
    pub size_bytes: u64,
    pub file_count: usize,
    pub database_count: usize,
    pub verified: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone)]
struct S3Config {
    endpoint: Url,
    region: String,
    bucket: String,
    path_style: bool,
    access_key: String,
    secret_key: String,
    session_token: Option<String>,
    prefix: String,
}

impl S3Config {
    async fn from_env() -> Result<Option<Self>, String> {
        let Some(endpoint) = env_nonempty("COGNIA_S3_ENDPOINT") else {
            return Ok(None);
        };
        let endpoint = Url::parse(&endpoint).map_err(|error| format!("S3 endpoint: {error}"))?;
        if endpoint.scheme() != "https" && !endpoint.host_str().is_some_and(is_loopback_host) {
            return Err("S3 endpoint must use HTTPS except on loopback".into());
        }
        let access_key = read_required_secret_file("COGNIA_S3_ACCESS_KEY_FILE").await?;
        let secret_key = read_required_secret_file("COGNIA_S3_SECRET_KEY_FILE").await?;
        let session_token = match env_nonempty("COGNIA_S3_SESSION_TOKEN_FILE") {
            Some(path) => Some(read_secret_file(Path::new(&path)).await?),
            None => None,
        };
        Ok(Some(Self {
            endpoint,
            region: env_nonempty("COGNIA_S3_REGION").unwrap_or_else(|| "auto".into()),
            bucket: required_env("COGNIA_S3_BUCKET")?,
            path_style: env_nonempty("COGNIA_S3_PATH_STYLE")
                .is_some_and(|value| value.eq_ignore_ascii_case("true")),
            access_key,
            secret_key,
            session_token,
            prefix: env_nonempty("COGNIA_BACKUP_PREFIX")
                .unwrap_or_else(|| "cognia".into())
                .trim_matches('/')
                .to_owned(),
        }))
    }

    fn object_key(&self, backup_id: &str) -> String {
        if self.prefix.is_empty() {
            format!("{backup_id}.cgbk")
        } else {
            format!("{}/{backup_id}.cgbk", self.prefix)
        }
    }

    fn object_url(&self, key: &str) -> Result<Url, String> {
        let mut url = self.endpoint.clone();
        let encoded_key = key
            .split('/')
            .map(percent_encode)
            .collect::<Vec<_>>()
            .join("/");
        let base_path = url.path().trim_end_matches('/').to_string();
        if self.path_style {
            url.set_path(&format!(
                "{base_path}/{}/{}",
                percent_encode(&self.bucket),
                encoded_key
            ));
        } else {
            let host = url
                .host_str()
                .ok_or_else(|| "S3 endpoint has no host".to_string())?;
            url.set_host(Some(&format!("{}.{}", self.bucket, host)))
                .map_err(|_| "S3 bucket cannot be used as a virtual host".to_string())?;
            url.set_path(&format!("{base_path}/{encoded_key}"));
        }
        Ok(url)
    }

    async fn put(&self, key: &str, body: Vec<u8>) -> Result<(), String> {
        let url = self.object_url(key)?;
        let response = self.signed_request(reqwest::Method::PUT, url, body).await?;
        if !response.status().is_success() {
            return Err(format!("S3 PUT failed with {}", response.status()));
        }
        Ok(())
    }

    async fn get(&self, key: &str) -> Result<Vec<u8>, String> {
        let url = self.object_url(key)?;
        let response = self
            .signed_request(reqwest::Method::GET, url, Vec::new())
            .await?;
        if !response.status().is_success() {
            return Err(format!("S3 GET failed with {}", response.status()));
        }
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| format!("read S3 object: {error}"))
    }

    async fn signed_request(
        &self,
        method: reqwest::Method,
        url: Url,
        body: Vec<u8>,
    ) -> Result<reqwest::Response, String> {
        let now = Utc::now();
        let body_hash = hex::encode(Sha256::digest(&body));
        let signed = sign_v4(
            &method,
            &url,
            &body_hash,
            now,
            &self.region,
            &self.access_key,
            &self.secret_key,
            self.session_token.as_deref(),
        )?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(300))
            .no_proxy()
            .build()
            .map_err(|error| format!("build S3 client: {error}"))?;
        let mut request = client
            .request(method, url)
            .header("x-amz-date", signed.amz_date)
            .header("x-amz-content-sha256", body_hash)
            .header("authorization", signed.authorization)
            .body(body);
        if let Some(token) = &self.session_token {
            request = request.header("x-amz-security-token", token);
        }
        request
            .send()
            .await
            .map_err(|error| format!("S3 request: {error}"))
    }
}

struct SignedHeaders {
    amz_date: String,
    authorization: String,
}

#[allow(clippy::too_many_arguments)]
fn sign_v4(
    method: &reqwest::Method,
    url: &Url,
    body_hash: &str,
    now: DateTime<Utc>,
    region: &str,
    access_key: &str,
    secret_key: &str,
    session_token: Option<&str>,
) -> Result<SignedHeaders, String> {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date = now.format("%Y%m%d").to_string();
    let host = canonical_host(url)?;
    let mut canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{body_hash}\nx-amz-date:{amz_date}\n");
    let mut signed_headers = "host;x-amz-content-sha256;x-amz-date".to_string();
    if let Some(token) = session_token {
        canonical_headers.push_str(&format!("x-amz-security-token:{}\n", token.trim()));
        signed_headers.push_str(";x-amz-security-token");
    }
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.as_str(),
        canonical_uri(url),
        url.query().unwrap_or_default(),
        canonical_headers,
        signed_headers,
        body_hash
    );
    let scope = format!("{date}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );
    let date_key = hmac_sha256(format!("AWS4{secret_key}").as_bytes(), date.as_bytes())?;
    let region_key = hmac_sha256(&date_key, region.as_bytes())?;
    let service_key = hmac_sha256(&region_key, b"s3")?;
    let signing_key = hmac_sha256(&service_key, b"aws4_request")?;
    let signature = hex::encode(hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
    Ok(SignedHeaders {
        amz_date,
        authorization: format!(
            "AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
        ),
    })
}

fn hmac_sha256(key: &[u8], input: &[u8]) -> Result<[u8; 32], String> {
    let mut mac = <Hmac<Sha256> as HmacKeyInit>::new_from_slice(key)
        .map_err(|_| "invalid HMAC key".to_string())?;
    mac.update(input);
    Ok(mac.finalize().into_bytes().into())
}

pub async fn create_backup(data_dir: &Path, backup_id: &str) -> Result<BackupResult, String> {
    create_backup_with_snapshot_hook(data_dir, backup_id, || {}).await
}

/// Fail-fast validation before pausing live Host writes on `/maintenance/backup`.
pub fn preflight_online_backup(backup_id: &str) -> Result<(), String> {
    validate_identifier(backup_id)?;
    let key_version = required_env("COGNIA_BACKUP_KEY_VERSION")?;
    validate_identifier(&key_version)?;
    Ok(())
}

/// Create a verified backup, invoking `on_snapshot_complete` immediately after
/// the consistent point-in-time staging snapshot finishes (before archive
/// verification, compression, encryption, local readback, and S3 upload) so
/// online backups can release the write-pause barrier early.
pub async fn create_backup_with_snapshot_hook<H>(
    data_dir: &Path,
    backup_id: &str,
    on_snapshot_complete: H,
) -> Result<BackupResult, String>
where
    H: FnOnce() + Send + 'static,
{
    validate_identifier(backup_id)?;
    let key_version = required_env("COGNIA_BACKUP_KEY_VERSION")?;
    validate_identifier(&key_version)?;
    let key = load_backup_key(&key_version).await?;
    let s3 = S3Config::from_env().await?;
    if s3.is_none()
        && env_nonempty("COGNIA_REQUIRE_OBJECT_BACKUP")
            .is_some_and(|value| value.eq_ignore_ascii_case("true"))
    {
        return Err("production backup requires an S3-compatible object store".into());
    }
    create_verified_backup_with_hook(
        data_dir,
        backup_id,
        &key_version,
        &key,
        |envelope| async move {
            if let Some(s3) = s3 {
                let object_key = s3.object_key(backup_id);
                s3.put(&object_key, envelope).await?;
                Ok(Some(s3.get(&object_key).await?))
            } else {
                Ok(None)
            }
        },
        Arc::new(verify_brain_root),
        on_snapshot_complete,
    )
    .await
}

#[cfg(test)]
async fn create_verified_backup<F, Fut>(
    data_dir: &Path,
    backup_id: &str,
    key_version: &str,
    key: &[u8; 32],
    publish: F,
) -> Result<BackupResult, String>
where
    F: FnOnce(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = Result<Option<Vec<u8>>, String>>,
{
    create_verified_backup_with_hook(
        data_dir,
        backup_id,
        key_version,
        key,
        publish,
        Arc::new(verify_brain_root),
        || {},
    )
    .await
}

#[cfg(test)]
async fn create_verified_backup_with_verifier<F, Fut>(
    data_dir: &Path,
    backup_id: &str,
    key_version: &str,
    key: &[u8; 32],
    publish: F,
    verifier: Arc<BrainVerifier>,
) -> Result<BackupResult, String>
where
    F: FnOnce(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = Result<Option<Vec<u8>>, String>>,
{
    create_verified_backup_with_hook(
        data_dir,
        backup_id,
        key_version,
        key,
        publish,
        verifier,
        || {},
    )
    .await
}

async fn create_verified_backup_with_hook<F, Fut, H>(
    data_dir: &Path,
    backup_id: &str,
    key_version: &str,
    key: &[u8; 32],
    publish: F,
    verifier: Arc<BrainVerifier>,
    on_snapshot_complete: H,
) -> Result<BackupResult, String>
where
    F: FnOnce(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = Result<Option<Vec<u8>>, String>>,
    H: FnOnce() + Send + 'static,
{
    let data_dir_owned = data_dir.to_owned();
    let backup_id_owned = backup_id.to_owned();
    let key_version_owned = key_version.to_owned();
    let key_copy = *key;
    let verifier_for_build = Arc::clone(&verifier);
    let (envelope, manifest_hash, size_bytes, created_at) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<u8>, String, i64, DateTime<Utc>), String> {
            let cache_dir = data_dir_owned.join("backups");
            fs::create_dir_all(&cache_dir)
                .map_err(|error| format!("create backup cache: {error}"))?;
            let archive = build_archive_with_roots_and_hook(
                &data_dir_owned,
                &[],
                &backup_id_owned,
                &key_version_owned,
                VerifyMode::HeadlessHost,
                verifier_for_build.as_ref(),
                on_snapshot_complete,
            )?;
            let manifest_hash = hex::encode(Sha256::digest(&archive.manifest_bytes));
            let envelope = encrypt_archive(archive.archive_bytes, &key_copy, &key_version_owned)?;
            let local_path = cache_dir.join(format!("{backup_id_owned}.cgbk"));
            atomic_write(&local_path, &envelope.parts())?;
            drop(envelope);
            let read_written =
                || fs::read(&local_path).map_err(|error| format!("read written backup: {error}"));
            let local_bytes = read_written()?;
            let size_bytes = i64::try_from(local_bytes.len()).unwrap_or(i64::MAX);
            verify_backup_envelope_with_verifier(
                local_bytes,
                &key_copy,
                &backup_id_owned,
                &manifest_hash,
                VerifyMode::HeadlessHost,
                verifier_for_build.as_ref(),
            )?;
            // Verification decrypted its copy in place. An upload is verified
            // again from what the object store returns.
            Ok((
                read_written()?,
                manifest_hash,
                size_bytes,
                archive.manifest.created_at,
            ))
        },
    )
    .await
    .map_err(|error| format!("backup worker panicked: {error}"))??;

    let kind = if let Some(uploaded) = publish(envelope).await? {
        let backup_id_owned = backup_id.to_owned();
        let manifest_hash_owned = manifest_hash.clone();
        let key_copy = *key;
        tokio::task::spawn_blocking(move || {
            verify_backup_envelope_with_verifier(
                uploaded,
                &key_copy,
                &backup_id_owned,
                &manifest_hash_owned,
                VerifyMode::HeadlessHost,
                verifier.as_ref(),
            )
        })
        .await
        .map_err(|error| format!("backup verification worker panicked: {error}"))??;
        "object-store"
    } else {
        "local"
    };

    let points = vec![RecoveryPointReport {
        id: backup_id.to_owned(),
        kind: kind.into(),
        manifest_sha256: manifest_hash,
        size_bytes,
        verified: true,
        created_at,
    }];
    Ok(BackupResult {
        recovery_points: points,
    })
}

pub async fn restore_backup(
    data_dir: &Path,
    recovery_point_id: &str,
    destination: &Path,
    read_only_smoke: bool,
) -> Result<RestoreResult, String> {
    restore_backup_with_verifier(
        data_dir,
        recovery_point_id,
        destination,
        read_only_smoke,
        Arc::new(verify_brain_root),
    )
    .await
}

async fn restore_backup_with_verifier(
    data_dir: &Path,
    recovery_point_id: &str,
    destination: &Path,
    read_only_smoke: bool,
    verifier: Arc<BrainVerifier>,
) -> Result<RestoreResult, String> {
    validate_identifier(recovery_point_id)?;
    let destination = validate_destination(data_dir, destination, VerifyMode::HeadlessHost)?;
    let local_path = data_dir
        .join("backups")
        .join(format!("{recovery_point_id}.cgbk"));
    let envelope = match tokio::fs::read(&local_path).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let s3 = S3Config::from_env().await?.ok_or_else(|| {
                "recovery point is not cached and S3 is not configured".to_string()
            })?;
            s3.get(&s3.object_key(recovery_point_id)).await?
        }
        Err(error) => return Err(format!("read recovery point: {error}")),
    };
    let key_version = envelope_key_version(&envelope)?;
    let key = load_backup_key(&key_version).await?;
    let recovery_point_id = recovery_point_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let archive_bytes = decrypt_archive(envelope, &key)?;
        restore_decrypted_archive(
            &archive_bytes,
            Some(&recovery_point_id),
            &destination,
            read_only_smoke,
            VerifyMode::HeadlessHost,
            verifier.as_ref(),
        )
    })
    .await
    .map_err(|error| format!("restore worker panicked: {error}"))?
}

fn unpack_backup(bytes: &[u8], root: &Path) -> Result<(), String> {
    let mut archive = Archive::new(GzDecoder::new(bytes));
    for entry in archive
        .entries()
        .map_err(|e| format!("read backup archive: {e}"))?
    {
        let mut entry = entry.map_err(|e| format!("read backup entry: {e}"))?;
        let kind = entry.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            return Err("backup must contain only regular files and directories".into());
        }
        let path = entry.path().map_err(|e| format!("read backup path: {e}"))?;
        if path.components().any(|part| {
            !matches!(
                part,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        }) || !entry
            .unpack_in(root)
            .map_err(|e| format!("unpack backup: {e}"))?
        {
            return Err("backup entry is outside staging".into());
        }
    }
    Ok(())
}

fn restore_decrypted_archive(
    archive_bytes: &[u8],
    expected_backup_id: Option<&str>,
    destination: &Path,
    read_only_smoke: bool,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<RestoreResult, String> {
    // Stage where the data lands: inside a destination that already exists
    // (a mounted volume, whose parent is often a read-only root, as in the
    // maintenance containers), else beside it. Either way the restored tree
    // moves into place by rename, never across filesystems.
    let into_existing = destination.is_dir();
    let staging_root = if into_existing {
        destination.to_owned()
    } else {
        let parent = destination
            .parent()
            .ok_or_else(|| "restore destination must have a parent".to_string())?;
        fs::create_dir_all(parent).map_err(|error| format!("create restore parent: {error}"))?;
        parent.to_owned()
    };
    let staging = TempBuilder::new()
        .prefix(RESTORE_STAGING_PREFIX)
        .tempdir_in(&staging_root)
        .map_err(|error| format!("create restore staging: {error}"))?;
    let unpacked = staging.path().join("unpacked");
    fs::create_dir(&unpacked).map_err(|error| format!("create unpack directory: {error}"))?;
    unpack_backup(archive_bytes, &unpacked)?;
    let manifest_bytes = fs::read(unpacked.join("manifest.json"))
        .map_err(|error| format!("read backup manifest: {error}"))?;
    let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("parse backup manifest: {error}"))?;
    if manifest.schema != BACKUP_SCHEMA
        || expected_backup_id.is_some_and(|expected| manifest.backup_id != expected)
    {
        return Err("backup manifest identity or schema does not match".into());
    }
    let restored_data = unpacked.join("data");
    verify_manifest(&restored_data, &manifest, false)?;
    if read_only_smoke {
        verify_data_directory_with_verifier(&restored_data, mode, verifier)?;
    }
    if into_existing {
        move_verified_restore(&restored_data, destination, |from, to| fs::rename(from, to))?;
    } else {
        fs::rename(&restored_data, destination)
            .map_err(|error| format!("activate restored directory: {error}"))?;
    }
    // The staging directory may sit inside the destination: gone before the
    // destination is checked against the manifest.
    staging
        .close()
        .map_err(|error| format!("remove restore staging: {error}"))?;
    verify_manifest(
        destination,
        &manifest,
        mode == VerifyMode::HeadlessHost && into_existing,
    )?;
    if read_only_smoke {
        verify_data_directory_with_verifier(destination, mode, verifier)?;
    }
    Ok(RestoreResult {
        recovery_point_id: manifest.backup_id,
        destination: destination.to_owned(),
        manifest_sha256: hex::encode(Sha256::digest(&manifest_bytes)),
        file_count: manifest.files.len(),
        read_only_smoke,
    })
}

pub fn verify_data_directory(data_directory: &Path) -> Result<VerificationResult, String> {
    verify_live_directory(data_directory, VerifyMode::HeadlessHost)
}

fn verify_live_directory(
    data_directory: &Path,
    mode: VerifyMode,
) -> Result<VerificationResult, String> {
    let result = verify_data_directory_with_verifier(data_directory, mode, &verify_brain_root)?;
    check_plugin_databases(data_directory, mode)?;
    Ok(result)
}

/// Verify every non-rebuildable SQLite database in a desktop Cognia data
/// directory without mutating live files or blocking Tokio worker threads.
pub async fn verify_desktop_data_directory(
    data_directory: &Path,
) -> Result<VerificationResult, String> {
    let dir = data_directory.to_owned();
    tokio::task::spawn_blocking(move || verify_live_directory(&dir, VerifyMode::DesktopHost))
        .await
        .map_err(|error| format!("desktop verification worker panicked: {error}"))?
}

/// Create an encrypted, verified whole-machine SQLite hot backup of a desktop
/// Cognia data directory using online SQLite snapshots (WAL-safe, excluding
/// rebuildable `vectors.sqlite` and local backup/evidence caches), plus the
/// extra desktop data roots (for example `<data_dir>/cognia` holding
/// `scheduler_metadata.sqlite` and plugin databases) staged under their given
/// relative prefixes.
pub async fn create_desktop_hot_backup_with_roots(
    data_dir: &Path,
    extra_roots: &[(&str, PathBuf)],
    destination_file: &Path,
    passphrase: &str,
) -> Result<DesktopHotBackupReport, String> {
    create_desktop_hot_backup_with_iterations(
        data_dir,
        extra_roots,
        destination_file,
        passphrase,
        DESKTOP_KDF_ITERATIONS,
    )
    .await
}

async fn create_desktop_hot_backup_with_iterations(
    data_dir: &Path,
    extra_roots: &[(&str, PathBuf)],
    destination_file: &Path,
    passphrase: &str,
    iterations: u32,
) -> Result<DesktopHotBackupReport, String> {
    if passphrase.len() < 8 {
        return Err("desktop hot backup passphrase must be at least 8 characters".into());
    }
    if !(DESKTOP_MIN_KDF_ITERATIONS..=DESKTOP_MAX_KDF_ITERATIONS).contains(&iterations) {
        return Err("desktop hot backup KDF iteration count is out of bounds".into());
    }
    if !data_dir.is_dir() {
        return Err(format!(
            "desktop data directory does not exist: {}",
            data_dir.display()
        ));
    }
    let destination_file = resolved_target(destination_file)?;
    let data_dir = data_dir.to_owned();
    let extra_roots: Vec<(String, PathBuf)> = extra_roots
        .iter()
        .filter(|(_, path)| path.is_dir() && *path != data_dir && !path.starts_with(&data_dir))
        .map(|(prefix, path)| ((*prefix).to_owned(), path.clone()))
        .collect();
    // Checked against every root the archive reads: `backups` is the only
    // folder the copy skips, so anywhere else the next backup would contain
    // this one.
    for root in std::iter::once(&data_dir).chain(extra_roots.iter().map(|(_, root)| root)) {
        let root = resolved_target(root)?;
        if destination_file.starts_with(&root)
            && !destination_file.starts_with(root.join("backups"))
        {
            return Err(format!(
                "desktop hot backup destination must be outside the live data directory {} (or inside its backups folder)",
                root.display()
            ));
        }
    }
    let passphrase = passphrase.to_owned();
    let backup_id = format!("desktop-{}", Utc::now().format("%Y%m%dT%H%M%SZ"));
    tokio::task::spawn_blocking(move || -> Result<DesktopHotBackupReport, String> {
        if let Some(parent) = destination_file.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create desktop backup directory: {error}"))?;
        }
        let archive = build_archive_with_roots(
            &data_dir,
            &extra_roots,
            &backup_id,
            "passphrase-v1",
            VerifyMode::DesktopHost,
            &verify_brain_root,
        )?;
        let manifest_sha256 = hex::encode(Sha256::digest(&archive.manifest_bytes));
        let envelope =
            encrypt_desktop_archive(archive.archive_bytes, passphrase.as_bytes(), iterations)?;
        atomic_write(&destination_file, &envelope.parts())?;
        drop(envelope);
        let written = fs::read(&destination_file)
            .map_err(|error| format!("read written desktop backup: {error}"))?;
        let size_bytes = written.len() as u64;
        let decrypted = decrypt_desktop_archive(written, passphrase.as_bytes())?;
        verify_decrypted_archive(
            &decrypted,
            &backup_id,
            &manifest_sha256,
            "passphrase-v1",
            VerifyMode::DesktopHost,
            &verify_brain_root,
        )?;
        Ok(DesktopHotBackupReport {
            backup_id,
            archive_path: destination_file,
            manifest_sha256,
            size_bytes,
            file_count: archive.manifest.files.len(),
            database_count: archive.database_count,
            verified: true,
            created_at: archive.manifest.created_at,
        })
    })
    .await
    .map_err(|error| format!("desktop hot backup worker panicked: {error}"))?
}

/// Decrypt, verify, and restore a desktop whole-machine hot backup into a fresh
/// or empty destination directory (a destination that overlaps `live_data_dir`
/// or any of `live_extra_roots` is always refused).
pub async fn restore_desktop_hot_backup(
    archive_file: &Path,
    destination: &Path,
    live_data_dir: &Path,
    live_extra_roots: &[(&str, PathBuf)],
    passphrase: &str,
    read_only_smoke: bool,
) -> Result<RestoreResult, String> {
    if passphrase.is_empty() {
        return Err("passphrase is required to decrypt desktop hot backup".into());
    }
    for (_, root) in live_extra_roots {
        validate_destination(root, destination, VerifyMode::DesktopHost)?;
    }
    let destination = validate_destination(live_data_dir, destination, VerifyMode::DesktopHost)?;
    let archive_file = archive_file.to_owned();
    let passphrase = passphrase.to_owned();
    tokio::task::spawn_blocking(move || -> Result<RestoreResult, String> {
        let envelope = fs::read(&archive_file)
            .map_err(|error| format!("read desktop hot backup: {error}"))?;
        let archive_bytes = decrypt_desktop_archive(envelope, passphrase.as_bytes())?;
        restore_decrypted_archive(
            &archive_bytes,
            None,
            &destination,
            read_only_smoke,
            VerifyMode::DesktopHost,
            &verify_brain_root,
        )
    })
    .await
    .map_err(|error| format!("desktop hot backup restore worker panicked: {error}"))?
}

fn verify_data_directory_with_verifier(
    data_directory: &Path,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<VerificationResult, String> {
    if !data_directory.is_absolute() || !data_directory.is_dir() {
        return Err("verification target must be an existing absolute directory".into());
    }
    let mut file_count = 0;
    visit_files(
        data_directory,
        mode == VerifyMode::HeadlessHost,
        &mut |_| {
            file_count += 1;
            Ok(())
        },
    )?;
    if file_count == 0 {
        return Err("verification target is empty".into());
    }
    let mut checks = vec![match mode {
        VerifyMode::HeadlessHost => "Host store layout".to_owned(),
        VerifyMode::DesktopHost => "Desktop store layout".to_owned(),
    }];
    checks.extend(sqlite_integrity_smoke(data_directory, mode)?);
    for brain in brain_roots(data_directory)? {
        let binary = brain.join("binary");
        if binary.is_dir() {
            for entry in fs::read_dir(&binary)
                .map_err(|error| format!("read brain binaries: {error}"))?
            {
                let entry = entry.map_err(|error| format!("read brain binary: {error}"))?;
                if is_brain_binary(data_directory, &entry.path()) {
                    let mut file = File::open(entry.path())
                        .map_err(|error| format!("open brain binary: {error}"))?;
                    let mut hash = Sha256::new();
                    let mut buffer = [0_u8; 64 * 1024];
                    loop {
                        let count = file
                            .read(&mut buffer)
                            .map_err(|error| format!("hash brain binary: {error}"))?;
                        if count == 0 {
                            break;
                        }
                        hash.update(&buffer[..count]);
                    }
                    if hex::encode(hash.finalize()) != entry.file_name().to_string_lossy() {
                        return Err(format!(
                            "brain binary content hash mismatch: {}",
                            entry.path().display()
                        ));
                    }
                }
            }
        }
        verifier(&brain).map_err(|error| {
            format!("brain verification failed for {}: {error}", brain.display())
        })?;
        checks.push(format!(
            "{}: brain durability verify + binary content hashes",
            brain.strip_prefix(data_directory).unwrap_or(&brain).display()
        ));
    }
    Ok(VerificationResult {
        data_directory: data_directory.to_owned(),
        file_count,
        sqlite_integrity: true,
        checks,
        root_results: Vec::new(),
    })
}

struct BuiltArchive {
    archive_bytes: Vec<u8>,
    manifest_bytes: Vec<u8>,
    manifest: BackupManifest,
    database_count: usize,
}

#[cfg(test)]
fn build_archive_with_verifier(
    data_dir: &Path,
    backup_id: &str,
    key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<BuiltArchive, String> {
    build_archive_with_roots(data_dir, &[], backup_id, key_version, mode, verifier)
}

fn build_archive_with_roots(
    data_dir: &Path,
    extra_roots: &[(String, PathBuf)],
    backup_id: &str,
    key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<BuiltArchive, String> {
    build_archive_with_roots_and_hook(
        data_dir,
        extra_roots,
        backup_id,
        key_version,
        mode,
        verifier,
        || {},
    )
}

fn build_archive_with_roots_and_hook<H: FnOnce()>(
    data_dir: &Path,
    extra_roots: &[(String, PathBuf)],
    backup_id: &str,
    key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
    on_snapshot_complete: H,
) -> Result<BuiltArchive, String> {
    let staging = tempfile::tempdir().map_err(|error| format!("create backup staging: {error}"))?;
    let staged_data = staging.path().join("data");
    fs::create_dir(&staged_data).map_err(|error| format!("create staged data: {error}"))?;
    // Fence GC before taking the brain's database snapshot. Binary bytes are
    // durable before their references commit, so copying them AFTER SQLite
    // includes every snapshot reference, even as ordinary writes continue.
    // The lease prevents GC from deleting a snapshot reference dropped later.
    let brain_fences = snapshot_brain_databases(data_dir, &staged_data)?;
    copy_consistent_tree(data_dir, data_dir, &staged_data, mode)?;
    for (prefix, root) in extra_roots {
        let extra_dest = staged_data.join(prefix);
        fs::create_dir_all(&extra_dest)
            .map_err(|error| format!("create staged extra root {prefix}: {error}"))?;
        copy_consistent_tree(root, root, &extra_dest, mode)?;
    }
    brain_fences.verify_accounts(data_dir)?;
    drop(brain_fences);
    // The staged copy is now self-contained and consistent; release online
    // write-pause barriers before verification, compression, encryption, and S3 I/O.
    on_snapshot_complete();
    let verification = verify_data_directory_with_verifier(&staged_data, mode, verifier)?;
    check_plugin_databases(&staged_data, mode)?;
    let database_count = verification
        .checks
        .iter()
        .filter(|check| check.contains("SQLite header + integrity_check"))
        .count();
    let mut files = manifest_files(&staged_data, false)?;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    let manifest = BackupManifest {
        schema: BACKUP_SCHEMA,
        build: env!("CARGO_PKG_VERSION").into(),
        backup_id: backup_id.to_owned(),
        created_at: Utc::now(),
        key_version: key_version.to_owned(),
        files,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|error| format!("serialize manifest: {error}"))?;
    let manifest_path = staging.path().join("manifest.json");
    fs::write(&manifest_path, &manifest_bytes)
        .map_err(|error| format!("write manifest: {error}"))?;
    // Encryption consumes an in-memory archive. Release the consistent
    // snapshot before the verifier unpacks a second copy of the data.
    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut tar = Builder::new(encoder);
    tar.append_path_with_name(&manifest_path, "manifest.json")
        .map_err(|error| format!("archive manifest: {error}"))?;
    tar.append_dir_all("data", &staged_data)
        .map_err(|error| format!("archive data: {error}"))?;
    let archive_bytes = tar
        .into_inner()
        .map_err(|error| format!("finish tar: {error}"))?
        .finish()
        .map_err(|error| format!("finish gzip: {error}"))?;
    Ok(BuiltArchive {
        archive_bytes,
        manifest_bytes,
        manifest,
        database_count,
    })
}

fn copy_consistent_tree(
    root: &Path,
    current: &Path,
    destination: &Path,
    mode: VerifyMode,
) -> Result<(), String> {
    for entry in fs::read_dir(current).map_err(|error| format!("read data directory: {error}"))? {
        let entry = entry.map_err(|error| format!("read data entry: {error}"))?;
        let source = entry.path();
        let relative = source
            .strip_prefix(root)
            .map_err(|_| "data path escaped backup root".to_string())?;
        if relative
            .components()
            .next()
            .is_some_and(|component| {
                let name = component.as_os_str();
                // ADR-0233: owner-private acceptance evidence has no implicit
                // backup/export destination, including encrypted Host backups.
                name == "backups" || name == "managed-desktop-evidence"
            })
        {
            continue;
        }
        let metadata = entry
            .file_type()
            .map_err(|error| format!("inspect data entry: {error}"))?;
        let target = destination.join(relative);
        if metadata.is_dir() {
            // Filesystem recovery metadata belongs to the volume, not the Host.
            if mode == VerifyMode::HeadlessHost && relative == Path::new("lost+found") {
                continue;
            }
            fs::create_dir_all(&target).map_err(|error| format!("stage directory: {error}"))?;
            copy_consistent_tree(root, &source, destination, mode)?;
        } else if metadata.is_file() {
            if is_sqlite_sidecar(&source)
                || is_writer_lease(&source)
                || is_rebuildable_sqlite(&source)
                || target.is_file()
            {
                continue;
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| format!("stage parent: {error}"))?;
            }
            if !is_brain_binary(root, &source) && is_sqlite_database(&source)? {
                sqlite_online_copy(&source, &target)?;
            } else {
                fs::copy(&source, &target).map_err(|error| format!("stage file: {error}"))?;
            }
        }
    }
    Ok(())
}

fn is_brain_binary(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let Some(parts) = relative.iter().map(|part| part.to_str()).collect::<Option<Vec<_>>>() else {
        return false;
    };
    let parts = if parts.first() == Some(&"persons") && parts.len() >= 2 {
        &parts[2..]
    } else {
        &parts[..]
    };
    let ["serve", "durability", _, "binary", reference] = parts else {
        return false;
    };
    reference.len() == 64
        && reference
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn verify_brain_root(root: &Path) -> Result<(), String> {
    // Same deployment contract as cognia-server's brain supervisor: an
    // explicitly configured bundle and the shared Node runtime resolver.
    let entry = env_nonempty(crate::runtime::BRAIN_ENTRY_ENV)
        .map(PathBuf::from)
        .filter(|entry| entry.is_file())
        .ok_or("brain verifier unavailable: COGNIA_BRAIN_ENTRY must name the installed brain CLI bundle")?;
    let executable = cognia_core::node_runtime::node_executable()
        .map_err(|error| format!("brain verifier Node runtime unavailable: {error}"))?;
    let mut command = background_command(executable);
    command.arg(entry);
    verify_brain_command(root, command)
}

fn verify_brain_command(root: &Path, mut command: Command) -> Result<(), String> {
    let output = command
        .args(["durability", "verify", "--root"])
        .arg(root)
        .arg("--json")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("brain verifier runtime could not be started: {error}"))?;
    if !output.status.success() {
        if let Ok(record) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
            if record["root"].as_str() == root.to_str() && only_indexes_are_inconsistent(&record) {
                log::warn!("brain durability verify found inconsistent indexes: {record}");
                return Ok(());
            }
        }
        return Err(format!(
            "brain durability verify exited {}: {} {}",
            output.status,
            String::from_utf8_lossy(&output.stdout).trim(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let record: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("invalid brain verifier JSON: {error}"))?;
    if record["ok"] != true || record["root"].as_str() != root.to_str() {
        return Err(format!("brain verifier did not confirm the requested root: {record}"));
    }
    Ok(())
}

/// Indexes are derived from records the brain reported as sound. Refusing the
/// backup over them would leave the account without any recovery point.
fn only_indexes_are_inconsistent(record: &serde_json::Value) -> bool {
    record["faults"].as_array().is_some_and(|faults| {
        !faults.is_empty()
            && faults
                .iter()
                .all(|fault| fault["code"] == "index-inconsistent")
    })
}

fn sqlite_online_copy(source: &Path, destination: &Path) -> Result<(), String> {
    let source = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("open SQLite source {}: {error}", source.display()))?;
    source
        .execute_batch("PRAGMA wal_checkpoint(PASSIVE);")
        .map_err(|error| format!("checkpoint SQLite source: {error}"))?;
    let mut destination = Connection::open(destination)
        .map_err(|error| format!("open SQLite destination: {error}"))?;
    let backup = Backup::new(&source, &mut destination)
        .map_err(|error| format!("start SQLite backup: {error}"))?;
    backup
        .run_to_completion(128, Duration::from_millis(5), None)
        .map_err(|error| format!("copy SQLite database: {error}"))?;
    drop(backup);
    destination
        .execute_batch("PRAGMA journal_mode=DELETE;")
        .map_err(|error| format!("seal SQLite backup: {error}"))
}

// Server initialization creates the first two stores; serve creates the
// idempotency store before starting brains. The remaining stores are lazy
// or desktop-scoped and verified whenever present.
const HOST_DATABASES: &[&str] = &[
    "cognia-server.sqlite",
    "companion-signaling.sqlite",
    "companion-idempotency.sqlite",
    ".cognia/provider-profiles.sqlite",
    "cognia/agent-sessions.sqlite",
    "cognia/jobs.sqlite",
    "cognia/scheduler_metadata.sqlite",
    "cognia/workflow-runs.sqlite",
    "cognia/integration-spool.sqlite",
    "environment.sqlite",
    "companion-bus.sqlite",
    "task-workspaces/task-workspaces.sqlite",
];

/// SQLite stores holding derived, rebuildable embeddings/caches that should
/// never bloat hot backups or block restore verification.
fn is_rebuildable_sqlite(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|name| name.to_str()),
        Some("vectors.sqlite")
    )
}

/// Every initialized brain account store: `serve/durability/<account>` in the
/// Host home and in each person partition.
fn brain_roots(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut homes = vec![root.join("serve")];
    // Person brains receive their own COGNIA_DATA_DIR, not the Host's root.
    let persons = root.join("persons");
    if persons.exists() {
        for entry in
            fs::read_dir(&persons).map_err(|error| format!("read person partitions: {error}"))?
        {
            let entry = entry.map_err(|error| format!("read person partition: {error}"))?;
            if entry
                .file_type()
                .map_err(|error| format!("inspect person partition: {error}"))?
                .is_dir()
            {
                homes.push(entry.path().join("serve"));
            }
        }
    }
    let mut roots = Vec::new();
    for home in homes {
        let durability = home.join("durability");
        if !durability.is_dir() {
            continue;
        }
        for account in fs::read_dir(&durability)
            .map_err(|error| format!("read brain durability {}: {error}", durability.display()))?
        {
            let account = account.map_err(|error| format!("read brain account: {error}"))?;
            if !account
                .file_type()
                .map_err(|error| format!("inspect brain account: {error}"))?
                .is_dir()
            {
                continue;
            }
            // Every account directory under `serve/durability/<account>` must be
            // verified — even if its `sqlite/` directory was deleted leaving only
            // an empty directory or writer lease files (H03).
            roots.push(account.path());
        }
    }
    roots.sort();
    Ok(roots)
}

fn expected_databases(root: &Path, mode: VerifyMode) -> Result<Vec<PathBuf>, String> {
    let mut databases = Vec::new();
    let stores = brain_roots(root)?;
    for (index, name) in HOST_DATABASES.iter().enumerate() {
        let path = root.join(name);
        let mandatory = mode == VerifyMode::HeadlessHost
            && (index < 2 || (index == 2 && !stores.is_empty()));
        if mandatory || path.exists() {
            if !path.is_file() {
                return Err(format!("missing expected Host database: {name}"));
            }
            databases.push(path);
        }
    }
    for brain in &stores {
        // serve keeps every account in one SQLite store; an initialized
        // account root without it is not a store this build can restore.
        let sqlite = brain.join("sqlite/store.sqlite");
        if !sqlite.is_file() {
            return Err(format!(
                "missing expected brain database: {}",
                sqlite.display()
            ));
        }
        databases.push(sqlite);
    }
    Ok(databases)
}

struct BrainCopyFences {
    accounts: Vec<PathBuf>,
    _ledgers: Vec<Connection>,
}

impl BrainCopyFences {
    fn verify_accounts(&self, root: &Path) -> Result<(), String> {
        if brain_roots(root)? != self.accounts {
            return Err("brain account stores changed during backup; retry the backup".into());
        }
        Ok(())
    }
}

fn snapshot_brain_databases(root: &Path, destination: &Path) -> Result<BrainCopyFences, String> {
    let mut leases = BrainCopyFences {
        accounts: brain_roots(root)?,
        _ledgers: Vec::new(),
    };
    for brain in &leases.accounts {
        let source = brain.join("sqlite/store.sqlite");
        if !source.is_file() {
            return Err(format!(
                "missing expected brain database: {}",
                source.display()
            ));
        }
        // This is the exact writer-lock.ts kernel-lock protocol. The backup
        // lease keeps binary GC from deleting a side file the SQLite snapshot
        // references; SQLite writers use a different lease and remain online.
        let file = brain.join(".backup-writer.sqlite");
        let lease = Connection::open(&file)
            .map_err(|error| format!("open backup fence {}: {error}", file.display()))?;
        lease
            .busy_timeout(Duration::ZERO)
            .map_err(|error| format!("set backup fence timeout: {error}"))?;
        lease
            .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
            .map_err(|error| {
                format!(
                    "brain account {} ({}) backup store is busy; wait for the other backup or GC sweep, then retry the backup: {error}",
                    brain.file_name().unwrap_or_default().to_string_lossy(),
                    brain.strip_prefix(root).unwrap_or(brain).display()
                )
            })?;
        leases._ledgers.push(lease);
        let target = destination.join(
            source
                .strip_prefix(root)
                .map_err(|_| "brain path escaped backup root")?,
        );
        fs::create_dir_all(target.parent().ok_or("brain snapshot has no parent")?)
            .map_err(|error| format!("create brain snapshot directory: {error}"))?;
        sqlite_online_copy(&source, &target)?;
    }
    Ok(leases)
}

fn is_writer_lease(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|name| name.to_str()),
        Some(
            ".backup-writer.sqlite" | ".binary-writer.sqlite" | ".sqlite-writer.sqlite"
        )
    )
}

fn sqlite_integrity_smoke(root: &Path, mode: VerifyMode) -> Result<Vec<String>, String> {
    let mut databases = expected_databases(root, mode)?;
    let mut checks = Vec::new();
    visit_files(root, mode == VerifyMode::HeadlessHost, &mut |path| {
        if !databases.iter().any(|known| known == path)
            && !is_writer_lease(path)
            && !is_sqlite_sidecar(path)
            && !is_rebuildable_sqlite(path)
            && !is_brain_binary(root, path)
            && (has_sqlite_extension(path) || is_sqlite_database(path)?)
        {
            databases.push(path.to_owned());
        }
        Ok(())
    })?;
    databases.sort();
    let staging = tempfile::tempdir()
        .map_err(|error| format!("create SQLite verification staging: {error}"))?;
    for (index, path) in databases.into_iter().enumerate() {
        if !is_sqlite_database(&path)? {
            return Err(format!("invalid SQLite header: {}", path.display()));
        }
        // Even a read-only connection can create WAL/SHM files. Check an exact
        // disposable copy (including pending WAL), never the operator's volume.
        let copy = staging.path().join(format!("{index}.sqlite"));
        fs::copy(&path, &copy)
            .map_err(|error| format!("stage verification database {}: {error}", path.display()))?;
        for suffix in ["-wal", "-journal"] {
            let sidecar = PathBuf::from(format!("{}{suffix}", path.display()));
            if sidecar.exists() {
                fs::copy(
                    &sidecar,
                    PathBuf::from(format!("{}{suffix}", copy.display())),
                )
                .map_err(|error| format!("stage verification sidecar: {error}"))?;
            }
        }
        let connection = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("open restored SQLite {}: {error}", path.display()))?;
        let result: String = connection
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(|error| format!("integrity-check SQLite {}: {error}", path.display()))?;
        if result != "ok" {
            return Err(format!(
                "SQLite integrity check failed for {}",
                path.display()
            ));
        }
        checks.push(format!(
            "{}: SQLite header + integrity_check",
            path.strip_prefix(root).unwrap_or(&path).display()
        ));
    }
    Ok(checks)
}

/// Refuse a plugin database that lost its header. Its name has no SQLite
/// extension, so [`sqlite_integrity_smoke`] takes an empty or cut one for an
/// ordinary file. Restoring does not check this: an archive written before
/// this check must stay restorable.
fn check_plugin_databases(root: &Path, mode: VerifyMode) -> Result<(), String> {
    visit_files(root, mode == VerifyMode::HeadlessHost, &mut |path| {
        if is_plugin_database(path) && !is_sqlite_database(path)? {
            return Err(format!(
                "plugin database is empty or damaged: {}; restore a backup of that plugin or \
                 delete the file, then try again",
                path.strip_prefix(root).unwrap_or(path).display()
            ));
        }
        Ok(())
    })
}

/// The databases the plugin runtime opens (`plugin_data.rs` in
/// `cognia-plugin-runtime`): `<plugins>/.host-state/<id>/data/plugin.db` and
/// `<plugins>/.host-state/<id>/managed-ide-state.db`. Until a plugin first runs
/// under a host with that layout, its database is `<plugins>/<id>/data/plugin.db`;
/// afterwards a file of that name belongs to the package.
fn is_plugin_database(path: &Path) -> bool {
    let Some(folder) = path.parent() else {
        return false;
    };
    match path.file_name().and_then(|name| name.to_str()) {
        Some("managed-ide-state.db") => folder
            .parent()
            .is_some_and(|root| root.ends_with(".host-state")),
        Some("plugin.db") if folder.ends_with("data") => {
            let Some((owner, root)) = folder
                .parent()
                .and_then(|owner| Some((owner.file_name()?, owner.parent()?)))
            else {
                return false;
            };
            root.ends_with(".host-state")
                || (root.ends_with("plugins")
                    && !root.join(".host-state").join(owner).join("data").is_dir())
        }
        _ => false,
    }
}

#[cfg(test)]
fn verify_backup_envelope(
    envelope: &[u8],
    key: &[u8; 32],
    backup_id: &str,
    manifest_hash: &str,
) -> Result<(), String> {
    verify_backup_envelope_with_verifier(
        envelope.to_vec(),
        key,
        backup_id,
        manifest_hash,
        VerifyMode::HeadlessHost,
        &verify_brain_root,
    )
}

fn verify_backup_envelope_with_verifier(
    envelope: Vec<u8>,
    key: &[u8; 32],
    backup_id: &str,
    manifest_hash: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<(), String> {
    let key_version = envelope_key_version(&envelope)?;
    let bytes = decrypt_archive(envelope, key)?;
    verify_decrypted_archive(&bytes, backup_id, manifest_hash, &key_version, mode, verifier)
}

fn verify_decrypted_archive(
    archive_bytes: &[u8],
    backup_id: &str,
    manifest_hash: &str,
    expected_key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<(), String> {
    let staging = tempfile::tempdir()
        .map_err(|error| format!("create backup verification staging: {error}"))?;
    unpack_backup(archive_bytes, staging.path())?;
    let manifest_bytes = fs::read(staging.path().join("manifest.json"))
        .map_err(|error| format!("read verification manifest: {error}"))?;
    if hex::encode(Sha256::digest(&manifest_bytes)) != manifest_hash {
        return Err("backup verification manifest hash does not match".into());
    }
    let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("parse verification manifest: {error}"))?;
    if manifest.schema != BACKUP_SCHEMA || manifest.backup_id != backup_id {
        return Err("backup verification identity or schema does not match".into());
    }
    if manifest.key_version != expected_key_version {
        return Err("backup envelope key version does not match the manifest".into());
    }
    let data = staging.path().join("data");
    verify_manifest(&data, &manifest, false)?;
    verify_data_directory_with_verifier(&data, mode, verifier)?;
    Ok(())
}

fn sha256_file(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path).map_err(|error| format!("open file for hashing: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("hash staged file: {error}"))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        total = total.saturating_add(count as u64);
    }
    Ok((hex::encode(hasher.finalize()), total))
}

fn manifest_files(root: &Path, skip_volume_metadata: bool) -> Result<Vec<ManifestFile>, String> {
    let mut files = Vec::new();
    visit_files(root, skip_volume_metadata, &mut |path| {
        let relative = path
            .strip_prefix(root)
            .map_err(|_| "manifest path escaped staging root".to_string())?;
        let path_string = relative
            .to_str()
            .ok_or_else(|| "backup paths must be UTF-8".to_string())?
            .replace('\\', "/");
        let (sha256, size_bytes) = sha256_file(path)?;
        files.push(ManifestFile {
            path: path_string,
            sha256,
            size_bytes,
        });
        Ok(())
    })?;
    Ok(files)
}

fn verify_manifest(
    root: &Path,
    manifest: &BackupManifest,
    skip_volume_metadata: bool,
) -> Result<(), String> {
    let mut actual = manifest_files(root, skip_volume_metadata)?;
    actual.sort_by(|left, right| left.path.cmp(&right.path));
    let mut expected = manifest.files.clone();
    expected.sort_by(|left, right| left.path.cmp(&right.path));
    if actual != expected {
        return Err("restored files do not match the backup manifest".into());
    }
    Ok(())
}

fn visit_files(
    root: &Path,
    skip_volume_metadata: bool,
    visitor: &mut impl FnMut(&Path) -> Result<(), String>,
) -> Result<(), String> {
    for entry in fs::read_dir(root).map_err(|error| format!("read directory: {error}"))? {
        let entry = entry.map_err(|error| format!("read directory entry: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("inspect directory entry: {error}"))?;
        if file_type.is_dir() {
            if skip_volume_metadata && entry.file_name() == "lost+found" {
                continue;
            }
            visit_files(&entry.path(), false, visitor)?;
        } else if file_type.is_file() {
            visitor(&entry.path())?;
        }
    }
    Ok(())
}

fn is_sqlite_database(path: &Path) -> Result<bool, String> {
    let mut file = File::open(path).map_err(|error| format!("inspect file: {error}"))?;
    let mut header = [0_u8; 16];
    let read = file
        .read(&mut header)
        .map_err(|error| format!("inspect file header: {error}"))?;
    Ok(read == header.len() && &header == b"SQLite format 3\0")
}

fn has_sqlite_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("sqlite") || ext.eq_ignore_ascii_case("sqlite3"))
}

fn is_sqlite_sidecar(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    name.ends_with("-wal") || name.ends_with("-shm") || name.ends_with("-journal")
}

/// An encrypted archive. Archives are as large as the user's data, so both
/// directions work in the buffer that already holds it: `body` is the archive
/// itself, encrypted in place.
struct SealedArchive {
    header: Vec<u8>,
    body: Vec<u8>,
    tag: Vec<u8>,
}

impl SealedArchive {
    fn seal(
        header: Vec<u8>,
        associated_data: &[u8],
        nonce: [u8; NONCE_LEN],
        key: &[u8; 32],
        mut archive: Vec<u8>,
    ) -> Result<Self, String> {
        let tag = Aes256Gcm::new_from_slice(key)
            .map_err(|_| "invalid backup key")?
            .encrypt_inout_detached(
                &Nonce::from(nonce),
                associated_data,
                archive.as_mut_slice().into(),
            )
            .map_err(|_| "encrypt backup archive".to_string())?
            .to_vec();
        Ok(Self {
            header,
            body: archive,
            tag,
        })
    }

    fn parts(&self) -> [&[u8]; 3] {
        [&self.header, &self.body, &self.tag]
    }
}

/// Decrypt the body of `envelope` in place and return the archive it held.
/// `None` when it is not authentic.
fn open_sealed_archive(
    mut envelope: Vec<u8>,
    header_len: usize,
    associated_data: &[u8],
    nonce: [u8; NONCE_LEN],
    key: &[u8; 32],
) -> Option<Vec<u8>> {
    let body_end = envelope
        .len()
        .checked_sub(TAG_LEN)
        .filter(|end| *end >= header_len)?;
    let tag = Tag::try_from(&envelope[body_end..]).ok()?;
    Aes256Gcm::new_from_slice(key)
        .ok()?
        .decrypt_inout_detached(
            &Nonce::from(nonce),
            associated_data,
            (&mut envelope[header_len..body_end]).into(),
            &tag,
        )
        .ok()?;
    envelope.truncate(body_end);
    envelope.drain(..header_len);
    Some(envelope)
}

fn encrypt_archive(
    archive: Vec<u8>,
    key: &[u8; 32],
    key_version: &str,
) -> Result<SealedArchive, String> {
    let version = key_version.as_bytes();
    let version_len = u16::try_from(version.len()).map_err(|_| "key version is too long")?;
    let mut nonce = [0_u8; NONCE_LEN];
    rand::fill(&mut nonce);
    let mut header = Vec::with_capacity(ENVELOPE_MAGIC.len() + 2 + version.len() + NONCE_LEN);
    header.extend_from_slice(ENVELOPE_MAGIC);
    header.extend_from_slice(&version_len.to_be_bytes());
    header.extend_from_slice(version);
    header.extend_from_slice(&nonce);
    SealedArchive::seal(header, &[], nonce, key, archive)
}

fn envelope_key_version(envelope: &[u8]) -> Result<String, String> {
    if !envelope.starts_with(ENVELOPE_MAGIC) || envelope.len() < ENVELOPE_MAGIC.len() + 2 {
        return Err("backup envelope has an unsupported format".into());
    }
    let offset = ENVELOPE_MAGIC.len();
    let len = u16::from_be_bytes([envelope[offset], envelope[offset + 1]]) as usize;
    let end = offset + 2 + len;
    let version = envelope
        .get(offset + 2..end)
        .ok_or_else(|| "backup envelope key version is truncated".to_string())?;
    let version = std::str::from_utf8(version)
        .map_err(|_| "backup envelope key version is not UTF-8".to_string())?;
    validate_identifier(version)?;
    Ok(version.to_owned())
}

fn decrypt_archive(envelope: Vec<u8>, key: &[u8; 32]) -> Result<Vec<u8>, String> {
    let version = envelope_key_version(&envelope)?;
    let nonce_start = ENVELOPE_MAGIC.len() + 2 + version.len();
    let nonce_end = nonce_start + NONCE_LEN;
    let nonce: [u8; NONCE_LEN] = envelope
        .get(nonce_start..nonce_end)
        .and_then(|nonce| nonce.try_into().ok())
        .ok_or_else(|| "backup envelope nonce is truncated".to_string())?;
    if envelope.len() == nonce_end {
        return Err("backup envelope ciphertext is empty".into());
    }
    open_sealed_archive(envelope, nonce_end, &[], nonce, key)
        .ok_or_else(|| "backup authentication failed".to_string())
}

/// RFC 2898 PBKDF2-HMAC-SHA256 deriving a 32-byte key (single block `i = 1`).
fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> Result<[u8; 32], String> {
    if iterations == 0 {
        return Err("PBKDF2 iteration count must be positive".into());
    }
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1_u32.to_be_bytes());
    let mut u = hmac_sha256(password, &salt_block)?;
    let mut dk = u;
    for _ in 1..iterations {
        u = hmac_sha256(password, &u)?;
        for (dst, src) in dk.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    Ok(dk)
}

/// Encrypt a desktop hot-backup archive with a user passphrase:
/// `CGDH1 || salt[16] || iterations_be[4] || nonce[12] || aes256gcm(msg, aad=header)`.
fn encrypt_desktop_archive(
    archive: Vec<u8>,
    passphrase: &[u8],
    iterations: u32,
) -> Result<SealedArchive, String> {
    let mut salt = [0_u8; DESKTOP_KDF_SALT_LEN];
    rand::fill(&mut salt);
    let mut nonce = [0_u8; NONCE_LEN];
    rand::fill(&mut nonce);
    let key = pbkdf2_hmac_sha256(passphrase, &salt, iterations)?;
    let mut header = Vec::with_capacity(
        DESKTOP_ENVELOPE_MAGIC.len() + DESKTOP_KDF_SALT_LEN + 4 + NONCE_LEN,
    );
    header.extend_from_slice(DESKTOP_ENVELOPE_MAGIC);
    header.extend_from_slice(&salt);
    header.extend_from_slice(&iterations.to_be_bytes());
    header.extend_from_slice(&nonce);
    let associated_data = header.clone();
    SealedArchive::seal(header, &associated_data, nonce, &key, archive)
}

fn decrypt_desktop_archive(envelope: Vec<u8>, passphrase: &[u8]) -> Result<Vec<u8>, String> {
    let header_len = DESKTOP_ENVELOPE_MAGIC.len() + DESKTOP_KDF_SALT_LEN + 4 + NONCE_LEN;
    if !envelope.starts_with(DESKTOP_ENVELOPE_MAGIC) || envelope.len() <= header_len {
        return Err("desktop backup envelope has an unsupported or truncated format".into());
    }
    let header = envelope[..header_len].to_vec();
    let salt_start = DESKTOP_ENVELOPE_MAGIC.len();
    let salt_end = salt_start + DESKTOP_KDF_SALT_LEN;
    let salt = &header[salt_start..salt_end];
    let iter_bytes: [u8; 4] = header[salt_end..salt_end + 4]
        .try_into()
        .map_err(|_| "desktop backup KDF header is truncated".to_string())?;
    let iterations = u32::from_be_bytes(iter_bytes);
    if !(DESKTOP_MIN_KDF_ITERATIONS..=DESKTOP_MAX_KDF_ITERATIONS).contains(&iterations) {
        return Err("desktop backup KDF iteration count is out of bounds".into());
    }
    let nonce: [u8; NONCE_LEN] = header[salt_end + 4..]
        .try_into()
        .map_err(|_| "desktop backup nonce has an invalid length".to_string())?;
    let key = pbkdf2_hmac_sha256(passphrase, salt, iterations)?;
    open_sealed_archive(envelope, header_len, &header, nonce, &key).ok_or_else(|| {
        "desktop backup decryption failed (wrong passphrase or corrupted file)".to_string()
    })
}

async fn load_backup_key(version: &str) -> Result<[u8; 32], String> {
    let path = if let Some(directory) = env_nonempty("COGNIA_BACKUP_KEY_DIR") {
        PathBuf::from(directory).join(format!("{version}.key"))
    } else {
        PathBuf::from(required_env("COGNIA_BACKUP_KEY_FILE")?)
    };
    let raw = read_secret_file(&path).await?;
    let decoded = hex::decode(raw).map_err(|_| "backup key must be 64 hexadecimal characters")?;
    decoded
        .try_into()
        .map_err(|_| "backup key must decode to 32 bytes".to_string())
}

fn atomic_write(path: &Path, parts: &[&[u8]]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "backup path has no parent directory".to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("create backup: {error}"))?;
    parts
        .iter()
        .try_for_each(|part| temp.as_file_mut().write_all(part))
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|error| format!("persist backup: {error}"))?;
    temp.persist(path)
        .map(|_| ())
        .map_err(|error| format!("publish backup: {}", error.error))
}

/// Resolve aliases through the nearest existing ancestor, even if the output
/// does not exist yet. Never interpret parent segments after a missing path.
fn resolved_target(path: &Path) -> Result<PathBuf, String> {
    if path
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("backup paths cannot contain parent segments".into());
    }
    let absolute = std::path::absolute(path).map_err(|e| format!("resolve backup path: {e}"))?;
    for ancestor in absolute.ancestors() {
        match ancestor.symlink_metadata() {
            Ok(_) => {
                let root = ancestor
                    .canonicalize()
                    .map_err(|e| format!("resolve backup ancestor: {e}"))?;
                let tail = absolute.strip_prefix(ancestor).map_err(|e| e.to_string())?;
                return Ok(if tail.as_os_str().is_empty() {
                    root
                } else {
                    root.join(tail)
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("inspect backup ancestor: {e}")),
        }
    }
    Err("backup path has no existing ancestor".into())
}

fn validate_destination(
    data_dir: &Path,
    destination: &Path,
    mode: VerifyMode,
) -> Result<PathBuf, String> {
    if !destination.is_absolute() || destination.parent().is_none() || destination == Path::new("/")
    {
        return Err("restore destination must be a non-root absolute path".into());
    }
    let live = resolved_target(data_dir)?;
    let destination = resolved_target(destination)?;
    if destination.parent().is_none()
        || destination.starts_with(&live)
        || live.starts_with(&destination)
    {
        return Err("restore destination must be separate from the live data directory".into());
    }
    if destination.exists() {
        if !destination.is_dir() {
            return Err(
                "restore destination must be a new directory or empty mounted volume".into(),
            );
        }
        let entries = fs::read_dir(&destination)
            .map_err(|error| format!("inspect restore destination: {error}"))?;
        let mut occupied = false;
        let mut interrupted = false;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            if matches!(mode, VerifyMode::HeadlessHost)
                && entry.file_name() == "lost+found"
                && entry
                    .file_type()
                    .map_err(|error| error.to_string())?
                    .is_dir()
            {
                continue;
            }
            occupied = true;
            interrupted |= entry
                .file_name()
                .to_string_lossy()
                .starts_with(RESTORE_STAGING_PREFIX);
        }
        if interrupted {
            return Err(format!(
                "restore destination holds what an interrupted restore left behind; the backup is intact, so empty {} and restore again",
                destination.display()
            ));
        }
        if occupied {
            return Err("restore destination is not empty; in-place restore is forbidden".into());
        }
    }
    Ok(destination)
}

/// Move the verified tree's top-level entries into an existing destination
/// on the same filesystem. Nothing already there is replaced, and a failed
/// move puts the entries back so the destination can be used again.
fn move_verified_restore(
    source: &Path,
    destination: &Path,
    rename: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let mut names = fs::read_dir(source)
        .and_then(|entries| {
            entries
                .map(|entry| entry.map(|entry| entry.file_name()))
                .collect::<std::io::Result<Vec<_>>>()
        })
        .map_err(|error| format!("read restore staging: {error}"))?;
    names.sort();
    if let Some(name) = names
        .iter()
        .find(|name| fs::symlink_metadata(destination.join(name)).is_ok())
    {
        return Err(format!(
            "restore destination already holds {}",
            name.to_string_lossy()
        ));
    }
    for (index, name) in names.iter().enumerate() {
        let Err(error) = rename(&source.join(name), &destination.join(name)) else {
            continue;
        };
        let stuck = names[..index]
            .iter()
            .filter(|moved| rename(&destination.join(moved), &source.join(moved)).is_err())
            .map(|moved| moved.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        return Err(if stuck.is_empty() {
            format!(
                "activate restored entry {}: {error}; the destination was left as it was",
                name.to_string_lossy()
            )
        } else {
            format!(
                "activate restored entry {}: {error}; empty {} before restoring again, it still holds {}",
                name.to_string_lossy(),
                destination.display(),
                stuck.join(", ")
            )
        });
    }
    Ok(())
}

fn validate_identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        || matches!(value, "." | "..")
    {
        return Err("backup identifier must be a safe stable identifier".into());
    }
    Ok(())
}

fn canonical_uri(url: &Url) -> String {
    if url.path().is_empty() {
        "/".into()
    } else {
        url.path().to_owned()
    }
}

fn canonical_host(url: &Url) -> Result<String, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?;
    Ok(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    })
}

fn percent_encode(value: &str) -> String {
    let mut output = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            output.push(char::from(byte));
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

fn required_env(name: &str) -> Result<String, String> {
    env_nonempty(name).ok_or_else(|| format!("{name} is required"))
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

async fn read_required_secret_file(env_name: &str) -> Result<String, String> {
    let path = PathBuf::from(required_env(env_name)?);
    read_secret_file(&path).await
}

async fn read_secret_file(path: &Path) -> Result<String, String> {
    let value = tokio::fs::read_to_string(path)
        .await
        .map_err(|error| format!("read secret file {}: {error}", path.display()))?;
    let value = value.trim().to_owned();
    if value.is_empty() {
        return Err(format!("secret file {} is empty", path.display()));
    }
    Ok(value)
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

/// Verify the primary desktop data root plus every extra shared root without
/// silently dropping verification failures from extra roots.
pub async fn verify_desktop_roots(
    primary: &Path,
    extra: &[(&str, PathBuf)],
) -> Result<VerificationResult, String> {
    let mut combined = verify_desktop_data_directory(primary).await?;
    let mut root_results = vec![RootVerificationResult {
        label: "primary".to_string(),
        directory: primary.to_path_buf(),
        ok: combined.sqlite_integrity,
        file_count: combined.file_count,
        sqlite_integrity: combined.sqlite_integrity,
        checks: combined.checks.clone(),
        error: None,
    }];
    for (label, extra_root) in extra {
        match verify_desktop_data_directory(extra_root).await {
            Ok(extra_result) => {
                combined.file_count = combined.file_count.saturating_add(extra_result.file_count);
                combined.sqlite_integrity &= extra_result.sqlite_integrity;
                combined.checks.extend(extra_result.checks.clone());
                root_results.push(RootVerificationResult {
                    label: (*label).to_string(),
                    directory: extra_root.clone(),
                    ok: extra_result.sqlite_integrity,
                    file_count: extra_result.file_count,
                    sqlite_integrity: extra_result.sqlite_integrity,
                    checks: extra_result.checks,
                    error: None,
                });
            }
            Err(error) => {
                combined.sqlite_integrity = false;
                root_results.push(RootVerificationResult {
                    label: (*label).to_string(),
                    directory: extra_root.clone(),
                    ok: false,
                    file_count: 0,
                    sqlite_integrity: false,
                    checks: Vec::new(),
                    error: Some(error),
                });
            }
        }
    }
    combined.root_results = root_results;
    Ok(combined)
}

#[cfg(feature = "tauri-host")]
pub mod commands {
    //! Desktop `#[tauri::command]` surface for whole-machine SQLite hot
    //! backups and disaster-recovery restores (distinct from portable `.cbk`
    //! Dexie packages).

    use super::*;
    use tauri::Manager;

    fn desktop_roots(app: &tauri::AppHandle) -> Result<(PathBuf, Vec<(&'static str, PathBuf)>), String> {
        let primary = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("resolve desktop app data directory: {error}"))?;
        let mut extra = Vec::new();
        if let Ok(shared_base) = app.path().data_dir() {
            let shared_cognia = shared_base.join("cognia");
            if shared_cognia.is_dir() && shared_cognia != primary && !shared_cognia.starts_with(&primary) {
                extra.push(("shared-cognia", shared_cognia));
            }
        }
        Ok((primary, extra))
    }

    #[tauri::command]
    pub async fn desktop_hot_backup_create(
        app: tauri::AppHandle,
        destination_file: String,
        passphrase: String,
    ) -> Result<DesktopHotBackupReport, String> {
        let (primary, extra) = desktop_roots(&app)?;
        create_desktop_hot_backup_with_roots(
            &primary,
            &extra,
            Path::new(&destination_file),
            &passphrase,
        )
        .await
    }

    #[tauri::command]
    pub async fn desktop_hot_backup_restore(
        app: tauri::AppHandle,
        archive_file: String,
        destination_dir: String,
        passphrase: String,
        read_only_smoke: Option<bool>,
    ) -> Result<RestoreResult, String> {
        let (primary, extra) = desktop_roots(&app)?;
        restore_desktop_hot_backup(
            Path::new(&archive_file),
            Path::new(&destination_dir),
            &primary,
            &extra,
            &passphrase,
            read_only_smoke.unwrap_or(true),
        )
        .await
    }

    #[tauri::command]
    pub async fn desktop_hot_backup_verify(
        app: tauri::AppHandle,
        data_directory: Option<String>,
    ) -> Result<VerificationResult, String> {
        if let Some(target) = data_directory.filter(|value| !value.trim().is_empty()) {
            return verify_desktop_data_directory(Path::new(&target)).await;
        }
        let (primary, extra) = desktop_roots(&app)?;
        verify_desktop_roots(&primary, &extra).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    // Exercise the current TS verifier without needing a rebuilt CLI bundle or
    // changing the operator's process environment. Production still resolves
    // COGNIA_BRAIN_ENTRY and Node through the Host's deployment contract.
    fn source_brain_verifier(root: &Path) -> Result<(), String> {
        let script = format!(
            "const c = await import({}); const a = await import({}); process.exitCode = await (c.default ?? c).durabilityCommand((a.default ?? a).parseArgv(process.argv.slice(1)), {{out:{{write: s => process.stdout.write(s), error: s => process.stderr.write(s), json: v => console.log(JSON.stringify(v))}},env:{{}}}});",
            brain_module("cli/src/cli/durability-command.ts"),
            brain_module("cli/src/cli/args.ts")
        );
        verify_brain_command(root, node_script_command(&script))
    }

    fn brain_module(file: &str) -> String {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        serde_json::to_string(&format!("file://{}", repo.join(file).display())).unwrap()
    }

    fn node_script_command(script: &str) -> Command {
        let mut command = Command::new(cognia_core::node_runtime::node_executable().unwrap());
        command.args(["--import", "tsx", "--input-type=module", "-e", script])
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."));
        command
    }

    fn verify_data_directory(root: &Path) -> Result<VerificationResult, String> {
        verify_data_directory_with_verifier(root, VerifyMode::HeadlessHost, &source_brain_verifier)
    }

    fn encrypt_archive(archive: &[u8], key: &[u8; 32], version: &str) -> Result<Vec<u8>, String> {
        super::encrypt_archive(archive.to_vec(), key, version).map(|sealed| sealed.parts().concat())
    }

    fn build_archive(root: &Path, id: &str, key: &str) -> Result<BuiltArchive, String> {
        build_archive_with_verifier(root, id, key, VerifyMode::HeadlessHost, &source_brain_verifier)
    }

    async fn restore_backup(
        root: &Path, id: &str, destination: &Path, smoke: bool,
    ) -> Result<RestoreResult, String> {
        restore_backup_with_verifier(
            root,
            id,
            destination,
            smoke,
            Arc::new(source_brain_verifier),
        )
        .await
    }

    struct BackupTestEnv(Vec<(&'static str, Option<std::ffi::OsString>)>);

    impl BackupTestEnv {
        fn new() -> Self {
            let names = [
                "COGNIA_BACKUP_KEY_VERSION",
                "COGNIA_BACKUP_KEY_FILE",
                "COGNIA_BACKUP_KEY_DIR",
                "COGNIA_REQUIRE_OBJECT_BACKUP",
                "COGNIA_S3_ENDPOINT",
                "COGNIA_S3_BUCKET",
                "COGNIA_S3_ACCESS_KEY_FILE",
                "COGNIA_S3_SECRET_KEY_FILE",
                "COGNIA_S3_SESSION_TOKEN_FILE",
                "COGNIA_S3_PATH_STYLE",
                "COGNIA_BACKUP_PREFIX",
                crate::runtime::BRAIN_ENTRY_ENV,
            ];
            let values = names
                .into_iter()
                .map(|name| (name, std::env::var_os(name)))
                .collect();
            for name in names {
                std::env::remove_var(name);
            }
            Self(values)
        }
    }

    impl Drop for BackupTestEnv {
        fn drop(&mut self) {
            for (name, value) in &self.0 {
                match value {
                    Some(value) => std::env::set_var(name, value),
                    None => std::env::remove_var(name),
                }
            }
        }
    }

    fn seed_host(root: &Path) {
        for name in &HOST_DATABASES[..3] {
            Connection::open(root.join(name))
                .unwrap()
                .execute_batch("CREATE TABLE fixture(value TEXT);")
                .unwrap();
        }
    }

    fn seed_brain(root: &Path) -> PathBuf {
        seed_brain_account(root, "local-account")
    }

    fn seed_brain_account(root: &Path, account: &str) -> PathBuf {
        let brain = root.join("serve/durability").join(account);
        fs::create_dir_all(brain.join("sqlite")).unwrap();
        Connection::open(brain.join("sqlite/store.sqlite"))
            .unwrap()
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE rows(value TEXT);
                CREATE TABLE durability_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE durability_schema(database TEXT PRIMARY KEY, version INTEGER, tables TEXT);
                CREATE TABLE durability_rows_codec1(database TEXT, table_name TEXT, row_key TEXT, value TEXT, value_codec INTEGER);")
            .unwrap();
        brain
    }

    /// Write one attachment row through the brain's own storage engine, so the
    /// fixture is exactly what serve writes (row codec, index, binary side file).
    fn seed_attachment(brain: &Path, attachment: &Path) {
        fs::create_dir_all(brain).unwrap();
        let script = format!(
            "import fs from 'node:fs'; import {{ Dexie }} from 'dexie'; const m = await import({}); const root = {}; const factory = (m.default ?? m).installSqliteIndexedDb({{ mode: 'disk', sqliteDir: root + '/sqlite', binaryRoot: root, rebindable: true, force: true }}); const db = new Dexie('CogniaDB', {{ indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange }}); db.version(1).stores({{ messages: 'id, session' }}); await db.table('messages').put({{ id: 'attachment', session: 's1', value: new Uint8Array(fs.readFileSync({})) }}); db.close(); factory.closeAll();",
            brain_module("lib/db/sqlite-indexeddb/index.ts"),
            serde_json::to_string(brain).unwrap(),
            serde_json::to_string(attachment).unwrap(),
        );
        let output = node_script_command(&script).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn backup_preserves_sqlite_header_attachments_in_every_brain_layout() {
        let attachments = tempfile::tempdir().unwrap();
        let file = attachments.path().join("attachment.sqlite");
        Connection::open(&file).unwrap()
            .execute_batch("CREATE TABLE payload(value BLOB); INSERT INTO payload VALUES (zeroblob(24000));")
            .unwrap();
        let bytes = fs::read(&file).unwrap();
        assert!(bytes.len() > 16 * 1024);
        assert_eq!(&bytes[..16], b"SQLite format 3\0");
        let reference = hex::encode(Sha256::digest(&bytes));
        for partition in ["", "persons/member-A"] {
            {
                let source = tempfile::tempdir().unwrap();
                seed_host(source.path());
                let brain = source.path().join(partition).join("serve/durability/member-A");
                seed_attachment(&brain, &file);
                // Also prove that SQLite-looking bytes need not be a database.
                let mut opaque = vec![7_u8; 20000];
                opaque[..16].copy_from_slice(b"SQLite format 3\0");
                let opaque_ref = hex::encode(Sha256::digest(&opaque));
                fs::write(brain.join("binary").join(&opaque_ref), &opaque).unwrap();
                let built = build_archive(source.path(), "sqlite-attachment", "v1").unwrap();
                let archive_bytes = built.archive_bytes;
                let staged = tempfile::tempdir().unwrap();
                Archive::new(GzDecoder::new(archive_bytes.as_slice())).unpack(staged.path()).unwrap();
                let staged_data = staged.path().join("data");
                let copy = staged_data.join(brain.strip_prefix(source.path()).unwrap());
                assert_eq!(fs::read(copy.join("binary").join(&reference)).unwrap(), bytes);
                assert_eq!(fs::read(copy.join("binary").join(&opaque_ref)).unwrap(), opaque);
                verify_data_directory(&staged_data).unwrap();
                fs::write(copy.join("binary").join(&opaque_ref), b"changed orphan").unwrap();
                assert!(verify_data_directory(&staged_data).unwrap_err().contains("content hash mismatch"));
            }
        }
    }

    #[test]
    fn backup_delegates_missing_references_and_damaged_rows_to_the_brain() {
        for fault in ["missing binary", "unsupported codec"] {
            let source = tempfile::tempdir().unwrap();
            seed_host(source.path());
            let attachment = source.path().join("attachment");
            fs::write(&attachment, vec![1_u8; 20000]).unwrap();
            let brain = source.path().join("persons/member-A/serve/durability/member-A");
            seed_attachment(&brain, &attachment);
            verify_data_directory(source.path()).unwrap();
            if fault == "missing binary" {
                fs::remove_dir_all(brain.join("binary")).unwrap();
            } else {
                // SQLite's own integrity check passes; only the brain knows
                // which value codecs exist.
                Connection::open(brain.join("sqlite/store.sqlite"))
                    .unwrap()
                    .execute_batch("UPDATE idb_records SET value_codec = 99;")
                    .unwrap();
            }
            let error = verify_data_directory(source.path()).unwrap_err();
            assert!(error.contains("brain verification failed"), "{error}");
            assert!(
                error.contains(if fault == "missing binary" {
                    "is missing"
                } else {
                    "codec: 99"
                }),
                "{error}"
            );
            assert!(build_archive(source.path(), "damaged", "v1").is_err());
            // A valid archive manifest cannot conceal a brain recovery fault.
            let archive = previous_backup_archive(source.path(), "damaged");
            let unpacked = tempfile::tempdir().unwrap();
            Archive::new(GzDecoder::new(archive.as_slice())).unpack(unpacked.path()).unwrap();
            let hash = hex::encode(Sha256::digest(fs::read(unpacked.path().join("manifest.json")).unwrap()));
            let key = [1_u8; 32];
            let envelope = encrypt_archive(&archive, &key, "key-v1").unwrap();
            assert!(verify_backup_envelope_with_verifier(
                envelope,
                &key,
                "damaged",
                &hash,
                VerifyMode::HeadlessHost,
                &source_brain_verifier
            )
            .is_err());
        }
    }

    #[test]
    fn the_archive_does_not_keep_the_staged_tree_alive() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        seed_brain(source.path());
        let paths = Arc::new(Mutex::new(Vec::new()));
        let seen = paths.clone();
        let archive = build_archive_with_verifier(
            source.path(),
            "verified",
            "v1",
            VerifyMode::HeadlessHost,
            &move |root| {
                seen.lock().unwrap().push(root.to_owned());
                Ok(())
            },
        )
        .unwrap();
        let paths = paths.lock().unwrap();
        assert!(!paths.is_empty());
        assert!(paths.iter().all(|path| !path.exists()));
        assert!(!archive.manifest.files.is_empty());
    }

    #[test]
    fn backup_verifier_seam_requires_every_account_and_fails_closed_without_runtime() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        seed_brain(source.path());
        seed_brain_account(&source.path().join("persons/member-A"), "member-A");
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let calls = seen.clone();
        let pass = move |root: &Path| {
            calls.lock().unwrap().push(root.to_owned());
            Ok(())
        };
        verify_data_directory_with_verifier(source.path(), VerifyMode::HeadlessHost, &pass)
            .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2);
        let fail = |root: &Path| {
            if root.ends_with("member-A") { Err("injected brain fault".into()) } else { Ok(()) }
        };
        assert!(
            verify_data_directory_with_verifier(source.path(), VerifyMode::HeadlessHost, &fail)
                .unwrap_err()
                .contains("injected brain fault")
        );
        assert!(build_archive_with_verifier(
            source.path(),
            "refused",
            "v1",
            VerifyMode::HeadlessHost,
            &fail
        )
        .is_err());
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        assert!(super::verify_data_directory(source.path()).unwrap_err().contains("COGNIA_BRAIN_ENTRY"));
    }

    #[test]
    fn backup_verifier_requires_successful_json_for_the_requested_root() {
        let root = Path::new("/staged/account");
        for script in [
            "console.log(JSON.stringify({ok:true,root:process.argv[4]}))",
            "console.log(JSON.stringify({ok:false,root:process.argv[4]}))",
            "console.log(JSON.stringify({ok:true,root:'/other'}))",
            "console.log('not JSON')",
            "console.log(JSON.stringify({ok:true,root:process.argv[4]})); process.exitCode=1",
        ] {
            let mut command = Command::new(cognia_core::node_runtime::node_executable().unwrap());
            command.args(["-e", script]);
            let result = verify_brain_command(root, command);
            assert_eq!(result.is_ok(), script == "console.log(JSON.stringify({ok:true,root:process.argv[4]}))", "{result:?}");
        }
        assert!(verify_brain_command(root, Command::new("/missing/brain-node")).unwrap_err().contains("could not be started"));
    }

    #[test]
    fn backup_accepts_only_faults_that_leave_every_record_sound() {
        let root = Path::new("/staged/account");
        let verdict = |requested: &str, codes: &[&str]| {
            let faults = codes
                .iter()
                .map(|code| serde_json::json!({ "code": code, "message": "fault" }))
                .collect::<Vec<_>>();
            let record = serde_json::json!({ "ok": false, "root": requested, "faults": faults });
            let mut command = Command::new(cognia_core::node_runtime::node_executable().unwrap());
            command.args([
                "-e",
                &format!("console.log({:?}); process.exitCode=1", record.to_string()),
            ]);
            verify_brain_command(root, command)
        };
        verdict("/staged/account", &["index-inconsistent"]).unwrap();
        verdict(
            "/staged/account",
            &["index-inconsistent", "index-inconsistent"],
        )
        .unwrap();
        assert!(verdict("/other", &["index-inconsistent"]).is_err());
        assert!(verdict("/staged/account", &[]).is_err());
        assert!(verdict(
            "/staged/account",
            &["index-inconsistent", "sqlite-integrity-failure"]
        )
        .is_err());
    }

    #[test]
    fn backup_checks_auxiliary_stores_and_survives_an_inconsistent_index() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let attachment = source.path().join("attachment");
        fs::write(&attachment, vec![1_u8; 20000]).unwrap();
        let brain = source.path().join("serve/durability/member-A");
        seed_attachment(&brain, &attachment);
        let store = brain.join("sqlite/store.sqlite");
        let auxiliary = brain.join("sqlite/db-plugin.sqlite");
        fs::copy(&store, &auxiliary).unwrap();
        Connection::open(&store)
            .unwrap()
            .execute_batch("DELETE FROM idb_index_entries;")
            .unwrap();
        build_archive(source.path(), "index", "v1").unwrap();

        Connection::open(&auxiliary)
            .unwrap()
            .execute_batch("UPDATE idb_records SET value_codec = 99;")
            .unwrap();
        let error = verify_data_directory(source.path()).unwrap_err();
        assert!(error.contains("db-plugin.sqlite"), "{error}");
        assert!(build_archive(source.path(), "damaged", "v1").is_err());
    }

    #[test]
    fn backup_uses_configured_brain_entry_with_the_host_node_runtime() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        let source = tempfile::tempdir().unwrap();
        let runtime = tempfile::tempdir().unwrap();
        seed_host(source.path());
        seed_brain(source.path());
        let entry = runtime.path().join("brain verifier.mjs");
        std::env::set_var(crate::runtime::BRAIN_ENTRY_ENV, &entry);
        assert!(super::verify_data_directory(source.path())
            .unwrap_err()
            .contains("brain verifier unavailable"));
        // This fixture checks the production process boundary; codec and
        // recovery behavior are exercised by source_brain_verifier above.
        fs::write(&entry, r#"
            const args = process.argv.slice(2);
            const valid = args.length === 5 && args[0] === 'durability'
                && args[1] === 'verify' && args[2] === '--root' && args[4] === '--json';
            console.log(JSON.stringify({ok: valid, root: args[3]}));
            process.exitCode = valid ? 0 : 1;
        "#).unwrap();
        super::verify_data_directory(source.path()).unwrap();
        fs::write(&entry, "console.log(JSON.stringify({ok:false,root:process.argv[5]}))").unwrap();
        assert!(super::verify_data_directory(source.path())
            .unwrap_err()
            .contains("did not confirm the requested root"));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn backup_restore_and_publication_require_the_injected_brain_verifier() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let secrets = tempfile::tempdir().unwrap();
        seed_host(source.path());
        seed_brain(source.path());
        let key = [9_u8; 32];
        let key_file = secrets.path().join("backup.key");
        fs::write(&key_file, hex::encode(key)).unwrap();
        std::env::set_var("COGNIA_BACKUP_KEY_VERSION", "key-v1");
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", key_file);
        let refused = create_verified_backup_with_verifier(
            source.path(), "refused", "key-v1", &key,
            |_| async { panic!("failed brain verification must prevent publication") },
            Arc::new(|_| Err("injected brain fault".into())),
        ).await;
        assert!(refused.unwrap_err().contains("injected brain fault"));
        assert!(!source.path().join("backups/refused.cgbk").exists());
        let result = create_verified_backup_with_verifier(
            source.path(),
            "accepted",
            "key-v1",
            &key,
            |_| async { Ok(None) },
            Arc::new(source_brain_verifier),
        )
        .await
        .unwrap();
        assert!(result.recovery_points[0].verified);
        let target = destination.path().canonicalize().unwrap().join("restored");
        assert!(restore_backup_with_verifier(
            source.path(),
            "accepted",
            &target,
            true,
            Arc::new(|_| Err("injected restore fault".into())),
        ).await.unwrap_err().contains("injected restore fault"));
        assert!(!target.exists());
        let observed = std::sync::Arc::new(Mutex::new(Vec::new()));
        let calls = observed.clone();
        let verifier: Arc<BrainVerifier> = Arc::new(move |root: &Path| {
            calls.lock().unwrap().push(root.to_owned());
            source_brain_verifier(root)
        });
        restore_backup_with_verifier(source.path(), "accepted", &target, true, verifier).await.unwrap();
        let calls = observed.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].starts_with(destination.path().canonicalize().unwrap()));
        assert_eq!(calls[1], target.join("serve/durability/local-account"));
    }

    // Schema-1 archive writer from before H09-H11. These fixtures contain
    // closed SQLite databases and stable table files, so no online copy is
    // needed. Do not call today's builder or its layout/fence verification.
    fn previous_backup_archive(data: &Path, id: &str) -> Vec<u8> {
        let mut files = manifest_files(data, false).unwrap();
        files.sort_by(|left, right| left.path.cmp(&right.path));
        let manifest = BackupManifest {
            schema: 1,
            build: "0.1.0".into(),
            backup_id: id.into(),
            created_at: Utc::now(),
            key_version: "key-v1".into(),
            files,
        };
        let bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        let mut tar = Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o600);
        header.set_cksum();
        tar.append_data(&mut header, "manifest.json", bytes.as_slice())
            .unwrap();
        tar.append_dir_all("data", data).unwrap();
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn backup_restores_previous_archives_without_a_brain_store() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        let secrets = tempfile::tempdir().unwrap();
        let key = [9_u8; 32];
        let key_file = secrets.path().join("backup.key");
        fs::write(&key_file, hex::encode(key)).unwrap();
        std::env::set_var("COGNIA_BACKUP_KEY_VERSION", "key-v1");
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", &key_file);
        for layout in ["no-brain", "not-booted"] {
            let source = tempfile::tempdir().unwrap();
            let destination = tempfile::tempdir().unwrap();
            seed_host(source.path());
            if layout == "not-booted" {
                fs::create_dir(source.path().join("serve")).unwrap();
                fs::remove_file(source.path().join("companion-idempotency.sqlite")).unwrap();
            }
            let archive = previous_backup_archive(source.path(), layout);
            fs::create_dir(source.path().join("backups")).unwrap();
            fs::write(
                source.path().join("backups").join(format!("{layout}.cgbk")),
                encrypt_archive(&archive, &key, "key-v1").unwrap(),
            )
            .unwrap();
            let target = destination.path().join("restored");
            let report = restore_backup(source.path(), layout, &target, true)
                .await
                .unwrap();
            assert!(report.read_only_smoke);
            let verified = verify_data_directory(&target).unwrap();
            assert!(verified.sqlite_integrity);
        }
    }

    #[test]
    fn backup_accepts_uninitialized_serve_without_a_store() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        fs::create_dir_all(root.path().join("serve")).unwrap();
        verify_data_directory(root.path()).unwrap();
        build_archive(root.path(), "not-booted", "v1").unwrap();
    }

    #[test]
    fn backup_discovers_person_and_host_accounts_and_notices_partition_changes() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        let host = seed_brain(root.path());
        let member = seed_brain_account(&root.path().join("persons/member-A"), "member-A");
        let before = brain_roots(root.path()).unwrap();
        assert_eq!(
            before.len(),
            2,
            "must discover both {} and {}",
            host.display(),
            member.display()
        );
        let staged = tempfile::tempdir().unwrap();
        let fences = snapshot_brain_databases(root.path(), staged.path()).unwrap();
        fences.verify_accounts(root.path()).unwrap();
        seed_brain_account(&root.path().join("persons/member-B"), "member-B");
        assert_ne!(brain_roots(root.path()).unwrap(), before);
        assert!(fences
            .verify_accounts(root.path())
            .unwrap_err()
            .contains("stores changed during backup"));
    }

    #[test]
    fn backup_verification_rejects_unrecognized_and_damaged_stores() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("readme.txt"), b"not a Host").unwrap();
        assert!(verify_data_directory(root.path()).is_err());
        fs::write(
            root.path().join("cognia-server.sqlite"),
            b"damaged SQLite header",
        )
        .unwrap();
        assert!(verify_data_directory(root.path()).is_err());
    }

    #[test]
    fn backup_verification_requires_host_databases_and_reports_checks_read_only() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        for name in &HOST_DATABASES[3..] {
            let file = root.path().join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            Connection::open(file)
                .unwrap()
                .execute_batch("CREATE TABLE lazy(value TEXT);")
                .unwrap();
        }
        let brain = seed_brain(root.path());
        let before = manifest_files(root.path(), false).unwrap();
        let report = verify_data_directory(root.path()).unwrap();
        assert!(report.sqlite_integrity);
        for name in HOST_DATABASES {
            assert!(report
                .checks
                .contains(&format!("{name}: SQLite header + integrity_check")));
        }
        assert!(report
            .checks
            .iter()
            .any(|check| check.contains("serve/durability/local-account/sqlite/store.sqlite")));
        assert_eq!(manifest_files(root.path(), false).unwrap(), before);
        let schema: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/companion-response-schemas.json"
        ))
        .unwrap();
        let serialized = serde_json::to_value(report).unwrap();
        for name in serialized.as_object().unwrap().keys() {
            assert!(
                schema["$defs"]["HostBackupVerificationResult"]["properties"]
                    .get(name)
                    .is_some()
            );
        }
        fs::remove_file(brain.join("sqlite/store.sqlite")).unwrap();
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("missing expected brain database"));
    }

    #[test]
    fn backup_verification_rejects_missing_headers_and_corrupt_pages_in_known_databases() {
        for name in HOST_DATABASES {
            let root = tempfile::tempdir().unwrap();
            seed_host(root.path());
            let file = root.path().join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, b"damaged header").unwrap();
            let error = verify_data_directory(root.path()).unwrap_err();
            assert!(
                error.contains("invalid SQLite header") && error.contains(name),
                "{error}"
            );
        }
        for name in &HOST_DATABASES[..3] {
            let root = tempfile::tempdir().unwrap();
            seed_host(root.path());
            seed_brain(root.path());
            fs::remove_file(root.path().join(name)).unwrap();
            assert!(verify_data_directory(root.path())
                .unwrap_err()
                .contains(name));
        }
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        let brain = seed_brain(root.path());
        let file = brain.join("sqlite/store.sqlite");
        let mut bytes = fs::read(&file).unwrap();
        bytes[100] = 0xff;
        fs::write(&file, bytes).unwrap();
        assert!(is_sqlite_database(&file).unwrap());
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("integrity-check SQLite"));
        fs::write(file, b"damaged brain header").unwrap();
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("invalid SQLite header"));
    }

    #[test]
    fn backup_verification_checks_initialized_brain_layouts() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        fs::create_dir_all(root.path().join("serve/durability")).unwrap();
        verify_data_directory(root.path()).unwrap();
        let brain = seed_brain(root.path());
        // A binary directory marks a used store even if its entire SQLite directory is lost.
        fs::create_dir(brain.join("binary")).unwrap();
        fs::remove_dir_all(brain.join("sqlite")).unwrap();
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("missing expected brain database"));

        // Even when an account root loses `sqlite/` completely and only empty dir or
        // recognized lease files remain, directory verification must still fail closed (H03).
        fs::remove_dir_all(brain.join("binary")).unwrap();
        fs::write(brain.join(".sqlite-writer.sqlite"), b"").unwrap();
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("missing expected brain database"));
        fs::remove_file(brain.join(".sqlite-writer.sqlite")).unwrap();
        assert!(verify_data_directory(root.path())
            .unwrap_err()
            .contains("missing expected brain database"));
    }

    #[tokio::test]
    async fn online_backup_releases_snapshot_hook_before_verification_and_object_store_publish() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        seed_brain(source.path());
        let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let hook_events = Arc::clone(&events);
        let verify_events = Arc::clone(&events);
        let publish_events = Arc::clone(&events);
        let key = [7_u8; 32];
        let result = create_verified_backup_with_hook(
            source.path(),
            "hook-order",
            "v1",
            &key,
            move |envelope| async move {
                publish_events.lock().unwrap().push("publish");
                Ok(Some(envelope))
            },
            Arc::new(move |root| {
                verify_events.lock().unwrap().push("verify");
                source_brain_verifier(root)
            }),
            move || {
                hook_events.lock().unwrap().push("snapshot_complete");
            },
        )
        .await
        .unwrap();
        assert_eq!(result.recovery_points.len(), 1);
        let recorded = events.lock().unwrap().clone();
        assert_eq!(
            recorded.first().copied(),
            Some("snapshot_complete"),
            "write-pause release hook must run before verification and publish: {recorded:?}"
        );
        assert!(recorded.contains(&"verify"));
        assert!(recorded.contains(&"publish"));
    }

    #[test]
    fn backup_verification_checks_pending_wal_without_modifying_the_target() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        let brain = seed_brain(root.path());
        let live = Connection::open(brain.join("sqlite/store.sqlite")).unwrap();
        live.execute_batch("PRAGMA writable_schema=ON; UPDATE sqlite_master SET rootpage=999999 WHERE name='rows';").unwrap();
        assert!(
            fs::metadata(brain.join("sqlite/store.sqlite-wal"))
                .unwrap()
                .len()
                > 0
        );
        let before = manifest_files(root.path(), false).unwrap();
        assert!(verify_data_directory(root.path()).is_err());
        assert_eq!(manifest_files(root.path(), false).unwrap(), before);
    }

    fn brain_gc(brain: &Path) -> Vec<String> {
        // Exercise the actual Node GC against Rust's SQLite kernel lock.
        let module = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../lib/db/sqlite-indexeddb/binary-store.ts");
        let script = format!(
            "const m = await import({}); const {{pruneBinaries}} = m.default ?? m; console.log(JSON.stringify(pruneBinaries({}, new Set(), Date.now(), 0)));",
            serde_json::to_string(&format!("file://{}", module.display())).unwrap(),
            serde_json::to_string(brain).unwrap(),
        );
        let output = std::process::Command::new("node")
            .args(["--import", "tsx", "--input-type=module", "-e", &script])
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    #[test]
    fn backup_snapshots_brain_before_side_files_and_fences_cross_process_gc() {
        backup_snapshot_interleaving("");
    }

    #[test]
    fn backup_snapshots_person_brain_before_side_files_and_fences_cross_process_gc() {
        backup_snapshot_interleaving("persons/member-A");
    }

    fn backup_snapshot_interleaving(partition: &str) {
        let root = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        seed_host(root.path());
        let account = if partition.is_empty() {
            "local-account"
        } else {
            "member-A"
        };
        let brain = seed_brain_account(&root.path().join(partition), account);
        fs::create_dir_all(brain.join("binary")).unwrap();
        let reference = hex::encode(Sha256::digest(b"snapshot bytes"));
        fs::write(brain.join("binary").join(&reference), b"snapshot bytes").unwrap();
        let live = Connection::open(brain.join("sqlite/store.sqlite")).unwrap();
        live.execute("INSERT INTO rows VALUES (?1)", [&reference])
            .unwrap();
        let leases = snapshot_brain_databases(root.path(), destination.path()).unwrap();
        // Drop the reference AFTER the snapshot, and try to collect its bytes.
        live.execute_batch("DELETE FROM rows;").unwrap();
        assert!(brain_gc(&brain).is_empty());
        // A commit after the snapshot must not enter the staged database.
        let next = hex::encode(Sha256::digest(b"new bytes"));
        fs::write(brain.join("binary").join(&next), b"new bytes").unwrap();
        live.execute("INSERT INTO rows VALUES (?1)", [&next])
            .unwrap();
        copy_consistent_tree(
            root.path(),
            root.path(),
            destination.path(),
            VerifyMode::HeadlessHost,
        )
        .unwrap();
        verify_data_directory(destination.path()).unwrap();
        let staged_brain = destination
            .path()
            .join(brain.strip_prefix(root.path()).unwrap());
        let staged_db = Connection::open(staged_brain.join("sqlite/store.sqlite")).unwrap();
        let references: Vec<String> = staged_db
            .prepare("SELECT value FROM rows")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(references, vec![reference.clone()]);
        assert_eq!(
            fs::read(staged_brain.join("binary").join(&reference)).unwrap(),
            b"snapshot bytes"
        );
        assert!(!staged_brain.join(".backup-writer.sqlite").exists());
        drop(leases);
        assert!(brain_gc(&brain).contains(&reference));
    }

    #[test]
    fn backup_refuses_a_busy_fence_and_releases_it_on_copy_failure() {
        let root = tempfile::tempdir().unwrap();
        seed_host(root.path());
        let brain = seed_brain(root.path());
        let lease = Connection::open(brain.join(".backup-writer.sqlite")).unwrap();
        lease.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        assert!(build_archive(root.path(), "busy", "v1")
            .err()
            .unwrap()
            .contains("busy"));
        drop(lease);
        fs::write(brain.join("sqlite/store.sqlite"), b"broken").unwrap();
        assert!(build_archive(root.path(), "broken", "v1").is_err());
        let lease = Connection::open(brain.join(".backup-writer.sqlite")).unwrap();
        lease.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    }

    #[test]
    fn archive_round_trip_uses_online_sqlite_copy_and_rejects_tampering() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let db_path = source.path().join("cognia-server.sqlite");
        let connection = Connection::open(&db_path).unwrap();
        connection
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE items(value TEXT); INSERT INTO items VALUES ('durable');")
            .unwrap();
        fs::write(source.path().join("config.json"), b"{\"ok\":true}").unwrap();

        let built = build_archive(source.path(), "backup-1", "key-v1").unwrap();
        assert_eq!(built.manifest.schema, BACKUP_SCHEMA);
        assert_eq!(built.manifest.files.len(), 4);
        assert!(built
            .manifest
            .files
            .iter()
            .all(|file| !file.path.ends_with("-wal")));

        let key = [7_u8; 32];
        let built_bytes = built.archive_bytes;
        let envelope = encrypt_archive(&built_bytes, &key, "key-v1").unwrap();
        assert_eq!(envelope_key_version(&envelope).unwrap(), "key-v1");
        assert_eq!(
            decrypt_archive(envelope.clone(), &key).unwrap(),
            built_bytes
        );
        let hash = hex::encode(Sha256::digest(&built.manifest_bytes));
        verify_backup_envelope(&envelope, &key, "backup-1", &hash).unwrap();
        let mut wrong_version = envelope.clone();
        wrong_version[ENVELOPE_MAGIC.len() + 2 + "key-v1".len() - 1] = b'2';
        assert!(verify_backup_envelope(&wrong_version, &key, "backup-1", &hash).is_err());
        assert!(verify_backup_envelope(&envelope, &key, "another-backup", &hash).is_err());
        assert!(verify_backup_envelope(&envelope, &key, "backup-1", "wrong hash").is_err());
        let mut tampered = envelope;
        *tampered.last_mut().unwrap() ^= 1;
        assert!(decrypt_archive(tampered.clone(), &key).is_err());
        assert!(verify_backup_envelope(&tampered, &key, "backup-1", &hash).is_err());
    }

    /// F26: the maintenance containers mount the destination volume at
    /// `/restore` under a read-only root. The restore stages inside the
    /// volume, moves the tree into place and leaves nothing else behind.
    #[cfg(unix)]
    #[test]
    fn a_restore_into_a_mounted_volume_needs_no_writable_parent() {
        use std::os::unix::fs::PermissionsExt as _;
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        fs::write(source.path().join("config.json"), b"{\"ok\":true}").unwrap();
        let built = build_archive(source.path(), "backup-1", "key-v1").unwrap();
        let bytes = built.archive_bytes;

        let root = tempfile::tempdir().unwrap();
        let volume = root.path().join("restore");
        fs::create_dir(&volume).unwrap();
        fs::create_dir(volume.join("lost+found")).unwrap();
        validate_destination(source.path(), &volume, VerifyMode::HeadlessHost).unwrap();
        assert!(validate_destination(source.path(), &volume, VerifyMode::DesktopHost).is_err());
        fs::write(volume.join("lost+found/system-entry"), b"preserved").unwrap();
        fs::write(volume.join("existing"), b"data").unwrap();
        assert!(validate_destination(source.path(), &volume, VerifyMode::HeadlessHost).is_err());
        fs::remove_file(volume.join("existing")).unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let parent_is_read_only = fs::write(root.path().join("probe"), b"x").is_err();
        let restored = restore_decrypted_archive(
            &bytes,
            Some("backup-1"),
            &volume,
            false,
            VerifyMode::HeadlessHost,
            &verify_brain_root,
        );
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).unwrap();
        if !parent_is_read_only {
            // Running as root: permissions cannot make the parent read-only.
            return;
        }
        let restored = restored.unwrap();
        assert_eq!(restored.recovery_point_id, "backup-1");
        assert_eq!(
            fs::read(volume.join("config.json")).unwrap(),
            b"{\"ok\":true}"
        );
        let leftovers: Vec<String> = fs::read_dir(&volume)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".cognia-restore-"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        // A destination that already holds restored data is not overwritten.
        let again = restore_decrypted_archive(
            &bytes,
            Some("backup-1"),
            &volume,
            false,
            VerifyMode::HeadlessHost,
            &verify_brain_root,
        );
        assert!(again.unwrap_err().contains("already holds"));
    }

    #[test]
    fn a_failed_restore_move_leaves_the_destination_usable() {
        let root = tempfile::tempdir().unwrap();
        let (source, destination) = (root.path().join("staged"), root.path().join("volume"));
        fs::create_dir_all(source.join("persons")).unwrap();
        fs::create_dir(&destination).unwrap();
        for name in ["a.sqlite", "b.sqlite", "persons/c.json"] {
            fs::write(source.join(name), name).unwrap();
        }
        let listing = |directory: &Path| {
            let mut names = fs::read_dir(directory)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect::<Vec<_>>();
            names.sort();
            names
        };
        let whole = listing(&source);
        let error = move_verified_restore(&source, &destination, |from, to| {
            if from.ends_with("staged/b.sqlite") {
                return Err(std::io::Error::other("disk error"));
            }
            fs::rename(from, to)
        })
        .unwrap_err();
        assert!(
            error.contains("b.sqlite") && error.contains("left as it was"),
            "{error}"
        );
        assert!(listing(&destination).is_empty());
        assert_eq!(listing(&source), whole);

        // Nothing moves when a later entry would collide.
        fs::write(destination.join("persons"), b"mine").unwrap();
        let collision =
            move_verified_restore(&source, &destination, |from, to| fs::rename(from, to));
        assert!(collision.unwrap_err().contains("already holds persons"));
        assert_eq!(listing(&destination), ["persons"]);
        fs::remove_file(destination.join("persons")).unwrap();

        move_verified_restore(&source, &destination, |from, to| fs::rename(from, to)).unwrap();
        assert_eq!(listing(&destination), whole);
        assert_eq!(
            fs::read(destination.join("persons/c.json")).unwrap(),
            b"persons/c.json"
        );
    }

    #[test]
    fn a_destination_left_by_an_interrupted_restore_is_named_as_such() {
        let live = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        fs::write(destination.path().join("a.sqlite"), b"moved").unwrap();
        fs::create_dir(
            destination
                .path()
                .join(format!("{RESTORE_STAGING_PREFIX}x1")),
        )
        .unwrap();
        for mode in [VerifyMode::HeadlessHost, VerifyMode::DesktopHost] {
            let error = validate_destination(live.path(), destination.path(), mode).unwrap_err();
            assert!(error.contains("interrupted restore"), "{error}");
        }
    }

    #[test]
    fn archive_excludes_acceptance_metadata_images_and_pending_evidence_files() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let evidence = source.path().join("managed-desktop-evidence");
        fs::create_dir_all(evidence.join("staging")).unwrap();
        fs::write(evidence.join("index.enc"), b"private decisions").unwrap();
        fs::write(evidence.join("staging/frame.enc"), b"private screenshot").unwrap();
        fs::write(source.path().join("config.json"), b"{}").unwrap();
        let built = build_archive(source.path(), "private-evidence", "key-v1").unwrap();
        assert_eq!(built.manifest.files.len(), 4);
        assert!(built
            .manifest
            .files
            .iter()
            .any(|file| file.path == "config.json"));
        let built_bytes = built.archive_bytes;
        let decoder = flate2::read::GzDecoder::new(built_bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            assert!(!entry.path().unwrap().to_string_lossy().contains("managed-desktop-evidence"));
        }
    }

    #[test]
    fn sigv4_is_deterministic_and_signs_session_tokens() {
        let url = Url::parse("https://bucket.s3.example.com/cognia/backup.cgbk").unwrap();
        let signed = sign_v4(
            &reqwest::Method::PUT,
            &url,
            &hex::encode(Sha256::digest(b"payload")),
            DateTime::parse_from_rfc3339("2026-08-01T10:11:12Z")
                .unwrap()
                .with_timezone(&Utc),
            "auto",
            "access",
            "secret",
            Some("session-token"),
        )
        .unwrap();
        assert_eq!(signed.amz_date, "20260801T101112Z");
        assert!(signed
            .authorization
            .contains("Credential=access/20260801/auto/s3/aws4_request"));
        assert!(signed.authorization.contains("x-amz-security-token"));
    }

    #[test]
    fn audit_backup_rejects_link_entries_before_extracting_them() {
        let mut archive = Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Symlink);
        header.set_size(0);
        header.set_mode(0o600);
        archive
            .append_link(&mut header, "data/link", "other")
            .unwrap();
        let bytes = archive.into_inner().unwrap().finish().unwrap();
        let dir = tempfile::tempdir().unwrap();
        assert!(unpack_backup(&bytes, dir.path())
            .unwrap_err()
            .contains("regular files"));
        assert!(dir.path().join("data/link").symlink_metadata().is_err());
    }

    #[test]
    fn audit_backup_version_must_be_an_identifier() {
        for invalid in ["", ".", "..", "bad/name", "bad:name"] {
            let raw = encrypt_archive(b"test", &[0; 32], invalid).unwrap();
            assert!(envelope_key_version(&raw).is_err());
        }
    }

    #[test]
    fn audit_new_restore_target_resolves_existing_ancestors() {
        let tmp = tempfile::tempdir().unwrap();
        let live = tmp.path().join("live");
        let out = tmp.path().join("out");
        fs::create_dir(&live).unwrap();
        fs::create_dir(&out).unwrap();
        assert!(
            validate_destination(&live, &out.join("../live/new"), VerifyMode::HeadlessHost)
                .is_err()
        );
        #[cfg(unix)]
        {
            let link = tmp.path().join("alias");
            std::os::unix::fs::symlink(&live, &link).unwrap();
            assert!(
                validate_destination(&live, &link.join("new"), VerifyMode::HeadlessHost).is_err()
            );
        }
    }

    #[test]
    fn restore_never_targets_live_or_parent_directories() {
        let root = Path::new("/srv/cognia");
        assert!(
            validate_destination(root, Path::new("/srv/cognia"), VerifyMode::HeadlessHost).is_err()
        );
        assert!(validate_destination(root, Path::new("/srv"), VerifyMode::HeadlessHost).is_err());
        assert!(validate_destination(
            root,
            Path::new("/srv/cognia/restore"),
            VerifyMode::HeadlessHost
        )
        .is_err());
        assert!(
            validate_destination(root, Path::new("relative"), VerifyMode::HeadlessHost).is_err()
        );
    }

    #[test]
    fn object_urls_support_path_style_and_virtual_host_endpoints() {
        let base = S3Config {
            endpoint: Url::parse("https://s3.example.com/base").unwrap(),
            region: "auto".into(),
            bucket: "cognia-backups".into(),
            path_style: true,
            access_key: "access".into(),
            secret_key: "secret".into(),
            session_token: None,
            prefix: "tenant one".into(),
        };
        assert_eq!(
            base.object_url(&base.object_key("backup-1"))
                .unwrap()
                .as_str(),
            "https://s3.example.com/base/cognia-backups/tenant%20one/backup-1.cgbk"
        );
        let virtual_host = S3Config {
            path_style: false,
            ..base
        };
        assert_eq!(
            virtual_host
                .object_url(&virtual_host.object_key("backup-1"))
                .unwrap()
                .as_str(),
            "https://cognia-backups.s3.example.com/base/tenant%20one/backup-1.cgbk"
        );
    }

    #[tokio::test]
    async fn backup_object_report_requires_verified_readback_and_propagates_upload_failure() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let key = [9_u8; 32];
        let result = create_verified_backup(
            source.path(),
            "remote-1",
            "key-v1",
            &key,
            |uploaded| async { Ok(Some(uploaded)) },
        )
        .await
        .unwrap();
        assert_eq!(result.recovery_points[0].kind, "object-store");
        assert!(result.recovery_points[0].verified);
        let corrupt = create_verified_backup(
            source.path(),
            "remote-bad",
            "key-v1",
            &key,
            |mut uploaded| async move {
                *uploaded.last_mut().unwrap() ^= 1;
                Ok(Some(uploaded))
            },
        )
        .await;
        assert!(corrupt.is_err());
        let failed =
            create_verified_backup(source.path(), "upload-failed", "key-v1", &key, |_| async {
                Err("S3 PUT failed with 503".into())
            })
            .await
            .unwrap_err();
        assert!(failed.contains("S3 PUT failed with 503"));
        fs::write(source.path().join("cognia-server.sqlite"), b"bad header").unwrap();
        let published = std::cell::Cell::new(false);
        let invalid = create_verified_backup(source.path(), "invalid", "key-v1", &key, |_| {
            published.set(true);
            async { Ok(None) }
        })
        .await;
        assert!(invalid.is_err());
        assert!(!published.get());
    }

    #[tokio::test]
    // Backup configuration is read from process-global environment variables;
    // the guard covers the complete asynchronous backup/restore transaction.
    #[allow(clippy::await_holding_lock)]
    async fn complete_backup_and_new_directory_restore_preserve_verified_data() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let destination_parent = tempfile::tempdir().unwrap();
        let secrets = tempfile::tempdir().unwrap();
        let key_file = secrets.path().join("backup.key");
        fs::write(&key_file, hex::encode([9_u8; 32])).unwrap();
        fs::write(source.path().join("state.json"), b"{\"durable\":true}").unwrap();
        let database = Connection::open(source.path().join("cognia-server.sqlite")).unwrap();
        database
            .execute_batch("CREATE TABLE durable(value TEXT); INSERT INTO durable VALUES ('yes');")
            .unwrap();
        drop(database);

        std::env::set_var("COGNIA_BACKUP_KEY_VERSION", "key-v1");
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", &key_file);
        std::env::remove_var("COGNIA_BACKUP_KEY_DIR");
        std::env::remove_var("COGNIA_S3_ENDPOINT");
        std::env::remove_var("COGNIA_REQUIRE_OBJECT_BACKUP");

        fs::create_dir(source.path().join("lost+found")).unwrap();
        fs::write(source.path().join("lost+found/private"), b"system metadata").unwrap();
        let backup = create_backup(source.path(), "recovery-1").await.unwrap();
        assert_eq!(backup.recovery_points.len(), 1);
        assert_eq!(backup.recovery_points[0].kind, "local");
        assert!(backup.recovery_points[0].verified);
        let volume = destination_parent.path().join("new-volume");
        fs::create_dir_all(volume.join("lost+found")).unwrap();
        fs::write(volume.join("lost+found/existing"), b"retained").unwrap();
        super::restore_backup(source.path(), "recovery-1", &volume, true)
            .await
            .unwrap();
        assert_eq!(
            fs::read(volume.join("lost+found/existing")).unwrap(),
            b"retained"
        );
        assert!(!volume.join("lost+found/private").exists());
        assert!(
            super::restore_backup(source.path(), "recovery-1", &volume, true)
                .await
                .is_err()
        );
        let destination = destination_parent.path().join("restored-data");
        let restored = restore_backup(source.path(), "recovery-1", &destination, true)
            .await
            .unwrap();
        assert!(restored.read_only_smoke);
        assert_eq!(
            fs::read(destination.join("state.json")).unwrap(),
            b"{\"durable\":true}"
        );
        let restored_db = Connection::open(destination.join("cognia-server.sqlite")).unwrap();
        let value: String = restored_db
            .query_row("SELECT value FROM durable", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "yes");

        std::env::set_var("COGNIA_REQUIRE_OBJECT_BACKUP", "true");
        assert!(create_backup(source.path(), "requires-object")
            .await
            .unwrap_err()
            .contains("requires an S3-compatible object store"));
        assert!(!source.path().join("backups/requires-object.cgbk").exists());
    }

    #[test]
    fn pbkdf2_hmac_sha256_matches_standard_test_vectors() {
        // RFC 7914 / standard PBKDF2-HMAC-SHA256 vectors.
        let dk1 = pbkdf2_hmac_sha256(b"password", b"salt", 1).unwrap();
        assert_eq!(
            hex::encode(dk1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk2 = pbkdf2_hmac_sha256(b"password", b"salt", 2).unwrap();
        assert_eq!(
            hex::encode(dk2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }

    #[tokio::test]
    async fn desktop_hot_backup_snapshots_all_stateful_stores_excludes_vectors_and_restores() {
        let source = tempfile::tempdir().unwrap();
        let archive_dir = tempfile::tempdir().unwrap();
        let restore_parent = tempfile::tempdir().unwrap();

        let seed_db = |rel: &str, tag: &str| {
            let path = source.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE marker (tag TEXT NOT NULL);
                 INSERT INTO marker (tag) VALUES ('{tag}');"
            ))
            .unwrap();
            conn
        };

        // Keep open WAL connections alive while taking the online hot backup.
        let _c1 = seed_db("cognia/agent-sessions.sqlite", "sessions");
        let _c2 = seed_db("cognia/jobs.sqlite", "jobs");
        let _c3 = seed_db("cognia/scheduler_metadata.sqlite", "scheduler");
        let _c4 = seed_db("cognia/workflow-runs.sqlite", "workflows");
        let _c5 = seed_db("environment.sqlite", "env");
        let _c6 = seed_db("cognia/accounts/acct_a/file-share.sqlite", "fileshare");
        let _c7 = seed_db("plugins/.host-state/demo/data/plugin.db", "plugin");
        let _c8 = seed_db("task-workspaces/task-workspaces.sqlite", "workspaces");
        let _c_vec = seed_db("cognia/vectors.sqlite", "rebuildable-vectors");

        let archive_path = archive_dir.path().join("machine.cgdh");
        let report = create_desktop_hot_backup_with_iterations(
            source.path(),
            &[],
            &archive_path,
            "correct-horse-battery",
            1_000,
        )
        .await
        .unwrap();
        assert!(report.verified);
        assert_eq!(report.database_count, 8);
        assert!(report.size_bytes > 0);

        // Wrong passphrase must fail authentication cleanly.
        let bad_target = restore_parent.path().join("bad-restore");
        assert!(restore_desktop_hot_backup(
            &archive_path,
            &bad_target,
            source.path(),
            &[],
            "wrong-passphrase",
            true,
        )
        .await
        .is_err());
        assert!(!bad_target.exists());

        // Correct passphrase restores all 8 stateful DBs and omits rebuildable vectors.sqlite.
        let restored_dir = restore_parent.path().join("restored-desktop");
        let restored = restore_desktop_hot_backup(
            &archive_path,
            &restored_dir,
            source.path(),
            &[],
            "correct-horse-battery",
            true,
        )
        .await
        .unwrap();
        assert!(restored.read_only_smoke);
        assert_eq!(restored.file_count, 8);
        assert!(!restored_dir.join("cognia/vectors.sqlite").exists());

        for (rel, expected_tag) in [
            ("cognia/agent-sessions.sqlite", "sessions"),
            ("cognia/jobs.sqlite", "jobs"),
            ("cognia/scheduler_metadata.sqlite", "scheduler"),
            ("cognia/workflow-runs.sqlite", "workflows"),
            ("environment.sqlite", "env"),
            ("cognia/accounts/acct_a/file-share.sqlite", "fileshare"),
            ("plugins/.host-state/demo/data/plugin.db", "plugin"),
            ("task-workspaces/task-workspaces.sqlite", "workspaces"),
        ] {
            let conn = Connection::open(restored_dir.join(rel)).unwrap();
            let tag: String = conn
                .query_row("SELECT tag FROM marker", [], |row| row.get(0))
                .unwrap();
            assert_eq!(tag, expected_tag, "mismatch in restored {rel}");
        }

        let verify = verify_desktop_data_directory(&restored_dir).await.unwrap();
        assert!(verify.sqlite_integrity);
        assert_eq!(verify.file_count, 8);
    }

    /// N12: these files have no SQLite extension, so without a header they
    /// used to be archived and reported as verified.
    #[tokio::test]
    async fn a_damaged_plugin_database_stops_the_backup_and_is_named() {
        let source = tempfile::tempdir().unwrap();
        let archives = tempfile::tempdir().unwrap();
        let archive = archives.path().join("machine.cgdh");
        Connection::open(source.path().join("environment.sqlite"))
            .unwrap()
            .execute_batch("CREATE TABLE marker (tag TEXT);")
            .unwrap();
        let backup = || {
            create_desktop_hot_backup_with_iterations(
                source.path(),
                &[],
                &archive,
                "correct-horse-battery",
                1_000,
            )
        };
        for name in [
            "plugins/demo/data/plugin.db",
            "plugins/.host-state/demo/managed-ide-state.db",
            "plugins/.host-state/demo/data/plugin.db",
        ] {
            let database = source.path().join(name);
            fs::create_dir_all(database.parent().unwrap()).unwrap();
            for damaged in [&b""[..], b"SQLite format 3", b"not a database at all"] {
                fs::write(&database, damaged).unwrap();
                for error in [
                    backup().await.unwrap_err(),
                    verify_desktop_data_directory(source.path())
                        .await
                        .unwrap_err(),
                ] {
                    assert!(error.contains(name), "{error}");
                }
                assert!(!archive.exists());
                // What a restore runs: archives from before this check hold.
                verify_data_directory_with_verifier(
                    source.path(),
                    VerifyMode::DesktopHost,
                    &verify_brain_root,
                )
                .unwrap();
            }
            fs::remove_file(&database).unwrap();
        }
        // The data folder left the package, so this file came with the package.
        fs::write(
            source.path().join("plugins/demo/data/plugin.db"),
            b"shipped",
        )
        .unwrap();
        backup().await.unwrap();
    }

    #[tokio::test]
    async fn desktop_hot_backup_never_archives_or_overwrites_an_extra_root() {
        let base = tempfile::tempdir().unwrap();
        let primary = base.path().join("app");
        let shared = base.path().join("cognia");
        for (root, name) in [(&primary, "environment.sqlite"), (&shared, "jobs.sqlite")] {
            fs::create_dir(root).unwrap();
            Connection::open(root.join(name))
                .unwrap()
                .execute_batch("CREATE TABLE marker (tag TEXT);")
                .unwrap();
        }
        let extra = [("shared-cognia", shared.clone())];
        let create = |destination: PathBuf| {
            let (primary, extra) = (&primary, &extra);
            async move {
                create_desktop_hot_backup_with_iterations(
                    primary,
                    extra,
                    &destination,
                    "correct-horse-battery",
                    1_000,
                )
                .await
            }
        };
        for root in [&primary, &shared] {
            let refused = create(root.join("exports/one.cgdh")).await.unwrap_err();
            assert!(
                refused.contains("outside the live data directory"),
                "{refused}"
            );
            assert!(!root.join("exports").exists());
        }

        let first = create(shared.join("backups/one.cgdh")).await.unwrap();
        let second = create(shared.join("backups/two.cgdh")).await.unwrap();
        assert_eq!(first.file_count, 2);
        assert_eq!(second.file_count, first.file_count);

        let refused = restore_desktop_hot_backup(
            &second.archive_path,
            &shared.join("restored"),
            &primary,
            &extra,
            "correct-horse-battery",
            true,
        )
        .await
        .unwrap_err();
        assert!(
            refused.contains("separate from the live data directory"),
            "{refused}"
        );
        let restored = restore_desktop_hot_backup(
            &second.archive_path,
            &base.path().join("restored"),
            &primary,
            &extra,
            "correct-horse-battery",
            true,
        )
        .await
        .unwrap();
        assert_eq!(restored.file_count, 2);
        assert!(base
            .path()
            .join("restored/shared-cognia/jobs.sqlite")
            .is_file());
    }

    #[test]
    fn sealing_and_opening_reuse_the_archive_buffer() {
        let archive = (0..100_000_u32).map(|n| n as u8).collect::<Vec<_>>();
        let buffer = archive.as_ptr();
        let sealed = encrypt_desktop_archive(archive.clone(), b"passphrase", 1).unwrap();
        assert_ne!(sealed.body, archive);
        let written = sealed.parts().concat();
        let header_len = sealed.header.len();
        assert_eq!(written.len(), header_len + archive.len() + TAG_LEN);
        let sealed = super::encrypt_archive(archive, &[1; 32], "key-v1").unwrap();
        assert_eq!(sealed.body.as_ptr(), buffer);

        let read_back = written.as_ptr();
        let opened = decrypt_desktop_archive(written.clone(), b"passphrase").unwrap();
        assert!(opened.iter().copied().eq((0..100_000_u32).map(|n| n as u8)));
        let opened = decrypt_desktop_archive(written, b"passphrase").unwrap();
        assert_eq!(opened.as_ptr(), read_back);

        for damage in [0, header_len - 1, header_len, header_len + 100_000] {
            let mut damaged = sealed_desktop(&opened);
            damaged[damage] ^= 1;
            assert!(
                decrypt_desktop_archive(damaged, b"passphrase").is_err(),
                "byte {damage}"
            );
        }
        assert!(decrypt_desktop_archive(sealed_desktop(&opened), b"another phrase").is_err());
        for length in [0, header_len, header_len + TAG_LEN - 1] {
            let mut cut = sealed_desktop(&opened);
            cut.truncate(length);
            assert!(
                decrypt_desktop_archive(cut, b"passphrase").is_err(),
                "{length} bytes"
            );
        }
    }

    fn sealed_desktop(archive: &[u8]) -> Vec<u8> {
        encrypt_desktop_archive(archive.to_vec(), b"passphrase", 1)
            .unwrap()
            .parts()
            .concat()
    }

    #[tokio::test]
    async fn verify_desktop_roots_reports_corrupt_extra_shared_root_instead_of_ignoring_it() {
        let primary = tempfile::tempdir().unwrap();
        let extra = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(primary.path().join("companion_security.sqlite")).unwrap();
        conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);").unwrap();
        drop(conn);
        // Corrupt sqlite file inside the extra shared directory (e.g. scheduler_metadata.sqlite)
        fs::write(extra.path().join("scheduler_metadata.sqlite"), b"not a valid sqlite database").unwrap();

        let report = verify_desktop_roots(
            primary.path(),
            &[("shared-cognia", extra.path().to_path_buf())],
        )
        .await
        .unwrap();
        assert!(!report.sqlite_integrity, "extra root corruption must fail overall integrity");
        assert_eq!(report.root_results.len(), 2);
        assert!(report.root_results[0].ok);
        assert_eq!(report.root_results[1].label, "shared-cognia");
        assert!(!report.root_results[1].ok);
        assert!(report.root_results[1].error.as_deref().is_some_and(|e| !e.is_empty()));
    }
}
