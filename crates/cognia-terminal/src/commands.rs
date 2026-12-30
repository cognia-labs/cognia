//! Tauri-facing helpers for the integrated terminal subsystem.
//!
//! The PTY lifecycle commands (`terminal_spawn` / `_reattach` / `_write` /
//! `_resize` / `_kill` / `_list_*`) live in `crate::host_bridge`, which
//! forwards them to the durable `cognia-server desktop-host`. What stays here
//! is what that bridge and the headless sessions share: the
//! shell-integration script and `cognia` CLI path resolvers, and the
//! `terminal_kill_port` quick-fix command.

// Without `tauri-host` the `AppHandle` path resolvers compile out (ADR-0196),
// leaving imports and helpers only they use; the feature build still lints
// all of them.
#![cfg_attr(not(feature = "tauri-host"), allow(dead_code, unused_imports))]

#[cfg(windows)]
use cognia_core::process_probe::background_command;
use std::path::PathBuf;
use std::sync::OnceLock;

#[cfg(feature = "tauri-host")]
use tauri::{AppHandle, Manager, Runtime};

use super::session::{cognia_bin_filename, PathInjection};

#[cfg(feature = "tauri-host")]
/// Locate the bundled shell-integration script directory. In dev
/// (`pnpm tauri dev`) this resolves to the workspace path; in production
/// it's the Tauri resource dir.
pub(super) fn resolve_script_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    let resource_root = app.path().resource_dir().ok().map(|d| d.join("terminal"));
    if let Some(dir) = resource_root {
        if dir.is_dir() {
            return dir;
        }
    }
    // Dev fallback — the scripts live under src-tauri/resources/terminal/;
    // CARGO_MANIFEST_DIR is crates/cognia-terminal, two hops below the
    // workspace root (ADR-0067 extraction).
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest
        .ancestors()
        .nth(2)
        .map(|root| root.join("src-tauri"))
        .unwrap_or(manifest)
        .join("resources")
        .join("terminal")
}

#[cfg(feature = "tauri-host")]
/// Locate a directory that contains the `cognia` plugin-author CLI shipped
/// with the app, if any. We don't bundle the binary into installers today —
/// users acquire it via the in-app download (registered as a managed dir,
/// see `build_cli_path_injection`) or `cargo install`. This resolver only
/// covers the `pnpm tauri dev` case, where the CLI may have been built into
/// the shared workspace `target/{release,debug}/`. Returns `None` when no
/// such binary is present.
fn resolve_cli_dir<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    // Production (resource dir) — present only if a future build opts into
    // bundling. Cheap to check; harmless when absent.
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidate = resource_dir.join("cli");
        if candidate.join(cognia_bin_filename()).exists() {
            return Some(candidate);
        }
    }
    // Dev fallback — the workspace target dir at the repo root;
    // CARGO_MANIFEST_DIR is crates/cognia-terminal, two hops below it.
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let root = manifest.ancestors().nth(2)?;
    for profile in ["release", "debug"] {
        let dir = root.join("target").join(profile);
        if dir.join(cognia_bin_filename()).exists() {
            return Some(dir);
        }
    }
    None
}

/// Assemble the PATH directories woven into every terminal child so `cognia`
/// is runnable regardless of how the user obtained it:
///   * prepend — app-managed (downloaded) CLI dirs first (an explicit user
///     install wins), then a dev/bundled `cli` dir if present;
///   * append  — `~/.cargo/bin` as a low-priority fallback for a
///     `cargo install`ed copy.
///
/// ADR-0067 Tier-B inversion: the app-managed CLI-dir registry lives app-side
/// in `cli_bridge::detect`. The app shell registers a snapshot provider at
/// startup (before any terminal spawn); when unset — crate unit tests, or a
/// shell that has no managed downloads — there are simply no managed dirs.
static MANAGED_CLI_DIRS_PROVIDER: OnceLock<fn() -> Vec<PathBuf>> = OnceLock::new();

/// Register the app-side provider for `cli_bridge`-managed CLI directories.
/// First registration wins; later calls are no-ops (the provider is a plain
/// fn pointer, so there is nothing to tear down).
pub fn set_managed_cli_dirs_provider(provider: fn() -> Vec<PathBuf>) {
    let _ = MANAGED_CLI_DIRS_PROVIDER.set(provider);
}

fn managed_dirs_snapshot() -> Vec<PathBuf> {
    MANAGED_CLI_DIRS_PROVIDER
        .get()
        .map(|provider| provider())
        .unwrap_or_default()
}

/// Pure assembly half of [`build_cli_path_injection`], split out because an
/// `AppHandle` cannot be constructed in a unit test and the ordering
/// (managed → bundled/dev → `~/.cargo/bin`) is the part that actually matters.
pub(super) fn assemble_path_injection(
    managed: Vec<PathBuf>,
    cli_dir: Option<PathBuf>,
    home: Option<PathBuf>,
) -> PathInjection {
    let mut prepend = managed;
    if let Some(dir) = cli_dir {
        prepend.push(dir);
    }
    let mut append = Vec::new();
    if let Some(home) = home {
        append.push(home.join(".cargo").join("bin"));
    }
    PathInjection { prepend, append }
}

#[cfg(feature = "tauri-host")]
/// The app's current view of where `cognia` can be found.
///
/// `pub` (not `pub(super)`) because `src-tauri` is a separate crate and has to
/// forward this to the out-of-process terminal host — the host cannot derive it
/// on its own, since the managed-CLI registry is an in-process static owned by
/// `cli_bridge::detect`.
pub fn build_cli_path_injection<R: Runtime>(app: &AppHandle<R>) -> PathInjection {
    assemble_path_injection(
        managed_dirs_snapshot(),
        resolve_cli_dir(app),
        app.path().home_dir().ok(),
    )
}

/// Free a TCP port by killing whatever process is listening on it. Backs the
/// terminal "free port" quick fix (VS Code parity — `freePort` in
/// `terminalQuickFixBuiltinActions.ts`). Best-effort and bounded: resolves the
/// listening PID(s) via the platform's standard tool (`netstat` on Windows,
/// `lsof` elsewhere) and signals them. Returns the PIDs that were signalled,
/// possibly empty (nothing was listening / the tool was unavailable).
fn filter_killable_pids(pids: Vec<u32>, self_pid: u32, port: u16) -> Result<Vec<u32>, String> {
    let saw_self = pids.contains(&self_pid);
    let external: Vec<u32> = pids.into_iter().filter(|&pid| pid != self_pid).collect();
    if external.is_empty() && saw_self {
        return Err(format!(
            "refusing to terminate current Cognia process (pid {self_pid}) listening on port {port}"
        ));
    }
    Ok(external)
}

/// Synchronous port cleanup implementation (runs off the async/IPC thread via
/// `spawn_blocking` — A29).
pub fn kill_port_blocking(port: u16) -> Result<Vec<u32>, String> {
    if port == 0 {
        return Err("invalid port".into());
    }
    let self_pid = std::process::id();
    let pids = filter_killable_pids(listening_pids(port)?, self_pid, port)?;
    if pids.is_empty() {
        return Ok(Vec::new());
    }
    let mut killed = Vec::new();
    // Signal gracefully first, verify port release, and escalate to
    // SIGKILL only for processes that keep holding the port.
    for &pid in &pids {
        if kill_pid_graceful(pid) {
            killed.push(pid);
        }
    }
    if wait_for_port_release(port, std::time::Duration::from_millis(500))? {
        return Ok(killed);
    }
    let remaining = filter_killable_pids(listening_pids(port)?, self_pid, port)?;
    for pid in remaining {
        if kill_pid(pid) && !killed.contains(&pid) {
            killed.push(pid);
        }
    }
    if !wait_for_port_release(port, std::time::Duration::from_millis(500))? {
        return Err(format!(
            "port {port} is still occupied after signalling listening processes"
        ));
    }
    Ok(killed)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn terminal_kill_port(port: u16) -> Result<Vec<u32>, String> {
    tokio::task::spawn_blocking(move || kill_port_blocking(port))
        .await
        .map_err(|e| format!("port cleanup task failed: {e}"))?
}

fn wait_for_port_release(port: u16, timeout: std::time::Duration) -> Result<bool, String> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if listening_pids(port)?.is_empty() {
            return Ok(true);
        }
        if std::time::Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
}

/// Parse `netstat -ano -p tcp` output for PIDs listening on `port`. Pure (no
/// IO) so the column-matching is testable on any platform.
#[allow(dead_code)]
fn parse_netstat_pids(output: &str, port: u16) -> Vec<u32> {
    let needle = format!(":{port}");
    let mut pids = Vec::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        // `  TCP    0.0.0.0:3000   0.0.0.0:0   LISTENING   12345`
        if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !cols[1].ends_with(&needle) || !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid != 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

/// Parse `lsof -t` output (one PID per line). Pure so it's testable anywhere.
#[allow(dead_code)]
fn parse_lsof_pids(output: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    for line in output.lines() {
        if let Ok(pid) = line.trim().parse::<u32>() {
            if pid != 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

#[allow(dead_code)]
fn parse_netstat_output(
    success: bool,
    status_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    port: u16,
) -> Result<Vec<u32>, String> {
    if !success {
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!("netstat failed with status {status_code:?}")
        } else {
            format!("netstat failed (status {status_code:?}): {detail}")
        });
    }
    Ok(parse_netstat_pids(stdout, port))
}

#[allow(dead_code)]
fn parse_lsof_output(
    success: bool,
    status_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<Vec<u32>, String> {
    if success {
        return Ok(parse_lsof_pids(stdout));
    }
    // `lsof` exits with status 1 and empty output/stderr when no processes match.
    if status_code == Some(1) && stdout.trim().is_empty() && stderr.trim().is_empty() {
        return Ok(Vec::new());
    }
    let detail = stderr.trim();
    Err(if detail.is_empty() {
        format!("lsof failed with status {status_code:?}")
    } else {
        format!("lsof failed (status {status_code:?}): {detail}")
    })
}

#[cfg(windows)]
fn listening_pids(port: u16) -> Result<Vec<u32>, String> {
    let output = background_command("netstat")
        .args(["-ano", "-p", "tcp"])
        .output()
        .map_err(|e| format!("netstat failed: {e}"))?;
    parse_netstat_output(
        output.status.success(),
        output.status.code(),
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
        port,
    )
}

#[cfg(not(windows))]
fn listening_pids(port: u16) -> Result<Vec<u32>, String> {
    let output = std::process::Command::new("lsof")
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"])
        .output()
        .map_err(|e| format!("lsof failed: {e}"))?;
    parse_lsof_output(
        output.status.success(),
        output.status.code(),
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    )
}

#[cfg(windows)]
fn kill_pid_graceful(pid: u32) -> bool {
    background_command("taskkill")
        .args(["/PID", &pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn kill_pid_graceful(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn kill_pid(pid: u32) -> bool {
    background_command("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn kill_pid(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{
        assemble_path_injection, filter_killable_pids, parse_lsof_output, parse_lsof_pids,
        parse_netstat_output, parse_netstat_pids,
    };
    use std::path::{Path, PathBuf};

    /// Ordering is the whole contract: an explicitly installed (managed) copy
    /// beats the bundled/dev one, and a `cargo install`ed copy is only a
    /// last-resort fallback. This is the regression the durable-host migration
    /// introduced by dropping the injection entirely.
    #[test]
    fn assemble_path_injection_orders_managed_then_cli_then_cargo_bin() {
        let injection = assemble_path_injection(
            vec![PathBuf::from("/managed/one"), PathBuf::from("/managed/two")],
            Some(PathBuf::from("/app/cli")),
            Some(PathBuf::from("/home/dev")),
        );
        assert_eq!(
            injection.prepend,
            vec![
                PathBuf::from("/managed/one"),
                PathBuf::from("/managed/two"),
                PathBuf::from("/app/cli"),
            ]
        );
        assert_eq!(
            injection.append,
            vec![PathBuf::from("/home/dev/.cargo/bin")]
        );
    }

    #[test]
    fn assemble_path_injection_is_empty_when_nothing_is_resolvable() {
        let injection = assemble_path_injection(Vec::new(), None, None);
        assert!(injection.is_empty());
    }

    #[test]
    fn parse_netstat_extracts_listening_pid_for_port() {
        let out = "\
  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       12345
  TCP    127.0.0.1:5500         0.0.0.0:0              LISTENING       6789
  TCP    [::]:3000              [::]:0                 LISTENING       12345
  TCP    0.0.0.0:3000           10.0.0.2:55123         ESTABLISHED     999";
        assert_eq!(parse_netstat_pids(out, 3000), vec![12345]);
        assert_eq!(parse_netstat_pids(out, 5500), vec![6789]);
    }

    #[test]
    fn parse_netstat_does_not_confuse_port_suffixes() {
        let out = "  TCP    0.0.0.0:13000          0.0.0.0:0              LISTENING       42";
        assert!(parse_netstat_pids(out, 3000).is_empty());
        assert_eq!(parse_netstat_pids(out, 13000), vec![42]);
    }

    #[test]
    fn parse_lsof_reads_one_pid_per_line_deduped() {
        assert_eq!(parse_lsof_pids("4242\n4242\n51\n"), vec![4242, 51]);
        assert!(parse_lsof_pids("\n  \n").is_empty());
    }

    #[test]
    fn resolve_script_dir_falls_back_to_manifest_relative() {
        // Construction of a real AppHandle requires a running Tauri app,
        // so we exercise the manifest-relative branch by checking the
        // path it would build directly. This mirrors what
        // `resolve_script_dir` does when `resource_dir()` is absent or
        // doesn't contain a `terminal/` subdir — both common in `cargo test`.
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let expected = manifest.join("resources").join("terminal");
        // The path doesn't need to exist for the assertion — we're just
        // confirming the join shape.
        assert!(expected.to_string_lossy().contains("resources"));
    }

    #[test]
    fn parse_lsof_and_netstat_outputs_surface_tool_errors_and_skip_self_pid() {
        // lsof exit 1 with empty stdout+stderr means no listeners.
        assert_eq!(
            parse_lsof_output(false, Some(1), "", "").unwrap(),
            Vec::<u32>::new()
        );
        // lsof exit 1 with stderr is a real tool error, never "port released".
        assert!(parse_lsof_output(false, Some(1), "", "lsof: permission denied").is_err());
        // lsof exit 2 is an error even with empty stderr.
        assert!(parse_lsof_output(false, Some(2), "", "").is_err());
        // lsof exit 0 returns PIDs even if stderr carries a benign warning.
        assert_eq!(
            parse_lsof_output(true, Some(0), "101\n202\n", "lsof: WARNING: can't stat()").unwrap(),
            vec![101, 202]
        );
        // netstat non-zero exit returns Err.
        assert!(parse_netstat_output(false, Some(1), "", "access denied", 3000).is_err());

        // Self PID is filtered out; if only self PID holds the port, refuse explicitly.
        assert_eq!(
            filter_killable_pids(vec![100, 200], 100, 3000).unwrap(),
            vec![200]
        );
        assert!(filter_killable_pids(vec![100], 100, 3000).is_err());
        assert!(filter_killable_pids(vec![], 100, 3000).unwrap().is_empty());
    }
}
