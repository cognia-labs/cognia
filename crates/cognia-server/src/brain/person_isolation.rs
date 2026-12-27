//! The person brain needs exactly one Host endpoint. In its private network
//! namespace, keep the original TLS URL and bridge bytes through a socket
//! bound to this child. The relay cannot choose a different destination.

use std::path::Path;
use tokio::process::Command;

#[cfg(any(target_os = "linux", test))]
use std::{fs, path::PathBuf};

#[cfg(all(unix, any(target_os = "linux", test)))]
struct Relay {
    socket: PathBuf,
    worker: tokio::task::JoinHandle<()>,
}

#[cfg(all(unix, any(target_os = "linux", test)))]
impl Relay {
    fn start(port: u16) -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let directory = std::env::temp_dir().join(format!("brain-{}", uuid::Uuid::new_v4()));
        fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let socket = directory.join("host.sock");
        let listener = tokio::net::UnixListener::bind(&socket).inspect_err(|_| {
            let _ = fs::remove_dir(&directory);
        })?;
        let worker = tokio::spawn(async move {
            let mut active = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    result = listener.accept(), if active.len() < 64 => {
                        let Ok((mut local, _)) = result else { break };
                        active.spawn(async move {
                            if let Ok(mut stream) = tokio::net::TcpStream::connect(
                                (std::net::Ipv4Addr::LOCALHOST, port),
                            ).await {
                                let _ = tokio::io::copy_bidirectional(&mut local, &mut stream).await;
                            }
                        });
                    }
                    _ = active.join_next(), if !active.is_empty() => {}
                }
            }
        });
        Ok(Self { socket, worker })
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
impl Drop for Relay {
    fn drop(&mut self) {
        self.worker.abort();
        let _ = fs::remove_file(&self.socket);
        let _ = fs::remove_dir(self.socket.parent().expect("relay has a parent"));
    }
}

#[cfg(any(target_os = "linux", test))]
struct WorkerGroup(PathBuf);

#[cfg(any(target_os = "linux", test))]
impl WorkerGroup {
    fn create(root: &Path) -> std::io::Result<Self> {
        if !root.is_absolute() || root.canonicalize()? != root {
            return Err(std::io::Error::other("invalid delegated cgroup root"));
        }
        let path = root.join(format!("member-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)?;
        let group = Self(path);
        for (name, value) in [
            ("cpu.max", "100000 100000"),
            ("memory.max", "536870912"),
            ("memory.swap.max", "0"),
            ("memory.oom.group", "1"),
            ("pids.max", "96"),
        ] {
            use std::io::Write;
            let file = group.0.join(name);
            // Never create regular files in place of missing controllers.
            fs::File::options()
                .write(true)
                .open(&file)?
                .write_all(value.as_bytes())?;
            if fs::read_to_string(&file)?.trim() != value {
                return Err(std::io::Error::other("worker cgroup limit mismatch"));
            }
        }
        fs::File::options()
            .write(true)
            .open(group.0.join("cgroup.kill"))?;
        Ok(group)
    }
}

#[cfg(any(target_os = "linux", test))]
impl Drop for WorkerGroup {
    fn drop(&mut self) {
        use std::io::Write;
        if let Ok(mut kill) = fs::File::options()
            .write(true)
            .open(self.0.join("cgroup.kill"))
        {
            let _ = kill.write_all(b"1");
        }
        let _ = fs::remove_dir(&self.0);
    }
}

pub(super) struct Isolation {
    #[cfg(target_os = "linux")]
    _relay: Relay,
    #[cfg(target_os = "linux")]
    _group: WorkerGroup,
}

// TLS credentials and tokens remain in the child environment. Listen only in
// the new namespace and forward to the single socket the Host placed there.
#[cfg(any(target_os = "linux", test))]
const LOOPBACK: &str = r#"
import { createServer, connect } from 'node:net'
const server = createServer(local => {
  const host = connect('/run/cognia/host.sock')
  local.on('error', () => host.destroy())
  host.on('error', () => local.destroy())
  local.pipe(host).pipe(local)
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(Number(new URL(process.env.COGNIA_SERVER_URL).port), '127.0.0.1', resolve)
})
server.unref()
"#;

#[cfg(any(target_os = "linux", test))]
fn profile(
    data: &Path,
    account: &str,
    certificate: &Path,
    socket: &Path,
) -> Result<Vec<String>, String> {
    use base64::Engine;
    let alias = account
        .strip_prefix("pb_")
        .filter(|s| s.len() == 24 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("invalid person identity")?;
    let generation = data
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|name| name.strip_prefix("ep"))
        .and_then(|name| name.split_once("_gen"))
        .is_some_and(|(epoch, generation)| {
            [epoch, generation]
                .iter()
                .all(|n| n.parse::<u64>().is_ok_and(|n| n > 0))
        });
    if !generation
        || !data
            .parent()
            .is_some_and(|p| p.ends_with(Path::new("persons").join(account)))
        || !data.is_dir()
        || data.canonicalize().ok().as_deref() != Some(data)
        || !certificate.is_file()
        || certificate.is_symlink()
    {
        return Err("person partition or public certificate unavailable".into());
    }

    // Each namespace gets its own non-root uid/gid mapping. Only this
    // generation's data is writable. Generic interactive bwrap profiles also
    // mount /etc, /opt and /usr, which may contain Host-only configuration.
    let uid =
        (65_536 + u32::from_str_radix(&alias[..7], 16).map_err(|e| e.to_string())?).to_string();
    let mut args: Vec<String> = [
        "--unshare-user",
        "--unshare-pid",
        "--unshare-net",
        "--unshare-ipc",
        "--unshare-uts",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--uid",
        &uid,
        "--gid",
        &uid,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--tmpfs",
        "/run",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    for path in [
        "/usr/lib",
        "/lib",
        "/lib64",
        "/usr/share/zoneinfo",
        "/etc/ld.so.cache",
        "/etc/ssl/certs",
        "/etc/localtime",
        "/etc/passwd",
        "/etc/group",
        "/etc/nsswitch.conf",
    ] {
        args.extend(["--ro-bind-try".into(), path.into(), path.into()]);
    }
    for (source, dest) in [
        (Path::new("/usr/local/bin/node"), "/usr/local/bin/node"),
        (Path::new("/app/brain"), "/app/brain"),
        (certificate, "/run/cognia/tls.pem"),
        (socket, "/run/cognia/host.sock"),
    ] {
        args.extend([
            "--ro-bind".into(),
            source.to_str().ok_or("invalid mount path")?.into(),
            dest.into(),
        ]);
    }
    args.extend([
        "--bind".into(),
        data.to_str().ok_or("invalid partition path")?.into(),
        "/member".into(),
        "--chdir".into(),
        "/member".into(),
        "--".into(),
        "/usr/local/bin/node".into(),
        "--max-old-space-size=320".into(),
        "--import".into(),
        format!(
            "data:text/javascript;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(LOOPBACK)
        ),
    ]);
    Ok(args)
}

#[cfg(target_os = "linux")]
impl Isolation {
    pub(super) fn prepare(
        data: &Path,
        account: &str,
        entry: &Path,
        certificate: Option<&Path>,
        url: &str,
    ) -> Result<(Command, Self), String> {
        if entry != Path::new("/app/brain/cli.mjs") {
            return Err("isolated person worker requires the immutable server image brain".into());
        }
        let port = url
            .strip_prefix("https://127.0.0.1:")
            .and_then(|port| port.parse::<u16>().ok())
            .filter(|port| *port != 0)
            .ok_or("invalid person worker endpoint")?;
        let relay = Relay::start(port).map_err(|e| format!("person bridge: {e}"))?;
        let args = profile(
            data,
            account,
            certificate.ok_or("missing public certificate")?,
            &relay.socket,
        )?;
        let mut command = Command::new("/usr/bin/bwrap");
        command.env_clear();
        // Person brains execute code even on a control-only Host. A parent
        // container limit cannot protect one member from another.
        let root = std::env::var_os("COGNIA_PERSON_CGROUP_ROOT")
            .ok_or("COGNIA_PERSON_CGROUP_ROOT requires an isolated cgroup v2 delegation")?;
        let group = WorkerGroup::create(Path::new(&root))
            .map_err(|e| format!("person worker cgroup: {e}"))?;
        let membership = fs::File::options()
            .write(true)
            .open(group.0.join("cgroup.procs"))
            .map_err(|e| format!("person cgroup membership: {e}"))?;
        cognia_exec_sandbox::proc_group::prepare_private_worker(&mut command, membership)
            .map_err(|e| format!("worker isolation setup: {e}"))?;
        command.args(args);
        Ok((
            command,
            Self {
                _relay: relay,
                _group: group,
            },
        ))
    }
}

#[cfg(not(target_os = "linux"))]
impl Isolation {
    pub(super) fn prepare(
        _: &Path,
        _: &str,
        _: &Path,
        _: Option<&Path>,
        _: &str,
    ) -> Result<(Command, Self), String> {
        Err("isolated multi-tenant person workers require Linux".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_worker_mounts_only_its_own_generation_and_no_control_sockets() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let account = "pb_0123456789abcdef01234567";
        let data = base.join("persons").join(account).join("ep1_gen1");
        fs::create_dir_all(&data).unwrap();
        let certificate = base.join("tls.pem");
        fs::write(&certificate, "fixture").unwrap();
        let socket = base.join("host.sock");
        let args = profile(&data, account, &certificate, &socket).unwrap();
        for flag in [
            "--unshare-user",
            "--unshare-pid",
            "--unshare-net",
            "--unshare-uts",
            "--unshare-ipc",
        ] {
            assert!(args.iter().any(|arg| arg == flag));
        }
        let writes: Vec<_> = args
            .windows(3)
            .filter(|triple| triple[0] == "--bind")
            .collect();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0][1], data.to_str().unwrap());
        assert_eq!(writes[0][2], "/member");
        assert!(!args
            .iter()
            .any(|arg| arg.contains("docker") || arg == "/etc" || arg == "/data"));
        assert!(profile(&data, "pb_bbcdef0123456789abcdef01", &certificate, &socket).is_err());
        assert!(profile(data.parent().unwrap(), account, &certificate, &socket).is_err());
        assert!(WorkerGroup::create(&base).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bridge_is_per_child_and_relay_lifetime_is_bounded_by_the_guard() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = Relay::start(server.local_addr().unwrap().port()).unwrap();
        let path = relay.socket.clone();
        let mut client = tokio::net::UnixStream::connect(&path).await.unwrap();
        let (mut stream, _) = server.accept().await.unwrap();
        stream.write_all(b"frame").await.unwrap();
        let mut frame = [0; 5];
        client.read_exact(&mut frame).await.unwrap();
        assert_eq!(&frame, b"frame");
        drop(relay);
        assert!(tokio::net::UnixStream::connect(path).await.is_err());
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(2), client.read(&mut frame))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }
}
