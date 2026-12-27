//! The forwarding half: an HTTP/1 server in front of the daemon's Unix socket.
//!
//! Each request is classified and checked by the proxy's role
//! ([`crate::policy`] for the sandbox pool, [`crate::compose`] for the
//! host-updates agent, [`crate::desktop`] for member desktops); a refusal
//! answers 403 with Docker's own error shape (`{"message": …}`) and never
//! reaches the daemon. A request that names a container, exec, volume or
//! network is forwarded only after the daemon confirms the target belongs to
//! the role. A compose-service create is
//! forwarded only once the daemon has shown the container it replaces and
//! the new one is no wider. `attach` and `exec start` hijack the connection
//! (`Upgrade: tcp` → 101): the proxy upgrades both sides and pipes them.

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full, Limited};
use hyper::body::Incoming;
use hyper::http::request::Parts;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{header, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::UnixStream;
use tokio::sync::Semaphore;

use crate::config::DEFAULT_MAX_CONCURRENT;

use crate::compose::{self, ComposeOwnership, ComposeRoute, ComposeServicePolicy, ServiceOp};
use crate::desktop::{self, DesktopPolicy, DesktopRoute};
use crate::policy::{
    check_container_create, check_exec_create, check_snapshot_commit, check_snapshot_remove,
    check_volume_create, classify, force_label_filters, scoped_list_query, snapshot_image_id,
    snapshot_tag, Ownership, PoolPolicy, Route, Verb,
};
use crate::Role;

pub type ProxyBody = BoxBody<Bytes, hyper::Error>;

/// The largest request body forwarded. Every body either role sends is a
/// small JSON document; image builds and archive uploads are refused by route.
pub const MAX_REQUEST_BODY: usize = 4 * 1024 * 1024;

/// What the daemon says about a target.
#[derive(Debug, PartialEq, Eq)]
enum Owner {
    Ours,
    NotOurs,
    /// The daemon has no such thing: forwarding answers its own 404, which
    /// callers rely on for idempotent removal.
    Missing,
}

/// A request once its role has classified it.
enum Routed {
    Pool(Route),
    Compose(ComposeRoute),
    Desktop(DesktopRoute),
}

/// The query to forward with, or the answer that ends the request.
type Admission = Result<Option<String>, Box<Response<ProxyBody>>>;

#[derive(Clone)]
pub struct Proxy {
    role: Arc<Role>,
    upstream: Arc<PathBuf>,
    concurrency: Arc<Semaphore>,
}

fn full(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

fn empty() -> ProxyBody {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

/// Docker's error shape, so a client prints the reason.
fn refusal(status: StatusCode, message: impl Into<String>) -> Response<ProxyBody> {
    let message = message.into();
    let body = serde_json::json!({ "message": message }).to_string();
    let mut response = Response::new(full(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    response
}

fn forbidden(parts: &Parts, reason: impl Into<String>) -> Response<ProxyBody> {
    let reason = reason.into();
    tracing::warn!(method = %parts.method, path = %parts.uri.path(), %reason, "refused");
    refusal(StatusCode::FORBIDDEN, reason)
}

// Docker decodes struct fields case-insensitively. Only canonical spellings of
// the fields inspected by either role are admissible. Map keys (labels, network
// names, sysctls, etc.) are user data rather than struct fields.
fn check_docker_keys(value: &Value) -> Result<(), String> {
    const FIELDS: &[&str] = &[
        "HostConfig",
        "Labels",
        "Image",
        "User",
        "Tmpfs",
        "Volumes",
        "LogConfig",
        "Driver",
        "DriverOpts",
        "Name",
        "Container",
        "NetworkingConfig",
        "EndpointsConfig",
        "Privileged",
        "PublishAllPorts",
        "Binds",
        "Mounts",
        "Devices",
        "DeviceRequests",
        "DeviceCgroupRules",
        "VolumesFrom",
        "Links",
        "GroupAdd",
        "Sysctls",
        "PortBindings",
        "CgroupParent",
        "MaskedPaths",
        "ReadonlyPaths",
        "ReadonlyRootfs",
        "PidMode",
        "IpcMode",
        "UTSMode",
        "UsernsMode",
        "CgroupnsMode",
        "NetworkMode",
        "Runtime",
        "CapAdd",
        "CapDrop",
        "SecurityOpt",
        "Memory",
        "NanoCpus",
        "PidsLimit",
        "HostIp",
        "HostPort",
        "Type",
        "Source",
        "Target",
        "ReadOnly",
        "BindOptions",
        "Propagation",
        "VolumeOptions",
        "Subpath",
        "DriverConfig",
    ];
    match value {
        Value::Array(items) => items.iter().try_for_each(check_docker_keys),
        Value::Object(fields) => {
            for (key, child) in fields {
                if !key.is_ascii()
                    || FIELDS
                        .iter()
                        .any(|&field| key != field && key.eq_ignore_ascii_case(field))
                {
                    return Err(format!("noncanonical Docker field name: {key}"));
                }
                match key.as_str() {
                    "Labels" | "Sysctls" | "Tmpfs" | "Volumes" | "ExposedPorts" | "StorageOpt"
                    | "Annotations" | "EndpointsConfig" => {}
                    "PortBindings" => {
                        if let Some(ports) = child.as_object() {
                            ports.values().try_for_each(check_docker_keys)?;
                        }
                    }
                    _ => check_docker_keys(child)?,
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn parse_body(bytes: &mut Bytes, empty_is: Value) -> Result<Value, String> {
    if bytes.is_empty() {
        return Ok(empty_is);
    }
    let body: Value =
        serde_json::from_slice(bytes).map_err(|e| format!("the request body is not JSON: {e}"))?;
    check_docker_keys(&body)?;
    // Forward exactly the object inspected by policy. In particular, duplicate
    // JSON keys must not be merged a second time by the daemon's Go decoder.
    *bytes = Bytes::from(serde_json::to_vec(&body).map_err(|e| e.to_string())?);
    Ok(body)
}

/// The socket's peer UID alone cannot select a member or authorize a mount.
/// Claim by atomic rename before checking the Host-created digest, including
/// every label, mount, argument and resource setting. The ticket expires in
/// 60 seconds and is never valid for a retry or a modified body.
fn consume_mount_ticket(root: &std::path::Path, mut body: Value) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let id = body["Labels"]["cognia.mount-ticket"].as_str()
        .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("mount ticket required")?;
    let source = root.join(format!("mount-{id}"));
    let claim = root.join(format!("claimed-{}", uuid::Uuid::new_v4()));
    std::fs::rename(source, &claim).map_err(|_| "mount ticket unavailable")?;
    let result = (|| {
        let metadata = std::fs::symlink_metadata(&claim).map_err(|_| "mount ticket unavailable")?;
        if !metadata.is_file() || metadata.len() != 64 ||
            !metadata.modified().ok().and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age < std::time::Duration::from_secs(60)) {
            return Err("invalid or expired mount ticket".to_string());
        }
        let expected = std::fs::read_to_string(&claim).map_err(|_| "mount ticket unavailable")?;
        body.sort_all_objects();
        if expected != hex::encode(Sha256::digest(body.to_string().as_bytes())) {
            return Err("mount ticket mismatch".to_string());
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(claim);
    result
}

fn snapshot_image_authorized(policy: &PoolPolicy, id: &str, info: &Value) -> bool {
    let tags = info.get("RepoTags").and_then(Value::as_array);
    let same_id = !snapshot_image_id(id) || info.get("Id").and_then(Value::as_str) == Some(id);
    same_id
        && tags.is_some_and(|tags| {
            !tags.is_empty()
                && tags
                    .iter()
                    .all(|tag| tag.as_str().is_some_and(|tag| snapshot_tag(policy, tag)))
        })
}

fn snapshot_container_stopped(policy: &PoolPolicy, info: &Value) -> bool {
    policy.owns(info.pointer("/Config/Labels").and_then(Value::as_object))
        && info.pointer("/State/Running").and_then(Value::as_bool) == Some(false)
        && info.pointer("/State/Paused").and_then(Value::as_bool) != Some(true)
}

impl Proxy {
    pub fn new(role: Role, upstream: PathBuf) -> Self {
        Self::with_max_concurrent(role, upstream, DEFAULT_MAX_CONCURRENT)
    }

    pub fn with_max_concurrent(role: Role, upstream: PathBuf, max_concurrent: usize) -> Self {
        Self {
            role: Arc::new(role),
            upstream: Arc::new(upstream),
            concurrency: Arc::new(Semaphore::new(max_concurrent.max(1))),
        }
    }

    async fn send(&self, request: Request<Full<Bytes>>) -> Result<Response<Incoming>, String> {
        let stream = UnixStream::connect(self.upstream.as_ref())
            .await
            .map_err(|e| {
                format!(
                    "cannot reach the Docker daemon at {}: {e}",
                    self.upstream.display()
                )
            })?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| format!("Docker daemon handshake failed: {e}"))?;
        tokio::spawn(async move {
            if let Err(error) = connection.with_upgrades().await {
                tracing::debug!(%error, "upstream connection ended");
            }
        });
        sender
            .send_request(request)
            .await
            .map_err(|e| format!("Docker daemon request failed: {e}"))
    }

    /// `GET path` on the daemon: `None` on 404, the JSON otherwise.
    async fn lookup(&self, path: &str) -> Result<Option<Value>, String> {
        let request = Request::builder()
            .method(Method::GET)
            .uri(path)
            .header(header::HOST, "docker")
            .body(Full::new(Bytes::new()))
            .map_err(|e| e.to_string())?;
        let response = self.send(request).await?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let bytes = response
            .into_body()
            .collect()
            .await
            .map_err(|e| format!("reading {path}: {e}"))?
            .to_bytes();
        if !status.is_success() {
            return Err(format!("{path} answered {status}"));
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| format!("{path} is not JSON: {e}"))
    }

    /// The daemon's verdict on a container's labels.
    async fn container_labels(
        &self,
        id: &str,
        owns: impl Fn(Option<&serde_json::Map<String, Value>>) -> bool,
    ) -> Result<Owner, String> {
        Ok(
            match self.lookup(&format!("/containers/{id}/json")).await? {
                None => Owner::Missing,
                Some(inspect) => {
                    let labels = inspect.pointer("/Config/Labels").and_then(Value::as_object);
                    if owns(labels) {
                        Owner::Ours
                    } else {
                        Owner::NotOurs
                    }
                }
            },
        )
    }

    /// The container an exec runs in, judged by `owns`.
    async fn exec_owner(
        &self,
        id: &str,
        owns: impl Fn(Option<&serde_json::Map<String, Value>>) -> bool,
    ) -> Result<Owner, String> {
        match self.lookup(&format!("/exec/{id}/json")).await? {
            None => Ok(Owner::Missing),
            Some(exec) => match exec.get("ContainerID").and_then(Value::as_str) {
                Some(container) => match self.container_labels(container, owns).await? {
                    // An exec whose container is gone belongs to no one.
                    Owner::Missing => Ok(Owner::NotOurs),
                    owner => Ok(owner),
                },
                None => Ok(Owner::NotOurs),
            },
        }
    }

    async fn pool_owner(
        &self,
        policy: &PoolPolicy,
        ownership: &Ownership,
    ) -> Result<Owner, String> {
        let owns = |labels: Option<&serde_json::Map<String, Value>>| policy.owns(labels);
        match ownership {
            Ownership::None => Ok(Owner::Ours),
            Ownership::Container(id) => self.container_labels(id, owns).await,
            Ownership::Exec(id) => self.exec_owner(id, owns).await,
            Ownership::Volume(name) => Ok(match self.lookup(&format!("/volumes/{name}")).await? {
                None => Owner::Missing,
                Some(volume) => {
                    if policy.owns(volume.get("Labels").and_then(Value::as_object)) {
                        Owner::Ours
                    } else {
                        Owner::NotOurs
                    }
                }
            }),
        }
    }

    async fn compose_owner(
        &self,
        policy: &ComposeServicePolicy,
        ownership: &ComposeOwnership,
    ) -> Result<Owner, String> {
        let owns = |labels: Option<&serde_json::Map<String, Value>>| policy.owns_container(labels);
        match ownership {
            ComposeOwnership::None => Ok(Owner::Ours),
            ComposeOwnership::Container(id) => self.container_labels(id, owns).await,
            ComposeOwnership::Exec(id) => self.exec_owner(id, owns).await,
            ComposeOwnership::Network(id) => {
                Ok(match self.lookup(&format!("/networks/{id}")).await? {
                    None => Owner::Missing,
                    Some(network) => {
                        if policy.owns_network(network.get("Labels").and_then(Value::as_object)) {
                            Owner::Ours
                        } else {
                            Owner::NotOurs
                        }
                    }
                })
            }
        }
    }

    /// Every container of the service a create may replace, as `docker
    /// inspect` shows it.
    async fn replaced_containers(
        &self,
        policy: &ComposeServicePolicy,
    ) -> Result<Vec<Value>, String> {
        let query = force_label_filters(&policy.service_filter(), Some("all=1"))?;
        let listed = self
            .lookup(&format!("/containers/json?{query}"))
            .await?
            .unwrap_or(Value::Null);
        let mut replaced = Vec::new();
        for summary in listed.as_array().into_iter().flatten() {
            let Some(id) = summary.get("Id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(inspect) = self.lookup(&format!("/containers/{id}/json")).await? {
                if policy
                    .owns_container(inspect.pointer("/Config/Labels").and_then(Value::as_object))
                {
                    replaced.push(inspect);
                }
            }
        }
        Ok(replaced)
    }

    /// The sandbox pool's checks (ADR-0224).
    async fn admit_pool(
        &self,
        policy: &PoolPolicy,
        route: &Route,
        parts: &Parts,
        bytes: &mut Bytes,
    ) -> Admission {
        let checked =
            match route {
                Route::ContainerCreate => parse_body(bytes, Value::Null).and_then(|body| {
                    check_container_create(policy, &body)?;
                    if policy.multi_tenant && crate::policy::workspace_mount(policy, &body).is_some() {
                        consume_mount_ticket(std::path::Path::new("/run/cognia-docker-proxy"), body)?;
                    }
                    Ok(())
                }),
                Route::ExecCreate { .. } => parse_body(bytes, serde_json::json!({})).and_then(|body| {
                    if policy.multi_tenant && !body["User"].is_null() && body["User"] != "10001:10001" {
                        return Err("organization exec cannot change identity".into());
                    }
                    check_exec_create(&body)
                }),
                Route::SnapshotCommit if policy.multi_tenant => Err("snapshot quota unavailable".into()),
                Route::SnapshotCommit => parse_body(bytes, serde_json::json!({}))
                    .and_then(|body| check_snapshot_commit(policy, parts.uri.query(), &body))
                    .map(|_| ()),
                Route::SnapshotImage { id, remove: true } => {
                    check_snapshot_remove(parts.uri.query(), id)
                }
                Route::ImagePull => crate::policy::check_pool_pull(parts.uri.query()),
                Route::VolumeCreate => parse_body(bytes, Value::Null)
                    .and_then(|body| check_volume_create(policy, &body)),
                _ => Ok(()),
            };
        if let Err(reason) = checked {
            return Err(Box::new(forbidden(parts, reason)));
        }

        match route {
            Route::SnapshotCommit => {
                let body = parse_body(bytes, serde_json::json!({})).expect("validated commit body");
                let id = check_snapshot_commit(policy, parts.uri.query(), &body)
                    .expect("validated commit query");
                match self.lookup(&format!("/containers/{id}/json")).await {
                    Ok(Some(info)) if snapshot_container_stopped(policy, &info) => {}
                    Ok(_) => {
                        return Err(Box::new(refusal(
                            StatusCode::FORBIDDEN,
                            "snapshot requires a stopped container of this deployment",
                        )))
                    }
                    Err(error) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, error))),
                }
            }
            Route::SnapshotImage { id, .. } => {
                if !snapshot_image_id(id) && !snapshot_tag(policy, id) {
                    return Err(Box::new(refusal(
                        StatusCode::FORBIDDEN,
                        "snapshot image is outside this deployment",
                    )));
                }
                match self.lookup(&format!("/images/{id}/json")).await {
                    Ok(None) => {}
                    Ok(Some(info)) => {
                        if !snapshot_image_authorized(policy, id, &info) {
                            return Err(Box::new(refusal(
                                StatusCode::FORBIDDEN,
                                "snapshot image has no exclusive deployment commit provenance",
                            )));
                        }
                    }
                    Err(error) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, error))),
                }
            }
            _ => {}
        }

        match self.pool_owner(policy, &route.ownership()).await {
            Ok(Owner::Ours | Owner::Missing) => {}
            Ok(Owner::NotOurs) => {
                return Err(Box::new(forbidden(
                    parts,
                    "the target is not a Cognia container or volume of this deployment",
                )));
            }
            Err(reason) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, reason))),
        }

        match route {
            Route::ContainerList | Route::VolumeList => {
                match scoped_list_query(policy, parts.uri.query()) {
                    Ok(query) => Ok(Some(query)),
                    Err(reason) => Err(Box::new(refusal(StatusCode::BAD_REQUEST, reason))),
                }
            }
            _ => Ok(parts.uri.query().map(str::to_string)),
        }
    }

    /// The host-updates agent's checks (ADR-0265 §1).
    async fn admit_compose(
        &self,
        policy: &ComposeServicePolicy,
        route: &ComposeRoute,
        parts: &Parts,
        bytes: &mut Bytes,
    ) -> Admission {
        let body = match route {
            ComposeRoute::ContainerCreate => parse_body(bytes, Value::Null),
            ComposeRoute::ExecCreate { .. } | ComposeRoute::NetworkAttach { .. } => {
                parse_body(bytes, serde_json::json!({}))
            }
            _ => Ok(Value::Null),
        };
        let checked = body.and_then(|body| {
            match route {
                ComposeRoute::ContainerCreate => compose::check_container_create(policy, &body)?,
                ComposeRoute::ExecCreate { .. } => check_exec_create(&body)?,
                ComposeRoute::ImagePull => compose::check_image_pull(parts.uri.query())?,
                ComposeRoute::Container {
                    op: ServiceOp::Rename,
                    ..
                } => compose::check_rename(parts.uri.query())?,
                ComposeRoute::NetworkAttach { .. } => {
                    compose::network_attach_container(&body)?;
                }
                _ => {}
            }
            Ok(body)
        });
        let body = match checked {
            Ok(body) => body,
            Err(reason) => return Err(Box::new(forbidden(parts, reason))),
        };

        match self.compose_owner(policy, &route.ownership()).await {
            Ok(Owner::Ours | Owner::Missing) => {}
            Ok(Owner::NotOurs) => {
                return Err(Box::new(forbidden(
                    parts,
                    format!(
                        "the target is not the {} service's container or a network of Compose project {}",
                        policy.service, policy.project
                    ),
                )));
            }
            Err(reason) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, reason))),
        }

        match route {
            ComposeRoute::NetworkAttach { .. } => {
                let container =
                    compose::network_attach_container(&body).expect("validated attach body");
                let owns =
                    |labels: Option<&serde_json::Map<String, Value>>| policy.owns_container(labels);
                match self.container_labels(&container, owns).await {
                    Ok(Owner::Ours) => {}
                    Ok(_) => {
                        return Err(Box::new(forbidden(
                            parts,
                            format!(
                                "only a container of the {} service may be attached",
                                policy.service
                            ),
                        )))
                    }
                    Err(reason) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, reason))),
                }
            }
            ComposeRoute::ContainerCreate => {
                let replaced = match self.replaced_containers(policy).await {
                    Ok(replaced) => replaced,
                    Err(reason) => return Err(Box::new(refusal(StatusCode::BAD_GATEWAY, reason))),
                };
                if replaced.is_empty() {
                    return Err(Box::new(forbidden(
                        parts,
                        format!(
                            "there is no {} container to compare a new one with; start the stack with Docker itself first",
                            policy.service
                        ),
                    )));
                }
                // Every container of the service was either started by the
                // operator or admitted here against an earlier one, so being
                // within any of them keeps the operator's envelope.
                let mut reasons = Vec::new();
                let within_one = replaced
                    .iter()
                    .any(|old| match compose::no_wider(&body, old) {
                        Ok(()) => true,
                        Err(reason) => {
                            reasons.push(reason);
                            false
                        }
                    });
                if !within_one {
                    return Err(Box::new(forbidden(
                        parts,
                        format!(
                            "the new {} container would be wider than the one it replaces: {}",
                            policy.service,
                            reasons.join("; ")
                        ),
                    )));
                }
            }
            _ => {}
        }

        match route {
            ComposeRoute::ProjectList => {
                match force_label_filters(&policy.project_filter(), parts.uri.query()) {
                    Ok(query) => Ok(Some(query)),
                    Err(reason) => Err(Box::new(refusal(StatusCode::BAD_REQUEST, reason))),
                }
            }
            _ => Ok(parts.uri.query().map(str::to_string)),
        }
    }

    /// A desktop's network as the daemon has it, when it is this
    /// deployment's. `Ok(None)` when there is none of that name.
    async fn desktop_network(
        &self,
        policy: &DesktopPolicy,
        name: &str,
    ) -> Result<Option<Value>, (StatusCode, String)> {
        let desktop = policy
            .network_desktop(name)
            .map_err(|reason| (StatusCode::FORBIDDEN, reason))?;
        let network = self
            .lookup(&format!("/networks/{name}"))
            .await
            .map_err(|reason| (StatusCode::BAD_GATEWAY, reason))?;
        match network {
            Some(network)
                if policy
                    .shape
                    .owned(network.get("Labels").and_then(Value::as_object))
                    != Some(desktop) =>
            {
                Err((
                    StatusCode::FORBIDDEN,
                    "the network is not a member desktop of this deployment".into(),
                ))
            }
            network => Ok(network),
        }
    }

    /// Member desktops' checks (ADR-0276).
    async fn admit_desktop(
        &self,
        policy: &DesktopPolicy,
        route: &DesktopRoute,
        parts: &Parts,
        bytes: &mut Bytes,
    ) -> Admission {
        match self.check_desktop(policy, route, parts, bytes).await {
            Ok(()) if *route == DesktopRoute::List => {
                force_label_filters(&policy.list_filter(), parts.uri.query())
                    .map(Some)
                    .map_err(|reason| Box::new(refusal(StatusCode::BAD_REQUEST, reason)))
            }
            Ok(()) => Ok(parts.uri.query().map(str::to_string)),
            Err((StatusCode::FORBIDDEN, reason)) => Err(Box::new(forbidden(parts, reason))),
            Err((status, reason)) => Err(Box::new(refusal(status, reason))),
        }
    }

    async fn check_desktop(
        &self,
        policy: &DesktopPolicy,
        route: &DesktopRoute,
        parts: &Parts,
        bytes: &mut Bytes,
    ) -> Result<(), (StatusCode, String)> {
        let refused = |reason: String| (StatusCode::FORBIDDEN, reason);
        let unavailable = |reason: String| (StatusCode::BAD_GATEWAY, reason);
        match route {
            DesktopRoute::Daemon | DesktopRoute::List => Ok(()),
            DesktopRoute::ImageInspect { image } => policy.check_image(image).map_err(refused),
            DesktopRoute::ImagePull => policy.check_pull(parts.uri.query()).map_err(refused),
            DesktopRoute::NetworkCreate => parse_body(bytes, Value::Null)
                .and_then(|body| policy.check_network_create(&body))
                .map_err(refused),
            DesktopRoute::NetworkInspect { name } | DesktopRoute::NetworkRemove { name } => {
                self.desktop_network(policy, name).await.map(|_| ())
            }
            DesktopRoute::ContainerCreate => {
                let request = parse_body(bytes, Value::Null)
                    .and_then(|body| policy.check_container_create(parts.uri.query(), &body))
                    .map_err(refused)?;
                // The address was only checked against the range. It has to lie
                // in the network this proxy admitted for the same desktop.
                let name = policy.shape.name(&request.desktop);
                let network = self.desktop_network(policy, &name).await?;
                if network.and_then(|network| policy.shape.subnet_in(&network))
                    == Some(request.subnet)
                {
                    Ok(())
                } else {
                    Err(refused(
                        "the desktop's network is missing or has another subnet".into(),
                    ))
                }
            }
            DesktopRoute::Container { id, .. } => {
                let owns = |labels: Option<&serde_json::Map<String, Value>>| {
                    policy.shape.owned(labels).is_some()
                };
                match self.container_labels(id, owns).await.map_err(unavailable)? {
                    Owner::Ours | Owner::Missing => Ok(()),
                    Owner::NotOurs => Err(refused(
                        "the container is not a member desktop of this deployment".into(),
                    )),
                }
            }
            DesktopRoute::Connect { name } | DesktopRoute::Disconnect { name } => {
                let body = parse_body(bytes, Value::Null).map_err(refused)?;
                let Some(network) = self.desktop_network(policy, name).await? else {
                    // The daemon's own 404.
                    return Ok(());
                };
                let container = compose::network_attach_container(&body).map_err(refused)?;
                let expected = match route {
                    DesktopRoute::Connect { .. } => policy
                        .shape
                        .subnet_in(&network)
                        .map(|subnet| policy.shape.gateway_connect_body(&container, subnet)),
                    _ => Some(policy.shape.gateway_disconnect_body(&container)),
                };
                if expected != Some(body) {
                    return Err(refused(
                        "the gateway joins a desktop's network only at its own address".into(),
                    ));
                }
                let gateway = |labels: Option<&serde_json::Map<String, Value>>| {
                    policy.gateway.owns_container(labels)
                };
                if container.contains(['/', '?', '%', '#'])
                    || self
                        .container_labels(&container, gateway)
                        .await
                        .map_err(unavailable)?
                        != Owner::Ours
                {
                    return Err(refused(
                        "only the desktop gateway may join a desktop's network".into(),
                    ));
                }
                Ok(())
            }
        }
    }

    /// Answer one client request.
    pub async fn handle(&self, mut request: Request<Incoming>) -> Response<ProxyBody> {
        let Ok(_permit) = self.concurrency.try_acquire() else {
            return refusal(
                StatusCode::TOO_MANY_REQUESTS,
                "Docker proxy concurrency limit reached",
            );
        };
        let verb = Verb::parse(request.method().as_str());
        let path = request.uri().path().to_string();
        let routed = match self.role.as_ref() {
            Role::Pool(_) => classify(verb, &path).map(Routed::Pool),
            Role::ComposeService(_) => compose::classify(verb, &path).map(Routed::Compose),
            Role::Desktop(_) => desktop::classify(verb, &path).map(Routed::Desktop),
        };
        let routed = match routed {
            Ok(routed) => routed,
            Err(reason) => {
                tracing::warn!(method = %request.method(), %path, "refused");
                return refusal(StatusCode::FORBIDDEN, reason);
            }
        };
        let wants_upgrade = request.headers().contains_key(header::UPGRADE);
        let client_upgrade = wants_upgrade.then(|| hyper::upgrade::on(&mut request));
        let (parts, body) = request.into_parts();
        let mut bytes = match Limited::new(body, MAX_REQUEST_BODY).collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(error) => {
                return refusal(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    format!("the request body could not be read: {error}"),
                )
            }
        };

        let admission = match (self.role.as_ref(), &routed) {
            (Role::Pool(policy), Routed::Pool(route)) => {
                self.admit_pool(policy, route, &parts, &mut bytes).await
            }
            (Role::ComposeService(policy), Routed::Compose(route)) => {
                self.admit_compose(policy, route, &parts, &mut bytes).await
            }
            (Role::Desktop(policy), Routed::Desktop(route)) => {
                self.admit_desktop(policy, route, &parts, &mut bytes).await
            }
            _ => unreachable!("a request is classified by the proxy's own role"),
        };
        match admission {
            Ok(query) => {
                self.forward(parts, &path, query, bytes, client_upgrade)
                    .await
            }
            Err(answer) => *answer,
        }
    }

    /// Send an admitted request to the daemon and relay its answer, piping a
    /// hijacked stream both ways.
    async fn forward(
        &self,
        parts: Parts,
        path: &str,
        query: Option<String>,
        bytes: Bytes,
        client_upgrade: Option<hyper::upgrade::OnUpgrade>,
    ) -> Response<ProxyBody> {
        let uri = match query {
            Some(query) if !query.is_empty() => format!("{path}?{query}"),
            _ => path.to_string(),
        };

        let mut upstream = Request::builder().method(parts.method.clone()).uri(uri);
        for (name, value) in parts.headers.iter() {
            if name == header::HOST
                || name == header::CONTENT_LENGTH
                || name == header::TRANSFER_ENCODING
            {
                continue;
            }
            upstream = upstream.header(name, value);
        }
        upstream = upstream.header(header::HOST, "docker");
        if !bytes.is_empty() {
            upstream = upstream.header(header::CONTENT_LENGTH, bytes.len());
        }
        let upstream = match upstream.body(Full::new(bytes)) {
            Ok(request) => request,
            Err(error) => return refusal(StatusCode::BAD_REQUEST, error.to_string()),
        };

        let mut response = match self.send(upstream).await {
            Ok(response) => response,
            Err(reason) => return refusal(StatusCode::BAD_GATEWAY, reason),
        };

        if response.status() == StatusCode::SWITCHING_PROTOCOLS {
            let Some(client_upgrade) = client_upgrade else {
                return refusal(
                    StatusCode::BAD_GATEWAY,
                    "the daemon switched protocols on a request that did not ask to",
                );
            };
            let daemon_upgrade = hyper::upgrade::on(&mut response);
            tokio::spawn(async move {
                let (client, daemon) = match tokio::try_join!(client_upgrade, daemon_upgrade) {
                    Ok(pair) => pair,
                    Err(error) => {
                        tracing::debug!(%error, "upgrade failed");
                        return;
                    }
                };
                let mut client = TokioIo::new(client);
                let mut daemon = TokioIo::new(daemon);
                if let Err(error) = tokio::io::copy_bidirectional(&mut client, &mut daemon).await {
                    tracing::debug!(%error, "hijacked stream ended");
                }
            });
            let (parts, _) = response.into_parts();
            return Response::from_parts(parts, empty());
        }

        response.map(|body| body.boxed())
    }

    /// Serve one client connection until it closes.
    pub async fn serve_connection<I>(&self, io: I) -> Result<(), hyper::Error>
    where
        I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let proxy = self.clone();
        let service = service_fn(move |request| {
            let proxy = proxy.clone();
            async move { Ok::<_, Infallible>(proxy.handle(request).await) }
        });
        http1::Builder::new()
            .serve_connection(TokioIo::new(io), service)
            .with_upgrades()
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixListener;

    type Seen = Arc<Mutex<Vec<(String, String, String)>>>;

    fn ours() -> Value {
        serde_json::json!({ "cognia.owner": "cognia-external-agent", "cognia.deployment": "dep1" })
    }

    /// A stand-in daemon: records what reaches it and answers the lookups.
    async fn fake_daemon(request: Request<Incoming>, seen: Seen) -> Response<ProxyBody> {
        let mut request = request;
        let method = request.method().to_string();
        let path_and_query = request
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_default();
        let path = request.uri().path().to_string();
        if request.headers().contains_key(header::UPGRADE) {
            let upgrade = hyper::upgrade::on(&mut request);
            seen.lock()
                .unwrap()
                .push((method, path_and_query, String::new()));
            tokio::spawn(async move {
                if let Ok(upgraded) = upgrade.await {
                    let mut io = TokioIo::new(upgraded);
                    let mut buf = [0u8; 64];
                    if let Ok(n) = io.read(&mut buf).await {
                        let _ = io.write_all(&buf[..n]).await;
                    }
                }
            });
            return Response::builder()
                .status(StatusCode::SWITCHING_PROTOCOLS)
                .header(header::CONNECTION, "Upgrade")
                .header(header::UPGRADE, "tcp")
                .body(empty())
                .unwrap();
        }
        let body = request.into_body().collect().await.unwrap().to_bytes();
        seen.lock().unwrap().push((
            method.clone(),
            path_and_query,
            String::from_utf8_lossy(&body).into_owned(),
        ));
        let json = |value: Value| Response::new(full(value.to_string()));
        match (method.as_str(), path.as_str()) {
            ("GET", "/containers/mine/json") => {
                json(serde_json::json!({ "Config": { "Labels": ours() } }))
            }
            ("GET", "/containers/foreign/json") => {
                json(serde_json::json!({ "Config": { "Labels": { "app": "db" } } }))
            }
            ("GET", "/exec/e-mine/json") => json(serde_json::json!({ "ContainerID": "mine" })),
            ("GET", "/exec/e-foreign/json") => {
                json(serde_json::json!({ "ContainerID": "foreign" }))
            }
            // The desktop role: desktop `d…` with its network, and one whose
            // network somebody else made.
            ("GET", "/containers/desk/json") => json(serde_json::json!({
                "Config": { "Labels": desktop_policy().shape.labels(&"d".repeat(32)) }
            })),
            ("GET", "/containers/gateway/json") => json(serde_json::json!({
                "Config": { "Labels": {
                    "com.docker.compose.project": "dep1",
                    "com.docker.compose.service": "desktop-gateway"
                } }
            })),
            ("GET", p) if p == format!("/networks/{}", desktop_name('d')) => {
                let shape = desktop_policy().shape;
                json(shape.network_body(&"d".repeat(32), shape.subnet(1).unwrap()))
            }
            ("GET", p) if p == format!("/networks/{}", desktop_name('f')) => {
                json(serde_json::json!({ "Labels": {} }))
            }
            ("GET", p) if p.starts_with("/networks/cognia-dep1-desktop-") => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(full(r#"{"message":"No such network"}"#))
                .unwrap(),
            ("GET", "/volumes/vol-mine") => json(serde_json::json!({ "Labels": ours() })),
            // The compose-service role's project: `svc-old` is the running
            // server, `svc-run` a one-off, `caddy-1` another service.
            ("GET", "/containers/json") => {
                json(serde_json::json!([{ "Id": "svc-old" }, { "Id": "svc-run" }]))
            }
            ("GET", "/containers/svc-old/json") => json(compose_server_inspect()),
            ("GET", "/containers/svc-run/json") => json(serde_json::json!({
                "Config": { "Labels": {
                    "com.docker.compose.project": "cognia",
                    "com.docker.compose.service": "cognia-server",
                    "com.docker.compose.oneoff": "True"
                } },
                "HostConfig": { "Privileged": true }
            })),
            ("GET", "/containers/caddy-1/json") => json(serde_json::json!({
                "Config": { "Labels": {
                    "com.docker.compose.project": "cognia",
                    "com.docker.compose.service": "caddy"
                } }
            })),
            ("GET", "/exec/e-svc/json") => json(serde_json::json!({ "ContainerID": "svc-old" })),
            ("GET", "/exec/e-caddy/json") => json(serde_json::json!({ "ContainerID": "caddy-1" })),
            ("GET", "/networks/cognia_default") => json(serde_json::json!({
                "Labels": { "com.docker.compose.project": "cognia" }
            })),
            ("GET", "/networks/bridge") => json(serde_json::json!({ "Labels": {} })),
            ("GET", "/volumes/vol-foreign") => json(serde_json::json!({ "Labels": {} })),
            ("GET", p) if p.ends_with("/json") && p.starts_with("/containers/gone") => {
                Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(full(r#"{"message":"No such container"}"#))
                    .unwrap()
            }
            _ => json(serde_json::json!({ "ok": true })),
        }
    }

    const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn compose_labels() -> Value {
        serde_json::json!({
            "com.docker.compose.project": "cognia",
            "com.docker.compose.service": "cognia-server",
            "com.docker.compose.oneoff": "False"
        })
    }

    /// `docker inspect` of the running server.
    fn compose_server_inspect() -> Value {
        serde_json::json!({
            "Id": "svc-old",
            "Config": { "Labels": compose_labels() },
            "HostConfig": {
                "NetworkMode": "cognia_default",
                "PortBindings": { "27890/tcp": [{ "HostIp": "", "HostPort": "27890" }] },
                "ReadonlyRootfs": true,
                "SecurityOpt": ["no-new-privileges:true"],
                "CapDrop": ["ALL"]
            },
            "Mounts": [
                { "Type": "volume", "Name": "cognia_data", "Destination": "/data", "RW": true }
            ]
        })
    }

    /// What `docker compose up` sends to recreate it.
    fn compose_server_create() -> Value {
        serde_json::json!({
            "Image": format!("ghcr.io/cognia-labs/cognia-server@{DIGEST}"),
            "Labels": compose_labels(),
            "HostConfig": {
                "Mounts": [{ "Type": "volume", "Source": "cognia_data", "Target": "/data" }],
                "NetworkMode": "cognia_default",
                "PortBindings": { "27890/tcp": [{ "HostIp": "", "HostPort": "27890" }] },
                "ReadonlyRootfs": true,
                "SecurityOpt": ["no-new-privileges:true"],
                "CapDrop": ["ALL"]
            }
        })
    }

    fn desktop_policy() -> DesktopPolicy {
        DesktopPolicy {
            shape: cognia_host_service::member_desktop::DesktopShape {
                deployment: "dep1".into(),
                image: format!("ghcr.io/acme/desktop@{DIGEST}"),
                volumes_dir: "/v".into(),
                range: ("10.213.0.0".parse().unwrap(), 16),
                cpu_millis: 2000,
                memory_mib: 2048,
                pids: 512,
            },
            gateway: ComposeServicePolicy::new("dep1", "desktop-gateway"),
        }
    }

    fn desktop_name(digit: char) -> String {
        desktop_policy().shape.name(&digit.to_string().repeat(32))
    }

    async fn desktop_harness() -> Harness {
        harness_for(Role::Desktop(desktop_policy())).await
    }

    async fn compose_harness() -> Harness {
        harness_for(Role::ComposeService(ComposeServicePolicy::new(
            "cognia",
            "cognia-server",
        )))
        .await
    }

    struct Harness {
        _dir: tempfile::TempDir,
        proxy_socket: PathBuf,
        seen: Seen,
    }

    async fn harness() -> Harness {
        harness_for(Role::Pool(PoolPolicy::new("dep1", "dep1_workspaces"))).await
    }

    async fn harness_for(role: Role) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let daemon_socket = dir.path().join("docker.sock");
        let proxy_socket = dir.path().join("proxy.sock");
        let seen: Seen = Arc::default();

        let daemon = UnixListener::bind(&daemon_socket).unwrap();
        let daemon_seen = seen.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = daemon.accept().await {
                let seen = daemon_seen.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |request| {
                        let seen = seen.clone();
                        async move { Ok::<_, Infallible>(fake_daemon(request, seen).await) }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
        });

        let proxy = Proxy::new(role, daemon_socket);
        let listener = UnixListener::bind(&proxy_socket).unwrap();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    let _ = proxy.serve_connection(stream).await;
                });
            }
        });
        Harness {
            _dir: dir,
            proxy_socket,
            seen,
        }
    }

    async fn call(
        h: &Harness,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let stream = UnixStream::connect(&h.proxy_socket).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        tokio::spawn(connection);
        let bytes = body.map(|b| Bytes::from(b.to_string())).unwrap_or_default();
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "docker")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Full::new(bytes))
            .unwrap();
        let response = sender.send_request(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    fn forwarded(h: &Harness, method: &str, path_prefix: &str) -> bool {
        h.seen
            .lock()
            .unwrap()
            .iter()
            .any(|(m, p, _)| m == method && p.starts_with(path_prefix))
    }

    #[tokio::test]
    async fn a_desktop_is_created_only_on_the_network_made_for_it() {
        use cognia_host_service::member_desktop::DesktopRequest;
        let h = desktop_harness().await;
        let shape = desktop_policy().shape;
        let create = async |digit: char, index: u32| {
            let request = DesktopRequest {
                desktop: digit.to_string().repeat(32),
                subnet: shape.subnet(index).unwrap(),
                token: "e".repeat(64),
            };
            let uri = format!("/containers/create?name={}", desktop_name(digit));
            call(&h, "POST", &uri, Some(shape.container_body(&request)))
                .await
                .0
        };
        // Another subnet, a network somebody else made, no network at all.
        for (digit, index) in [('d', 2), ('f', 1), ('a', 1)] {
            assert_eq!(
                create(digit, index).await,
                StatusCode::FORBIDDEN,
                "{digit} {index}"
            );
        }
        assert!(!forwarded(&h, "POST", "/containers/create"));
        assert_eq!(create('d', 1).await, StatusCode::OK);
        assert!(forwarded(&h, "POST", "/containers/create"));

        let mut network = shape.network_body(&"a".repeat(32), shape.subnet(4).unwrap());
        assert_eq!(
            call(&h, "POST", "/networks/create", Some(network.clone()))
                .await
                .0,
            StatusCode::OK
        );
        network["Options"] = serde_json::json!({});
        assert_eq!(
            call(&h, "POST", "/networks/create", Some(network)).await.0,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn only_the_gateway_joins_a_desktops_network_at_its_own_address() {
        let h = desktop_harness().await;
        let shape = desktop_policy().shape;
        let own = shape.subnet(1).unwrap();
        let connect = async |digit: char, body: Value| {
            let uri = format!("/networks/{}/connect", desktop_name(digit));
            call(&h, "POST", &uri, Some(body)).await.0
        };
        let mut aliased = shape.gateway_connect_body("gateway", own);
        aliased["EndpointConfig"]["Aliases"] = serde_json::json!(["x"]);
        for (digit, body) in [
            ('d', shape.gateway_connect_body("caddy-1", own)),
            ('d', shape.gateway_connect_body("desk", own)),
            ('d', shape.gateway_connect_body("gateway/json?x=", own)),
            (
                'd',
                shape.gateway_connect_body("gateway", shape.subnet(2).unwrap()),
            ),
            ('d', aliased),
            ('f', shape.gateway_connect_body("gateway", own)),
        ] {
            assert_eq!(
                connect(digit, body.clone()).await,
                StatusCode::FORBIDDEN,
                "{body}"
            );
        }
        assert!(!forwarded(&h, "POST", "/networks/"));
        let body = shape.gateway_connect_body("gateway", own);
        assert_eq!(connect('d', body).await, StatusCode::OK);
        let uri = format!("/networks/{}/disconnect", desktop_name('d'));
        for (container, status) in [
            ("caddy-1", StatusCode::FORBIDDEN),
            ("gateway", StatusCode::OK),
        ] {
            let body = shape.gateway_disconnect_body(container);
            assert_eq!(call(&h, "POST", &uri, Some(body)).await.0, status);
        }
        for uri in [
            "/networks/bridge".to_string(),
            format!("/networks/{}", desktop_name('f')),
        ] {
            assert_eq!(
                call(&h, "DELETE", &uri, None).await.0,
                StatusCode::FORBIDDEN
            );
        }
        assert!(!forwarded(&h, "DELETE", "/networks/"));
    }

    #[tokio::test]
    async fn the_desktop_role_drives_desktops_and_nothing_else() {
        let h = desktop_harness().await;
        for op in ["start", "pause", "unpause", "stop"] {
            let (status, _) = call(&h, "POST", &format!("/containers/desk/{op}"), None).await;
            assert_eq!(status, StatusCode::OK, "{op}");
        }
        // The pool's containers, and everybody else's.
        for id in ["mine", "foreign", "gateway"] {
            let (status, _) = call(&h, "POST", &format!("/containers/{id}/pause"), None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{id}");
        }
        let (status, _) = call(&h, "POST", "/containers/desk/exec", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        call(&h, "GET", "/containers/json?all=1", None).await;
        let seen = h.seen.lock().unwrap().clone();
        let list = seen
            .iter()
            .find(|(_, path, _)| path.starts_with("/containers/json"))
            .unwrap();
        assert!(list.1.contains("cognia-member-desktop") && list.1.contains("all=1"));
    }

    #[tokio::test]
    async fn the_pool_role_cannot_touch_a_desktop() {
        let h = harness().await;
        for (method, uri) in [
            ("POST", "/containers/desk/start"),
            ("DELETE", "/containers/desk"),
        ] {
            assert_eq!(call(&h, method, uri, None).await.0, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn a_mount_ticket_is_single_use_and_bound_to_the_exact_docker_request() {
        use sha2::{Digest, Sha256};
        let root = tempfile::tempdir().unwrap();
        let id = "a".repeat(32);
        let mut body = serde_json::json!({"Labels":{"cognia.mount-ticket":id}, "User":"10001:10001"});
        body.sort_all_objects();
        let file = root.path().join(format!("mount-{id}"));
        let digest = hex::encode(Sha256::digest(body.to_string().as_bytes()));
        std::fs::write(&file, &digest).unwrap();
        assert_eq!(consume_mount_ticket(root.path(), body.clone()), Ok(()));
        assert!(consume_mount_ticket(root.path(), body.clone()).is_err());
        std::fs::write(&file, &digest).unwrap();
        let mut tampered = body.clone();
        tampered["User"] = serde_json::json!("0");
        assert!(consume_mount_ticket(root.path(), tampered).is_err());
        assert!(consume_mount_ticket(root.path(), body.clone()).is_err());
        std::fs::write(&file, &digest).unwrap();
        std::fs::File::open(&file).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
        assert!(consume_mount_ticket(root.path(), body).is_err());
    }

    #[test]
    fn require_canonical_docker_field_names() {
        for body in [
            r#"{"hostConfig":{}}"#,
            r#"{"HostConfig":{"mounts":[]}}"#,
            r#"{"driverOpts":null}"#,
        ] {
            assert!(parse_body(&mut Bytes::from_static(body.as_bytes()), Value::Null).is_err());
        }
    }

    #[test]
    fn forwards_only_the_inspected_representation() {
        let mut bytes = Bytes::from_static(br#"{"HostConfig":{"Memory":123},"HostConfig":{}}"#);
        let inspected = parse_body(&mut bytes, Value::Null).unwrap();
        assert_eq!(bytes.as_ref(), inspected.to_string().as_bytes());
        assert_eq!(bytes.as_ref(), br#"{"HostConfig":{}}"#);
    }

    #[tokio::test]
    async fn pool_allows_only_non_snapshot_image_pulls() {
        let h = harness().await;
        for query in [
            "fromSrc=-",
            "repo=other",
            "fromImage=docker.io/library/cognia-snapshot-example",
        ] {
            let path = format!("/images/create?{query}");
            assert_eq!(call(&h, "POST", &path, None).await.0, StatusCode::FORBIDDEN);
        }
        assert_eq!(
            call(&h, "POST", "/images/create?fromImage=example&tag=v1", None)
                .await
                .0,
            StatusCode::OK
        );
    }

    fn create_body(labels: Value, mounts: Value) -> Value {
        serde_json::json!({
            "Image": "img@sha256:abc",
            "Labels": labels,
            "HostConfig": { "Mounts": mounts, "NetworkMode": "none", "CapDrop": ["ALL"] }
        })
    }

    #[test]
    fn snapshot_provenance_uses_immutable_id_and_exclusive_tags_never_image_labels() {
        let policy = PoolPolicy::new("dep1", "dep1_workspaces");
        let image = format!("sha256:{}", "a".repeat(64));
        let tag = format!(
            "{}:{}",
            crate::policy::snapshot_repository(&policy),
            uuid::Uuid::new_v4()
        );
        let valid = serde_json::json!({ "Id": image, "RepoTags": [tag] });
        assert!(snapshot_image_authorized(&policy, &image, &valid));
        assert!(snapshot_image_authorized(&policy, &tag, &valid));
        let mut mismatch = valid.clone();
        mismatch["Id"] = serde_json::json!(format!("sha256:{}", "b".repeat(64)));
        assert!(!snapshot_image_authorized(&policy, &image, &mismatch));
        for tags in [
            serde_json::json!([]),
            serde_json::json!(["foreign:latest"]),
            serde_json::json!([tag, "another-deployment:latest"]),
        ] {
            let forged = serde_json::json!({ "Id": image, "RepoTags": tags, "Config": { "Labels": ours() } });
            assert!(!snapshot_image_authorized(&policy, &image, &forged));
        }
        assert!(!snapshot_image_authorized(
            &PoolPolicy::new("other", "v"),
            &image,
            &valid
        ));
    }

    #[test]
    fn snapshot_commit_needs_explicit_stopped_state_and_own_container() {
        let policy = PoolPolicy::new("dep1", "dep1_workspaces");
        let mut info = serde_json::json!({ "Config": { "Labels": ours() }, "State": { "Running": false, "Paused": false } });
        assert!(snapshot_container_stopped(&policy, &info));
        info["State"]["Running"] = serde_json::json!(true);
        assert!(!snapshot_container_stopped(&policy, &info));
        info["State"]["Running"] = serde_json::json!(false);
        info["State"]["Paused"] = serde_json::json!(true);
        assert!(!snapshot_container_stopped(&policy, &info));
        info["State"] = serde_json::json!({});
        assert!(!snapshot_container_stopped(&policy, &info));
        info["State"] = serde_json::json!({"Running": false});
        assert!(!snapshot_container_stopped(
            &PoolPolicy::new("other", "v"),
            &info
        ));
    }

    #[tokio::test]
    async fn forwards_daemon_facts_and_refuses_unknown_routes_without_reaching_the_daemon() {
        let h = harness().await;
        let (status, _) = call(&h, "GET", "/v1.53/_ping", None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, body) = call(&h, "POST", "/v1.53/build", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body["message"].as_str().unwrap().contains("does not allow"));
        assert!(!forwarded(&h, "POST", "/v1.53/build"));
    }

    #[tokio::test]
    async fn checks_a_create_body_before_the_daemon_sees_it() {
        let h = harness().await;
        let ok = create_body(
            ours(),
            serde_json::json!([{ "Type": "volume", "Source": "dep1_workspaces", "Target": "/workspace" }]),
        );
        let (status, _) = call(
            &h,
            "POST",
            "/v1.53/containers/create?name=cognia-agent-a",
            Some(ok),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(forwarded(
            &h,
            "POST",
            "/v1.53/containers/create?name=cognia-agent-a"
        ));

        let escape = create_body(
            ours(),
            serde_json::json!([{ "Type": "bind", "Source": "/", "Target": "/host" }]),
        );
        let (status, body) = call(
            &h,
            "POST",
            "/v1.53/containers/create?name=evil",
            Some(escape),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body["message"].as_str().unwrap().contains("bind mount"));
        assert!(!forwarded(&h, "POST", "/v1.53/containers/create?name=evil"));
    }

    #[tokio::test]
    async fn acts_only_on_this_deployments_containers() {
        let h = harness().await;
        let (status, _) = call(&h, "POST", "/v1.53/containers/mine/start", None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(forwarded(&h, "POST", "/v1.53/containers/mine/start"));

        let (status, _) = call(&h, "POST", "/v1.53/containers/foreign/stop", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(!forwarded(&h, "POST", "/v1.53/containers/foreign/stop"));

        // A container that is gone gets the daemon's own 404 (idempotent removal).
        let (status, _) = call(&h, "DELETE", "/v1.53/containers/gone?force=true", None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(forwarded(&h, "DELETE", "/v1.53/containers/gone"));
    }

    #[tokio::test]
    async fn execs_only_into_this_deployments_containers() {
        let h = harness().await;
        let (status, _) = call(
            &h,
            "POST",
            "/v1.53/containers/mine/exec",
            Some(serde_json::json!({ "Cmd": ["true"] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.53/containers/mine/exec",
            Some(serde_json::json!({ "Cmd": ["sh"], "Privileged": true })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.53/containers/foreign/exec",
            Some(serde_json::json!({ "Cmd": ["sh"] })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&h, "GET", "/v1.53/exec/e-foreign/json", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&h, "GET", "/v1.53/exec/e-mine/json", None).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn removes_only_this_deployments_volumes_and_scopes_lists() {
        let h = harness().await;
        let (status, _) = call(&h, "DELETE", "/v1.53/volumes/vol-mine", None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(&h, "DELETE", "/v1.53/volumes/vol-foreign", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = call(&h, "GET", "/v1.53/containers/json?all=true", None).await;
        assert_eq!(status, StatusCode::OK);
        let seen = h.seen.lock().unwrap().clone();
        let (_, listed, _) = seen
            .iter()
            .find(|(m, p, _)| m == "GET" && p.starts_with("/v1.53/containers/json"))
            .expect("list forwarded");
        let filters = url::form_urlencoded::parse(listed.split_once('?').unwrap().1.as_bytes())
            .find(|(k, _)| k == "filters")
            .map(|(_, v)| v.into_owned())
            .expect("filters added");
        assert!(filters.contains("cognia.deployment=dep1"), "{filters}");
    }

    #[tokio::test]
    async fn pipes_a_hijacked_exec_stream_both_ways() {
        let h = harness().await;
        let stream = UnixStream::connect(&h.proxy_socket).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        tokio::spawn(connection.with_upgrades());
        let request = Request::builder()
            .method("POST")
            .uri("/v1.53/exec/e-mine/start")
            .header(header::HOST, "docker")
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "tcp")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(r#"{"Detach":false,"Tty":false}"#)))
            .unwrap();
        let response = sender.send_request(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
        let upgraded = hyper::upgrade::on(response).await.unwrap();
        let mut io = TokioIo::new(upgraded);
        io.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        io.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"ping");

        // An exec into a foreign container never gets its stream.
        let stream = UnixStream::connect(&h.proxy_socket).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        tokio::spawn(connection.with_upgrades());
        let request = Request::builder()
            .method("POST")
            .uri("/v1.53/exec/e-foreign/start")
            .header(header::HOST, "docker")
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "tcp")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let response = sender.send_request(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_compose_role_recreates_only_its_service() {
        let h = compose_harness().await;
        // The recreate Compose runs: create under a temporary name, stop and
        // remove the old container, rename the new one, start it.
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/containers/create?name=svc-old_cognia-cognia-server-1",
            Some(compose_server_create()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        for (method, uri) in [
            ("POST", "/v1.47/containers/svc-old/stop?t=300"),
            ("DELETE", "/v1.47/containers/svc-old?force=1"),
            (
                "POST",
                "/v1.47/containers/svc-old/rename?name=cognia-cognia-server-1",
            ),
            ("POST", "/v1.47/containers/svc-old/start"),
            ("GET", "/v1.47/containers/svc-old/json"),
        ] {
            let (status, _) = call(&h, method, uri, None).await;
            assert_eq!(status, StatusCode::OK, "{method} {uri}");
            assert!(forwarded(&h, method, uri.split('?').next().unwrap()));
        }
        // Another service of the project, and a one-off of this one, are not its.
        for (method, uri) in [
            ("POST", "/v1.47/containers/caddy-1/stop"),
            ("POST", "/v1.47/containers/caddy-1/rename?name=x"),
            ("DELETE", "/v1.47/containers/svc-run"),
            ("POST", "/v1.47/containers/foreign/start"),
        ] {
            let (status, _) = call(&h, method, uri, None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}");
            assert!(!forwarded(&h, method, uri.split('?').next().unwrap()));
        }
        // The pool's routes are not this role's.
        let (status, _) = call(&h, "POST", "/v1.47/containers/svc-old/kill", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/volumes/create",
            Some(serde_json::json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn a_compose_create_is_no_wider_than_the_container_it_replaces() {
        let h = compose_harness().await;
        let mut widened = compose_server_create();
        widened["HostConfig"]["Binds"] =
            serde_json::json!(["/var/run/docker.sock:/var/run/docker.sock"]);
        let (status, body) = call(
            &h,
            "POST",
            "/v1.47/containers/create?name=wide",
            Some(widened),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(
            body["message"].as_str().unwrap().contains("wider"),
            "{body}"
        );
        assert!(!forwarded(&h, "POST", "/v1.47/containers/create?name=wide"));

        // The privileged one-off does not widen the envelope.
        let mut privileged = compose_server_create();
        privileged["HostConfig"]["Privileged"] = serde_json::json!(true);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/containers/create?name=priv",
            Some(privileged),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let mut tagged = compose_server_create();
        tagged["Image"] = serde_json::json!("ghcr.io/cognia-labs/cognia-server:latest");
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/containers/create?name=tag",
            Some(tagged),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // The comparison looked the service's containers up, scoped to it.
        let seen = h.seen.lock().unwrap().clone();
        let (_, listed, _) = seen
            .iter()
            .find(|(m, p, _)| m == "GET" && p.starts_with("/containers/json"))
            .expect("the replaced container was looked up");
        assert!(
            listed.contains("com.docker.compose.service%3Dcognia-server"),
            "{listed}"
        );
    }

    #[tokio::test]
    async fn the_compose_role_pulls_by_digest_and_scopes_lists_to_the_project() {
        let h = compose_harness().await;
        let hex = &DIGEST["sha256:".len()..];
        let (status, _) = call(
            &h,
            "POST",
            &format!("/v1.47/images/create?fromImage=ghcr.io%2Fcognia-labs%2Fcognia-server&tag=sha256%3A{hex}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/images/create?fromImage=ghcr.io%2Fcognia-labs%2Fcognia-server&tag=latest",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&h, "POST", "/v1.47/images/create?fromSrc=-&repo=x", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        for list in [
            "/v1.47/containers/json?all=1",
            "/v1.47/networks",
            "/v1.47/volumes",
        ] {
            let (status, _) = call(&h, "GET", list, None).await;
            assert_eq!(status, StatusCode::OK, "{list}");
        }
        let seen = h.seen.lock().unwrap().clone();
        for prefix in [
            "/v1.47/containers/json",
            "/v1.47/networks",
            "/v1.47/volumes",
        ] {
            let (_, listed, _) = seen
                .iter()
                .find(|(m, p, _)| m == "GET" && p.starts_with(prefix))
                .expect("list forwarded");
            assert!(
                listed.contains("com.docker.compose.project%3Dcognia"),
                "{listed}"
            );
        }
    }

    #[tokio::test]
    async fn the_compose_role_execs_and_attaches_only_the_service() {
        let h = compose_harness().await;
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/containers/svc-old/exec",
            Some(serde_json::json!({ "Cmd": ["curl", "-kfsS", "https://localhost:27890/readyz"] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(&h, "GET", "/v1.47/exec/e-svc/json", None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(&h, "GET", "/v1.47/exec/e-caddy/json", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/containers/svc-old/exec",
            Some(serde_json::json!({ "Cmd": ["sh"], "Privileged": true })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let attach =
            |container: &str| serde_json::json!({ "Container": container, "EndpointConfig": {} });
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/networks/cognia_default/connect",
            Some(attach("svc-old")),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/networks/bridge/connect",
            Some(attach("svc-old")),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(
            &h,
            "POST",
            "/v1.47/networks/cognia_default/connect",
            Some(attach("caddy-1")),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_pool_role_still_refuses_rename_and_networks() {
        let h = harness().await;
        for (method, uri) in [
            ("POST", "/v1.53/containers/mine/rename?name=x"),
            ("GET", "/v1.53/networks"),
            ("GET", "/v1.53/networks/cognia_default"),
            ("POST", "/v1.53/networks/cognia_default/connect"),
            ("POST", "/v1.53/networks/cognia_default/disconnect"),
        ] {
            let (status, _) = call(&h, method, uri, None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}");
            assert!(!forwarded(&h, method, uri.split('?').next().unwrap()));
        }
    }
}
