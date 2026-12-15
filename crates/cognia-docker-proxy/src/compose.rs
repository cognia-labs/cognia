//! What the proxy lets through in its `compose-service` role (ADR-0265 §1):
//! the host-updates agent recreating one Compose service of one project.
//!
//! The agent finds the server with `docker ps`, `docker container inspect`
//! and `docker image inspect`, pulls the release with `docker compose pull`,
//! recreates the service with `docker compose up -d --no-deps --no-build`, and
//! proves it with `docker exec … curl /readyz`. Compose's calls for that
//! (`docker/compose` `pkg/compose`: the observed state, `recreateContainer`'s
//! create-under-a-temporary-name, stop, remove and rename, and
//! `pullServiceImage`) are the whole allowlist:
//!
//! - `/_ping`, `/version`, `/info`;
//! - `GET /containers/json`, `/networks` and `/volumes`, always filtered to the
//!   project, whatever the caller sent;
//! - `GET /networks/{id}`, `/volumes/{name}`, `/images/json` and
//!   `/images/{name}/json`: reads;
//! - on a container of the service: inspect, start, stop, wait, rename,
//!   remove and exec;
//! - `POST /containers/create` for the service, with a digest-pinned image and
//!   nothing the container it replaces did not have ([`no_wider`]);
//! - `POST /images/create` by digest only, never an import;
//! - `POST /networks/{id}/connect` and `/disconnect` of the project's own
//!   network, for a container of the service (Compose connects a second
//!   network after the create on Engine APIs older than 1.44).
//!
//! Everything else is refused, as in the pool role. Pure, like
//! [`crate::policy`]: the proxy looks the replaced container up and hands its
//! `docker inspect` to [`no_wider`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::policy::{capability_name, Verb};

/// The labels Compose puts on every container, network and volume it creates.
pub const PROJECT_LABEL: &str = "com.docker.compose.project";
pub const SERVICE_LABEL: &str = "com.docker.compose.service";
/// `True` on a `docker compose run` container.
pub const ONE_OFF_LABEL: &str = "com.docker.compose.oneoff";

/// The one service the agent may recreate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComposeServicePolicy {
    /// The Compose project (`COGNIA_INSTANCE`).
    pub project: String,
    /// The service (`cognia-server`).
    pub service: String,
}

fn label<'a>(labels: Option<&'a Map<String, Value>>, key: &str) -> Option<&'a str> {
    labels
        .and_then(|labels| labels.get(key))
        .and_then(Value::as_str)
}

impl ComposeServicePolicy {
    pub fn new(project: impl Into<String>, service: impl Into<String>) -> Self {
        Self {
            project: project.into(),
            service: service.into(),
        }
    }

    /// A container Compose runs for the service: the project and service
    /// labels, and never a one-off `docker compose run` container.
    pub fn owns_container(&self, labels: Option<&Map<String, Value>>) -> bool {
        label(labels, PROJECT_LABEL) == Some(self.project.as_str())
            && label(labels, SERVICE_LABEL) == Some(self.service.as_str())
            && !label(labels, ONE_OFF_LABEL).is_some_and(|v| v.eq_ignore_ascii_case("true"))
    }

    /// A network Compose created for the project.
    pub fn owns_network(&self, labels: Option<&Map<String, Value>>) -> bool {
        label(labels, PROJECT_LABEL) == Some(self.project.as_str())
    }

    /// The filter every list is forced to.
    pub fn project_filter(&self) -> Vec<String> {
        vec![format!("{PROJECT_LABEL}={}", self.project)]
    }

    /// The filter that finds the containers a create replaces.
    pub fn service_filter(&self) -> Vec<String> {
        vec![
            format!("{PROJECT_LABEL}={}", self.project),
            format!("{SERVICE_LABEL}={}", self.service),
        ]
    }
}

/// What a request is, once the API version prefix is gone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComposeRoute {
    /// `/_ping`, `/version`, `/info`.
    Daemon,
    /// `GET /containers/json`, `/networks`, `/volumes`: scoped to the project.
    ProjectList,
    /// `GET /networks/{id}`, `/volumes/{name}`, `/images/json`,
    /// `/images/{name}/json`.
    Read,
    /// `POST /containers/create`: checked, then compared with what it replaces.
    ContainerCreate,
    /// An operation on one container of the service.
    Container { id: String, op: ServiceOp },
    /// `POST /containers/{id}/exec`: into a container of the service.
    ExecCreate { container: String },
    /// `/exec/{id}/start|resize|json`: the exec's container must be the service's.
    Exec { id: String },
    /// `POST /images/create`: by digest only.
    ImagePull,
    /// `POST /networks/{id}/connect|disconnect`: the project's network, the
    /// service's container (named in the body).
    NetworkAttach { network: String },
}

/// The per-container operations a recreate uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServiceOp {
    Inspect,
    Start,
    Stop,
    Wait,
    Rename,
    Remove,
}

/// What the daemon must confirm before a request is forwarded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComposeOwnership {
    None,
    /// `GET /containers/{id}/json` must show the service's labels.
    Container(String),
    /// `GET /exec/{id}/json` names a container of the service.
    Exec(String),
    /// `GET /networks/{id}` must show the project's label.
    Network(String),
}

impl ComposeRoute {
    pub fn ownership(&self) -> ComposeOwnership {
        match self {
            ComposeRoute::Container { id, .. } => ComposeOwnership::Container(id.clone()),
            ComposeRoute::ExecCreate { container } => {
                ComposeOwnership::Container(container.clone())
            }
            ComposeRoute::Exec { id } => ComposeOwnership::Exec(id.clone()),
            ComposeRoute::NetworkAttach { network } => ComposeOwnership::Network(network.clone()),
            _ => ComposeOwnership::None,
        }
    }
}

fn named(segment: &str) -> bool {
    !segment.is_empty() && !matches!(segment, "create" | "json" | "prune")
}

/// Classify a request, or say why it is refused.
pub fn classify(verb: Verb, path: &str) -> Result<ComposeRoute, String> {
    crate::policy::check_path(path)?;
    let path = crate::policy::strip_version(path);
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let refuse = || {
        Err(format!(
            "the Cognia Docker proxy (compose-service) does not allow {verb:?} {path}"
        ))
    };
    match (verb, segments.as_slice()) {
        (Verb::Get | Verb::Head, ["_ping"]) => Ok(ComposeRoute::Daemon),
        (Verb::Get, ["version"] | ["info"]) => Ok(ComposeRoute::Daemon),
        (Verb::Get, ["containers", "json"] | ["networks"] | ["volumes"]) => {
            Ok(ComposeRoute::ProjectList)
        }
        (Verb::Post, ["containers", "create"]) => Ok(ComposeRoute::ContainerCreate),
        (verb, ["containers", id, rest @ ..]) if named(id) => {
            let id = id.to_string();
            let op = match (verb, rest) {
                (Verb::Get, ["json"]) => ServiceOp::Inspect,
                (Verb::Post, ["start"]) => ServiceOp::Start,
                (Verb::Post, ["stop"]) => ServiceOp::Stop,
                (Verb::Post, ["wait"]) => ServiceOp::Wait,
                (Verb::Post, ["rename"]) => ServiceOp::Rename,
                (Verb::Delete, []) => ServiceOp::Remove,
                (Verb::Post, ["exec"]) => return Ok(ComposeRoute::ExecCreate { container: id }),
                _ => return refuse(),
            };
            Ok(ComposeRoute::Container { id, op })
        }
        (Verb::Post, ["exec", id, "start" | "resize"]) | (Verb::Get, ["exec", id, "json"])
            if !id.is_empty() =>
        {
            Ok(ComposeRoute::Exec { id: id.to_string() })
        }
        (Verb::Post, ["images", "create"]) => Ok(ComposeRoute::ImagePull),
        (Verb::Get, ["images", "json"]) => Ok(ComposeRoute::Read),
        // `GET /images/ghcr.io/x/cognia-server@sha256:…/json`: the client
        // does not escape the name's slashes.
        (Verb::Get, ["images", name @ .., "json"])
            if !name.is_empty() && name.iter().all(|part| !part.is_empty()) =>
        {
            Ok(ComposeRoute::Read)
        }
        (Verb::Get, ["networks", id]) if named(id) => Ok(ComposeRoute::Read),
        (Verb::Get, ["volumes", name]) if named(name) => Ok(ComposeRoute::Read),
        (Verb::Post, ["networks", id, "connect" | "disconnect"]) if named(id) => {
            Ok(ComposeRoute::NetworkAttach {
                network: id.to_string(),
            })
        }
        _ => refuse(),
    }
}

/// `sha256:` and 64 lowercase hex digits.
pub fn is_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// `repository@sha256:…`, the only image reference a recreate may run.
pub fn is_pinned_reference(image: &str) -> bool {
    image
        .rsplit_once('@')
        .is_some_and(|(repository, digest)| !repository.is_empty() && is_digest(digest))
}

/// `POST /images/create`: a pull of one digest, never an import (`fromSrc`)
/// and never a tag.
pub fn check_image_pull(query: Option<&str>) -> Result<(), String> {
    let mut values = BTreeMap::new();
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        if !matches!(key.as_ref(), "fromImage" | "tag" | "platform") {
            return Err(format!("image create parameter {key:?} is not allowed"));
        }
        if values
            .insert(key.into_owned(), value.into_owned())
            .is_some()
        {
            return Err("duplicate image create parameter".into());
        }
    }
    let image = values
        .get("fromImage")
        .ok_or("a pull must name fromImage")?;
    let tag = values.get("tag").map(String::as_str).unwrap_or("");
    let pinned = if tag.is_empty() {
        is_pinned_reference(image)
    } else {
        // The Docker client splits `repo@sha256:…` into fromImage=repo and
        // tag=sha256:….
        !image.is_empty() && !image.contains('@') && is_digest(tag)
    };
    if pinned {
        Ok(())
    } else {
        Err(format!(
            "only a digest pull (repository@sha256:…) is allowed, not {image:?} tag {tag:?}"
        ))
    }
}

/// `POST /containers/create`, before the comparison with what it replaces:
/// the service's labels, not a one-off, a digest-pinned image.
pub fn check_container_create(policy: &ComposeServicePolicy, body: &Value) -> Result<(), String> {
    if !body.is_object() {
        return Err("the create body must be a JSON object".into());
    }
    let labels = match body.get("Labels") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err("Labels must be an object".into()),
    };
    if !policy.owns_container(labels) {
        return Err(format!(
            "a created container must carry {PROJECT_LABEL}={} and {SERVICE_LABEL}={} and not be a one-off",
            policy.project, policy.service
        ));
    }
    let image = body.get("Image").and_then(Value::as_str).unwrap_or("");
    if !is_pinned_reference(image) {
        return Err(format!(
            "the image must be pinned by digest (repository@sha256:…), not {image:?}"
        ));
    }
    Ok(())
}

/// `POST /networks/{id}/connect|disconnect`: the container it names.
pub fn network_attach_container(body: &Value) -> Result<String, String> {
    match body.get("Container").and_then(Value::as_str) {
        Some(container) if !container.is_empty() => Ok(container.to_string()),
        _ => Err("a network attach must name its Container".into()),
    }
}

/// `POST /containers/{id}/rename`: a new name, nothing else.
pub fn check_rename(query: Option<&str>) -> Result<(), String> {
    let mut name = None;
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        if key != "name" || name.is_some() {
            return Err(format!("rename parameter {key:?} is not allowed"));
        }
        name = Some(value.into_owned());
    }
    match name {
        Some(name) if !name.is_empty() => Ok(()),
        _ => Err("a rename must name the new name".into()),
    }
}

fn host_config(value: &Value) -> Map<String, Value> {
    value
        .get("HostConfig")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn text<'a>(map: &'a Map<String, Value>, field: &str) -> &'a str {
    map.get(field).and_then(Value::as_str).unwrap_or("")
}

fn flag(map: &Map<String, Value>, field: &str) -> bool {
    map.get(field).and_then(Value::as_bool) == Some(true)
}

fn items<'a>(map: &'a Map<String, Value>, field: &str) -> Vec<&'a Value> {
    map.get(field)
        .and_then(Value::as_array)
        .map(|items| items.iter().collect())
        .unwrap_or_default()
}

fn capability_set(map: &Map<String, Value>, field: &str) -> BTreeSet<String> {
    items(map, field)
        .into_iter()
        .filter_map(Value::as_str)
        .map(capability_name)
        .collect()
}

/// `no-new-privileges`, `no-new-privileges:true` → `no-new-privileges=true`;
/// `seccomp:…` → `seccomp=…`.
fn security_opt(raw: &str) -> String {
    let normalized = raw.trim().replacen(':', "=", 1);
    let (key, value) = normalized
        .split_once('=')
        .map(|(k, v)| (k.to_ascii_lowercase(), v.to_string()))
        .unwrap_or_else(|| (normalized.to_ascii_lowercase(), String::new()));
    if key == "no-new-privileges" {
        let on = value.is_empty() || value.eq_ignore_ascii_case("true");
        return format!("no-new-privileges={on}");
    }
    format!("{key}={value}")
}

fn security_opts(map: &Map<String, Value>) -> BTreeSet<String> {
    items(map, "SecurityOpt")
        .into_iter()
        .filter_map(Value::as_str)
        .map(security_opt)
        .collect()
}

fn unspecified_ip(ip: &str) -> &str {
    match ip {
        "" | "0.0.0.0" | "::" => "",
        other => other,
    }
}

/// Published ports as `host_ip:host_port->target/protocol`.
fn port_bindings(map: &Map<String, Value>) -> Result<BTreeSet<String>, String> {
    let mut ports = BTreeSet::new();
    let Some(bindings) = map.get("PortBindings") else {
        return Ok(ports);
    };
    let bindings = match bindings {
        Value::Null => return Ok(ports),
        Value::Object(bindings) => bindings,
        _ => return Err("HostConfig.PortBindings must be an object".into()),
    };
    for (target, hosts) in bindings {
        let target = if target.contains('/') {
            target.clone()
        } else {
            format!("{target}/tcp")
        };
        for host in hosts.as_array().into_iter().flatten() {
            let ip = unspecified_ip(host.get("HostIp").and_then(Value::as_str).unwrap_or(""));
            let port = host.get("HostPort").and_then(Value::as_str).unwrap_or("");
            ports.insert(format!("{ip}:{port}->{target}"));
        }
    }
    Ok(ports)
}

/// A mount of the new container that reaches outside it (tmpfs and fresh
/// anonymous volumes do not).
#[derive(Debug, PartialEq, Eq)]
struct Reach {
    kind: String,
    source: String,
    target: String,
    read_only: bool,
    propagation: String,
    subpath: Option<String>,
}

const PROPAGATIONS: [&str; 6] = [
    "private", "rprivate", "shared", "rshared", "slave", "rslave",
];

fn propagation_or_default(raw: &str) -> String {
    if raw.is_empty() {
        "rprivate".into()
    } else {
        raw.to_ascii_lowercase()
    }
}

/// `src:dst[:opts]` (`HostConfig.Binds`).
fn bind_string(raw: &str) -> Result<Reach, String> {
    let parts: Vec<&str> = raw.split(':').collect();
    let (source, target, options) = match parts.as_slice() {
        [source, target] => (*source, *target, ""),
        [source, target, options] => (*source, *target, *options),
        _ => return Err(format!("cannot read the bind {raw:?}")),
    };
    if source.is_empty() || target.is_empty() {
        return Err(format!("cannot read the bind {raw:?}"));
    }
    let mut read_only = false;
    let mut propagation = String::new();
    for option in options.split(',').filter(|o| !o.is_empty()) {
        if option == "ro" {
            read_only = true;
        } else if PROPAGATIONS.contains(&option) {
            propagation = option.to_string();
        }
    }
    Ok(Reach {
        kind: if source.starts_with('/') {
            "bind".into()
        } else {
            "volume".into()
        },
        source: source.into(),
        target: target.into(),
        read_only,
        propagation: propagation_or_default(&propagation),
        subpath: None,
    })
}

/// The new container's binds and mounts that reach outside it.
fn new_reach(host: &Map<String, Value>) -> Result<Vec<Reach>, String> {
    let mut reach = Vec::new();
    for bind in items(host, "Binds") {
        reach.push(bind_string(
            bind.as_str().ok_or("HostConfig.Binds must hold strings")?,
        )?);
    }
    let mounts = match host.get("Mounts") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(mounts)) => mounts.iter().collect(),
        Some(_) => return Err("HostConfig.Mounts must be an array".into()),
    };
    for mount in mounts {
        let kind = mount
            .get("Type")
            .and_then(Value::as_str)
            .unwrap_or("volume")
            .to_string();
        let source = mount
            .get("Source")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if kind == "tmpfs" || (kind == "volume" && source.is_empty()) {
            continue;
        }
        let volume_options = mount.get("VolumeOptions");
        if !matches!(
            volume_options.and_then(|options| options.get("DriverConfig")),
            None | Some(Value::Null)
        ) {
            return Err("a mount may not carry a volume DriverConfig".into());
        }
        reach.push(Reach {
            kind,
            source,
            target: mount
                .get("Target")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            read_only: mount.get("ReadOnly").and_then(Value::as_bool) == Some(true),
            propagation: propagation_or_default(
                mount
                    .pointer("/BindOptions/Propagation")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            ),
            subpath: volume_options
                .and_then(|options| options.get("Subpath"))
                .and_then(Value::as_str)
                .filter(|subpath| !subpath.is_empty())
                .map(str::to_string),
        });
    }
    Ok(reach)
}

/// The replaced container's mounts, as `docker inspect` resolved them.
fn old_reach(replaced: &Value) -> Vec<Reach> {
    let requested_subpaths: BTreeMap<&str, &str> = replaced
        .pointer("/HostConfig/Mounts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|mount| {
            Some((
                mount.get("Target")?.as_str()?,
                mount.pointer("/VolumeOptions/Subpath")?.as_str()?,
            ))
        })
        .filter(|(_, subpath)| !subpath.is_empty())
        .collect();
    replaced
        .get("Mounts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|mount| {
            let kind = mount.get("Type")?.as_str()?.to_string();
            let source = if kind == "volume" {
                mount.get("Name")?.as_str()?
            } else {
                mount.get("Source")?.as_str()?
            };
            let target = mount.get("Destination")?.as_str()?;
            Some(Reach {
                kind,
                source: source.to_string(),
                target: target.to_string(),
                read_only: mount.get("RW").and_then(Value::as_bool) == Some(false),
                propagation: propagation_or_default(
                    mount
                        .get("Propagation")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                ),
                subpath: requested_subpaths.get(target).map(|s| s.to_string()),
            })
        })
        .collect()
}

fn check_reach(new: &Reach, old: &[Reach]) -> Result<(), String> {
    let describe = || format!("{} mount {} -> {}", new.kind, new.source, new.target);
    let Some(same) = old
        .iter()
        .find(|o| o.kind == new.kind && o.source == new.source && o.target == new.target)
    else {
        return Err(format!(
            "{} is not one the replaced container had",
            describe()
        ));
    };
    if same.read_only && !new.read_only {
        return Err(format!("{} would become writable", describe()));
    }
    if new.kind == "bind" && new.propagation != same.propagation {
        return Err(format!(
            "{} would change propagation from {} to {}",
            describe(),
            same.propagation,
            new.propagation
        ));
    }
    match (&same.subpath, &new.subpath) {
        (None, _) => Ok(()),
        (Some(old), Some(new_subpath)) if old == new_subpath => Ok(()),
        (Some(old), new_subpath) => Err(format!(
            "{} would mount {} instead of subpath {old}",
            describe(),
            new_subpath
                .as_deref()
                .map(|s| format!("subpath {s}"))
                .unwrap_or_else(|| "the whole volume".into())
        )),
    }
}

/// A positive limit the new container must keep, no looser.
fn limit(map: &Map<String, Value>, field: &str) -> Option<i64> {
    map.get(field)
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
}

/// Whether the create `body` grants nothing the `replaced` container (its
/// `docker inspect`) did not have: privilege, capabilities, namespaces,
/// runtime, devices, security options, mounts, published ports, sysctls and
/// resource limits, field by field. A recreate may change the image and
/// narrow any of these; it may not widen one.
pub fn no_wider(body: &Value, replaced: &Value) -> Result<(), String> {
    let new = host_config(body);
    let old = host_config(replaced);
    if let Some(networks) = body
        .pointer("/NetworkingConfig/EndpointsConfig")
        .and_then(Value::as_object)
    {
        let existing = replaced
            .pointer("/NetworkSettings/Networks")
            .and_then(Value::as_object);
        for name in networks.keys() {
            if name != text(&old, "NetworkMode")
                && !existing.is_some_and(|map| map.contains_key(name))
            {
                return Err(format!("network {name} would be added"));
            }
        }
    }

    for field in ["Privileged", "PublishAllPorts"] {
        if flag(&new, field) && !flag(&old, field) {
            return Err(format!("HostConfig.{field} would be switched on"));
        }
    }
    if flag(&old, "ReadonlyRootfs") && !flag(&new, "ReadonlyRootfs") {
        return Err("the root filesystem would become writable".into());
    }
    // An empty mode is the daemon's default, which the replaced container got
    // from the same daemon; any other value must be the one it had.
    for field in [
        "NetworkMode",
        "PidMode",
        "IpcMode",
        "UTSMode",
        "UsernsMode",
        "CgroupnsMode",
        "Runtime",
        "CgroupParent",
    ] {
        let wanted = text(&new, field);
        if !wanted.is_empty() && wanted != text(&old, field) {
            return Err(format!(
                "HostConfig.{field} would change from {:?} to {wanted:?}",
                text(&old, field)
            ));
        }
    }
    let added = capability_set(&new, "CapAdd");
    let had = capability_set(&old, "CapAdd");
    if let Some(cap) = added.difference(&had).next() {
        return Err(format!("capability {cap} would be added"));
    }
    let dropped = capability_set(&new, "CapDrop");
    if let Some(cap) = capability_set(&old, "CapDrop").difference(&dropped).next() {
        return Err(format!("capability {cap} would no longer be dropped"));
    }
    let wanted_opts = security_opts(&new);
    let had_opts = security_opts(&old);
    if let Some(opt) = had_opts.difference(&wanted_opts).next() {
        return Err(format!("security option {opt:?} would be dropped"));
    }
    if let Some(opt) = wanted_opts
        .difference(&had_opts)
        .find(|opt| *opt != "no-new-privileges=true")
    {
        return Err(format!("security option {opt:?} would be added"));
    }
    for field in [
        "Devices",
        "DeviceRequests",
        "DeviceCgroupRules",
        "VolumesFrom",
        "Links",
        "GroupAdd",
    ] {
        let had = items(&old, field);
        if let Some(extra) = items(&new, field)
            .into_iter()
            .find(|item| !had.contains(item))
        {
            return Err(format!("HostConfig.{field} would add {extra}"));
        }
    }
    // Present at all, the list replaces the daemon's default masks.
    for field in ["MaskedPaths", "ReadonlyPaths"] {
        if matches!(new.get(field), None | Some(Value::Null)) {
            continue;
        }
        let wanted = items(&new, field);
        if let Some(missing) = items(&old, field)
            .into_iter()
            .find(|item| !wanted.contains(item))
        {
            return Err(format!(
                "HostConfig.{field} would no longer cover {missing}"
            ));
        }
    }
    let had_sysctls = old.get("Sysctls").and_then(Value::as_object);
    for (key, value) in new
        .get("Sysctls")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if had_sysctls.and_then(|sysctls| sysctls.get(key)) != Some(value) {
            return Err(format!("sysctl {key} would be set"));
        }
    }
    let had_ports = port_bindings(&old)?;
    if let Some(port) = port_bindings(&new)?.difference(&had_ports).next() {
        return Err(format!("port {port} would be published"));
    }
    let had_reach = old_reach(replaced);
    for reach in new_reach(&new)? {
        check_reach(&reach, &had_reach)?;
    }
    for field in ["Memory", "NanoCpus", "PidsLimit"] {
        if let Some(had) = limit(&old, field) {
            match limit(&new, field) {
                Some(wanted) if wanted <= had => {}
                wanted => {
                    return Err(format!(
                        "HostConfig.{field} would loosen from {had} to {}",
                        wanted
                            .map(|w| w.to_string())
                            .unwrap_or_else(|| "unlimited".into())
                    ))
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn policy() -> ComposeServicePolicy {
        ComposeServicePolicy::new("cognia", "cognia-server")
    }

    fn service_labels() -> Value {
        json!({
            "com.docker.compose.project": "cognia",
            "com.docker.compose.service": "cognia-server",
            "com.docker.compose.oneoff": "False",
            "com.docker.compose.container-number": "1"
        })
    }

    /// What Compose sends to recreate the production server
    /// (`docker-compose.yml` + `docker-compose.t2.yml` +
    /// `compose.production.yaml` + `compose.host-updates.yaml`).
    fn server_create() -> Value {
        json!({
            "Image": format!("ghcr.io/cognia-labs/cognia-server@{DIGEST}"),
            "Labels": service_labels(),
            "Env": ["COGNIA_DATA_DIR=/data"],
            "HostConfig": {
                "Binds": ["/srv/cognia/secrets:/run/cognia-secrets:ro"],
                "Mounts": [
                    { "Type": "volume", "Source": "cognia_data", "Target": "/data",
                      "VolumeOptions": {} },
                    { "Type": "volume", "Source": "cognia_workspaces", "Target": "/workspaces",
                      "VolumeOptions": {} },
                    { "Type": "volume", "Source": "cognia_runtime_secrets",
                      "Target": "/runtime-secrets", "ReadOnly": true, "VolumeOptions": {} },
                    { "Type": "volume", "Source": "cognia_host_updates_socket",
                      "Target": "/run/cognia-host-updates", "VolumeOptions": {} }
                ],
                "Tmpfs": { "/tmp": "size=1g,nosuid,nodev" },
                "NetworkMode": "cognia_default",
                "PortBindings": { "27890/tcp": [{ "HostIp": "", "HostPort": "27890" }] },
                "ReadonlyRootfs": true,
                "SecurityOpt": ["no-new-privileges:true"],
                "CapDrop": ["ALL"],
                "PidsLimit": 1024,
                "NanoCpus": 4000000000_i64,
                "Memory": 8589934592_i64,
                "RestartPolicy": { "Name": "unless-stopped" }
            },
            "NetworkingConfig": { "EndpointsConfig": { "cognia_default": { "Aliases": ["cognia-server"] } } }
        })
    }

    /// `docker inspect` of the container that create replaces.
    fn replaced() -> Value {
        json!({
            "Id": "old",
            "Config": { "Labels": service_labels(), "Image": format!("ghcr.io/cognia-labs/cognia-server@{DIGEST}") },
            "HostConfig": {
                "Binds": ["/srv/cognia/secrets:/run/cognia-secrets:ro"],
                "Mounts": [
                    { "Type": "volume", "Source": "cognia_data", "Target": "/data" }
                ],
                "NetworkMode": "cognia_default",
                "PortBindings": { "27890/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "27890" }] },
                "ReadonlyRootfs": true,
                "SecurityOpt": ["no-new-privileges:true"],
                "CapAdd": null,
                "CapDrop": ["ALL"],
                "PidsLimit": 1024,
                "NanoCpus": 4000000000_i64,
                "Memory": 8589934592_i64,
                "IpcMode": "private",
                "PidMode": "",
                "CgroupnsMode": "private",
                "Runtime": "runc",
                "MaskedPaths": ["/proc/kcore", "/proc/keys"],
                "ReadonlyPaths": ["/proc/bus", "/proc/sys"]
            },
            "Mounts": [
                { "Type": "bind", "Source": "/srv/cognia/secrets", "Destination": "/run/cognia-secrets",
                  "RW": false, "Propagation": "rprivate" },
                { "Type": "volume", "Name": "cognia_data", "Source": "/var/lib/docker/volumes/cognia_data/_data",
                  "Destination": "/data", "RW": true, "Propagation": "" },
                { "Type": "volume", "Name": "cognia_workspaces", "Destination": "/workspaces", "RW": true },
                { "Type": "volume", "Name": "cognia_runtime_secrets", "Destination": "/runtime-secrets", "RW": false },
                { "Type": "volume", "Name": "cognia_host_updates_socket",
                  "Destination": "/run/cognia-host-updates", "RW": true }
            ]
        })
    }

    fn with_host(field: &str, value: Value) -> Value {
        let mut body = server_create();
        body["HostConfig"][field] = value;
        body
    }

    #[test]
    fn classifies_what_a_recreate_uses_and_refuses_the_rest() {
        let allowed = [
            (Verb::Head, "/_ping", ComposeRoute::Daemon),
            (Verb::Get, "/v1.47/info", ComposeRoute::Daemon),
            (
                Verb::Get,
                "/v1.47/containers/json",
                ComposeRoute::ProjectList,
            ),
            (Verb::Get, "/v1.47/networks", ComposeRoute::ProjectList),
            (Verb::Get, "/v1.47/volumes", ComposeRoute::ProjectList),
            (
                Verb::Get,
                "/v1.47/networks/cognia_default",
                ComposeRoute::Read,
            ),
            (Verb::Get, "/v1.47/volumes/cognia_data", ComposeRoute::Read),
            (Verb::Get, "/v1.47/images/json", ComposeRoute::Read),
            (
                Verb::Get,
                "/v1.47/images/ghcr.io/cognia-labs/cognia-server@sha256:abc/json",
                ComposeRoute::Read,
            ),
            (Verb::Get, "/images/sha256:abc/json", ComposeRoute::Read),
            (
                Verb::Post,
                "/v1.47/containers/create",
                ComposeRoute::ContainerCreate,
            ),
            (Verb::Post, "/v1.47/images/create", ComposeRoute::ImagePull),
            (
                Verb::Post,
                "/v1.47/containers/c1/rename",
                ComposeRoute::Container {
                    id: "c1".into(),
                    op: ServiceOp::Rename,
                },
            ),
            (
                Verb::Post,
                "/containers/c1/wait",
                ComposeRoute::Container {
                    id: "c1".into(),
                    op: ServiceOp::Wait,
                },
            ),
            (
                Verb::Delete,
                "/containers/c1",
                ComposeRoute::Container {
                    id: "c1".into(),
                    op: ServiceOp::Remove,
                },
            ),
            (
                Verb::Post,
                "/containers/c1/exec",
                ComposeRoute::ExecCreate {
                    container: "c1".into(),
                },
            ),
            (
                Verb::Post,
                "/exec/e1/start",
                ComposeRoute::Exec { id: "e1".into() },
            ),
            (
                Verb::Get,
                "/exec/e1/json",
                ComposeRoute::Exec { id: "e1".into() },
            ),
            (
                Verb::Post,
                "/v1.47/networks/cognia_default/connect",
                ComposeRoute::NetworkAttach {
                    network: "cognia_default".into(),
                },
            ),
            (
                Verb::Post,
                "/networks/n1/disconnect",
                ComposeRoute::NetworkAttach {
                    network: "n1".into(),
                },
            ),
        ];
        for (verb, path, route) in allowed {
            assert_eq!(classify(verb, path), Ok(route), "{verb:?} {path}");
        }
        let refused = [
            (Verb::Get, "/images/../json"),
            (Verb::Get, "/images/%2E/json"),
            (Verb::Post, "/build"),
            (Verb::Post, "/commit"),
            (Verb::Post, "/containers/c1/kill"),
            (Verb::Post, "/containers/c1/attach"),
            (Verb::Post, "/containers/c1/update"),
            (Verb::Other, "/containers/c1/archive"),
            (Verb::Get, "/containers/c1/archive"),
            (Verb::Post, "/containers/prune"),
            (Verb::Post, "/networks/create"),
            (Verb::Delete, "/networks/n1"),
            (Verb::Post, "/networks/prune"),
            (Verb::Post, "/volumes/create"),
            (Verb::Delete, "/volumes/v1"),
            (Verb::Delete, "/images/alpine"),
            (Verb::Post, "/images/load"),
            (Verb::Post, "/images/alpine/tag"),
            (Verb::Post, "/images/alpine/push"),
            (Verb::Get, "/images/alpine/get"),
            (Verb::Get, "/distribution/alpine/json"),
            (Verb::Get, "/events"),
            (Verb::Post, "/swarm/init"),
            (Verb::Get, "/secrets"),
            (Verb::Post, "/plugins/pull"),
            (Verb::Post, "/session"),
            (Verb::Get, "/"),
        ];
        for (verb, path) in refused {
            assert!(
                classify(verb, path).is_err(),
                "{verb:?} {path} must be refused"
            );
        }
    }

    #[test]
    fn per_resource_routes_name_what_the_daemon_must_confirm() {
        let route = |verb, path| classify(verb, path).unwrap().ownership();
        assert_eq!(
            route(Verb::Post, "/containers/c1/rename"),
            ComposeOwnership::Container("c1".into())
        );
        assert_eq!(
            route(Verb::Post, "/containers/c1/exec"),
            ComposeOwnership::Container("c1".into())
        );
        assert_eq!(
            route(Verb::Get, "/exec/e1/json"),
            ComposeOwnership::Exec("e1".into())
        );
        assert_eq!(
            route(Verb::Post, "/networks/n1/connect"),
            ComposeOwnership::Network("n1".into())
        );
        assert_eq!(route(Verb::Get, "/networks/n1"), ComposeOwnership::None);
    }

    #[test]
    fn owns_only_the_services_long_running_containers() {
        let p = policy();
        assert!(p.owns_container(service_labels().as_object()));
        let mut one_off = service_labels();
        one_off["com.docker.compose.oneoff"] = json!("True");
        assert!(!p.owns_container(one_off.as_object()));
        let mut other = service_labels();
        other["com.docker.compose.service"] = json!("caddy");
        assert!(!p.owns_container(other.as_object()));
        let mut foreign = service_labels();
        foreign["com.docker.compose.project"] = json!("other");
        assert!(!p.owns_container(foreign.as_object()));
        assert!(!p.owns_container(None));
        assert!(p.owns_network(json!({ "com.docker.compose.project": "cognia" }).as_object()));
        assert!(!p.owns_network(json!({}).as_object()));
    }

    #[test]
    fn pulls_only_a_digest() {
        let hex = &DIGEST["sha256:".len()..];
        for query in [
            format!("fromImage=ghcr.io%2Fcognia-labs%2Fcognia-server&tag=sha256%3A{hex}"),
            format!("fromImage=ghcr.io%2Fcognia-labs%2Fcognia-server%40sha256%3A{hex}"),
            format!("fromImage=ghcr.io%2Fx%2Fy&tag=sha256%3A{hex}&platform=linux%2Famd64"),
        ] {
            assert_eq!(check_image_pull(Some(&query)), Ok(()), "{query}");
        }
        for query in [
            "fromImage=ghcr.io%2Fx%2Fy&tag=latest".to_string(),
            "fromImage=ghcr.io%2Fx%2Fy".to_string(),
            "fromSrc=-&repo=ghcr.io%2Fx%2Fy".to_string(),
            format!("fromImage=ghcr.io%2Fx%2Fy&tag=sha256%3A{hex}&changes=USER+root"),
            format!("fromImage=ghcr.io%2Fx%2Fy%40sha256%3A{hex}&tag=latest"),
            format!(
                "fromImage=ghcr.io%2Fx%2Fy&tag=sha256%3A{}",
                hex.to_ascii_uppercase()
            ),
            format!("fromImage=ghcr.io%2Fx%2Fy&tag=sha256%3A{hex}&tag=latest"),
            String::new(),
        ] {
            assert!(
                check_image_pull(Some(&query)).is_err(),
                "{query} must be refused"
            );
        }
    }

    #[test]
    fn creates_only_the_service_from_a_pinned_image() {
        assert_eq!(check_container_create(&policy(), &server_create()), Ok(()));
        let mut tagged = server_create();
        tagged["Image"] = json!("ghcr.io/cognia-labs/cognia-server:latest");
        assert!(check_container_create(&policy(), &tagged).is_err());
        let mut other = server_create();
        other["Labels"]["com.docker.compose.service"] = json!("caddy");
        assert!(check_container_create(&policy(), &other).is_err());
        let mut one_off = server_create();
        one_off["Labels"]["com.docker.compose.oneoff"] = json!("True");
        assert!(check_container_create(&policy(), &one_off).is_err());
        assert!(check_container_create(&policy(), &json!([])).is_err());
    }

    #[test]
    fn a_rename_names_only_the_new_name() {
        assert_eq!(check_rename(Some("name=cognia-cognia-server-1")), Ok(()));
        assert!(check_rename(None).is_err());
        assert!(check_rename(Some("name=")).is_err());
        assert!(check_rename(Some("name=a&name=b")).is_err());
        assert!(check_rename(Some("name=a&force=1")).is_err());
    }

    #[test]
    fn a_network_attach_names_its_container() {
        assert_eq!(
            network_attach_container(&json!({ "Container": "c1", "EndpointConfig": {} })),
            Ok("c1".into())
        );
        assert!(network_attach_container(&json!({})).is_err());
    }

    #[test]
    fn only_existing_network_memberships_are_allowed() {
        let mut body = server_create();
        body["NetworkingConfig"]["EndpointsConfig"]["new-network"] = json!({});
        assert!(no_wider(&body, &replaced()).is_err());
    }

    #[test]
    fn the_same_service_with_a_new_image_is_no_wider() {
        assert_eq!(no_wider(&server_create(), &replaced()), Ok(()));
    }

    #[test]
    fn a_narrower_recreate_is_admitted() {
        let mut body = server_create();
        body["HostConfig"]["PortBindings"] = json!({});
        body["HostConfig"]["CapDrop"] = json!(["ALL", "NET_RAW"]);
        body["HostConfig"]["Memory"] = json!(4294967296_i64);
        body["HostConfig"]["Binds"] = json!([]);
        assert_eq!(no_wider(&body, &replaced()), Ok(()));
        // An anonymous volume and a tmpfs stay inside the container.
        let mut body = server_create();
        body["HostConfig"]["Mounts"]
            .as_array_mut()
            .unwrap()
            .extend([
                json!({ "Type": "volume", "Source": "", "Target": "/cache" }),
                json!({ "Type": "tmpfs", "Target": "/scratch" }),
            ]);
        assert_eq!(no_wider(&body, &replaced()), Ok(()));
    }

    #[test]
    fn refuses_every_widening_field_by_field() {
        let cases = [
            ("Privileged", json!(true)),
            ("PublishAllPorts", json!(true)),
            ("ReadonlyRootfs", json!(false)),
            ("NetworkMode", json!("host")),
            ("PidMode", json!("host")),
            ("IpcMode", json!("host")),
            ("UTSMode", json!("host")),
            ("UsernsMode", json!("host")),
            ("CgroupnsMode", json!("host")),
            ("Runtime", json!("nvidia")),
            ("CgroupParent", json!("/system.slice")),
            ("CapAdd", json!(["SYS_ADMIN"])),
            ("CapDrop", json!(["NET_RAW"])),
            ("SecurityOpt", json!([])),
            (
                "SecurityOpt",
                json!(["no-new-privileges:true", "seccomp=unconfined"]),
            ),
            ("SecurityOpt", json!(["no-new-privileges:false"])),
            (
                "Devices",
                json!([{ "PathOnHost": "/dev/kvm", "PathInContainer": "/dev/kvm" }]),
            ),
            ("DeviceRequests", json!([{ "Count": -1 }])),
            ("VolumesFrom", json!(["other"])),
            ("GroupAdd", json!(["999"])),
            ("MaskedPaths", json!([])),
            ("ReadonlyPaths", json!(["/proc/bus"])),
            ("Sysctls", json!({ "net.ipv4.ip_forward": "1" })),
            (
                "PortBindings",
                json!({ "22/tcp": [{ "HostPort": "2222" }] }),
            ),
            (
                "PortBindings",
                json!({ "27890/tcp": [{ "HostIp": "", "HostPort": "27891" }] }),
            ),
            ("Binds", json!(["/:/host"])),
            (
                "Binds",
                json!(["/var/run/docker.sock:/var/run/docker.sock"]),
            ),
            ("Binds", json!(["/srv/cognia/secrets:/run/cognia-secrets"])),
            (
                "Binds",
                json!(["/srv/cognia/secrets:/run/cognia-secrets:ro,rshared"]),
            ),
            ("Binds", json!(["other_volume:/data"])),
            (
                "Mounts",
                json!([{ "Type": "volume", "Source": "cognia_runtime_secrets",
                         "Target": "/runtime-secrets", "ReadOnly": false }]),
            ),
            (
                "Mounts",
                json!([{ "Type": "volume", "Source": "cognia_data", "Target": "/data",
                         "VolumeOptions": { "DriverConfig": { "Name": "local",
                           "Options": { "type": "none", "o": "bind", "device": "/" } } } }]),
            ),
            (
                "Mounts",
                json!([{ "Type": "bind", "Source": "/etc", "Target": "/data" }]),
            ),
            ("Memory", json!(0)),
            ("NanoCpus", json!(8000000000_i64)),
            ("PidsLimit", json!(-1)),
        ];
        for (field, value) in cases {
            let body = with_host(field, value.clone());
            assert!(
                no_wider(&body, &replaced()).is_err(),
                "HostConfig.{field}={value} must be refused"
            );
        }
    }

    #[test]
    fn a_volume_subpath_cannot_widen_to_the_whole_volume() {
        let mut old = replaced();
        old["HostConfig"]["Mounts"] = json!([
            { "Type": "volume", "Source": "cognia_workspaces", "Target": "/workspaces",
              "VolumeOptions": { "Subpath": "default" } }
        ]);
        let whole = server_create();
        assert!(no_wider(&whole, &old)
            .unwrap_err()
            .contains("the whole volume"));
        let mut sibling = server_create();
        sibling["HostConfig"]["Mounts"][1]["VolumeOptions"] = json!({ "Subpath": "other" });
        assert!(no_wider(&sibling, &old).is_err());
        let mut same = server_create();
        same["HostConfig"]["Mounts"][1]["VolumeOptions"] = json!({ "Subpath": "default" });
        assert_eq!(no_wider(&same, &old), Ok(()));
    }

    #[test]
    fn an_empty_namespace_mode_is_the_daemon_default() {
        let mut body = server_create();
        body["HostConfig"]["IpcMode"] = json!("");
        body["HostConfig"]["NetworkMode"] = json!("cognia_default");
        assert_eq!(no_wider(&body, &replaced()), Ok(()));
        body["HostConfig"]["IpcMode"] = json!("private");
        assert_eq!(no_wider(&body, &replaced()), Ok(()));
    }
}
