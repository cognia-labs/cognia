//! Owner-managed persistent SSH profiles for headless `cognia-server` Hosts (D1.4).
//!
//! Previously `TerminalHost::ssh_profiles` could only be populated by a desktop
//! renderer over the local owner socket, leaving headless `cognia-server` Hosts
//! unable to hold or dial their own intranet SSH profiles.
//!
//! This store persists secret-free SSH host metadata atomically under
//! `<data_dir>/host-ssh-profiles.json` (`0o600` on Unix) so an owner (`host.admin`)
//! can list, create/update, and delete Host-scoped SSH profiles cleanly isolated
//! from any desktop's local `ssh-N` profile namespace.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::ssh::{
    HostKeyTrustPolicy, SshAuthMethod, SshJumpHop, SshSpawnRequest, SshTransportKind,
};

const FILE_NAME: &str = "host-ssh-profiles.json";
const MAX_HOST_SSH_PROFILES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostSshJumpHop {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
}

/// Secret-free SSH host profile owned by a headless `cognia-server` Host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostSshProfileRecord {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `"password" | "privateKey" | "agent"`
    pub auth_method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub jump_chain: Vec<HostSshJumpHop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostSshProfilesFile {
    version: u32,
    profiles: Vec<HostSshProfileRecord>,
}

fn parse_auth_method(raw: &str) -> Result<SshAuthMethod, String> {
    match raw.trim() {
        "password" => Ok(SshAuthMethod::Password),
        "privateKey" => Ok(SshAuthMethod::PrivateKey),
        "agent" => Ok(SshAuthMethod::Agent),
        other => Err(format!("unsupported SSH auth method: {other}")),
    }
}

fn validate_profile_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("SSH profile id must be 1..=64 characters".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return Err("SSH profile id contains invalid characters".into());
    }
    Ok(())
}

impl HostSshProfileRecord {
    pub fn to_spawn_request(&self) -> Result<SshSpawnRequest, String> {
        validate_profile_id(&self.id)?;
        let auth_method = parse_auth_method(&self.auth_method)?;
        let mut jump_chain = Vec::with_capacity(self.jump_chain.len());
        for hop in &self.jump_chain {
            jump_chain.push(SshJumpHop {
                host: hop.host.trim().to_string(),
                port: hop.port,
                username: hop.username.trim().to_string(),
                auth_method: parse_auth_method(&hop.auth_method)?,
                credential_ref: hop.credential_ref.clone(),
                private_key_path: hop.private_key_path.clone(),
            });
        }
        let req = SshSpawnRequest {
            host: self.host.trim().to_string(),
            port: self.port,
            username: self.username.trim().to_string(),
            auth_method,
            credential_ref: self.credential_ref.clone(),
            private_key_path: self.private_key_path.clone(),
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: self.id.trim().to_string(),
            display_name: self.name.trim().to_string(),
            jump_chain,
            // Synchronized Host profiles never carry forwarding rules (ADR-0082 §9).
            local_forwards: Vec::new(),
            remote_forwards: Vec::new(),
            dynamic_forwards: Vec::new(),
            proxy_command: self.proxy_command.clone(),
            transport: SshTransportKind::Russh,
            otp_code: None,
            host_key_trust_policy: HostKeyTrustPolicy::AutoLearn,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        };
        req.validate()?;
        Ok(req)
    }
}

fn storage_path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn load_host_ssh_profiles(data_dir: &Path) -> Result<Vec<HostSshProfileRecord>, String> {
    let path = storage_path(data_dir);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|error| format!("failed to read host SSH profiles: {error}"))?;
    let parsed: HostSshProfilesFile = serde_json::from_str(&raw)
        .map_err(|error| format!("invalid host SSH profiles JSON: {error}"))?;
    Ok(parsed.profiles)
}

fn save_host_ssh_profiles(
    data_dir: &Path,
    profiles: &[HostSshProfileRecord],
) -> Result<(), String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("failed to create host SSH profile dir: {error}"))?;
    let path = storage_path(data_dir);
    let tmp = path.with_file_name(format!(
        ".{FILE_NAME}.tmp.{}",
        uuid::Uuid::new_v4().simple()
    ));
    let body = serde_json::to_string_pretty(&HostSshProfilesFile {
        version: 1,
        profiles: profiles.to_vec(),
    })
    .map_err(|error| format!("failed to encode host SSH profiles: {error}"))?;
    let write = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    })();
    if let Err(error) = write {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("failed to save host SSH profiles: {error}"));
    }
    Ok(())
}

pub fn upsert_host_ssh_profile(
    data_dir: &Path,
    mut record: HostSshProfileRecord,
) -> Result<HostSshProfileRecord, String> {
    // Validate before touching disk.
    let _ = record.to_spawn_request()?;
    record.id = record.id.trim().to_string();
    record.name = record.name.trim().to_string();
    record.host = record.host.trim().to_string();
    record.username = record.username.trim().to_string();
    record.updated_at = now_ms();

    let mut profiles = load_host_ssh_profiles(data_dir)?;
    if let Some(slot) = profiles.iter_mut().find(|p| p.id == record.id) {
        *slot = record.clone();
    } else {
        if profiles.len() >= MAX_HOST_SSH_PROFILES {
            return Err(format!(
                "host SSH profile limit ({MAX_HOST_SSH_PROFILES}) reached"
            ));
        }
        profiles.push(record.clone());
    }
    save_host_ssh_profiles(data_dir, &profiles)?;
    Ok(record)
}

pub fn delete_host_ssh_profile(data_dir: &Path, id: &str) -> Result<bool, String> {
    validate_profile_id(id)?;
    let mut profiles = load_host_ssh_profiles(data_dir)?;
    let before = profiles.len();
    profiles.retain(|p| p.id != id.trim());
    let removed = profiles.len() != before;
    if removed {
        save_host_ssh_profiles(data_dir, &profiles)?;
    }
    Ok(removed)
}

pub fn load_host_ssh_spawn_map(
    data_dir: &Path,
) -> Result<HashMap<String, SshSpawnRequest>, String> {
    let profiles = load_host_ssh_profiles(data_dir)?;
    let mut map = HashMap::with_capacity(profiles.len());
    for record in profiles {
        if let Ok(req) = record.to_spawn_request() {
            map.insert(record.id, req);
        }
    }
    Ok(map)
}

/// Push the current Host-owned SSH profiles into the local `terminal-host`
/// daemon if it is running so newly upserted/deleted profiles take effect
/// immediately without restarting the Host. Best-effort when the terminal-host
/// socket is not up yet (boot will load the persisted file).
pub async fn sync_host_ssh_profiles_to_local_terminal_host(data_dir: &Path) {
    let profiles = match load_host_ssh_profiles(data_dir) {
        Ok(list) => list,
        Err(error) => {
            log::warn!("host-ssh-profiles: failed to load profiles for live sync: {error}");
            return;
        }
    };
    let wire_profiles: Vec<serde_json::Value> = profiles
        .iter()
        .filter_map(|record| {
            record.to_spawn_request().ok().map(|request| {
                serde_json::json!({
                    "profileId": record.id,
                    "request": request,
                })
            })
        })
        .collect();
    let endpoint = crate::terminal_host_service::default_terminal_host_endpoint();
    let mut stream = match crate::terminal_host_service::try_connect_terminal_host_as(
        &endpoint,
        crate::host::ClientIdentity::local("host-admin-ssh-profiles"),
    )
    .await
    {
        Ok(s) => s,
        Err(_) => return,
    };
    let payload = match serde_json::to_vec(&serde_json::json!({ "sshProfiles": wire_profiles })) {
        Ok(bytes) => bytes,
        Err(error) => {
            log::warn!("host-ssh-profiles: failed to encode live sync payload: {error}");
            return;
        }
    };
    let frame = crate::protocol::TerminalFrame::command(
        crate::protocol::FrameKind::Hello,
        uuid::Uuid::nil(),
        0,
        payload,
    );
    if let Err(error) = crate::host_client::request_over_host_stream(&mut stream, frame).await {
        log::warn!("host-ssh-profiles: live sync to terminal-host failed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str) -> HostSshProfileRecord {
        HostSshProfileRecord {
            id: id.into(),
            name: "Intranet DB".into(),
            host: "10.0.5.12".into(),
            port: 22,
            username: "ops".into(),
            auth_method: "agent".into(),
            private_key_path: None,
            credential_ref: None,
            jump_chain: Vec::new(),
            proxy_command: None,
            updated_at: 0,
        }
    }

    #[test]
    fn round_trips_validates_and_deletes_host_ssh_profiles() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(load_host_ssh_profiles(dir.path()).unwrap().is_empty());

        let saved = upsert_host_ssh_profile(dir.path(), sample("host:intranet-1")).unwrap();
        assert!(saved.updated_at > 0);
        let list = load_host_ssh_profiles(dir.path()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "host:intranet-1");

        let map = load_host_ssh_spawn_map(dir.path()).unwrap();
        assert!(map.contains_key("host:intranet-1"));
        assert!(map["host:intranet-1"].local_forwards.is_empty());

        assert!(delete_host_ssh_profile(dir.path(), "host:intranet-1").unwrap());
        assert!(!delete_host_ssh_profile(dir.path(), "host:intranet-1").unwrap());
        assert!(load_host_ssh_profiles(dir.path()).unwrap().is_empty());

        // Reject invalid profile ids.
        let mut bad = sample("../escape");
        bad.host = "10.0.5.12".into();
        assert!(upsert_host_ssh_profile(dir.path(), bad).is_err());
    }
}
