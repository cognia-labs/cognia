//! The sole authority to adopt a local Docker desktop is a native receipt.
//! Neither a Docker name, editable labels, nor a renderer connection row can
//! establish ownership. Save the immutable ID before starting any guest code.
use super::hardening::{A12ExpectedContainer, A12ObservedContainer, CuaMountSpec};
use super::lifecycle::{
    ContainerPolicy, DEFAULT_EXEC_USER, DEFAULT_MEMORY_MB, DEFAULT_PIDS_LIMIT, EXEC_USER_LABEL,
};
use super::registry::CuaSandboxRegistry;
use crate::automation::types::{AutomationError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub(super) const OWNER: &str = "cognia.cua.owner";
pub(super) const HOST: &str = "cognia.cua.host";
pub(super) const GENERATION: &str = "cognia.cua.generation";

fn deny(message: &'static str) -> AutomationError {
    AutomationError::PermissionDenied {
        reason: message.into(),
    }
}

fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn receipt_root() -> Result<PathBuf> {
    Ok(dirs::data_local_dir()
        .ok_or_else(|| deny("cua_local_storage_unavailable"))?
        .join("cognia")
        .join("cua-receipts"))
}

#[derive(Serialize, Deserialize)]
pub(super) struct Receipt {
    pub expected: A12ExpectedContainer,
    pub policy: ContainerPolicy,
    pub image: String,
    pub stream: bool,
}

impl Receipt {
    pub fn load(connection: &str, account: &str) -> Result<Self> {
        let path = receipt_root()?.join(hash(connection));
        let bytes = std::fs::read(path).map_err(|_| deny("cua_owner_receipt_missing"))?;
        let receipt: Self =
            serde_json::from_slice(&bytes).map_err(|_| deny("cua_owner_receipt_invalid"))?;
        if account.is_empty() || receipt.expected.account_id != hash(account) {
            return Err(deny("cua_account_mismatch"));
        }
        Ok(receipt)
    }

    pub fn save(&self, connection: &str) -> Result<()> {
        let path = receipt_root()?;
        let bytes = serde_json::to_vec(self).map_err(|_| deny("cua_owner_receipt_invalid"))?;
        std::fs::create_dir_all(&path)
            .and_then(|_| {
                cognia_core::fs_atomic::atomic_write_private_without_backup(
                    &path.join(hash(connection)),
                    &bytes,
                    "tmp",
                )
            })
            .map_err(|_| deny("cua_owner_receipt_write_failed"))
    }

    pub fn new(
        account: &str,
        daemon: String,
        image: String,
        policy: ContainerPolicy,
    ) -> Result<Self> {
        let cpu = policy
            .cpus
            .as_deref()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.);
        let memory = policy.memory_mb.unwrap_or_default();
        let pids = policy.pids_limit.unwrap_or_default();
        let defaults = ContainerPolicy::default();
        if account.is_empty()
            || daemon.is_empty()
            || image.is_empty()
            || image.starts_with('-')
            || !(cpu > 0. && cpu <= 2.)
            || !(1..=DEFAULT_MEMORY_MB).contains(&memory)
            || !(1..=DEFAULT_PIDS_LIMIT).contains(&pids)
            || !matches!(policy.network_mode.as_deref(), Some("none" | "bridge"))
            || policy.publish_addr != "127.0.0.1"
            || policy.entrypoint_user.is_some()
            || policy.exec_user.as_deref() != Some(DEFAULT_EXEC_USER)
            || !policy.no_new_privileges
            || !policy.read_only_rootfs
            || policy.cap_drop != defaults.cap_drop
            || policy.cap_add != defaults.cap_add
            || policy.writable_dirs != defaults.writable_dirs
            || policy.tmpfs_mounts != defaults.tmpfs_mounts
        {
            return Err(deny("cua_unsafe_container_policy"));
        }
        let mut mounts = Vec::new();
        if let Some(bind) = &policy.workspace_mount {
            let source = std::fs::canonicalize(&bind.host_path)
                .map_err(|_| deny("cua_workspace_invalid"))?;
            let target = Path::new(&bind.container_path);
            if !source.is_dir()
                || source.parent().is_none()
                || source != Path::new(&bind.host_path)
                || receipt_root()?.starts_with(&source)
                || source.starts_with(receipt_root()?)
                || !target.starts_with("/workspace")
                || target
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                || bind.container_path.contains(':')
            {
                return Err(deny("cua_workspace_invalid"));
            }
            mounts.push(CuaMountSpec {
                source: bind.host_path.clone(),
                target: bind.container_path.clone(),
                read_only: false,
            });
        }
        Ok(Self {
            expected: A12ExpectedContainer {
                account_id: hash(account),
                host_id: daemon,
                generation: rand::random::<u64>().max(1),
                container_id: String::new(),
                image_digest: String::new(),
                entrypoint_cmd: Vec::new(),
                exec_user: DEFAULT_EXEC_USER.into(),
                max_nano_cpus: (cpu * 1e9) as i64,
                max_memory_bytes: (memory * 1024 * 1024) as i64,
                max_pids_limit: pids as i64,
                expected_mounts: mounts,
                expected_network_mode: policy.network_mode.clone().unwrap_or_default(),
                expected_publish_addr: policy.publish_addr.clone(),
            },
            policy,
            image,
            stream: false,
        })
    }

    // The daemon assigns an anonymous volume ID at creation. Bind this single
    // fresh volume to the receipt once, before the first start.
    pub fn bind_home(&mut self, doc: &Value) -> Result<()> {
        let mounts = doc["Mounts"]
            .as_array()
            .ok_or_else(|| deny("cua_mounts_missing"))?;
        let home = mounts
            .iter()
            .find(|m| m["Destination"] == "/home/cua")
            .ok_or_else(|| deny("cua_home_missing"))?;
        if home["Type"] != "volume"
            || home["Driver"] != "local"
            || home["RW"] != true
            || !home["Name"]
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(deny("cua_home_invalid"));
        }
        self.expected.expected_mounts.push(mount(home)?);
        self.expected
            .expected_mounts
            .sort_by(|a, b| a.target.cmp(&b.target));
        Ok(())
    }

    pub fn verify(&self, daemon: &str, doc: &Value) -> Result<()> {
        let expected = &self.expected;
        let cfg = &doc["Config"];
        let host = &doc["HostConfig"];
        let labels = &cfg["Labels"];
        let ports = &host["PortBindings"];
        let live = &doc["NetworkSettings"];
        let network = &expected.expected_network_mode;
        let running = doc["State"]["Running"] == true;
        let ports_ok = |bindings: &Value| {
            let Some(bindings) = bindings.as_object() else {
                return network == "none" && bindings.is_null();
            };
            if network == "none" {
                return bindings.values().all(Value::is_null);
            }
            bindings.len() == if self.stream { 2 } else { 1 }
                && bindings.iter().all(|(port, rows)| {
                    (port == "8000/tcp" || self.stream && port == "8080/tcp")
                        && rows
                            .as_array()
                            .is_some_and(|rows| rows.len() == 1 && rows[0]["HostIp"] == "127.0.0.1")
                })
        };
        let nets = live["Networks"].as_object();
        let valid_network = match nets {
            Some(nets) if !nets.is_empty() => nets.len() == 1 && nets.contains_key(network),
            _ => !running,
        };
        let null_or_empty = |v: &Value| v.is_null() || v.as_array().is_some_and(Vec::is_empty);
        if daemon != expected.host_id
            || cfg["User"]
                .as_str()
                .is_none_or(|u| !matches!(u, "" | "0" | "root"))
            || !valid_network
            || !ports_ok(ports)
            || running && !ports_ok(&live["Ports"])
            || host["PublishAllPorts"] != false
            || host["Privileged"] != false
            || [
                "Devices",
                "DeviceRequests",
                "DeviceCgroupRules",
                "VolumesFrom",
            ]
            .iter()
            .any(|key| !null_or_empty(&host[*key]))
            || ["PidMode", "IpcMode", "UTSMode"].iter().any(|key| {
                host[*key] == "host"
                    || host[*key]
                        .as_str()
                        .is_some_and(|s| s.starts_with("container:"))
            })
            || host["RestartPolicy"]["Name"]
                .as_str()
                .is_none_or(|s| !matches!(s, "" | "no"))
            || labels["cognia.cua.image-id"] != expected.image_digest
            || labels["cognia.cua.image-reference"] != self.image
        {
            return Err(deny("cua_host_configuration_mismatch"));
        }
        let tmp = host["Tmpfs"]
            .as_object()
            .ok_or_else(|| deny("cua_tmpfs_missing"))?;
        if tmp.len() != self.policy.tmpfs_mounts.len()
            || self
                .policy
                .tmpfs_mounts
                .iter()
                .any(|s| tmp.get(s).and_then(Value::as_str) != Some(""))
        {
            return Err(deny("cua_tmpfs_mismatch"));
        }
        let mut mounts = doc["Mounts"]
            .as_array()
            .ok_or_else(|| deny("cua_mounts_missing"))?
            .iter()
            .map(mount)
            .collect::<Result<Vec<_>>>()?;
        mounts.sort_by(|a, b| a.target.cmp(&b.target));
        let mut command = vec![string(&doc["Path"])?];
        command.extend(strings(&doc["Args"])?);
        let cap_add = strings(&host["CapAdd"])?;
        if cap_add != self.policy.cap_add || strings(&host["CapDrop"])? != self.policy.cap_drop {
            return Err(deny("cua_capability_mismatch"));
        }
        let security_opts = strings(&host["SecurityOpt"])?;
        if security_opts.len() != 1 {
            return Err(deny("cua_security_options_mismatch"));
        }
        let observed = A12ObservedContainer {
            account_id: labels[OWNER].as_str().map(String::from),
            host_id: labels[HOST].as_str().map(String::from),
            generation: labels[GENERATION].as_str().and_then(|g| g.parse().ok()),
            container_id: string(&doc["Id"])?,
            image_digest: string(&doc["Image"])?,
            entrypoint_cmd: command,
            exec_user: labels[EXEC_USER_LABEL].as_str().map(String::from),
            nano_cpus: host["NanoCpus"].as_i64().unwrap_or(0),
            memory_bytes: host["Memory"].as_i64().unwrap_or(0),
            pids_limit: host["PidsLimit"].as_i64().unwrap_or(0),
            mounts,
            cap_add,
            cap_drop: strings(&host["CapDrop"])?,
            privileged: host["Privileged"] == true,
            devices: strings(&host["Devices"])?,
            network_mode: string(&host["NetworkMode"])?,
            // Offline connections use an app-owned IPv4 loopback listener.
            publish_addr: if network == "none" {
                "127.0.0.1".into()
            } else {
                string(&ports["8000/tcp"][0]["HostIp"])?
            },
            read_only_rootfs: host["ReadonlyRootfs"] == true,
            security_opts,
        };
        CuaSandboxRegistry::verify_a12_adoption(expected, &observed)
    }
}

fn string(value: &Value) -> Result<String> {
    value
        .as_str()
        .map(String::from)
        .ok_or_else(|| deny("cua_inspect_invalid"))
}
pub(super) fn strings(value: &Value) -> Result<Vec<String>> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    value
        .as_array()
        .ok_or_else(|| deny("cua_inspect_invalid"))?
        .iter()
        .map(string)
        .collect()
}
fn mount(v: &Value) -> Result<CuaMountSpec> {
    let target = string(&v["Destination"])?;
    if (target == "/home/cua" && v["Type"] != "volume")
        || (target != "/home/cua" && v["Type"] != "bind")
    {
        return Err(deny("cua_mount_type_mismatch"));
    }
    Ok(CuaMountSpec {
        source: string(&v["Source"])?,
        target,
        read_only: !v["RW"]
            .as_bool()
            .ok_or_else(|| deny("cua_mount_mode_missing"))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recorded_identity_and_full_docker_inspect_gate_cold_and_cached_admission() {
        let mut receipt = Receipt::new(
            "account-a",
            "daemon-a".into(),
            "img".into(),
            ContainerPolicy::default(),
        )
        .unwrap();
        let expected = &mut receipt.expected;
        expected.image_digest = format!("sha256:{}", "a".repeat(64));
        expected.container_id = "b".repeat(64);
        expected.entrypoint_cmd = vec!["/usr/bin/timeout".into(), "3590s".into(), "desktop".into()];
        let mut doc = json!({
            "Id":expected.container_id, "Image":expected.image_digest,
            "Path":"/usr/bin/timeout", "Args":["3590s","desktop"],
            "State":{"Running":true}, "NetworkSettings":{"Ports":{},"Networks":{"none":{}}},
            "Config":{"User":"","Labels": {
                (OWNER):expected.account_id,(HOST):expected.host_id,(GENERATION):expected.generation.to_string(),
                (EXEC_USER_LABEL):"cua","cognia.cua.image-id":expected.image_digest,"cognia.cua.image-reference":"img"
            }},
            "HostConfig":{
                "NetworkMode":"none","PublishAllPorts":false,"Privileged":false,"RestartPolicy":{"Name":"no"},
                "CapAdd":receipt.policy.cap_add,"CapDrop":["ALL"],"SecurityOpt":["no-new-privileges"],
                "NanoCpus":2_000_000_000_i64,"Memory":4_294_967_296_i64,"PidsLimit":512,"ReadonlyRootfs":true,
                "Tmpfs":{"/tmp":"","/run":"","/run/lock":"","/var/log":""}
            },
            "Mounts":[{"Type":"volume","Name":"c".repeat(64),"Driver":"local","Source":"/vol/data","Destination":"/home/cua","RW":true}]
        });
        receipt.bind_home(&doc).unwrap();
        receipt.verify("daemon-a", &doc).unwrap();
        assert!(receipt.verify("daemon-b", &doc).is_err());
        for (pointer, replacement) in [
            ("/Id", json!("x".repeat(64))),
            ("/Image", json!("sha256:abcd")),
            ("/Config/Labels/cognia.cua.owner", json!(hash("account-b"))),
            ("/Config/Labels/cognia.cua.generation", json!("0")),
            ("/Config/Labels/cognia.cua.exec-user", json!("root")),
            ("/Config/User", json!("other")),
            ("/Args", json!(["desktop"])),
            ("/HostConfig/Memory", json!(0)),
            ("/HostConfig/Privileged", json!(true)),
            ("/HostConfig/CapAdd", json!(["SYS_ADMIN"])),
            (
                "/HostConfig/SecurityOpt",
                json!(["no-new-privileges=false"]),
            ),
            ("/NetworkSettings/Networks", json!({"none":{}, "other":{}})),
            (
                "/NetworkSettings/Ports",
                json!({"8000/tcp":[{"HostIp":"0.0.0.0"}]}),
            ),
            ("/Mounts/0/Source", json!("/vol/other")),
            ("/Mounts/0/RW", json!(false)),
            ("/HostConfig/Tmpfs", json!({})),
        ] {
            let mut drifted = doc.clone();
            *drifted.pointer_mut(pointer).unwrap() = replacement;
            assert!(receipt.verify("daemon-a", &drifted).is_err(), "{pointer}");
        }
        doc["HostConfig"]["Devices"] = json!([{"PathOnHost":"/dev/foo"}]);
        assert!(receipt.verify("daemon-a", &doc).is_err());
    }

    #[test]
    fn unsafe_create_policies_are_rejected_before_docker_runs() {
        for policy in [
            ContainerPolicy {
                network_mode: Some("host".into()),
                ..Default::default()
            },
            ContainerPolicy {
                network_mode: None,
                ..Default::default()
            },
            ContainerPolicy {
                cpus: Some("NaN".into()),
                ..Default::default()
            },
            ContainerPolicy {
                memory_mb: None,
                ..Default::default()
            },
            ContainerPolicy {
                exec_user: Some("root".into()),
                ..Default::default()
            },
            ContainerPolicy {
                cap_add: vec!["SYS_ADMIN".into()],
                ..Default::default()
            },
            ContainerPolicy {
                publish_addr: "0.0.0.0".into(),
                ..Default::default()
            },
        ] {
            assert!(Receipt::new("owner", "daemon".into(), "image".into(), policy).is_err());
        }
    }
}
