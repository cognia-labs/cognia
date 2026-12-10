//! Shell-integration argv + env builder.
//!
//! Translates a recognised shell ("bash" / "zsh" / "pwsh" / "powershell")
//! into the argv + env tweaks that make our integration script run on
//! startup while still honoring the user's regular rc files. Mirrors
//! VS Code's approach where reasonable.
//!
//! Output is an `IntegrationSetup` value that the caller (`session.rs`)
//! applies to the `CommandBuilder`. The `tempdir` field on the setup
//! must outlive the spawned shell — keep it owned by the `PtySession`
//! so the `.zshrc` we wrote isn't deleted while zsh is still reading it.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Recognised shells. Anything else falls under `Unknown` and integration
/// is silently skipped (the shell is spawned without our env tweaks).
///
/// `from_shell_path` is the canonical recogniser — it strips the directory
/// + extension and lowercases, so `/usr/bin/zsh`, `C:\Program Files\PowerShell\7\pwsh.exe`,
///
/// The recognizer therefore handles bare `bash` and both Unix and Windows
/// absolute shell paths consistently.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellKind {
    Bash,
    Zsh,
    Pwsh,
    PowerShell,
    /// Windows `cmd.exe`. Recognised explicitly so we don't fall through
    /// to `Unknown` (which would also work but loses the affordance to
    /// short-circuit "no integration possible" without filesystem
    /// probing). `build(Cmd, …)` returns an empty setup — cmd.exe has
    /// no rcfile mechanism we can hook.
    Cmd,
    /// `fish` — uses native event hooks (`fish_prompt` / `fish_preexec`)
    /// rather than --rcfile. Loaded via `fish --init-command "source …"`.
    Fish,
    /// `nu` (nushell) — loaded via `nu --config <tempdir>/config.nu`.
    /// The temp config re-sources the user's original config first, then
    /// applies our hook upserts.
    Nu,
    Unknown,
}

impl ShellKind {
    pub fn from_shell_path(path: &str) -> Self {
        // `std::path::Path` only recognises separators from the host OS, but
        // terminal profiles can be synchronized between platforms. Parse the
        // final component in a platform-neutral way, then strip the optional
        // executable suffix.
        let file_name = path.rsplit(['/', '\\']).next().unwrap_or("");
        let stem = file_name
            .strip_suffix(".exe")
            .or_else(|| file_name.strip_suffix(".EXE"))
            .unwrap_or(file_name)
            .to_ascii_lowercase();
        match stem.as_str() {
            "bash" => ShellKind::Bash,
            "zsh" => ShellKind::Zsh,
            "pwsh" => ShellKind::Pwsh,
            "powershell" => ShellKind::PowerShell,
            "cmd" => ShellKind::Cmd,
            "fish" => ShellKind::Fish,
            "nu" => ShellKind::Nu,
            _ => ShellKind::Unknown,
        }
    }
}

/// Output of `build`. Caller applies `extra_args` after its own argv and
/// merges `env_overrides` into the spawn env. `tempdir`, when present,
/// must be kept alive for the lifetime of the PTY session.
pub struct IntegrationSetup {
    pub extra_args: Vec<String>,
    pub env_overrides: HashMap<String, String>,
    /// Holds onto any temp dir we created (e.g. zsh's ZDOTDIR). Drop
    /// removes it from disk — keep on the session.
    pub tempdir: Option<PathBuf>,
}

impl IntegrationSetup {
    /// Empty setup — caller spawns the shell with no integration tweaks.
    /// Used both for `ShellKind::Unknown` and when the caller wants
    /// integration disabled (e.g. settings toggle off).
    pub fn empty() -> Self {
        Self {
            extra_args: Vec::new(),
            env_overrides: HashMap::new(),
            tempdir: None,
        }
    }
}

/// Build the integration argv + env for `kind`.
///
/// * `script_dir` — directory containing `shell-integration.{bash,zsh,ps1}`.
///   Resolved by the caller via `app.path().resource_dir()` and joined
///   with `terminal/`. Missing files cause a silently-disabled spawn.
/// * `nonce` — per-spawn random string. Stamped into `$COGNIA_TERM_NONCE`
///   and verified by `osc633::Osc633Parser` so untrusted processes in the
///   PTY can't forge prompt decorations.
/// * `enable_integration` — when false, OSC 633 prompt hooks are skipped.
///   The UTF-8 prelude (below) is *independent* of this flag.
/// * `force_utf8` — when true, PowerShell/cmd are launched with their
///   console output encoding pinned to UTF-8 (PowerShell:
///   `[Console]::OutputEncoding`, cmd: `chcp 65001`). This is the fix for
///   mojibake on non-UTF-8 system codepages (e.g. GBK/cp936 on Chinese
///   Windows), where the shell would otherwise emit bytes xterm.js — which
///   always decodes as UTF-8 — cannot render. Applies even when shell
///   integration is disabled.
#[cfg(test)]
pub fn build(
    kind: ShellKind,
    script_dir: &Path,
    nonce: &str,
    enable_integration: bool,
    force_utf8: bool,
) -> io::Result<IntegrationSetup> {
    build_with_profile(
        kind,
        script_dir,
        nonce,
        enable_integration,
        force_utf8,
        false,
    )
}

/// `build` with the headless knob: `skip_user_profile` suppresses the
/// `$PROFILE` dot-source in the PowerShell integration command so an
/// unattended shell starts clean (prompt frameworks / custom PSReadLine
/// handlers break scripted input). POSIX shells handle profile skipping
/// via argv (`--noprofile`) on the spawner side instead.
pub fn build_with_profile(
    kind: ShellKind,
    script_dir: &Path,
    nonce: &str,
    enable_integration: bool,
    force_utf8: bool,
    skip_user_profile: bool,
) -> io::Result<IntegrationSetup> {
    build_with_env(
        kind,
        script_dir,
        nonce,
        enable_integration,
        force_utf8,
        skip_user_profile,
        None,
    )
}

/// Full integration builder accepting optional caller-supplied environment
/// overrides so Zsh's `ZDOTDIR` / `HOME` resolution honors per-profile env.
pub fn build_with_env(
    kind: ShellKind,
    script_dir: &Path,
    nonce: &str,
    enable_integration: bool,
    force_utf8: bool,
    skip_user_profile: bool,
    caller_env: Option<&HashMap<String, String>>,
) -> io::Result<IntegrationSetup> {
    match kind {
        // POSIX shells: integration is the only reason to touch argv; when
        // disabled they spawn untouched (no codepage concept to fix).
        ShellKind::Bash if enable_integration => build_bash(script_dir, nonce),
        ShellKind::Zsh if enable_integration => {
            build_zsh(script_dir, nonce, skip_user_profile, caller_env)
        }
        ShellKind::Fish if enable_integration => build_fish(script_dir, nonce),
        ShellKind::Nu if enable_integration => build_nu(script_dir, nonce),
        ShellKind::Bash | ShellKind::Zsh | ShellKind::Fish | ShellKind::Nu => {
            Ok(IntegrationSetup::empty())
        }
        // PowerShell composes a single `-Command` that pins UTF-8 first
        // (when requested), then optionally sources the integration script.
        ShellKind::Pwsh | ShellKind::PowerShell => build_pwsh(
            script_dir,
            nonce,
            enable_integration,
            force_utf8,
            skip_user_profile,
        ),
        // cmd.exe has no rc hook — the only thing we can do is fix the
        // codepage via `/K chcp 65001`.
        ShellKind::Cmd => Ok(build_cmd(force_utf8)),
        // Unrecognised shells spawn normally — we know neither their rc
        // mechanism nor their encoding knob.
        ShellKind::Unknown => Ok(IntegrationSetup::empty()),
    }
}

/// Strip `-l` / `--login` from Bash's argv when `--rcfile` integration is active.
///
/// GNU Bash ignores `--rcfile` whenever launched as a login shell (`-l` /
/// `--login`). Stripping the login flag while setting `COGNIA_BASH_LOGIN=1` lets
/// `shell-integration.bash` source `/etc/profile` and `~/.bash_profile` /
/// `~/.bash_login` / `~/.profile` in Bash's exact login order AND still install
/// the OSC 633 prompt hooks (T07).
pub fn normalize_shell_args(
    kind: ShellKind,
    args: &[String],
    integration_active: bool,
) -> (Vec<String>, bool) {
    if kind != ShellKind::Bash || !integration_active {
        return (args.to_vec(), false);
    }
    // Non-interactive `bash -c ...` ignores `--rcfile`, so stripping `-l` /
    // `--login` would drop login profile sourcing without the integration
    // script ever running to restore it (A20).
    let has_command_flag = args
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| {
            arg == "-c"
                || (arg.starts_with('-')
                    && !arg.starts_with("--")
                    && arg.len() > 2
                    && arg[1..].contains('c'))
        });
    if has_command_flag {
        return (args.to_vec(), false);
    }
    let mut out = Vec::with_capacity(args.len());
    let mut login = false;
    let mut passthrough = false;
    for arg in args {
        if passthrough {
            out.push(arg.clone());
            continue;
        }
        if arg == "--" || arg == "-c" {
            passthrough = true;
            out.push(arg.clone());
            continue;
        }
        if arg == "--login" || arg == "-l" {
            login = true;
            continue;
        }
        if arg.starts_with('-') && !arg.starts_with("--") && arg.len() > 2 && arg.contains('l') {
            let rest: String = arg[1..].chars().filter(|&c| c != 'l').collect();
            login = true;
            if !rest.is_empty() {
                out.push(format!("-{rest}"));
            }
            continue;
        }
        out.push(arg.clone());
    }
    (out, login)
}

fn build_bash(script_dir: &Path, nonce: &str) -> io::Result<IntegrationSetup> {
    let script = script_dir.join("shell-integration.bash");
    if !script.exists() {
        return Ok(IntegrationSetup::empty());
    }
    let mut env = HashMap::new();
    env.insert("COGNIA_TERM_NONCE".to_string(), nonce.to_string());
    // bash's `--rcfile` replaces ~/.bashrc; the script re-sources it.
    Ok(IntegrationSetup {
        extra_args: vec![
            "--rcfile".to_string(),
            script.to_string_lossy().into_owned(),
        ],
        env_overrides: env,
        tempdir: None,
    })
}

fn build_zsh(
    script_dir: &Path,
    nonce: &str,
    skip_user_profile: bool,
    caller_env: Option<&HashMap<String, String>>,
) -> io::Result<IntegrationSetup> {
    let script = script_dir.join("shell-integration.zsh");
    if !script.exists() {
        return Ok(IntegrationSetup::empty());
    }
    // zsh has no `--rcfile`: it reads `.zshenv`, `.zprofile` (login), `.zshrc`
    // (interactive), and `.zlogin` (login) from `$ZDOTDIR`. Write shims for all
    // four files so neither `.zshenv` nor login `.zprofile`/`.zlogin` are
    // skipped, and restore/unset `ZDOTDIR` once startup finishes (T07).
    let tempdir = std::env::temp_dir().join(format!("cognia-zdot-{nonce}"));
    fs::create_dir_all(&tempdir)?;
    let script_escaped = script.to_string_lossy().replace('\'', "'\\''");

    let zshenv_body = if skip_user_profile {
        "# Cognia headless zsh .zshenv shim\n".to_string()
    } else {
        r#"# Cognia zsh integration .zshenv shim — auto-generated, do not edit
typeset __cognia_shim_zdotdir="$ZDOTDIR"
if [[ -n "$COGNIA_HAD_ZDOTDIR" ]]; then
  export ZDOTDIR="$USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -n "$USER_ZDOTDIR" && -f "$USER_ZDOTDIR/.zshenv" ]]; then
  builtin source "$USER_ZDOTDIR/.zshenv"
fi
if [[ -n "${ZDOTDIR:-}" && "$ZDOTDIR" != "$__cognia_shim_zdotdir" ]]; then
  export USER_ZDOTDIR="$ZDOTDIR"
  export COGNIA_HAD_ZDOTDIR=1
fi
ZDOTDIR="$__cognia_shim_zdotdir"
unset __cognia_shim_zdotdir
"#
        .to_string()
    };
    fs::write(tempdir.join(".zshenv"), zshenv_body)?;

    let zprofile_body = if skip_user_profile {
        "# Cognia headless zsh .zprofile shim\n".to_string()
    } else {
        r#"# Cognia zsh integration .zprofile shim — auto-generated, do not edit
typeset __cognia_shim_zdotdir="$ZDOTDIR"
if [[ -n "$COGNIA_HAD_ZDOTDIR" ]]; then
  export ZDOTDIR="$USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -n "$USER_ZDOTDIR" && -f "$USER_ZDOTDIR/.zprofile" ]]; then
  builtin source "$USER_ZDOTDIR/.zprofile"
fi
if [[ -n "${ZDOTDIR:-}" && "$ZDOTDIR" != "$__cognia_shim_zdotdir" ]]; then
  export USER_ZDOTDIR="$ZDOTDIR"
  export COGNIA_HAD_ZDOTDIR=1
fi
ZDOTDIR="$__cognia_shim_zdotdir"
unset __cognia_shim_zdotdir
"#
        .to_string()
    };
    fs::write(tempdir.join(".zprofile"), zprofile_body)?;

    let zshrc_user_block = if skip_user_profile {
        ""
    } else {
        r#"if [[ -z "$COGNIA_TERM_HEADLESS" && -n "$USER_ZDOTDIR" && -f "$USER_ZDOTDIR/.zshrc" ]]; then
  builtin source "$USER_ZDOTDIR/.zshrc"
fi
if [[ -n "${ZDOTDIR:-}" && "$ZDOTDIR" != "$__cognia_shim_zdotdir" ]]; then
  export USER_ZDOTDIR="$ZDOTDIR"
  export COGNIA_HAD_ZDOTDIR=1
fi
"#
    };
    let zshrc_body = format!(
        r#"# Cognia zsh integration .zshrc shim — auto-generated, do not edit
typeset __cognia_shim_zdotdir="$ZDOTDIR"
if [[ -n "$COGNIA_HAD_ZDOTDIR" ]]; then
  export ZDOTDIR="$USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
{user_block}builtin source '{script}'
if [[ -o login ]]; then
  ZDOTDIR="$__cognia_shim_zdotdir"
else
  if [[ -n "$COGNIA_HAD_ZDOTDIR" ]]; then
    export ZDOTDIR="$USER_ZDOTDIR"
  else
    unset ZDOTDIR
  fi
  unset USER_ZDOTDIR COGNIA_HAD_ZDOTDIR
fi
unset __cognia_shim_zdotdir
"#,
        user_block = zshrc_user_block,
        script = script_escaped,
    );
    fs::write(tempdir.join(".zshrc"), zshrc_body)?;

    let zlogin_body = if skip_user_profile {
        r#"# Cognia headless zsh .zlogin shim
unset ZDOTDIR USER_ZDOTDIR COGNIA_HAD_ZDOTDIR
"#
        .to_string()
    } else {
        r#"# Cognia zsh integration .zlogin shim — auto-generated, do not edit
if [[ -n "$COGNIA_HAD_ZDOTDIR" ]]; then
  export ZDOTDIR="$USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -z "$COGNIA_TERM_HEADLESS" && -n "$USER_ZDOTDIR" && -f "$USER_ZDOTDIR/.zlogin" ]]; then
  builtin source "$USER_ZDOTDIR/.zlogin"
fi
unset USER_ZDOTDIR COGNIA_HAD_ZDOTDIR
"#
        .to_string()
    };
    fs::write(tempdir.join(".zlogin"), zlogin_body)?;

    let mut env = HashMap::new();
    env.insert("COGNIA_TERM_NONCE".to_string(), nonce.to_string());
    let explicit_zdotdir = caller_env
        .and_then(|map| map.get("ZDOTDIR"))
        .filter(|v| !v.is_empty())
        .cloned()
        .or_else(|| std::env::var("ZDOTDIR").ok().filter(|v| !v.is_empty()));
    if let Some(prior) = explicit_zdotdir {
        env.insert("USER_ZDOTDIR".to_string(), prior);
        env.insert("COGNIA_HAD_ZDOTDIR".to_string(), "1".to_string());
    } else if let Some(home) = caller_env
        .and_then(|map| map.get("HOME"))
        .filter(|v| !v.is_empty())
        .cloned()
        .or_else(|| std::env::var("HOME").ok().filter(|v| !v.is_empty()))
    {
        env.insert("USER_ZDOTDIR".to_string(), home);
    }
    env.insert(
        "ZDOTDIR".to_string(),
        tempdir.to_string_lossy().into_owned(),
    );

    Ok(IntegrationSetup {
        extra_args: Vec::new(),
        env_overrides: env,
        tempdir: Some(tempdir),
    })
}

/// UTF-8 prelude injected at the front of PowerShell's `-Command`. Pins all
/// three encodings PowerShell consults so that subsequent output (and pipes
/// to native commands) are UTF-8 regardless of the system codepage. The
/// `($false)` argument selects the no-BOM UTF-8 encoder. Wrapped in
/// try/catch so a locked-down host that forbids touching `[Console]` can't
/// abort the rest of the command.
const PWSH_UTF8_PRELUDE: &str = "try { [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}";

fn build_pwsh(
    script_dir: &Path,
    nonce: &str,
    enable_integration: bool,
    force_utf8: bool,
    skip_user_profile: bool,
) -> io::Result<IntegrationSetup> {
    let script = script_dir.join("shell-integration.ps1");
    let want_integration = enable_integration && script.exists();

    // Nothing to do — let PowerShell launch with its own defaults.
    if !force_utf8 && !want_integration {
        return Ok(IntegrationSetup::empty());
    }

    let mut command = String::new();
    if force_utf8 {
        command.push_str(PWSH_UTF8_PRELUDE);
    }

    let mut env = HashMap::new();
    if want_integration {
        if !command.is_empty() {
            command.push_str(" ; ");
        }
        // Dot-source $PROFILE first (try/catch so a missing/erroring profile
        // doesn't abort), then our integration script. Single quotes in the
        // path are doubled per PowerShell single-quote escaping rules.
        // Headless spawns skip the profile entirely — `-NoProfile` on the
        // argv can't suppress this explicit dot-source, so the knob must
        // reach down here.
        let script_str = script.to_string_lossy();
        if skip_user_profile {
            command.push_str(&format!(
                ". '{script}'",
                script = script_str.replace('\'', "''")
            ));
        } else {
            command.push_str(&format!(
                "try {{ if (Test-Path $PROFILE) {{ . $PROFILE }} }} catch {{}} ; . '{script}'",
                script = script_str.replace('\'', "''")
            ));
        }
        env.insert("COGNIA_TERM_NONCE".to_string(), nonce.to_string());
    }

    // `-ExecutionPolicy Bypass` lets us dot-source the bundled (unsigned)
    // integration script even when the machine policy is `Restricted` — the
    // default for `powershell.exe` (Windows PowerShell 5.1) on client SKUs.
    // `-NoExit -Command "..."` runs the inline command then drops to the
    // interactive prompt.
    Ok(IntegrationSetup {
        extra_args: vec![
            "-NoLogo".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-NoExit".to_string(),
            "-Command".to_string(),
            command,
        ],
        env_overrides: env,
        tempdir: None,
    })
}

/// cmd.exe setup. There is no rc-file hook for OSC 633 integration, so the
/// only thing we can do is pin the console codepage to UTF-8 (65001) when
/// requested. `/K <cmd>` runs the command then stays interactive; the
/// `>nul` suppresses chcp's "Active code page: 65001" banner.
fn build_cmd(force_utf8: bool) -> IntegrationSetup {
    if !force_utf8 {
        return IntegrationSetup::empty();
    }
    IntegrationSetup {
        extra_args: vec!["/K".to_string(), "chcp 65001>nul".to_string()],
        env_overrides: HashMap::new(),
        tempdir: None,
    }
}

fn build_fish(script_dir: &Path, nonce: &str) -> io::Result<IntegrationSetup> {
    let script = script_dir.join("shell-integration.fish");
    if !script.exists() {
        return Ok(IntegrationSetup::empty());
    }
    let mut env = HashMap::new();
    env.insert("COGNIA_TERM_NONCE".to_string(), nonce.to_string());
    // fish loads its own conf.d / user config before evaluating
    // `--init-command`, so user functions are in scope by the time we
    // attach our `fish_prompt` / `fish_preexec` event handlers.
    let cmd = format!("source '{}'", script.to_string_lossy().replace('\'', "\\'"));
    Ok(IntegrationSetup {
        extra_args: vec!["--init-command".to_string(), cmd],
        env_overrides: env,
        tempdir: None,
    })
}

fn build_nu(script_dir: &Path, nonce: &str) -> io::Result<IntegrationSetup> {
    let script = script_dir.join("shell-integration.nu");
    if !script.exists() {
        return Ok(IntegrationSetup::empty());
    }
    // Nushell's `--config` REPLACES the user's config rather than
    // composing — so we generate a temp config that explicitly
    // re-sources the user's regular config first, then sources our
    // hook script. The temp dir survives via `IntegrationSetup.tempdir`.
    let tempdir = std::env::temp_dir().join(format!("cognia-nu-{nonce}"));
    fs::create_dir_all(&tempdir)?;
    let config_path = tempdir.join("config.nu");
    let user_default = default_nu_config_path();
    let mut body = String::new();
    // Re-source the user's regular config when one exists, ignoring
    // errors so a missing / empty file doesn't abort our hooks.
    if let Some(user) = user_default {
        body.push_str(&format!(
            "try {{ source '{user}' }} catch {{ }}\n",
            user = user.to_string_lossy().replace('\'', "''")
        ));
    }
    body.push_str(&format!(
        "source '{script}'\n",
        script = script.to_string_lossy().replace('\'', "''")
    ));
    fs::write(&config_path, body)?;
    let mut env = HashMap::new();
    env.insert("COGNIA_TERM_NONCE".to_string(), nonce.to_string());
    Ok(IntegrationSetup {
        extra_args: vec![
            "--config".to_string(),
            config_path.to_string_lossy().into_owned(),
        ],
        env_overrides: env,
        tempdir: Some(tempdir),
    })
}

/// Best-effort guess at the user's regular nushell config path. We don't
/// care if this is wrong — the temp config wraps the source in try/catch.
fn default_nu_config_path() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var("APPDATA")
            .ok()
            .map(|appdata| PathBuf::from(appdata).join("nushell").join("config.nu"))
    } else {
        std::env::var("XDG_CONFIG_HOME")
            .ok()
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var("HOME")
                    .ok()
                    .map(|h| PathBuf::from(h).join(".config"))
            })
            .map(|cfg| cfg.join("nushell").join("config.nu"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_bash_from_unix_path() {
        assert_eq!(ShellKind::from_shell_path("/usr/bin/bash"), ShellKind::Bash);
        assert_eq!(ShellKind::from_shell_path("bash"), ShellKind::Bash);
    }

    #[test]
    fn detects_zsh() {
        assert_eq!(
            ShellKind::from_shell_path("/usr/local/bin/zsh"),
            ShellKind::Zsh
        );
    }

    #[test]
    fn detects_pwsh_with_windows_extension() {
        assert_eq!(
            ShellKind::from_shell_path("C:/Program Files/PowerShell/7/pwsh.exe"),
            ShellKind::Pwsh
        );
        assert_eq!(
            ShellKind::from_shell_path(
                "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
            ),
            ShellKind::PowerShell
        );
    }

    #[test]
    fn detects_cmd_explicitly() {
        // Windows cmd.exe is recognised but still gets an empty setup.
        assert_eq!(
            ShellKind::from_shell_path("C:\\Windows\\System32\\cmd.exe"),
            ShellKind::Cmd
        );
        assert_eq!(ShellKind::from_shell_path("cmd"), ShellKind::Cmd);
    }

    #[test]
    fn detects_fish_and_nu() {
        assert_eq!(ShellKind::from_shell_path("/usr/bin/fish"), ShellKind::Fish);
        assert_eq!(ShellKind::from_shell_path("fish"), ShellKind::Fish);
        assert_eq!(
            ShellKind::from_shell_path("/usr/local/bin/nu"),
            ShellKind::Nu
        );
        assert_eq!(ShellKind::from_shell_path("nu"), ShellKind::Nu);
    }

    #[test]
    fn build_fish_returns_empty_when_script_missing() {
        let tempdir = std::env::temp_dir().join("cognia-test-fish-noscript");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Fish, &tempdir, "n", true, true).unwrap();
        assert!(setup.extra_args.is_empty());
    }

    #[test]
    fn build_fish_emits_init_command_when_script_present() {
        let tempdir = std::env::temp_dir().join("cognia-test-fish-yes");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.fish");
        let _ = fs::write(&script, "# test stub");
        let setup = build(ShellKind::Fish, &tempdir, "nonce-xyz", true, true).unwrap();
        assert_eq!(
            setup.extra_args.first().map(String::as_str),
            Some("--init-command")
        );
        let cmd = setup.extra_args.get(1).cloned().unwrap_or_default();
        assert!(cmd.starts_with("source "));
        assert!(cmd.contains("shell-integration.fish"));
        assert_eq!(
            setup
                .env_overrides
                .get("COGNIA_TERM_NONCE")
                .map(String::as_str),
            Some("nonce-xyz")
        );
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn build_nu_writes_temp_config_referencing_the_script() {
        let tempdir = std::env::temp_dir().join("cognia-test-nu");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.nu");
        let _ = fs::write(&script, "# test nu stub");
        let setup = build(ShellKind::Nu, &tempdir, "n-abc", true, true).unwrap();
        assert_eq!(
            setup.extra_args.first().map(String::as_str),
            Some("--config")
        );
        let cfg_path = setup.extra_args.get(1).cloned().unwrap_or_default();
        let cfg_body = fs::read_to_string(&cfg_path).expect("temp config readable");
        assert!(cfg_body.contains("source"));
        assert!(cfg_body.contains("shell-integration.nu"));
        assert!(setup.tempdir.is_some());
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn build_cmd_returns_empty_setup_without_utf8() {
        let tempdir = std::env::temp_dir().join("cognia-test-cmd-int");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Cmd, &tempdir, "n", true, false).unwrap();
        assert!(setup.extra_args.is_empty());
        assert!(setup.env_overrides.is_empty());
        assert!(setup.tempdir.is_none());
    }

    #[test]
    fn build_cmd_pins_codepage_when_force_utf8() {
        let tempdir = std::env::temp_dir().join("cognia-test-cmd-utf8");
        let _ = fs::create_dir_all(&tempdir);
        // force_utf8 applies even with integration disabled — cmd has no hook.
        let setup = build(ShellKind::Cmd, &tempdir, "n", false, true).unwrap();
        assert_eq!(setup.extra_args.first().map(String::as_str), Some("/K"));
        assert!(setup.extra_args.iter().any(|a| a.contains("chcp 65001")));
        assert!(setup.env_overrides.is_empty());
    }

    #[test]
    fn case_insensitive_recogniser() {
        assert_eq!(ShellKind::from_shell_path("C:/PWSH.EXE"), ShellKind::Pwsh);
    }

    #[test]
    fn build_bash_with_missing_script_is_empty() {
        // Use a temp dir we know is empty so the script lookup fails.
        let tempdir = std::env::temp_dir().join("cognia-test-empty-int");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Bash, &tempdir, "n", true, true).unwrap();
        assert!(setup.extra_args.is_empty());
        assert!(setup.env_overrides.is_empty());
    }

    #[test]
    fn build_bash_with_script_sets_rcfile_and_nonce() {
        let tempdir = std::env::temp_dir().join("cognia-test-bash-int");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.bash");
        fs::write(&script, "# stub").unwrap();
        let setup = build(ShellKind::Bash, &tempdir, "nonce-123", true, true).unwrap();
        assert_eq!(setup.extra_args[0], "--rcfile");
        assert!(setup.extra_args[1].ends_with("shell-integration.bash"));
        assert_eq!(
            setup.env_overrides.get("COGNIA_TERM_NONCE"),
            Some(&"nonce-123".to_string())
        );
        let _ = fs::remove_file(script);
    }

    #[test]
    fn build_zsh_with_script_creates_zdotdir_with_shim() {
        let tempdir = std::env::temp_dir().join("cognia-test-zsh-int");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.zsh");
        fs::write(&script, "# stub").unwrap();
        let mut custom_env = HashMap::new();
        custom_env.insert("ZDOTDIR".into(), "/custom/zdot".into());
        let setup = build_with_env(
            ShellKind::Zsh,
            &tempdir,
            "zsh-nonce",
            true,
            true,
            false,
            Some(&custom_env),
        )
        .unwrap();
        let zdot = PathBuf::from(setup.env_overrides.get("ZDOTDIR").expect("ZDOTDIR set"));
        assert_eq!(
            setup.env_overrides.get("USER_ZDOTDIR").map(String::as_str),
            Some("/custom/zdot")
        );
        assert_eq!(
            setup
                .env_overrides
                .get("COGNIA_HAD_ZDOTDIR")
                .map(String::as_str),
            Some("1")
        );
        for name in [".zshenv", ".zprofile", ".zshrc", ".zlogin"] {
            assert!(zdot.join(name).is_file(), "missing {name}");
        }
        let shim = fs::read_to_string(zdot.join(".zshrc")).unwrap();
        assert!(shim.contains("USER_ZDOTDIR"));
        assert!(shim.contains("shell-integration.zsh"));
        assert!(setup.tempdir.is_some());
        // Cleanup
        let _ = fs::remove_dir_all(setup.tempdir.unwrap());
        let _ = fs::remove_file(script);
    }

    #[test]
    fn normalize_shell_args_strips_bash_login_flags_when_integrated() {
        let (args, login) = normalize_shell_args(
            ShellKind::Bash,
            &["--login".into(), "-li".into(), "--".into(), "-l".into()],
            true,
        );
        assert!(login);
        assert_eq!(args, vec!["-i", "--", "-l"]);

        let (untouched, disabled_login) =
            normalize_shell_args(ShellKind::Bash, &["--login".into()], false);
        assert!(!disabled_login);
        assert_eq!(untouched, vec!["--login"]);
    }

    #[test]
    fn build_pwsh_with_script_sources_profile_and_integration() {
        let tempdir = std::env::temp_dir().join("cognia-test-pwsh-int");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.ps1");
        fs::write(&script, "# stub").unwrap();
        let setup = build(ShellKind::Pwsh, &tempdir, "ps-nonce", true, true).unwrap();
        assert!(setup.extra_args.contains(&"-NoExit".to_string()));
        assert!(setup.extra_args.contains(&"-Command".to_string()));
        // -ExecutionPolicy Bypass is required so the bundled (unsigned)
        // integration script can be dot-sourced under a Restricted policy.
        let policy_idx = setup
            .extra_args
            .iter()
            .position(|a| a == "-ExecutionPolicy")
            .expect("-ExecutionPolicy present");
        assert_eq!(
            setup.extra_args.get(policy_idx + 1).map(String::as_str),
            Some("Bypass")
        );
        let cmd_idx = setup
            .extra_args
            .iter()
            .position(|a| a == "-Command")
            .unwrap();
        let cmd = &setup.extra_args[cmd_idx + 1];
        // UTF-8 prelude runs before the profile/integration sourcing.
        assert!(cmd.contains("OutputEncoding"));
        assert!(cmd.contains("$PROFILE"));
        assert!(cmd.contains("shell-integration.ps1"));
        assert_eq!(
            setup
                .env_overrides
                .get("COGNIA_TERM_NONCE")
                .map(String::as_str),
            Some("ps-nonce")
        );
        let _ = fs::remove_file(script);
    }

    #[test]
    fn build_pwsh_force_utf8_only_skips_integration() {
        // No script present + integration disabled, but force_utf8 on: we
        // still launch with the UTF-8 prelude and ExecutionPolicy Bypass,
        // but no $PROFILE/integration sourcing and no nonce.
        let tempdir = std::env::temp_dir().join("cognia-test-pwsh-utf8only");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Pwsh, &tempdir, "n", false, true).unwrap();
        let cmd_idx = setup
            .extra_args
            .iter()
            .position(|a| a == "-Command")
            .expect("-Command present");
        let cmd = &setup.extra_args[cmd_idx + 1];
        assert!(cmd.contains("OutputEncoding"));
        assert!(!cmd.contains("$PROFILE"));
        assert!(!cmd.contains("shell-integration.ps1"));
        assert!(setup.env_overrides.is_empty());
        assert!(setup.extra_args.contains(&"Bypass".to_string()));
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn build_pwsh_empty_when_no_integration_and_no_utf8() {
        let tempdir = std::env::temp_dir().join("cognia-test-pwsh-noop");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Pwsh, &tempdir, "n", false, false).unwrap();
        assert!(setup.extra_args.is_empty());
        assert!(setup.env_overrides.is_empty());
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn build_bash_skipped_when_integration_disabled() {
        // Even with the script present, a disabled toggle spawns bash clean.
        let tempdir = std::env::temp_dir().join("cognia-test-bash-disabled");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.bash");
        fs::write(&script, "# stub").unwrap();
        let setup = build(ShellKind::Bash, &tempdir, "n", false, true).unwrap();
        assert!(setup.extra_args.is_empty());
        assert!(setup.env_overrides.is_empty());
        let _ = fs::remove_file(script);
    }

    #[test]
    fn pwsh_command_escapes_embedded_quotes_in_path() {
        let tempdir = std::env::temp_dir().join("cognia-test-pwsh'quoted-int");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.ps1");
        fs::write(&script, "# stub").unwrap();
        let setup = build(ShellKind::Pwsh, &tempdir, "n", true, true).unwrap();
        let cmd_idx = setup
            .extra_args
            .iter()
            .position(|a| a == "-Command")
            .unwrap();
        let cmd = &setup.extra_args[cmd_idx + 1];
        // Embedded single quotes are doubled per PowerShell single-quote escape rules.
        assert!(cmd.contains("''"));
        let _ = fs::remove_file(script);
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn build_pwsh_headless_skips_the_user_profile() {
        let tempdir = std::env::temp_dir().join("cognia-test-pwsh-headless");
        let _ = fs::create_dir_all(&tempdir);
        let script = tempdir.join("shell-integration.ps1");
        fs::write(&script, "# stub").unwrap();
        let setup =
            build_with_profile(ShellKind::Pwsh, &tempdir, "hl-nonce", true, true, true).unwrap();
        let cmd_idx = setup
            .extra_args
            .iter()
            .position(|a| a == "-Command")
            .unwrap();
        let cmd = &setup.extra_args[cmd_idx + 1];
        // The integration script still loads, the user's $PROFILE does not.
        assert!(cmd.contains("shell-integration.ps1"));
        assert!(!cmd.contains("$PROFILE"));
        let _ = fs::remove_file(script);
        let _ = fs::remove_dir_all(&tempdir);
    }

    #[test]
    fn unknown_shell_returns_empty_setup() {
        let tempdir = std::env::temp_dir().join("cognia-test-unknown-int");
        let _ = fs::create_dir_all(&tempdir);
        let setup = build(ShellKind::Unknown, &tempdir, "n", true, true).unwrap();
        assert!(setup.extra_args.is_empty());
        assert!(setup.env_overrides.is_empty());
        assert!(setup.tempdir.is_none());
    }

    #[test]
    fn normalize_shell_args_preserves_login_when_command_flag_present() {
        let cases = [
            vec!["-l".to_string(), "-c".to_string(), "echo hi".to_string()],
            vec![
                "--login".to_string(),
                "-c".to_string(),
                "echo hi".to_string(),
            ],
            vec!["-lc".to_string(), "echo hi".to_string()],
        ];
        for args in cases {
            let (out, login) = normalize_shell_args(ShellKind::Bash, &args, true);
            assert_eq!(out, args, "must not strip login flag when -c is present");
            assert!(!login);
        }
        // Interactive login bash without -c still strips -l and sets login=true.
        let interactive = vec!["-l".to_string(), "-i".to_string()];
        let (out, login) = normalize_shell_args(ShellKind::Bash, &interactive, true);
        assert_eq!(out, vec!["-i".to_string()]);
        assert!(login);
    }
}
