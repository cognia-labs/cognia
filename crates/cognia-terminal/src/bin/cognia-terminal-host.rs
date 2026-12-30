//! Slim durable desktop terminal-host binary (`cognia-terminal-host`).
//!
//! Packaged into the desktop app as the `binaries/cognia-server` externalBin
//! sidecar so existing LaunchAgents, systemd user units, macOS Keychain ACLs,
//! and Tauri `externalBin` contracts stay unchanged without linking the full
//! headless server stack (`cognia-ocr`, `wasmtime`, `kubernetes`, `axum`).
//!
//! On Windows it is a program without a console. The logon task starts it
//! directly, with no way to ask for a hidden window, and a console program
//! would keep one open for the whole session. Output still reaches the log
//! and any pipe the caller hands over.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::sync::OnceLock;

const ANSI_RESET: &str = "\x1b[0m";
const ANSI_DIM: &str = "\x1b[2m";

struct StderrLogger;

static STDERR_LOGGER: StderrLogger = StderrLogger;
static STDERR_COLOR: OnceLock<bool> = OnceLock::new();

fn level_color(level: log::Level) -> &'static str {
    match level {
        log::Level::Error => "\x1b[31m",
        log::Level::Warn => "\x1b[33m",
        log::Level::Info => "\x1b[32m",
        log::Level::Debug => "\x1b[36m",
        log::Level::Trace => "\x1b[35m",
    }
}

fn color_enabled<F>(env: F, stderr_is_tty: bool) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if env("NO_COLOR").is_some_and(|v| !v.is_empty()) {
        return false;
    }
    if let Some(value) = env("CLICOLOR_FORCE") {
        if !value.is_empty() {
            return value != "0";
        }
    }
    stderr_is_tty
}

fn format_log_line(time: &str, level: log::Level, message: &str, color: bool) -> String {
    let tag = format!("[{level}]");
    if color {
        format!(
            "{ANSI_DIM}{time}{ANSI_RESET} {}{tag:<7}{ANSI_RESET} {message}",
            level_color(level)
        )
    } else {
        format!("{time} {tag:<7} {message}")
    }
}

fn parse_log_level(value: Option<&str>) -> log::LevelFilter {
    match value {
        Some("error") => log::LevelFilter::Error,
        Some("warn") => log::LevelFilter::Warn,
        Some("debug") => log::LevelFilter::Debug,
        Some("trace") => log::LevelFilter::Trace,
        _ => log::LevelFilter::Info,
    }
}

impl log::Log for StderrLogger {
    fn enabled(&self, _metadata: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            let time = chrono::Local::now().format("%H:%M:%S%.3f").to_string();
            eprintln!(
                "{}",
                format_log_line(
                    &time,
                    record.level(),
                    &record.args().to_string(),
                    *STDERR_COLOR.get().unwrap_or(&false),
                )
            );
            cognia_terminal::terminal_host_service::bound_owned_terminal_host_log();
        }
    }

    fn flush(&self) {}
}

fn init_logger() {
    use std::io::IsTerminal;

    let _ = STDERR_COLOR.set(color_enabled(
        |name| std::env::var(name).ok(),
        std::io::stderr().is_terminal(),
    ));
    let level = parse_log_level(std::env::var("COGNIA_LOG").ok().as_deref());
    if log::set_logger(&STDERR_LOGGER).is_ok() {
        log::set_max_level(level);
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ParsedArgs {
    DesktopHost {
        endpoint: Option<String>,
        authorize_credentials: bool,
    },
    Help,
    Version,
}

fn parse_args<I, S>(args: I) -> Result<ParsedArgs, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut iter = args.into_iter().map(Into::into);
    let _program = iter.next();

    let mut subcommand: Option<String> = None;
    let mut endpoint: Option<String> = None;
    let mut authorize_credentials = false;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(ParsedArgs::Help),
            "-V" | "--version" => return Ok(ParsedArgs::Version),
            "--local-account-id" => {
                if iter.next().is_none() {
                    return Err("missing value for --local-account-id".to_string());
                }
            }
            s if s.starts_with("--local-account-id=") => {}
            "desktop-host" if subcommand.is_none() => {
                subcommand = Some(arg);
            }
            "--endpoint" if subcommand.as_deref() == Some("desktop-host") => {
                let value = iter
                    .next()
                    .ok_or_else(|| "missing value for --endpoint".to_string())?;
                endpoint = Some(value);
            }
            s if subcommand.as_deref() == Some("desktop-host") && s.starts_with("--endpoint=") => {
                endpoint = Some(s["--endpoint=".len()..].to_string());
            }
            "--authorize-credentials" if subcommand.as_deref() == Some("desktop-host") => {
                authorize_credentials = true;
            }
            other => {
                return Err(format!(
                    "unexpected argument '{other}' (expected `desktop-host [--endpoint <path>] [--authorize-credentials]`)"
                ));
            }
        }
    }

    match subcommand.as_deref() {
        Some("desktop-host") => Ok(ParsedArgs::DesktopHost {
            endpoint,
            authorize_credentials,
        }),
        _ => Err(
            "missing subcommand (expected `desktop-host [--endpoint <path>] [--authorize-credentials]`)"
                .to_string(),
        ),
    }
}

const USAGE: &str = "\
cognia-terminal-host — durable desktop terminal host

Usage:
  cognia-terminal-host desktop-host [--endpoint <ENDPOINT>] [--authorize-credentials]

Options:
      --endpoint <ENDPOINT>    Owner-only Unix socket path or Windows named-pipe name
      --authorize-credentials  Allow credential prompts for an explicit desktop recovery request
  -h, --help                   Print help
  -V, --version                Print version";

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_logger();

    let parsed = match parse_args(std::env::args()) {
        Ok(parsed) => parsed,
        Err(error) => {
            eprintln!("error: {error}\n\n{USAGE}");
            std::process::exit(2);
        }
    };

    match parsed {
        ParsedArgs::Help => {
            println!("{USAGE}");
            Ok(())
        }
        ParsedArgs::Version => {
            println!("cognia-terminal-host {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ParsedArgs::DesktopHost {
            endpoint,
            authorize_credentials,
        } => {
            let result = async {
                if authorize_credentials {
                    // Keep the granted credential in this very process: a one-shot
                    // helper would lose a one-time Keychain Allow when it exited.
                    tokio::task::spawn_blocking(
                        cognia_terminal::terminal_host_service::authorize_terminal_host_credentials,
                    )
                    .await
                    .map_err(|error| {
                        format!("terminal credential authorization task failed: {error}")
                    })??;
                }
                let endpoint = endpoint.unwrap_or_else(
                    cognia_terminal::terminal_host_service::default_terminal_host_endpoint,
                );
                log::info!("terminal host endpoint: {endpoint}");
                cognia_terminal::terminal_host_service::run_terminal_host(endpoint).await
            }
            .await;

            if let Err(error) = &result {
                if let Some(code) =
                    cognia_terminal::terminal_host_service::terminal_host_startup_exit_code(error)
                {
                    // This failure precedes the listener and all PTY sessions. The
                    // client consumes only the exit status, never log contents.
                    log::error!("{error}");
                    std::process::exit(code);
                }
            }

            result.map_err(Into::into)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_desktop_host_subcommand_and_flags() {
        assert_eq!(
            parse_args(["cognia-server", "desktop-host"]).unwrap(),
            ParsedArgs::DesktopHost {
                endpoint: None,
                authorize_credentials: false,
            }
        );
        assert_eq!(
            parse_args([
                "cognia-server",
                "desktop-host",
                "--endpoint",
                "/tmp/cognia-terminal.sock",
            ])
            .unwrap(),
            ParsedArgs::DesktopHost {
                endpoint: Some("/tmp/cognia-terminal.sock".to_string()),
                authorize_credentials: false,
            }
        );
        assert_eq!(
            parse_args([
                "cognia-terminal-host",
                "desktop-host",
                "--endpoint=/tmp/eq.sock",
                "--authorize-credentials",
            ])
            .unwrap(),
            ParsedArgs::DesktopHost {
                endpoint: Some("/tmp/eq.sock".to_string()),
                authorize_credentials: true,
            }
        );
        assert_eq!(
            parse_args([
                "cognia-server",
                "--local-account-id",
                "local_acct_a",
                "desktop-host",
            ])
            .unwrap(),
            ParsedArgs::DesktopHost {
                endpoint: None,
                authorize_credentials: false,
            }
        );
        assert_eq!(
            parse_args(["cognia-server", "--help"]).unwrap(),
            ParsedArgs::Help
        );
        assert_eq!(
            parse_args(["cognia-server", "-V"]).unwrap(),
            ParsedArgs::Version
        );
    }

    #[test]
    fn rejects_unknown_subcommands_and_missing_values() {
        assert!(parse_args(["cognia-server"]).is_err());
        assert!(parse_args(["cognia-server", "serve"]).is_err());
        assert!(parse_args(["cognia-server", "desktop-host", "--endpoint"]).is_err());
        assert!(parse_args(["cognia-server", "desktop-host", "--unknown"]).is_err());
        assert!(parse_args(["cognia-server", "--authorize-credentials"]).is_err());
    }

    #[test]
    fn formats_log_lines_and_respects_color_env() {
        assert!(!color_enabled(
            |k| (k == "NO_COLOR").then(|| "1".into()),
            true
        ));
        assert!(color_enabled(
            |k| (k == "CLICOLOR_FORCE").then(|| "1".into()),
            false
        ));
        assert!(!color_enabled(
            |k| (k == "CLICOLOR_FORCE").then(|| "0".into()),
            true
        ));
        assert_eq!(
            format_log_line("12:00:00.000", log::Level::Info, "ready", false),
            "12:00:00.000 [INFO]  ready"
        );
        assert_eq!(parse_log_level(Some("debug")), log::LevelFilter::Debug);
        assert_eq!(parse_log_level(None), log::LevelFilter::Info);
    }
}
