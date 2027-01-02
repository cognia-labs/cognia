//! Agent-debug data sandbox: run one desktop instance with every per-user
//! location moved under a throwaway directory.
//!
//! The debug launcher (`pnpm tauri:debug:agent --sandbox`) sets
//! `COGNIA_AGENT_DEBUG_SANDBOX=<absolute dir>`. The `agent-debug` desktop build
//! calls [`enter_from_env`] first thing in `main`, before anything resolves a
//! path, and then derives its bundle identifier with [`sandboxed_identifier`].
//! Release builds never compile either call.
//!
//! What moves, and why each variable is needed:
//! - `HOME`: every `dirs::*` lookup (Tauri's `app_*_dir`, `dirs::data_dir()/cognia`
//!   with the vector, scheduler and plugin stores and the debug secret store,
//!   the native log directory, `~/.cognia`) and every child process (sidecar,
//!   agent SDK configuration).
//! - `CFFIXED_USER_HOME`: CoreFoundation's home directory, which WebKit uses for
//!   the WKWebView website data (IndexedDB, localStorage) and caches. `HOME`
//!   alone leaves those in the real `~/Library` (measured on macOS 26 with a
//!   WKWebView probe, 2026-12-10).
//! - `COGNIA_HOME`: an inherited override would otherwise win over `HOME`.
//!
//! Inherited redirects that would send writes back outside the sandbox are
//! removed ([`CLEARED_VARIABLES`]). The identifier suffix keeps the
//! single-instance lock (`/tmp/<identifier>_si.sock`) away from a running
//! Cognia and from other sandboxes.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// The launcher's request: the absolute sandbox home directory.
pub const SANDBOX_ENV: &str = "COGNIA_AGENT_DEBUG_SANDBOX";

/// Variables pointed at the sandbox home itself.
const HOME_VARIABLES: [&str; 2] = ["HOME", "CFFIXED_USER_HOME"];

/// Inherited redirects removed so lookups fall back to the sandboxed `HOME`.
pub const CLEARED_VARIABLES: [&str; 7] = [
    "COGNIA_DATA_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
];

/// The environment a sandboxed process runs with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPlan {
    pub home: PathBuf,
    pub set: Vec<(&'static str, PathBuf)>,
    pub clear: Vec<&'static str>,
}

/// Pure core of [`enter_from_env`]. `None` or an empty value means no sandbox;
/// anything else must be an absolute directory below the filesystem root.
pub fn sandbox_plan(raw: Option<OsString>) -> Result<Option<SandboxPlan>, String> {
    let Some(raw) = raw.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let home = PathBuf::from(raw);
    if !home.is_absolute() {
        return Err(format!(
            "{SANDBOX_ENV} must be an absolute path, got {}",
            home.display()
        ));
    }
    if home.parent().is_none() {
        return Err(format!("{SANDBOX_ENV} must not be the filesystem root"));
    }
    let mut set: Vec<(&'static str, PathBuf)> = HOME_VARIABLES
        .iter()
        .map(|name| (*name, home.clone()))
        .collect();
    set.push(("COGNIA_HOME", home.join(".cognia")));
    Ok(Some(SandboxPlan {
        home,
        set,
        clear: CLEARED_VARIABLES.to_vec(),
    }))
}

/// The bundle identifier a sandboxed instance runs under: the configured one
/// plus a stable suffix derived from the sandbox path, so two sandboxes never
/// share a single-instance lock either.
pub fn sandboxed_identifier(base: &str, home: &Path) -> String {
    format!("{base}.sandbox-{:08x}", fnv1a_32(home.as_os_str().as_encoded_bytes()))
}

/// The sandbox home this process was asked to use, if any. Invalid requests
/// read as none here; [`enter_from_env`] is where they stop the process.
pub fn active_home() -> Option<PathBuf> {
    sandbox_plan(std::env::var_os(SANDBOX_ENV))
        .ok()
        .flatten()
        .map(|plan| plan.home)
}

/// Interactive debug sessions keep the normal desktop even with a private home.
pub fn background_smoke(agent_debug: bool, read: impl Fn(&str) -> Option<OsString>) -> bool {
    agent_debug
        && read("COGNIA_AGENT_DEBUG_BACKGROUND").as_deref() == Some(OsStr::new("1"))
        && matches!(sandbox_plan(read(SANDBOX_ENV)), Ok(Some(_)))
}

/// Apply the sandbox requested through [`SANDBOX_ENV`] to this process.
///
/// Call it before any thread starts and before anything resolves a path:
/// CoreFoundation caches its home directory on first use. Returns the sandbox
/// home, `Ok(None)` when no sandbox was requested, and an error the caller must
/// treat as fatal: carrying on would write to the real user directories.
pub fn enter_from_env() -> Result<Option<PathBuf>, String> {
    let Some(plan) = sandbox_plan(std::env::var_os(SANDBOX_ENV))? else {
        return Ok(None);
    };
    create_private_dir(&plan.home)?;
    for (name, value) in &plan.set {
        std::env::set_var(name, value);
    }
    for name in &plan.clear {
        std::env::remove_var(name);
    }
    Ok(Some(plan.home))
}

fn create_private_dir(path: &Path) -> Result<(), String> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(path)
        .map_err(|error| format!("create sandbox home {}: {error}", path.display()))
}

fn fnv1a_32(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(*byte)).wrapping_mul(0x0100_0193)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_request_means_no_sandbox() {
        assert_eq!(sandbox_plan(None), Ok(None));
        assert_eq!(sandbox_plan(Some(OsString::new())), Ok(None));
    }

    #[test]
    fn only_explicit_agent_smoke_in_an_isolated_home_can_hide_the_app() {
        let home = std::env::temp_dir().join("desktop-smoke").into_os_string();
        let hidden = |debug, request: Option<&str>, sandbox: Option<OsString>| {
            background_smoke(debug, |name| match name {
                "COGNIA_AGENT_DEBUG_BACKGROUND" => request.map(OsString::from),
                SANDBOX_ENV => sandbox.clone(),
                _ => unreachable!(),
            })
        };
        assert!(hidden(true, Some("1"), Some(home.clone())));
        assert!(!hidden(false, Some("1"), Some(home.clone())));
        assert!(!hidden(true, None, Some(home.clone())));
        assert!(!hidden(true, Some("0"), Some(home)));
        assert!(!hidden(true, Some("1"), None));
        assert!(!hidden(true, Some("1"), Some("relative".into())));
    }

    #[test]
    fn rejects_relative_paths_and_the_root() {
        assert!(sandbox_plan(Some("relative/home".into()))
            .unwrap_err()
            .contains("absolute"));
        assert!(sandbox_plan(Some("/".into())).unwrap_err().contains("root"));
    }

    #[test]
    fn points_every_home_lookup_at_the_sandbox() {
        let plan = sandbox_plan(Some("/runs/a/home".into())).unwrap().unwrap();
        assert_eq!(plan.home, PathBuf::from("/runs/a/home"));
        assert_eq!(
            plan.set,
            vec![
                ("HOME", PathBuf::from("/runs/a/home")),
                ("CFFIXED_USER_HOME", PathBuf::from("/runs/a/home")),
                ("COGNIA_HOME", PathBuf::from("/runs/a/home/.cognia")),
            ]
        );
        assert_eq!(plan.clear, CLEARED_VARIABLES.to_vec());
    }

    #[test]
    fn identifiers_are_stable_per_sandbox_and_distinct_across_sandboxes() {
        let a = sandboxed_identifier("com.cognia.desktop", Path::new("/runs/a/home"));
        assert_eq!(
            a,
            sandboxed_identifier("com.cognia.desktop", Path::new("/runs/a/home"))
        );
        assert_ne!(
            a,
            sandboxed_identifier("com.cognia.desktop", Path::new("/runs/b/home"))
        );
        assert!(a.starts_with("com.cognia.desktop.sandbox-"));
        let suffix = a.rsplit_once('-').unwrap().1;
        assert_eq!(suffix.len(), 8);
        assert!(suffix.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn fnv1a_matches_the_reference_vectors() {
        assert_eq!(fnv1a_32(b""), 0x811c_9dc5);
        assert_eq!(fnv1a_32(b"a"), 0xe40c_292c);
        assert_eq!(fnv1a_32(b"foobar"), 0xbf9c_f968);
    }

    #[cfg(unix)]
    #[test]
    fn sandbox_home_is_created_private() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("nested").join("home");
        create_private_dir(&home).unwrap();
        let mode = std::fs::metadata(&home).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        // Re-entering (the crash monitor child) keeps the existing directory.
        create_private_dir(&home).unwrap();
    }
}
