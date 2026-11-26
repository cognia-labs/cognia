//! Where the collaboration server keeps object bytes, resolved once at startup.
//!
//! Settings come from `COLLAB_OBJECT_STORE`, `COLLAB_OBJECT_STORE_LOCAL_DIR`
//! and `COLLAB_S3_*`. Compose passes every one of them through with an empty
//! default, so an empty value means "unset" here. Contradictory or half-given
//! settings refuse to start instead of silently falling back to another
//! backend.
//!
//! `COLLAB_S3_ENDPOINT` is the service endpoint, never a bucket URL. With
//! virtual-hosted addressing the bucket goes into the host name here, because
//! `object_store` uses an endpoint as the bucket's own URL in that mode.

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{bail, Context};
use object_store::aws::{AmazonS3, AmazonS3Builder};
use object_store::path::Path;
use object_store::prefix::PrefixStore;
use object_store::ObjectStore;
use reqwest::Url;

/// Where local objects go when nothing else is configured. Relative to the
/// working directory; the container image runs in `/var/lib/cognia-collab`.
pub const DEFAULT_LOCAL_DIR: &str = "./data/collab-attachments";
pub const DEFAULT_S3_BUCKET: &str = "cognia-collab";
pub const DEFAULT_S3_REGION: &str = "us-east-1";

/// The raw values, as the command line or environment gave them.
#[derive(Debug, Default, Clone)]
pub struct ObjectStoreArgs {
    pub backend: Option<String>,
    pub local_dir: Option<PathBuf>,
    pub s3_endpoint: Option<String>,
    pub s3_bucket: Option<String>,
    pub s3_region: Option<String>,
    pub s3_access_key: Option<String>,
    pub s3_secret_key: Option<String>,
    pub s3_session_token: Option<String>,
    pub s3_addressing: Option<String>,
    pub s3_prefix: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum S3Addressing {
    /// `https://endpoint/bucket/key`. The default, and what MinIO expects.
    Path,
    /// `https://bucket.endpoint/key`. Required by stores that refuse path-style
    /// requests.
    VirtualHosted,
}

impl S3Addressing {
    fn as_str(self) -> &'static str {
        match self {
            Self::Path => "path",
            Self::VirtualHosted => "virtual",
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct S3Credentials {
    pub access_key: String,
    pub secret_key: String,
    pub session_token: Option<String>,
}

impl fmt::Debug for S3Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Credentials")
            .field("access_key", &self.access_key)
            .field("secret_key", &"<redacted>")
            .field("session_token", &self.session_token.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3Settings {
    pub bucket: String,
    pub region: String,
    /// The service endpoint, normalized. `None` means AWS for `region`.
    pub endpoint: Option<Url>,
    pub addressing: S3Addressing,
    /// `None` reads credentials from the environment (instance role, web
    /// identity, `AWS_*` variables).
    pub credentials: Option<S3Credentials>,
    pub prefix: Option<Path>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObjectStoreSettings {
    Local { root: PathBuf },
    S3(Box<S3Settings>),
}

fn present(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn listed(names: &[&str]) -> String {
    match names {
        [one] => format!("{one} is"),
        many => format!("{} are", many.join(", ")),
    }
}

impl ObjectStoreSettings {
    pub fn resolve(args: ObjectStoreArgs) -> anyhow::Result<Self> {
        let backend = present(args.backend).map(|value| value.to_ascii_lowercase());
        let local_dir = args
            .local_dir
            .filter(|path| !path.as_os_str().is_empty() && !path.to_string_lossy().trim().is_empty());
        let endpoint = present(args.s3_endpoint);
        let bucket = present(args.s3_bucket);
        let region = present(args.s3_region);
        let access_key = present(args.s3_access_key);
        let secret_key = present(args.s3_secret_key);
        let session_token = present(args.s3_session_token);
        let addressing = present(args.s3_addressing).map(|value| value.to_ascii_lowercase());
        let prefix = present(args.s3_prefix);

        let mut s3_given = Vec::new();
        for (name, value) in [
            ("COLLAB_S3_ENDPOINT", &endpoint),
            ("COLLAB_S3_BUCKET", &bucket),
            ("COLLAB_S3_REGION", &region),
            ("COLLAB_S3_ACCESS_KEY", &access_key),
            ("COLLAB_S3_SECRET_KEY", &secret_key),
            ("COLLAB_S3_SESSION_TOKEN", &session_token),
            ("COLLAB_S3_ADDRESSING", &addressing),
            ("COLLAB_S3_PREFIX", &prefix),
        ] {
            if value.is_some() {
                s3_given.push(name);
            }
        }

        let use_s3 = match backend.as_deref() {
            Some("local") => {
                if !s3_given.is_empty() {
                    bail!(
                        "COLLAB_OBJECT_STORE=local, but {} set; remove them or choose `s3`",
                        listed(&s3_given)
                    );
                }
                false
            }
            Some("s3") => {
                if local_dir.is_some() {
                    bail!(
                        "COLLAB_OBJECT_STORE=s3, but COLLAB_OBJECT_STORE_LOCAL_DIR is set; \
                         remove it or choose `local`"
                    );
                }
                true
            }
            Some(other) => bail!("COLLAB_OBJECT_STORE must be `local` or `s3` (got `{other}`)"),
            None => {
                if local_dir.is_some() && !s3_given.is_empty() {
                    bail!(
                        "COLLAB_OBJECT_STORE_LOCAL_DIR is set and {} set too; \
                         set COLLAB_OBJECT_STORE to `local` or `s3`, or remove one side",
                        listed(&s3_given)
                    );
                }
                !s3_given.is_empty()
            }
        };

        if !use_s3 {
            return Ok(Self::Local {
                root: local_dir.unwrap_or_else(|| PathBuf::from(DEFAULT_LOCAL_DIR)),
            });
        }

        let credentials = match (access_key, secret_key) {
            (Some(access_key), Some(secret_key)) => Some(S3Credentials {
                access_key,
                secret_key,
                session_token,
            }),
            (None, None) => {
                if session_token.is_some() {
                    bail!(
                        "COLLAB_S3_SESSION_TOKEN needs COLLAB_S3_ACCESS_KEY and COLLAB_S3_SECRET_KEY"
                    );
                }
                None
            }
            (Some(_), None) => bail!(
                "COLLAB_S3_ACCESS_KEY is set without COLLAB_S3_SECRET_KEY; set both, \
                 or neither to use the environment's credentials"
            ),
            (None, Some(_)) => bail!(
                "COLLAB_S3_SECRET_KEY is set without COLLAB_S3_ACCESS_KEY; set both, \
                 or neither to use the environment's credentials"
            ),
        };

        let addressing = match addressing.as_deref() {
            None | Some("path") => S3Addressing::Path,
            Some("virtual") => S3Addressing::VirtualHosted,
            Some(other) => bail!("COLLAB_S3_ADDRESSING must be `path` or `virtual` (got `{other}`)"),
        };
        let bucket = bucket.unwrap_or_else(|| DEFAULT_S3_BUCKET.to_owned());
        let region = region.unwrap_or_else(|| DEFAULT_S3_REGION.to_owned());
        let endpoint = endpoint.as_deref().map(parse_endpoint).transpose()?;

        let settings = S3Settings {
            bucket,
            region,
            endpoint,
            addressing,
            credentials,
            prefix: prefix.as_deref().map(parse_prefix).transpose()?,
        };
        if settings.addressing == S3Addressing::VirtualHosted {
            validate_virtual_bucket(&settings)?;
            settings.bucket_endpoint()?;
        }
        Ok(Self::S3(Box::new(settings)))
    }

    /// One line for the startup log, without credentials.
    pub fn describe(&self) -> String {
        match self {
            Self::Local { root } => format!("local directory {}", root.display()),
            Self::S3(settings) => {
                let endpoint = settings
                    .endpoint
                    .as_ref()
                    .map(|url| url.as_str().trim_end_matches('/').to_owned())
                    .unwrap_or_else(|| format!("AWS {}", settings.region));
                let prefix = settings
                    .prefix
                    .as_ref()
                    .map(|prefix| format!(", prefix {prefix}"))
                    .unwrap_or_default();
                let credentials = if settings.credentials.is_some() {
                    "static keys"
                } else {
                    "environment credentials"
                };
                format!(
                    "S3 bucket {} at {endpoint} ({} addressing{prefix}, {credentials})",
                    settings.bucket,
                    settings.addressing.as_str(),
                )
            }
        }
    }
}

fn parse_endpoint(value: &str) -> anyhow::Result<Url> {
    let url = Url::parse(value)
        .with_context(|| format!("COLLAB_S3_ENDPOINT is not a URL: `{value}`"))?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("COLLAB_S3_ENDPOINT must use http or https (got `{}`)", url.scheme());
    }
    if url.host().is_none() {
        bail!("COLLAB_S3_ENDPOINT has no host: `{value}`");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("COLLAB_S3_ENDPOINT must not carry credentials; use COLLAB_S3_ACCESS_KEY and COLLAB_S3_SECRET_KEY");
    }
    if url.query().is_some() || url.fragment().is_some() {
        bail!("COLLAB_S3_ENDPOINT must not have a query or fragment: `{value}`");
    }
    Ok(url)
}

fn parse_prefix(value: &str) -> anyhow::Result<Path> {
    let trimmed = value.trim_matches('/');
    if trimmed.is_empty() {
        bail!("COLLAB_S3_PREFIX `{value}` names no directory");
    }
    Path::parse(trimmed).with_context(|| format!("COLLAB_S3_PREFIX `{value}` is not a valid key prefix"))
}

/// A bucket in a host name has to be a DNS label sequence. Over HTTPS a dot
/// makes it a subdomain the store's wildcard certificate does not cover.
fn validate_virtual_bucket(settings: &S3Settings) -> anyhow::Result<()> {
    let bucket = settings.bucket.as_str();
    let https = settings
        .endpoint
        .as_ref()
        .is_none_or(|endpoint| endpoint.scheme() == "https");
    let valid_chars = bucket
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.');
    let edges_ok = bucket
        .chars()
        .next()
        .zip(bucket.chars().last())
        .is_some_and(|(first, last)| first.is_ascii_alphanumeric() && last.is_ascii_alphanumeric());
    if !(3..=63).contains(&bucket.len()) || !valid_chars || !edges_ok || bucket.contains("..") {
        bail!(
            "COLLAB_S3_BUCKET `{bucket}` cannot be used with virtual-hosted addressing: \
             use 3-63 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit"
        );
    }
    if https && bucket.contains('.') {
        bail!(
            "COLLAB_S3_BUCKET `{bucket}` contains a dot, which breaks TLS with virtual-hosted \
             addressing; rename the bucket or use COLLAB_S3_ADDRESSING=path"
        );
    }
    Ok(())
}

impl S3Settings {
    /// The URL `object_store` should treat as its endpoint: the service URL
    /// for path-style, the bucket's own host for virtual-hosted. `None` lets
    /// `object_store` build the AWS URL for the region.
    pub fn bucket_endpoint(&self) -> anyhow::Result<Option<String>> {
        let Some(endpoint) = &self.endpoint else {
            return Ok(None);
        };
        match self.addressing {
            S3Addressing::Path => Ok(Some(endpoint.as_str().trim_end_matches('/').to_owned())),
            S3Addressing::VirtualHosted => {
                if !matches!(endpoint.path(), "" | "/") {
                    bail!(
                        "COLLAB_S3_ENDPOINT `{endpoint}` has a path; virtual-hosted addressing \
                         needs the bare service endpoint"
                    );
                }
                let Some(host) = endpoint.domain() else {
                    bail!(
                        "COLLAB_S3_ENDPOINT `{endpoint}` is an IP address; virtual-hosted \
                         addressing needs a DNS name"
                    );
                };
                let bucket_prefix = format!("{}.", self.bucket);
                let host = if host.starts_with(&bucket_prefix) {
                    host.to_owned()
                } else {
                    format!("{bucket_prefix}{host}")
                };
                let port = endpoint.port().map(|port| format!(":{port}")).unwrap_or_default();
                Ok(Some(format!("{}://{host}{port}", endpoint.scheme())))
            }
        }
    }

    pub fn build(&self) -> anyhow::Result<AmazonS3> {
        let mut builder = AmazonS3Builder::new()
            .with_bucket_name(&self.bucket)
            .with_region(&self.region)
            .with_virtual_hosted_style_request(self.addressing == S3Addressing::VirtualHosted);
        if let Some(endpoint) = self.bucket_endpoint()? {
            builder = builder
                .with_allow_http(endpoint.starts_with("http://"))
                .with_endpoint(endpoint);
        }
        if let Some(credentials) = &self.credentials {
            builder = builder
                .with_access_key_id(&credentials.access_key)
                .with_secret_access_key(&credentials.secret_key);
            if let Some(token) = &credentials.session_token {
                builder = builder.with_token(token);
            }
        }
        builder.build().context("configure the S3 object store")
    }
}

/// Keys under `prefix` when one is configured.
pub fn with_prefix<T: ObjectStore>(store: T, prefix: Option<&Path>) -> Arc<dyn ObjectStore> {
    match prefix {
        Some(prefix) => Arc::new(PrefixStore::new(store, prefix.clone())),
        None => Arc::new(store),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use object_store::memory::InMemory;
    use object_store::signer::Signer;
    use object_store::{ObjectStoreExt, PutPayload};

    fn s3(args: ObjectStoreArgs) -> S3Settings {
        match ObjectStoreSettings::resolve(args).unwrap() {
            ObjectStoreSettings::S3(settings) => *settings,
            other => panic!("expected S3, got {other:?}"),
        }
    }

    fn error(args: ObjectStoreArgs) -> String {
        format!("{:#}", ObjectStoreSettings::resolve(args).unwrap_err())
    }

    fn keys() -> ObjectStoreArgs {
        ObjectStoreArgs {
            s3_access_key: Some("AKIDEXAMPLE".into()),
            s3_secret_key: Some(TEST_SECRET.into()),
            ..Default::default()
        }
    }

    const TEST_SECRET: &str = "wJalrXUtnFEMI-test-secret";

    #[test]
    fn empty_values_count_as_unset_and_fall_back_to_the_local_dir() {
        let blank = Some(" ".to_owned());
        let settings = ObjectStoreSettings::resolve(ObjectStoreArgs {
            backend: blank.clone(),
            local_dir: Some(PathBuf::new()),
            s3_endpoint: blank.clone(),
            s3_bucket: Some(String::new()),
            s3_region: blank.clone(),
            s3_access_key: blank.clone(),
            s3_secret_key: blank.clone(),
            s3_session_token: blank.clone(),
            s3_addressing: blank.clone(),
            s3_prefix: blank,
        })
        .unwrap();
        assert_eq!(
            settings,
            ObjectStoreSettings::Local { root: PathBuf::from(DEFAULT_LOCAL_DIR) }
        );
    }

    #[test]
    fn a_local_dir_alone_is_local() {
        let settings = ObjectStoreSettings::resolve(ObjectStoreArgs {
            local_dir: Some(PathBuf::from("/var/lib/cognia-collab/objects")),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            settings,
            ObjectStoreSettings::Local { root: PathBuf::from("/var/lib/cognia-collab/objects") }
        );
    }

    #[test]
    fn an_endpoint_selects_s3_with_path_addressing_and_defaults() {
        let settings = s3(ObjectStoreArgs {
            s3_endpoint: Some("http://minio:9000/".into()),
            ..keys()
        });
        assert_eq!(settings.bucket, DEFAULT_S3_BUCKET);
        assert_eq!(settings.region, DEFAULT_S3_REGION);
        assert_eq!(settings.addressing, S3Addressing::Path);
        assert_eq!(settings.bucket_endpoint().unwrap().as_deref(), Some("http://minio:9000"));
    }

    #[test]
    fn half_given_keys_refuse_to_start() {
        let message = error(ObjectStoreArgs {
            s3_endpoint: Some("https://s3.example.com".into()),
            s3_access_key: Some("AKIDEXAMPLE".into()),
            ..Default::default()
        });
        assert!(message.contains("COLLAB_S3_ACCESS_KEY is set without COLLAB_S3_SECRET_KEY"), "{message}");

        let message = error(ObjectStoreArgs {
            s3_secret_key: Some(TEST_SECRET.into()),
            ..Default::default()
        });
        assert!(message.contains("COLLAB_S3_SECRET_KEY is set without COLLAB_S3_ACCESS_KEY"), "{message}");
    }

    #[test]
    fn a_session_token_needs_static_keys() {
        let message = error(ObjectStoreArgs {
            backend: Some("s3".into()),
            s3_session_token: Some("token".into()),
            ..Default::default()
        });
        assert!(message.contains("COLLAB_S3_SESSION_TOKEN needs"), "{message}");
        let settings = s3(ObjectStoreArgs { s3_session_token: Some("token".into()), ..keys() });
        assert_eq!(settings.credentials.unwrap().session_token.as_deref(), Some("token"));
    }

    #[test]
    fn contradictory_backends_refuse_to_start() {
        let both = ObjectStoreArgs {
            local_dir: Some(PathBuf::from("/data")),
            s3_endpoint: Some("http://minio:9000".into()),
            ..Default::default()
        };
        assert!(error(both.clone()).contains("set COLLAB_OBJECT_STORE to `local` or `s3`"));
        assert!(error(ObjectStoreArgs { backend: Some("s3".into()), ..both.clone() })
            .contains("COLLAB_OBJECT_STORE=s3, but COLLAB_OBJECT_STORE_LOCAL_DIR is set"));
        assert!(error(ObjectStoreArgs { backend: Some("LOCAL".into()), ..both })
            .contains("COLLAB_OBJECT_STORE=local, but COLLAB_S3_ENDPOINT is set"));
        assert!(error(ObjectStoreArgs { backend: Some("gcs".into()), ..Default::default() })
            .contains("must be `local` or `s3`"));
    }

    #[test]
    fn choosing_s3_alone_uses_aws_and_the_environments_credentials() {
        let settings = s3(ObjectStoreArgs { backend: Some("s3".into()), ..Default::default() });
        assert_eq!(settings.endpoint, None);
        assert_eq!(settings.credentials, None);
        assert_eq!(settings.bucket_endpoint().unwrap(), None);
    }

    #[test]
    fn addressing_accepts_path_or_virtual_only() {
        let settings = s3(ObjectStoreArgs { s3_addressing: Some("VIRTUAL".into()), ..keys() });
        assert_eq!(settings.addressing, S3Addressing::VirtualHosted);
        let message = error(ObjectStoreArgs { s3_addressing: Some("dns".into()), ..keys() });
        assert!(message.contains("COLLAB_S3_ADDRESSING must be `path` or `virtual`"), "{message}");
    }

    #[test]
    fn virtual_hosted_puts_the_bucket_into_the_endpoint_host() {
        let virtual_at = |endpoint: &str, bucket: &str| {
            s3(ObjectStoreArgs {
                s3_endpoint: Some(endpoint.into()),
                s3_bucket: Some(bucket.into()),
                s3_addressing: Some("virtual".into()),
                ..keys()
            })
            .bucket_endpoint()
            .unwrap()
            .unwrap()
        };
        assert_eq!(
            virtual_at("https://tos-s3-cn-shanghai.ivolces.com", "team-files"),
            "https://team-files.tos-s3-cn-shanghai.ivolces.com"
        );
        assert_eq!(
            virtual_at("https://team-files.tos-s3-cn-shanghai.ivolces.com/", "team-files"),
            "https://team-files.tos-s3-cn-shanghai.ivolces.com"
        );
        assert_eq!(
            virtual_at("http://minio.internal:9000", "team.files"),
            "http://team.files.minio.internal:9000"
        );
    }

    #[test]
    fn virtual_hosted_refuses_endpoints_and_buckets_it_cannot_address() {
        let attempt = |endpoint: Option<&str>, bucket: &str| {
            error(ObjectStoreArgs {
                backend: Some("s3".into()),
                s3_endpoint: endpoint.map(str::to_owned),
                s3_bucket: Some(bucket.into()),
                s3_addressing: Some("virtual".into()),
                ..Default::default()
            })
        };
        assert!(attempt(Some("http://127.0.0.1:9000"), "team").contains("is an IP address"));
        assert!(attempt(Some("https://store.example.com/s3"), "team").contains("has a path"));
        assert!(attempt(Some("https://store.example.com"), "team.files").contains("breaks TLS"));
        assert!(attempt(None, "team.files").contains("breaks TLS"));
        assert!(attempt(Some("https://store.example.com"), "Team_Files").contains("cannot be used with virtual-hosted"));
        // Path-style keeps the endpoint's path and allows any bucket the store accepts.
        let settings = s3(ObjectStoreArgs {
            s3_endpoint: Some("https://store.example.com/s3/".into()),
            s3_bucket: Some("Team_Files".into()),
            ..keys()
        });
        assert_eq!(settings.bucket_endpoint().unwrap().as_deref(), Some("https://store.example.com/s3"));
    }

    #[test]
    fn endpoints_must_be_plain_http_urls() {
        let attempt = |endpoint: &str| {
            error(ObjectStoreArgs { s3_endpoint: Some(endpoint.into()), ..keys() })
        };
        assert!(attempt("ftp://store.example.com").contains("must use http or https"));
        assert!(attempt("https://user:pass@store.example.com").contains("must not carry credentials"));
        assert!(attempt("https://store.example.com/?x=1").contains("query or fragment"));
        assert!(attempt("store.example.com").contains("is not a URL"));
    }

    #[test]
    fn prefixes_are_normalized_and_validated() {
        let settings = s3(ObjectStoreArgs { s3_prefix: Some("/cognia/collab/".into()), ..keys() });
        assert_eq!(settings.prefix.unwrap().as_ref(), "cognia/collab");
        assert!(error(ObjectStoreArgs { s3_prefix: Some("//".into()), ..keys() }).contains("names no directory"));
        assert!(error(ObjectStoreArgs { s3_prefix: Some("a//b".into()), ..keys() }).contains("not a valid key prefix"));
        assert!(error(ObjectStoreArgs { s3_prefix: Some("a/../b".into()), ..keys() }).contains("not a valid key prefix"));
    }

    #[test]
    fn credentials_never_reach_debug_output_or_the_description() {
        let settings = ObjectStoreSettings::resolve(ObjectStoreArgs {
            s3_endpoint: Some("https://store.example.com".into()),
            s3_session_token: Some("session-token-value".into()),
            s3_prefix: Some("collab".into()),
            ..keys()
        })
        .unwrap();
        let debug = format!("{settings:?}");
        assert!(!debug.contains(TEST_SECRET), "{debug}");
        assert!(!debug.contains("session-token-value"), "{debug}");
        assert!(debug.contains("<redacted>"), "{debug}");
        let description = settings.describe();
        assert_eq!(
            description,
            "S3 bucket cognia-collab at https://store.example.com (path addressing, prefix collab, static keys)"
        );
    }

    #[tokio::test]
    async fn built_stores_address_the_bucket_the_way_they_were_told() {
        // The server installs this at startup; the S3 client needs it to exist.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let url_for = |args: ObjectStoreArgs| async move {
            s3(args)
                .build()
                .unwrap()
                .signed_url(object_store::signer::Method::PUT, &Path::from("a/b.bin"), std::time::Duration::from_secs(60))
                .await
                .unwrap()
        };
        let virtual_hosted = url_for(ObjectStoreArgs {
            s3_endpoint: Some("https://tos-s3-cn-shanghai.ivolces.com".into()),
            s3_bucket: Some("team-files".into()),
            s3_region: Some("cn-shanghai".into()),
            s3_addressing: Some("virtual".into()),
            ..keys()
        })
        .await;
        assert_eq!(virtual_hosted.host_str(), Some("team-files.tos-s3-cn-shanghai.ivolces.com"));
        assert_eq!(virtual_hosted.path(), "/a/b.bin");

        let path_style = url_for(ObjectStoreArgs {
            s3_endpoint: Some("http://minio:9000".into()),
            s3_bucket: Some("team-files".into()),
            ..keys()
        })
        .await;
        assert_eq!(path_style.host_str(), Some("minio"));
        assert_eq!(path_style.port(), Some(9000));
        assert_eq!(path_style.path(), "/team-files/a/b.bin");

        let aws = url_for(ObjectStoreArgs {
            s3_bucket: Some("team-files".into()),
            s3_region: Some("eu-west-1".into()),
            s3_addressing: Some("virtual".into()),
            ..keys()
        })
        .await;
        assert_eq!(aws.host_str(), Some("team-files.s3.eu-west-1.amazonaws.com"));
    }

    #[tokio::test]
    async fn a_prefix_puts_every_key_under_it() {
        let raw: Arc<dyn ObjectStore> = Arc::new(InMemory::new());
        let prefixed = with_prefix(Arc::clone(&raw), Some(&Path::from("cognia/collab")));
        prefixed
            .put(&Path::from("org/ws/obj"), PutPayload::from_static(b"bytes"))
            .await
            .unwrap();
        let stored = raw.get(&Path::from("cognia/collab/org/ws/obj")).await.unwrap();
        assert_eq!(stored.bytes().await.unwrap().as_ref(), b"bytes");
        let unprefixed = with_prefix(Arc::clone(&raw), None);
        assert!(unprefixed.get(&Path::from("cognia/collab/org/ws/obj")).await.is_ok());
    }
}
