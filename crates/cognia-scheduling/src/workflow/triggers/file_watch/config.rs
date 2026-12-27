//! Authored configuration of one watch, read off `RegisterTriggerInput`.

use std::path::{Path, PathBuf};

use super::changes::{ChangeKind, Kinds};
use crate::workflow::types::RegisterTriggerInput;

const DEFAULT_DEBOUNCE_MS: u64 = 250;
const DEFAULT_SETTLE_MS: u64 = 2_000;
const DEFAULT_MAX_FIRES_PER_MINUTE: u32 = 30;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileWatchConfig {
    /// Canonical: `notify` reports resolved paths, and everything here is kept
    /// relative to this root.
    pub root: PathBuf,
    pub globs: Vec<String>,
    pub ignore_globs: Vec<String>,
    pub respect_gitignore: bool,
    pub(super) wanted: Kinds,
    pub recursive: bool,
    pub debounce_ms: u64,
    /// How long a batch may wait since its first change, whatever keeps
    /// changing meanwhile.
    pub(super) max_wait_ms: u64,
    pub settle_ms: u64,
    pub catch_up_on_start: bool,
    pub max_fires_per_minute: u32,
}

impl FileWatchConfig {
    /// Clamps every window, so a mistyped param cannot produce a watch that
    /// never fires or one that fires continuously.
    pub fn from_input(input: &RegisterTriggerInput) -> Result<Self, String> {
        let root = input
            .file_watch_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "trigger.file.watch requires a root".to_string())?;
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err(format!(
                "trigger.file.watch root must be absolute, got {}",
                root.display()
            ));
        }
        let root = std::fs::canonicalize(&root).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                format!("trigger.file.watch root does not exist: {}", root.display())
            } else {
                format!(
                    "trigger.file.watch cannot open its root {}: {error}",
                    root.display()
                )
            }
        })?;
        reject_overbroad_root(&root)?;
        let debounce_ms = input
            .file_watch_debounce_ms
            .unwrap_or(DEFAULT_DEBOUNCE_MS)
            .clamp(50, 60_000);
        Ok(Self {
            root,
            globs: input.file_watch_globs.clone().unwrap_or_default(),
            ignore_globs: input.file_watch_ignore_globs.clone().unwrap_or_default(),
            respect_gitignore: input.file_watch_respect_gitignore.unwrap_or(true),
            wanted: wanted_kinds(input.file_watch_events.as_deref().unwrap_or_default())?,
            recursive: input.file_watch_recursive.unwrap_or(true),
            debounce_ms,
            max_wait_ms: (debounce_ms * 10).clamp(5_000, 300_000),
            settle_ms: input
                .file_watch_settle_ms
                .unwrap_or(DEFAULT_SETTLE_MS)
                .min(600_000),
            catch_up_on_start: input.file_watch_catch_up_on_start.unwrap_or(false),
            max_fires_per_minute: input
                .file_watch_max_fires_per_minute
                .unwrap_or(DEFAULT_MAX_FIRES_PER_MINUTE)
                .clamp(1, 600),
        })
    }

    /// Which files the watch covers, as one string: a listing taken under
    /// other rules says nothing about what was created or removed.
    pub(super) fn coverage(&self) -> String {
        serde_json::json!([
            self.globs,
            self.ignore_globs,
            self.respect_gitignore,
            self.recursive
        ])
        .to_string()
    }
}

fn wanted_kinds(events: &[String]) -> Result<Kinds, String> {
    if events.is_empty() {
        return Ok(Kinds::all());
    }
    events.iter().try_fold(Kinds::default(), |kinds, name| {
        ChangeKind::parse(name)
            .map(|kind| kinds.with(kind))
            .ok_or_else(|| format!("trigger.file.watch does not know the event '{name}'"))
    })
}

/// Refuse a root broad enough to be an incident rather than a watch.
///
/// A recursive watch on `/` or on the user's home is a `max_user_watches`
/// exhaustion on Linux and an FSEvents firehose on macOS. Neither is a
/// configuration anybody means, and the failure arrives far from the cause,
/// so it is refused at registration where the author can still see why.
fn reject_overbroad_root(root: &Path) -> Result<(), String> {
    if root.parent().is_none() {
        return Err("trigger.file.watch will not watch the filesystem root".into());
    }
    if home_dir().is_some_and(|home| root == home) {
        return Err(
            "trigger.file.watch will not watch the whole home directory. Point it at a project."
                .into(),
        );
    }
    Ok(())
}

fn home_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let home = PathBuf::from(home);
    Some(std::fs::canonicalize(&home).unwrap_or(home))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(root: &str) -> RegisterTriggerInput {
        RegisterTriggerInput {
            trigger_id: "t1".into(),
            workflow_id: "wf1".into(),
            kind: "trigger.file.watch".into(),
            enabled: true,
            file_watch_root: Some(root.into()),
            ..Default::default()
        }
    }

    #[test]
    fn an_overbroad_root_is_refused_at_registration() {
        assert!(reject_overbroad_root(Path::new("/")).is_err());
        if let Some(home) = home_dir() {
            assert!(reject_overbroad_root(&home).is_err());
            assert!(reject_overbroad_root(&home.join("project")).is_ok());
        }
    }

    #[test]
    fn a_relative_or_missing_root_is_refused() {
        assert!(FileWatchConfig::from_input(&input("relative/path")).is_err());
        let error = FileWatchConfig::from_input(&input("/cognia-fw-does-not-exist-ever"))
            .expect_err("missing root");
        assert!(error.contains("does not exist"));
    }

    #[test]
    fn every_spelling_of_one_directory_is_the_same_root() {
        let dir = tempfile::tempdir().unwrap();
        let real = std::fs::canonicalize(dir.path()).unwrap();
        let plain = dir.path().display().to_string();
        for spelling in [plain.clone(), format!("{plain}/"), format!("{plain}/.")] {
            let config = FileWatchConfig::from_input(&input(&spelling)).unwrap();
            assert_eq!(config.root, real, "{spelling}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_root_resolves_to_what_the_watcher_reports() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let config = FileWatchConfig::from_input(&input(&link.display().to_string())).unwrap();
        assert_eq!(config.root, std::fs::canonicalize(&real).unwrap());
    }

    #[test]
    fn windows_are_clamped_and_the_longest_wait_follows_the_debounce() {
        let dir = tempfile::tempdir().unwrap();
        let mut given = input(&dir.path().display().to_string());
        given.file_watch_debounce_ms = Some(0);
        given.file_watch_max_fires_per_minute = Some(0);
        let config = FileWatchConfig::from_input(&given).unwrap();
        assert_eq!(config.debounce_ms, 50);
        assert_eq!(config.max_fires_per_minute, 1);
        assert_eq!(config.max_wait_ms, 5_000);
        given.file_watch_debounce_ms = Some(60_000);
        let config = FileWatchConfig::from_input(&given).unwrap();
        assert_eq!(config.max_wait_ms, 300_000);
    }

    #[test]
    fn events_are_the_known_names_only() {
        let dir = tempfile::tempdir().unwrap();
        let mut given = input(&dir.path().display().to_string());
        let all = FileWatchConfig::from_input(&given).unwrap().wanted;
        assert!(all.contains(ChangeKind::Removed));
        given.file_watch_events = Some(vec!["removed".into()]);
        let only = FileWatchConfig::from_input(&given).unwrap().wanted;
        assert!(only.contains(ChangeKind::Removed));
        assert!(!only.contains(ChangeKind::Modified));
        given.file_watch_events = Some(vec!["deleted".into()]);
        assert!(FileWatchConfig::from_input(&given).is_err());
    }
}
