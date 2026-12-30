//! Install a Cognia host as an OS service (ADR-0224).
//!
//! One writer renders every service definition Cognia installs: the always-on
//! server host's LaunchDaemon or systemd unit, and the desktop's durable
//! terminal host's login agent. The work is split so that nothing here touches
//! the machine except through [`ServiceIo`]:
//!
//! - [`render_launchd_plist`] / [`render_systemd_unit`] are pure text,
//! - [`install_plan`] / [`uninstall_plan`] decide the file and the commands for
//!   a scope and platform,
//! - [`install`], [`uninstall`] and [`status`] apply a plan through an IO port,
//!   which [`SystemIo`] implements for real and tests replace.
//!
//! Windows has no host service here: its terminal host keeps a logon task of
//! its own, and an always-on server on Windows is out of scope (ADR-0224).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

pub mod install_home;
pub mod line_message;
#[cfg(unix)]
pub mod local_socket;
pub mod member_desktop;
pub mod recovery_socket;
pub mod run_history;
pub mod sd_notify;
pub mod server;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
pub mod update_agent;

/// Where a service runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceScope {
    /// Per-user: a LaunchAgent or a `systemd --user` unit. Starts at login (or
    /// at boot on Linux when the user has lingering enabled).
    User,
    /// Machine-wide: a LaunchDaemon or a system unit. Starts at boot with no
    /// login, and runs as [`ServiceSpec::run_as`].
    System,
}

impl ServiceScope {
    pub fn as_str(self) -> &'static str {
        match self {
            ServiceScope::User => "user",
            ServiceScope::System => "system",
        }
    }
}

/// The service managers this crate writes for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServicePlatform {
    MacOs,
    Linux,
}

impl ServicePlatform {
    /// The platform this binary was built for, if it has a service manager here.
    pub fn current() -> Result<Self, ServiceError> {
        if cfg!(target_os = "macos") {
            Ok(ServicePlatform::MacOs)
        } else if cfg!(target_os = "linux") {
            Ok(ServicePlatform::Linux)
        } else {
            Err(ServiceError::UnsupportedPlatform)
        }
    }
}

/// systemd's start-rate window for a Cognia service (ADR-0260 §4.4).
pub const SYSTEMD_START_LIMIT_INTERVAL_SECS: u32 = 600;
/// Starts systemd allows inside [`SYSTEMD_START_LIMIT_INTERVAL_SECS`]: five of
/// the service's own, plus the ones a failed self-update takes (every trial and
/// the start that gives it up), so an update never spends the budget the
/// restored version needs.
pub const SYSTEMD_START_LIMIT_BURST: u32 = 5 + install_home::MAX_TRIAL_BOOTS + 1;
/// The shortest gap between two launchd relaunches (ADR-0260 §4.4).
pub const LAUNCHD_THROTTLE_INTERVAL_SECS: u32 = 10;

/// How the service manager restarts the process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartPolicy {
    /// Restart whenever it exits (launchd `KeepAlive`, systemd `Restart=always`).
    Always,
    /// Restart only after a failure (systemd `Restart=on-failure`; launchd has
    /// no distinction and keeps it alive).
    OnFailure,
}

/// Everything a service definition says, independent of the service manager.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceSpec {
    /// launchd label, reverse-DNS (`com.cognia.server`).
    pub label: String,
    /// systemd unit stem (`cognia-server` → `cognia-server.service`).
    pub unit: String,
    pub description: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub working_directory: Option<PathBuf>,
    /// One file for stdout and stderr.
    pub log_path: Option<PathBuf>,
    /// Account the process runs as in [`ServiceScope::System`]. Ignored in the
    /// user scope, where it is always the installing user.
    pub run_as: Option<String>,
    /// systemd credentials (`LoadCredential=<name>:<path>`), read by the
    /// manager as root and exposed to the process under
    /// `$CREDENTIALS_DIRECTORY/<name>`. launchd has no equivalent; specs that
    /// rely on one also carry a file fallback in `env`.
    pub credentials: Vec<(String, PathBuf)>,
    pub restart: RestartPolicy,
    /// When true on systemd, emit `Type=notify` so systemd waits for `READY=1`
    /// from the daemon before marking the unit active.
    pub systemd_notify: bool,
    /// Optional systemd `WatchdogSec=<secs>` supervising the outer server
    /// process via periodic `WATCHDOG=1` pings.
    pub watchdog_secs: Option<u64>,
    /// How long a stop may take before SIGKILL (systemd `TimeoutStopSec`,
    /// launchd `ExitTimeOut`), so a graceful drain outlives the managers'
    /// much shorter defaults (R-05 / F5).
    pub timeout_stop_secs: Option<u64>,
}

/// Locations that depend on who is installing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallerContext {
    /// Home directory of the installing user (user scope definitions live here).
    pub home: PathBuf,
    /// Numeric uid of the installing user (the launchd `gui/<uid>` domain).
    pub uid: u32,
}

impl InstallerContext {
    /// The current process's user.
    pub fn current() -> Result<Self, ServiceError> {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or(ServiceError::NoHome)?;
        Ok(Self {
            home,
            uid: current_uid(),
        })
    }
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

/// Whether this process can write a system-scope definition.
pub fn running_as_root() -> bool {
    current_uid() == 0
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ServiceError {
    #[error("this platform has no supported service manager (macOS launchd or Linux systemd)")]
    UnsupportedPlatform,
    #[error("HOME is not set, so the user-scope service location is unknown")]
    NoHome,
    #[error("a system-scope service needs `run_as`: it must never run as root by default")]
    SystemScopeWithoutUser,
    #[error("installing a system-scope service needs root; rerun with sudo or choose the user scope")]
    NotRoot,
    #[error("{0}")]
    Invalid(String),
    #[error("{action} failed: {detail}")]
    Io { action: String, detail: String },
    #[error("`{command}` exited unsuccessfully: {stderr}")]
    Command { command: String, stderr: String },
}

/// The file a plan writes and the commands it runs around it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallPlan {
    pub definition_path: PathBuf,
    pub definition: String,
    /// Unix mode for the definition file.
    pub mode: u32,
    /// Run before writing; failures are ignored (unloading a service that was
    /// never loaded is not an error).
    pub unload: Vec<Vec<String>>,
    /// Run after writing; every one must succeed.
    pub load: Vec<Vec<String>>,
    /// Things the operator should know that the plan cannot do for them.
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallPlan {
    pub definition_path: PathBuf,
    /// Run before removing the file. A failure is fine as long as the service
    /// is not loaded afterwards ([`uninstall`] checks).
    pub unload: Vec<Vec<String>>,
    /// Run after removing the file; failures are ignored.
    pub after: Vec<Vec<String>>,
}

fn definition_path(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
) -> PathBuf {
    match (platform, scope) {
        (ServicePlatform::MacOs, ServiceScope::User) => ctx
            .home
            .join("Library/LaunchAgents")
            .join(format!("{}.plist", spec.label)),
        (ServicePlatform::MacOs, ServiceScope::System) => {
            PathBuf::from("/Library/LaunchDaemons").join(format!("{}.plist", spec.label))
        }
        (ServicePlatform::Linux, ServiceScope::User) => ctx
            .home
            .join(".config/systemd/user")
            .join(format!("{}.service", spec.unit)),
        (ServicePlatform::Linux, ServiceScope::System) => {
            PathBuf::from("/etc/systemd/system").join(format!("{}.service", spec.unit))
        }
    }
}

fn launchd_domain(scope: ServiceScope, ctx: &InstallerContext) -> String {
    match scope {
        ServiceScope::User => format!("gui/{}", ctx.uid),
        ServiceScope::System => "system".to_string(),
    }
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_string()).collect()
}

fn validate(spec: &ServiceSpec, scope: ServiceScope) -> Result<(), ServiceError> {
    let label_ok = !spec.label.is_empty()
        && spec
            .label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    if !label_ok {
        return Err(ServiceError::Invalid(format!(
            "service label {:?} must be non-empty ASCII letters, digits, '.', '-' or '_'",
            spec.label
        )));
    }
    let unit_ok = !spec.unit.is_empty()
        && spec
            .unit
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if !unit_ok {
        return Err(ServiceError::Invalid(format!(
            "unit name {:?} must be non-empty ASCII letters, digits, '-' or '_'",
            spec.unit
        )));
    }
    if !spec.program.is_absolute() {
        return Err(ServiceError::Invalid(format!(
            "service program {} must be an absolute path",
            spec.program.display()
        )));
    }
    for (name, _) in &spec.credentials {
        if name.is_empty() || name.contains(['/', ':']) {
            return Err(ServiceError::Invalid(format!(
                "credential name {name:?} must be non-empty and contain no '/' or ':'"
            )));
        }
    }
    if scope == ServiceScope::System && spec.run_as.as_deref().unwrap_or("").is_empty() {
        return Err(ServiceError::SystemScopeWithoutUser);
    }
    Ok(())
}

/// The definition file and commands that install `spec`.
pub fn install_plan(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
) -> Result<InstallPlan, ServiceError> {
    validate(spec, scope)?;
    let path = definition_path(spec, scope, platform, ctx);
    let path_text = path.to_string_lossy().into_owned();
    match platform {
        ServicePlatform::MacOs => {
            let domain = launchd_domain(scope, ctx);
            Ok(InstallPlan {
                definition: render_launchd_plist(spec, scope),
                definition_path: path,
                // launchd refuses a daemon plist that is group- or world-writable.
                mode: match scope {
                    ServiceScope::User => 0o600,
                    ServiceScope::System => 0o644,
                },
                unload: vec![argv(&[
                    "launchctl",
                    "bootout",
                    &format!("{domain}/{}", spec.label),
                ])],
                load: vec![argv(&["launchctl", "bootstrap", &domain, &path_text])],
                notes: Vec::new(),
            })
        }
        ServicePlatform::Linux => {
            let unit = format!("{}.service", spec.unit);
            // `enable --now` leaves an already-running unit on its old
            // definition; `restart` applies a reinstall (and starts a new one).
            let (reload, enable, restart, notes) = match scope {
                ServiceScope::User => (
                    argv(&["systemctl", "--user", "daemon-reload"]),
                    argv(&["systemctl", "--user", "enable", &unit]),
                    argv(&["systemctl", "--user", "restart", &unit]),
                    vec![
                        "A user unit starts at login. Run `loginctl enable-linger $USER` once \
                         so it starts at boot without one."
                            .to_string(),
                    ],
                ),
                ServiceScope::System => (
                    argv(&["systemctl", "daemon-reload"]),
                    argv(&["systemctl", "enable", &unit]),
                    argv(&["systemctl", "restart", &unit]),
                    Vec::new(),
                ),
            };
            Ok(InstallPlan {
                definition: render_systemd_unit(spec, scope),
                definition_path: path,
                mode: match scope {
                    ServiceScope::User => 0o600,
                    ServiceScope::System => 0o644,
                },
                unload: Vec::new(),
                load: vec![reload, enable, restart],
                notes,
            })
        }
    }
}

/// The commands and file that remove a service installed with [`install_plan`].
pub fn uninstall_plan(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
) -> UninstallPlan {
    let path = definition_path(spec, scope, platform, ctx);
    match platform {
        ServicePlatform::MacOs => UninstallPlan {
            unload: vec![argv(&[
                "launchctl",
                "bootout",
                &format!("{}/{}", launchd_domain(scope, ctx), spec.label),
            ])],
            after: Vec::new(),
            definition_path: path,
        },
        ServicePlatform::Linux => {
            let unit = format!("{}.service", spec.unit);
            let (disable, reload) = match scope {
                ServiceScope::User => (
                    argv(&["systemctl", "--user", "disable", "--now", &unit]),
                    argv(&["systemctl", "--user", "daemon-reload"]),
                ),
                ServiceScope::System => (
                    argv(&["systemctl", "disable", "--now", &unit]),
                    argv(&["systemctl", "daemon-reload"]),
                ),
            };
            UninstallPlan {
                unload: vec![disable],
                after: vec![reload],
                definition_path: path,
            }
        }
    }
}

/// The command that queries the service manager's live state for `spec`.
///
/// On Linux we ask `systemctl show` for `LoadState`, `ActiveState` and
/// `SubState` rather than `is-active`: `is-active` exits non-zero both for a
/// stopped/missing unit (3/4) and for manager/bus communication failures (1),
/// and treats `activating`/`deactivating` as inactive. `systemctl show` exits
/// 0 whenever the manager answers (even for `LoadState=not-found`) and fails
/// non-zero when the manager cannot be reached, so an unknown state is never
/// mistaken for "stopped".
pub fn status_command(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
) -> Vec<String> {
    match platform {
        ServicePlatform::MacOs => argv(&[
            "launchctl",
            "print",
            &format!("{}/{}", launchd_domain(scope, ctx), spec.label),
        ]),
        ServicePlatform::Linux => {
            let unit = format!("{}.service", spec.unit);
            match scope {
                ServiceScope::User => argv(&[
                    "systemctl",
                    "--user",
                    "show",
                    "--no-pager",
                    "--property=LoadState,ActiveState,SubState",
                    &unit,
                ]),
                ServiceScope::System => argv(&[
                    "systemctl",
                    "show",
                    "--no-pager",
                    "--property=LoadState,ActiveState,SubState",
                    &unit,
                ]),
            }
        }
    }
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// A launchd property list for `spec`.
pub fn render_launchd_plist(spec: &ServiceSpec, scope: ServiceScope) -> String {
    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \
         \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n<dict>\n",
    );
    let _ = writeln!(
        out,
        "  <key>Label</key>\n  <string>{}</string>",
        xml_escape(&spec.label)
    );
    out.push_str("  <key>ProgramArguments</key>\n  <array>\n");
    let _ = writeln!(
        out,
        "    <string>{}</string>",
        xml_escape(&spec.program.to_string_lossy())
    );
    for arg in &spec.args {
        let _ = writeln!(out, "    <string>{}</string>", xml_escape(arg));
    }
    out.push_str("  </array>\n");
    if !spec.env.is_empty() {
        out.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
        for (key, value) in &spec.env {
            let _ = writeln!(
                out,
                "    <key>{}</key>\n    <string>{}</string>",
                xml_escape(key),
                xml_escape(value)
            );
        }
        out.push_str("  </dict>\n");
    }
    if let Some(dir) = &spec.working_directory {
        let _ = writeln!(
            out,
            "  <key>WorkingDirectory</key>\n  <string>{}</string>",
            xml_escape(&dir.to_string_lossy())
        );
    }
    if let Some(log) = &spec.log_path {
        let log = xml_escape(&log.to_string_lossy());
        let _ = writeln!(
            out,
            "  <key>StandardOutPath</key>\n  <string>{log}</string>\n  \
             <key>StandardErrorPath</key>\n  <string>{log}</string>"
        );
    }
    if scope == ServiceScope::System {
        if let Some(user) = &spec.run_as {
            let _ = writeln!(
                out,
                "  <key>UserName</key>\n  <string>{}</string>",
                xml_escape(user)
            );
        }
    }
    out.push_str("  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n");
    // A process that keeps exiting is relaunched at most every ten seconds
    // (ADR-0260 §5): the server owns the Brain's budget, launchd only its own.
    let _ = writeln!(
        out,
        "  <key>ThrottleInterval</key>\n  <integer>{LAUNCHD_THROTTLE_INTERVAL_SECS}</integer>"
    );
    // Zero would let a hung process stall a system shutdown for ever.
    if let Some(secs) = spec.timeout_stop_secs.filter(|secs| *secs > 0) {
        let _ = writeln!(out, "  <key>ExitTimeOut</key>\n  <integer>{secs}</integer>");
    }
    out.push_str("</dict>\n</plist>\n");
    out
}

/// One systemd `ExecStart=` word: quoted, with `\`, `"` escaped and the
/// specifier `%` and variable `$` characters doubled so systemd passes them
/// through literally.
pub fn systemd_quote(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
        .replace('$', "$$");
    format!("\"{escaped}\"")
}

/// One `Environment=` assignment: quoted, with `\`, `"` escaped and the
/// specifier `%` doubled. systemd does no variable expansion there, so `$`
/// stays as is.
fn systemd_env_quote(assignment: &str) -> String {
    let escaped = assignment
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!("\"{escaped}\"")
}

/// A path in a systemd directive that takes no quoting (`WorkingDirectory=`,
/// `StandardOutput=append:`): only the specifier character needs escaping.
fn systemd_path(path: &Path) -> String {
    path.to_string_lossy().replace('%', "%%")
}

/// A systemd unit file for `spec`.
pub fn render_systemd_unit(spec: &ServiceSpec, scope: ServiceScope) -> String {
    let mut out = String::from("[Unit]\n");
    let _ = writeln!(out, "Description={}", spec.description.replace('\n', " "));
    out.push_str("After=network-online.target\nWants=network-online.target\n");
    // Past the burst systemd stops restarting the process (ADR-0260 §5): the
    // server owns the Brain's budget, systemd only its own.
    let _ = writeln!(
        out,
        "StartLimitIntervalSec={SYSTEMD_START_LIMIT_INTERVAL_SECS}\nStartLimitBurst={SYSTEMD_START_LIMIT_BURST}"
    );
    let service_type = if spec.systemd_notify {
        "notify"
    } else {
        "simple"
    };
    let _ = writeln!(out, "\n[Service]\nType={service_type}");
    if let Some(secs) = spec.watchdog_secs.filter(|secs| *secs > 0) {
        let _ = writeln!(out, "WatchdogSec={secs}");
    }
    if let Some(secs) = spec.timeout_stop_secs.filter(|secs| *secs > 0) {
        let _ = writeln!(out, "TimeoutStopSec={secs}");
    }
    let mut exec = systemd_quote(&spec.program.to_string_lossy());
    for arg in &spec.args {
        exec.push(' ');
        exec.push_str(&systemd_quote(arg));
    }
    let _ = writeln!(out, "ExecStart={exec}");
    for (key, value) in &spec.env {
        // `Environment=` takes one quoted `KEY=value` assignment per word.
        let _ = writeln!(out, "Environment={}", systemd_env_quote(&format!("{key}={value}")));
    }
    for (name, path) in &spec.credentials {
        let _ = writeln!(out, "LoadCredential={name}:{}", systemd_path(path));
    }
    if let Some(dir) = &spec.working_directory {
        let _ = writeln!(out, "WorkingDirectory={}", systemd_path(dir));
    }
    if let Some(log) = &spec.log_path {
        let log = systemd_path(log);
        let _ = writeln!(out, "StandardOutput=append:{log}\nStandardError=append:{log}");
    }
    if scope == ServiceScope::System {
        if let Some(user) = &spec.run_as {
            let _ = writeln!(out, "User={user}");
        }
    }
    let restart = match spec.restart {
        RestartPolicy::Always => "always",
        RestartPolicy::OnFailure => "on-failure",
    };
    let _ = writeln!(out, "Restart={restart}\nRestartSec=5\n");
    let target = match scope {
        ServiceScope::User => "default.target",
        ServiceScope::System => "multi-user.target",
    };
    let _ = writeln!(out, "[Install]\nWantedBy={target}");
    out
}

/// A service definition read back: the program it runs, its arguments and
/// its environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledDefinition {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// Where a user-scope definition of `spec` lives, relative to the account's
/// home and with `/` separators, so a remote installer can read it back.
pub fn user_definition_in_home(spec: &ServiceSpec, platform: ServicePlatform) -> String {
    match platform {
        ServicePlatform::MacOs => format!("Library/LaunchAgents/{}.plist", spec.label),
        ServicePlatform::Linux => format!(".config/systemd/user/{}.service", spec.unit),
    }
}

/// Read back a definition [`render_launchd_plist`] or [`render_systemd_unit`]
/// wrote (or an operator edited in the same shape).
pub fn parse_definition(
    platform: ServicePlatform,
    text: &str,
) -> Result<InstalledDefinition, String> {
    let (argv, env) = match platform {
        ServicePlatform::MacOs => parse_launchd_plist(text)?,
        ServicePlatform::Linux => parse_systemd_unit(text)?,
    };
    let mut argv = argv.into_iter();
    let program = argv
        .next()
        .filter(|program| !program.is_empty())
        .ok_or("the definition names no program")?;
    Ok(InstalledDefinition {
        program: PathBuf::from(program),
        args: argv.collect(),
        env,
    })
}

fn xml_unescape(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// The text between `open` and the matching `close` after `from`.
fn between<'a>(text: &'a str, from: usize, open: &str, close: &str) -> Option<(&'a str, usize)> {
    let start = text[from..].find(open)? + from + open.len();
    let end = text[start..].find(close)? + start;
    Some((&text[start..end], end + close.len()))
}

/// The `<dict>` or `<array>` value that follows `<key>{key}</key>`.
fn plist_value<'a>(text: &'a str, key: &str, tag: &str) -> Option<&'a str> {
    let marker = format!("<key>{key}</key>");
    let at = text.find(&marker)? + marker.len();
    let rest = text[at..].trim_start();
    let open = format!("<{tag}>");
    if !rest.starts_with(&open) {
        return None;
    }
    let offset = text.len() - rest.len();
    between(text, offset, &open, &format!("</{tag}>")).map(|(body, _)| body)
}

fn plist_strings(body: &str) -> Vec<String> {
    let mut strings = Vec::new();
    let mut at = 0;
    while let Some((value, next)) = between(body, at, "<string>", "</string>") {
        strings.push(xml_unescape(value));
        at = next;
    }
    strings
}

type ParsedDefinition = (Vec<String>, BTreeMap<String, String>);

fn parse_launchd_plist(text: &str) -> Result<ParsedDefinition, String> {
    let argv = plist_value(text, "ProgramArguments", "array")
        .map(plist_strings)
        .ok_or("the plist has no ProgramArguments")?;
    let mut env = BTreeMap::new();
    if let Some(body) = plist_value(text, "EnvironmentVariables", "dict") {
        let mut at = 0;
        while let Some((key, next)) = between(body, at, "<key>", "</key>") {
            let (value, after) = between(body, next, "<string>", "</string>")
                .ok_or("an environment variable in the plist has no value")?;
            env.insert(xml_unescape(key), xml_unescape(value));
            at = after;
        }
    }
    Ok((argv, env))
}

/// Split one systemd directive value into words, undoing [`systemd_quote`]:
/// double-quoted words with `\` escapes, or bare words.
fn systemd_words(value: &str) -> Result<Vec<String>, String> {
    let mut words = Vec::new();
    let mut chars = value.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let Some(&first) = chars.peek() else {
            return Ok(words);
        };
        let mut word = String::new();
        if first == '"' {
            chars.next();
            loop {
                match chars.next() {
                    Some('\\') => word.push(chars.next().ok_or("a quoted word ends in `\\`")?),
                    Some('"') => break,
                    Some(c) => word.push(c),
                    None => return Err("a quoted word is not closed".into()),
                }
            }
        } else {
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                word.push(c);
                chars.next();
            }
        }
        words.push(word);
    }
}

fn parse_systemd_unit(text: &str) -> Result<ParsedDefinition, String> {
    let mut argv = None;
    let mut env = BTreeMap::new();
    for line in text.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("ExecStart=") {
            argv = Some(
                systemd_words(value)?
                    .into_iter()
                    .map(|word| word.replace("%%", "%").replace("$$", "$"))
                    .collect::<Vec<_>>(),
            );
        } else if let Some(value) = line.strip_prefix("Environment=") {
            for assignment in systemd_words(value)? {
                let assignment = assignment.replace("%%", "%");
                let (key, value) = assignment
                    .split_once('=')
                    .ok_or("an Environment= word is not KEY=value")?;
                env.insert(key.to_owned(), value.to_owned());
            }
        }
    }
    Ok((argv.ok_or("the unit has no ExecStart=")?, env))
}

/// What a command run returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutcome {
    pub success: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Everything [`install`], [`uninstall`] and [`status`] do to the machine.
pub trait ServiceIo {
    fn create_dir_all(&self, path: &Path) -> std::io::Result<()>;
    fn read_file(&self, path: &Path) -> std::io::Result<String>;
    fn write_file(&self, path: &Path, contents: &str, mode: u32) -> std::io::Result<()>;
    fn remove_file(&self, path: &Path) -> std::io::Result<()>;
    fn exists(&self, path: &Path) -> bool;
    fn run(&self, argv: &[String]) -> std::io::Result<CommandOutcome>;
}

/// The real machine.
pub struct SystemIo;

impl ServiceIo for SystemIo {
    fn create_dir_all(&self, path: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(path)
    }

    fn read_file(&self, path: &Path) -> std::io::Result<String> {
        std::fs::read_to_string(path)
    }

    fn write_file(&self, path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
        write_with_mode(path, contents.as_bytes(), mode)
    }

    fn remove_file(&self, path: &Path) -> std::io::Result<()> {
        std::fs::remove_file(path)
    }

    fn exists(&self, path: &Path) -> bool {
        path.exists()
    }

    fn run(&self, argv: &[String]) -> std::io::Result<CommandOutcome> {
        let (program, args) = argv
            .split_first()
            .ok_or_else(|| std::io::Error::other("empty command"))?;
        let output = cognia_core::process_probe::background_command(program)
            .args(args)
            .output()?;
        Ok(CommandOutcome {
            success: output.status.success(),
            exit_code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}

/// Write `bytes` to `path` with `mode`, replacing it atomically.
pub fn write_with_mode(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write as _;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("definition path has no parent"))?;
    let staging = parent.join(format!(
        ".{}.staging",
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default()
    ));
    {
        let mut file = std::fs::File::create(&staging)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    set_mode(&staging, mode)?;
    std::fs::rename(&staging, path)
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

fn command_text(argv: &[String]) -> String {
    argv.join(" ")
}

/// Tri-state result of asking the OS service manager about a service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagerState {
    /// Confirmed loaded (launchd) or active / transitioning (systemd).
    Active,
    /// Confirmed not loaded (launchd exit 113 / not-found) or inactive/dead (systemd).
    Stopped,
    /// The manager could not be queried or returned an unrecognized answer.
    Unknown(String),
}

fn outcome_detail(outcome: &CommandOutcome) -> String {
    let stderr = outcome.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_owned();
    }
    match outcome.exit_code {
        Some(code) => format!("exit code {code}"),
        None => "terminated by signal".to_owned(),
    }
}

/// Interpret the output of [`status_command`]. Fails closed to
/// [`ManagerState::Unknown`] whenever the manager could not confirm that the
/// service is stopped.
pub fn classify_status_outcome(
    platform: ServicePlatform,
    outcome: &CommandOutcome,
) -> ManagerState {
    match platform {
        ServicePlatform::MacOs => {
            if outcome.success {
                return ManagerState::Active;
            }
            // launchd reports exit code 113 ("Could not find service ... in domain ...")
            // or "No such process" (exit 3 on older releases) when the job is not loaded.
            if outcome.exit_code == Some(113)
                || outcome.stderr.contains("Could not find service")
                || outcome.stderr.contains("No such process")
            {
                ManagerState::Stopped
            } else {
                ManagerState::Unknown(outcome_detail(outcome))
            }
        }
        ServicePlatform::Linux => {
            if !outcome.success {
                return ManagerState::Unknown(outcome_detail(outcome));
            }
            let mut load_state: Option<&str> = None;
            let mut active_state: Option<&str> = None;
            let mut sub_state: Option<&str> = None;
            for line in outcome.stdout.lines() {
                let line = line.trim();
                if let Some(value) = line.strip_prefix("LoadState=") {
                    load_state = Some(value.trim());
                } else if let Some(value) = line.strip_prefix("ActiveState=") {
                    active_state = Some(value.trim());
                } else if let Some(value) = line.strip_prefix("SubState=") {
                    sub_state = Some(value.trim());
                }
            }
            let Some(active) = active_state.filter(|s| !s.is_empty()) else {
                return ManagerState::Unknown(
                    "systemctl show returned no ActiveState".to_owned(),
                );
            };
            match active {
                "inactive" | "failed" => {
                    let sub_stopped = sub_state.is_none_or(|sub| {
                        sub.is_empty() || matches!(sub, "dead" | "failed" | "exited" | "condition")
                    });
                    if sub_stopped || load_state == Some("not-found") {
                        ManagerState::Stopped
                    } else {
                        ManagerState::Active
                    }
                }
                "active" | "reloading" | "activating" | "deactivating" | "maintenance" => {
                    ManagerState::Active
                }
                other => ManagerState::Unknown(format!("unrecognized ActiveState={other}")),
            }
        }
    }
}

fn query_manager_state(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
) -> Result<ManagerState, ServiceError> {
    let status = status_command(spec, scope, platform, ctx);
    let outcome = io.run(&status).map_err(|error| ServiceError::Io {
        action: format!("run `{}`", command_text(&status)),
        detail: error.to_string(),
    })?;
    Ok(classify_status_outcome(platform, &outcome))
}

fn append_rollback_errors(error: ServiceError, rollback_errors: Vec<String>) -> ServiceError {
    if rollback_errors.is_empty() {
        return error;
    }
    let note = format!(" (rollback also failed: {})", rollback_errors.join("; "));
    match error {
        ServiceError::Command { command, stderr } => ServiceError::Command {
            command,
            stderr: format!("{stderr}{note}"),
        },
        ServiceError::Io { action, detail } => ServiceError::Io {
            action,
            detail: format!("{detail}{note}"),
        },
        ServiceError::Invalid(detail) => ServiceError::Invalid(format!("{detail}{note}")),
        other => other,
    }
}

fn rollback_install(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
    plan: &InstallPlan,
    previous_definition: Option<&str>,
    wrote_definition: bool,
    reload_previous: bool,
    restore_before_reload: impl FnOnce() -> Result<(), String>,
) -> Vec<String> {
    let mut errors = Vec::new();
    if let Err(detail) = restore_before_reload() {
        errors.push(detail);
    }
    match previous_definition {
        Some(previous) if wrote_definition => {
            if let Err(error) = io.write_file(&plan.definition_path, previous, plan.mode) {
                errors.push(format!(
                    "restore {}: {error}",
                    plan.definition_path.display()
                ));
            }
        }
        None if wrote_definition => {
            if io.exists(&plan.definition_path) {
                if let Err(error) = io.remove_file(&plan.definition_path) {
                    errors.push(format!(
                        "remove {}: {error}",
                        plan.definition_path.display()
                    ));
                }
            }
        }
        _ => {}
    }
    match platform {
        ServicePlatform::MacOs => {
            if reload_previous && previous_definition.is_some() {
                let path_text = plan.definition_path.to_string_lossy().into_owned();
                let reload = argv(&[
                    "launchctl",
                    "bootstrap",
                    &launchd_domain(scope, ctx),
                    &path_text,
                ]);
                match io.run(&reload) {
                    Ok(outcome) if outcome.success => {}
                    Ok(outcome) => errors.push(format!(
                        "`{}`: {}",
                        command_text(&reload),
                        outcome_detail(&outcome)
                    )),
                    Err(error) => {
                        errors.push(format!("`{}`: {error}", command_text(&reload)))
                    }
                }
            }
        }
        ServicePlatform::Linux => {
            let reload = match scope {
                ServiceScope::User => argv(&["systemctl", "--user", "daemon-reload"]),
                ServiceScope::System => argv(&["systemctl", "daemon-reload"]),
            };
            if wrote_definition {
                match io.run(&reload) {
                    Ok(outcome) if outcome.success => {}
                    Ok(outcome) => errors.push(format!(
                        "`{}`: {}",
                        command_text(&reload),
                        outcome_detail(&outcome)
                    )),
                    Err(error) => {
                        errors.push(format!("`{}`: {error}", command_text(&reload)))
                    }
                }
            }
            if reload_previous && previous_definition.is_some() {
                reset_start_limit(spec, scope, platform, io);
                let unit = format!("{}.service", spec.unit);
                let restart = match scope {
                    ServiceScope::User => argv(&["systemctl", "--user", "restart", &unit]),
                    ServiceScope::System => argv(&["systemctl", "restart", &unit]),
                };
                match io.run(&restart) {
                    Ok(outcome) if outcome.success => {}
                    Ok(outcome) => errors.push(format!(
                        "`{}`: {}",
                        command_text(&restart),
                        outcome_detail(&outcome)
                    )),
                    Err(error) => {
                        errors.push(format!("`{}`: {error}", command_text(&restart)))
                    }
                }
            }
        }
    }
    errors
}

/// Write the definition and load it. Returns the plan that was applied.
///
/// If replacing an existing service fails during write or load, restores the
/// previous definition and reloads it when it was active before the install,
/// so a failed repair never leaves a previously running Host stopped.
pub fn install(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
) -> Result<InstallPlan, ServiceError> {
    let prepared = prepare_install(spec, scope, platform, ctx, io)?;
    install_prepared(prepared, spec, scope, platform, ctx, io, || Ok(()))
}

/// An install whose definition is rendered and whose predecessor is read:
/// everything that can fail before the machine is changed.
pub(crate) struct PreparedInstall {
    plan: InstallPlan,
    previous_definition: Option<String>,
}

pub(crate) fn prepare_install(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
) -> Result<PreparedInstall, ServiceError> {
    let plan = install_plan(spec, scope, platform, ctx)?;
    let previous_definition = if io.exists(&plan.definition_path) {
        Some(
            io.read_file(&plan.definition_path)
                .map_err(|error| ServiceError::Io {
                    action: format!("read existing {}", plan.definition_path.display()),
                    detail: error.to_string(),
                })?,
        )
    } else {
        None
    };
    Ok(PreparedInstall {
        plan,
        previous_definition,
    })
}

/// Flush the unit's start counter, which also counts manual starts: without
/// this, reinstalling a service that crash-looped into its limit is refused.
/// Failing is fine, an unknown unit has no counter.
fn reset_start_limit(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    io: &dyn ServiceIo,
) {
    if platform != ServicePlatform::Linux {
        return;
    }
    let unit = format!("{}.service", spec.unit);
    let _ = io.run(&match scope {
        ServiceScope::User => argv(&["systemctl", "--user", "reset-failed", &unit]),
        ServiceScope::System => argv(&["systemctl", "reset-failed", &unit]),
    });
}

/// Apply a [`PreparedInstall`], running `restore_before_reload` before
/// re-loading any previous service definition during rollback (for example, to
/// repoint `install/current` back to the prior version before launchd/systemd
/// restarts it).
pub(crate) fn install_prepared(
    prepared: PreparedInstall,
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
    restore_before_reload: impl FnOnce() -> Result<(), String>,
) -> Result<InstallPlan, ServiceError> {
    let PreparedInstall {
        plan,
        previous_definition,
    } = prepared;
    let was_active = matches!(
        query_manager_state(spec, scope, platform, ctx, io),
        Ok(ManagerState::Active)
    );
    let mut reload_previous = was_active;
    for command in &plan.unload {
        if let Ok(outcome) = io.run(command) {
            if outcome.success {
                reload_previous = true;
            }
        }
    }
    if let Some(parent) = plan.definition_path.parent() {
        if let Err(error) = io.create_dir_all(parent) {
            let err = ServiceError::Io {
                action: format!("create {}", parent.display()),
                detail: error.to_string(),
            };
            let rb = rollback_install(
                spec,
                scope,
                platform,
                ctx,
                io,
                &plan,
                previous_definition.as_deref(),
                false,
                reload_previous,
                restore_before_reload,
            );
            return Err(append_rollback_errors(err, rb));
        }
    }
    if let Err(error) = io.write_file(&plan.definition_path, &plan.definition, plan.mode) {
        let err = ServiceError::Io {
            action: format!("write {}", plan.definition_path.display()),
            detail: error.to_string(),
        };
        let rb = rollback_install(
            spec,
            scope,
            platform,
            ctx,
            io,
            &plan,
            previous_definition.as_deref(),
            false,
            reload_previous,
            restore_before_reload,
        );
        return Err(append_rollback_errors(err, rb));
    }
    reset_start_limit(spec, scope, platform, io);
    for command in &plan.load {
        let outcome = match io.run(command) {
            Ok(outcome) => outcome,
            Err(error) => {
                let err = ServiceError::Io {
                    action: format!("run `{}`", command_text(command)),
                    detail: error.to_string(),
                };
                let rb = rollback_install(
                    spec,
                    scope,
                    platform,
                    ctx,
                    io,
                    &plan,
                    previous_definition.as_deref(),
                    true,
                    reload_previous,
                    restore_before_reload,
                );
                return Err(append_rollback_errors(err, rb));
            }
        };
        if !outcome.success {
            let err = ServiceError::Command {
                command: command_text(command),
                stderr: outcome.stderr.trim().to_string(),
            };
            let rb = rollback_install(
                spec,
                scope,
                platform,
                ctx,
                io,
                &plan,
                previous_definition.as_deref(),
                true,
                reload_previous,
                restore_before_reload,
            );
            return Err(append_rollback_errors(err, rb));
        }
    }
    Ok(plan)
}

/// Unload the service and remove its definition. Removing a service that was
/// never installed is not an error, but one the service manager still runs —
/// or whose state the service manager cannot confirm stopped — is: an unload
/// command may fail because nothing was loaded, so what counts is whether the
/// service manager confirms the service is stopped afterwards. While it is
/// still active or its state is unknown, the definition stays, so nothing above
/// deletes the install or data from under a running server.
pub fn uninstall(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
) -> Result<UninstallPlan, ServiceError> {
    let plan = uninstall_plan(spec, scope, platform, ctx);
    let mut unload_errors = Vec::new();
    for command in &plan.unload {
        match io.run(command) {
            Ok(outcome) if outcome.success => {}
            Ok(outcome) => unload_errors.push(format!(
                "`{}`: {}",
                command_text(command),
                outcome_detail(&outcome)
            )),
            Err(error) => unload_errors.push(format!("`{}`: {error}", command_text(command))),
        }
    }
    let status = status_command(spec, scope, platform, ctx);
    let unload_note = if unload_errors.is_empty() {
        String::new()
    } else {
        format!(" ({})", unload_errors.join("; "))
    };
    match query_manager_state(spec, scope, platform, ctx, io)? {
        ManagerState::Active => {
            return Err(ServiceError::Command {
                command: command_text(&status),
                stderr: format!(
                    "the service is still loaded after unloading it, so its definition was kept{unload_note}"
                ),
            });
        }
        ManagerState::Unknown(detail) => {
            return Err(ServiceError::Command {
                command: command_text(&status),
                stderr: format!(
                    "could not confirm that the service is stopped ({detail}), so its definition was kept{unload_note}"
                ),
            });
        }
        ManagerState::Stopped => {}
    }
    if io.exists(&plan.definition_path) {
        io.remove_file(&plan.definition_path)
            .map_err(|error| ServiceError::Io {
                action: format!("remove {}", plan.definition_path.display()),
                detail: error.to_string(),
            })?;
    }
    for command in &plan.after {
        let _ = io.run(command);
    }
    Ok(plan)
}

/// What [`status`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceStatus {
    pub definition_path: PathBuf,
    pub installed: bool,
    /// What the service manager says, including that it would not say.
    pub manager: ManagerState,
}

pub fn status(
    spec: &ServiceSpec,
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &InstallerContext,
    io: &dyn ServiceIo,
) -> ServiceStatus {
    let definition_path = definition_path(spec, scope, platform, ctx);
    let installed = io.exists(&definition_path);
    let manager = query_manager_state(spec, scope, platform, ctx, io)
        .unwrap_or_else(|error| ManagerState::Unknown(error.to_string()));
    ServiceStatus {
        definition_path,
        installed,
        manager,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn spec() -> ServiceSpec {
        ServiceSpec {
            label: "com.cognia.server".into(),
            unit: "cognia-server".into(),
            description: "Cognia always-on host".into(),
            program: PathBuf::from("/opt/cognia host/bin/cognia-server"),
            args: vec!["serve".into(), "--port".into(), "27890".into()],
            env: BTreeMap::from([
                ("COGNIA_DATA_DIR".to_string(), "/var/lib/cognia".to_string()),
                ("PATH".to_string(), "/opt/node/bin:$PATH 100%".to_string()),
            ]),
            working_directory: Some(PathBuf::from("/var/lib/cognia")),
            log_path: Some(PathBuf::from("/var/log/cognia/server.log")),
            run_as: Some("max".into()),
            credentials: vec![(
                "cognia-master-key".into(),
                PathBuf::from("/etc/cognia/master.key"),
            )],
            restart: RestartPolicy::Always,
            systemd_notify: false,
            watchdog_secs: None,
            timeout_stop_secs: None,
        }
    }

    fn ctx() -> InstallerContext {
        InstallerContext {
            home: PathBuf::from("/Users/max"),
            uid: 501,
        }
    }

    /// A service manager in memory: loading starts the service, unloading
    /// stops it unless that command is the one told to fail, and the status
    /// command answers whether it runs.
    #[derive(Default)]
    struct FakeIo {
        files: RefCell<BTreeMap<PathBuf, (String, u32)>>,
        ran: RefCell<Vec<Vec<String>>>,
        fail: Option<&'static str>,
        fail_once: RefCell<Option<&'static str>>,
        status_override: RefCell<Option<CommandOutcome>>,
        active: RefCell<bool>,
    }

    impl ServiceIo for FakeIo {
        fn create_dir_all(&self, _path: &Path) -> std::io::Result<()> {
            Ok(())
        }
        fn read_file(&self, path: &Path) -> std::io::Result<String> {
            self.files
                .borrow()
                .get(path)
                .map(|(contents, _)| contents.clone())
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "missing"))
        }
        fn write_file(&self, path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
            self.files
                .borrow_mut()
                .insert(path.to_path_buf(), (contents.to_string(), mode));
            Ok(())
        }
        fn remove_file(&self, path: &Path) -> std::io::Result<()> {
            self.files.borrow_mut().remove(path);
            Ok(())
        }
        fn exists(&self, path: &Path) -> bool {
            self.files.borrow().contains_key(path)
        }
        fn run(&self, argv: &[String]) -> std::io::Result<CommandOutcome> {
            self.ran.borrow_mut().push(argv.to_vec());
            let has = |word: &str| argv.iter().any(|arg| arg == word);
            if has("show") || has("print") {
                if let Some(overridden) = self.status_override.borrow().clone() {
                    return Ok(overridden);
                }
                let active = *self.active.borrow();
                if has("show") {
                    return Ok(CommandOutcome {
                        success: true,
                        exit_code: Some(0),
                        stdout: if active {
                            "LoadState=loaded\nActiveState=active\nSubState=running\n".into()
                        } else {
                            "LoadState=not-found\nActiveState=inactive\nSubState=dead\n".into()
                        },
                        stderr: String::new(),
                    });
                }
                return Ok(CommandOutcome {
                    success: active,
                    exit_code: Some(if active { 0 } else { 113 }),
                    stdout: String::new(),
                    stderr: if active {
                        String::new()
                    } else {
                        "Could not find service in domain".into()
                    },
                });
            }
            let failed_once = {
                let mut once = self.fail_once.borrow_mut();
                if once.is_some_and(has) {
                    *once = None;
                    true
                } else {
                    false
                }
            };
            let failed = failed_once || self.fail.is_some_and(has);
            if !failed {
                if has("restart") || has("bootstrap") {
                    *self.active.borrow_mut() = true;
                } else if has("disable") || has("bootout") {
                    *self.active.borrow_mut() = false;
                }
            }
            Ok(CommandOutcome {
                success: !failed,
                exit_code: Some(if failed { 1 } else { 0 }),
                stdout: String::new(),
                stderr: if failed { "boom".into() } else { String::new() },
            })
        }
    }

    #[test]
    fn launchd_daemon_runs_as_the_named_user_and_escapes_xml() {
        let mut spec = spec();
        spec.args.push("<&>".into());
        let plist = render_launchd_plist(&spec, ServiceScope::System);
        assert!(plist.contains("<string>com.cognia.server</string>"));
        assert!(plist.contains("<string>/opt/cognia host/bin/cognia-server</string>"));
        assert!(plist.contains("<string>&lt;&amp;&gt;</string>"));
        assert!(plist.contains("<key>UserName</key>\n  <string>max</string>"));
        assert!(plist.contains("<key>COGNIA_DATA_DIR</key>\n    <string>/var/lib/cognia</string>"));
        assert!(plist.contains("<key>StandardErrorPath</key>"));
        assert!(plist.contains("<key>KeepAlive</key>\n  <true/>"));
        assert!(plist.contains("<key>ThrottleInterval</key>\n  <integer>10</integer>"));
        assert!(plist.ends_with("</dict>\n</plist>\n"));
        assert!(!plist.contains("ExitTimeOut"));
        let drains = ServiceSpec {
            timeout_stop_secs: Some(360),
            ..spec.clone()
        };
        assert!(render_launchd_plist(&drains, ServiceScope::System)
            .contains("<key>ExitTimeOut</key>\n  <integer>360</integer>"));
        // A user agent never names a user: it is always the one logged in.
        assert!(!render_launchd_plist(&spec, ServiceScope::User).contains("UserName"));
    }

    #[test]
    fn systemd_unit_quotes_words_and_passes_specifiers_through() {
        let unit = render_systemd_unit(&spec(), ServiceScope::System);
        assert!(unit.contains(
            "ExecStart=\"/opt/cognia host/bin/cognia-server\" \"serve\" \"--port\" \"27890\""
        ));
        // `Environment=` does not expand `$`, so it must not be doubled there.
        assert!(unit.contains("Environment=\"PATH=/opt/node/bin:$PATH 100%%\""));
        assert!(unit.contains("LoadCredential=cognia-master-key:/etc/cognia/master.key"));
        assert!(unit.contains("User=max"));
        assert!(unit.contains("Restart=always"));
        // Start limits belong to [Unit]; systemd ignores them under [Service].
        let unit_section = &unit[..unit.find("[Service]").unwrap()];
        assert!(unit_section.contains("StartLimitIntervalSec=600\nStartLimitBurst=9\n"));
        assert!(unit.contains("WantedBy=multi-user.target"));
        let user = render_systemd_unit(&spec(), ServiceScope::User);
        assert!(!user.contains("User=max"));
        assert!(user.contains("WantedBy=default.target"));
        assert!(user.contains("Type=simple\n"));
        assert!(!user.contains("WatchdogSec="));

        // Specs opting into systemd notify + watchdog + stop timeout
        // emit all three directives.
        let mut supervised = spec();
        supervised.systemd_notify = true;
        supervised.watchdog_secs = Some(60);
        supervised.timeout_stop_secs = Some(360);
        let supervised_unit = render_systemd_unit(&supervised, ServiceScope::System);
        assert!(supervised_unit.contains("Type=notify\n"));
        assert!(supervised_unit.contains("WatchdogSec=60\n"));
        assert!(supervised_unit.contains("TimeoutStopSec=360\n"));
    }

    #[test]
    fn plans_put_each_scope_where_its_manager_reads_it() {
        let macos_user =
            install_plan(&spec(), ServiceScope::User, ServicePlatform::MacOs, &ctx()).unwrap();
        assert_eq!(
            macos_user.definition_path,
            PathBuf::from("/Users/max/Library/LaunchAgents/com.cognia.server.plist")
        );
        assert_eq!(macos_user.load[0], argv(&["launchctl", "bootstrap", "gui/501", "/Users/max/Library/LaunchAgents/com.cognia.server.plist"]));
        assert_eq!(macos_user.mode, 0o600);

        let macos_system =
            install_plan(&spec(), ServiceScope::System, ServicePlatform::MacOs, &ctx()).unwrap();
        assert_eq!(
            macos_system.definition_path,
            PathBuf::from("/Library/LaunchDaemons/com.cognia.server.plist")
        );
        assert_eq!(macos_system.unload[0], argv(&["launchctl", "bootout", "system/com.cognia.server"]));
        assert_eq!(macos_system.mode, 0o644);

        let linux_user =
            install_plan(&spec(), ServiceScope::User, ServicePlatform::Linux, &ctx()).unwrap();
        assert_eq!(
            linux_user.definition_path,
            PathBuf::from("/Users/max/.config/systemd/user/cognia-server.service")
        );
        assert!(linux_user.notes[0].contains("enable-linger"));
        assert_eq!(
            linux_user.load,
            vec![
                argv(&["systemctl", "--user", "daemon-reload"]),
                argv(&["systemctl", "--user", "enable", "cognia-server.service"]),
                argv(&["systemctl", "--user", "restart", "cognia-server.service"]),
            ]
        );

        let linux_system =
            install_plan(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx()).unwrap();
        assert_eq!(
            linux_system.definition_path,
            PathBuf::from("/etc/systemd/system/cognia-server.service")
        );
    }

    #[test]
    fn a_system_service_must_name_a_user_and_specs_are_validated() {
        let mut no_user = spec();
        no_user.run_as = None;
        assert_eq!(
            install_plan(&no_user, ServiceScope::System, ServicePlatform::Linux, &ctx()),
            Err(ServiceError::SystemScopeWithoutUser)
        );
        // The user scope does not need one.
        assert!(install_plan(&no_user, ServiceScope::User, ServicePlatform::Linux, &ctx()).is_ok());

        let mut bad_label = spec();
        bad_label.label = "com.cognia/../x".into();
        assert!(matches!(
            install_plan(&bad_label, ServiceScope::User, ServicePlatform::MacOs, &ctx()),
            Err(ServiceError::Invalid(_))
        ));
        let mut relative = spec();
        relative.program = PathBuf::from("bin/cognia-server");
        assert!(matches!(
            install_plan(&relative, ServiceScope::User, ServicePlatform::MacOs, &ctx()),
            Err(ServiceError::Invalid(_))
        ));
        let mut bad_credential = spec();
        bad_credential.credentials = vec![("a:b".into(), PathBuf::from("/k"))];
        assert!(matches!(
            install_plan(&bad_credential, ServiceScope::System, ServicePlatform::Linux, &ctx()),
            Err(ServiceError::Invalid(_))
        ));
    }

    #[test]
    fn install_writes_then_loads_and_reports_a_failed_load() {
        let io = FakeIo::default();
        let plan = install(&spec(), ServiceScope::User, ServicePlatform::MacOs, &ctx(), &io).unwrap();
        assert!(io.exists(&plan.definition_path));
        let ran = io.ran.borrow().clone();
        assert_eq!(ran[0][1], "print");
        assert_eq!(ran[1][1], "bootout");
        assert_eq!(ran.last().unwrap()[1], "bootstrap");

        let failing = FakeIo {
            fail: Some("bootstrap"),
            ..FakeIo::default()
        };
        let error =
            install(&spec(), ServiceScope::User, ServicePlatform::MacOs, &ctx(), &failing).unwrap_err();
        assert!(matches!(error, ServiceError::Command { ref stderr, .. } if stderr == "boom"));
        // Fresh install rollback removes the definition file it just wrote.
        assert!(!failing.exists(&plan.definition_path));
    }

    #[test]
    fn uninstall_and_status_follow_the_definition() {
        let io = FakeIo::default();
        install(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx(), &io).unwrap();
        let installed = status(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx(), &io);
        assert!(installed.installed);
        assert_eq!(installed.manager, ManagerState::Active);

        uninstall(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx(), &io).unwrap();
        let removed = status(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx(), &io);
        assert!(!removed.installed);
        assert_eq!(removed.manager, ManagerState::Stopped);
        // Uninstalling twice is not an error.
        assert!(uninstall(&spec(), ServiceScope::System, ServicePlatform::Linux, &ctx(), &io).is_ok());
    }

    /// H17: a manager that will not answer is not a stopped service.
    #[test]
    fn status_keeps_a_failed_manager_query_apart_from_a_stopped_service() {
        for platform in [ServicePlatform::Linux, ServicePlatform::MacOs] {
            let io = FakeIo::default();
            *io.status_override.borrow_mut() = Some(CommandOutcome {
                success: false,
                exit_code: Some(1),
                stdout: String::new(),
                stderr: "Failed to connect to bus: Permission denied".into(),
            });
            let found = status(&spec(), ServiceScope::User, platform, &ctx(), &io);
            assert_eq!(
                found.manager,
                ManagerState::Unknown("Failed to connect to bus: Permission denied".into()),
                "{platform:?}"
            );
        }
    }

    /// H09: systemd counts manual starts too, so the counter of a unit that
    /// crash-looped is flushed before every start an install makes.
    #[test]
    fn a_reinstall_is_not_refused_by_a_spent_start_limit() {
        let io = FakeIo::default();
        install(&spec(), ServiceScope::User, ServicePlatform::Linux, &ctx(), &io).unwrap();
        io.ran.borrow_mut().clear();
        *io.fail_once.borrow_mut() = Some("restart");
        install(&spec(), ServiceScope::User, ServicePlatform::Linux, &ctx(), &io).unwrap_err();
        let verbs: Vec<String> = io.ran.borrow().iter().map(|argv| argv[2].clone()).collect();
        let restarts: Vec<usize> = (0..verbs.len()).filter(|at| verbs[*at] == "restart").collect();
        assert_eq!(restarts.len(), 2, "{verbs:?}");
        let mut from = 0;
        for restart in restarts {
            assert!(
                verbs[from..restart].iter().any(|verb| verb == "reset-failed"),
                "{verbs:?}"
            );
            from = restart;
        }
    }

    /// F20: an unload that leaves the service running keeps its definition
    /// and fails, on both service managers, so nothing deletes the install
    /// or the data from under it.
    #[test]
    fn an_unload_that_leaves_the_service_running_fails_and_keeps_the_definition() {
        for (platform, fail) in [
            (ServicePlatform::Linux, "disable"),
            (ServicePlatform::MacOs, "bootout"),
        ] {
            let io = FakeIo {
                fail: Some(fail),
                ..FakeIo::default()
            };
            let plan = install(&spec(), ServiceScope::User, platform, &ctx(), &io).unwrap();
            let error = uninstall(&spec(), ServiceScope::User, platform, &ctx(), &io).unwrap_err();
            assert!(
                matches!(error, ServiceError::Command { ref stderr, .. } if stderr.contains("still loaded") && stderr.contains("boom")),
                "{error}"
            );
            assert!(io.exists(&plan.definition_path), "{platform:?}");
            let still = status(&spec(), ServiceScope::User, platform, &ctx(), &io);
            assert!(still.installed && still.manager == ManagerState::Active);
        }
    }

    /// F19: what an installer reads back is what was written, on both
    /// service managers, quoting and escaping included.
    #[test]
    fn a_definition_reads_back_as_written() {
        let mut spec = spec();
        spec.args.extend(["--public-url".into(), "https://h.example/a b?x=1&y=\"2\" 50% $HOME".into()]);
        spec.env.insert("COGNIA_PUBLIC_URL".into(), "https://h.example/<&>'\"".into());
        for platform in [ServicePlatform::Linux, ServicePlatform::MacOs] {
            for scope in [ServiceScope::User, ServiceScope::System] {
                let text = match platform {
                    ServicePlatform::Linux => render_systemd_unit(&spec, scope),
                    ServicePlatform::MacOs => render_launchd_plist(&spec, scope),
                };
                let parsed = parse_definition(platform, &text).unwrap();
                assert_eq!(parsed.program, spec.program, "{platform:?}");
                assert_eq!(parsed.args, spec.args, "{platform:?}");
                assert_eq!(parsed.env, spec.env, "{platform:?}");
            }
        }
        assert!(parse_definition(ServicePlatform::Linux, "[Service]\nType=simple\n").is_err());
        assert!(parse_definition(ServicePlatform::MacOs, "<plist><dict></dict></plist>").is_err());
        assert!(parse_definition(ServicePlatform::Linux, "ExecStart=\"/bin/x\n").is_err());
        assert_eq!(
            user_definition_in_home(&spec, ServicePlatform::Linux),
            ".config/systemd/user/cognia-server.service"
        );
        assert_eq!(
            user_definition_in_home(&spec, ServicePlatform::MacOs),
            "Library/LaunchAgents/com.cognia.server.plist"
        );
    }

    /// An unload command that fails because nothing was loaded is fine: the
    /// service is not running afterwards.
    #[test]
    fn a_failed_unload_of_a_stopped_service_still_removes_it() {
        let io = FakeIo {
            fail: Some("bootout"),
            ..FakeIo::default()
        };
        let plan = install_plan(&spec(), ServiceScope::User, ServicePlatform::MacOs, &ctx()).unwrap();
        io.write_file(&plan.definition_path, &plan.definition, plan.mode).unwrap();
        uninstall(&spec(), ServiceScope::User, ServicePlatform::MacOs, &ctx(), &io).unwrap();
        assert!(!io.exists(&plan.definition_path));
    }

    #[test]
    fn write_with_mode_replaces_atomically_with_the_requested_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("svc.plist");
        write_with_mode(&path, b"one", 0o600).unwrap();
        write_with_mode(&path, b"two", 0o644).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "two");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o644);
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// Issue #1: when Linux `disable --now` and status query both fail because
    /// the service manager cannot be reached, `uninstall` must refuse to remove
    /// the unit and must return an error so callers do not wipe the install dir
    /// underneath a running process.
    #[test]
    fn linux_uninstall_fails_and_keeps_unit_when_service_manager_state_is_unknown() {
        let io = FakeIo {
            fail: Some("disable"),
            ..FakeIo::default()
        };
        let plan =
            install(&spec(), ServiceScope::User, ServicePlatform::Linux, &ctx(), &io).unwrap();
        *io.status_override.borrow_mut() = Some(CommandOutcome {
            success: false,
            exit_code: Some(1),
            stdout: String::new(),
            stderr: "Failed to connect to bus: No medium found".into(),
        });
        let error =
            uninstall(&spec(), ServiceScope::User, ServicePlatform::Linux, &ctx(), &io).unwrap_err();
        assert!(
            matches!(error, ServiceError::Command { ref stderr, .. }
                if stderr.contains("could not confirm")
                    && stderr.contains("Failed to connect to bus")
                    && stderr.contains("boom")),
            "{error}"
        );
        assert!(io.exists(&plan.definition_path));
        assert!(*io.active.borrow());
    }

    /// Issue #1 (transitioning unit & macOS sibling): a unit that is still
    /// `deactivating`, or a macOS `launchctl print` failure that is not
    /// not-found (exit 113 / "Could not find service"), must not delete the
    /// definition.
    #[test]
    fn uninstall_refuses_deactivating_linux_unit_and_unknown_macos_status() {
        let linux_io = FakeIo::default();
        let linux_plan = install(
            &spec(),
            ServiceScope::User,
            ServicePlatform::Linux,
            &ctx(),
            &linux_io,
        )
        .unwrap();
        *linux_io.status_override.borrow_mut() = Some(CommandOutcome {
            success: true,
            exit_code: Some(0),
            stdout: "LoadState=loaded\nActiveState=deactivating\nSubState=stop-sigterm\n".into(),
            stderr: String::new(),
        });
        assert!(uninstall(
            &spec(),
            ServiceScope::User,
            ServicePlatform::Linux,
            &ctx(),
            &linux_io
        )
        .is_err());
        assert!(linux_io.exists(&linux_plan.definition_path));

        let mac_io = FakeIo {
            fail: Some("bootout"),
            ..FakeIo::default()
        };
        let mac_plan = install(
            &spec(),
            ServiceScope::User,
            ServicePlatform::MacOs,
            &ctx(),
            &mac_io,
        )
        .unwrap();
        *mac_io.status_override.borrow_mut() = Some(CommandOutcome {
            success: false,
            exit_code: Some(1),
            stdout: String::new(),
            stderr: "Operation not permitted".into(),
        });
        let error = uninstall(
            &spec(),
            ServiceScope::User,
            ServicePlatform::MacOs,
            &ctx(),
            &mac_io,
        )
        .unwrap_err();
        assert!(
            matches!(error, ServiceError::Command { ref stderr, .. }
                if stderr.contains("could not confirm") && stderr.contains("Operation not permitted")),
            "{error}"
        );
        assert!(mac_io.exists(&mac_plan.definition_path));
    }

    /// Issue #2: when reinstalling over a running macOS or Linux service and
    /// loading the new definition fails, the prior definition is restored and
    /// reloaded so the existing Host does not stay down.
    #[test]
    fn failed_reinstall_restores_previous_definition_and_running_service() {
        for (platform, fail_cmd) in [
            (ServicePlatform::MacOs, "bootstrap"),
            (ServicePlatform::Linux, "restart"),
        ] {
            let io = FakeIo::default();
            let old_spec = spec();
            let old_plan = install(&old_spec, ServiceScope::User, platform, &ctx(), &io).unwrap();
            let old_text = io.read_file(&old_plan.definition_path).unwrap();
            assert!(*io.active.borrow());

            let mut new_spec = spec();
            new_spec.args = vec!["serve".into(), "--port".into(), "29999".into()];
            *io.fail_once.borrow_mut() = Some(fail_cmd);

            let error =
                install(&new_spec, ServiceScope::User, platform, &ctx(), &io).unwrap_err();
            assert!(
                matches!(error, ServiceError::Command { ref stderr, .. } if stderr == "boom"),
                "{platform:?}: {error}"
            );
            assert_eq!(
                io.read_file(&old_plan.definition_path).unwrap(),
                old_text,
                "{platform:?}: old definition must be restored"
            );
            assert!(
                *io.active.borrow(),
                "{platform:?}: previous running service must be restored"
            );
        }
    }
}
