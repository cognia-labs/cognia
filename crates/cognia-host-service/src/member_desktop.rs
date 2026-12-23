//! The one shape a member desktop has on the organization's Host (ADR-0276).
//!
//! The Host asks Docker for a network and a container per desktop, through the
//! Docker proxy. Both sides build the request from this module: the Host to
//! send it, the proxy to compare what arrives with what may be sent. A request
//! that is not exactly this shape is refused, so a field nobody thought of is
//! refused too.
//!
//! A desktop is named after its encrypted volume. A member has one volume, and
//! Docker keeps container names unique, so two desktops can never share a disk.

use std::net::Ipv4Addr;

use serde_json::{json, Map, Value};

pub const OWNER_LABEL: &str = "cognia.owner";
/// Not the sandbox pool's value: neither the pool's proxy nor its clean-up of
/// orphans may touch a desktop.
pub const OWNER: &str = "cognia-member-desktop";
pub const DEPLOYMENT_LABEL: &str = "cognia.deployment";
/// The volume id, which is also the desktop's.
pub const DESKTOP_LABEL: &str = "cognia.desktop";

pub const RUNTIME: &str = "runsc";
/// The home directory in the desktop image; everything else is read-only or in
/// memory.
const HOME: &str = "/home/cua";
pub const PROXY_PORT: u16 = 3128;
/// Eight addresses: the network, Docker's, the gateway, the desktop.
const SUBNET_PREFIX: u8 = 29;

/// What the operator fixed for every desktop. The Host and the proxy read the
/// same variables.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopShape {
    pub deployment: String,
    /// `repository@sha256:…`.
    pub image: String,
    /// The volume service's directory on the Host.
    pub volumes_dir: String,
    /// The range desktop networks are cut from: its first address and prefix.
    pub range: (Ipv4Addr, u8),
    pub cpu_millis: u64,
    pub memory_mib: u64,
    pub pids: u64,
}

pub const IMAGE_ENV: &str = "COGNIA_DESKTOP_IMAGE";
pub const DEPLOYMENT_ENV: &str = "COGNIA_DEPLOYMENT_ID";
pub const VOLUMES_DIR_ENV: &str = "COGNIA_MEMBER_VOLUMES_DIR";
pub const RANGE_ENV: &str = "COGNIA_DESKTOP_SUBNET";
pub const CPU_ENV: &str = "COGNIA_DESKTOP_CPU_MILLIS";
pub const MEMORY_ENV: &str = "COGNIA_DESKTOP_MEMORY_MIB";
pub const PIDS_ENV: &str = "COGNIA_DESKTOP_PIDS";

/// One desktop's network: eight addresses out of the range.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DesktopSubnet(Ipv4Addr);

impl DesktopSubnet {
    fn at(self, offset: u32) -> Ipv4Addr {
        Ipv4Addr::from(u32::from(self.0) + offset)
    }

    pub fn cidr(self) -> String {
        format!("{}/{SUBNET_PREFIX}", self.0)
    }

    pub fn gateway(self) -> Ipv4Addr {
        self.at(2)
    }

    pub fn desktop(self) -> Ipv4Addr {
        self.at(3)
    }
}

fn hex_id(raw: &str, length: usize) -> bool {
    raw.len() == length && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A volume id, which is also a desktop's id: 32 lowercase hex digits.
pub fn is_desktop_id(raw: &str) -> bool {
    hex_id(raw, 32)
}

fn mask(prefix: u8) -> u32 {
    u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0)
}

/// What a create request may choose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopRequest {
    /// The volume id: 32 lowercase hex digits.
    pub desktop: String,
    pub subnet: DesktopSubnet,
    /// The secret the desktop's server expects: 64 lowercase hex digits.
    pub token: String,
}

const TOKEN_VAR: &str = "COGNIA_CUA_AUTH_TOKEN=";

impl DesktopShape {
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let set = |key: &str| {
            lookup(key)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        let required = |key: &str| set(key).ok_or_else(|| format!("{key} is required"));
        let positive = |key: &str, default: u64| match set(key) {
            None => Ok(default),
            Some(raw) => raw
                .parse::<u64>()
                .ok()
                // Docker takes signed 64-bit byte and nano-CPU counts.
                .filter(|n| (1..=1 << 32).contains(n))
                .ok_or_else(|| format!("{key}={raw:?} is not a usable number")),
        };
        let image = required(IMAGE_ENV)?;
        if !image
            .split_once("@sha256:")
            .is_some_and(|(repository, digest)| {
                !repository.is_empty() && !repository.contains('@') && hex_id(digest, 64)
            })
        {
            return Err(format!("{IMAGE_ENV}={image:?} must be pinned by digest"));
        }
        let volumes_dir =
            set(VOLUMES_DIR_ENV).unwrap_or_else(|| "/var/lib/cognia-member-volumes".to_string());
        if !volumes_dir.starts_with('/') || volumes_dir.ends_with('/') {
            return Err(format!(
                "{VOLUMES_DIR_ENV}={volumes_dir:?} must be an absolute path"
            ));
        }
        let raw = required(RANGE_ENV)?;
        let range = raw
            .split_once('/')
            .and_then(|(ip, prefix)| {
                Some((ip.parse::<Ipv4Addr>().ok()?, prefix.parse::<u8>().ok()?))
            })
            .filter(|(ip, prefix)| {
                ip.is_private()
                    && (8..=SUBNET_PREFIX).contains(prefix)
                    && u32::from(*ip) & !mask(*prefix) == 0
            })
            .ok_or_else(|| format!("{RANGE_ENV}={raw:?} is not a private IPv4 range"))?;
        Ok(Self {
            deployment: required(DEPLOYMENT_ENV)?,
            image,
            volumes_dir,
            range,
            cpu_millis: positive(CPU_ENV, 2_000)?,
            memory_mib: positive(MEMORY_ENV, 2_048)?,
            pids: positive(PIDS_ENV, 512)?,
        })
    }

    /// How many networks the range holds.
    pub fn subnets(&self) -> u32 {
        1 << (SUBNET_PREFIX - self.range.1)
    }

    /// The `index`th network of the range.
    pub fn subnet(&self, index: u32) -> Option<DesktopSubnet> {
        let (base, _) = self.range;
        (index < self.subnets()).then(|| DesktopSubnet(Ipv4Addr::from(u32::from(base) + index * 8)))
    }

    /// The network holding `address`, when it lies in the range.
    pub fn subnet_of(&self, address: Ipv4Addr) -> Option<DesktopSubnet> {
        let (base, prefix) = self.range;
        (u32::from(address) & mask(prefix) == u32::from(base))
            .then(|| DesktopSubnet(Ipv4Addr::from(u32::from(address) & mask(SUBNET_PREFIX))))
    }

    /// The name of a desktop's container, and of its network.
    pub fn name(&self, desktop: &str) -> String {
        format!("cognia-{}-desktop-{desktop}", self.deployment)
    }

    /// The desktop a name belongs to.
    pub fn named<'a>(&self, name: &'a str) -> Option<&'a str> {
        name.strip_prefix(&self.name(""))
            .filter(|id| is_desktop_id(id))
    }

    pub fn labels(&self, desktop: &str) -> Value {
        json!({
            OWNER_LABEL: OWNER,
            DEPLOYMENT_LABEL: self.deployment,
            DESKTOP_LABEL: desktop,
        })
    }

    /// The desktop these labels belong to, when it is this deployment's.
    pub fn owned<'a>(&self, labels: Option<&'a Map<String, Value>>) -> Option<&'a str> {
        let label = |key: &str| labels?.get(key)?.as_str();
        (label(OWNER_LABEL) == Some(OWNER)
            && label(DEPLOYMENT_LABEL) == Some(self.deployment.as_str()))
        .then(|| label(DESKTOP_LABEL))
        .flatten()
        .filter(|id| is_desktop_id(id))
    }

    /// Where the volume service mounts a desktop's files.
    pub fn home_source(&self, desktop: &str) -> String {
        format!("{}/mounts/{desktop}", self.volumes_dir)
    }

    /// `POST /networks/create`.
    pub fn network_body(&self, desktop: &str, subnet: DesktopSubnet) -> Value {
        json!({
            "Name": self.name(desktop),
            "Driver": "bridge",
            // `Internal` alone leaves the Host's own address on the bridge.
            // The isolated mode takes it off.
            "Internal": true,
            "Options": { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
            "EnableIPv6": false,
            "IPAM": { "Driver": "default", "Config": [{ "Subnet": subnet.cidr() }] },
            "Labels": self.labels(desktop),
        })
    }

    /// `POST /networks/{name}/connect`, for the gateway.
    pub fn gateway_connect_body(&self, container: &str, subnet: DesktopSubnet) -> Value {
        json!({
            "Container": container,
            "EndpointConfig": {
                "IPAMConfig": { "IPv4Address": subnet.gateway().to_string() }
            },
        })
    }

    /// `POST /networks/{name}/disconnect`, for the gateway.
    pub fn gateway_disconnect_body(&self, container: &str) -> Value {
        json!({ "Container": container, "Force": true })
    }

    /// `POST /containers/create?name=…`.
    pub fn container_body(&self, request: &DesktopRequest) -> Value {
        let network = self.name(&request.desktop);
        let proxy = format!("http://{}:{PROXY_PORT}", request.subnet.gateway());
        let memory = self.memory_mib * 1024 * 1024;
        json!({
            "Image": self.image,
            "Hostname": "desktop",
            "Labels": self.labels(&request.desktop),
            "Env": [
                format!("{TOKEN_VAR}{}", request.token),
                format!("https_proxy={proxy}"),
                format!("HTTPS_PROXY={proxy}"),
                "no_proxy=localhost,127.0.0.1",
            ],
            "HostConfig": {
                "Runtime": RUNTIME,
                "NetworkMode": network,
                "ReadonlyRootfs": true,
                "CapDrop": ["ALL"],
                // The entrypoint prepares its directories as root and then
                // becomes the desktop user.
                "CapAdd": ["SETUID", "SETGID", "CHOWN", "DAC_OVERRIDE", "FOWNER"],
                "SecurityOpt": ["no-new-privileges:true"],
                "NanoCpus": self.cpu_millis * 1_000_000,
                "Memory": memory,
                // The same as `Memory`: no swap, where a page would reach the
                // Host's disk unencrypted.
                "MemorySwap": memory,
                "PidsLimit": self.pids,
                "Tmpfs": {
                    "/tmp": "size=512m,mode=1777",
                    "/run": "size=64m,mode=755",
                    "/var/log": "size=16m,mode=755",
                },
                "Mounts": [{
                    "Type": "bind",
                    "Source": self.home_source(&request.desktop),
                    "Target": HOME,
                    // Never made on demand: a volume that is not open has no
                    // directory, and then the desktop must not start.
                    "BindOptions": { "Propagation": "rprivate", "CreateMountpoint": false },
                }],
                // The Host decides when a desktop runs, not the daemon.
                "RestartPolicy": { "Name": "no" },
                // What a member's programs print is not the operator's to read.
                "LogConfig": { "Type": "none" },
            },
            "NetworkingConfig": {
                "EndpointsConfig": {
                    network: {
                        "IPAMConfig": { "IPv4Address": request.subnet.desktop().to_string() }
                    }
                }
            },
        })
    }

    /// The choices in a create body, when the body is otherwise exactly
    /// [`Self::container_body`].
    pub fn read_container_body(&self, body: &Value) -> Option<DesktopRequest> {
        let desktop = self.owned(body.get("Labels")?.as_object())?.to_string();
        let endpoint = body
            .get("NetworkingConfig")?
            .get("EndpointsConfig")?
            .get(self.name(&desktop))?;
        let address: Ipv4Addr = endpoint
            .pointer("/IPAMConfig/IPv4Address")?
            .as_str()?
            .parse()
            .ok()?;
        let token = body.pointer("/Env/0")?.as_str()?.strip_prefix(TOKEN_VAR)?;
        let request = DesktopRequest {
            subnet: self.subnet_of(address)?,
            token: token.to_string(),
            desktop,
        };
        (hex_id(&request.token, 64) && *body == self.container_body(&request)).then_some(request)
    }

    /// The secret a desktop's server expects, as `docker inspect` shows it. It
    /// is kept nowhere else.
    pub fn token_in(container: &Value) -> Option<&str> {
        container
            .pointer("/Config/Env")?
            .as_array()?
            .iter()
            .find_map(|entry| entry.as_str()?.strip_prefix(TOKEN_VAR))
            .filter(|token| hex_id(token, 64))
    }

    /// The desktop and subnet of a network create body of exactly this shape.
    pub fn read_network_body(&self, body: &Value) -> Option<(String, DesktopSubnet)> {
        let desktop = self.owned(body.get("Labels")?.as_object())?.to_string();
        let subnet = self.subnet_in(body)?;
        (*body == self.network_body(&desktop, subnet)).then_some((desktop, subnet))
    }

    /// The subnet of a network, as a create body or `docker inspect` shows it.
    pub fn subnet_in(&self, network: &Value) -> Option<DesktopSubnet> {
        let cidr = network.pointer("/IPAM/Config/0/Subnet")?.as_str()?;
        let subnet = self.subnet_of(cidr.split_once('/')?.0.parse().ok()?)?;
        (subnet.cidr() == cidr).then_some(subnet)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape_from(change: &[(&str, &str)]) -> Result<DesktopShape, String> {
        let image = format!("ghcr.io/acme/desktop@sha256:{}", "a".repeat(64));
        DesktopShape::from_lookup(|key| {
            if let Some((_, value)) = change.iter().find(|(name, _)| *name == key) {
                return Some(value.to_string());
            }
            match key {
                IMAGE_ENV => Some(image.clone()),
                DEPLOYMENT_ENV => Some("dep1".into()),
                RANGE_ENV => Some("10.213.0.0/16".into()),
                _ => None,
            }
        })
    }

    fn shape() -> DesktopShape {
        shape_from(&[]).unwrap()
    }

    fn request() -> DesktopRequest {
        DesktopRequest {
            desktop: "d".repeat(32),
            subnet: shape().subnet(3).unwrap(),
            token: "e".repeat(64),
        }
    }

    /// Every value in `body`, one at a time: removed, and replaced.
    fn deviations(body: &Value) -> Vec<Value> {
        fn walk(value: &Value, path: String, found: &mut Vec<String>) {
            found.push(path.clone());
            match value {
                Value::Object(map) => map.iter().for_each(|(key, child)| {
                    let key = key.replace('~', "~0").replace('/', "~1");
                    walk(child, format!("{path}/{key}"), found);
                }),
                Value::Array(items) => items
                    .iter()
                    .enumerate()
                    .for_each(|(index, child)| walk(child, format!("{path}/{index}"), found)),
                _ => {}
            }
        }
        let mut paths = Vec::new();
        walk(body, String::new(), &mut paths);
        let mut changed = Vec::new();
        for path in paths.iter().filter(|path| !path.is_empty()) {
            for replacement in [Value::Null, json!("other"), json!(true), json!(1)] {
                let mut body = body.clone();
                let slot = body.pointer_mut(path).unwrap();
                if *slot != replacement {
                    *slot = replacement;
                    changed.push(body);
                }
            }
            if let Some(map) = body.pointer(path).and_then(Value::as_object) {
                let mut body = body.clone();
                let mut more = map.clone();
                more.insert("Extra".into(), json!(null));
                *body.pointer_mut(path).unwrap() = Value::Object(more);
                changed.push(body);
            }
        }
        changed
    }

    #[test]
    fn a_container_of_exactly_this_shape_is_read_back_and_no_other() {
        let shape = shape();
        let body = shape.container_body(&request());
        assert_eq!(shape.read_container_body(&body), Some(request()));
        let deviations = deviations(&body);
        assert!(deviations.len() > 100);
        for changed in deviations {
            assert_eq!(shape.read_container_body(&changed), None, "{changed}");
        }
        for (field, value) in [
            ("Privileged", json!(true)),
            ("Binds", json!(["/:/host"])),
            ("PidMode", json!("host")),
            ("PortBindings", json!({ "8000/tcp": [{ "HostPort": "1" }] })),
        ] {
            let mut wider = body.clone();
            wider["HostConfig"][field] = value;
            assert_eq!(shape.read_container_body(&wider), None, "{field}");
        }
    }

    #[test]
    fn a_desktop_takes_only_its_own_disk_network_and_address() {
        let shape = shape();
        let body = shape.container_body(&request());
        let mut disk = body.clone();
        disk["HostConfig"]["Mounts"][0]["Source"] = json!(shape.home_source(&"f".repeat(32)));
        let mut address = body.clone();
        let endpoint =
            &mut address["NetworkingConfig"]["EndpointsConfig"][shape.name(&"d".repeat(32))];
        endpoint["IPAMConfig"]["IPv4Address"] = json!("10.213.0.26");
        let mut elsewhere = body.clone();
        elsewhere["HostConfig"]["NetworkMode"] = json!(shape.name(&"f".repeat(32)));
        for changed in [disk, address, elsewhere] {
            assert_eq!(shape.read_container_body(&changed), None);
        }
        let mut other = shape.clone();
        other.deployment = "dep2".into();
        assert_eq!(other.read_container_body(&body), None);
    }

    #[test]
    fn a_network_of_exactly_this_shape_is_read_back_and_no_other() {
        let shape = shape();
        let (desktop, subnet) = (request().desktop, request().subnet);
        let body = shape.network_body(&desktop, subnet);
        assert_eq!(subnet.cidr(), "10.213.0.24/29");
        assert_eq!(subnet.gateway().to_string(), "10.213.0.26");
        assert_eq!(subnet.desktop().to_string(), "10.213.0.27");
        assert_eq!(shape.read_network_body(&body), Some((desktop, subnet)));
        for changed in deviations(&body) {
            assert_eq!(shape.read_network_body(&changed), None, "{changed}");
        }
        for cidr in [
            "10.213.0.24/28",
            "10.213.0.25/29",
            "10.214.0.0/29",
            "10.213.0.24",
        ] {
            let mut changed = body.clone();
            changed["IPAM"]["Config"][0]["Subnet"] = json!(cidr);
            assert_eq!(shape.read_network_body(&changed), None, "{cidr}");
        }
    }

    #[test]
    fn the_token_is_read_back_from_a_container() {
        let body = shape().container_body(&request());
        let inspected = json!({ "Config": { "Env": body["Env"] } });
        assert_eq!(DesktopShape::token_in(&inspected), Some(&*request().token));
        for env in [json!(null), json!([]), json!([format!("{TOKEN_VAR}short")])] {
            let inspected = json!({ "Config": { "Env": env } });
            assert_eq!(DesktopShape::token_in(&inspected), None);
        }
    }

    #[test]
    fn the_range_is_used_up_and_not_left() {
        let shape = shape_from(&[(RANGE_ENV, "192.168.7.0/28")]).unwrap();
        let networks: Vec<_> = (0..4)
            .map_while(|n| shape.subnet(n))
            .map(DesktopSubnet::cidr)
            .collect();
        assert_eq!(networks, ["192.168.7.0/29", "192.168.7.8/29"]);
        assert!(shape.subnet_of("192.168.7.16".parse().unwrap()).is_none());
        assert!(shape_from(&[(RANGE_ENV, "10.0.0.0/8")])
            .unwrap()
            .subnet((1 << 21) - 1)
            .is_some());
    }

    #[test]
    fn a_name_belongs_to_one_deployment() {
        let shape = shape();
        let id = "d".repeat(32);
        assert_eq!(shape.named(&shape.name(&id)), Some(id.as_str()));
        for name in [
            "cognia-dep1-desktop-x",
            "cognia-dep2-desktop-",
            "cognia-dep1-bundle-x",
        ] {
            assert_eq!(shape.named(name), None);
            assert_eq!(shape.named(&format!("{name}{id}")), None);
        }
    }

    #[test]
    fn unusable_settings_are_refused() {
        for (key, value) in [
            (IMAGE_ENV, "ghcr.io/acme/desktop:latest"),
            (IMAGE_ENV, "@sha256:aa"),
            (DEPLOYMENT_ENV, " "),
            (RANGE_ENV, "8.8.8.0/24"),
            (RANGE_ENV, "10.213.1.0/16"),
            (RANGE_ENV, "10.213.0.0/30"),
            (VOLUMES_DIR_ENV, "volumes"),
            (CPU_ENV, "0"),
            (MEMORY_ENV, "lots"),
        ] {
            assert!(
                shape_from(&[(key, value)]).unwrap_err().contains(key),
                "{key}={value}"
            );
        }
    }
}
