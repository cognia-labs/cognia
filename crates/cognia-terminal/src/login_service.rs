//! Whether the terminal host starts when the user signs in.
//!
//! Registering or unregistering changes what happens at the NEXT login and
//! never starts or stops a host: the one running now, however it was started,
//! may hold live sessions. The settings file records the wish; what counts as
//! registered is read back from the OS ([`is_registered`]).

use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
use std::path::PathBuf;

use cognia_host_service::{ServiceIo, SystemIo};

use crate::host_client::resolve_server_binary;

/// Make the registration match `enabled`. A registration that already does is
/// left alone.
pub fn set_registered(enabled: bool, endpoint: &str) -> Result<(), String> {
    let binary = enabled.then(resolve_server_binary).transpose()?;
    platform::set(&SystemIo, binary.as_deref(), endpoint)
}

/// Whether the OS will start the terminal host at the next login.
pub fn is_registered() -> Result<bool, String> {
    platform::is_registered(&SystemIo)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    fn agent_path() -> Result<PathBuf, String> {
        let home = dirs::home_dir().ok_or_else(|| "home directory is unavailable".to_string())?;
        Ok(super::launch_agent_path(&home))
    }

    pub fn set(io: &dyn ServiceIo, binary: Option<&Path>, endpoint: &str) -> Result<(), String> {
        super::set_launch_agent(io, &agent_path()?, binary, endpoint)
    }

    pub fn is_registered(io: &dyn ServiceIo) -> Result<bool, String> {
        Ok(io.exists(&agent_path()?))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;

    fn paths() -> Result<LinuxPaths, String> {
        dirs::config_dir()
            .map(|config| LinuxPaths::in_config_dir(&config))
            .ok_or_else(|| "config directory is unavailable".to_string())
    }

    pub fn set(io: &dyn ServiceIo, binary: Option<&Path>, endpoint: &str) -> Result<(), String> {
        let graphical = ["WAYLAND_DISPLAY", "DISPLAY", "XDG_CURRENT_DESKTOP"]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
        match binary {
            Some(binary) => super::register_linux(io, &paths()?, binary, endpoint, graphical),
            None => super::unregister_linux(io, &paths()?),
        }
    }

    pub fn is_registered(io: &dyn ServiceIo) -> Result<bool, String> {
        Ok(paths()?.registered(io))
    }
}

#[cfg(windows)]
mod platform {
    use super::*;

    pub fn set(io: &dyn ServiceIo, binary: Option<&Path>, endpoint: &str) -> Result<(), String> {
        match binary {
            Some(binary) => super::register_logon_task(io, binary, endpoint),
            None => super::unregister_logon_task(io),
        }
    }

    pub fn is_registered(io: &dyn ServiceIo) -> Result<bool, String> {
        super::logon_task_exists(io)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn write_definition(io: &dyn ServiceIo, path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        io.create_dir_all(parent)
            .map_err(|error| format!("{} could not be created: {error}", parent.display()))?;
    }
    io.write_file(path, contents, 0o600)
        .map_err(|error| format!("{} could not be written: {error}", path.display()))
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn remove_definition(io: &dyn ServiceIo, path: &Path) -> Result<(), String> {
    match io.remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("{} could not be removed: {error}", path.display()))
        }
        _ => Ok(()),
    }
}

/// `cognia-server desktop-host` for the signed-in user, restarted after a
/// failure.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn service_spec(binary: &Path, endpoint: &str) -> cognia_host_service::ServiceSpec {
    cognia_host_service::ServiceSpec {
        label: "com.cognia.terminal-host".into(),
        unit: "cognia-terminal-host".into(),
        description: "Cognia durable terminal host".into(),
        program: binary.to_path_buf(),
        args: vec![
            "desktop-host".into(),
            "--endpoint".into(),
            endpoint.to_string(),
        ],
        env: Default::default(),
        working_directory: None,
        log_path: None,
        run_as: None,
        credentials: Vec::new(),
        restart: cognia_host_service::RestartPolicy::OnFailure,
        systemd_notify: false,
        watchdog_secs: None,
        timeout_stop_secs: None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn launch_agent_path(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents/com.cognia.terminal-host.plist")
}

/// launchd loads every agent in this folder at login, so the file alone is the
/// registration. `launchctl bootout` would end the host an earlier login
/// started, sessions included, and `bootstrap` would start a second one that
/// launchd keeps relaunching while the first owns the socket.
#[cfg(any(target_os = "macos", test))]
fn set_launch_agent(
    io: &dyn ServiceIo,
    path: &Path,
    binary: Option<&Path>,
    endpoint: &str,
) -> Result<(), String> {
    let Some(binary) = binary else {
        return remove_definition(io, path);
    };
    let plist = cognia_host_service::render_launchd_plist(
        &service_spec(binary, endpoint),
        cognia_host_service::ServiceScope::User,
    );
    if io.read_file(path).is_ok_and(|current| current == plist) {
        return Ok(());
    }
    write_definition(io, path, &plist)
}

#[cfg(any(target_os = "linux", test))]
const SYSTEMD_UNIT: &str = "cognia-terminal-host.service";

#[cfg(any(target_os = "linux", test))]
struct LinuxPaths {
    unit: PathBuf,
    /// The link `systemctl enable` makes for `WantedBy=default.target`.
    enabled: PathBuf,
    /// XDG autostart entry, for desktops without a systemd user manager.
    autostart: PathBuf,
}

#[cfg(any(target_os = "linux", test))]
impl LinuxPaths {
    fn in_config_dir(config: &Path) -> Self {
        let units = config.join("systemd/user");
        Self {
            unit: units.join(SYSTEMD_UNIT),
            enabled: units.join("default.target.wants").join(SYSTEMD_UNIT),
            autostart: config.join("autostart/cognia-terminal-host.desktop"),
        }
    }

    /// The link may dangle, so it is looked at itself rather than followed.
    fn enabled(&self) -> bool {
        std::fs::symlink_metadata(&self.enabled).is_ok()
    }

    fn registered(&self, io: &dyn ServiceIo) -> bool {
        self.enabled() || io.exists(&self.autostart)
    }
}

#[cfg(any(target_os = "linux", test))]
fn systemctl(io: &dyn ServiceIo, args: &[&str]) -> Result<(), String> {
    let argv = ["systemctl", "--user"]
        .iter()
        .chain(args)
        .map(|part| (*part).to_string())
        .collect::<Vec<_>>();
    let command = argv.join(" ");
    match io.run(&argv) {
        Ok(outcome) if outcome.success => Ok(()),
        Ok(outcome) => Err(format!("`{command}` failed: {}", outcome.stderr.trim())),
        Err(error) => Err(format!("`{command}` could not run: {error}")),
    }
}

/// Take the unit out of the login target, and say so if it is still there.
#[cfg(any(target_os = "linux", test))]
fn disable_unit(io: &dyn ServiceIo, paths: &LinuxPaths) -> Result<(), String> {
    if !paths.enabled() {
        return Ok(());
    }
    let result = systemctl(io, &["disable", SYSTEMD_UNIT]);
    if paths.enabled() {
        return Err(format!(
            "the terminal host is still enabled at login: {}",
            result
                .err()
                .unwrap_or_else(|| "systemctl left it linked".into())
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
fn register_linux(
    io: &dyn ServiceIo,
    paths: &LinuxPaths,
    binary: &Path,
    endpoint: &str,
    graphical_session: bool,
) -> Result<(), String> {
    let unit = cognia_host_service::render_systemd_unit(
        &service_spec(binary, endpoint),
        cognia_host_service::ServiceScope::User,
    );
    let current = io.read_file(&paths.unit).is_ok_and(|text| text == unit);
    if current && paths.enabled() {
        return remove_definition(io, &paths.autostart);
    }
    write_definition(io, &paths.unit, &unit)?;
    let systemd =
        systemctl(io, &["daemon-reload"]).and_then(|()| systemctl(io, &["enable", SYSTEMD_UNIT]));
    let Err(reason) = systemd else {
        return remove_definition(io, &paths.autostart);
    };
    // Exactly one of the two may start the host, so systemd is confirmed out of
    // the way before the desktop's own autostart takes over.
    disable_unit(io, paths)?;
    remove_definition(io, &paths.unit)?;
    if !graphical_session {
        return Err(format!(
            "this machine cannot start the terminal host at login: {reason}"
        ));
    }
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=Cognia Terminal Host\nExec={} desktop-host --endpoint {}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
        quote_service_arg(&binary.to_string_lossy()),
        quote_service_arg(endpoint)
    );
    write_definition(io, &paths.autostart, &entry)
}

#[cfg(any(target_os = "linux", test))]
fn unregister_linux(io: &dyn ServiceIo, paths: &LinuxPaths) -> Result<(), String> {
    remove_definition(io, &paths.autostart)?;
    disable_unit(io, paths)?;
    if io.exists(&paths.unit) {
        remove_definition(io, &paths.unit)?;
        // Only drops the manager's cached copy; the registration is gone.
        let _ = systemctl(io, &["daemon-reload"]);
    }
    Ok(())
}

#[cfg(any(windows, test))]
const LOGON_TASK: &str = "Cognia Terminal Host";

#[cfg(any(windows, test))]
fn schtasks(io: &dyn ServiceIo, args: &[&str]) -> Result<String, String> {
    let argv = std::iter::once("schtasks.exe")
        .chain(args.iter().copied())
        .map(str::to_string)
        .collect::<Vec<_>>();
    let outcome = io
        .run(&argv)
        .map_err(|error| format!("schtasks.exe could not run: {error}"))?;
    if outcome.success {
        Ok(outcome.stdout)
    } else {
        Err(format!(
            "schtasks.exe {} failed: {}",
            args.first().copied().unwrap_or_default(),
            outcome.stderr.trim()
        ))
    }
}

/// Asked by listing every task: querying one by name fails the same way for a
/// missing task and a broken scheduler, told apart only by translated text.
#[cfg(any(windows, test))]
fn logon_task_exists(io: &dyn ServiceIo) -> Result<bool, String> {
    let listing = schtasks(io, &["/Query", "/FO", "CSV", "/NH"])?;
    let name = format!("\"\\{LOGON_TASK}\"");
    Ok(listing.lines().any(|line| line.starts_with(&name)))
}

#[cfg(any(windows, test))]
fn register_logon_task(io: &dyn ServiceIo, binary: &Path, endpoint: &str) -> Result<(), String> {
    let command = format!(
        "{} desktop-host --endpoint {}",
        quote_windows_arg(&binary.to_string_lossy()),
        quote_windows_arg(endpoint)
    );
    schtasks(
        io,
        &[
            "/Create", "/SC", "ONLOGON", "/TN", LOGON_TASK, "/TR", &command, "/F", "/RL", "LIMITED",
        ],
    )
    .map(|_| ())
}

#[cfg(any(windows, test))]
fn unregister_logon_task(io: &dyn ServiceIo) -> Result<(), String> {
    if !logon_task_exists(io)? {
        return Ok(());
    }
    let deleted = schtasks(io, &["/Delete", "/TN", LOGON_TASK, "/F"]);
    if logon_task_exists(io)? {
        return Err(format!(
            "the terminal host is still scheduled at login: {}",
            deleted.err().unwrap_or_default()
        ));
    }
    Ok(())
}

/// For a desktop entry's `Exec`, where a backslash always escapes.
#[cfg(any(target_os = "linux", test))]
fn quote_service_arg(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// For a Windows command line, where a backslash escapes only before a quote.
/// Neither a path nor a pipe name can contain a quote, so only backslashes
/// before the closing one are doubled.
#[cfg(any(windows, test))]
fn quote_windows_arg(value: &str) -> String {
    let trailing = value.len() - value.trim_end_matches('\\').len();
    format!("\"{value}{}\"", "\\".repeat(trailing))
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_host_service::CommandOutcome;
    use parking_lot::Mutex;

    /// Real files under a temp dir, scripted commands.
    struct FakeIo<F: Fn(&str) -> (bool, String)> {
        commands: Mutex<Vec<String>>,
        answer: F,
    }

    impl<F: Fn(&str) -> (bool, String)> FakeIo<F> {
        fn new(answer: F) -> Self {
            Self {
                commands: Mutex::new(Vec::new()),
                answer,
            }
        }

        fn commands(&self) -> Vec<String> {
            self.commands.lock().clone()
        }
    }

    impl<F: Fn(&str) -> (bool, String)> ServiceIo for FakeIo<F> {
        fn create_dir_all(&self, path: &Path) -> std::io::Result<()> {
            SystemIo.create_dir_all(path)
        }
        fn read_file(&self, path: &Path) -> std::io::Result<String> {
            SystemIo.read_file(path)
        }
        fn write_file(&self, path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
            SystemIo.write_file(path, contents, mode)
        }
        fn remove_file(&self, path: &Path) -> std::io::Result<()> {
            SystemIo.remove_file(path)
        }
        fn exists(&self, path: &Path) -> bool {
            SystemIo.exists(path)
        }
        fn run(&self, argv: &[String]) -> std::io::Result<CommandOutcome> {
            let command = argv.join(" ");
            self.commands.lock().push(command.clone());
            let (success, text) = (self.answer)(&command);
            Ok(CommandOutcome {
                success,
                exit_code: Some(i32::from(!success)),
                stdout: if success { text.clone() } else { String::new() },
                stderr: if success { String::new() } else { text },
            })
        }
    }

    const BINARY: &str = "/opt/cognia/cognia-server";
    const ENDPOINT: &str = "/run/user/1000/cognia/terminal-host.sock";

    #[test]
    fn the_login_service_runs_desktop_host_and_restarts_after_a_failure() {
        let spec = service_spec(
            Path::new("/Applications/Cognia.app/Contents/MacOS/cognia-server"),
            "/tmp/cognia & terminal.sock",
        );
        let plist = cognia_host_service::render_launchd_plist(
            &spec,
            cognia_host_service::ServiceScope::User,
        );
        assert!(plist.contains("<string>com.cognia.terminal-host</string>"));
        assert!(plist.contains("<string>desktop-host</string>"));
        assert!(plist.contains("<string>/tmp/cognia &amp; terminal.sock</string>"));
        assert!(!plist.contains("UserName"));
        let unit = cognia_host_service::render_systemd_unit(
            &spec,
            cognia_host_service::ServiceScope::User,
        );
        assert!(unit.contains("Description=Cognia durable terminal host"));
        assert!(unit.contains("\"desktop-host\" \"--endpoint\" \"/tmp/cognia & terminal.sock\""));
        assert!(unit.contains("Restart=on-failure"));
        // `LinuxPaths::enabled` depends on this target's name.
        assert!(unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn the_launch_agent_is_a_file_and_never_a_running_job() {
        let home = tempfile::tempdir().unwrap();
        let path = launch_agent_path(home.path());
        let io = FakeIo::new(|_| (true, String::new()));
        let binary = Some(Path::new(BINARY));

        set_launch_agent(&io, &path, binary, ENDPOINT).unwrap();
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        // Any other setting saved later: the definition is the same, so it is
        // not even rewritten.
        set_launch_agent(&io, &path, binary, ENDPOINT).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            written
        );
        set_launch_agent(
            &io,
            &path,
            Some(Path::new("/moved/cognia-server")),
            ENDPOINT,
        )
        .unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("/moved/cognia-server"));

        set_launch_agent(&io, &path, None, ENDPOINT).unwrap();
        assert!(!path.exists());
        set_launch_agent(&io, &path, None, ENDPOINT).unwrap();
        // `launchctl` was never asked to stop or start anything.
        assert!(io.commands().is_empty());
    }

    #[cfg(unix)]
    fn link_enabled(paths: &LinuxPaths) {
        std::fs::create_dir_all(paths.enabled.parent().unwrap()).unwrap();
        let _ = std::fs::remove_file(&paths.enabled);
        std::os::unix::fs::symlink(&paths.unit, &paths.enabled).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn systemd_registration_never_starts_or_stops_the_host() {
        let config = tempfile::tempdir().unwrap();
        let paths = LinuxPaths::in_config_dir(config.path());
        let io = FakeIo::new(|command| {
            if command.contains(" enable ") {
                link_enabled(&paths);
            } else if command.contains(" disable ") {
                std::fs::remove_file(&paths.enabled).unwrap();
            }
            (true, String::new())
        });
        let binary = Path::new(BINARY);
        register_linux(&io, &paths, binary, ENDPOINT, true).unwrap();
        assert!(paths.registered(&io));
        assert!(!paths.autostart.exists());
        let after_first = io.commands().len();
        register_linux(&io, &paths, binary, ENDPOINT, true).unwrap();
        assert_eq!(io.commands().len(), after_first);

        unregister_linux(&io, &paths).unwrap();
        assert!(!paths.registered(&io));
        assert!(!paths.unit.exists());
        assert!(io
            .commands()
            .iter()
            .all(|command| !command.contains("--now")
                && !command.contains(" stop")
                && !command.contains("start ")));
    }

    #[cfg(unix)]
    #[test]
    fn autostart_takes_over_only_once_systemd_is_out_of_the_way() {
        // `enable` links the unit and then fails, and so does `disable`.
        let config = tempfile::tempdir().unwrap();
        let paths = LinuxPaths::in_config_dir(config.path());
        let io = FakeIo::new(|command| {
            if command.contains(" enable ") {
                link_enabled(&paths);
            }
            (command.contains("daemon-reload"), "bus lost".into())
        });
        let error = register_linux(&io, &paths, Path::new(BINARY), ENDPOINT, true).unwrap_err();
        assert!(error.contains("still enabled"), "{error}");
        assert!(!paths.autostart.exists());

        // Turning it off with the same broken manager is an error, not "off".
        assert!(unregister_linux(&io, &paths).is_err());
        assert!(paths.registered(&io));

        // No systemd user manager at all.
        let config = tempfile::tempdir().unwrap();
        let paths = LinuxPaths::in_config_dir(config.path());
        let io = FakeIo::new(|_| (false, "Failed to connect to bus".into()));
        register_linux(&io, &paths, Path::new(BINARY), ENDPOINT, true).unwrap();
        assert!(paths.autostart.exists());
        assert!(!paths.unit.exists());
        unregister_linux(&io, &paths).unwrap();
        assert!(!paths.registered(&io));

        // A headless server has nothing that would read an autostart entry.
        let error = register_linux(&io, &paths, Path::new(BINARY), ENDPOINT, false).unwrap_err();
        assert!(error.contains("Failed to connect to bus"), "{error}");
        assert!(!paths.registered(&io));
    }

    #[test]
    fn a_missing_logon_task_is_recognized_in_any_language() {
        let io = FakeIo::new(|command| match command {
            "schtasks.exe /Query /FO CSV /NH" => {
                (true, "\"\\Other Task\",\"N/A\",\"就绪\"\r\n".into())
            }
            _ => (false, "错误: 系统找不到指定的文件。".into()),
        });
        assert_eq!(logon_task_exists(&io), Ok(false));
        unregister_logon_task(&io).unwrap();

        let io = FakeIo::new(|command| match command {
            "schtasks.exe /Query /FO CSV /NH" => (
                true,
                "\"\\Cognia Terminal Host\",\"N/A\",\"Ready\"\r\n".into(),
            ),
            _ => (false, "Access is denied.".into()),
        });
        let error = unregister_logon_task(&io).unwrap_err();
        assert!(error.contains("Access is denied"), "{error}");
        assert!(register_logon_task(&io, Path::new(BINARY), ENDPOINT).is_err());
    }

    #[test]
    fn the_logon_task_runs_the_program_and_the_pipe_as_they_are_written() {
        let io = FakeIo::new(|_| (true, String::new()));
        register_logon_task(
            &io,
            Path::new(r"C:\Users\李 雷\AppData\Local\Cognia\cognia-server.exe"),
            r"\\.\pipe\cognia-terminal-host-0123",
        )
        .unwrap();
        let commands = io.commands();
        assert!(
            commands[0].contains(
                r#"/TR "C:\Users\李 雷\AppData\Local\Cognia\cognia-server.exe" desktop-host --endpoint "\\.\pipe\cognia-terminal-host-0123" /F"#
            ),
            "{commands:?}"
        );
        assert_eq!(quote_windows_arg(r"C:\dir\"), r#""C:\dir\\""#);
    }

    #[test]
    fn service_argument_quoting_handles_spaces_and_metacharacters() {
        let quoted = quote_service_arg(r#"/path with space/"terminal""#);
        assert!(quoted.starts_with('"'));
        assert!(quoted.ends_with('"'));
        assert!(quoted.contains("\\\"terminal\\\""));
        // A literal backslash must survive as an escaped pair.
        assert!(quote_service_arg(r"a\b").contains(r"a\\b"));
    }
}
