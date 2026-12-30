//! Install and remove Cognia's own copy of the Chromium the local runtime drives.
//! [`crate::chromium`] decides which copy a session launches.
//!
//! Chromium is Playwright's Chrome-for-Testing build, downloaded on demand by
//! the staged `playwright-core` CLI into a private directory
//! (`PLAYWRIGHT_BROWSERS_PATH=<app_data>/browser/chromium`), so it never
//! collides with a developer's own Playwright cache and uninstalling is one
//! directory removal.
//!
//! The CLI prints (stdout, not a TTY):
//!
//! ```text
//! Downloading Chrome for Testing 153.0.8010.12 (playwright chromium v1243) from https://…
//! |■■■■■■■■                                                                        |  10% of 170.2 MiB
//! …
//! Chrome for Testing 153.0.8010.12 (playwright chromium v1243) downloaded to /…/chromium-1243
//! ```
//!
//! It runs as `install --no-shell chromium`: the runtime launches the full
//! Chromium build, never the headless shell.
//!
//! [`ProgressParser`] turns those lines into [`InstallProgress`] updates.
//! Extraction happens after the last `100%` line and before `downloaded to`,
//! which is reported as the `extracting` phase.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::chromium::{self, ChromiumBuild};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallPhase {
    Downloading,
    Extracting,
    Done,
    Failed,
}

/// The `browser-local://install` payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub phase: InstallPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl InstallProgress {
    pub fn phase(phase: InstallPhase, message: Option<String>) -> Self {
        Self {
            phase,
            received_bytes: None,
            total_bytes: None,
            message,
        }
    }
}

/// Remove ANSI escape sequences (`colors.dim(...)` around the URL).
pub fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(character) = chars.next() {
        if character == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(character);
    }
    out
}

/// `"170.2 MiB"` → bytes.
fn parse_mebibytes(text: &str) -> Option<u64> {
    let number = text.trim().strip_suffix("MiB")?.trim();
    let value: f64 = number.parse().ok()?;
    (value.is_finite() && value >= 0.0).then(|| (value * 1024.0 * 1024.0).round() as u64)
}

/// Stateful line parser: it remembers the component being downloaded.
#[derive(Debug, Default)]
pub struct ProgressParser {
    title: Option<String>,
}

impl ProgressParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Parse one CLI output line.
    pub fn parse_line(&mut self, raw: &str) -> Option<InstallProgress> {
        let line = strip_ansi(raw);
        let line = line.trim();
        if line.is_empty() {
            return None;
        }
        if let Some(rest) = line.strip_prefix("Downloading ") {
            let title = rest
                .split(" from ")
                .next()
                .unwrap_or(rest)
                .trim()
                .to_string();
            self.title = Some(title.clone());
            return Some(InstallProgress {
                phase: InstallPhase::Downloading,
                received_bytes: Some(0),
                total_bytes: None,
                message: Some(title),
            });
        }
        if line.starts_with('|') {
            // `|■■■  | 10% of 170.2 MiB`
            let tail = line.rsplit('|').next()?.trim();
            let (percent, total) = tail.split_once("% of ")?;
            let percent: u64 = percent.trim().parse().ok()?;
            let total = parse_mebibytes(total)?;
            let received = total.saturating_mul(percent.min(100)) / 100;
            let phase = if percent >= 100 {
                InstallPhase::Extracting
            } else {
                InstallPhase::Downloading
            };
            return Some(InstallProgress {
                phase,
                received_bytes: Some(received),
                total_bytes: Some(total),
                message: self.title.clone(),
            });
        }
        if let Some((title, _)) = line.split_once(" downloaded to ") {
            self.title = None;
            return Some(InstallProgress {
                phase: InstallPhase::Extracting,
                received_bytes: None,
                total_bytes: None,
                message: Some(title.trim().to_string()),
            });
        }
        None
    }
}

/// The staged CLI entry.
pub fn cli_path(runtime_dir: &Path) -> PathBuf {
    runtime_dir
        .join("node_modules")
        .join("playwright-core")
        .join("cli.js")
}

#[derive(Debug, thiserror::Error)]
pub enum InstallError {
    #[error("runtime_not_staged: the browser runtime is missing {0}")]
    RuntimeNotStaged(String),
    #[error("install_spawn_failed: {0}")]
    Spawn(String),
    #[error("install_failed: {0}")]
    Failed(String),
    #[error("uninstall_failed: {0}")]
    Uninstall(String),
}

impl InstallError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::RuntimeNotStaged(_) => "runtime_not_staged",
            Self::Spawn(_) => "install_spawn_failed",
            Self::Failed(_) => "install_failed",
            Self::Uninstall(_) => "uninstall_failed",
        }
    }
}

/// Keep the last few lines of output for a failure message.
fn push_tail(tail: &mut std::collections::VecDeque<String>, line: String) {
    const MAX: usize = 12;
    if tail.len() == MAX {
        tail.pop_front();
    }
    tail.push_back(line);
}

/// Run `node cli.js install chromium` and report progress. Returns what is
/// installed afterwards. The child is killed if the future is dropped.
pub async fn install<F>(
    node: &Path,
    runtime_dir: &Path,
    browsers_path: &Path,
    mut on_progress: F,
) -> Result<ChromiumBuild, InstallError>
where
    F: FnMut(InstallProgress) + Send,
{
    let cli = cli_path(runtime_dir);
    if !cli.is_file() {
        return Err(InstallError::RuntimeNotStaged(cli.display().to_string()));
    }
    tokio::fs::create_dir_all(browsers_path)
        .await
        .map_err(|error| {
            InstallError::Failed(format!(
                "cannot create {}: {error}",
                browsers_path.display()
            ))
        })?;

    let mut command =
        tokio::process::Command::from(cognia_core::process_probe::background_command(node));
    command
        .arg(&cli)
        .arg("install")
        .arg("--no-shell")
        .arg("chromium")
        .current_dir(runtime_dir)
        .env("PLAYWRIGHT_BROWSERS_PATH", browsers_path)
        // The npm log level silences `logPolitely`; make sure it does not.
        .env_remove("npm_config_loglevel")
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::supervisor::hide_console_window(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| InstallError::Spawn(error.to_string()))?;

    on_progress(InstallProgress {
        phase: InstallPhase::Downloading,
        received_bytes: Some(0),
        total_bytes: None,
        message: None,
    });

    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let mut stdout = BufReader::new(stdout).lines();
    let mut stderr = BufReader::new(stderr).lines();
    let mut parser = ProgressParser::new();
    let mut tail = std::collections::VecDeque::new();
    let (mut stdout_open, mut stderr_open) = (true, true);
    while stdout_open || stderr_open {
        tokio::select! {
            line = stdout.next_line(), if stdout_open => match line {
                Ok(Some(line)) => {
                    if let Some(progress) = parser.parse_line(&line) {
                        on_progress(progress);
                    }
                    push_tail(&mut tail, strip_ansi(&line));
                }
                _ => stdout_open = false,
            },
            line = stderr.next_line(), if stderr_open => match line {
                Ok(Some(line)) => push_tail(&mut tail, strip_ansi(&line)),
                _ => stderr_open = false,
            },
        }
    }
    let status = child
        .wait()
        .await
        .map_err(|error| InstallError::Failed(error.to_string()))?;
    let installed = chromium::installed(browsers_path, runtime_dir);
    match (status.success(), installed) {
        (true, Some(installed)) => {
            on_progress(InstallProgress::phase(
                InstallPhase::Done,
                Some(installed.version.clone()),
            ));
            Ok(installed)
        }
        (success, _) => {
            let detail = tail
                .iter()
                .filter(|line| !line.trim().is_empty() && !line.starts_with('|'))
                .cloned()
                .collect::<Vec<_>>()
                .join("\n");
            let message = if success {
                format!("the installer finished but Chromium is incomplete\n{detail}")
            } else {
                format!("the installer exited with {status}\n{detail}")
            };
            on_progress(InstallProgress::phase(
                InstallPhase::Failed,
                Some(message.clone()),
            ));
            Err(InstallError::Failed(message))
        }
    }
}

/// Remove every downloaded browser. The directory is Cognia-private, so the
/// whole tree goes; a missing directory is already uninstalled. Blocking:
/// async callers run it on a blocking thread (or use [`uninstall_async`]).
pub fn uninstall(browsers_path: &Path) -> Result<(), InstallError> {
    match std::fs::remove_dir_all(browsers_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(InstallError::Uninstall(format!(
            "{}: {error}",
            browsers_path.display()
        ))),
    }
}

/// [`uninstall`] on a blocking thread, for async callers.
pub async fn uninstall_async(browsers_path: PathBuf) -> Result<(), InstallError> {
    tokio::task::spawn_blocking(move || uninstall(&browsers_path))
        .await
        .map_err(|error| InstallError::Uninstall(error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::chromium::test_support::{executable_path, staged_runtime, write_playwright_build};

    #[test]
    fn strips_ansi_sequences() {
        assert_eq!(
            strip_ansi("Downloading X\u{1b}[2m from https://a\u{1b}[22m"),
            "Downloading X from https://a"
        );
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn parses_the_cli_progress_stream() {
        let mut parser = ProgressParser::new();
        let start = parser
            .parse_line(
                "Downloading Chrome for Testing 153.0.8010.12 (playwright chromium v1243)\u{1b}[2m from https://cdn.playwright.dev/x.zip\u{1b}[22m",
            )
            .unwrap();
        assert_eq!(start.phase, InstallPhase::Downloading);
        assert_eq!(start.received_bytes, Some(0));
        assert_eq!(
            start.message.as_deref(),
            Some("Chrome for Testing 153.0.8010.12 (playwright chromium v1243)")
        );

        let bar = format!("|{}{}|  10% of 100 MiB", "■".repeat(8), " ".repeat(72));
        let tick = parser.parse_line(&bar).unwrap();
        assert_eq!(tick.phase, InstallPhase::Downloading);
        assert_eq!(tick.total_bytes, Some(100 * 1024 * 1024));
        assert_eq!(tick.received_bytes, Some(10 * 1024 * 1024));
        assert_eq!(tick.message, start.message);

        let full = parser
            .parse_line(&format!("|{}| 100% of 170.2 MiB", "■".repeat(80)))
            .unwrap();
        assert_eq!(full.phase, InstallPhase::Extracting);
        assert_eq!(full.received_bytes, full.total_bytes);
        assert_eq!(full.total_bytes, Some((170.2f64 * 1024.0 * 1024.0).round() as u64));

        let done = parser
            .parse_line("Chrome for Testing 153.0.8010.12 (playwright chromium v1243) downloaded to /x/chromium-1243")
            .unwrap();
        assert_eq!(done.phase, InstallPhase::Extracting);
        assert_eq!(
            done.message.as_deref(),
            Some("Chrome for Testing 153.0.8010.12 (playwright chromium v1243)")
        );

        assert!(parser.parse_line("").is_none());
        assert!(parser.parse_line("some unrelated warning").is_none());
        assert!(parser.parse_line("|garbage|").is_none());
    }

    #[test]
    fn progress_serializes_as_the_install_event() {
        let value = serde_json::to_value(InstallProgress {
            phase: InstallPhase::Downloading,
            received_bytes: Some(5),
            total_bytes: Some(10),
            message: None,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({"phase": "downloading", "receivedBytes": 5, "totalBytes": 10})
        );
        let done =
            serde_json::to_value(InstallProgress::phase(InstallPhase::Done, Some("153".into())))
                .unwrap();
        assert_eq!(done, serde_json::json!({"phase": "done", "message": "153"}));
    }

    #[test]
    fn uninstall_removes_the_private_directory() {
        let root = tempfile::tempdir().unwrap();
        let browsers = root.path().join("chromium");
        write_playwright_build(&browsers, "1243");
        uninstall(&browsers).unwrap();
        assert!(!browsers.exists());
        uninstall(&browsers).unwrap();
    }

    #[tokio::test]
    async fn uninstall_async_runs_off_the_executor() {
        let root = tempfile::tempdir().unwrap();
        let browsers = root.path().join("chromium");
        write_playwright_build(&browsers, "1243");
        uninstall_async(browsers.clone()).await.unwrap();
        assert!(!browsers.exists());
        uninstall_async(browsers).await.unwrap();
    }

    #[tokio::test]
    async fn install_refuses_an_unstaged_runtime() {
        let runtime = tempfile::tempdir().unwrap();
        let browsers = tempfile::tempdir().unwrap();
        let error = install(Path::new("node"), runtime.path(), browsers.path(), |_| {})
            .await
            .unwrap_err();
        assert_eq!(error.code(), "runtime_not_staged");
    }

    /// Drive `install` with `/bin/sh` standing in for Node: the "CLI" prints
    /// Playwright's lines and writes the marker files.
    #[cfg(unix)]
    #[tokio::test]
    async fn install_reports_progress_from_the_cli() {
        let runtime = staged_runtime();
        let browsers = tempfile::tempdir().unwrap();
        let executable = executable_path(Path::new("$PLAYWRIGHT_BROWSERS_PATH/chromium-1243"));
        let script = r#"
[ "$2" = "--no-shell" ] && [ "$3" = "chromium" ] || { echo "unexpected args: $*"; exit 9; }
echo "Downloading Chrome for Testing 153.0.8010.12 (playwright chromium v1243) from https://x"
echo "|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■                                        |  50% of 10 MiB"
echo "|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■| 100% of 10 MiB"
mkdir -p "$(dirname "EXECUTABLE")"
touch "EXECUTABLE" "$PLAYWRIGHT_BROWSERS_PATH/chromium-1243/INSTALLATION_COMPLETE"
echo "Chrome for Testing 153.0.8010.12 (playwright chromium v1243) downloaded to $PLAYWRIGHT_BROWSERS_PATH/chromium-1243"
"#
        .replace("EXECUTABLE", &executable.to_string_lossy());
        std::fs::write(cli_path(runtime.path()), script).unwrap();
        let mut events = Vec::new();
        let result = install(Path::new("/bin/sh"), runtime.path(), browsers.path(), |event| {
            events.push(event)
        })
        .await
        .unwrap();
        assert_eq!(result.version, "153.0.8010.12");
        let phases: Vec<_> = events.iter().map(|event| event.phase).collect();
        assert_eq!(
            phases,
            vec![
                InstallPhase::Downloading,
                InstallPhase::Downloading,
                InstallPhase::Downloading,
                InstallPhase::Extracting,
                InstallPhase::Extracting,
                InstallPhase::Done,
            ]
        );
        assert_eq!(events[2].received_bytes, Some(5 * 1024 * 1024));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn install_failure_carries_the_output_tail() {
        let runtime = staged_runtime();
        let browsers = tempfile::tempdir().unwrap();
        std::fs::write(
            cli_path(runtime.path()),
            "echo 'Error: getaddrinfo ENOTFOUND cdn.playwright.dev' >&2\nexit 1\n",
        )
        .unwrap();
        let mut last = None;
        let error = install(Path::new("/bin/sh"), runtime.path(), browsers.path(), |event| {
            last = Some(event)
        })
        .await
        .unwrap_err();
        assert_eq!(error.code(), "install_failed");
        assert!(error.to_string().contains("ENOTFOUND"));
        assert_eq!(last.unwrap().phase, InstallPhase::Failed);
    }
}
