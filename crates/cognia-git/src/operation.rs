//! Long network operations: what they are doing, and stopping them.
//!
//! A fetch, pull or push can run for minutes and, until it ends, is a button
//! that spins. A caller that wants to say more, or offer a way out, passes an
//! id of its own choosing with the command; while the command runs, that id
//! answers [`status`] and accepts [`cancel`].
//!
//! Polled rather than pushed as events: every transport that can start the
//! operation can also ask about it, so a paired device needs no event of its
//! own forwarded to it.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use cognia_core::process_group::ProcessGroup;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

use super::error::{GitError, Result};
use super::exec;

/// How long git gets to end by itself after being asked. It removes its lock
/// and temporary files on the way out, which a kill would leave behind.
const ASK_TO_STOP: Duration = Duration::from_secs(5);
const CONFIRM_STOPPED: Duration = Duration::from_secs(2);

/// Keyed by the repository as well: a paired device may only reach what runs in
/// a repository it is let into, whatever id it guesses.
type Key = (String, String);

static RUNNING: Lazy<Mutex<HashMap<Key, Arc<Operation>>>> = Lazy::new(Default::default);

fn key(repo_path: &str, id: &str) -> Key {
    (repo_path.to_string(), id.to_string())
}

/// Where a running operation has got to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationStatus {
    /// The git command running now: `fetch`, `pull`, `push`, ….
    pub step: String,
    /// Git's own name for what it is counting, e.g. `Receiving objects`.
    /// `None` while it connects, runs a hook, or does nothing countable.
    pub activity: Option<String>,
    pub percent: Option<u8>,
    /// Asked to stop, and not gone yet.
    pub stopping: bool,
}

#[derive(Default)]
struct Operation {
    status: Mutex<OperationStatus>,
    stop: Notify,
}

/// The state of a running operation, or `None` once it has ended.
pub fn status(repo_path: &str, id: &str) -> Option<OperationStatus> {
    let operation = RUNNING.lock().get(&key(repo_path, id)).cloned()?;
    let status = operation.status.lock().clone();
    Some(status)
}

/// Ask a running operation to stop. Answers whether there was one.
///
/// The operation's own call returns once the process is gone; that answer, not
/// this one, says what did happen.
pub fn cancel(repo_path: &str, id: &str) -> bool {
    let Some(operation) = RUNNING.lock().get(&key(repo_path, id)).cloned() else {
        return false;
    };
    operation.status.lock().stopping = true;
    // Stores a permit when nobody waits yet, so a stop between two steps counts.
    operation.stop.notify_one();
    true
}

/// A span during which an id names an operation. Several git commands can run
/// in it, one after the other.
pub(crate) struct Tracked {
    key: Option<Key>,
    operation: Arc<Operation>,
}

impl Tracked {
    pub(crate) fn begin(repo_path: &str, id: Option<&str>) -> Result<Self> {
        let operation = Arc::new(Operation::default());
        let id = id.map(str::trim).filter(|id| !id.is_empty());
        if id.is_some_and(|id| id.len() > 128) {
            return Err(GitError::InvalidArgument("operation id is too long".into()));
        }
        let key = id.map(|id| key(repo_path, id));
        if let Some(key) = &key {
            let mut running = RUNNING.lock();
            if running.contains_key(key) {
                return Err(GitError::InvalidArgument(
                    format!("operation {} is already running", key.1).into(),
                ));
            }
            running.insert(key.clone(), operation.clone());
        }
        Ok(Self { key, operation })
    }

    /// Run one git command and return its stdout.
    ///
    /// Ends in [`GitError::Cancelled`] only after every process of the command
    /// is gone, so nothing is still writing when the caller looks.
    pub(crate) async fn run(&self, cwd: &Path, args: &[String]) -> Result<String> {
        self.run_with_env(cwd, args, &[]).await
    }

    pub(crate) async fn run_with_env(
        &self,
        cwd: &Path,
        args: &[String],
        env: &[(&str, &str)],
    ) -> Result<String> {
        {
            let mut status = self.operation.status.lock();
            if status.stopping {
                return Err(GitError::Cancelled);
            }
            *status = OperationStatus {
                step: args.first().cloned().unwrap_or_default(),
                ..OperationStatus::default()
            };
        }
        let mut perf = cognia_instrument::guard("git.exec");
        let result = self.run_process(cwd, args, env).await;
        if result.is_err() {
            perf.fail();
        }
        result
    }

    /// [`Self::run`] for a command that waits for something outside git (a
    /// passphrase, a server) and must not do so for ever.
    pub(crate) async fn run_within(
        &self,
        cwd: &Path,
        args: &[String],
        budget: Duration,
    ) -> Result<String> {
        let run = self.run(cwd, args);
        tokio::pin!(run);
        tokio::select! {
            result = &mut run => result,
            () = tokio::time::sleep(budget) => {
                self.operation.stop.notify_one();
                match run.await {
                    Err(GitError::Cancelled) => Err(GitError::TimedOut(
                        format!("no answer within {} seconds", budget.as_secs()).into(),
                    )),
                    finished => finished,
                }
            }
        }
    }

    async fn run_process(
        &self,
        cwd: &Path,
        args: &[String],
        env: &[(&str, &str)],
    ) -> Result<String> {
        let mut command = exec::base_command(cwd);
        command
            .args(args)
            .envs(env.iter().copied())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Its transport helpers and hooks are processes of their own; a group
        // is what lets a stop reach all of them.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().map_err(exec::spawn_error)?;
        let group = child.id().and_then(ProcessGroup::led_by);

        let stdout = child.stdout.take();
        let read_stdout = tokio::spawn(async move {
            let mut buffer = Vec::new();
            if let Some(mut pipe) = stdout {
                let _ = pipe.read_to_end(&mut buffer).await;
            }
            String::from_utf8_lossy(&buffer).into_owned()
        });
        let stderr = child.stderr.take();
        let operation = self.operation.clone();
        let read_stderr = tokio::spawn(async move {
            let mut text = String::new();
            let Some(mut pipe) = stderr else { return text };
            let mut buffer = [0u8; 4096];
            let mut line = String::new();
            while let Ok(read) = pipe.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                for character in String::from_utf8_lossy(&buffer[..read]).chars() {
                    if character != '\r' && character != '\n' {
                        line.push(character);
                        continue;
                    }
                    match parse_progress(&line) {
                        Some((activity, percent)) => {
                            let mut status = operation.status.lock();
                            status.activity = Some(activity);
                            status.percent = Some(percent);
                        }
                        // Progress is not part of the message: kept, a failure
                        // would read as a thousand percentages and a reason.
                        None => {
                            text.push_str(&line);
                            text.push('\n');
                        }
                    }
                    line.clear();
                }
            }
            text.push_str(&line);
            text
        });

        let status = tokio::select! {
            status = child.wait() => status.map_err(exec::spawn_error)?,
            () = self.operation.stop.notified() => {
                if let Some(group) = group {
                    let _ = tokio::task::spawn_blocking(move || {
                        group.end(ASK_TO_STOP, CONFIRM_STOPPED)
                    })
                    .await;
                }
                let _ = child.kill().await;
                let _ = tokio::join!(read_stdout, read_stderr);
                return Err(GitError::Cancelled);
            }
        };
        let (stdout, stderr) = tokio::join!(read_stdout, read_stderr);
        let (stdout, stderr) = (stdout.unwrap_or_default(), stderr.unwrap_or_default());
        if status.success() {
            return Ok(stdout);
        }
        // `push --porcelain` reports rejected refs on stdout.
        Err(exec::classify_failure(&if stderr.trim().is_empty() {
            stdout
        } else {
            stderr
        }))
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            RUNNING.lock().remove(key);
        }
    }
}

/// `Receiving objects:  42% (21/50), 1.20 MiB` → `("Receiving objects", 42)`.
/// The server's own counters arrive with a `remote: ` prefix.
fn parse_progress(line: &str) -> Option<(String, u8)> {
    let line = line.trim();
    let line = line.strip_prefix("remote: ").unwrap_or(line);
    let (activity, rest) = line.split_once(':')?;
    let (number, _) = rest.trim_start().split_once('%')?;
    let percent = number.parse::<u8>().ok().filter(|value| *value <= 100)?;
    Some((activity.trim().to_string(), percent))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    use tempfile::TempDir;

    #[test]
    fn reads_gits_own_progress_lines() {
        assert_eq!(
            parse_progress("Receiving objects:  42% (21/50), 1.20 MiB | 2 MiB/s"),
            Some(("Receiving objects".into(), 42))
        );
        assert_eq!(
            parse_progress("remote: Counting objects: 100% (5/5), done."),
            Some(("Counting objects".into(), 100))
        );
        assert_eq!(parse_progress("remote: Resolving 50% faster"), None);
        assert_eq!(parse_progress("fatal: could not read"), None);
    }

    fn repo_with_slow_alias() -> TempDir {
        let tmp = TempDir::new().unwrap();
        let repo = git2::Repository::init(tmp.path()).unwrap();
        repo.config()
            .unwrap()
            .set_str(
                "alias.slow",
                "!printf 'Receiving objects:  7%% (1/14)\\r' >&2; sleep 30 && touch finished",
            )
            .unwrap();
        tmp
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_running_operation_reports_progress_and_stops_with_its_children() {
        let tmp = repo_with_slow_alias();
        let id = format!("op-{}", tmp.path().display());
        let started = Instant::now();
        let run = {
            let (id, cwd) = (id.clone(), tmp.path().to_path_buf());
            tokio::spawn(async move {
                let tracked = Tracked::begin("/repo", Some(&id)).unwrap();
                let first = tracked.run(&cwd, &["slow".to_string()]).await;
                // A stop ends the whole operation, not one of its steps.
                let second = tracked.run(&cwd, &["--version".to_string()]).await;
                (first, second)
            })
        };
        let seen = loop {
            if let Some(status) = status("/repo", &id).filter(|status| status.percent.is_some()) {
                break status;
            }
            assert!(started.elapsed() < Duration::from_secs(20), "no progress");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert_eq!(seen.step, "slow");
        assert_eq!(seen.activity.as_deref(), Some("Receiving objects"));
        assert_eq!(seen.percent, Some(7));

        assert!(!cancel("/elsewhere", &id));
        assert!(cancel("/repo", &id));
        let (first, second) = run.await.unwrap();
        assert!(matches!(first, Err(GitError::Cancelled)), "{first:?}");
        assert!(matches!(second, Err(GitError::Cancelled)), "{second:?}");
        assert!(started.elapsed() < Duration::from_secs(25));
        assert!(!tmp.path().join("finished").exists());
        assert_eq!(status("/repo", &id), None);
        assert!(!cancel("/repo", &id));
    }

    #[tokio::test]
    async fn one_id_names_one_operation() {
        let first = Tracked::begin("/repo", Some("same-id")).unwrap();
        assert!(Tracked::begin("/repo", Some("same-id")).is_err());
        drop(first);
        assert!(Tracked::begin("/repo", Some("same-id")).is_ok());
        // Without an id nothing is registered, and any number can run.
        assert!(Tracked::begin("/repo", None).is_ok());
    }

    #[tokio::test]
    async fn a_failure_keeps_the_reason_and_not_the_percentages() {
        let tmp = TempDir::new().unwrap();
        let repo = git2::Repository::init(tmp.path()).unwrap();
        repo.config()
            .unwrap()
            .set_str(
                "alias.fails",
                "!printf 'Writing objects:  50%% (1/2)\\rfatal: no room\\n' >&2; exit 1",
            )
            .unwrap();
        let error = Tracked::begin("/repo", None)
            .unwrap()
            .run(tmp.path(), &["fails".to_string()])
            .await
            .unwrap_err();
        assert!(error.to_string().contains("fatal: no room"), "{error}");
        assert!(!error.to_string().contains("50%"), "{error}");
    }
}
