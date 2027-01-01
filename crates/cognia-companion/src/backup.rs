//! Cloud-neutral, application-encrypted headless backups.
//!
//! The transport speaks the S3 HTTP contract directly with SigV4, so AWS,
//! MinIO, R2, and other S3-compatible endpoints share one implementation.

mod envelope;
mod snapshot;

use chrono::{DateTime, Utc};
use cognia_core::process_probe::background_command;
use envelope::{OpenedArchive, Sealer};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot::Staging;
use std::fs::{self, File};
use std::future::Future;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tar::{Archive, Builder};
use tempfile::Builder as TempBuilder;
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _, AsyncWriteExt as _};
use url::Url;

const DESKTOP_KDF_ITERATIONS: u32 = 210_000;
const RESTORE_STAGING_PREFIX: &str = ".cognia-restore-";
const BACKUP_SCHEMA: u32 = 1;
/// A download that sends nothing for this long has stopped. A large archive may
/// take hours in all.
const S3_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// An upload gets this long, and a second more for each MiB.
const S3_UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);
/// An archive larger than this is uploaded in parts. S3 takes at most 5 GiB in
/// one request, and a broken connection costs one part instead of everything.
const S3_PARTS_ABOVE: u64 = 1 << 30;
/// Parts of one upload are equally long, except for the last: some stores
/// refuse anything else.
const S3_PART_BYTES: u64 = 256 << 20;
const S3_MOST_PARTS: u64 = 10_000;
/// A store may take minutes to put the parts together, and answers only then.
const S3_COMPLETE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// How long to wait before each further attempt at one part.
const S3_PART_RETRIES: [Duration; 3] =
    [Duration::from_millis(500), Duration::from_secs(5), Duration::from_secs(30)];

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
    parts_above: u64,
    part_bytes: u64,
}

/// What a request to the store carries.
enum S3Body<'a> {
    Empty,
    Text(String),
    /// Read from the file as it is sent, so its digest has to be known before.
    Upload(FilePart<'a>),
}

/// A stretch of a file, and the digest of just that.
struct FilePart<'a> {
    path: &'a Path,
    offset: u64,
    digest: FileDigest,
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
            parts_above: S3_PARTS_ABOVE,
            part_bytes: S3_PART_BYTES,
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

    /// Upload the archive at `path`, whose digest and size are `file`.
    async fn put(&self, key: &str, path: &Path, file: &FileDigest) -> Result<(), String> {
        if file.size_bytes > self.parts_above {
            return self.put_in_parts(key, path, file.size_bytes).await;
        }
        let url = self.object_url(key)?;
        let body = S3Body::Upload(FilePart { path, offset: 0, digest: file.clone() });
        let response = self.signed_request(reqwest::Method::PUT, url, body).await?;
        if !response.status().is_success() {
            return Err(format!("S3 PUT failed with {}", response.status()));
        }
        Ok(())
    }

    /// The object appears only once every part has arrived. Until then the
    /// store keeps, and charges for, what it has, so a failed upload is
    /// withdrawn.
    async fn put_in_parts(&self, key: &str, path: &Path, size: u64) -> Result<(), String> {
        let mut url = self.object_url(key)?;
        url.set_query(Some("uploads="));
        let response = self.signed_request(reqwest::Method::POST, url, S3Body::Empty).await?;
        let status = response.status();
        let answer = response.text().await.map_err(|error| format!("read S3 answer: {error}"))?;
        if !status.is_success() {
            return Err(format!("S3 refused an upload in parts with {status}"));
        }
        let upload_id = xml_text(&answer, "UploadId")
            .ok_or("S3 did not name the upload it started")?;
        let result = self.send_parts(key, path, size, &upload_id).await;
        if result.is_err() {
            if let Err(error) = self.withdraw(key, &upload_id).await {
                tracing::warn!(%error, key, "an unfinished backup upload is left in the object store");
            }
        }
        result
    }

    async fn send_parts(&self, key: &str, path: &Path, size: u64, upload_id: &str) -> Result<(), String> {
        let part_bytes = self.part_bytes.max(size.div_ceil(S3_MOST_PARTS));
        let mut listed = String::from("<CompleteMultipartUpload>");
        for (index, offset) in (0..size).step_by(usize::try_from(part_bytes).map_err(|_| "backup part is too large")?).enumerate() {
            let number = index + 1;
            let length = part_bytes.min(size - offset);
            let etag = self.send_part(key, path, offset, length, number, upload_id).await?;
            listed.push_str(&format!(
                "<Part><PartNumber>{number}</PartNumber><ETag>{}</ETag></Part>",
                xml_escape(&etag)
            ));
        }
        listed.push_str("</CompleteMultipartUpload>");
        let mut url = self.object_url(key)?;
        url.set_query(Some(&format!("uploadId={}", percent_encode(upload_id))));
        let response = self.signed_request(reqwest::Method::POST, url, S3Body::Text(listed)).await?;
        let status = response.status();
        let answer = response.text().await.map_err(|error| format!("read S3 answer: {error}"))?;
        // S3 may have answered 200 before it found out that it cannot.
        if !status.is_success() || answer.contains("<Error>") {
            let code = xml_text(&answer, "Code").unwrap_or_else(|| status.to_string());
            return Err(format!("S3 could not put the uploaded parts together: {code}"));
        }
        Ok(())
    }

    /// Upload one part and return the tag the store gives it. A part may be
    /// sent again: the last one under its number counts.
    async fn send_part(
        &self,
        key: &str,
        path: &Path,
        offset: u64,
        length: u64,
        number: usize,
        upload_id: &str,
    ) -> Result<String, String> {
        let digest = {
            let path = path.to_owned();
            tokio::task::spawn_blocking(move || sha256_range(&path, offset, length))
                .await
                .map_err(|error| format!("backup hashing worker panicked: {error}"))??
        };
        let mut url = self.object_url(key)?;
        url.set_query(Some(&format!("partNumber={number}&uploadId={}", percent_encode(upload_id))));
        let mut waits = S3_PART_RETRIES.iter();
        loop {
            let body = S3Body::Upload(FilePart { path, offset, digest: digest.clone() });
            let (error, again) = match self.signed_request(reqwest::Method::PUT, url.clone(), body).await {
                Ok(response) if response.status().is_success() => {
                    return response
                        .headers()
                        .get(reqwest::header::ETAG)
                        .and_then(|tag| tag.to_str().ok())
                        .map(str::to_owned)
                        .ok_or_else(|| "S3 gave an uploaded part no tag".into());
                }
                Ok(response) => {
                    let status = response.status();
                    let passing = status.is_server_error() || matches!(status.as_u16(), 408 | 429);
                    (format!("S3 refused part {number} of the backup with {status}"), passing)
                }
                Err(error) => (format!("part {number} of the backup: {error}"), true),
            };
            match waits.next().filter(|_| again) {
                Some(wait) => {
                    tracing::warn!(%error, retry_in = ?wait, "a backup part was not uploaded");
                    tokio::time::sleep(*wait).await;
                }
                None => return Err(error),
            }
        }
    }

    async fn withdraw(&self, key: &str, upload_id: &str) -> Result<(), String> {
        let mut url = self.object_url(key)?;
        url.set_query(Some(&format!("uploadId={}", percent_encode(upload_id))));
        let response = self.signed_request(reqwest::Method::DELETE, url, S3Body::Empty).await?;
        if !response.status().is_success() {
            return Err(format!("S3 DELETE failed with {}", response.status()));
        }
        Ok(())
    }

    async fn get(&self, key: &str) -> Result<reqwest::Response, String> {
        let url = self.object_url(key)?;
        let response = self
            .signed_request(reqwest::Method::GET, url, S3Body::Empty)
            .await?;
        if !response.status().is_success() {
            return Err(format!("S3 GET failed with {}", response.status()));
        }
        Ok(response)
    }

    /// Read the object back for its digest, without keeping it.
    async fn digest(&self, key: &str) -> Result<FileDigest, String> {
        let mut response = self.get(key).await?;
        let mut hasher = Sha256::new();
        let mut size_bytes = 0;
        while let Some(chunk) = next_chunk(&mut response).await? {
            hasher.update(&chunk);
            size_bytes += chunk.len() as u64;
        }
        Ok(FileDigest {
            sha256: hex::encode(hasher.finalize()),
            size_bytes,
        })
    }

    async fn download(&self, key: &str, path: &Path) -> Result<(), String> {
        let mut response = self.get(key).await?;
        let write = |error: std::io::Error| format!("write downloaded backup: {error}");
        let mut file = tokio::fs::File::create_new(path).await.map_err(write)?;
        while let Some(chunk) = next_chunk(&mut response).await? {
            file.write_all(&chunk).await.map_err(write)?;
        }
        file.sync_all().await.map_err(write)
    }

    /// The object's size, or `None` when the store has no such object.
    async fn size(&self, key: &str) -> Result<Option<u64>, String> {
        let url = self.object_url(key)?;
        let response = self
            .signed_request(reqwest::Method::HEAD, url, S3Body::Empty)
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(format!("S3 HEAD failed with {}", response.status()));
        }
        // A HEAD answer has no body, so reqwest's own length is zero.
        let size = response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|length| length.to_str().ok())
            .and_then(|length| length.parse().ok())
            .ok_or("S3 HEAD did not give the object's size")?;
        Ok(Some(size))
    }

    async fn signed_request(
        &self,
        method: reqwest::Method,
        url: Url,
        body: S3Body<'_>,
    ) -> Result<reqwest::Response, String> {
        let now = Utc::now();
        let body_hash = match &body {
            S3Body::Empty => hex::encode(Sha256::digest([])),
            S3Body::Text(text) => hex::encode(Sha256::digest(text)),
            S3Body::Upload(part) => part.digest.sha256.clone(),
        };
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
        let mut client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .no_proxy();
        // reqwest's read timeout also runs while a request body is sent, so it
        // would end every upload longer than itself.
        if matches!(body, S3Body::Empty) {
            client = client.read_timeout(S3_IDLE_TIMEOUT);
        }
        let mut request = client
            .build()
            .map_err(|error| format!("build S3 client: {error}"))?
            .request(method, url)
            .header("x-amz-date", signed.amz_date)
            .header("x-amz-content-sha256", body_hash)
            .header("authorization", signed.authorization);
        match body {
            S3Body::Empty => {}
            S3Body::Text(text) => request = request.timeout(S3_COMPLETE_TIMEOUT).body(text),
            S3Body::Upload(FilePart { path, offset, digest }) => {
                let read = |error| format!("read backup for upload: {error}");
                let mut file = tokio::fs::File::open(path).await.map_err(read)?;
                file.seek(std::io::SeekFrom::Start(offset)).await.map_err(read)?;
                request = request
                    // S3 refuses an upload that does not say its length.
                    .header(reqwest::header::CONTENT_LENGTH, digest.size_bytes)
                    .timeout(S3_UPLOAD_TIMEOUT + Duration::from_secs(digest.size_bytes >> 20))
                    .body(reqwest::Body::wrap_stream(chunks_of(file, digest.size_bytes)));
            }
        }
        if let Some(token) = &self.session_token {
            request = request.header("x-amz-security-token", token);
        }
        request
            .send()
            .await
            .map_err(|error| format!("S3 request: {error}"))
    }
}

/// The next `length` bytes of `file`, a piece at a time.
fn chunks_of(
    file: tokio::fs::File,
    length: u64,
) -> impl futures_util::Stream<Item = std::io::Result<bytes::Bytes>> {
    futures_util::stream::try_unfold(file.take(length), |mut file| async move {
        let mut chunk = bytes::BytesMut::with_capacity(64 * 1024);
        let count = file.read_buf(&mut chunk).await?;
        Ok((count > 0).then(|| (chunk.freeze(), file)))
    })
}

/// The text of the first `<name>` in an S3 answer. Their answers are flat and
/// name each of these once.
fn xml_text(answer: &str, name: &str) -> Option<String> {
    let (_, rest) = answer.split_once(&format!("<{name}>"))?;
    let (text, _) = rest.split_once(&format!("</{name}>"))?;
    Some(
        text.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&"),
    )
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

async fn next_chunk(response: &mut reqwest::Response) -> Result<Option<bytes::Bytes>, String> {
    response
        .chunk()
        .await
        .map_err(|error| format!("read S3 object: {error}"))
}

/// Upload the archive at `path`, already verified, and make sure that the store
/// gives the same bytes back: a copy that differs in none needs no second
/// verification.
async fn upload_verified(s3: &S3Config, backup_id: &str, path: &Path) -> Result<(), String> {
    let local = {
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || sha256_file(&path))
            .await
            .map_err(|error| format!("backup hashing worker panicked: {error}"))??
    };
    let object_key = s3.object_key(backup_id);
    s3.put(&object_key, path, &local).await?;
    if s3.digest(&object_key).await? != local {
        return Err("the object store returned other bytes than the uploaded backup".into());
    }
    Ok(())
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
    let target = BackupTarget::from_env(backup_id).await?;
    let verifier: Arc<BrainVerifier> = Arc::new(verify_brain_root);
    write_backup(data_dir, backup_id, &target, verifier, Staging::new()?, || {}).await
}

/// Fail-fast validation before pausing live Host writes on `/maintenance/backup`.
pub fn preflight_online_backup(backup_id: &str) -> Result<(), String> {
    validate_identifier(backup_id)?;
    let key_version = required_env("COGNIA_BACKUP_KEY_VERSION")?;
    validate_identifier(&key_version)?;
    Ok(())
}

/// Back up a Host that goes on serving. `pause` stops its writes and answers
/// with the guard that lets them go on. It is asked once the files at rest are
/// copied, and the guard is dropped as soon as the snapshot is taken: every
/// database is copied from there, and verification, compression, encryption and
/// the upload follow while the Host writes again.
pub async fn create_online_backup<P, F, G>(
    data_dir: &Path,
    backup_id: &str,
    pause: P,
) -> Result<BackupResult, String>
where
    P: FnOnce() -> F,
    F: Future<Output = Result<G, String>>,
    G: Send + 'static,
{
    let target = BackupTarget::from_env(backup_id).await?;
    let verifier: Arc<BrainVerifier> = Arc::new(verify_brain_root);
    write_online_backup(data_dir, backup_id, &target, verifier, pause).await
}

async fn write_online_backup<P, F, G>(
    data_dir: &Path,
    backup_id: &str,
    target: &BackupTarget,
    verifier: Arc<BrainVerifier>,
    pause: P,
) -> Result<BackupResult, String>
where
    P: FnOnce() -> F,
    F: Future<Output = Result<G, String>>,
    G: Send + 'static,
{
    let root = data_dir.to_owned();
    let staging = tokio::task::spawn_blocking(move || {
        Staging::ahead_of_pause(&root, VerifyMode::HeadlessHost, snapshot::AT_REST)
    })
    .await
    .map_err(|error| format!("backup worker panicked: {error}"))??;
    let pause = pause().await?;
    write_backup(data_dir, backup_id, target, verifier, staging, move || {
        drop(pause);
    })
    .await
}

/// The key a Host backup is encrypted with, and the object store it goes to.
struct BackupTarget {
    key_version: String,
    key: [u8; 32],
    s3: Option<S3Config>,
}

impl BackupTarget {
    async fn from_env(backup_id: &str) -> Result<Self, String> {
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
        Ok(Self {
            key_version,
            key,
            s3,
        })
    }
}

/// Write, verify and publish the backup of a snapshot of `data_dir`.
/// `on_snapshot` runs once the snapshot is taken, or is dropped when it fails.
async fn write_backup<H>(
    data_dir: &Path,
    backup_id: &str,
    target: &BackupTarget,
    verifier: Arc<BrainVerifier>,
    staging: Staging,
    on_snapshot: H,
) -> Result<BackupResult, String>
where
    H: FnOnce() + Send + 'static,
{
    let data_dir = data_dir.to_owned();
    let backup_id_owned = backup_id.to_owned();
    let key_version = target.key_version.clone();
    let key = target.key;
    let (local_path, manifest_hash, size_bytes, created_at) = tokio::task::spawn_blocking(
        move || -> Result<(PathBuf, String, u64, DateTime<Utc>), String> {
            let cache_dir = data_dir.join("backups");
            fs::create_dir_all(&cache_dir)
                .map_err(|error| format!("create backup cache: {error}"))?;
            let local_path = cache_dir.join(format!("{backup_id_owned}.cgbk"));
            let file = new_archive_file(&local_path)?;
            let BuiltArchive {
                archive,
                manifest_bytes,
                manifest,
                ..
            } = build_archive(
                staging,
                &data_dir,
                &[],
                &backup_id_owned,
                &key_version,
                VerifyMode::HeadlessHost,
                verifier.as_ref(),
                Sealer::host(file.as_file(), &key, &key_version)?,
                on_snapshot,
            )?;
            archive
                .finish()
                .map_err(|error| format!("write backup: {error}"))?;
            let manifest_hash = hex::encode(Sha256::digest(&manifest_bytes));
            let size_bytes = verify_backup_file(
                file.path(),
                &key,
                &backup_id_owned,
                &manifest_hash,
                VerifyMode::HeadlessHost,
                verifier.as_ref(),
            )?;
            publish_archive_file(file, &local_path)?;
            Ok((local_path, manifest_hash, size_bytes, manifest.created_at))
        },
    )
    .await
    .map_err(|error| format!("backup worker panicked: {error}"))??;

    let kind = if let Some(s3) = &target.s3 {
        upload_verified(s3, backup_id, &local_path).await?;
        "object-store"
    } else {
        "local"
    };

    let points = vec![RecoveryPointReport {
        id: backup_id.to_owned(),
        kind: kind.into(),
        manifest_sha256: manifest_hash,
        size_bytes: i64::try_from(size_bytes).unwrap_or(i64::MAX),
        verified: true,
        created_at,
    }];
    Ok(BackupResult {
        recovery_points: points,
    })
}

/// Which copy of a recovery point a restore reads.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RestoreSource {
    /// The copy in the data directory, or the object store's when there is
    /// none. A local copy that is there but damaged is refused: taking the
    /// other one is the operator's decision.
    #[default]
    LocalFirst,
    /// The object store's copy, whatever the data directory holds.
    ObjectStore,
}

/// Why a restore failed, so that only a copy at fault sends the operator to
/// the other one.
enum RestoreFailure {
    /// The copy itself is damaged or is not the recovery point it is named as.
    Copy(String),
    Other(String),
}

impl From<String> for RestoreFailure {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

impl RestoreFailure {
    fn into_message(self) -> String {
        match self {
            Self::Copy(error) | Self::Other(error) => error,
        }
    }
}

pub async fn restore_backup(
    data_dir: &Path,
    recovery_point_id: &str,
    destination: &Path,
    read_only_smoke: bool,
    source: RestoreSource,
) -> Result<RestoreResult, String> {
    restore_backup_with_verifier(
        data_dir,
        recovery_point_id,
        destination,
        read_only_smoke,
        source,
        Arc::new(verify_brain_root),
    )
    .await
}

async fn restore_backup_with_verifier(
    data_dir: &Path,
    recovery_point_id: &str,
    destination: &Path,
    read_only_smoke: bool,
    source: RestoreSource,
    verifier: Arc<BrainVerifier>,
) -> Result<RestoreResult, String> {
    validate_identifier(recovery_point_id)?;
    let destination = validate_destination(data_dir, destination, VerifyMode::HeadlessHost)?;
    let local_path = data_dir
        .join("backups")
        .join(format!("{recovery_point_id}.cgbk"));
    let local = match source {
        RestoreSource::ObjectStore => None,
        RestoreSource::LocalFirst => match File::open(&local_path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                let error = format!("read recovery point: {error}");
                return Err(refuse_local_copy(recovery_point_id, &local_path, error).await);
            }
        },
    };
    let from_local = local.is_some();
    let (file, staging) = if let Some(file) = local {
        (file, RestoreStaging::new(&destination)?)
    } else {
        let s3 = S3Config::from_env().await?.ok_or(match source {
            RestoreSource::LocalFirst => "recovery point is not cached and S3 is not configured",
            RestoreSource::ObjectStore => "restoring from the object store needs S3 configured",
        })?;
        log::info!("restoring {recovery_point_id} from the object store");
        let staging = RestoreStaging::new(&destination)?;
        // Beside the data it unpacks to: this volume is sized for a restore, a
        // temporary directory may not be.
        let download = staging.directory.path().join("download.cgbk");
        s3.download(&s3.object_key(recovery_point_id), &download)
            .await?;
        let file = File::open(&download)
            .map_err(|error| format!("open downloaded backup: {error}"))?;
        (file, staging)
    };
    let restored = restore_archive_file(
        file,
        staging,
        recovery_point_id,
        &destination,
        read_only_smoke,
        verifier,
    )
    .await;
    match restored {
        Ok(result) => Ok(result),
        Err(RestoreFailure::Copy(error)) if from_local => {
            Err(refuse_local_copy(recovery_point_id, &local_path, error).await)
        }
        Err(failure) => Err(failure.into_message()),
    }
}

async fn restore_archive_file(
    file: File,
    staging: RestoreStaging,
    recovery_point_id: &str,
    destination: &Path,
    read_only_smoke: bool,
    verifier: Arc<BrainVerifier>,
) -> Result<RestoreResult, RestoreFailure> {
    let key_version = envelope::host_key_version(&file).map_err(RestoreFailure::Copy)?;
    let key = load_backup_key(&key_version).await?;
    let recovery_point_id = recovery_point_id.to_owned();
    let destination = destination.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut archive = OpenedArchive::host(file, &key).map_err(RestoreFailure::Copy)?;
        restore_opened_archive(
            &mut archive,
            staging,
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

/// The refusal of a damaged local copy, with what the object store holds.
async fn refuse_local_copy(recovery_point_id: &str, path: &Path, error: String) -> String {
    let remote = match S3Config::from_env().await {
        Ok(None) => "no object store is configured, so there is no other copy to restore".into(),
        Ok(Some(s3)) => match s3.size(&s3.object_key(recovery_point_id)).await {
            Ok(Some(size)) => format!(
                "the object store holds a copy of it ({size} bytes): to restore that one, run the same command with --from-object-store"
            ),
            Ok(None) => "the object store holds no copy of it".into(),
            Err(error) => format!("the object store did not say whether it holds a copy: {error}"),
        },
        Err(error) => format!("the object store is not usable: {error}"),
    };
    format!(
        "the local copy of recovery point {recovery_point_id} ({}) was refused: {error}; {remote}",
        path.display()
    )
}

fn unpack_backup(archive: impl Read, root: &Path) -> Result<(), String> {
    let mut archive = Archive::new(GzDecoder::new(archive));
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

/// Where a restore unpacks. Inside a destination that already exists (a
/// mounted volume, whose parent is often a read-only root, as in the
/// maintenance containers), else beside it. Either way the restored tree moves
/// into place by rename, never across filesystems.
struct RestoreStaging {
    directory: tempfile::TempDir,
    into_existing: bool,
}

impl RestoreStaging {
    fn new(destination: &Path) -> Result<Self, String> {
        let into_existing = destination.is_dir();
        let root = if into_existing {
            destination
        } else {
            let parent = destination
                .parent()
                .ok_or_else(|| "restore destination must have a parent".to_string())?;
            fs::create_dir_all(parent)
                .map_err(|error| format!("create restore parent: {error}"))?;
            parent
        };
        let directory = TempBuilder::new()
            .prefix(RESTORE_STAGING_PREFIX)
            .tempdir_in(root)
            .map_err(|error| format!("create restore staging: {error}"))?;
        Ok(Self {
            directory,
            into_existing,
        })
    }
}

fn restore_opened_archive<R: Read + Seek>(
    archive: &mut OpenedArchive<R>,
    staging: RestoreStaging,
    expected_backup_id: Option<&str>,
    destination: &Path,
    read_only_smoke: bool,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<RestoreResult, RestoreFailure> {
    let RestoreStaging {
        directory: staging,
        into_existing,
    } = staging;
    let unpacked = staging.path().join("unpacked");
    fs::create_dir(&unpacked).map_err(|error| format!("create unpack directory: {error}"))?;
    archive.read(|archive| unpack_backup(archive, &unpacked))?;
    let manifest_bytes = fs::read(unpacked.join("manifest.json"))
        .map_err(|error| format!("read backup manifest: {error}"))?;
    let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("parse backup manifest: {error}"))?;
    if manifest.schema != BACKUP_SCHEMA
        || expected_backup_id.is_some_and(|expected| manifest.backup_id != expected)
    {
        return Err(RestoreFailure::Copy(
            "backup manifest identity or schema does not match".into(),
        ));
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
    if !(envelope::MIN_KDF_ITERATIONS..=envelope::MAX_KDF_ITERATIONS).contains(&iterations) {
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
        let file = new_archive_file(&destination_file)?;
        let BuiltArchive {
            archive,
            manifest_bytes,
            manifest,
            database_count,
        } = build_archive(
            Staging::new()?,
            &data_dir,
            &extra_roots,
            &backup_id,
            "passphrase-v1",
            VerifyMode::DesktopHost,
            &verify_brain_root,
            Sealer::desktop(file.as_file(), passphrase.as_bytes(), iterations)?,
            || {},
        )?;
        archive
            .finish()
            .map_err(|error| format!("write desktop backup: {error}"))?;
        let manifest_sha256 = hex::encode(Sha256::digest(&manifest_bytes));
        let written = File::open(file.path())
            .map_err(|error| format!("read written desktop backup: {error}"))?;
        let size_bytes = written
            .metadata()
            .map_err(|error| format!("inspect written desktop backup: {error}"))?
            .len();
        verify_opened_archive(
            &mut OpenedArchive::desktop(written, passphrase.as_bytes())?,
            &backup_id,
            &manifest_sha256,
            "passphrase-v1",
            VerifyMode::DesktopHost,
            &verify_brain_root,
        )?;
        publish_archive_file(file, &destination_file)?;
        Ok(DesktopHotBackupReport {
            backup_id,
            archive_path: destination_file,
            manifest_sha256,
            size_bytes,
            file_count: manifest.files.len(),
            database_count,
            verified: true,
            created_at: manifest.created_at,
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
        let file = File::open(&archive_file)
            .map_err(|error| format!("read desktop hot backup: {error}"))?;
        let mut archive = OpenedArchive::desktop(file, passphrase.as_bytes())?;
        restore_opened_archive(
            &mut archive,
            RestoreStaging::new(&destination)?,
            None,
            &destination,
            read_only_smoke,
            VerifyMode::DesktopHost,
            &verify_brain_root,
        )
        .map_err(RestoreFailure::into_message)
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

struct BuiltArchive<W> {
    /// The writer the archive went to, with all of it written.
    archive: W,
    manifest_bytes: Vec<u8>,
    manifest: BackupManifest,
    database_count: usize,
}

/// Archive a snapshot of `data_dir`. `on_snapshot` runs as soon as the moment it
/// holds is fixed, which is where a write pause ends.
#[allow(clippy::too_many_arguments)]
fn build_archive<W: Write, H: FnOnce()>(
    staging: Staging,
    data_dir: &Path,
    extra_roots: &[(String, PathBuf)],
    backup_id: &str,
    key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
    output: W,
    on_snapshot: H,
) -> Result<BuiltArchive<W>, String> {
    let snapshot = staging.snapshot(data_dir, extra_roots, mode)?;
    on_snapshot();
    let staged = snapshot.finish()?;
    let staged_data = staged.data();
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
    let manifest_path = staged.folder().join("manifest.json");
    fs::write(&manifest_path, &manifest_bytes)
        .map_err(|error| format!("write manifest: {error}"))?;
    let mut tar = Builder::new(GzEncoder::new(output, Compression::default()));
    tar.append_path_with_name(&manifest_path, "manifest.json")
        .map_err(|error| format!("archive manifest: {error}"))?;
    tar.append_dir_all("data", &staged_data)
        .map_err(|error| format!("archive data: {error}"))?;
    let archive = tar
        .into_inner()
        .map_err(|error| format!("finish tar: {error}"))?
        .finish()
        .map_err(|error| format!("finish gzip: {error}"))?;
    Ok(BuiltArchive {
        archive,
        manifest_bytes,
        manifest,
        database_count,
    })
}

fn is_brain_binary(root: &Path, path: &Path) -> bool {
    path.parent()
        .is_some_and(|folder| is_brain_binary_folder(root, folder))
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|reference| {
                reference.len() == 64
                    && reference
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
}

fn is_brain_binary_folder(root: &Path, path: &Path) -> bool {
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
    matches!(parts, ["serve", "durability", _, "binary"])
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

/// Verify a Host backup file in full and return its size.
fn verify_backup_file(
    path: &Path,
    key: &[u8; 32],
    backup_id: &str,
    manifest_hash: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<u64, String> {
    let file = File::open(path).map_err(|error| format!("read written backup: {error}"))?;
    let size_bytes = file
        .metadata()
        .map_err(|error| format!("inspect written backup: {error}"))?
        .len();
    let key_version = envelope::host_key_version(&file)?;
    verify_opened_archive(
        &mut OpenedArchive::host(file, key)?,
        backup_id,
        manifest_hash,
        &key_version,
        mode,
        verifier,
    )?;
    Ok(size_bytes)
}

fn verify_opened_archive<R: Read + Seek>(
    archive: &mut OpenedArchive<R>,
    backup_id: &str,
    manifest_hash: &str,
    expected_key_version: &str,
    mode: VerifyMode,
    verifier: &BrainVerifier,
) -> Result<(), String> {
    let staging = tempfile::tempdir()
        .map_err(|error| format!("create backup verification staging: {error}"))?;
    archive.read(|archive| unpack_backup(archive, staging.path()))?;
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

#[derive(Clone, Debug, PartialEq)]
struct FileDigest {
    sha256: String,
    size_bytes: u64,
}

fn sha256_file(path: &Path) -> Result<FileDigest, String> {
    sha256_range(path, 0, u64::MAX)
}

/// The digest of at most `length` bytes of the file, from `offset` on.
fn sha256_range(path: &Path, offset: u64, length: u64) -> Result<FileDigest, String> {
    let mut file = File::open(path).map_err(|error| format!("open file for hashing: {error}"))?;
    file.seek(std::io::SeekFrom::Start(offset))
        .map_err(|error| format!("open file for hashing: {error}"))?;
    let mut file = file.take(length);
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
    Ok(FileDigest {
        sha256: hex::encode(hasher.finalize()),
        size_bytes: total,
    })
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
        let FileDigest { sha256, size_bytes } = sha256_file(path)?;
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
    has_sqlite_header(path).map_err(|error| format!("inspect file: {error}"))
}

fn has_sqlite_header(path: &Path) -> std::io::Result<bool> {
    let mut header = [0_u8; 16];
    let read = File::open(path)?.read(&mut header)?;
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

/// A file beside `path` to write an archive to and verify it in. It is removed
/// again unless [`publish_archive_file`] gives it its name.
fn new_archive_file(path: &Path) -> Result<tempfile::NamedTempFile, String> {
    let parent = path
        .parent()
        .ok_or_else(|| "backup path has no parent directory".to_string())?;
    tempfile::NamedTempFile::new_in(parent).map_err(|error| format!("create backup: {error}"))
}

fn publish_archive_file(file: tempfile::NamedTempFile, path: &Path) -> Result<(), String> {
    file.as_file()
        .sync_all()
        .map_err(|error| format!("persist backup: {error}"))?;
    file.persist(path)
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
    use super::envelope::sealed_host;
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

    fn build_archive_with_verifier(
        root: &Path,
        id: &str,
        key: &str,
        mode: VerifyMode,
        verifier: &BrainVerifier,
    ) -> Result<BuiltArchive<Vec<u8>>, String> {
        let staging = Staging::new()?;
        super::build_archive(staging, root, &[], id, key, mode, verifier, Vec::new(), || {})
    }

    fn build_archive(root: &Path, id: &str, key: &str) -> Result<BuiltArchive<Vec<u8>>, String> {
        build_archive_with_verifier(root, id, key, VerifyMode::HeadlessHost, &source_brain_verifier)
    }

    async fn create_verified_backup(
        root: &Path,
        id: &str,
        key: &[u8; 32],
        s3: Option<&S3Config>,
        verifier: Arc<BrainVerifier>,
    ) -> Result<BackupResult, String> {
        let target = target(key, s3);
        write_backup(root, id, &target, verifier, Staging::new()?, || {}).await
    }

    fn target(key: &[u8; 32], s3: Option<&S3Config>) -> BackupTarget {
        BackupTarget {
            key_version: "key-v1".into(),
            key: *key,
            s3: s3.cloned(),
        }
    }

    async fn restore_backup(
        root: &Path, id: &str, destination: &Path, smoke: bool,
    ) -> Result<RestoreResult, String> {
        restore_backup_with_verifier(
            root,
            id,
            destination,
            smoke,
            RestoreSource::LocalFirst,
            Arc::new(source_brain_verifier),
        )
        .await
    }

    /// Open a sealed Host backup held in memory and restore it.
    fn restore_sealed(
        sealed: &[u8],
        key: &[u8; 32],
        id: &str,
        destination: &Path,
    ) -> Result<RestoreResult, String> {
        let staging = RestoreStaging::new(destination)?;
        restore_opened_archive(
            &mut OpenedArchive::host(std::io::Cursor::new(sealed), key)?,
            staging,
            Some(id),
            destination,
            false,
            VerifyMode::HeadlessHost,
            &verify_brain_root,
        )
        .map_err(RestoreFailure::into_message)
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
                let archive_bytes = built.archive;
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
            let sealed = unpacked.path().join("damaged.cgbk");
            fs::write(&sealed, sealed_host(&archive, &key, "key-v1")).unwrap();
            assert!(verify_backup_file(
                &sealed,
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
        let store = ObjectStore::start().await;
        let refused = create_verified_backup(
            source.path(), "refused", &key, Some(&store.config()),
            Arc::new(|_| Err("injected brain fault".into())),
        ).await;
        assert!(refused.unwrap_err().contains("injected brain fault"));
        assert!(store.requests().is_empty(), "an unverified backup must not be published");
        assert!(!source.path().join("backups/refused.cgbk").exists());
        let result = create_verified_backup(
            source.path(),
            "accepted",
            &key,
            None,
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
            RestoreSource::LocalFirst,
            Arc::new(|_| Err("injected restore fault".into())),
        ).await.unwrap_err().contains("injected restore fault"));
        assert!(!target.exists());
        let observed = std::sync::Arc::new(Mutex::new(Vec::new()));
        let calls = observed.clone();
        let verifier: Arc<BrainVerifier> = Arc::new(move |root: &Path| {
            calls.lock().unwrap().push(root.to_owned());
            source_brain_verifier(root)
        });
        restore_backup_with_verifier(
            source.path(), "accepted", &target, true, RestoreSource::LocalFirst, verifier,
        ).await.unwrap();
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
                sealed_host(&archive, &key, "key-v1"),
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
    fn backup_discovers_person_and_host_accounts() {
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

    struct OnDrop<F: FnMut()>(F);

    impl<F: FnMut()> Drop for OnDrop<F> {
        fn drop(&mut self) {
            (self.0)();
        }
    }

    #[tokio::test]
    async fn an_online_backup_ends_the_pause_before_it_copies_databases_and_publishes() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let brain = seed_brain(source.path());
        let writer = Connection::open(brain.join("sqlite/store.sqlite")).unwrap();
        writer.busy_timeout(Duration::ZERO).unwrap();
        let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let (begin_events, end_events, verify_events) =
            (Arc::clone(&events), Arc::clone(&events), Arc::clone(&events));
        let store = ObjectStore::start().await;
        store.record_into(Arc::clone(&events));
        let result = write_online_backup(
            source.path(),
            "pause-order",
            &target(&[7_u8; 32], Some(&store.config())),
            Arc::new(move |root| {
                verify_events.lock().unwrap().push("verify");
                source_brain_verifier(root)
            }),
            || async move {
                begin_events.lock().unwrap().push("pause");
                Ok(OnDrop(move || {
                    // Only a reader makes this checkpoint busy: the databases
                    // are still being read from, so they were not copied yet.
                    writer.execute_batch("INSERT INTO rows VALUES ('after');").unwrap();
                    let busy: i64 = writer
                        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                        .unwrap();
                    let mut events = end_events.lock().unwrap();
                    events.push("resume");
                    if busy == 1 {
                        events.push("still to copy");
                    }
                }))
            },
        )
        .await
        .unwrap();
        assert_eq!(result.recovery_points.len(), 1);
        let recorded = events.lock().unwrap().clone();
        assert_eq!(
            recorded[..4],
            ["pause", "resume", "still to copy", "verify"],
            "{recorded:?}"
        );
        assert!(recorded.contains(&"publish"));
    }

    #[tokio::test]
    async fn an_online_backup_that_fails_resumes_writes_and_leaves_no_archive() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        let brain = seed_brain(source.path());
        let target = target(&[7_u8; 32], None);
        let refused = write_online_backup(
            source.path(),
            "refused",
            &target,
            Arc::new(source_brain_verifier),
            || async { Err::<(), _>("the Host is busy".to_string()) },
        )
        .await;
        assert_eq!(refused.unwrap_err(), "the Host is busy");

        // Another backup or a GC sweep holds the fence.
        let lease = Connection::open(brain.join(".backup-writer.sqlite")).unwrap();
        lease.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        let resumed = Arc::new(Mutex::new(false));
        let on_resume = Arc::clone(&resumed);
        let busy = write_online_backup(
            source.path(),
            "busy",
            &target,
            Arc::new(source_brain_verifier),
            || async move { Ok(OnDrop(move || *on_resume.lock().unwrap() = true)) },
        )
        .await;
        assert!(busy.unwrap_err().contains("busy"));
        assert!(*resumed.lock().unwrap());
        assert!(fs::read_dir(source.path().join("backups"))
            .map_or(true, |mut left| left.next().is_none()));
    }

    /// What the archive holds is the moment the pause ended, although most of it
    /// is copied later. Attachments are the exception: they never change, and one
    /// that appears since is only unreferenced.
    #[test]
    fn writes_after_the_pause_are_not_in_the_archive() {
        for partition in ["", "persons/member-A"] {
            let source = tempfile::tempdir().unwrap();
            seed_host(source.path());
            let brain = seed_brain_account(&source.path().join(partition), "member-A");
            let binary = brain.join("binary");
            fs::create_dir_all(&binary).unwrap();
            let name_of = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
            fs::write(binary.join(name_of(b"before")), b"before").unwrap();
            let host = Connection::open(source.path().join("cognia-server.sqlite")).unwrap();
            host.execute_batch("PRAGMA journal_mode=WAL; INSERT INTO fixture VALUES ('before');")
                .unwrap();
            let built = super::build_archive(
                Staging::new().unwrap(),
                source.path(),
                &[],
                "pause",
                "v1",
                VerifyMode::HeadlessHost,
                &source_brain_verifier,
                Vec::new(),
                || {
                    fs::write(binary.join(name_of(b"during")), b"during").unwrap();
                    fs::write(source.path().join("settings.json"), b"{}").unwrap();
                    host.execute_batch("INSERT INTO fixture VALUES ('during');").unwrap();
                    assert!(brain_gc(&brain).is_empty(), "GC waits for the copy");
                },
            )
            .unwrap();
            let unpacked = tempfile::tempdir().unwrap();
            Archive::new(GzDecoder::new(built.archive.as_slice()))
                .unpack(unpacked.path())
                .unwrap();
            let data = unpacked.path().join("data");
            let staged_binary = data
                .join(brain.strip_prefix(source.path()).unwrap())
                .join("binary");
            assert!(staged_binary.join(name_of(b"before")).is_file());
            assert!(staged_binary.join(name_of(b"during")).is_file());
            assert!(!data.join("settings.json").exists());
            let values: Vec<String> = Connection::open(data.join("cognia-server.sqlite"))
                .unwrap()
                .prepare("SELECT value FROM fixture")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(values, ["before"]);
        }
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
        let snapshot = Staging::new()
            .unwrap()
            .snapshot(root.path(), &[], VerifyMode::HeadlessHost)
            .unwrap();
        // The write pause ends here. Writers go on, and GC waits.
        // Drop the reference AFTER the snapshot, and try to collect its bytes.
        live.execute_batch("DELETE FROM rows;").unwrap();
        assert!(brain_gc(&brain).is_empty());
        // A commit after the snapshot must not enter the staged database.
        let next = hex::encode(Sha256::digest(b"new bytes"));
        fs::write(brain.join("binary").join(&next), b"new bytes").unwrap();
        live.execute("INSERT INTO rows VALUES (?1)", [&next])
            .unwrap();
        assert!(brain_gc(&brain).is_empty());
        let staged = snapshot.finish().unwrap();
        verify_data_directory(&staged.data()).unwrap();
        let staged_brain = staged
            .data()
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
        let sealed = sealed_host(&built.archive, &key, "key-v1");
        let hash = hex::encode(Sha256::digest(&built.manifest_bytes));
        let directory = tempfile::tempdir().unwrap();
        let verify = |sealed: &[u8], id: &str, hash: &str| {
            let path = directory.path().join("backup.cgbk");
            fs::write(&path, sealed).unwrap();
            verify_backup_file(&path, &key, id, hash, VerifyMode::HeadlessHost, &verify_brain_root)
        };
        assert_eq!(verify(&sealed, "backup-1", &hash).unwrap(), sealed.len() as u64);
        let mut wrong_version = sealed.clone();
        wrong_version[envelope::HOST_MAGIC.len() + 2 + "key-v1".len() - 1] = b'2';
        assert!(verify(&wrong_version, "backup-1", &hash).is_err());
        assert!(verify(&sealed, "another-backup", &hash).is_err());
        assert!(verify(&sealed, "backup-1", "wrong hash").is_err());
        let mut tampered = sealed;
        *tampered.last_mut().unwrap() ^= 1;
        assert!(verify(&tampered, "backup-1", &hash).is_err());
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
        let key = [7_u8; 32];
        let sealed = sealed_host(&built.archive, &key, "key-v1");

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
        let restored = restore_sealed(&sealed, &key, "backup-1", &volume);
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
        let again = restore_sealed(&sealed, &key, "backup-1", &volume);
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
        let decoder = flate2::read::GzDecoder::new(built.archive.as_slice());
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
        assert!(unpack_backup(bytes.as_slice(), dir.path())
            .unwrap_err()
            .contains("regular files"));
        assert!(dir.path().join("data/link").symlink_metadata().is_err());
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
            parts_above: S3_PARTS_ABOVE,
            part_bytes: S3_PART_BYTES,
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

    /// An S3 stand-in that keeps its objects in memory.
    #[derive(Clone)]
    struct ObjectStore {
        address: std::net::SocketAddr,
        state: Arc<Mutex<ObjectStoreState>>,
    }

    #[derive(Default)]
    struct ObjectStoreState {
        objects: std::collections::BTreeMap<String, Vec<u8>>,
        requests: Vec<(axum::http::Method, axum::http::HeaderMap)>,
        /// Answer every request with this status instead.
        status: Option<u16>,
        /// Change one byte of everything that is read back.
        corrupt: bool,
        /// Uploads in parts that are neither completed nor withdrawn.
        uploads: std::collections::BTreeMap<String, std::collections::BTreeMap<usize, Vec<u8>>>,
        /// Refuse this part with this status so many times.
        refuse_part: Option<(usize, u16, usize)>,
        /// Answer 200 to a completion and say in the body that it failed.
        incomplete: bool,
        /// Every request's method, query and body length.
        log: Vec<(String, usize)>,
        events: Option<Arc<Mutex<Vec<&'static str>>>>,
    }

    impl ObjectStore {
        async fn start() -> Self {
            cognia_net::proxy_config::ensure_crypto_provider();
            let state = Arc::new(Mutex::new(ObjectStoreState::default()));
            let answer = {
                let state = Arc::clone(&state);
                move |request: axum::extract::Request| {
                    let state = Arc::clone(&state);
                    async move {
                        let (parts, body) = request.into_parts();
                        let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                        Self::answer(&mut state.lock().unwrap(), parts, body)
                    }
                }
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let router = axum::Router::new().fallback(answer);
            tokio::spawn(async move { axum::serve(listener, router).await });
            Self { address, state }
        }

        fn answer(
            state: &mut ObjectStoreState,
            parts: axum::http::request::Parts,
            body: bytes::Bytes,
        ) -> axum::response::Response {
            use axum::http::{Method, StatusCode};
            use axum::response::IntoResponse as _;
            let query = parts.uri.query().unwrap_or_default().to_owned();
            state.log.push((format!("{} {query}", parts.method), body.len()));
            assert_eq!(
                parts.headers["x-amz-content-sha256"],
                hex::encode(Sha256::digest(&body)).as_str(),
                "S3 refuses a body other than the signed one"
            );
            state.requests.push((parts.method.clone(), parts.headers));
            if let Some(events) = &state.events {
                events.lock().unwrap().push("publish");
            }
            if let Some(status) = state.status {
                return StatusCode::from_u16(status).unwrap().into_response();
            }
            let key = parts.uri.path().to_owned();
            if !query.is_empty() {
                return Self::answer_about_parts(state, &parts.method, key, &query, &body);
            }
            if parts.method == Method::PUT {
                state.objects.insert(key, body.to_vec());
                return StatusCode::OK.into_response();
            }
            let Some(mut object) = state.objects.get(&key).cloned() else {
                return StatusCode::NOT_FOUND.into_response();
            };
            if state.corrupt {
                *object.last_mut().unwrap() ^= 1;
            }
            object.into_response()
        }

        fn answer_about_parts(
            state: &mut ObjectStoreState,
            method: &axum::http::Method,
            key: String,
            query: &str,
            body: &[u8],
        ) -> axum::response::Response {
            use axum::http::{Method, StatusCode};
            use axum::response::IntoResponse as _;
            // An id with characters that mean something in a URL and in XML.
            const ID: &str = "up/load+1&<2>";
            if query == "uploads=" {
                assert_eq!(method, Method::POST);
                state.uploads.insert(ID.into(), Default::default());
                return format!("<InitiateMultipartUploadResult><UploadId>{}</UploadId></InitiateMultipartUploadResult>", xml_escape(ID))
                    .into_response();
            }
            let query: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(query.replace('+', "%2B").as_bytes()).into_owned().collect();
            let id = query["uploadId"].clone();
            let number = query.get("partNumber").map(|number| number.parse::<usize>().unwrap());
            if method == Method::DELETE {
                assert!(state.uploads.remove(&id).is_some());
                return StatusCode::NO_CONTENT.into_response();
            }
            let Some(parts) = state.uploads.get_mut(&id) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            if let Some(number) = number {
                if let Some((refused, status, times)) = &mut state.refuse_part {
                    if *refused == number && *times > 0 {
                        *times -= 1;
                        return StatusCode::from_u16(*status).unwrap().into_response();
                    }
                }
                parts.insert(number, body.to_vec());
                return ([("etag", format!("\"tag-{number}\""))], "").into_response();
            }
            if state.incomplete {
                return "<?xml version=\"1.0\"?><Error><Code>InternalError</Code></Error>".into_response();
            }
            let listed = String::from_utf8(body.to_vec()).unwrap();
            let expected: String = parts
                .keys()
                .map(|number| format!("<Part><PartNumber>{number}</PartNumber><ETag>\"tag-{number}\"</ETag></Part>"))
                .collect();
            assert_eq!(listed, format!("<CompleteMultipartUpload>{expected}</CompleteMultipartUpload>"));
            let object = parts.values().flatten().copied().collect();
            state.uploads.remove(&id);
            state.objects.insert(key, object);
            "<CompleteMultipartUploadResult/>".into_response()
        }

        fn config(&self) -> S3Config {
            S3Config {
                endpoint: Url::parse(&format!("http://{}", self.address)).unwrap(),
                region: "auto".into(),
                bucket: "bucket".into(),
                path_style: true,
                access_key: "access".into(),
                secret_key: "secret".into(),
                session_token: None,
                prefix: "cognia".into(),
                parts_above: S3_PARTS_ABOVE,
                part_bytes: S3_PART_BYTES,
            }
        }

        /// Configure the process as an operator would. Needs `ENV_LOCK`.
        fn set_env(&self, secrets: &Path) {
            let secret = secrets.join("s3.secret");
            fs::write(&secret, "secret").unwrap();
            std::env::set_var("COGNIA_S3_ENDPOINT", format!("http://{}", self.address));
            std::env::set_var("COGNIA_S3_BUCKET", "bucket");
            std::env::set_var("COGNIA_S3_PATH_STYLE", "true");
            std::env::set_var("COGNIA_S3_ACCESS_KEY_FILE", &secret);
            std::env::set_var("COGNIA_S3_SECRET_KEY_FILE", &secret);
        }

        fn state(&self) -> std::sync::MutexGuard<'_, ObjectStoreState> {
            self.state.lock().unwrap()
        }

        fn record_into(&self, events: Arc<Mutex<Vec<&'static str>>>) {
            self.state().events = Some(events);
        }

        fn requests(&self) -> Vec<String> {
            self.state()
                .requests
                .iter()
                .map(|(method, _)| method.to_string())
                .collect()
        }
    }

    #[tokio::test]
    async fn an_object_store_backup_is_read_back_and_its_failures_are_reported() {
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        // Larger than one chunk of the upload stream and of the envelope.
        let mut payload = vec![0_u8; 300_000];
        rand::fill(&mut payload[..]);
        fs::write(source.path().join("payload.bin"), &payload).unwrap();
        let key = [9_u8; 32];
        let store = ObjectStore::start().await;
        let s3 = store.config();
        let verifier: Arc<BrainVerifier> = Arc::new(verify_brain_root);
        let backup = |id: &'static str| {
            create_verified_backup(source.path(), id, &key, Some(&s3), Arc::clone(&verifier))
        };
        let result = backup("remote-1").await.unwrap();
        assert_eq!(result.recovery_points[0].kind, "object-store");
        assert!(result.recovery_points[0].verified);
        assert_eq!(store.requests(), ["PUT", "GET"]);
        let local = fs::read(source.path().join("backups/remote-1.cgbk")).unwrap();
        assert_eq!(result.recovery_points[0].size_bytes, local.len() as i64);
        {
            let state = store.state();
            assert_eq!(state.objects["/bucket/cognia/remote-1.cgbk"], local);
            // S3 refuses an upload in chunks of unsaid length, and one whose
            // signed digest is not the body's.
            let upload = &state.requests[0].1;
            assert_eq!(upload["content-length"], local.len().to_string().as_str());
            assert!(upload.get("transfer-encoding").is_none());
            assert_eq!(
                upload["x-amz-content-sha256"],
                hex::encode(Sha256::digest(&local)).as_str()
            );
        }

        store.state().corrupt = true;
        assert!(backup("remote-bad").await.unwrap_err().contains("other bytes"));
        store.state().corrupt = false;
        store.state().status = Some(503);
        assert!(backup("upload-failed")
            .await
            .unwrap_err()
            .contains("S3 PUT failed with 503"));
        store.state().status = None;

        let before = store.requests().len();
        fs::write(source.path().join("cognia-server.sqlite"), b"bad header").unwrap();
        assert!(backup("invalid").await.is_err());
        assert_eq!(store.requests().len(), before, "nothing unverified is published");
        assert!(!source.path().join("backups/invalid.cgbk").exists());
        let leftovers = fs::read_dir(source.path().join("backups"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| !name.ends_with(".cgbk"))
            .collect::<Vec<_>>();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    #[tokio::test]
    async fn an_archive_too_large_for_one_request_is_uploaded_in_parts() {
        let folder = tempfile::tempdir().unwrap();
        let archive = folder.path().join("archive.cgbk");
        let mut content = vec![0_u8; 250_000];
        rand::fill(&mut content[..]);
        fs::write(&archive, &content).unwrap();
        let store = ObjectStore::start().await;
        let s3 = S3Config { parts_above: 100_000, part_bytes: 100_000, ..store.config() };

        upload_verified(&s3, "large", &archive).await.unwrap();
        {
            let state = store.state();
            assert_eq!(state.objects["/bucket/cognia/large.cgbk"], content);
            assert!(state.uploads.is_empty());
            let id = "uploadId=up%2Fload%2B1%26%3C2%3E";
            let log: Vec<_> = state.log.iter().map(|(request, length)| (request.as_str(), *length)).collect();
            assert_eq!(log[0], ("POST uploads=", 0));
            assert_eq!(log[1], (format!("PUT partNumber=1&{id}").as_str(), 100_000));
            assert_eq!(log[2], (format!("PUT partNumber=2&{id}").as_str(), 100_000));
            assert_eq!(log[3], (format!("PUT partNumber=3&{id}").as_str(), 50_000));
            assert_eq!(log[4].0, format!("POST {id}"));
            assert_eq!(log[5..], [("GET ", 0)], "it is read back like any other");
            assert_eq!(state.requests[1].1["content-length"], "100000");
        }

        // A passing refusal costs one part.
        store.state().refuse_part = Some((2, 503, 1));
        store.state().log.clear();
        upload_verified(&s3, "again", &archive).await.unwrap();
        assert_eq!(store.state().objects["/bucket/cognia/again.cgbk"], content);
        assert_eq!(store.state().log.iter().filter(|(request, _)| request.starts_with("PUT")).count(), 4);

        // A lasting one ends the upload, and leaves nothing to pay for.
        store.state().refuse_part = Some((3, 403, 1));
        let refused = upload_verified(&s3, "refused", &archive).await.unwrap_err();
        assert!(refused.contains("part 3") && refused.contains("403"), "{refused}");
        store.state().incomplete = true;
        let torn = upload_verified(&s3, "torn", &archive).await.unwrap_err();
        assert!(torn.contains("InternalError"), "{torn}");
        let state = store.state();
        assert!(state.uploads.is_empty(), "both were withdrawn");
        assert_eq!(state.objects.len(), 2);
    }

    #[test]
    fn a_part_grows_when_the_archive_would_need_too_many() {
        let parts = |size: u64| {
            let part = S3_PART_BYTES.max(size.div_ceil(S3_MOST_PARTS));
            (part, size.div_ceil(part))
        };
        assert_eq!(parts(5 << 30), (S3_PART_BYTES, 20));
        assert_eq!(parts(S3_PART_BYTES * S3_MOST_PARTS), (S3_PART_BYTES, S3_MOST_PARTS));
        let (part, count) = parts(S3_PART_BYTES * S3_MOST_PARTS + 1);
        assert!(part > S3_PART_BYTES && count <= S3_MOST_PARTS);
    }

    /// Run against a real store, configured the way the server is:
    /// `COGNIA_S3_ENDPOINT`, `COGNIA_S3_BUCKET`, `COGNIA_S3_ACCESS_KEY_FILE` …
    #[tokio::test]
    #[ignore = "needs a reachable S3-compatible store (COGNIA_S3_*)"]
    async fn a_real_store_takes_a_backup_in_parts() {
        cognia_net::proxy_config::ensure_crypto_provider();
        let folder = tempfile::tempdir().unwrap();
        let archive = folder.path().join("archive.cgbk");
        // The smallest part S3 allows before the last one is 5 MiB.
        let mut content = vec![0_u8; (12 << 20) + 7];
        rand::fill(&mut content[..]);
        fs::write(&archive, &content).unwrap();
        let s3 = S3Config {
            parts_above: 5 << 20,
            part_bytes: 5 << 20,
            ..S3Config::from_env().await.unwrap().expect("COGNIA_S3_ENDPOINT")
        };
        upload_verified(&s3, "parts-check", &archive).await.unwrap();
        assert_eq!(s3.size(&s3.object_key("parts-check")).await.unwrap(), Some(content.len() as u64));
        // A part below the minimum is refused only at the end, and withdrawn.
        let small = S3Config { part_bytes: 1 << 20, ..s3 };
        let refused = upload_verified(&small, "parts-refused", &archive).await.unwrap_err();
        assert!(refused.contains("EntityTooSmall"), "{refused}");
        assert_eq!(small.size(&small.object_key("parts-refused")).await.unwrap(), None);
    }

    /// The object store may hold the good copy of a recovery point whose local
    /// one is damaged. Taking it is the operator's decision, never ours.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_damaged_local_copy_is_refused_and_the_remote_one_restores_only_when_chosen() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _env = BackupTestEnv::new();
        let source = tempfile::tempdir().unwrap();
        seed_host(source.path());
        fs::write(source.path().join("state.json"), b"{\"durable\":true}").unwrap();
        let key = [9_u8; 32];
        let secrets = tempfile::tempdir().unwrap();
        let key_file = secrets.path().join("backup.key");
        fs::write(&key_file, hex::encode(key)).unwrap();
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", &key_file);
        let store = ObjectStore::start().await;
        let verifier: Arc<BrainVerifier> = Arc::new(verify_brain_root);
        for id in ["point-1", "point-2"] {
            create_verified_backup(
                source.path(),
                id,
                &key,
                Some(&store.config()),
                Arc::clone(&verifier),
            )
            .await
            .unwrap();
        }
        let copy_of = |id: &str| source.path().join("backups").join(format!("{id}.cgbk"));
        let targets = tempfile::tempdir().unwrap();
        let restore = |name: &str, from: RestoreSource| {
            let target = targets.path().join(name);
            let data = source.path();
            async move { super::restore_backup(data, "point-1", &target, true, from).await }
        };
        let mut damaged = fs::read(copy_of("point-1")).unwrap();
        let middle = damaged.len() / 2;
        damaged[middle] ^= 1;
        fs::write(copy_of("point-1"), &damaged).unwrap();

        // No object store: the refusal says that there is nothing else.
        let refused = restore("none", RestoreSource::LocalFirst).await.unwrap_err();
        assert!(refused.contains("backup authentication failed"), "{refused}");
        assert!(refused.contains("no object store is configured"), "{refused}");

        store.set_env(secrets.path());
        let refused = restore("local", RestoreSource::LocalFirst).await.unwrap_err();
        assert!(refused.contains("backup authentication failed"), "{refused}");
        assert!(refused.contains("--from-object-store"), "{refused}");
        assert_eq!(store.requests().last().unwrap(), "HEAD", "it only asks");

        // Another good backup under this name is not this recovery point.
        fs::copy(copy_of("point-2"), copy_of("point-1")).unwrap();
        let refused = restore("swapped", RestoreSource::LocalFirst).await.unwrap_err();
        assert!(refused.contains("identity or schema"), "{refused}");
        assert!(refused.contains("--from-object-store"), "{refused}");

        // A failure that is not the copy's fault does not point elsewhere.
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", secrets.path().join("missing.key"));
        let refused = restore("no-key", RestoreSource::LocalFirst).await.unwrap_err();
        assert!(!refused.contains("--from-object-store"), "{refused}");
        std::env::set_var("COGNIA_BACKUP_KEY_FILE", &key_file);
        assert!(fs::read_dir(targets.path()).unwrap().next().is_none());

        let restored = restore("remote", RestoreSource::ObjectStore).await.unwrap();
        assert_eq!(restored.recovery_point_id, "point-1");
        let target = targets.path().join("remote");
        assert_eq!(fs::read(target.join("state.json")).unwrap(), b"{\"durable\":true}");
        assert!(!target.join("download.cgbk").exists());

        // The remote copy passes the same checks.
        store.state().corrupt = true;
        let refused = restore("bad", RestoreSource::ObjectStore).await.unwrap_err();
        assert!(refused.contains("backup authentication failed"), "{refused}");
        store.state().corrupt = false;
        let swapped = store.state().objects["/bucket/cognia/point-2.cgbk"].clone();
        store
            .state()
            .objects
            .insert("/bucket/cognia/point-1.cgbk".into(), swapped);
        let refused = restore("other", RestoreSource::ObjectStore).await.unwrap_err();
        assert!(refused.contains("identity or schema"), "{refused}");

        // With neither copy, the local refusal says so.
        store.state().objects.clear();
        let refused = restore("gone", RestoreSource::LocalFirst).await.unwrap_err();
        assert!(refused.contains("holds no copy"), "{refused}");
        let refused = restore("gone", RestoreSource::ObjectStore).await.unwrap_err();
        assert!(refused.contains("S3 GET failed with 404"), "{refused}");
        let left: Vec<_> = fs::read_dir(targets.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["remote"], "a refused restore leaves nothing");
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
        let local = RestoreSource::LocalFirst;
        super::restore_backup(source.path(), "recovery-1", &volume, true, local)
            .await
            .unwrap();
        assert_eq!(
            fs::read(volume.join("lost+found/existing")).unwrap(),
            b"retained"
        );
        assert!(!volume.join("lost+found/private").exists());
        assert!(
            super::restore_backup(source.path(), "recovery-1", &volume, true, local)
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
