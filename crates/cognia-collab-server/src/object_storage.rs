//! Where the collaboration server keeps object bytes (ADR-0262 §4): a local
//! directory, an S3-compatible bucket, or memory for tests.
//!
//! Two ways in:
//! - [`ObjectStorage::put_stream`] writes one request body to a key in bounded
//!   chunks. The object appears only once the whole body is written.
//! - The part API ([`begin_parts`](ObjectStorage::begin_parts),
//!   [`put_part`](ObjectStorage::put_part),
//!   [`complete_parts`](ObjectStorage::complete_parts),
//!   [`abort_parts`](ObjectStorage::abort_parts)) assembles an object from
//!   numbered parts that may arrive over many requests, in any order, and be
//!   sent again. S3 and memory use the backend's multipart upload. The local
//!   backend stages each part as a file and renames the assembled file into
//!   place.
//!
//! Nothing here trusts a backend to check content. Some S3-compatible stores
//! ignore `x-amz-checksum-*` headers, so the object layer verifies length and
//! SHA-256 itself by reading an object back.

use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use bytes::Bytes;
use futures_util::stream::BoxStream;
use futures_util::{StreamExt, TryStreamExt};
use object_store::local::LocalFileSystem;
use object_store::multipart::{MultipartStore, PartId};
use object_store::path::Path;
use object_store::{GetOptions, GetRange, ObjectStore, ObjectStoreExt, PutPayload, WriteMultipart};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::object_store_config::ObjectStoreSettings;

/// A body on its way in: any error ends the write and discards it.
pub type BodyStream = BoxStream<'static, Result<Bytes, anyhow::Error>>;
/// Bytes on their way out.
pub type ByteStream = BoxStream<'static, Result<Bytes, StorageError>>;

/// How much of a streamed body is buffered before it is sent as one part.
/// S3 needs every part but the last to be at least 5 MiB.
const STREAM_CHUNK_BYTES: usize = 8 * 1024 * 1024;
/// Parts of one streamed body in flight at once.
const STREAM_CONCURRENCY: usize = 2;
/// Where the local backend stages parts, inside its root. Object keys never
/// start with a dot segment, so no key can reach it.
const LOCAL_STAGING_DIR: &str = ".cognia-uploads";

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("object not found")]
    NotFound,
    /// The body being written failed or was refused by the caller.
    #[error("request body: {0:#}")]
    Body(anyhow::Error),
    #[error("object storage: {0:#}")]
    Backend(anyhow::Error),
}

impl From<object_store::Error> for StorageError {
    fn from(error: object_store::Error) -> Self {
        match error {
            object_store::Error::NotFound { .. } => Self::NotFound,
            other => Self::Backend(other.into()),
        }
    }
}

fn backend(error: impl Into<anyhow::Error>) -> StorageError {
    StorageError::Backend(error.into())
}

/// An object read: its bytes, which of them they are, and the whole size.
pub struct ObjectRead {
    pub stream: ByteStream,
    pub range: Range<u64>,
    pub size: u64,
}

enum Parts {
    /// S3 and memory: the backend's own multipart upload, resumable by id.
    Multipart(Arc<dyn MultipartStore>),
    /// The local directory: part files under the staging directory.
    Local { root: PathBuf, fs: Arc<LocalFileSystem> },
}

/// One backend, with an optional key prefix.
pub struct ObjectStorage {
    store: Arc<dyn ObjectStore>,
    prefix: Option<Path>,
    parts: Parts,
}

impl ObjectStorage {
    /// The store the startup settings name.
    pub fn from_settings(settings: &ObjectStoreSettings) -> anyhow::Result<Self> {
        match settings {
            ObjectStoreSettings::Local { root } => Self::local(root.clone()),
            ObjectStoreSettings::S3(s3) => Ok(Self::bucket(s3.build()?, s3.prefix.clone())),
        }
    }

    pub fn local(root: PathBuf) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&root)
            .with_context(|| format!("create the object directory {}", root.display()))?;
        let root = root
            .canonicalize()
            .with_context(|| format!("resolve the object directory {}", root.display()))?;
        let fs = Arc::new(LocalFileSystem::new_with_prefix(&root)?);
        Ok(Self {
            store: fs.clone(),
            prefix: None,
            parts: Parts::Local { root, fs },
        })
    }

    pub fn in_memory() -> Self {
        Self::bucket(object_store::memory::InMemory::new(), None)
    }

    /// A store with resumable multipart uploads: S3 or memory.
    pub fn bucket<T: ObjectStore + MultipartStore>(store: T, prefix: Option<Path>) -> Self {
        let shared = Arc::new(store);
        Self::shared_bucket(shared.clone(), shared, prefix)
    }

    /// The same backend seen through both traits, for tests that keep a
    /// handle to inspect what landed where.
    pub(crate) fn shared_bucket(
        store: Arc<dyn ObjectStore>,
        parts: Arc<dyn MultipartStore>,
        prefix: Option<Path>,
    ) -> Self {
        Self {
            store,
            prefix,
            parts: Parts::Multipart(parts),
        }
    }

    fn path(&self, key: &str) -> Path {
        let key = Path::from(key);
        match &self.prefix {
            Some(prefix) => prefix.parts().chain(key.parts()).collect(),
            None => key,
        }
    }

    /// Write `body` to `key`, replacing what is there. On any error the
    /// partial write is discarded and nothing appears at `key`.
    pub async fn put_stream(&self, key: &str, mut body: BodyStream) -> Result<u64, StorageError> {
        let upload = self.store.put_multipart(&self.path(key)).await?;
        let mut upload = WriteMultipart::new_with_chunk_size(upload, STREAM_CHUNK_BYTES);
        let mut written = 0u64;
        loop {
            let chunk = match body.next().await {
                None => break,
                Some(Ok(chunk)) => chunk,
                Some(Err(error)) => {
                    let _ = upload.abort().await;
                    return Err(StorageError::Body(error));
                }
            };
            if let Err(error) = upload.wait_for_capacity(STREAM_CONCURRENCY).await {
                let _ = upload.abort().await;
                return Err(error.into());
            }
            written += chunk.len() as u64;
            upload.put(chunk);
        }
        upload.finish().await?;
        Ok(written)
    }

    /// Start a part-by-part upload to `key`. The returned id is what later
    /// calls name it by, from any request or process.
    pub async fn begin_parts(&self, key: &str) -> Result<String, StorageError> {
        match &self.parts {
            Parts::Multipart(store) => Ok(store.create_multipart(&self.path(key)).await?),
            Parts::Local { root, .. } => {
                let id = uuid::Uuid::new_v4().simple().to_string();
                tokio::fs::create_dir_all(local_staging(root, &id)?)
                    .await
                    .map_err(backend)?;
                Ok(id)
            }
        }
    }

    /// Store part `index` (0-based). Sending the same index again replaces
    /// it. Returns the backend's id for the part, which completion needs.
    pub async fn put_part(
        &self,
        key: &str,
        upload: &str,
        index: usize,
        body: Bytes,
    ) -> Result<String, StorageError> {
        match &self.parts {
            Parts::Multipart(store) => {
                let part = store
                    .put_part(&self.path(key), &upload.to_owned(), index, PutPayload::from(body))
                    .await?;
                Ok(part.content_id)
            }
            Parts::Local { root, .. } => {
                let staging = local_staging(root, upload)?;
                if !tokio::fs::try_exists(&staging).await.map_err(backend)? {
                    return Err(StorageError::NotFound);
                }
                let part = staging.join(format!("{index:05}.part"));
                let partial = staging.join(format!("{index:05}.{}.tmp", uuid::Uuid::new_v4().simple()));
                let mut file = tokio::fs::File::create(&partial).await.map_err(backend)?;
                let written = async {
                    file.write_all(&body).await?;
                    file.sync_all().await?;
                    tokio::fs::rename(&partial, &part).await
                }
                .await;
                if let Err(error) = written {
                    let _ = tokio::fs::remove_file(&partial).await;
                    return Err(backend(error));
                }
                Ok(index.to_string())
            }
        }
    }

    /// Assemble the parts, in the order given, into the object at `key`.
    ///
    /// Returns `Some((byte_length, sha256))` when the backend streamed and
    /// hashed the assembled bytes itself (local disk), avoiding a redundant
    /// full-file readback; remote backends return `None` so the object layer
    /// reads back and verifies.
    pub async fn complete_parts(
        &self,
        key: &str,
        upload: &str,
        parts: Vec<String>,
    ) -> Result<Option<(i64, String)>, StorageError> {
        match &self.parts {
            Parts::Multipart(store) => {
                let parts = parts.into_iter().map(|content_id| PartId { content_id }).collect();
                store
                    .complete_multipart(&self.path(key), &upload.to_owned(), parts)
                    .await?;
                Ok(None)
            }
            Parts::Local { root, fs } => {
                let staging = local_staging(root, upload)?;
                if !tokio::fs::try_exists(&staging).await.map_err(backend)? {
                    return Err(StorageError::NotFound);
                }
                let target = fs.path_to_filesystem(&self.path(key)).map_err(backend)?;
                let parent = target
                    .parent()
                    .ok_or_else(|| backend(anyhow::anyhow!("object path has no parent")))?;
                tokio::fs::create_dir_all(parent).await.map_err(backend)?;
                // Stage the assembled file inside `staging` (same filesystem
                // under `root`), so a crash before rename never leaves an
                // untracked temp file in `parent` and `abort_parts` cleans it.
                let assembled = staging.join("assembled.tmp");
                let written: std::io::Result<(i64, String)> = async {
                    let mut out = tokio::fs::File::create(&assembled).await?;
                    let mut hasher = Sha256::new();
                    let mut total: i64 = 0;
                    let mut buf = vec![0u8; 64 * 1024];
                    for part in &parts {
                        let index: usize = part.parse().map_err(|_| {
                            std::io::Error::new(std::io::ErrorKind::InvalidInput, "unknown part id")
                        })?;
                        let mut input =
                            tokio::fs::File::open(staging.join(format!("{index:05}.part"))).await?;
                        loop {
                            let read = input.read(&mut buf).await?;
                            if read == 0 {
                                break;
                            }
                            hasher.update(&buf[..read]);
                            out.write_all(&buf[..read]).await?;
                            total = total.checked_add(read as i64).ok_or_else(|| {
                                std::io::Error::new(std::io::ErrorKind::InvalidData, "object too large")
                            })?;
                        }
                    }
                    out.sync_all().await?;
                    tokio::fs::rename(&assembled, &target).await?;
                    Ok((total, hex::encode(hasher.finalize())))
                }
                .await;
                let digest = match written {
                    Ok(digest) => digest,
                    Err(error) => {
                        let _ = tokio::fs::remove_file(&assembled).await;
                        return Err(if error.kind() == std::io::ErrorKind::NotFound {
                            StorageError::NotFound
                        } else {
                            backend(error)
                        });
                    }
                };
                let _ = tokio::fs::remove_dir_all(&staging).await;
                Ok(Some(digest))
            }
        }
    }

    /// Drop an unfinished upload and its parts. An upload already gone is
    /// not an error.
    pub async fn abort_parts(&self, key: &str, upload: &str) -> Result<(), StorageError> {
        match &self.parts {
            Parts::Multipart(store) => {
                match store.abort_multipart(&self.path(key), &upload.to_owned()).await {
                    Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
                    Err(error) => Err(error.into()),
                }
            }
            Parts::Local { root, .. } => match tokio::fs::remove_dir_all(local_staging(root, upload)?).await {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(backend(error)),
            },
        }
    }

    /// Stream the object, or the bytes of `range` in it. The caller checks
    /// the range against the object's recorded length first.
    pub async fn read(&self, key: &str, range: Option<Range<u64>>) -> Result<ObjectRead, StorageError> {
        let options = GetOptions {
            range: range.map(GetRange::Bounded),
            ..GetOptions::default()
        };
        let result = self.store.get_opts(&self.path(key), options).await?;
        let size = result.meta.size;
        let range = result.range.clone();
        Ok(ObjectRead {
            stream: result.into_stream().map_err(StorageError::from).boxed(),
            range,
            size,
        })
    }

    /// Delete the object. A missing object is not an error.
    pub async fn delete(&self, key: &str) -> Result<(), StorageError> {
        match self.store.delete(&self.path(key)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

/// The staging directory of one local upload. Ids are ours (hex), so
/// anything else is refused before it can name a path.
fn local_staging(root: &std::path::Path, upload: &str) -> Result<PathBuf, StorageError> {
    if upload.is_empty() || !upload.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(StorageError::NotFound);
    }
    Ok(root.join(LOCAL_STAGING_DIR).join(upload))
}

/// A directory that goes away with the test.
#[cfg(test)]
pub(crate) struct TempDir {
    pub path: PathBuf,
}

#[cfg(test)]
impl TempDir {
    pub fn new() -> Self {
        let path = std::env::temp_dir().join(format!("cognia-objects-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

#[cfg(test)]
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;
    use object_store::memory::InMemory;
    use sha2::{Digest, Sha256};

    fn body(chunks: Vec<Bytes>) -> BodyStream {
        stream::iter(chunks.into_iter().map(Ok)).boxed()
    }

    async fn read_all(storage: &ObjectStorage, key: &str, range: Option<Range<u64>>) -> Vec<u8> {
        let read = storage.read(key, range).await.unwrap();
        read.stream
            .try_fold(Vec::new(), |mut all, chunk| async move {
                all.extend_from_slice(&chunk);
                Ok(all)
            })
            .await
            .unwrap()
    }

    fn pattern(len: usize, seed: u8) -> Bytes {
        Bytes::from((0..len).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)).collect::<Vec<_>>())
    }

    /// Each backend under test, with a guard that keeps a temp directory alive.
    fn backends() -> Vec<(&'static str, ObjectStorage, Option<TempDir>)> {
        let dir = TempDir::new();
        let local = ObjectStorage::local(dir.path.clone()).unwrap();
        vec![
            ("memory", ObjectStorage::in_memory(), None),
            ("local", local, Some(dir)),
        ]
    }

    #[tokio::test]
    async fn a_streamed_body_round_trips_and_reads_by_range() {
        for (name, storage, _guard) in backends() {
            let first = pattern(STREAM_CHUNK_BYTES + 17, 1);
            let second = pattern(1024, 2);
            let written = storage
                .put_stream("org/ws/a", body(vec![first.clone(), second.clone()]))
                .await
                .unwrap();
            assert_eq!(written as usize, first.len() + second.len(), "{name}");
            let all = read_all(&storage, "org/ws/a", None).await;
            assert_eq!(&all[..first.len()], &first[..], "{name}");
            assert_eq!(&all[first.len()..], &second[..], "{name}");
            let middle = read_all(&storage, "org/ws/a", Some(10..20)).await;
            assert_eq!(&middle[..], &first[10..20], "{name}");
            let read = storage.read("org/ws/a", Some(5..9)).await.unwrap();
            assert_eq!((read.range, read.size), (5..9, all.len() as u64), "{name}");
        }
    }

    #[tokio::test]
    async fn a_failing_body_leaves_nothing_behind() {
        for (name, storage, _guard) in backends() {
            let failing: BodyStream = stream::iter(vec![
                Ok(pattern(1024, 3)),
                Err(anyhow::anyhow!("client went away")),
            ])
            .boxed();
            let error = storage.put_stream("org/ws/b", failing).await.unwrap_err();
            assert!(matches!(error, StorageError::Body(_)), "{name}: {error}");
            assert!(matches!(storage.read("org/ws/b", None).await, Err(StorageError::NotFound)), "{name}");
        }
    }

    #[tokio::test]
    async fn parts_arrive_out_of_order_and_again_and_assemble_in_index_order() {
        for (name, storage, _guard) in backends() {
            let size = 5 * 1024 * 1024;
            let parts = [pattern(size, 10), pattern(size, 11), pattern(123, 12)];
            let upload = storage.begin_parts("org/ws/c").await.unwrap();
            let mut ids = vec![String::new(); 3];
            for index in [2usize, 0, 1] {
                ids[index] = storage
                    .put_part("org/ws/c", &upload, index, parts[index].clone())
                    .await
                    .unwrap();
            }
            // A part sent again replaces the first copy.
            ids[1] = storage
                .put_part("org/ws/c", &upload, 1, parts[1].clone())
                .await
                .unwrap();
            assert!(matches!(storage.read("org/ws/c", None).await, Err(StorageError::NotFound)), "{name}: visible before completion");
            storage.complete_parts("org/ws/c", &upload, ids).await.unwrap();
            let all = read_all(&storage, "org/ws/c", None).await;
            let expected: Vec<u8> = parts.iter().flat_map(|part| part.iter().copied()).collect();
            assert_eq!(Sha256::digest(&all), Sha256::digest(&expected), "{name}");
        }
    }

    #[tokio::test]
    async fn an_empty_upload_completes_as_an_empty_object() {
        for (name, storage, _guard) in backends() {
            let upload = storage.begin_parts("org/ws/empty").await.unwrap();
            storage.complete_parts("org/ws/empty", &upload, Vec::new()).await.unwrap();
            assert!(read_all(&storage, "org/ws/empty", None).await.is_empty(), "{name}");
        }
    }

    #[tokio::test]
    async fn an_aborted_upload_leaves_no_object() {
        for (name, storage, _guard) in backends() {
            let upload = storage.begin_parts("org/ws/d").await.unwrap();
            storage.put_part("org/ws/d", &upload, 0, pattern(64, 4)).await.unwrap();
            storage.abort_parts("org/ws/d", &upload).await.unwrap();
            assert!(matches!(storage.read("org/ws/d", None).await, Err(StorageError::NotFound)), "{name}");
        }
        // Locally, aborting again is not an error. Backends differ here (the
        // memory store calls an unknown upload an error), which is why the
        // reaper gives up on an abort after a few tries instead of relying
        // on it.
        let dir = TempDir::new();
        let local = ObjectStorage::local(dir.path.clone()).unwrap();
        let upload = local.begin_parts("org/ws/d").await.unwrap();
        local.abort_parts("org/ws/d", &upload).await.unwrap();
        local.abort_parts("org/ws/d", &upload).await.unwrap();
    }

    #[tokio::test]
    async fn the_local_backend_refuses_unknown_and_malformed_upload_ids() {
        let dir = TempDir::new();
        let storage = ObjectStorage::local(dir.path.clone()).unwrap();
        for upload in ["", "../../etc", "0123abcd"] {
            assert!(
                matches!(storage.put_part("org/ws/e", upload, 0, pattern(8, 5)).await, Err(StorageError::NotFound)),
                "{upload:?}"
            );
        }
        // Staged parts never sit where an object key can reach them.
        let upload = storage.begin_parts("org/ws/e").await.unwrap();
        storage.put_part("org/ws/e", &upload, 0, pattern(8, 5)).await.unwrap();
        assert!(dir.path.join(LOCAL_STAGING_DIR).join(&upload).join("00000.part").exists());
        storage.complete_parts("org/ws/e", &upload, vec!["0".into()]).await.unwrap();
        assert!(!dir.path.join(LOCAL_STAGING_DIR).join(&upload).exists());
        assert!(dir.path.join("org/ws/e").exists());
    }

    #[tokio::test]
    async fn deleting_a_missing_object_is_not_an_error() {
        for (name, storage, _guard) in backends() {
            storage.put_stream("org/ws/f", body(vec![pattern(8, 6)])).await.unwrap();
            storage.delete("org/ws/f").await.unwrap();
            storage.delete("org/ws/f").await.unwrap();
            assert!(matches!(storage.read("org/ws/f", None).await, Err(StorageError::NotFound)), "{name}");
        }
    }

    #[tokio::test]
    async fn a_prefix_puts_every_key_under_it() {
        let raw = Arc::new(InMemory::new());
        let storage = ObjectStorage::shared_bucket(raw.clone(), raw.clone(), Some(Path::from("cognia/collab")));
        storage.put_stream("org/ws/g", body(vec![pattern(8, 7)])).await.unwrap();
        let upload = storage.begin_parts("org/ws/h").await.unwrap();
        let part = storage.put_part("org/ws/h", &upload, 0, pattern(8, 8)).await.unwrap();
        storage.complete_parts("org/ws/h", &upload, vec![part]).await.unwrap();
        for key in ["cognia/collab/org/ws/g", "cognia/collab/org/ws/h"] {
            assert!(raw.get(&Path::from(key)).await.is_ok(), "{key}");
        }
        assert!(raw.get(&Path::from("org/ws/g")).await.is_err());
    }

    /// Runs the part API and a streamed write against a real S3-compatible
    /// store, configured the way the server is, from `COLLAB_TEST_S3_*`:
    ///
    /// ```text
    /// COLLAB_TEST_S3_ENDPOINT=http://127.0.0.1:9000 COLLAB_TEST_S3_BUCKET=cognia-collab \
    /// COLLAB_TEST_S3_ACCESS_KEY=... COLLAB_TEST_S3_SECRET_KEY=... \
    /// [COLLAB_TEST_S3_REGION=...] [COLLAB_TEST_S3_ADDRESSING=virtual] \
    /// cargo test -p cognia-collab-server s3_parts_and_streams -- --ignored
    /// ```
    #[tokio::test]
    #[ignore = "needs a reachable S3-compatible store (COLLAB_TEST_S3_*)"]
    async fn s3_parts_and_streams_against_a_real_store() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let var = |name: &str| std::env::var(format!("COLLAB_TEST_S3_{name}")).ok();
        let run = uuid::Uuid::new_v4();
        let settings = ObjectStoreSettings::resolve(crate::object_store_config::ObjectStoreArgs {
            backend: Some("s3".into()),
            s3_endpoint: var("ENDPOINT"),
            s3_bucket: var("BUCKET"),
            s3_region: var("REGION"),
            s3_access_key: var("ACCESS_KEY"),
            s3_secret_key: var("SECRET_KEY"),
            s3_session_token: var("SESSION_TOKEN"),
            s3_addressing: var("ADDRESSING"),
            s3_prefix: Some(format!("cognia-test/{run}")),
            ..Default::default()
        })
        .unwrap();
        let storage = ObjectStorage::from_settings(&settings).unwrap();

        let streamed = pattern(STREAM_CHUNK_BYTES * 2 + 3, 20);
        storage.put_stream("org/ws/stream", body(vec![streamed.clone()])).await.unwrap();
        assert_eq!(read_all(&storage, "org/ws/stream", None).await, streamed.to_vec());
        assert_eq!(read_all(&storage, "org/ws/stream", Some(7..1031)).await, streamed[7..1031].to_vec());

        let size = 5 * 1024 * 1024;
        let parts = [pattern(size, 21), pattern(size, 22), pattern(77, 23)];
        let upload = storage.begin_parts("org/ws/parts").await.unwrap();
        let mut ids = vec![String::new(); 3];
        for index in [1usize, 2, 0, 1] {
            ids[index] = storage.put_part("org/ws/parts", &upload, index, parts[index].clone()).await.unwrap();
        }
        storage.complete_parts("org/ws/parts", &upload, ids).await.unwrap();
        let expected: Vec<u8> = parts.iter().flat_map(|part| part.iter().copied()).collect();
        assert_eq!(read_all(&storage, "org/ws/parts", None).await, expected);

        let aborted = storage.begin_parts("org/ws/aborted").await.unwrap();
        storage.put_part("org/ws/aborted", &aborted, 0, pattern(size, 24)).await.unwrap();
        storage.abort_parts("org/ws/aborted", &aborted).await.unwrap();
        assert!(matches!(storage.read("org/ws/aborted", None).await, Err(StorageError::NotFound)));

        let empty = storage.begin_parts("org/ws/empty").await.unwrap();
        storage.complete_parts("org/ws/empty", &empty, Vec::new()).await.unwrap();
        assert!(read_all(&storage, "org/ws/empty", None).await.is_empty());

        for key in ["org/ws/stream", "org/ws/parts", "org/ws/empty"] {
            storage.delete(key).await.unwrap();
        }
    }
}
