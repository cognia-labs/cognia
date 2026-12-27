//! The proxy's configuration, read from the environment Compose sets.

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::path::PathBuf;

use cognia_host_service::member_desktop::DesktopShape;

use crate::compose::ComposeServicePolicy;
use crate::desktop::DesktopPolicy;
use crate::policy::PoolPolicy;
use crate::Role;

/// Where clients reach the proxy.
pub const LISTEN_ENV: &str = "COGNIA_DOCKER_PROXY_LISTEN";
/// The real daemon socket.
pub const UPSTREAM_ENV: &str = "COGNIA_DOCKER_PROXY_UPSTREAM";
/// OCI runtimes a container may ask for, comma-separated (default `runc,runsc`).
pub const RUNTIMES_ENV: &str = "COGNIA_DOCKER_PROXY_RUNTIMES";
/// Shared with `cognia-server`: the `cognia.deployment` label value.
pub const DEPLOYMENT_ENV: &str = "COGNIA_DEPLOYMENT_ID";
/// Shared with `cognia-server`: the one volume a workspace mounts.
pub const WORKSPACES_VOLUME_ENV: &str = "COGNIA_WORKSPACES_VOLUME";
/// `pool` (the default), `compose-service` or `desktop`.
pub const ROLE_ENV: &str = "COGNIA_DOCKER_PROXY_ROLE";
/// The compose-service role's Compose project; the desktop role's, where its
/// gateway runs.
pub const COMPOSE_PROJECT_ENV: &str = "COGNIA_DOCKER_PROXY_COMPOSE_PROJECT";
/// The compose-service role's one service; the desktop role's gateway.
pub const COMPOSE_SERVICE_ENV: &str = "COGNIA_DOCKER_PROXY_COMPOSE_SERVICE";
/// Maximum in-flight concurrent requests accepted by the proxy (ADR-0272 F03).
pub const MAX_CONCURRENT_ENV: &str = "COGNIA_DOCKER_PROXY_MAX_CONCURRENT";
/// Octal file mode applied to Unix listener sockets (default `0660`, or `0666` when
/// `COGNIA_DOCKER_PROXY_ALLOWED_UIDS` gates peers via `SO_PEERCRED`).
pub const SOCKET_MODE_ENV: &str = "COGNIA_DOCKER_PROXY_SOCKET_MODE";
/// Comma-separated numeric UIDs permitted to connect over the Unix socket via `SO_PEERCRED`
/// (ADR-0272 F03; e.g. `10001` for `cognia-server`).
pub const ALLOWED_UIDS_ENV: &str = "COGNIA_DOCKER_PROXY_ALLOWED_UIDS";
/// When `true` (or `COGNIA_DEPLOYMENT_MODE=multi-tenant`), TCP listeners are refused.
pub const REQUIRE_UNIX_ENV: &str = "COGNIA_DOCKER_PROXY_REQUIRE_UNIX";

pub const DEFAULT_LISTEN: &str = "tcp://0.0.0.0:2375";
pub const DEFAULT_UPSTREAM: &str = "unix:///var/run/docker.sock";
pub const DEFAULT_MAX_CONCURRENT: usize = 64;
pub const DEFAULT_SOCKET_MODE: u32 = 0o660;
pub const DEFAULT_PEER_CRED_SOCKET_MODE: u32 = 0o666;
/// Default `cognia-server` container UID (`deploy/docker/Dockerfile.cognia-server`).
pub const DEFAULT_SERVER_UID: u32 = 10001;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Listen {
    Tcp(SocketAddr),
    Unix(PathBuf),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProxyConfig {
    pub listen: Listen,
    /// The daemon's Unix socket.
    pub upstream: PathBuf,
    pub role: Role,
    pub max_concurrent: usize,
    pub socket_mode: u32,
    /// Peer UIDs permitted to connect on a Unix socket (enforced via `SO_PEERCRED`).
    /// Empty disables UID filtering (single-user compatibility when unset).
    pub allowed_uids: Vec<u32>,
}

fn parse_listen(raw: &str) -> Result<Listen, String> {
    if let Some(path) = raw.strip_prefix("unix://") {
        if path.is_empty() {
            return Err(format!("{LISTEN_ENV} names no socket path"));
        }
        return Ok(Listen::Unix(PathBuf::from(path)));
    }
    let addr = raw.strip_prefix("tcp://").unwrap_or(raw);
    addr.parse::<SocketAddr>()
        .map(Listen::Tcp)
        .map_err(|e| format!("{LISTEN_ENV}={raw:?} is not tcp://host:port or unix:///path: {e}"))
}

fn required(
    lookup: &impl Fn(&str) -> Option<String>,
    key: &str,
    why: &str,
) -> Result<String, String> {
    match lookup(key).map(|v| v.trim().to_string()) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(format!("{key} is required: {why}")),
    }
}

fn pool_policy(lookup: &impl Fn(&str) -> Option<String>) -> Result<PoolPolicy, String> {
    const WHY: &str = "the pool role admits only this deployment's containers and volumes";
    let mut policy = PoolPolicy::new(
        required(lookup, DEPLOYMENT_ENV, WHY)?,
        required(lookup, WORKSPACES_VOLUME_ENV, WHY)?,
    );
    policy.multi_tenant = match lookup("COGNIA_DEPLOYMENT_MODE").as_deref() {
        Some("multi-tenant") => true,
        None | Some("single-user") => false,
        _ => return Err("invalid COGNIA_DEPLOYMENT_MODE".into()),
    };
    if let Some(raw) = lookup(RUNTIMES_ENV).filter(|v| !v.trim().is_empty()) {
        let runtimes: BTreeSet<String> = raw
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if runtimes.is_empty() {
            return Err(format!("{RUNTIMES_ENV} names no runtime"));
        }
        policy.allowed_runtimes = runtimes;
    }
    if let Some(network) = lookup("COGNIA_RUNNER_NETWORK").filter(|v| !v.trim().is_empty()) {
        policy.runner_network = network.trim().to_owned();
    }
    if let Some(file) = lookup("COGNIA_RUNNER_SECCOMP").filter(|v| !v.trim().is_empty()) {
        let profile = std::fs::read_to_string(file.trim())
            .map_err(|e| format!("cannot read runner seccomp profile: {e}"))?;
        let parsed: serde_json::Value = serde_json::from_str(&profile)
            .map_err(|e| format!("invalid runner seccomp profile: {e}"))?;
        if !matches!(
            parsed["defaultAction"].as_str(),
            Some(
                "SCMP_ACT_ERRNO"
                    | "SCMP_ACT_KILL"
                    | "SCMP_ACT_KILL_PROCESS"
                    | "SCMP_ACT_KILL_THREAD"
                    | "SCMP_ACT_TRAP"
            )
        ) {
            return Err("runner seccomp profile must deny by default".into());
        }
        policy.seccomp_profile = Some(profile.trim().to_owned());
    }
    Ok(policy)
}

fn compose_policy(
    lookup: &impl Fn(&str) -> Option<String>,
) -> Result<ComposeServicePolicy, String> {
    const WHY: &str = "the compose-service role admits only one service of one Compose project";
    Ok(ComposeServicePolicy::new(
        required(lookup, COMPOSE_PROJECT_ENV, WHY)?,
        required(lookup, COMPOSE_SERVICE_ENV, WHY)?,
    ))
}

/// The shape comes from the variables `cognia-server` reads too; the gateway is
/// named like the compose-service role's service.
fn desktop_policy(lookup: &impl Fn(&str) -> Option<String>) -> Result<DesktopPolicy, String> {
    const WHY: &str = "the desktop role joins only its gateway to a desktop's network";
    Ok(DesktopPolicy {
        shape: DesktopShape::from_lookup(lookup)?,
        gateway: ComposeServicePolicy::new(
            required(lookup, COMPOSE_PROJECT_ENV, WHY)?,
            required(lookup, COMPOSE_SERVICE_ENV, WHY)?,
        ),
    })
}

impl ProxyConfig {
    /// Read the configuration through `lookup` (the process environment in
    /// `main`). A role missing what it scopes to (the pool's deployment id and
    /// workspaces volume, the compose-service role's project and service)
    /// refuses to start: without them every create would be refused, or
    /// worse, every one admitted.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let listen = parse_listen(
            lookup(LISTEN_ENV)
                .filter(|v| !v.trim().is_empty())
                .as_deref()
                .unwrap_or(DEFAULT_LISTEN)
                .trim(),
        )?;
        let upstream_raw = lookup(UPSTREAM_ENV)
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_UPSTREAM.to_string());
        let upstream = upstream_raw
            .trim()
            .strip_prefix("unix://")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| format!("{UPSTREAM_ENV}={upstream_raw:?} must be unix:///path"))?;
        let role = match lookup(ROLE_ENV)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .as_deref()
        {
            None | Some("pool") => Role::Pool(pool_policy(&lookup)?),
            Some("compose-service") => Role::ComposeService(compose_policy(&lookup)?),
            Some("desktop") => Role::Desktop(desktop_policy(&lookup)?),
            Some(other) => {
                return Err(format!(
                    "{ROLE_ENV}={other:?} is not pool, compose-service or desktop"
                ))
            }
        };
        let max_concurrent = match lookup(MAX_CONCURRENT_ENV)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            Some(raw) => {
                let parsed = raw
                    .parse::<usize>()
                    .map_err(|e| format!("invalid {MAX_CONCURRENT_ENV}={raw:?}: {e}"))?;
                if parsed == 0 {
                    return Err(format!("{MAX_CONCURRENT_ENV} must be greater than zero"));
                }
                parsed
            }
            None => DEFAULT_MAX_CONCURRENT,
        };
        let require_unix = lookup(REQUIRE_UNIX_ENV)
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false)
            || lookup("COGNIA_DEPLOYMENT_MODE")
                .map(|v| {
                    matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "multi-tenant" | "multi_tenant" | "multitenant" | "cloud"
                    )
                })
                .unwrap_or(false);
        if require_unix && matches!(listen, Listen::Tcp(_)) {
            return Err(format!(
                "{LISTEN_ENV} must be unix:///path in multi-tenant mode (shared-network TCP proxy is forbidden by ADR-0272 F03)"
            ));
        }
        let mut allowed_uids = match lookup(ALLOWED_UIDS_ENV)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            Some(raw) => {
                let mut uids = Vec::new();
                for token in raw.split(',') {
                    let trimmed = token.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let uid = trimmed.parse::<u32>().map_err(|e| {
                        format!("invalid UID {trimmed:?} in {ALLOWED_UIDS_ENV}: {e}")
                    })?;
                    if !uids.contains(&uid) {
                        uids.push(uid);
                    }
                }
                if uids.is_empty() {
                    return Err(format!("{ALLOWED_UIDS_ENV} must list at least one UID"));
                }
                uids
            }
            None => Vec::new(),
        };
        if require_unix && allowed_uids.is_empty() {
            allowed_uids.push(DEFAULT_SERVER_UID);
        }
        let socket_mode = match lookup(SOCKET_MODE_ENV)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            Some(raw) => {
                let stripped = raw.strip_prefix("0o").unwrap_or(&raw);
                u32::from_str_radix(stripped, 8)
                    .map_err(|e| format!("invalid octal {SOCKET_MODE_ENV}={raw:?}: {e}"))?
            }
            None if !allowed_uids.is_empty() => DEFAULT_PEER_CRED_SOCKET_MODE,
            None => DEFAULT_SOCKET_MODE,
        };
        Ok(Self {
            listen,
            upstream,
            role,
            max_concurrent,
            socket_mode,
            allowed_uids,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn runner_options_come_from_the_proxy_operator() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("seccomp.json");
        let env = lookup(&[
            (DEPLOYMENT_ENV, "dep1"),
            (WORKSPACES_VOLUME_ENV, "w"),
            ("COGNIA_RUNNER_NETWORK", "private"),
            ("COGNIA_RUNNER_SECCOMP", file.to_str().unwrap()),
        ]);
        assert!(pool_policy(&env).is_err());
        std::fs::write(&file, r#"{"defaultAction":"SCMP_ACT_ALLOW"}"#).unwrap();
        assert!(pool_policy(&env).is_err());
        let profile = r#"{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[]}"#;
        std::fs::write(&file, profile).unwrap();
        let policy = pool_policy(&env).unwrap();
        assert_eq!(policy.runner_network, "private");
        assert_eq!(policy.seccomp_profile.as_deref(), Some(profile));
    }

    #[test]
    fn defaults_to_the_compose_shape() {
        let config = ProxyConfig::from_lookup(lookup(&[
            (DEPLOYMENT_ENV, "dep1"),
            (WORKSPACES_VOLUME_ENV, "dep1_workspaces"),
        ]))
        .unwrap();
        assert_eq!(config.listen, Listen::Tcp("0.0.0.0:2375".parse().unwrap()));
        assert_eq!(config.upstream, PathBuf::from("/var/run/docker.sock"));
        assert_eq!(
            config.role,
            Role::Pool(PoolPolicy::new("dep1", "dep1_workspaces"))
        );
    }

    #[test]
    fn organization_proxy_cannot_silently_downgrade_on_unknown_mode() {
        let mode = |value| pool_policy(&lookup(&[
            (DEPLOYMENT_ENV, "dep1"), (WORKSPACES_VOLUME_ENV, "w"),
            ("COGNIA_DEPLOYMENT_MODE", value),
        ]));
        assert!(mode("multi-tenant").unwrap().multi_tenant);
        assert!(mode("unknown").is_err());
    }

    #[test]
    fn reads_a_unix_listener_and_a_runtime_list() {
        let config = ProxyConfig::from_lookup(lookup(&[
            (LISTEN_ENV, "unix:///run/cognia/docker.sock"),
            (UPSTREAM_ENV, "unix:///run/docker.sock"),
            (RUNTIMES_ENV, "runc, "),
            (DEPLOYMENT_ENV, "dep1"),
            (WORKSPACES_VOLUME_ENV, "w"),
        ]))
        .unwrap();
        assert_eq!(
            config.listen,
            Listen::Unix("/run/cognia/docker.sock".into())
        );
        assert_eq!(config.upstream, PathBuf::from("/run/docker.sock"));
        let Role::Pool(policy) = config.role else {
            panic!("the default role is the pool")
        };
        assert_eq!(
            policy.allowed_runtimes,
            ["runc".to_string()].into_iter().collect()
        );
    }

    #[test]
    fn reads_the_desktop_role_and_requires_its_gateway() {
        let image = format!("ghcr.io/acme/desktop@sha256:{}", "a".repeat(64));
        let all = [
            (ROLE_ENV, "desktop"),
            (DEPLOYMENT_ENV, "dep1"),
            ("COGNIA_DESKTOP_IMAGE", image.as_str()),
            ("COGNIA_DESKTOP_SUBNET", "10.213.0.0/16"),
            (COMPOSE_PROJECT_ENV, "dep1"),
            (COMPOSE_SERVICE_ENV, "desktop-gateway"),
        ];
        let Role::Desktop(policy) = ProxyConfig::from_lookup(lookup(&all)).unwrap().role else {
            panic!("the role is desktop");
        };
        assert_eq!(policy.shape.image, image);
        assert_eq!(policy.gateway.service, "desktop-gateway");
        for missing in 1..all.len() {
            let mut some = all.to_vec();
            let (key, _) = some.remove(missing);
            let error = ProxyConfig::from_lookup(lookup(&some)).unwrap_err();
            assert!(error.contains(key), "{error}");
        }
    }

    #[test]
    fn reads_the_compose_service_role_without_the_pools_settings() {
        let config = ProxyConfig::from_lookup(lookup(&[
            (ROLE_ENV, "compose-service"),
            (
                LISTEN_ENV,
                "unix:///run/cognia-host-updates-docker/docker.sock",
            ),
            (COMPOSE_PROJECT_ENV, "cognia"),
            (COMPOSE_SERVICE_ENV, "cognia-server"),
        ]))
        .unwrap();
        assert_eq!(
            config.role,
            Role::ComposeService(ComposeServicePolicy::new("cognia", "cognia-server"))
        );
        for pairs in [
            vec![
                (ROLE_ENV, "compose-service"),
                (COMPOSE_PROJECT_ENV, "cognia"),
            ],
            vec![
                (ROLE_ENV, "compose-service"),
                (COMPOSE_SERVICE_ENV, "cognia-server"),
            ],
            vec![
                (ROLE_ENV, "anything"),
                (DEPLOYMENT_ENV, "d"),
                (WORKSPACES_VOLUME_ENV, "w"),
            ],
        ] {
            assert!(
                ProxyConfig::from_lookup(lookup(&pairs)).is_err(),
                "{pairs:?}"
            );
        }
    }

    #[test]
    fn refuses_to_start_without_a_deployment_or_with_a_bad_address() {
        assert!(ProxyConfig::from_lookup(lookup(&[(WORKSPACES_VOLUME_ENV, "w")])).is_err());
        assert!(ProxyConfig::from_lookup(lookup(&[(DEPLOYMENT_ENV, "dep1")])).is_err());
        assert!(ProxyConfig::from_lookup(lookup(&[
            (DEPLOYMENT_ENV, " "),
            (WORKSPACES_VOLUME_ENV, "w"),
        ]))
        .is_err());
        let base = [(DEPLOYMENT_ENV, "d"), (WORKSPACES_VOLUME_ENV, "w")];
        for (key, value) in [
            (LISTEN_ENV, "nowhere"),
            (LISTEN_ENV, "unix://"),
            (UPSTREAM_ENV, "tcp://127.0.0.1:2375"),
            (RUNTIMES_ENV, ","),
            (MAX_CONCURRENT_ENV, "0"),
            (SOCKET_MODE_ENV, "999"),
        ] {
            let mut pairs = base.to_vec();
            pairs.push((key, value));
            assert!(
                ProxyConfig::from_lookup(lookup(&pairs)).is_err(),
                "{key}={value}"
            );
        }
    }

    #[test]
    fn f03_refuses_tcp_listener_in_multi_tenant_mode() {
        let tcp_multi = lookup(&[
            (DEPLOYMENT_ENV, "acme-bj-01"),
            (WORKSPACES_VOLUME_ENV, "acme-bj-01_workspaces"),
            ("COGNIA_DEPLOYMENT_MODE", "multi-tenant"),
            (LISTEN_ENV, "tcp://0.0.0.0:2375"),
        ]);
        assert!(ProxyConfig::from_lookup(tcp_multi)
            .unwrap_err()
            .contains("unix:///path"));

        let unix_multi = lookup(&[
            (DEPLOYMENT_ENV, "acme-bj-01"),
            (WORKSPACES_VOLUME_ENV, "acme-bj-01_workspaces"),
            ("COGNIA_DEPLOYMENT_MODE", "multi-tenant"),
            (LISTEN_ENV, "unix:///run/cognia-docker-proxy/docker.sock"),
            (MAX_CONCURRENT_ENV, "32"),
            (SOCKET_MODE_ENV, "0660"),
        ]);
        let cfg = ProxyConfig::from_lookup(unix_multi).unwrap();
        assert_eq!(cfg.max_concurrent, 32);
        assert_eq!(cfg.socket_mode, 0o660);
        assert_eq!(cfg.allowed_uids, vec![DEFAULT_SERVER_UID]);

        let unix_default_mode = lookup(&[
            (DEPLOYMENT_ENV, "acme-bj-01"),
            (WORKSPACES_VOLUME_ENV, "acme-bj-01_workspaces"),
            ("COGNIA_DEPLOYMENT_MODE", "multi-tenant"),
            (LISTEN_ENV, "unix:///run/cognia-docker-proxy/docker.sock"),
            (ALLOWED_UIDS_ENV, "10001, 10002"),
        ]);
        let cfg2 = ProxyConfig::from_lookup(unix_default_mode).unwrap();
        assert_eq!(cfg2.socket_mode, DEFAULT_PEER_CRED_SOCKET_MODE);
        assert_eq!(cfg2.allowed_uids, vec![10001, 10002]);
    }
}
