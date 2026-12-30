//! Private desktop channel to a locally enrolled, separately installed Node Host.
//! No executable, plugin, profile path or credentials come from the webview.
use cognia_core::process_probe::background_command;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, process::Stdio, sync::LazyLock, time::Duration};
use tauri::{ipc::Channel, Manager, WebviewWindow};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Enrollment {
    node: PathBuf,
    entry: PathBuf,
    home: PathBuf,
    plugin_id: String,
    #[serde(skip)]
    installed: Option<(PathBuf, String)>,
}

fn private_file(path: &std::path::Path) -> Result<Vec<u8>, String> {
    let info = path
        .symlink_metadata()
        .map_err(|_| "Missing desktop Host configuration")?;
    if !path.is_absolute() || !info.is_file() || info.len() > 1024 * 1024 {
        return Err("Invalid desktop Host configuration".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if info.permissions().mode() & 0o077 != 0 {
            return Err("Desktop Host configuration must be private".into());
        }
    }
    std::fs::read(path).map_err(|_| "Cannot read desktop Host configuration".into())
}

fn enrollment() -> Result<Option<Enrollment>, String> {
    let Some(path) = std::env::var_os("COGNIA_WORKFLOW_HOST") else {
        return Ok(None);
    };
    let config: Enrollment = serde_json::from_slice(&private_file(&PathBuf::from(path))?)
        .map_err(|_| "Invalid desktop Host enrollment")?;
    if !config.node.is_absolute()
        || !config.entry.is_absolute()
        || !config.home.is_absolute()
        || config.plugin_id.is_empty()
        || config.plugin_id.starts_with('-')
    {
        return Err("Invalid desktop Host paths".into());
    }
    Ok(Some(config))
}

fn primary(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Primary desktop required".into());
    }
    Ok(())
}

fn project(rows: Vec<Value>, plugin: &str, now: u64) -> Vec<Value> {
    rows.into_iter()
        .filter_map(|row| {
            // The CLI only pairs profiles that have a recovery journal.
            let directory = row.get("coordinationDirectory")?.as_str()?;
            if !directory.starts_with('.')
                || directory.len() < 2
                || directory.eq_ignore_ascii_case(".git")
                || !directory[1..]
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                || row.get("pluginId")?.as_str()? != plugin
                || row.get("expiresAt")?.as_u64()? <= now
            {
                return None;
            }
            Some(
                json!({"id":row.get("id")?.as_str()?, "label":row.get("label")?.as_str()?,
            "providerId":plugin, "propose":row.get("propose")?.as_bool()?}),
            )
        })
        .collect()
}

#[tauri::command]
pub async fn task_workspace_workflow_choices(window: WebviewWindow) -> Result<Vec<Value>, String> {
    primary(&window)?;
    tauri::async_runtime::spawn_blocking(move || workspace_choices(&window))
        .await
        .map_err(|_| "Cannot load workflow profiles")?
}

fn installed_digest(root: &std::path::Path, id: &str) -> Option<(PathBuf, String)> {
    if id.is_empty()
        || id.len() > 128
        || !id.as_bytes()[0].is_ascii_alphanumeric() && !id.starts_with('_')
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return None;
    }
    let dir = root.canonicalize().ok()?.join(id);
    if !dir.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let read = |name: &str, limit: u64| {
        let file = dir.join(name);
        let meta = file.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > limit {
            return None;
        }
        std::fs::read(file).ok()
    };
    let manifest = read("plugin.json", 1024 * 1024)?;
    let parsed: Value = serde_json::from_slice(&manifest).ok()?;
    let runtime = &parsed["runtimeCompatibility"]["headless"];
    if parsed["id"] != id
        || parsed["type"] != "frontend"
        || parsed["main"] != "index.mjs"
        || runtime["availability"] != "supported"
        || runtime["entrypoint"] != "index.mjs"
    {
        return None;
    }
    let code = read("index.mjs", 32 * 1024 * 1024)?;
    let hash = Sha256::new()
        .chain_update(manifest)
        .chain_update([0])
        .chain_update(code)
        .finalize();
    Some((dir, hex::encode(hash)))
}

fn workflow_hosts(window: &WebviewWindow) -> Result<Vec<(Enrollment, Vec<Value>)>, String> {
    let legacy = enrollment()?;
    let Some(home) = legacy
        .as_ref()
        .map(|c| c.home.clone())
        .or_else(cognia_core::home::cognia_home)
    else {
        return Ok(vec![]);
    };
    let file = home.join("workflow-workspaces.json");
    if !file
        .try_exists()
        .map_err(|_| "Cannot inspect workspace profiles")?
    {
        return Ok(vec![]);
    }
    let rows: Vec<Value> =
        serde_json::from_slice(&private_file(&file)?).map_err(|_| "Invalid workspace profiles")?;
    if rows.len() > 100 {
        return Err("Too many profiles".into());
    }
    let now = std::time::UNIX_EPOCH
        .elapsed()
        .map_err(|_| "Invalid time")?
        .as_millis() as u64;
    if let Some(config) = legacy {
        let choices = project(rows, &config.plugin_id, now);
        return Ok(vec![(config, choices)]);
    }
    let root = window
        .path()
        .data_dir()
        .map_err(|_| "No data directory")?
        .join("cognia/plugins");
    let base = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri")
    } else {
        window
            .path()
            .resource_dir()
            .map_err(|_| "Missing resources")?
    };
    let entry = base.join("resources/sidecar/workflow-host/cognia-agent.mjs");
    let mut hosts = vec![];
    let mut seen = std::collections::HashSet::new();
    for row in &rows {
        let Some(id) = row["pluginId"].as_str() else {
            continue;
        };
        if !seen.insert(id) {
            continue;
        }
        let Some((dir, hash)) = installed_digest(&root, id) else {
            continue;
        };
        let mut choices = project(
            rows.iter()
                .filter(|r| {
                    r.get("desktopPackageSha256").is_none() || r["desktopPackageSha256"] == hash
                })
                .cloned()
                .collect(),
            id,
            now,
        );
        for choice in &mut choices {
            choice["packageSha256"] = json!(&hash);
        }
        if choices.is_empty() {
            continue;
        }
        if !entry.is_file() {
            return Err("Missing bundled workflow Host".into());
        }
        hosts.push((
            Enrollment {
                node: cognia_core::node_runtime::node_executable()
                    .map_err(|_| "Desktop Node unavailable")?,
                home: home.clone(),
                entry: entry.clone(),
                plugin_id: id.to_owned(),
                installed: Some((dir, hash)),
            },
            choices,
        ));
    }
    Ok(hosts)
}

fn workspace_choices(window: &WebviewWindow) -> Result<Vec<Value>, String> {
    Ok(workflow_hosts(window)?
        .into_iter()
        .flat_map(|(_, choices)| choices)
        .collect())
}

const MAX_FRAME: usize = 16 * 1024 * 1024;

async fn next_packet(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
) -> bool {
    buf.clear();
    let result = reader
        .take((MAX_FRAME + 1) as u64)
        .read_until(b'\n', buf)
        .await;
    result.is_ok() && buf.last() == Some(&b'\n')
}

async fn pipe_output(output: impl AsyncRead + Unpin, frames: Channel<Value>) {
    let mut reader = BufReader::new(output);
    let mut line = Vec::new();
    while next_packet(&mut reader, &mut line).await {
        let Ok(value) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if value.get("kind").is_some() && frames.send(value).is_err() {
            break;
        }
    }
}

type Ports = HashMap<String, mpsc::Sender<String>>;
static PORTS: LazyLock<Mutex<Ports>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[tauri::command]
pub async fn task_workspace_workflow_open(
    window: WebviewWindow,
    key: String,
    binding: Value,
    provider_id: String,
    package_sha256: Option<String>,
    frames: Channel<Value>,
) -> Result<(), String> {
    primary(&window)?;
    let config = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        Ok(workflow_hosts(&window)?
            .into_iter()
            .find(|(c, choices)| {
                c.plugin_id == provider_id
                    && !choices.is_empty()
                    && c.installed.as_ref().map(|(_, hash)| hash) == package_sha256.as_ref()
            })
            .map(|(c, _)| c))
    })
    .await
    .map_err(|_| "Cannot load workflow Host")??
    .ok_or("No workflow Host")?;
    let payload = binding.to_string();
    if key.len() != 36 || binding["kind"] != "bind" || payload.len() > 262144 {
        return Err("Invalid desktop binding".into());
    }
    let (tx, mut rx) = mpsc::channel::<String>(32);
    tx.try_send(payload).map_err(|_| "Desktop channel closed")?;
    let mut child = {
        let mut ports = PORTS.lock();
        if ports.contains_key(&key) || ports.len() >= 8 {
            return Err("Desktop channel unavailable".into());
        }
        let mut command = Command::from(background_command(config.node));
        command
            .env_remove("COGNIA_WORKFLOW_PROVIDER")
            .env_remove("COGNIA_WORKFLOW_PLUGIN_DIR")
            .env_remove("COGNIA_WORKFLOW_PACKAGE_SHA256");
        if let Some((dir, hash)) = config.installed {
            command.env("COGNIA_WORKFLOW_PROVIDER", &config.plugin_id);
            command
                .env("COGNIA_WORKFLOW_PLUGIN_DIR", dir)
                .env("COGNIA_WORKFLOW_PACKAGE_SHA256", hash);
        }
        let proc = command
            .arg(config.entry)
            .args([
                "workflow-chat",
                "--trust-frontend",
                &config.plugin_id,
                "--desktop",
            ])
            .current_dir(&config.home)
            .env("COGNIA_HOME", &config.home)
            .env_remove("NODE_OPTIONS")
            .env_remove("COGNIA_WORKFLOW_HOST")
            .env_remove("COGNIA_AGENT_DEBUG")
            .env_remove("COGNIA_AGENT_DEBUG_SESSION_ID")
            .env_remove("COGNIA_AGENT_DEBUG_ENDPOINT_FILE")
            .env_remove("COGNIA_CLI_ENDPOINT_FILE")
            .env_remove("COGNIA_ROLE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "Cannot start workflow Host")?;
        ports.insert(key.clone(), tx);
        proc
    };
    tauri::async_runtime::spawn(async move {
        let mut input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        // Drain stdout even when the child is applying backpressure to stdin.
        let writes = async {
            while let Ok(Some(mut frame)) =
                tokio::time::timeout(Duration::from_secs(1800), rx.recv()).await
            {
                if frame.is_empty() {
                    break;
                }
                frame.push('\n');
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(12),
                        input.write_all(frame.as_bytes())
                    )
                    .await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
        };
        tokio::select! {
            _=writes=>{},
            _=pipe_output(output,frames.clone())=>{},
        }
        PORTS.lock().remove(&key);
        drop(input);
        let _ = frames.send(json!({"kind":"closed"}));
        if tokio::time::timeout(Duration::from_secs(12), child.wait())
            .await
            .is_err()
        {
            let _ = child.kill().await;
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn task_workspace_workflow_send(
    window: WebviewWindow,
    key: String,
    frame: Option<Value>,
) -> Result<(), String> {
    primary(&window)?;
    let Some(frame) = frame else {
        if let Some(tx) = PORTS.lock().get(&key) {
            tx.try_send(String::new())
                .map_err(|_| "Desktop channel busy")?;
        }
        return Ok(());
    };
    let data = frame.to_string();
    if data.len() > 400000 {
        return Err("Oversize workflow frame".into());
    }
    PORTS
        .lock()
        .get(&key)
        .ok_or("Desktop channel missing")?
        .try_send(data)
        .map_err(|_| "Desktop channel closed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn install_only_matches_confined_and_declared_headless_entries() {
        let root = std::env::temp_dir().join(format!("workflow-test-{}", std::process::id()));
        let dir = root.join("p");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("plugin.json"),r#"{"id":"p","type":"frontend","main":"index.mjs","runtimeCompatibility":{"headless":{"availability":"supported","entrypoint":"index.mjs"}}}"#).unwrap();
        assert!(installed_digest(&root, "p").is_none());
        std::fs::write(dir.join("index.mjs"), "ok").unwrap();
        let (_, hash) = installed_digest(&root, "p").unwrap();
        assert!(installed_digest(&dir, "../p").is_none());
        std::fs::write(dir.join("index.mjs"), "changed").unwrap();
        assert_ne!(hash, installed_digest(&root, "p").unwrap().1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn reads_complete_packets_and_bounds_unterminated_frames() {
        let mut data = b"{}\npartial".as_slice();
        let mut buf = Vec::new();
        assert!(next_packet(&mut data, &mut buf).await);
        assert_eq!(buf, b"{}\n");
        assert!(!next_packet(&mut data, &mut buf).await);
        let oversized = vec![b'a'; MAX_FRAME + 8];
        let mut stream = oversized.as_slice();
        assert!(!next_packet(&mut stream, &mut buf).await);
        assert_eq!(stream.len(), 7);
    }
    #[test]
    fn only_offer_unexpired_enrolled_choices_without_host_details() {
        let good = json!({"id":"id","label":"label","pluginId":"p","propose":false,"expiresAt":99,"root":"/private","coordinationDirectory":".claims"});
        let mut missing = good.clone();
        missing
            .as_object_mut()
            .unwrap()
            .remove("coordinationDirectory");
        assert!(project(vec![missing], "p", 2).is_empty());
        let mut expired = good.clone();
        expired["expiresAt"] = json!(2);
        let mut foreign = good.clone();
        foreign["pluginId"] = json!("q");
        assert_eq!(
            project(vec![good, expired, foreign], "p", 2),
            vec![json!({"id":"id","label":"label","providerId":"p","propose":false})]
        );
    }
}
