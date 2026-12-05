//! Files the desktop writes into the cognia CLI home (`$COGNIA_HOME` or
//! `~/.cognia`, see [`crate::paths::cognia_home`]).
//!
//! The desktop → CLI push (config, history and `credentials.json`) writes here
//! through one function, [`write_cli_home_file_in`]. A write lands through a
//! private sibling tempfile that is synced and renamed over the target, so a
//! reader never sees half a file.
//!
//! `credentials.json` is shared with the standalone CLI, which changes it under
//! `credentials.json.lock` (`cli/src/config/credentials.ts`). The desktop takes
//! the same lock. A push merges what is on disk with the desktop's keys, so it
//! passes what it read as a [`CliHomeFileExpectation`]: under the lock the
//! current file is compared with it, and a file that changed since (a CLI
//! login in between) or that could not be read is never overwritten. The
//! caller reads again and merges again.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

/// Error prefix of a refused compare-and-swap write. The renderer matches it
/// to read and merge again.
pub const CLI_HOME_FILE_CHANGED: &str = "cli_home_file_changed";

const CREDENTIALS_FILE_NAME: &str = "credentials.json";
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
/// Same threshold as the CLI's `CREDENTIALS_LOCK_STALE_MS`.
const LOCK_STALE_AFTER: Duration = Duration::from_secs(30);

/// What the caller read before it merged: the file's text, or `None` when it
/// read no file (absent, or the read failed). The write goes ahead only when
/// the file on disk is exactly that.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliHomeFileExpectation {
    #[serde(default)]
    pub content: Option<String>,
}

/// A bare filename (no separators, no `..`), so a CLI-home write can never
/// escape the home directory.
pub fn is_safe_cli_file_name(file_name: &str) -> bool {
    !file_name.is_empty()
        && !file_name.contains('/')
        && !file_name.contains('\\')
        && !file_name.contains("..")
}

/// Write `<home>/<file_name>` atomically: a private sibling tempfile (0600 on
/// Unix from creation, then 0600 for a secret and 0644 otherwise), synced and
/// renamed over the target.
///
/// `credentials.json` is always written under `credentials.json.lock`, which
/// the CLI takes too. With `expected`, the file is written under its lock only
/// when what is on disk is still what the caller read; otherwise the write is
/// refused with [`CLI_HOME_FILE_CHANGED`], and a file that cannot be read now
/// is refused with the read error.
pub fn write_cli_home_file_in(
    home: &Path,
    file_name: &str,
    content: &str,
    secret: bool,
    expected: Option<&CliHomeFileExpectation>,
) -> Result<(), String> {
    if !is_safe_cli_file_name(file_name) {
        return Err(format!("invalid CLI file name: {file_name}"));
    }
    std::fs::create_dir_all(home).map_err(|e| format!("mkdir cli home: {e}"))?;
    let target = home.join(file_name);
    let _lock = if file_name == CREDENTIALS_FILE_NAME || expected.is_some() {
        Some(acquire_cli_file_lock(&home.join(format!("{file_name}.lock")))?)
    } else {
        None
    };
    if let Some(expected) = expected {
        let current = match std::fs::read_to_string(&target) {
            Ok(text) => Some(text),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(format!("read {}: {err}", target.display())),
        };
        if current != expected.content {
            return Err(format!(
                "{CLI_HOME_FILE_CHANGED}: {file_name} changed since it was read"
            ));
        }
    }
    let mut staged = tempfile::Builder::new()
        .prefix(".cli-write-")
        .tempfile_in(home)
        .map_err(|e| format!("stage {}: {e}", target.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if secret { 0o600 } else { 0o644 };
        staged
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(mode))
            .map_err(|e| format!("set permissions on {}: {e}", target.display()))?;
    }
    #[cfg(not(unix))]
    let _ = secret;
    staged
        .write_all(content.as_bytes())
        .map_err(|e| format!("write {}: {e}", target.display()))?;
    staged
        .as_file()
        .sync_all()
        .map_err(|e| format!("sync {}: {e}", target.display()))?;
    staged
        .persist(&target)
        .map_err(|e| format!("replace {}: {}", target.display(), e.error))?;
    Ok(())
}

/// Take `lock_path` the way the CLI does: hard-link a staged file holding
/// `{ pid, at, token }` into place (fails when it exists), break a lock older
/// than 30 s, and give up after 5 s.
fn acquire_cli_file_lock(lock_path: &Path) -> Result<CliFileLockGuard, String> {
    let parent = lock_path
        .parent()
        .ok_or_else(|| "lock path has no parent".to_string())?;
    let token = format!("{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let payload = serde_json::json!({
        "pid": std::process::id(),
        "at": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        "token": token,
    });
    let payload_bytes = serde_json::to_vec(&payload).map_err(|e| format!("serialize lock: {e}"))?;
    let deadline = std::time::Instant::now() + LOCK_TIMEOUT;
    loop {
        let mut tmp = tempfile::Builder::new()
            .prefix(".cli-lock-")
            .tempfile_in(parent)
            .map_err(|e| format!("stage lock file: {e}"))?;
        tmp.write_all(&payload_bytes)
            .map_err(|e| format!("write lock file: {e}"))?;
        match std::fs::hard_link(tmp.path(), lock_path) {
            Ok(()) => {
                return Ok(CliFileLockGuard {
                    path: lock_path.to_path_buf(),
                    token,
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(meta) = std::fs::metadata(lock_path) {
                    let stale = meta
                        .modified()
                        .ok()
                        .and_then(|m| m.elapsed().ok())
                        .is_some_and(|age| age > LOCK_STALE_AFTER);
                    if stale {
                        let _ = std::fs::remove_file(lock_path);
                        continue;
                    }
                }
                if std::time::Instant::now() >= deadline {
                    return Err("CLI credential file is busy: timed out waiting for lock".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(err) => return Err(format!("acquire lock {}: {err}", lock_path.display())),
        }
    }
}

struct CliFileLockGuard {
    path: PathBuf,
    token: String,
}

impl Drop for CliFileLockGuard {
    fn drop(&mut self) {
        if let Ok(raw) = std::fs::read_to_string(&self.path) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if parsed.get("token").and_then(|v| v.as_str()) == Some(self.token.as_str()) {
                    let _ = std::fs::remove_file(&self.path);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn expect(content: Option<&str>) -> CliHomeFileExpectation {
        CliHomeFileExpectation {
            content: content.map(str::to_string),
        }
    }

    #[test]
    fn safe_cli_file_name_accepts_bare_names() {
        assert!(is_safe_cli_file_name("credentials.json"));
        assert!(is_safe_cli_file_name("config.json"));
        assert!(is_safe_cli_file_name("history.json"));
    }

    #[test]
    fn safe_cli_file_name_rejects_separators_and_traversal() {
        assert!(!is_safe_cli_file_name(""));
        assert!(!is_safe_cli_file_name("../escape.json"));
        assert!(!is_safe_cli_file_name("sub/dir.json"));
        assert!(!is_safe_cli_file_name("sub\\dir.json"));
        assert!(!is_safe_cli_file_name(".."));
    }

    #[test]
    fn replaces_atomically_with_owner_only_perms_for_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        write_cli_home_file_in(
            tmp.path(),
            "credentials.json",
            r#"{"providers":{"openai":{"apiKey":"sk-one"}}}"#,
            true,
            None,
        )
        .unwrap();
        write_cli_home_file_in(
            tmp.path(),
            "credentials.json",
            r#"{"providers":{"openai":{"apiKey":"sk-two"}}}"#,
            true,
            None,
        )
        .unwrap();
        let target = tmp.path().join("credentials.json");
        assert!(std::fs::read_to_string(&target).unwrap().contains("sk-two"));
        // No leftover staged temp or lock files.
        assert_eq!(entries(tmp.path()), vec!["credentials.json".to_string()]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn checked_write_goes_ahead_when_the_file_is_what_was_read() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("credentials.json");
        std::fs::write(&target, "read-by-desktop").unwrap();
        write_cli_home_file_in(
            tmp.path(),
            "credentials.json",
            "merged",
            true,
            Some(&expect(Some("read-by-desktop"))),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "merged");
        assert_eq!(entries(tmp.path()), vec!["credentials.json".to_string()]);
    }

    #[test]
    fn checked_write_refuses_a_file_changed_since_it_was_read() {
        // The CLI added an account between the desktop's read and its write.
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("credentials.json");
        std::fs::write(&target, "cli-added-work-account").unwrap();
        let err = write_cli_home_file_in(
            tmp.path(),
            "credentials.json",
            "merged-from-stale-read",
            true,
            Some(&expect(Some("read-by-desktop"))),
        )
        .unwrap_err();
        assert!(err.starts_with(CLI_HOME_FILE_CHANGED), "{err}");
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            "cli-added-work-account"
        );
        assert_eq!(entries(tmp.path()), vec!["credentials.json".to_string()]);
    }

    #[test]
    fn checked_write_expecting_no_file_refuses_an_existing_one() {
        // The desktop could not read the file and so merged into nothing: an
        // existing file must survive.
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("desktop-managed-providers.json");
        std::fs::write(&target, r#"{"openai":["apiKey"]}"#).unwrap();
        let err = write_cli_home_file_in(
            tmp.path(),
            "desktop-managed-providers.json",
            "{}",
            false,
            Some(&expect(None)),
        )
        .unwrap_err();
        assert!(err.starts_with(CLI_HOME_FILE_CHANGED), "{err}");
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            r#"{"openai":["apiKey"]}"#
        );
    }

    #[test]
    fn checked_write_expecting_no_file_creates_it() {
        let tmp = tempfile::tempdir().unwrap();
        write_cli_home_file_in(
            tmp.path(),
            "desktop-managed-providers.json",
            "{}",
            false,
            Some(&expect(None)),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("desktop-managed-providers.json")).unwrap(),
            "{}"
        );
        assert_eq!(
            entries(tmp.path()),
            vec!["desktop-managed-providers.json".to_string()]
        );
    }

    #[test]
    fn checked_write_refuses_a_file_it_cannot_read() {
        // Not UTF-8: the read fails, so nothing can be compared and nothing
        // is written.
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("credentials.json");
        std::fs::write(&target, [0xff, 0xfe, 0x00]).unwrap();
        let err = write_cli_home_file_in(
            tmp.path(),
            "credentials.json",
            "merged",
            true,
            Some(&expect(None)),
        )
        .unwrap_err();
        assert!(err.starts_with("read "), "{err}");
        assert_eq!(std::fs::read(&target).unwrap(), vec![0xff, 0xfe, 0x00]);
    }

    #[test]
    fn checked_write_waits_for_the_cli_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let lock = tmp.path().join("credentials.json.lock");
        std::fs::write(&lock, r#"{"pid":1,"at":0,"token":"cli"}"#).unwrap();
        let home = tmp.path().to_path_buf();
        let lock_for_release = lock.clone();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            std::fs::remove_file(lock_for_release).unwrap();
        });
        write_cli_home_file_in(&home, "credentials.json", "{}", true, Some(&expect(None))).unwrap();
        release.join().unwrap();
        assert!(!lock.exists());
        assert_eq!(
            std::fs::read_to_string(home.join("credentials.json")).unwrap(),
            "{}"
        );
    }

    #[test]
    fn expectation_deserializes_null_and_missing_content_as_no_file() {
        let null: CliHomeFileExpectation = serde_json::from_str(r#"{"content":null}"#).unwrap();
        let missing: CliHomeFileExpectation = serde_json::from_str("{}").unwrap();
        let text: CliHomeFileExpectation = serde_json::from_str(r#"{"content":"x"}"#).unwrap();
        assert_eq!(null, expect(None));
        assert_eq!(missing, expect(None));
        assert_eq!(text, expect(Some("x")));
    }
}
