// ADR-0028 reserves this executable for a future per-SID firewall backend.
// The current runner restricts the caller's token and never uses a synthetic
// identity. Keep the CLI available for old launchers, but never provision
// accounts, assert policy enforcement, or delete accounts by name alone.
use std::env;

fn main() {
    let args: Vec<String> = env::args().collect();
    let uninstall = args.iter().any(|a| a == "--uninstall");
    let result = if uninstall {
        uninstall_all()
    } else {
        install_all()
    };
    match result {
        Ok(()) => std::process::exit(0),
        Err(err) => {
            eprintln!("cognia-sandbox-setup failed: {err}");
            std::process::exit(1)
        }
    }
}

#[derive(Debug)]
struct SetupError(String);

impl std::fmt::Display for SetupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

fn unsupported_setup(uninstall: bool, windows: bool) -> SetupError {
    let action = if uninstall { " --uninstall" } else { "" };
    if !windows {
        return SetupError(format!("cognia-sandbox-setup{action} runs on Windows only"));
    }
    if uninstall {
        SetupError(
            "Automatic removal is unsupported. Ask a Windows administrator to verify \
             the original sandbox account SIDs and ownership of any legacy Cognia Sandbox \
             firewall rules before removing those rules, the corresponding batch logon \
             assignments, accounts, and the legacy cognia/sandbox/setup.ok marker."
                .into(),
        )
    } else {
        SetupError(
            "Per-user firewall setup is unsupported by this runner. No account or \
             batch logon right was provisioned. Use an isolated backend for network \
             restrictions. A legacy setup.ok marker does not establish enforcement."
                .into(),
        )
    }
}

fn install_all() -> Result<(), SetupError> {
    Err(unsupported_setup(false, cfg!(target_os = "windows")))
}

fn uninstall_all() -> Result<(), SetupError> {
    Err(unsupported_setup(true, cfg!(target_os = "windows")))
}

#[cfg(test)]
mod tests {
    #[test]
    fn setup_error_preserves_the_operating_system_diagnostic() {
        let error = super::SetupError("net user spawn failed: access denied".into());
        assert_eq!(error.to_string(), "net user spawn failed: access denied");
    }

    #[test]
    fn reserved_windows_mode_never_reports_setup_or_cleanup_success() {
        let setup = super::unsupported_setup(false, true).to_string();
        assert!(setup.contains("unsupported"));
        assert!(setup.contains("setup.ok"));
        let uninstall = super::unsupported_setup(true, true).to_string();
        assert!(uninstall.contains("administrator"));
        assert!(uninstall.contains("SIDs"));
        assert!(super::install_all().is_err());
        assert!(super::uninstall_all().is_err());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn unsupported_platform_cannot_install_or_uninstall() {
        assert_eq!(
            super::install_all().unwrap_err().to_string(),
            "cognia-sandbox-setup runs on Windows only"
        );
        assert_eq!(
            super::uninstall_all().unwrap_err().to_string(),
            "cognia-sandbox-setup --uninstall runs on Windows only"
        );
    }
}
