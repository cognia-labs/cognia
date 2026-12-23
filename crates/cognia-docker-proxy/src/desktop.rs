//! What the proxy lets through in its `desktop` role (ADR-0276): member
//! desktops on the organization's own Host.
//!
//! The Host makes a network and a container per desktop, joins the desktop
//! gateway to the network, and pauses, stops and removes the container. That is
//! the whole allowlist:
//!
//! - `/_ping`, `/version`, `/info`;
//! - `POST /networks/create` and `/containers/create`, each with exactly the
//!   body [`DesktopShape`] builds;
//! - `GET` and `DELETE` of a desktop's network, and its `connect` and
//!   `disconnect` for the gateway at the gateway's address;
//! - `GET /containers/json`, always filtered to this deployment's desktops;
//! - on a desktop's container: inspect, start, stop, kill, pause, unpause and
//!   remove. No exec, attach or logs: nothing here looks inside a desktop;
//! - inspect and pull of the one desktop image.
//!
//! Pure, like [`crate::policy`]. The proxy asks the daemon whom a container or
//! network belongs to.

use cognia_host_service::member_desktop::{
    DesktopRequest, DesktopShape, DEPLOYMENT_LABEL, OWNER, OWNER_LABEL,
};
use serde_json::Value;

use crate::compose::ComposeServicePolicy;
use crate::policy::Verb;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopPolicy {
    pub shape: DesktopShape,
    /// The Compose service of the desktop gateway: the only container that may
    /// join a desktop's network.
    pub gateway: ComposeServicePolicy,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DesktopRoute {
    Daemon,
    List,
    ContainerCreate,
    Container {
        id: String,
        op: DesktopOp,
    },
    NetworkCreate,
    NetworkInspect {
        name: String,
    },
    NetworkRemove {
        name: String,
    },
    /// The gateway joins a desktop's network.
    Connect {
        name: String,
    },
    Disconnect {
        name: String,
    },
    ImageInspect {
        image: String,
    },
    ImagePull,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DesktopOp {
    Inspect,
    Start,
    Stop,
    Kill,
    Pause,
    Unpause,
    Remove,
}

/// Classify a request, or say why it is refused.
pub fn classify(verb: Verb, path: &str) -> Result<DesktopRoute, String> {
    crate::policy::check_path(path)?;
    let path = crate::policy::strip_version(path);
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let named = |segment: &str| !matches!(segment, "" | "create" | "json" | "prune");
    let refuse = || {
        Err(format!(
            "the Cognia Docker proxy (desktop) does not allow {verb:?} {path}"
        ))
    };
    match (verb, segments.as_slice()) {
        (Verb::Get | Verb::Head, ["_ping"]) => Ok(DesktopRoute::Daemon),
        (Verb::Get, ["version"] | ["info"]) => Ok(DesktopRoute::Daemon),
        (Verb::Get, ["containers", "json"]) => Ok(DesktopRoute::List),
        (Verb::Post, ["containers", "create"]) => Ok(DesktopRoute::ContainerCreate),
        (verb, ["containers", id, rest @ ..]) if named(id) => {
            let op = match (verb, rest) {
                (Verb::Get, ["json"]) => DesktopOp::Inspect,
                (Verb::Post, ["start"]) => DesktopOp::Start,
                (Verb::Post, ["stop"]) => DesktopOp::Stop,
                (Verb::Post, ["kill"]) => DesktopOp::Kill,
                (Verb::Post, ["pause"]) => DesktopOp::Pause,
                (Verb::Post, ["unpause"]) => DesktopOp::Unpause,
                (Verb::Delete, []) => DesktopOp::Remove,
                _ => return refuse(),
            };
            Ok(DesktopRoute::Container {
                id: id.to_string(),
                op,
            })
        }
        (Verb::Post, ["networks", "create"]) => Ok(DesktopRoute::NetworkCreate),
        (verb, ["networks", name, rest @ ..]) if named(name) => {
            let name = name.to_string();
            match (verb, rest) {
                (Verb::Get, []) => Ok(DesktopRoute::NetworkInspect { name }),
                (Verb::Delete, []) => Ok(DesktopRoute::NetworkRemove { name }),
                (Verb::Post, ["connect"]) => Ok(DesktopRoute::Connect { name }),
                (Verb::Post, ["disconnect"]) => Ok(DesktopRoute::Disconnect { name }),
                _ => refuse(),
            }
        }
        (Verb::Post, ["images", "create"]) => Ok(DesktopRoute::ImagePull),
        (Verb::Get, ["images", image @ .., "json"]) if !image.is_empty() => {
            let raw = format!("i={}", image.join("/"));
            let image = url::form_urlencoded::parse(raw.as_bytes())
                .next()
                .map(|(_, image)| image.into_owned())
                .unwrap_or_default();
            Ok(DesktopRoute::ImageInspect { image })
        }
        _ => refuse(),
    }
}

impl DesktopPolicy {
    /// The filter every list is forced to.
    pub fn list_filter(&self) -> Vec<String> {
        vec![
            format!("{OWNER_LABEL}={OWNER}"),
            format!("{DEPLOYMENT_LABEL}={}", self.shape.deployment),
        ]
    }

    /// `POST /containers/create`: the body is the shape, and the name is the
    /// one Docker keeps unique for this disk.
    pub fn check_container_create(
        &self,
        query: Option<&str>,
        body: &Value,
    ) -> Result<DesktopRequest, String> {
        let request = self
            .shape
            .read_container_body(body)
            .ok_or("the container is not exactly a member desktop")?;
        let name = self.shape.name(&request.desktop);
        let pairs: Vec<_> = url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).collect();
        match pairs.as_slice() {
            [(key, value)] if key == "name" && *value == name => Ok(request),
            _ => Err(format!("a desktop's container must be named {name}")),
        }
    }

    pub fn check_network_create(&self, body: &Value) -> Result<(), String> {
        self.shape
            .read_network_body(body)
            .map(|_| ())
            .ok_or_else(|| "the network is not exactly a member desktop's".to_string())
    }

    /// Networks are addressed by name, so that what was checked is what the
    /// daemon acts on.
    pub fn network_desktop<'a>(&self, name: &'a str) -> Result<&'a str, String> {
        self.shape
            .named(name)
            .ok_or_else(|| "not the name of a member desktop's network".to_string())
    }

    pub fn check_image(&self, image: &str) -> Result<(), String> {
        if image == self.shape.image {
            Ok(())
        } else {
            Err("only the configured desktop image is allowed".into())
        }
    }

    pub fn check_pull(&self, query: Option<&str>) -> Result<(), String> {
        crate::compose::check_image_pull(query)?;
        let value = |name: &str| {
            url::form_urlencoded::parse(query.unwrap_or("").as_bytes())
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        };
        let (image, tag) = (value("fromImage"), value("tag"));
        self.check_image(&if tag.is_empty() {
            image
        } else {
            format!("{image}@{tag}")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    pub fn policy() -> DesktopPolicy {
        DesktopPolicy {
            shape: DesktopShape {
                deployment: "dep1".into(),
                image: image(),
                volumes_dir: "/v".into(),
                range: ("10.213.0.0".parse().unwrap(), 16),
                cpu_millis: 2000,
                memory_mib: 2048,
                pids: 512,
            },
            gateway: ComposeServicePolicy::new("dep1", "desktop-gateway"),
        }
    }

    fn image() -> String {
        format!("ghcr.io/acme/desktop@sha256:{}", "a".repeat(64))
    }

    #[test]
    fn classifies_what_a_desktop_needs_and_refuses_the_rest() {
        for (verb, path) in [
            (Verb::Get, "/v1.51/containers/json"),
            (Verb::Post, "/containers/abc/pause"),
            (Verb::Post, "/containers/abc/unpause"),
            (Verb::Delete, "/v1.51/containers/abc"),
            (Verb::Post, "/networks/n/connect"),
            (Verb::Delete, "/networks/n"),
        ] {
            assert!(classify(verb, path).is_ok(), "{path}");
        }
        for (verb, path) in [
            (Verb::Post, "/containers/abc/exec"),
            (Verb::Post, "/exec/abc/start"),
            (Verb::Post, "/containers/abc/attach"),
            (Verb::Get, "/containers/abc/logs"),
            (Verb::Get, "/containers/abc/archive"),
            (Verb::Get, "/containers/abc/top"),
            (Verb::Post, "/containers/abc/update"),
            (Verb::Post, "/containers/abc/rename"),
            (Verb::Post, "/containers/prune"),
            (Verb::Post, "/commit"),
            (Verb::Get, "/networks"),
            (Verb::Post, "/networks/prune"),
            (Verb::Post, "/volumes/create"),
            (Verb::Get, "/volumes"),
            (Verb::Delete, "/images/abc"),
            (Verb::Post, "/build"),
            (Verb::Get, "/containers/../info"),
        ] {
            assert!(classify(verb, path).is_err(), "{path}");
        }
        let encoded = format!(
            "/images/{}/json",
            image().replace('@', "%40").replace(':', "%3A")
        );
        assert_eq!(
            classify(Verb::Get, &encoded),
            Ok(DesktopRoute::ImageInspect { image: image() })
        );
    }

    #[test]
    fn a_container_is_named_after_its_disk() {
        let policy = policy();
        let desktop = "d".repeat(32);
        let request = DesktopRequest {
            desktop: desktop.clone(),
            subnet: policy.shape.subnet(0).unwrap(),
            token: "e".repeat(64),
        };
        let body = policy.shape.container_body(&request);
        let name = format!("name=cognia-dep1-desktop-{desktop}");
        assert_eq!(
            policy.check_container_create(Some(&name), &body),
            Ok(request)
        );
        for query in [
            None,
            Some("name=other"),
            Some(&*format!("{name}&platform=x")),
            Some(&*format!("{name}2")),
        ] {
            assert!(
                policy.check_container_create(query, &body).is_err(),
                "{query:?}"
            );
        }
        assert!(policy
            .check_container_create(Some(&name), &json!({}))
            .is_err());
    }

    #[test]
    fn only_the_configured_image_is_pulled() {
        let policy = policy();
        let digest = format!("sha256:{}", "a".repeat(64));
        for query in [
            format!("fromImage={}", image()),
            format!("fromImage=ghcr.io/acme/desktop&tag={digest}"),
        ] {
            assert_eq!(policy.check_pull(Some(&query)), Ok(()), "{query}");
        }
        for query in [
            "fromImage=ghcr.io/acme/desktop&tag=latest".to_string(),
            format!("fromImage=ghcr.io/acme/other&tag={digest}"),
            format!("fromImage={}&fromSrc=-", image()),
        ] {
            assert!(policy.check_pull(Some(&query)).is_err(), "{query}");
        }
    }
}
