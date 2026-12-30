//! Windows v2 runner boundary. Roots remain deliberately inert until a signed
//! filesystem enforcement project ships. Admission precedes target launch;
//! capability probing never launches the requested command.

use async_trait::async_trait;
use cognia_core::process_probe::background_command;
#[cfg(windows)]
use cognia_core::process_probe::run_probe;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

use crate::filesystem_plan::FilesystemPlan;
use crate::traits::SandboxedExec;
use crate::types::{
    NetworkAllowlistProbe, NetworkAllowlistState, NetworkPolicy, NetworkReport, SandboxCommand,
    SandboxError, SandboxHealth, SandboxPolicy, SandboxResult, WindowsCapabilities,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const CAPABILITY_BYTES: u64 = 16_384;
/// Runner path plus a SHA-256 of its bytes: metadata alone cannot tell a
/// same-size replacement that kept its mtime from the probed binary.
type CacheKey = (PathBuf, [u8; 32]);
type CapabilityCache = HashMap<CacheKey, WindowsCapabilities>;
static CAPABILITIES: OnceLock<Mutex<CapabilityCache>> = OnceLock::new();

#[derive(Debug, Clone, Default)]
pub struct WindowsSandboxBackend {
    // Only unit tests may choose an installation directory; production has no
    // cwd, PATH, environment or user-writable marker override.
    #[cfg(test)]
    install_dir: Option<PathBuf>,
    #[cfg(test)]
    wsl_bwrap_override: Option<bool>,
}

/// Translate an absolute Windows path (e.g. `C:\Users\alice\repo`) or already
/// POSIX WSL path (`/mnt/c/...`) into a safe WSL2 mount path.
///
/// Strictly fails closed on UNC paths (`\\server\share`), relative paths,
/// control characters, NUL bytes, or `..` parent traversal segments.
pub fn windows_path_to_wsl(path: &Path) -> Result<String, SandboxError> {
    let raw = path.to_str().ok_or_else(|| SandboxError::InvalidPolicy {
        reason: "non-UTF-8 path cannot be mapped into WSL2 bwrap".into(),
    })?;
    if raw.is_empty()
        || raw
            .bytes()
            .any(|b| b == 0 || b == b'\n' || b == b'\r' || b < 0x20)
    {
        return Err(SandboxError::InvalidPolicy {
            reason: "control characters are forbidden in WSL2 bwrap paths".into(),
        });
    }
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err(SandboxError::InvalidPolicy {
            reason: format!("UNC path '{raw}' is not allowed in WSL2 bwrap"),
        });
    }
    let normalized = raw.replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.iter().any(|segment| *segment == "..") {
        return Err(SandboxError::InvalidPolicy {
            reason: format!("parent traversal '..' is forbidden in WSL2 bwrap path '{raw}'"),
        });
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        if bytes.len() > 2 && bytes[2] != b'/' {
            return Err(SandboxError::InvalidPolicy {
                reason: format!("drive-relative Windows path '{raw}' is forbidden in WSL2 bwrap"),
            });
        }
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = normalized[2..].trim_start_matches('/');
        if rest.is_empty() {
            return Ok(format!("/mnt/{drive}"));
        }
        let cleaned: Vec<&str> = rest
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        return Ok(if cleaned.is_empty() {
            format!("/mnt/{drive}")
        } else {
            format!("/mnt/{drive}/{}", cleaned.join("/"))
        });
    }
    if normalized.starts_with('/') {
        let cleaned: Vec<&str> = normalized
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        return Ok(format!("/{}", cleaned.join("/")));
    }
    Err(SandboxError::InvalidPolicy {
        reason: format!("relative path '{raw}' cannot be mapped into WSL2 bwrap"),
    })
}

// Windows cannot pass a Linux descriptor through wsl.exe. Compile the shared
// syscall policy in the guest and pass the filter to bwrap itself. All caller
// data stays in argv. Missing bindings or unsupported syscalls fail before exec.
const WSL_FILTER: &str = r#"import errno, os, seccomp, sys
policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
for name in sys.argv[1].split(","):
    policy.add_rule(seccomp.ERRNO(errno.EPERM), name)
program = os.fdopen(os.memfd_create("cognia-wsl-filter"), "w+b")
policy.export_bpf(program)
if os.fstat(program.fileno()).st_size == 0:
    raise RuntimeError("empty seccomp filter")
program.seek(0)
os.dup2(program.fileno(), 3)
os.set_inheritable(3, True)
os.execv(sys.argv[2], sys.argv[2:])
"#;

fn filtered_wsl_bwrap() -> Vec<String> {
    vec![
        "--exec".into(),
        "/usr/bin/python3".into(),
        "-I".into(),
        "-c".into(),
        WSL_FILTER.into(),
        crate::BLOCKED_SYSCALLS.join(","),
        "/usr/bin/bwrap".into(),
        "--seccomp".into(),
        "3".into(),
    ]
}

/// Build the `wsl.exe` argument list that runs `command` inside WSL2 `bwrap`
/// with strict mount isolation and optional `--unshare-net` (Wave 3 / D3.3).
///
/// Fails closed on `NetworkPolicy::Allowlist` (WSL2 `bwrap` has no Windows
/// host egress proxy bridge yet; use local Docker for allowlists).
fn is_within_mounted_tree(candidate: &str, mounted: &[&str]) -> bool {
    let norm = |s: &str| {
        s.replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    };
    let target = norm(candidate);
    if target.is_empty() {
        return false;
    }
    mounted.iter().any(|root| {
        let base = norm(root);
        if base.is_empty() {
            return false;
        }
        target == base
            || (target.starts_with(&base) && target.as_bytes().get(base.len()) == Some(&b'/'))
    })
}

fn is_unc_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    raw.starts_with(r"\\") || raw.starts_with("//")
}

fn wsl_resource_limits(policy: &SandboxPolicy) -> Option<String> {
    let SandboxPolicy::Bash {
        max_cpu_seconds,
        max_memory_mb,
        max_processes,
        ..
    } = policy
    else {
        return None;
    };
    let mut parts = Vec::new();
    if *max_cpu_seconds > 0 {
        parts.push(format!("ulimit -t {max_cpu_seconds}"));
    }
    if *max_memory_mb > 0 {
        let kb = u64::from(*max_memory_mb).saturating_mul(1024);
        parts.push(format!("ulimit -v {kb}"));
    }
    if *max_processes > 0 {
        parts.push(format!("ulimit -u {max_processes}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

pub fn build_wsl_bwrap_args(
    command: &SandboxCommand,
    policy: &SandboxPolicy,
    filesystem: &FilesystemPlan,
) -> Result<Vec<String>, SandboxError> {
    let network = network_request(policy);
    if network == "allowlist" {
        return Err(unavailable(
            "windows_wsl2_bwrap_allowlist_unenforced: WSL2 bwrap enforces network Off or On only; use local Docker for egress allowlists",
        ));
    }
    if command.argv.is_empty() {
        return Err(SandboxError::InvalidPolicy {
            reason: "empty argv".into(),
        });
    }
    let mut args = filtered_wsl_bwrap();
    args.extend([
        "--unshare-user".to_string(),
        "--unshare-ipc".to_string(),
        "--unshare-uts".to_string(),
        "--cap-drop".to_string(),
        "ALL".to_string(),
        "--unshare-pid".to_string(),
        "--die-with-parent".to_string(),
        "--new-session".to_string(),
        "--proc".to_string(),
        "/proc".to_string(),
        "--dev".to_string(),
        "/dev".to_string(),
        "--tmpfs".to_string(),
        "/tmp".to_string(),
        "--ro-bind".to_string(),
        "/usr".to_string(),
        "/usr".to_string(),
        "--ro-bind".to_string(),
        "/bin".to_string(),
        "/bin".to_string(),
        "--ro-bind-try".to_string(),
        "/lib".to_string(),
        "/lib".to_string(),
        "--ro-bind-try".to_string(),
        "/lib64".to_string(),
        "/lib64".to_string(),
        "--ro-bind".to_string(),
        "/etc".to_string(),
        "/etc".to_string(),
    ]);
    if network == "off" {
        args.push("--unshare-net".to_string());
    }
    for root in &filesystem.readable_trees {
        let wsl = windows_path_to_wsl(Path::new(root))?;
        args.push("--ro-bind".to_string());
        args.push(wsl.clone());
        args.push(wsl);
    }
    for root in &filesystem.writable_trees {
        let wsl = windows_path_to_wsl(Path::new(root))?;
        args.push("--bind".to_string());
        args.push(wsl.clone());
        args.push(wsl);
    }
    for file in &filesystem.writable_files {
        let wsl = windows_path_to_wsl(Path::new(file))?;
        args.push("--bind".to_string());
        args.push(wsl.clone());
        args.push(wsl);
    }
    if !filesystem.private_scratch.is_empty() {
        let wsl_scratch = windows_path_to_wsl(Path::new(&filesystem.private_scratch))?;
        args.push("--bind".to_string());
        args.push(wsl_scratch.clone());
        args.push(wsl_scratch);
    }
    // Re-deny protected credential/VCS paths ONLY when they sit inside a tree
    // that was actually mounted into the sandbox; binding unrelated host paths
    // (such as `C:\Windows` or `~/.codex`) would expose host files read-only.
    let mut mounted_trees: Vec<&str> = Vec::new();
    mounted_trees.extend(filesystem.readable_trees.iter().map(String::as_str));
    mounted_trees.extend(filesystem.writable_trees.iter().map(String::as_str));
    mounted_trees.extend(filesystem.writable_files.iter().map(String::as_str));
    if !filesystem.private_scratch.is_empty() {
        mounted_trees.push(filesystem.private_scratch.as_str());
    }
    for denied in &filesystem.deny_write {
        if !is_within_mounted_tree(denied, &mounted_trees) {
            continue;
        }
        let dest = windows_path_to_wsl(Path::new(denied))?;
        args.extend(["--ro-bind-try".to_owned(), dest.clone(), dest]);
    }
    for denied in &filesystem.deny_read {
        let path = Path::new(denied);
        let dest = windows_path_to_wsl(path)?;
        if path.is_file() {
            args.extend(["--ro-bind".to_owned(), "/dev/null".to_owned(), dest]);
        } else {
            args.extend([
                "--tmpfs".to_owned(),
                dest.clone(),
                "--remount-ro".to_owned(),
                dest,
            ]);
        }
    }
    let wsl_cwd = windows_path_to_wsl(&command.cwd)?;
    args.push("--chdir".to_string());
    args.push(wsl_cwd);
    args.push("--clearenv".to_string());
    args.push("--setenv".to_string());
    args.push("PATH".to_string());
    args.push("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string());
    for (key, value) in &command.env {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            continue;
        }
        args.push("--setenv".to_string());
        args.push(key.clone());
        args.push(value.clone());
    }
    args.push("--".to_string());
    if let Some(ulimits) = wsl_resource_limits(policy) {
        args.push("/bin/sh".to_string());
        args.push("-c".to_string());
        args.push(format!("{ulimits}; exec \"$@\""));
        args.push("cognia-wsl-limit".to_string());
    }
    args.extend(command.argv.iter().cloned());
    Ok(args)
}

/// How long the answer of [`probe_wsl_bwrap`] or [`probe_docker`] is reused. The
/// settings page asks every five seconds and each command asks once more. A
/// stale answer only fails the command it lets through: nothing runs without
/// the program that confines it.
const TOOL_PROBE_TTL: Duration = Duration::from_secs(30);
/// The first call after a sign-in starts the WSL virtual machine.
#[cfg(windows)]
const TOOL_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// One program's last answer. Locked while it is asked, so callers that ask
/// together start it once.
struct ToolProbe(Mutex<Option<(Instant, bool)>>);

impl ToolProbe {
    const fn new() -> Self {
        Self(Mutex::new(None))
    }

    fn ask(&self, max_age: Duration, probe: impl FnOnce() -> bool) -> bool {
        let mut last = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, answer)) = *last {
            if at.elapsed() < max_age {
                return answer;
            }
        }
        let answer = probe();
        *last = Some((Instant::now(), answer));
        answer
    }
}

static WSL_BWRAP: ToolProbe = ToolProbe::new();
static DOCKER: ToolProbe = ToolProbe::new();

#[cfg(windows)]
fn probe_wsl_bwrap() -> bool {
    let mut command = background_command("wsl.exe");
    command
        .args(filtered_wsl_bwrap())
        .args([
            "--unshare-user",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--unshare-net",
            "--cap-drop",
            "ALL",
            "--ro-bind",
            "/",
            "/",
            "--",
            "/usr/bin/true",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    run_probe(command, TOOL_PROBE_TIMEOUT).is_ok_and(|output| output.status.success())
}

#[cfg(not(windows))]
fn probe_wsl_bwrap() -> bool {
    false
}

#[cfg(windows)]
fn probe_docker() -> bool {
    let mut command = background_command("docker");
    command
        .args(["info", "--format", "{{.ServerVersion}}"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    run_probe(command, TOOL_PROBE_TIMEOUT).is_ok_and(|output| output.status.success())
}

#[cfg(not(windows))]
fn probe_docker() -> bool {
    false
}

impl WindowsSandboxBackend {
    pub fn new() -> Self {
        Self::default()
    }

    fn runner_path(&self) -> Result<PathBuf, SandboxError> {
        #[cfg(test)]
        if let Some(dir) = &self.install_dir {
            return trusted_runner_path(dir, &dir.join("cognia-sandbox-runner.exe"));
        }
        let exe = std::env::current_exe().map_err(|e| unavailable(e.to_string()))?;
        let dir = exe
            .parent()
            .ok_or_else(|| unavailable("executable has no parent"))?;
        trusted_runner_path(dir, &dir.join("cognia-sandbox-runner.exe"))
    }

    fn capabilities(&self) -> Result<WindowsCapabilities, SandboxError> {
        let runner = self.runner_path()?;
        cached_capabilities(&runner, probe_capabilities).map_err(unavailable)
    }

    fn wsl_bwrap_available(&self) -> bool {
        self.wsl_bwrap_answer(TOOL_PROBE_TTL)
    }

    fn wsl_bwrap_answer(&self, max_age: Duration) -> bool {
        #[cfg(test)]
        if let Some(flag) = self.wsl_bwrap_override {
            return flag;
        }
        WSL_BWRAP.ask(max_age, probe_wsl_bwrap)
    }

    /// [`Self::wsl_bwrap_available`] for an async caller: the probe blocks.
    async fn wsl_bwrap_ready(&self) -> bool {
        let backend = self.clone();
        tokio::task::spawn_blocking(move || backend.wsl_bwrap_available())
            .await
            .unwrap_or(false)
    }

    async fn run_via_wsl_bwrap(
        &self,
        command: &SandboxCommand,
        policy: &SandboxPolicy,
        filesystem: &FilesystemPlan,
        cancel: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Result<SandboxResult, SandboxError> {
        let args = build_wsl_bwrap_args(command, policy, filesystem)?;
        let host_timeout = if command.timeout.is_zero() {
            Duration::from_secs(300)
        } else {
            command.timeout
        };
        let mut result = crate::capture_process_group(
            Command::from(background_command("wsl.exe")).args(&args),
            command.stdin.as_deref(),
            host_timeout,
            cancel,
        )
        .await?;
        result.network = match policy {
            SandboxPolicy::Bash {
                network: NetworkPolicy::Off,
                ..
            } => NetworkReport {
                requested: Some(NetworkPolicy::Off),
                effective: Some(NetworkPolicy::Off),
                mechanism: Some("wsl2-bwrap-unshare-net".into()),
            },
            _ => network_report(policy),
        };
        Ok(result)
    }
}

/// What went wrong, without the error kind's own prefix: the dispatcher puts
/// `last_error` inside a `SetupRequired`, which adds that prefix itself.
fn cause(error: &SandboxError) -> String {
    match error {
        SandboxError::SetupRequired { reason } | SandboxError::Unavailable { reason } => {
            reason.clone()
        }
        other => other.to_string(),
    }
}

fn unavailable(reason: impl Into<String>) -> SandboxError {
    SandboxError::Unavailable {
        reason: reason.into(),
    }
}

/// Only called for the host's newly created private scratch directory, after
/// admission. A Low integrity child cannot write a default Medium directory.
/// LABEL_SECURITY_INFORMATION changes the integrity label without relaxing
/// the existing owner or DACL, and never relabels a caller-provided root.
#[cfg(windows)]
fn mark_private_scratch_low_integrity(path: &Path) -> Result<(), SandboxError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, BOOL, PCWSTR};
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW,
        SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        GetSecurityDescriptorSacl, ACL, LABEL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    };

    let failure = |error| unavailable(format!("private scratch integrity unavailable: {error}"));
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // The constant SDDL contains one Low mandatory-label ACE, denying write-up.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            w!("S:(ML;;NW;;;LW)"),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
    }
    .map_err(failure)?;
    let result = (|| {
        let mut present = BOOL::default();
        let mut defaulted = BOOL::default();
        let mut sacl: *mut ACL = std::ptr::null_mut();
        unsafe { GetSecurityDescriptorSacl(descriptor, &mut present, &mut sacl, &mut defaulted) }
            .map_err(failure)?;
        if !present.as_bool() || sacl.is_null() {
            return Err(unavailable(
                "private scratch integrity unavailable: missing label ACL",
            ));
        }
        let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            SetNamedSecurityInfoW(
                PCWSTR(name.as_ptr()),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                None,
                None,
                None,
                Some(sacl.cast_const()),
            )
        }
        .ok()
        .map_err(failure)
    })();
    // The ACL borrows descriptor storage; free only after the setter returns,
    // including every error path after descriptor conversion succeeded.
    unsafe {
        let _ = LocalFree(Some(HLOCAL(descriptor.0)));
    }
    result
}

/// A symlink/reparse point cannot redirect the bundled runner out of the
/// canonical installation directory. The legacy setup marker is a timestamp,
/// not an installation-path authority, and cannot authorize another location.
fn trusted_runner_path(install_dir: &Path, candidate: &Path) -> Result<PathBuf, SandboxError> {
    let install = install_dir
        .canonicalize()
        .map_err(|e| unavailable(format!("runner install directory: {e}")))?;
    let runner = candidate
        .canonicalize()
        .map_err(|e| SandboxError::SetupRequired {
            reason: format!("Windows sandbox runner missing beside the host executable: {e}"),
        })?;
    if runner.parent() != Some(install.as_path()) || !runner.is_file() {
        return Err(unavailable("untrusted_windows_sandbox_runner_path: runner must reside in the host installation directory"));
    }
    Ok(runner)
}

fn runner_fingerprint(runner: &Path) -> Result<[u8; 32], String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(runner).map_err(|e| e.to_string())?;
    Ok(Sha256::digest(&bytes).into())
}

fn cached_capabilities(
    runner: &Path,
    probe: impl FnOnce(&Path) -> Result<WindowsCapabilities, String>,
) -> Result<WindowsCapabilities, String> {
    let key = (runner.to_path_buf(), runner_fingerprint(runner)?);
    let cache = CAPABILITIES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(cached) = cache.lock().map_err(|e| e.to_string())?.get(&key).cloned() {
        return Ok(cached);
    }
    let result = probe(runner);
    // A report belongs to the bytes that produced it; a runner replaced while
    // the probe ran is neither cached nor trusted.
    if runner_fingerprint(runner)? != key.1 {
        return Err("windows_runner_capabilities_unavailable: runner changed during probe".into());
    }
    let mut cache = cache.lock().map_err(|e| e.to_string())?;
    cache.retain(|existing, _| existing.0 != key.0);
    if let Ok(capabilities) = &result {
        cache.insert(key, capabilities.clone());
    }
    result
}

fn parse_capabilities(bytes: &[u8]) -> Result<WindowsCapabilities, String> {
    let capabilities: WindowsCapabilities = serde_json::from_slice(bytes)
        .map_err(|e| format!("windows_runner_capabilities_invalid: {e}"))?;
    if !capabilities.protocol_versions.contains(&2)
        || !capabilities.restricted_token
        || !capabilities.low_integrity
        || !capabilities.job_object
        || capabilities.network_enforcement != "unconfined"
        || (!capabilities.filesystem_enforcement && capabilities.filesystem_reason.is_empty())
    {
        return Err("windows_runner_capabilities_unsupported: v2 and token/integrity/job guarantees required".into());
    }
    Ok(capabilities)
}

fn probe_capabilities(runner: &Path) -> Result<WindowsCapabilities, String> {
    use std::io::Read;
    let mut child = background_command(runner)
        .arg("--capabilities-v2")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("windows_runner_capabilities_unavailable: {e}"))?;
    let started = Instant::now();
    // A capability report fits in the pipe. Oversize or wedged probes are
    // killed at the same deadline, without unbounded buffering or threads.
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(10))
            }
            result => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("windows_runner_capabilities_unavailable: probe timeout/wait failure: {result:?}"));
            }
        }
    };
    if !status.success() {
        return Err(format!(
            "windows_runner_capabilities_unavailable: probe exited {status}"
        ));
    }
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or("capability stdout missing")?
        .take(CAPABILITY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > CAPABILITY_BYTES as usize {
        return Err("windows_runner_capabilities_invalid: oversized report".into());
    }
    parse_capabilities(&bytes)
}

fn admit(
    capabilities: &WindowsCapabilities,
    filesystem: &FilesystemPlan,
    network: &str,
) -> Result<(), SandboxError> {
    if filesystem.has_roots() && !capabilities.filesystem_enforcement {
        return Err(unavailable("windows_filesystem_roots_unenforced: filesystem roots are inert; not confined (minifilter is a separate project)"));
    }
    if matches!(network, "off" | "allowlist") {
        return Err(unavailable(format!(
            "windows_network_unenforced: {network} cannot be enforced; network not restricted"
        )));
    }
    Ok(())
}

fn network_request(policy: &SandboxPolicy) -> &'static str {
    match policy {
        SandboxPolicy::Bash { network, .. } => match network {
            NetworkPolicy::Off => "off",
            NetworkPolicy::On => "on",
            NetworkPolicy::Allowlist { .. } => "allowlist",
        },
        _ => "unspecified",
    }
}

fn network_report(policy: &SandboxPolicy) -> NetworkReport {
    NetworkReport {
        requested: match policy {
            SandboxPolicy::Bash { network, .. } => Some(network.clone()),
            _ => None,
        },
        effective: Some(NetworkPolicy::On),
        mechanism: Some("unconfined".into()),
    }
}

#[derive(serde::Serialize)]
#[serde(deny_unknown_fields)]
struct RunnerEnvelope<'a> {
    protocol: u32,
    request: RunnerRequest<'a>,
}

#[derive(serde::Serialize)]
#[serde(deny_unknown_fields)]
struct RunnerRequest<'a> {
    argv: &'a [String],
    cwd: String,
    env: &'a BTreeMap<String, String>,
    timeout_seconds: u64,
    limits: RunnerLimits,
    network: &'static str,
    filesystem: FilesystemPlan,
}

#[derive(serde::Serialize)]
#[serde(deny_unknown_fields)]
struct RunnerLimits {
    max_memory_mb: u32,
    max_job_memory_mb: u32,
    max_cpu_seconds: u32,
    max_processes: u32,
}

fn build_runner_payload<'a>(
    command: &'a SandboxCommand,
    policy: &SandboxPolicy,
    filesystem: FilesystemPlan,
) -> RunnerEnvelope<'a> {
    let (max_memory_mb, max_cpu_seconds, max_processes) = match policy {
        SandboxPolicy::Bash {
            max_memory_mb,
            max_cpu_seconds,
            max_processes,
            ..
        } => (*max_memory_mb, *max_cpu_seconds, *max_processes),
        _ => (0, 0, 0),
    };
    RunnerEnvelope {
        protocol: 2,
        request: RunnerRequest {
            argv: &command.argv,
            cwd: command.cwd.to_string_lossy().into_owned(),
            env: &command.env,
            timeout_seconds: command
                .timeout
                .as_secs()
                .saturating_add(u64::from(command.timeout.subsec_nanos() != 0)),
            limits: RunnerLimits {
                max_memory_mb,
                max_job_memory_mb: 0,
                max_cpu_seconds,
                max_processes,
            },
            network: network_request(policy),
            filesystem,
        },
    }
}

#[derive(serde::Deserialize)]
struct RunnerOutput {
    exit_code: i32,
    stdout: String,
    stderr: String,
    duration_ms: u64,
    timed_out: bool,
    stdout_truncated: bool,
    stderr_truncated: bool,
    confinement: RunnerConfinement,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunnerConfinement {
    network_requested: String,
    network_enforced: String,
}

#[async_trait]
impl SandboxedExec for WindowsSandboxBackend {
    async fn run(
        &self,
        command: SandboxCommand,
        policy: SandboxPolicy,
    ) -> Result<SandboxResult, SandboxError> {
        self.run_cancellable(command, policy, None).await
    }

    async fn run_cancellable(
        &self,
        mut command: SandboxCommand,
        policy: SandboxPolicy,
        cancel: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Result<SandboxResult, SandboxError> {
        crate::env::filter_env(&mut command.env);
        // Reserve a private per-run scratch path; it is never interpreted as
        // permission to ignore the policy's explicit filesystem roots.
        let scratch = tempfile::Builder::new()
            .prefix("cognia-windows-sandbox-")
            .tempdir()
            .map_err(|e| unavailable(format!("private scratch unavailable: {e}")))?;
        let home = dirs::home_dir().ok_or_else(|| unavailable("home directory unavailable"))?;
        let mut runtime_reads = Vec::new();
        if let Some(root) = std::env::var_os("SystemRoot") {
            runtime_reads.push(PathBuf::from(root));
        }
        if let Some(path) = std::env::var_os("PATH") {
            runtime_reads.extend(
                std::env::split_paths(&path).filter(|p| p.is_absolute() && !is_unc_path(p)),
            );
        }
        let filesystem =
            FilesystemPlan::from_policy(&policy, &home, &runtime_reads, scratch.path())?;
        // Prefer WSL2 bwrap when available and filesystem roots or network-off
        // isolation are requested (D3.3). Otherwise fail closed if neither
        // WSL2 bwrap nor a capable Windows runner can enforce the policy.
        let needs_wsl_confinement =
            filesystem.has_roots() || matches!(network_request(&policy), "off" | "allowlist");
        if needs_wsl_confinement && self.wsl_bwrap_ready().await {
            return self
                .run_via_wsl_bwrap(&command, &policy, &filesystem, cancel)
                .await;
        }
        let runner = match self.runner_path() {
            Ok(path) => path,
            Err(err) => {
                if self.wsl_bwrap_ready().await {
                    return self
                        .run_via_wsl_bwrap(&command, &policy, &filesystem, cancel)
                        .await;
                }
                return Err(err);
            }
        };
        let capabilities = self.capabilities()?;
        admit(&capabilities, &filesystem, network_request(&policy))?;
        if command.stdin.is_some() {
            return Err(unavailable(
                "windows_runner_stdin_unsupported: v2 stdin carries the request",
            ));
        }
        if cancel.is_some() {
            return Err(unavailable(
                "native Windows runner does not support cancellation",
            ));
        }
        #[cfg(windows)]
        mark_private_scratch_low_integrity(scratch.path())?;
        let payload = build_runner_payload(&command, &policy, filesystem);
        let serialised = serde_json::to_vec(&payload).map_err(|e| SandboxError::BackendFailed {
            reason: e.to_string(),
        })?;
        // Cover stdin delivery and output wait too. A zero timeout uses the
        // runner's finite five-minute default, never an infinite host wait.
        let host_timeout = if command.timeout.is_zero() {
            315
        } else {
            command
                .timeout
                .as_secs()
                .saturating_add(u64::from(command.timeout.subsec_nanos() != 0))
                .saturating_add(15)
        };
        let child = Command::from(background_command(&runner))
            .arg("--protocol-v2")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| SandboxError::BackendFailed {
                reason: format!("spawn {runner:?}: {e}"),
            })?;
        let operation = async {
            let mut child = child;
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| std::io::Error::other("runner stdin missing"))?;
            stdin.write_all(&serialised).await?;
            stdin.shutdown().await?;
            drop(stdin);
            child.wait_with_output().await
        };
        let output = timeout(Duration::from_secs(host_timeout), operation)
            .await
            .map_err(|_| SandboxError::Timeout {
                seconds: host_timeout,
            })?
            .map_err(|e| SandboxError::BackendFailed {
                reason: format!("runner transport failed: {e}"),
            })?;
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if output.status.code() == Some(3) {
                unavailable(reason)
            } else {
                SandboxError::BackendFailed {
                    reason: format!("runner exited {}: {reason}", output.status),
                }
            });
        }
        let parsed: RunnerOutput =
            serde_json::from_slice(&output.stdout).map_err(|e| SandboxError::BackendFailed {
                reason: format!("parse v2 runner output: {e}"),
            })?;
        if parsed.confinement.network_enforced != "unconfined"
            || parsed.confinement.network_requested != network_request(&policy)
        {
            return Err(SandboxError::BackendFailed {
                reason: "runner network evidence does not match the admitted request".into(),
            });
        }
        let (stdout, stdout_truncated) = crate::output::truncate_utf8(
            parsed.stdout,
            crate::output::MAX_OUTPUT_BYTES,
            parsed.stdout_truncated,
        );
        let (stderr, stderr_truncated) = crate::output::truncate_utf8(
            parsed.stderr,
            crate::output::MAX_OUTPUT_BYTES,
            parsed.stderr_truncated,
        );
        Ok(SandboxResult {
            network: network_report(&policy),
            exit_code: parsed.exit_code,
            stdout,
            stderr,
            duration: Duration::from_millis(parsed.duration_ms),
            timed_out: parsed.timed_out,
            stdout_truncated,
            stderr_truncated,
        })
    }

    fn is_available(&self) -> bool {
        self.wsl_bwrap_available() || self.runner_path().is_ok()
    }

    async fn first_time_setup(&self) -> Result<(), SandboxError> {
        // The user may have installed it a moment ago.
        if self.wsl_bwrap_answer(Duration::ZERO) {
            return Ok(());
        }
        self.capabilities().map(|_| ())
    }

    fn health(&self) -> SandboxHealth {
        if self.wsl_bwrap_available() {
            return SandboxHealth {
                available: true,
                backend: "windows-wsl2-bwrap".into(),
                version: env!("CARGO_PKG_VERSION").into(),
                last_error: String::new(),
                windows_capabilities: self.capabilities().ok(),
            };
        }
        let capabilities = self.capabilities();
        let docker_hint = if DOCKER.ask(TOOL_PROBE_TTL, probe_docker) {
            " (local Docker detected: enable local Docker container sandboxes for isolated execution, or install WSL2 + bwrap + python3-seccomp)"
        } else {
            " (fail-closed: install Docker Desktop or WSL2 + bwrap + python3-seccomp for Windows sandbox confinement)"
        };
        SandboxHealth {
            available: capabilities.is_ok(),
            backend: "windows-cognia-sandbox".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            last_error: capabilities
                .as_ref()
                .err()
                .map(|e| format!("{}{docker_hint}", cause(e)))
                .unwrap_or_default(),
            windows_capabilities: capabilities.ok(),
        }
    }

    async fn probe_confinement(&self) -> crate::types::ProbeReport {
        if self.wsl_bwrap_answer(Duration::ZERO) {
            return crate::types::ProbeReport {
                backend: "windows-wsl2-bwrap".into(),
                confined: true,
                detail: "confined via WSL2 bubblewrap (mount + PID + seccomp + --unshare-net; egress allowlists require local Docker)".into(),
                network_allowlist: NetworkAllowlistProbe {
                    state: NetworkAllowlistState::Unavailable,
                    detail: "windows_wsl2_bwrap_allowlist_unenforced: use local Docker for egress allowlists".into(),
                },
            };
        }
        // No target is needed to demonstrate a known capability refusal.
        // Keep this distinct from a crashed runner in the active health UI.
        let detail = match self.capabilities() {
            Ok(capabilities) if !capabilities.filesystem_enforcement => {
                "not confined: windows_filesystem_roots_unenforced; filesystem enforcement is inert (enable local Docker or install WSL2 + bwrap + python3-seccomp)"
                    .into()
            }
            Ok(_) => "not confined: windows_network_unenforced; network Off is unavailable (enable local Docker or install WSL2 + bwrap + python3-seccomp)".into(),
            Err(error) => format!("not confined: {error} (fail-closed: enable local Docker or install WSL2 + bwrap + python3-seccomp)"),
        };
        crate::types::ProbeReport {
            backend: "windows-cognia-sandbox".into(),
            confined: false,
            detail,
            network_allowlist: self.probe_network_allowlist().await,
        }
    }

    async fn probe_network_allowlist(&self) -> NetworkAllowlistProbe {
        NetworkAllowlistProbe {
            state: NetworkAllowlistState::Unavailable,
            detail: "windows_network_unenforced: network not restricted".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_private_scratch_has_low_integrity_and_missing_path_refuses() {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{PCWSTR, PWSTR};
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Authorization::{
            ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW,
            SDDL_REVISION_1, SE_FILE_OBJECT,
        };
        use windows::Win32::Security::{LABEL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};

        let scratch = tempfile::tempdir().unwrap();
        mark_private_scratch_low_integrity(scratch.path()).unwrap();
        let name: Vec<u16> = scratch
            .path()
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(name.as_ptr()),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut descriptor,
            )
        }
        .ok()
        .unwrap();
        let mut sddl = PWSTR::null();
        let converted = unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                SDDL_REVISION_1,
                LABEL_SECURITY_INFORMATION,
                &mut sddl,
                None,
            )
        };
        unsafe {
            let _ = LocalFree(Some(HLOCAL(descriptor.0)));
        }
        converted.unwrap();
        let label = unsafe { sddl.to_string() };
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sddl.0.cast())));
        }
        assert!(label.unwrap().contains("(ML;;NW;;;LW)"));
        assert!(matches!(
            mark_private_scratch_low_integrity(&scratch.path().join("missing")),
            Err(SandboxError::Unavailable { .. })
        ));
    }

    fn capabilities() -> WindowsCapabilities {
        parse_capabilities(br#"{"protocolVersions":[2],"filesystemEnforcement":false,"filesystemReason":"windows_filesystem_roots_unenforced","networkEnforcement":"unconfined","restrictedToken":true,"lowIntegrity":true,"jobObject":true}"#).unwrap()
    }
    fn plan() -> FilesystemPlan {
        FilesystemPlan {
            readable_trees: vec![],
            writable_trees: vec![],
            writable_files: vec![],
            deny_read: vec![],
            deny_write: vec![],
            runtime_reads: vec![],
            private_scratch: "C:\\scratch".into(),
        }
    }
    fn policy(network: NetworkPolicy) -> SandboxPolicy {
        SandboxPolicy::Bash {
            writable: vec![],
            readable: vec![],
            network,
            max_cpu_seconds: 5,
            max_memory_mb: 128,
            max_processes: 96,
        }
    }
    #[test]
    fn windows_capability_parsing_fails_closed() {
        let value = serde_json::to_value(capabilities()).unwrap();
        for key in value.as_object().unwrap().keys() {
            let mut missing = value.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(
                parse_capabilities(&serde_json::to_vec(&missing).unwrap()).is_err(),
                "{key}"
            );
        }
        let mut extra = value.clone();
        extra["unknown"] = true.into();
        assert!(parse_capabilities(&serde_json::to_vec(&extra).unwrap()).is_err());
        let mut old = value;
        old["protocolVersions"] = serde_json::json!([1]);
        assert!(parse_capabilities(&serde_json::to_vec(&old).unwrap()).is_err());
    }
    #[test]
    fn windows_roots_are_intentionally_inert_and_refused() {
        for field in ["read", "write", "file"] {
            let mut fs = plan();
            match field {
                "read" => fs.readable_trees.push("C:\\work".into()),
                "write" => fs.writable_trees.push("C:\\work".into()),
                _ => fs.writable_files.push("C:\\work\\a.txt".into()),
            }
            let error = admit(&capabilities(), &fs, "on").unwrap_err();
            assert!(matches!(error, SandboxError::Unavailable { .. }));
            assert!(error
                .to_string()
                .contains("windows_filesystem_roots_unenforced"));
        }
    }
    #[test]
    fn windows_off_and_allowlist_refused_on_reports_unrestricted() {
        for network in ["off", "allowlist"] {
            assert!(matches!(
                admit(&capabilities(), &plan(), network),
                Err(SandboxError::Unavailable { .. })
            ));
        }
        assert!(admit(&capabilities(), &plan(), "on").is_ok());
        let evidence = network_report(&policy(NetworkPolicy::On));
        assert_eq!(evidence.effective, Some(NetworkPolicy::On));
        assert_eq!(evidence.mechanism.as_deref(), Some("unconfined"));
    }
    #[test]
    fn windows_payload_is_complete_nested_v2() {
        let command = SandboxCommand {
            argv: vec!["whoami".into()],
            cwd: PathBuf::from("C:\\work"),
            env: BTreeMap::from([("FOO".into(), "bar".into())]),
            stdin: None,
            timeout: Duration::from_secs(42),
        };
        let value = serde_json::to_value(build_runner_payload(
            &command,
            &policy(NetworkPolicy::On),
            plan(),
        ))
        .unwrap();
        assert_eq!(value["protocol"], 2);
        assert_eq!(value["request"]["env"]["FOO"], "bar");
        assert_eq!(value["request"]["timeout_seconds"], 42);
        assert_eq!(
            value["request"]["limits"],
            serde_json::json!({"max_memory_mb":128,"max_job_memory_mb":0,"max_cpu_seconds":5,"max_processes":96})
        );
        assert!(value["request"]["filesystem"].is_object());
    }
    #[test]
    fn windows_runner_must_resolve_inside_installation() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let good = install.path().join("runner.exe");
        let bad = outside.path().join("runner.exe");
        std::fs::write(&good, "runner").unwrap();
        std::fs::write(&bad, "runner").unwrap();
        assert!(trusted_runner_path(install.path(), &good).is_ok());
        assert!(matches!(
            trusted_runner_path(install.path(), &bad),
            Err(SandboxError::Unavailable { .. })
        ));
        #[cfg(unix)]
        {
            let link = install.path().join("escape.exe");
            std::os::unix::fs::symlink(bad, &link).unwrap();
            assert!(trusted_runner_path(install.path(), &link).is_err());
        }
    }
    #[test]
    fn windows_capability_cache_invalidates_changed_runner() {
        let dir = tempfile::tempdir().unwrap();
        let runner = dir.path().join("runner.exe");
        std::fs::write(&runner, "v2").unwrap();
        assert!(cached_capabilities(&runner, |_| Ok(capabilities())).is_ok());
        assert!(cached_capabilities(&runner, |_| panic!("must use cache")).is_ok());
        // Same path, size and mtime, different bytes: still probed again.
        let modified = std::fs::metadata(&runner).unwrap().modified().unwrap();
        std::fs::write(&runner, "v3").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&runner)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(
            std::fs::metadata(&runner).unwrap().modified().unwrap(),
            modified
        );
        assert!(cached_capabilities(&runner, |_| Err("new runner refused".into())).is_err());
        std::fs::write(&runner, "replacement").unwrap();
        assert!(cached_capabilities(&runner, |_| Err("new runner refused".into())).is_err());
        std::fs::write(&runner, "v2").unwrap();
        let changed = runner.clone();
        assert!(
            cached_capabilities(&runner, move |_| {
                std::fs::write(&changed, "swapped").unwrap();
                Ok(capabilities())
            })
            .is_err(),
            "a runner replaced during the probe is not trusted"
        );
        let other = dir.path().join("other.exe");
        std::fs::write(&other, "v2").unwrap();
        assert!(cached_capabilities(&other, |_| Err("different path".into())).is_err());
        assert!(
            cached_capabilities(&other, |_| Ok(capabilities())).is_ok(),
            "transient probe failure must be retryable"
        );
    }
    #[tokio::test]
    async fn windows_missing_runner_is_setup_required() {
        let dir = tempfile::tempdir().unwrap();
        let backend = WindowsSandboxBackend {
            install_dir: Some(dir.path().to_path_buf()),
            wsl_bwrap_override: Some(false),
        };
        assert!(!backend.is_available());
        let health = backend.health();
        assert!(!health.available);
        assert!(health
            .last_error
            .starts_with("Windows sandbox runner missing"));
        assert!(matches!(
            backend.first_time_setup().await,
            Err(SandboxError::SetupRequired { .. })
        ));
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn windows_host_uses_stdin_and_refuses_before_target_launch() {
        use std::os::unix::fs::PermissionsExt;
        let install = tempfile::tempdir().unwrap();
        let runner = install.path().join("cognia-sandbox-runner.exe");
        let report = serde_json::to_string(&capabilities()).unwrap();
        // The script is a protocol fixture, never a real Windows confinement
        // claim. It records requests only after a --protocol-v2 invocation.
        let script = format!(
            r#"#!/bin/sh
case "$1" in
  --capabilities-v2) printf '%s' '{report}'; exit 0 ;;
  --protocol-v2) cat > "$(dirname "$0")/request.json" ;;
  *) exit 77 ;;
esac
printf '%s' '{{"exit_code":0,"stdout":"ok","stderr":"","duration_ms":1,"timed_out":false,"stdout_truncated":false,"stderr_truncated":false,"confinement":{{"networkRequested":"on","networkEnforced":"unconfined"}}}}'
"#
        );
        std::fs::write(&runner, script).unwrap();
        std::fs::set_permissions(&runner, std::fs::Permissions::from_mode(0o700)).unwrap();
        let backend = WindowsSandboxBackend {
            install_dir: Some(install.path().to_path_buf()),
            wsl_bwrap_override: Some(false),
        };
        let command = SandboxCommand {
            argv: vec!["ignored-by-fixture".into()],
            cwd: install.path().to_path_buf(),
            env: BTreeMap::from([("SECRET_FOR_TEST".into(), "stdin-only".into())]),
            stdin: None,
            timeout: Duration::from_secs(2),
        };
        let health = backend.health();
        assert!(health.available);
        assert!(!health.windows_capabilities.unwrap().filesystem_enforcement);
        let (_stop, cancel) = tokio::sync::oneshot::channel();
        let unsupported = backend
            .run_cancellable(command.clone(), policy(NetworkPolicy::On), Some(cancel))
            .await;
        assert!(matches!(unsupported, Err(SandboxError::Unavailable { .. })));
        assert!(!install.path().join("request.json").exists());
        let mut rooted = policy(NetworkPolicy::On);
        if let SandboxPolicy::Bash { writable, .. } = &mut rooted {
            writable.push(install.path().to_path_buf());
        }
        for refused in [
            rooted,
            policy(NetworkPolicy::Off),
            policy(NetworkPolicy::Allowlist {
                hosts: vec!["example.com".into()],
            }),
        ] {
            let outcome = backend.run(command.clone(), refused).await;
            assert!(
                matches!(outcome, Err(SandboxError::Unavailable { .. })),
                "expected Unavailable, got {outcome:?}"
            );
            assert!(!install.path().join("request.json").exists());
        }
        let probe = backend.probe_confinement().await;
        assert!(!probe.confined);
        assert!(probe
            .detail
            .contains("not confined: windows_filesystem_roots_unenforced"));
        assert!(!install.path().join("request.json").exists());
        let result = backend
            .run(command, policy(NetworkPolicy::On))
            .await
            .unwrap();
        assert_eq!(result.stdout, "ok");
        assert_eq!(result.network.effective, Some(NetworkPolicy::On));
        let request: serde_json::Value =
            serde_json::from_slice(&std::fs::read(install.path().join("request.json")).unwrap())
                .unwrap();
        assert_eq!(request["protocol"], 2);
        assert_eq!(request["request"]["env"]["SECRET_FOR_TEST"], "stdin-only");
    }

    #[test]
    fn a_tool_probe_is_shared_while_it_runs_and_reused_until_it_ages() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let probe = ToolProbe::new();
        let runs = AtomicUsize::new(0);
        let ask = |max_age, answer| {
            probe.ask(max_age, || {
                runs.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(50));
                answer
            })
        };
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| assert!(ask(Duration::from_secs(60), true)));
            }
        });
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // A setup step asks again whatever the age, and its answer is kept.
        assert!(!ask(Duration::ZERO, false));
        assert!(!ask(Duration::from_secs(60), true));
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn windows_path_to_wsl_translates_drives_and_refuses_unsafe_paths() {
        assert_eq!(
            windows_path_to_wsl(Path::new(r"C:\Users\alice\repo")).unwrap(),
            "/mnt/c/Users/alice/repo"
        );
        assert_eq!(
            windows_path_to_wsl(Path::new("D:/Work/app/")).unwrap(),
            "/mnt/d/Work/app"
        );
        assert_eq!(windows_path_to_wsl(Path::new(r"E:\")).unwrap(), "/mnt/e");
        assert_eq!(
            windows_path_to_wsl(Path::new("/mnt/c/already-wsl")).unwrap(),
            "/mnt/c/already-wsl"
        );
        for bad in [
            r"\\server\share\file",
            "relative/path",
            r"C:relative\drive",
            r"C:\Users\..\Windows",
            "C:\\bad\nline",
        ] {
            assert!(
                matches!(
                    windows_path_to_wsl(Path::new(bad)),
                    Err(SandboxError::InvalidPolicy { .. })
                ),
                "expected refusal for {bad:?}"
            );
        }
    }

    #[test]
    fn wsl_bwrap_args_enforce_mounts_unshare_net_and_refuse_allowlist() {
        let mut fs = plan();
        fs.readable_trees.push(r"C:\deps".into());
        fs.writable_trees.push(r"C:\work".into());
        fs.deny_read.push(r"C:\Users\alice\.ssh".into());
        fs.deny_write.push(r"C:\work\.git".into());
        let command = SandboxCommand {
            argv: vec!["sh".into(), "-c".into(), "echo hi".into()],
            cwd: PathBuf::from(r"C:\work"),
            env: BTreeMap::from([("FOO".into(), "bar".into())]),
            stdin: None,
            timeout: Duration::from_secs(10),
        };
        let off_args = build_wsl_bwrap_args(&command, &policy(NetworkPolicy::Off), &fs).unwrap();
        assert_eq!(off_args[0], "--exec");
        assert_eq!(off_args[1], "/usr/bin/python3");
        assert_eq!(off_args[2], "-I");
        assert!(off_args[4].contains("export_bpf"));
        assert_eq!(off_args[5], crate::BLOCKED_SYSCALLS.join(","));
        assert_eq!(&off_args[6..9], ["/usr/bin/bwrap", "--seccomp", "3"]);
        assert!(off_args
            .windows(3)
            .any(|args| args == ["--ro-bind-try", "/mnt/c/work/.git", "/mnt/c/work/.git"]));
        for flag in [
            "--unshare-user",
            "--unshare-ipc",
            "--unshare-uts",
            "--cap-drop",
            "--remount-ro",
        ] {
            assert!(off_args.iter().any(|arg| arg == flag));
        }
        assert!(off_args.contains(&"--unshare-net".to_string()));
        assert!(off_args
            .windows(3)
            .any(|w| w == ["--ro-bind", "/mnt/c/deps", "/mnt/c/deps"]));
        assert!(off_args
            .windows(3)
            .any(|w| w == ["--bind", "/mnt/c/work", "/mnt/c/work"]));
        assert!(off_args
            .windows(2)
            .any(|w| w == ["--tmpfs", "/mnt/c/Users/alice/.ssh"]));
        assert!(off_args.windows(2).any(|w| w == ["--chdir", "/mnt/c/work"]));

        // Unmounted host deny_write entries (e.g. C:\Windows or ~/.codex) must
        // NEVER be mounted read-only into the sandbox.
        fs.deny_write.push(r"C:\Windows".into());
        fs.deny_write.push(r"C:\Users\alice\.codex".into());
        let limited = SandboxPolicy::Bash {
            writable: vec![PathBuf::from(r"C:\work")],
            readable: vec![],
            network: NetworkPolicy::Off,
            max_cpu_seconds: 15,
            max_memory_mb: 512,
            max_processes: 32,
        };
        let limited_args = build_wsl_bwrap_args(&command, &limited, &fs).unwrap();
        assert!(!limited_args.iter().any(|arg| arg == "/mnt/c/Windows"));
        assert!(!limited_args
            .iter()
            .any(|arg| arg == "/mnt/c/Users/alice/.codex"));
        assert!(limited_args
            .iter()
            .any(|arg| arg.contains("ulimit -t 15")
                && arg.contains("ulimit -v 524288")
                && arg.contains("ulimit -u 32")));
        assert!(is_unc_path(Path::new(r"\\fileserver\share\bin")));
        assert!(!is_unc_path(Path::new(r"C:\Windows\System32")));

        let on_args = build_wsl_bwrap_args(&command, &policy(NetworkPolicy::On), &fs).unwrap();
        assert!(!on_args.contains(&"--unshare-net".to_string()));

        let allowlist = policy(NetworkPolicy::Allowlist {
            hosts: vec!["example.com".into()],
        });
        assert!(matches!(
            build_wsl_bwrap_args(&command, &allowlist, &fs),
            Err(SandboxError::Unavailable { .. })
        ));
    }

    #[tokio::test]
    async fn windows_wsl2_bwrap_probe_reports_confined_and_missing_stays_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let wsl_backend = WindowsSandboxBackend {
            install_dir: Some(dir.path().to_path_buf()),
            wsl_bwrap_override: Some(true),
        };
        assert!(wsl_backend.is_available());
        assert_eq!(wsl_backend.health().backend, "windows-wsl2-bwrap");
        let probe = wsl_backend.probe_confinement().await;
        assert!(probe.confined);
        assert_eq!(probe.backend, "windows-wsl2-bwrap");

        let no_wsl = WindowsSandboxBackend {
            install_dir: Some(dir.path().to_path_buf()),
            wsl_bwrap_override: Some(false),
        };
        assert!(!no_wsl.is_available());
        assert!(!no_wsl.probe_confinement().await.confined);
    }
}
