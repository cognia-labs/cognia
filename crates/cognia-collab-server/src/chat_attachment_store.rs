use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use async_trait::async_trait;
use bytes::Bytes;
use object_store::{local::LocalFileSystem, path::Path, ObjectStore, ObjectStoreExt, PutPayload};

use crate::object_store_config::{with_prefix, ObjectStoreSettings};

#[async_trait]
pub trait ChatAttachmentObjectStore: Send + Sync {
    async fn put(&self, key: &str, body: Bytes) -> anyhow::Result<()>;
    async fn get(&self, key: &str) -> anyhow::Result<Bytes>;
    async fn delete(&self, key: &str) -> anyhow::Result<()>;
}

#[derive(Clone)]
pub struct ObjectStoreChatAttachments {
    inner: Arc<dyn ObjectStore>,
}

impl ObjectStoreChatAttachments {
    pub fn local(root: PathBuf) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&root)
            .with_context(|| format!("create the object directory {}", root.display()))?;
        Ok(Self {
            inner: Arc::new(LocalFileSystem::new_with_prefix(root)?),
        })
    }

    /// The store the startup settings name: a local directory, or an S3
    /// bucket with its addressing, credentials and optional key prefix.
    pub fn from_settings(settings: &ObjectStoreSettings) -> anyhow::Result<Self> {
        match settings {
            ObjectStoreSettings::Local { root } => Self::local(root.clone()),
            ObjectStoreSettings::S3(s3) => Ok(Self {
                inner: with_prefix(s3.build()?, s3.prefix.as_ref()),
            }),
        }
    }

    pub fn in_memory() -> Self {
        Self {
            inner: Arc::new(object_store::memory::InMemory::new()),
        }
    }
}

#[async_trait]
impl ChatAttachmentObjectStore for ObjectStoreChatAttachments {
    async fn put(&self, key: &str, body: Bytes) -> anyhow::Result<()> {
        self.inner
            .put(&Path::from(key), PutPayload::from(body))
            .await
            .context("write shared-chat attachment")?;
        Ok(())
    }

    async fn get(&self, key: &str) -> anyhow::Result<Bytes> {
        self.inner
            .get(&Path::from(key))
            .await
            .context("read shared-chat attachment")?
            .bytes()
            .await
            .context("buffer shared-chat attachment")
    }

    async fn delete(&self, key: &str) -> anyhow::Result<()> {
        match self.inner.delete(&Path::from(key)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(error).context("delete shared-chat attachment"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn object_keys_round_trip_without_public_urls() {
        let store = ObjectStoreChatAttachments::in_memory();
        store
            .put(
                "org/workspace/session/attachment",
                Bytes::from_static(b"hello"),
            )
            .await
            .unwrap();
        assert_eq!(
            store.get("org/workspace/session/attachment").await.unwrap(),
            Bytes::from_static(b"hello")
        );
        store
            .delete("org/workspace/session/attachment")
            .await
            .unwrap();
        assert!(store.get("org/workspace/session/attachment").await.is_err());
    }

    /// Runs against a real S3-compatible store, configured the way the server
    /// is, from `COLLAB_TEST_S3_*`:
    ///
    /// ```text
    /// COLLAB_TEST_S3_ENDPOINT=http://127.0.0.1:9000 COLLAB_TEST_S3_BUCKET=cognia-collab \
    /// COLLAB_TEST_S3_ACCESS_KEY=... COLLAB_TEST_S3_SECRET_KEY=... \
    /// [COLLAB_TEST_S3_REGION=...] [COLLAB_TEST_S3_ADDRESSING=virtual] \
    /// cargo test -p cognia-collab-server s3_round_trip -- --ignored
    /// ```
    #[tokio::test]
    #[ignore = "needs a reachable S3-compatible store (COLLAB_TEST_S3_*)"]
    async fn s3_round_trip_against_a_real_store() {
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
        let store = ObjectStoreChatAttachments::from_settings(&settings).unwrap();
        let body = Bytes::from(vec![7u8; 6 * 1024 * 1024 + 3]);
        store.put("org/ws/session/attachment", body.clone()).await.unwrap();
        assert_eq!(store.get("org/ws/session/attachment").await.unwrap(), body);
        store.delete("org/ws/session/attachment").await.unwrap();
        assert!(store.get("org/ws/session/attachment").await.is_err());
        // A second delete of a missing key is not an error.
        store.delete("org/ws/session/attachment").await.unwrap();
    }
}
