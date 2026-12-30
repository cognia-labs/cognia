//! Binary detection — probe whether an external CLI (the `cognia` plugin
//! author CLI, `git`, `cargo-component`, …) is present on the host and,
//! when it is, what version it reports.
//!
//! Used by:
//!   - the DevTools "cognia CLI" status card (PR3.4)
//!   - the marketplace pre-install `requires.binaries` gate (PR3.5)
//!
//! Probing spawns a process, so results are cached with a short TTL to
//! keep a polling UI cheap. The cache is keyed by `(name, version_arg)`.
//!
//! The name can come from the manifest of a package that nobody has agreed to
//! yet. So it is only ever a bare name, looked up in the same directories that
//! the plugin runtime starts programs from: a path would start whatever file
//! the package names, and an app opened from the Finder or a desktop menu
//! inherits a PATH without the folders that package managers install to.

use cognia_core::process_probe::{background_command, run_probe, ProbeError};
use cognia_terminal::path_scan::{augmented_user_path, find_programs, is_program_name};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// How long a probe result stays warm before the next call re-spawns.
const CACHE_TTL: Duration = Duration::from_secs(300);
/// How long a program may take to print its version.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// A program that did not answer in time may only have been slow once.
const TIMED_OUT_TTL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryDetectionResult {
    pub available: bool,
    /// Trimmed first line of the version output, when the probe succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Resolved absolute path when discoverable, else None.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Human-readable failure reason when `available` is false.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type CacheKey = (String, String);
struct CacheEntry {
    expires_at: Instant,
    result: BinaryDetectionResult,
}
/// Locked while the program runs, so callers that ask together start it once.
type CacheSlot = Arc<Mutex<Option<CacheEntry>>>;

fn cache() -> &'static Mutex<HashMap<CacheKey, CacheSlot>> {
    static CACHE: OnceLock<Mutex<HashMap<CacheKey, CacheSlot>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Extra directories (beyond PATH) to search for managed binaries the app
/// itself downloaded — e.g. `<app_data>/cognia/cli/<version>/`. Registered
/// by the download command (PR3.3) so a freshly-downloaded `cognia` is
/// found without the user touching their PATH.
fn managed_dirs() -> &'static Mutex<Vec<PathBuf>> {
    static DIRS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    DIRS.get_or_init(|| Mutex::new(Vec::new()))
}

/// Register an app-managed directory to prepend to the binary search. Called
/// after a successful download so subsequent `detect_binary` calls resolve
/// the managed copy. Idempotent.
pub fn register_managed_dir(dir: PathBuf) {
    let mut dirs = managed_dirs().lock();
    if !dirs.contains(&dir) {
        dirs.insert(0, dir);
    }
}

/// Directory the running executable lives in. In a `pnpm tauri dev` build the
/// app binary runs from the shared workspace target dir (`target/debug/`),
/// which is exactly where `cargo build -p cognia-cli` drops the `cognia`
/// binary — so registering it makes a locally-built CLI detectable without
/// `cargo install` polluting the developer's PATH. Returns `None` when the
/// exe path is unresolvable.
// Only `register_dev_build_dir` (below, `#[cfg(debug_assertions)]`) and the
// unit tests call this, so in a release build it has no live caller and trips
// `dead_code`. Keep the fn present in all profiles (the doc link above and the
// always-compiled `register_dev_build_dir` reference it) and silence the lint
// only where it actually fires.
#[cfg_attr(not(any(debug_assertions, test)), allow(dead_code))]
pub fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
}

// The CLI stays on the dev profile even when LLDB needs full app symbols.
#[cfg(any(debug_assertions, test))]
fn dev_cli_dir(app_dir: PathBuf) -> PathBuf {
    if app_dir.ends_with("dev-full") {
        app_dir.with_file_name("debug")
    } else {
        app_dir
    }
}

/// Dev-only convenience: in debug builds, treat the CLI build
/// directory as a managed dir so a co-built `cognia` (see [`current_exe_dir`])
/// is auto-detected. A no-op in release builds — production must never search
/// the install directory for an unsigned sibling binary. Also drops any stale
/// cached `cognia` probe so the DevTools status card refreshes on its next
/// poll instead of waiting out the TTL.
pub fn register_dev_build_dir() {
    #[cfg(debug_assertions)]
    {
        if let Some(dir) = current_exe_dir().map(dev_cli_dir) {
            log::debug!("Registering development CLI directory: {}", dir.display());
            register_managed_dir(dir);
            invalidate("cognia");
        }
    }
}

/// Drop a cached probe so the next call re-spawns. Used right after a
/// download so the status card reflects the new install immediately
/// instead of waiting out the TTL.
pub fn invalidate(name: &str) {
    cache().lock().retain(|(n, _), _| n != name);
}

/// Renderer-facing invalidation — the "re-probe" action on a plugin's
/// missing-binary badge calls this so a just-installed CLI shows up
/// without waiting out the 300s TTL.
#[tauri::command]
pub fn detect_binary_invalidate(name: String) {
    invalidate(&name);
}

/// Snapshot of the registered app-managed directories (locations of
/// CLIs the app downloaded itself), most-recently-registered first.
///
/// The integrated terminal weaves these into the spawned child's PATH so a
/// `cognia` that was downloaded through the install dialog is runnable from
/// the terminal without the user touching their system PATH. Returns a
/// clone so callers don't hold the lock.
pub fn managed_dirs_snapshot() -> Vec<PathBuf> {
    managed_dirs().lock().clone()
}

/// Candidate executable file names for `name` on this OS. On Windows we
/// try both the bare name (PATH resolution handles `.exe`) and the
/// explicit `.exe` so a managed-dir lookup hits.
fn candidate_names(name: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![name.to_string(), format!("{name}.exe")]
    } else {
        vec![name.to_string()]
    }
}

/// Look for `name` inside the registered managed dirs. Returns the first
/// existing path.
fn find_in_managed_dirs(name: &str) -> Option<PathBuf> {
    let dirs = managed_dirs().lock().clone();
    for dir in dirs {
        for candidate in candidate_names(name) {
            let p = dir.join(&candidate);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

/// Per-binary env override: `COGNIA_<NAME>_PATH` (name uppercased,
/// non-alphanumerics → `_`) pins an explicit executable path — the same
/// convention the sidecar's ripgrep probe honors (`COGNIA_RG_PATH` in
/// `sidecar/src/tools/builtin/core-files/rg.ts`). Wins over managed dirs and PATH so
/// a plugin-declared binary the host can't find any other way (VS Code's
/// bundled rg, a nix-store path, a corporate-image location) is still
/// usable. Only honored when the value points at an existing file.
fn env_override_path(name: &str) -> Option<PathBuf> {
    let key = format!(
        "COGNIA_{}_PATH",
        name.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_uppercase()
                } else {
                    '_'
                }
            })
            .collect::<String>()
    );
    std::env::var_os(&key)
        .map(PathBuf::from)
        // `is_file` (not `exists`): a directory-valued pin would otherwise win
        // the branch and fail at spawn, masking the managed/PATH fallbacks.
        .filter(|p| !p.as_os_str().is_empty() && p.is_file())
}

fn search_path() -> String {
    augmented_user_path(&std::env::var("PATH").unwrap_or_default())
}

/// Where `name` is. Resolution order: an explicit `COGNIA_<NAME>_PATH` pin,
/// then managed dirs (an app-downloaded copy), then the search path.
fn locate(name: &str, search_path: &str) -> Option<PathBuf> {
    env_override_path(name)
        .or_else(|| find_in_managed_dirs(name))
        .or_else(|| find_programs(name, search_path).into_iter().next())
}

fn missing(error: impl Into<String>) -> BinaryDetectionResult {
    BinaryDetectionResult {
        available: false,
        version: None,
        path: None,
        error: Some(error.into()),
    }
}

/// Run `<program> <version_arg>` and read the version from its first line. The
/// program gets the path it was found on: one that a package manager installed
/// is often a script that looks its interpreter up there. The second value is
/// how long the answer holds.
fn probe(
    program: &Path,
    version_arg: &str,
    search_path: &str,
    timeout: Duration,
) -> (BinaryDetectionResult, Duration) {
    let mut command = background_command(program);
    command
        .arg(version_arg)
        .env("PATH", search_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match run_probe(command, timeout) {
        Ok(output) => (read_version(program, output), CACHE_TTL),
        Err(error @ ProbeError::TimedOut(_)) => (missing(error.to_string()), TIMED_OUT_TTL),
        Err(error) => (missing(error.to_string()), CACHE_TTL),
    }
}

fn read_version(program: &Path, output: std::process::Output) -> BinaryDetectionResult {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first_line = |text: &str| {
        text.lines()
            .next()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
    };
    let version = if output.status.success() {
        first_line(&stdout)
    } else {
        // Some CLIs print the version to stderr or exit non-zero on
        // `--version`: present but odd, not missing.
        first_line(&format!(
            "{stdout}{}",
            String::from_utf8_lossy(&output.stderr)
        ))
    };
    if !output.status.success() && version.is_none() {
        return missing(format!("exited with status {}", output.status));
    }
    BinaryDetectionResult {
        available: true,
        version,
        path: Some(program.to_string_lossy().into_owned()),
        error: None,
    }
}

/// Core detection used by the Tauri command and tests.
pub fn detect(name: &str, version_arg: &str) -> BinaryDetectionResult {
    if !is_program_name(name) {
        return missing("not the name of a program");
    }
    let key = (name.to_string(), version_arg.to_string());
    let slot = Arc::clone(cache().lock().entry(key).or_default());
    let mut entry = slot.lock();
    if let Some(cached) = entry.as_ref().filter(|e| Instant::now() < e.expires_at) {
        return cached.result.clone();
    }
    let search_path = search_path();
    let (result, ttl) = match locate(name, &search_path) {
        Some(program) => probe(&program, version_arg, &search_path, PROBE_TIMEOUT),
        None => (missing("not found"), CACHE_TTL),
    };
    *entry = Some(CacheEntry {
        expires_at: Instant::now() + ttl,
        result: result.clone(),
    });
    result
}

/// IPC surface — probe a binary by name. `version_arg` defaults to
/// `--version`. Always callable (even on mobile); on a sandboxed mobile
/// runtime the spawn simply fails and we return `available: false`.
#[tauri::command]
pub async fn detect_binary(name: String, version_arg: Option<String>) -> BinaryDetectionResult {
    let arg = version_arg.unwrap_or_else(|| "--version".to_string());
    tokio::task::spawn_blocking(move || detect(&name, &arg))
        .await
        .unwrap_or_else(|error| missing(format!("detection failed: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_full_uses_the_cli_prepared_in_the_matching_debug_directory() {
        for (app_dir, cli_dir) in [
            ("custom/dev-full", "custom/debug"),
            ("target/debug", "target/debug"),
            ("custom/triple/dev-full", "custom/triple/debug"),
        ] {
            assert_eq!(dev_cli_dir(PathBuf::from(app_dir)), Path::new(cli_dir));
        }
    }

    #[test]
    fn detects_a_present_binary() {
        // `cargo`/`rustc` are guaranteed present in a Rust test env.
        let result = detect("rustc", "--version");
        assert!(result.available, "rustc should be detected: {result:?}");
        assert!(result.version.is_some());
    }

    #[test]
    fn reports_absent_binary() {
        let result = detect("definitely-not-a-real-binary-xyz", "--version");
        assert!(!result.available);
        assert!(result.error.is_some());
    }

    #[test]
    fn a_path_is_never_started() {
        // The absolute path of a real program: found by name, refused by path.
        let rustc = detect("rustc", "--version").path.expect("rustc has a path");
        for name in [rustc.as_str(), "../rustc", r"\\host\share\x.exe", ""] {
            let result = detect(name, "--version");
            assert!(!result.available, "{name}: {result:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_script_finds_its_interpreter_on_the_search_path() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("cognia-detect-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (file, body) in [
            ("demo-interp", "#!/bin/sh\necho 1.2.3\n"),
            ("demo-tool", "#!/usr/bin/env demo-interp\n"),
        ] {
            let path = dir.join(file);
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!("{}:/usr/bin:/bin", dir.display());
        let tool = locate("demo-tool", &path).expect("found on the given path");
        let (result, _) = probe(&tool, "--version", &path, PROBE_TIMEOUT);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(result.version.as_deref(), Some("1.2.3"), "{result:?}");
        assert_eq!(result.path, Some(tool.to_string_lossy().into_owned()));
    }

    #[cfg(unix)]
    fn executable(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_never_answers_is_ended_and_asked_again_soon() {
        let dir = tempfile::tempdir().unwrap();
        let tool = executable(dir.path(), "slow-tool", "sleep 30");
        let started = Instant::now();
        let (result, ttl) = probe(
            &tool,
            "--version",
            "/usr/bin:/bin",
            Duration::from_millis(100),
        );
        assert!(!result.available);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(ttl < CACHE_TTL);
    }

    #[cfg(unix)]
    #[test]
    fn callers_that_ask_together_start_the_program_once() {
        let dir = tempfile::tempdir().unwrap();
        let runs = dir.path().join("runs");
        let name = "cognia-detect-test-together";
        let tool = executable(
            dir.path(),
            name,
            &format!("echo run >> '{}'; sleep 0.2; echo 1.0.0", runs.display()),
        );
        let var = "COGNIA_COGNIA_DETECT_TEST_TOGETHER_PATH";
        std::env::set_var(var, &tool);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    assert_eq!(detect(name, "--version").version.as_deref(), Some("1.0.0"));
                });
            }
        });
        std::env::remove_var(var);
        assert_eq!(std::fs::read_to_string(&runs).unwrap(), "run\n");
    }

    #[test]
    fn cache_returns_same_result_within_ttl() {
        let a = detect("rustc", "--version");
        let b = detect("rustc", "--version");
        assert_eq!(a.available, b.available);
        assert_eq!(a.version, b.version);
    }

    #[test]
    fn candidate_names_adds_exe_on_windows() {
        let names = candidate_names("cognia");
        assert!(names.contains(&"cognia".to_string()));
        if cfg!(windows) {
            assert!(names.contains(&"cognia.exe".to_string()));
        }
    }

    #[test]
    fn register_managed_dir_is_idempotent() {
        let dir = std::env::temp_dir().join("cognia-test-managed");
        register_managed_dir(dir.clone());
        register_managed_dir(dir.clone());
        let count = managed_dirs().lock().iter().filter(|d| **d == dir).count();
        assert_eq!(count, 1);
    }

    #[test]
    fn invalidate_drops_cached_entry() {
        detect("rustc", "--version");
        invalidate("rustc");
        let guard = cache().lock();
        assert!(!guard.keys().any(|(n, _)| n == "rustc"));
    }

    #[test]
    fn current_exe_dir_resolves_to_test_binary_dir() {
        // The test harness is itself an executable, so this must resolve and
        // point at an existing directory (the dir holding the test binary).
        let dir = current_exe_dir().expect("current exe dir resolves under test");
        assert!(dir.is_dir());
    }

    #[test]
    fn env_override_path_prefers_the_pinned_binary() {
        // A unique binary name keeps the probe cache cold and the env var
        // out of every other test's way. Point the override at rustc's real
        // path so the probe has something runnable on every platform.
        let rustc = locate("rustc", &search_path()).expect("rustc resolvable in a Rust test env");
        let var = "COGNIA_COGNIA_DETECT_TEST_BIN_PATH";
        std::env::set_var(var, &rustc);
        let result = detect("cognia-detect-test-bin", "--version");
        std::env::remove_var(var);
        assert!(result.available, "pinned path must probe ok: {result:?}");
        assert!(
            result
                .version
                .as_deref()
                .unwrap_or_default()
                .starts_with("rustc"),
            "pinned binary should be rustc, got {result:?}"
        );
        assert!(
            result.path.as_deref().unwrap_or_default().contains("rustc"),
            "resolved path should be the override"
        );
    }

    #[test]
    fn env_override_path_ignores_missing_files() {
        // Distinct name → distinct cache key and env var from the positive
        // test above, so the two can run in either order / in parallel.
        let var = "COGNIA_COGNIA_DETECT_TEST_GONE_PATH";
        std::env::set_var(var, "/nonexistent/cognia-detect-test-gone-xyz");
        let result = detect("cognia-detect-test-gone", "--version");
        std::env::remove_var(var);
        assert!(!result.available);
    }

    #[test]
    fn env_override_path_ignores_directories() {
        // A directory "exists" but is not spawnable — the pin must be
        // ignored so managed/PATH fallbacks still run, not hard-fail the
        // probe at exec time.
        let var = "COGNIA_COGNIA_DETECT_TEST_DIR_PATH";
        std::env::set_var(var, std::env::temp_dir());
        let result = detect("cognia-detect-test-dir", "--version");
        std::env::remove_var(var);
        assert!(!result.available);
    }

    #[test]
    fn register_dev_build_dir_registers_the_exe_dir_in_debug() {
        // Tests compile with debug_assertions on, so the dir must be present
        // in the managed-dir set afterwards. Idempotent with prior calls.
        register_dev_build_dir();
        let dir = current_exe_dir().expect("current exe dir resolves under test");
        assert!(managed_dirs().lock().contains(&dir));
    }
}
