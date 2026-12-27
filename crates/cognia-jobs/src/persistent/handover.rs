//! The watcher that can still stop the released processes while no Host runs
//! (ADR-0277).
//!
//! A shell loop, not a copy of the app: an update may replace or unmount the
//! app's own files while the watcher needs them. It waits for a marker file to
//! go. The next Host removes the marker as soon as it has the processes. If the
//! marker is still there at the deadline, the watcher stops them.
//!
//! A pid alone is handed out again, so the watcher compares the start time of a
//! process before it sends a signal.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::types::StopSignal;
use super::ReleasedProcess;

const MARKER_PREFIX: &str = "handover-";
const SHELL: &str = "/bin/sh";
/// How long the watcher may take to say that it is there.
const START_TIMEOUT: Duration = Duration::from_secs(5);

/// Arguments: marker, deadline in seconds since the epoch, pause in seconds,
/// then `pid/signal/grace` per process. `kill -s` and not `kill -TERM`, because
/// only that form takes `--` in every shell.
const SCRIPT: &str = r#"
started() (
  if [ -r "/proc/$1/stat" ]; then
    stat=$(cat "/proc/$1/stat" 2>/dev/null)
    set -- ${stat##*) }
    echo "${20}"
  else
    set -- $(ps -o lstart= -p "$1" 2>/dev/null)
    IFS=_
    echo "$*"
  fi
)
alive() { kill -s 0 -- "-$1" 2>/dev/null; }

marker=$1
deadline=$2
pause=$3
shift 3
watched=
for process in "$@"; do
  watched="$watched $process/$(started "${process%%/*}")"
done
echo watching
exec >/dev/null

while [ "$(date +%s)" -lt "$deadline" ]; do
  sleep "$pause"
  [ -e "$marker" ] || exit 0
done
mv "$marker" "$marker.done" 2>/dev/null || exit 0

for process in $watched; do (
  pid=${process%%/*}
  rest=${process#*/}
  signal=${rest%%/*}
  rest=${rest#*/}
  grace=${rest%%/*}
  before=${rest#*/}
  now=$(started "$pid")
  # Without its leader the group is what the leader left behind. With another
  # leader it is not ours.
  [ -z "$now" ] || [ "$now" = "$before" ] || exit 0
  kill -s "$signal" -- "-$pid" 2>/dev/null
  while [ "$grace" -gt 0 ] && alive "$pid"; do
    sleep 1
    grace=$((grace - 1))
  done
  if alive "$pid"; then kill -s KILL -- "-$pid" 2>/dev/null; fi
) & done
wait
rm -f "$marker.done"
"#;

/// A process that the watcher is to stop at the deadline.
#[derive(Debug, Clone)]
pub(super) struct Guarded {
    pub(super) process: ReleasedProcess,
    pub(super) signal: StopSignal,
    pub(super) grace: Duration,
}

/// A running watcher.
#[derive(Debug)]
pub(super) struct Watcher {
    marker: PathBuf,
}

impl Watcher {
    /// Start a watcher and wait until it knows the processes. The caller checks
    /// after that that they are still the same ones.
    pub(super) async fn start(
        directory: &Path,
        guarded: &[Guarded],
        deadline_ms: i64,
        pause: Duration,
    ) -> std::io::Result<Self> {
        Self::start_with(Path::new(SHELL), directory, guarded, deadline_ms, pause).await
    }

    async fn start_with(
        shell: &Path,
        directory: &Path,
        guarded: &[Guarded],
        deadline_ms: i64,
        pause: Duration,
    ) -> std::io::Result<Self> {
        let marker = directory.join(format!("{MARKER_PREFIX}{}", uuid::Uuid::new_v4()));
        std::fs::write(&marker, b"")?;
        let watcher = Self { marker };
        match watcher.spawn(shell, guarded, deadline_ms, pause).await {
            Ok(()) => Ok(watcher),
            Err(error) => {
                watcher.dismiss();
                Err(error)
            }
        }
    }

    async fn spawn(
        &self,
        shell: &Path,
        guarded: &[Guarded],
        deadline_ms: i64,
        pause: Duration,
    ) -> std::io::Result<()> {
        let mut command = Command::new(shell);
        command
            .args(["-c", SCRIPT, "cognia-process-watcher"])
            .arg(&self.marker)
            // Rounded up, so that a Host that starts in the last second wins.
            .arg((deadline_ms / 1000 + 1).to_string())
            .arg(pause.as_secs().max(1).to_string())
            .args(guarded.iter().map(|guarded| {
                let signal = match guarded.signal {
                    StopSignal::Terminate => "TERM",
                    StopSignal::Interrupt => "INT",
                };
                let grace = guarded.grace.as_millis().div_ceil(1000);
                format!("{}/{signal}/{grace}", guarded.process.pid)
            }))
            // Nothing of the app's environment outlives the app.
            .env_clear()
            .env("PATH", search_path())
            .env("LC_ALL", "C")
            .env("TZ", "UTC0")
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // Out of the reach of a Ctrl+C in the terminal that runs the app.
            .process_group(0);
        let mut child = command.spawn()?;
        let mut output = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("the watcher has no output"))?;
        let mut said = [0u8; 9];
        let heard = tokio::time::timeout(START_TIMEOUT, output.read_exact(&mut said)).await;
        if !matches!(heard, Ok(Ok(_))) || &said[..] != b"watching\n" {
            let _ = child.start_kill();
            return Err(std::io::Error::other("the watcher did not start"));
        }
        Ok(())
    }

    /// The watcher is not needed. It ends at its next look.
    pub(super) fn dismiss(self) {
        let _ = std::fs::remove_file(&self.marker);
    }
}

fn search_path() -> std::ffi::OsString {
    let mut path = std::env::var_os("PATH").unwrap_or_default();
    if !path.is_empty() {
        path.push(":");
    }
    path.push("/usr/bin:/bin:/usr/sbin:/sbin");
    path
}

/// This Host has the processes, so the watchers of earlier ones may go.
pub(super) fn dismiss_all(directory: &Path) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(MARKER_PREFIX)
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::ProcessIdentity;
    use std::os::unix::process::CommandExt;
    use std::time::Instant;
    use tempfile::TempDir;

    /// A group of its own that ends by itself after 40 s. Started like a
    /// persistent process: a signal that the test run ignores is not inherited.
    fn group(script: &str) -> std::process::Child {
        let mut command = std::process::Command::new(SHELL);
        command
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .process_group(0);
        // SAFETY: only sets a signal between fork and exec.
        unsafe {
            command.pre_exec(|| {
                libc::signal(libc::SIGINT, libc::SIG_DFL);
                Ok(())
            });
        }
        command.spawn().unwrap()
    }

    fn guarded(child: &std::process::Child, signal: StopSignal) -> Guarded {
        Guarded {
            process: ReleasedProcess {
                instance_id: "i".into(),
                job_id: "j".into(),
                pid: child.id(),
                process_started_at: ProcessIdentity::of(child.id()).unwrap().started_at,
            },
            signal,
            grace: Duration::from_secs(1),
        }
    }

    fn group_runs(pid: u32) -> bool {
        // SAFETY: signal 0 only asks whether the group exists.
        unsafe { libc::killpg(pid as libc::pid_t, 0) == 0 }
    }

    /// Wait for the end of the child, as init does once the app is gone.
    fn ended(child: &mut std::process::Child, within: Duration) -> bool {
        let start = Instant::now();
        while start.elapsed() < within {
            if child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn shells() -> impl Iterator<Item = &'static Path> {
        ["/bin/sh", "/bin/dash", "/bin/bash"]
            .into_iter()
            .map(Path::new)
            .filter(|shell| shell.exists())
    }

    #[tokio::test]
    async fn nobody_came_so_the_whole_group_is_stopped() {
        for shell in shells() {
            let dir = TempDir::new().unwrap();
            // The leader and a child that ignores the polite signal.
            let mut child = group("(trap '' TERM; sleep 40) & sleep 40");
            let pid = child.id();
            Watcher::start_with(
                shell,
                dir.path(),
                &[guarded(&child, StopSignal::Terminate)],
                crate::types::now_ms(),
                Duration::from_secs(1),
            )
            .await
            .unwrap();
            assert!(ended(&mut child, Duration::from_secs(6)), "{shell:?}");
            let start = Instant::now();
            while group_runs(pid) && start.elapsed() < Duration::from_secs(4) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(!group_runs(pid), "{shell:?}");
        }
    }

    #[tokio::test]
    async fn the_signal_of_the_declaration_is_used() {
        let dir = TempDir::new().unwrap();
        let proof = dir.path().join("proof");
        let up = dir.path().join("up");
        // `wait` always ends for a trap. A shell that waits for a command in the
        // foreground may leave the signal to that command.
        let mut child = group(&format!(
            "trap 'echo INT > \"{}\"; kill $!; exit 0' INT; sleep 40 & : > \"{}\"; while :; do wait; done",
            proof.display(),
            up.display()
        ));
        let start = Instant::now();
        while !up.exists() && start.elapsed() < Duration::from_secs(10) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // A busy machine must not turn the signal into a kill.
        let guarded = Guarded {
            grace: Duration::from_secs(8),
            ..guarded(&child, StopSignal::Interrupt)
        };
        Watcher::start(
            dir.path(),
            &[guarded],
            crate::types::now_ms(),
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert!(ended(&mut child, Duration::from_secs(12)));
        assert_eq!(std::fs::read_to_string(proof).unwrap(), "INT\n");
    }

    #[tokio::test]
    async fn the_next_host_came_so_nothing_is_stopped() {
        let dir = TempDir::new().unwrap();
        let mut child = group("sleep 40");
        let watcher = Watcher::start(
            dir.path(),
            &[guarded(&child, StopSignal::Terminate)],
            crate::types::now_ms() + 1_000,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert!(watcher.marker.exists());
        dismiss_all(dir.path());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        assert!(!ended(&mut child, Duration::from_secs(4)));
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[tokio::test]
    async fn a_shell_that_cannot_watch_is_an_error_and_leaves_no_marker() {
        let dir = TempDir::new().unwrap();
        for shell in ["/bin/does-not-exist", "/bin/cat"] {
            let started = Watcher::start_with(
                Path::new(shell),
                dir.path(),
                &[],
                crate::types::now_ms(),
                Duration::from_secs(1),
            )
            .await;
            assert!(started.is_err());
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
