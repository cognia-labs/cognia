// One field-level write path for the Claude Code settings files the hooks
// surfaces edit: `hooks.<event>` and `builtinHookOverrides.<id>` in
// `~/.claude/settings.json`, `<cwd>/.claude/settings.json` and
// `<cwd>/.claude/settings.local.json`.
//
// Writing the whole document from a snapshot the renderer read earlier lost
// updates: the hooks editor and the built-in toggles each held their own copy
// and overwrote each other, and a toggle could save before the first read
// finished. Here a caller names only the fields it changes, together with the
// value it saw for each. Under a process lock and a file lock the file is read
// again: fields nobody else touched take the new value, every other field is
// kept as it is on disk, and a field that changed since the caller read it is
// refused as a conflict. A file that cannot be read as settings is never
// written. The atomic writer's mtime check then catches a writer that does not
// take these locks (Claude Code itself) between the read and the rename.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use crate::settings::ClaudeSettings;

/// Prefix of the error a same-field conflict returns. The renderer matches on
/// it to offer a reload instead of a generic failure.
pub const SETTINGS_CONFLICT_TAG: &str = "settings_conflict";
/// Prefix of the error returned while another Cognia process holds the file.
pub const SETTINGS_BUSY_TAG: &str = "settings_busy";

/// How long a writer waits for another process to finish its write. Long
/// enough to cover a slow disk, short enough that a stuck process surfaces as
/// an error instead of a frozen settings page.
const FILE_LOCK_WAIT: Duration = Duration::from_secs(5);
const FILE_LOCK_POLL: Duration = Duration::from_millis(25);

/// Which of the three Claude Code settings files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingsScope {
    User,
    Project,
    Local,
}

impl SettingsScope {
    pub fn as_str(self) -> &'static str {
        match self {
            SettingsScope::User => "user",
            SettingsScope::Project => "project",
            SettingsScope::Local => "local",
        }
    }
}

/// One field a patch may change.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SettingsField {
    /// The handler groups of one event under `hooks`.
    #[serde(rename_all = "camelCase")]
    HookEvent { event: String },
    /// One entry of the `builtinHookOverrides` map.
    #[serde(rename_all = "camelCase")]
    BuiltinHookOverride { id: String },
}

impl SettingsField {
    fn container(&self) -> &'static str {
        match self {
            SettingsField::HookEvent { .. } => "hooks",
            SettingsField::BuiltinHookOverride { .. } => "builtinHookOverrides",
        }
    }

    fn key(&self) -> &str {
        match self {
            SettingsField::HookEvent { event } => event,
            SettingsField::BuiltinHookOverride { id } => id,
        }
    }

    fn describe(&self) -> String {
        format!("{}.{}", self.container(), self.key())
    }
}

/// One field change: what the caller saw, and what it wants.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFieldPatch {
    pub field: SettingsField,
    /// The field as the caller last read it; `null` or absent when the field
    /// was not set.
    #[serde(default)]
    pub expected: Option<Value>,
    /// The new value; `null` or absent removes the field.
    #[serde(default)]
    pub value: Option<Value>,
}

/// What a successful patch wrote.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatchResult {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    /// The file as written, so the caller's next patch starts from it.
    pub settings: ClaudeSettings,
}

/// The settings file for `scope`, and whether its directory must already
/// exist. The user scope refuses to create `~/.claude/` for someone who never
/// set up Claude Code; a project may legitimately have no `.claude/` yet.
pub fn settings_path(scope: SettingsScope, cwd: Option<&str>) -> Result<(PathBuf, bool), String> {
    match scope {
        SettingsScope::User => {
            let home = dirs::home_dir().ok_or_else(|| "no home dir".to_string())?;
            Ok((home.join(".claude").join("settings.json"), true))
        }
        SettingsScope::Project | SettingsScope::Local => {
            let cwd = cwd
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .ok_or_else(|| format!("the {} scope needs a folder", scope.as_str()))?;
            let name = if scope == SettingsScope::Project {
                "settings.json"
            } else {
                "settings.local.json"
            };
            Ok((PathBuf::from(cwd).join(".claude").join(name), false))
        }
    }
}

/// Where the cross-process lock files live: under Cognia's own home, never in
/// `~/.claude/` or a repository's `.claude/`, where a stray file would be
/// noticed or committed.
pub fn default_lock_dir() -> Result<PathBuf, String> {
    cognia_core::home::cognia_home()
        .map(|home| home.join("locks"))
        .ok_or_else(|| "no home dir".to_string())
}

/// Run `write` while this process and every other Cognia process on the
/// machine are kept off the settings file at `path`. For a writer of these
/// files that is not a field patch (the `env` block).
pub(crate) fn with_settings_locks<T>(
    path: &Path,
    write: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let _locks = SettingsLocks::acquire(path, &default_lock_dir()?)?;
    write()
}

/// The desktop command: patch one scope's file off the async runtime (the
/// file lock may wait), then tell open views the file changed.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn patch_claude_settings(
    app: tauri::AppHandle,
    scope: SettingsScope,
    cwd: Option<String>,
    patches: Vec<SettingsFieldPatch>,
) -> Result<SettingsPatchResult, String> {
    let result =
        tokio::task::spawn_blocking(move || patch_settings(scope, cwd.as_deref(), &patches))
            .await
            .map_err(|e| format!("settings patch did not finish: {e}"))??;
    crate::settings::emit_settings_changed(&app, scope.as_str(), Path::new(&result.path));
    Ok(result)
}

/// Resolve `scope` and apply `patches` to its file.
pub fn patch_settings(
    scope: SettingsScope,
    cwd: Option<&str>,
    patches: &[SettingsFieldPatch],
) -> Result<SettingsPatchResult, String> {
    let (path, parent_must_exist) = settings_path(scope, cwd)?;
    patch_settings_at(&path, patches, parent_must_exist, &default_lock_dir()?)
}

/// Apply `patches` to the settings file at `path`. See the module comment for
/// the merge and conflict rules.
pub fn patch_settings_at(
    path: &Path,
    patches: &[SettingsFieldPatch],
    parent_must_exist: bool,
    lock_dir: &Path,
) -> Result<SettingsPatchResult, String> {
    validate(patches)?;
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            if parent_must_exist {
                return Err(format!(
                    "Claude Code is not installed (missing {}). Install Claude Code first.",
                    parent.display()
                ));
            }
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create {}: {}", parent.display(), e))?;
        }
    }

    let _locks = SettingsLocks::acquire(path, lock_dir)?;

    let (bytes, mtime) = cognia_core::fs_atomic::read_with_mtime(path)
        .map_err(|e| format!("read {}: {}", path.display(), e))?;
    let mut root = parse_root(&bytes, path)?;

    for patch in patches {
        let current = field_value(&root, &patch.field, path)?;
        if current != patch.expected.as_ref() {
            return Err(format!(
                "{SETTINGS_CONFLICT_TAG}: {} changed in {} since it was read",
                patch.field.describe(),
                path.display()
            ));
        }
    }
    for patch in patches {
        set_field(&mut root, &patch.field, patch.value.clone());
    }

    let root = Value::Object(root);
    // Parse what will be written the same way the readers do, so a patch can
    // never leave a file the settings page cannot open again.
    let settings: ClaudeSettings = serde_json::from_value(root.clone())
        .map_err(|e| format!("parse {}: {}", path.display(), e))?;
    let serialized =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize: {}", e))?;
    let serialized = format!("{}\n", serialized);

    let plan = cognia_core::fs_atomic::AtomicWritePlan {
        path: path.to_path_buf(),
        expected_mtime: mtime,
        tmp_suffix: "tmp".into(),
        backup_suffix: "bak".into(),
    };
    let out = cognia_core::fs_atomic::atomic_write_with_mtime_check(&plan, serialized.as_bytes())
        .map_err(|e| match e {
        // Something that does not take these locks wrote between our read
        // and the rename: the same answer as a field conflict, re-read.
        cognia_core::fs_atomic::AtomicWriteError::DriftDetected { .. } => format!(
            "{SETTINGS_CONFLICT_TAG}: {} changed while it was being written ({})",
            path.display(),
            cognia_core::fs_atomic::DRIFT_DETECTED_TAG
        ),
        other => format!("write {}: {}", path.display(), other),
    })?;

    Ok(SettingsPatchResult {
        path: out.path.to_string_lossy().into_owned(),
        backup_path: out
            .backup_path
            .map(|backup| backup.to_string_lossy().into_owned()),
        settings,
    })
}

fn validate(patches: &[SettingsFieldPatch]) -> Result<(), String> {
    if patches.is_empty() {
        return Err("a settings patch names at least one field".into());
    }
    let mut seen = HashSet::new();
    for patch in patches {
        if patch.field.key().trim().is_empty() {
            return Err(format!("{} needs a name", patch.field.container()));
        }
        if !seen.insert(&patch.field) {
            return Err(format!("{} is patched twice", patch.field.describe()));
        }
        let shape_ok = match (&patch.field, &patch.value) {
            (_, None) => true,
            (SettingsField::HookEvent { .. }, Some(Value::Array(_))) => true,
            (SettingsField::BuiltinHookOverride { .. }, Some(Value::Bool(_))) => true,
            _ => false,
        };
        if !shape_ok {
            let wanted = match patch.field {
                SettingsField::HookEvent { .. } => "a list of hook groups",
                SettingsField::BuiltinHookOverride { .. } => "true or false",
            };
            return Err(format!("{} must be {wanted}", patch.field.describe()));
        }
    }
    Ok(())
}

fn parse_root(bytes: &[u8], path: &Path) -> Result<Map<String, Value>, String> {
    let raw = std::str::from_utf8(bytes).map_err(|e| format!("read {}: {}", path.display(), e))?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(format!(
            "{} is not a JSON object — refusing to overwrite",
            path.display()
        )),
        Err(e) => Err(format!("parse {}: {}", path.display(), e)),
    }
}

fn container<'a>(
    root: &'a Map<String, Value>,
    field: &SettingsField,
    path: &Path,
) -> Result<Option<&'a Map<String, Value>>, String> {
    match root.get(field.container()) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => Ok(Some(map)),
        Some(_) => Err(format!(
            "{} in {} is not an object — refusing to overwrite",
            field.container(),
            path.display()
        )),
    }
}

fn field_value<'a>(
    root: &'a Map<String, Value>,
    field: &SettingsField,
    path: &Path,
) -> Result<Option<&'a Value>, String> {
    Ok(container(root, field, path)?
        .and_then(|map| map.get(field.key()))
        // A stored `null` is the same as no entry, which is what a reader sees.
        .filter(|value| !value.is_null()))
}

fn set_field(root: &mut Map<String, Value>, field: &SettingsField, value: Option<Value>) {
    let name = field.container();
    let mut map = match root.remove(name) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    // An event with no groups left is the same as no entry for it.
    let value = value.filter(|v| !matches!(v, Value::Array(items) if items.is_empty()));
    match value {
        Some(value) => {
            map.insert(field.key().to_string(), value);
        }
        None => {
            map.remove(field.key());
        }
    }
    if !map.is_empty() {
        root.insert(name.to_string(), Value::Object(map));
    }
}

/// The key both locks use for one file: its real directory plus its name, so
/// two spellings of the same folder share a lock.
fn lock_key(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|dir| dir.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

/// FNV-1a over the key, so the lock file name is the same in every process
/// and every build that writes the file.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

struct ProcessLocks {
    busy: Mutex<HashSet<PathBuf>>,
    freed: Condvar,
}

fn process_locks() -> &'static ProcessLocks {
    static LOCKS: OnceLock<ProcessLocks> = OnceLock::new();
    LOCKS.get_or_init(|| ProcessLocks {
        busy: Mutex::new(HashSet::new()),
        freed: Condvar::new(),
    })
}

/// Held for the whole read-merge-write of one file: the in-process half
/// serializes this process's writers, the file lock the other Cognia
/// processes on the machine (the desktop, a headless Host, the CLI). Fields
/// drop in order, so the file lock goes before the in-process slot.
struct SettingsLocks {
    _file: File,
    _process: ProcessGuard,
}

impl SettingsLocks {
    fn acquire(path: &Path, lock_dir: &Path) -> Result<Self, String> {
        let process = ProcessGuard::acquire(lock_key(path));
        // On failure `process` drops here and frees the slot.
        let file = lock_file(&process.key, lock_dir, FILE_LOCK_WAIT)?;
        Ok(SettingsLocks {
            _file: file,
            _process: process,
        })
    }
}

/// This process's claim on one file, released on drop.
struct ProcessGuard {
    key: PathBuf,
}

impl ProcessGuard {
    fn acquire(key: PathBuf) -> Self {
        let locks = process_locks();
        let mut busy = locks.busy.lock().unwrap_or_else(PoisonError::into_inner);
        while busy.contains(&key) {
            busy = locks
                .freed
                .wait(busy)
                .unwrap_or_else(PoisonError::into_inner);
        }
        busy.insert(key.clone());
        ProcessGuard { key }
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        release_process_lock(&self.key);
    }
}

fn release_process_lock(key: &Path) {
    let locks = process_locks();
    locks
        .busy
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(key);
    locks.freed.notify_all();
}

fn lock_file(key: &Path, lock_dir: &Path, wait: Duration) -> Result<File, String> {
    std::fs::create_dir_all(lock_dir)
        .map_err(|e| format!("create {}: {}", lock_dir.display(), e))?;
    let name = format!(
        "claude-settings-{:016x}.lock",
        fnv1a(key.as_os_str().as_encoded_bytes())
    );
    let lock_path = lock_dir.join(name);
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("open {}: {}", lock_path.display(), e))?;
    // Polling rather than blocking: a lock another thread of this process just
    // released can still read as held while a child it forked has not exec'd
    // yet, and a stuck holder must end in an error, not a hang.
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(FILE_LOCK_POLL)
            }
            Err(TryLockError::WouldBlock) => {
                return Err(format!(
                    "{SETTINGS_BUSY_TAG}: another Cognia process is still writing {}",
                    key.display()
                ))
            }
            Err(TryLockError::Error(e)) => {
                return Err(format!("lock {}: {}", lock_path.display(), e))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{Arc, Barrier};

    struct Fixture {
        _root: tempfile::TempDir,
        path: PathBuf,
        locks: PathBuf,
    }

    fn fixture(initial: Option<Value>) -> Fixture {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join(".claude");
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("settings.json");
        if let Some(initial) = initial {
            std::fs::write(&path, serde_json::to_string_pretty(&initial).unwrap()).unwrap();
        }
        let locks = root.path().join("locks");
        Fixture {
            _root: root,
            path,
            locks,
        }
    }

    fn read_back(path: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn event(name: &str, expected: Option<Value>, value: Option<Value>) -> SettingsFieldPatch {
        SettingsFieldPatch {
            field: SettingsField::HookEvent { event: name.into() },
            expected,
            value,
        }
    }

    fn builtin(id: &str, expected: Option<Value>, value: Option<Value>) -> SettingsFieldPatch {
        SettingsFieldPatch {
            field: SettingsField::BuiltinHookOverride { id: id.into() },
            expected,
            value,
        }
    }

    fn group(command: &str) -> Value {
        json!([{ "matcher": "Bash", "hooks": [{ "type": "command", "command": command }] }])
    }

    #[test]
    fn a_patch_changes_only_its_fields_and_keeps_everything_else() {
        let f = fixture(Some(json!({
            "model": "sonnet",
            "permissions": { "ask": ["Bash"] },
            "unknownKey": { "nested": 1 },
            "hooks": { "Stop": group("stop.sh") },
        })));
        let out = patch_settings_at(
            &f.path,
            &[event("PreToolUse", None, Some(group("guard.sh")))],
            true,
            &f.locks,
        )
        .expect("patch");
        let back = read_back(&f.path);
        assert_eq!(back["model"], json!("sonnet"));
        assert_eq!(back["permissions"], json!({ "ask": ["Bash"] }));
        assert_eq!(back["unknownKey"], json!({ "nested": 1 }));
        assert_eq!(back["hooks"]["Stop"], group("stop.sh"));
        assert_eq!(back["hooks"]["PreToolUse"], group("guard.sh"));
        assert!(out.backup_path.is_some(), "an existing file is backed up");
        assert_eq!(
            out.settings.hooks.as_ref().unwrap()["PreToolUse"],
            group("guard.sh")
        );
    }

    #[test]
    fn two_writers_from_one_snapshot_merge_when_their_fields_differ() {
        // The hooks editor and the built-in toggles read the same file, then
        // each saves its own field: neither loses the other's change.
        let f = fixture(Some(json!({ "hooks": {} })));
        patch_settings_at(
            &f.path,
            &[event("PreToolUse", None, Some(group("guard.sh")))],
            true,
            &f.locks,
        )
        .expect("editor save");
        patch_settings_at(
            &f.path,
            &[builtin("pii-safety-guard", None, Some(json!(false)))],
            true,
            &f.locks,
        )
        .expect("toggle save");
        let back = read_back(&f.path);
        assert_eq!(back["hooks"]["PreToolUse"], group("guard.sh"));
        assert_eq!(
            back["builtinHookOverrides"]["pii-safety-guard"],
            json!(false)
        );
    }

    #[test]
    fn a_field_changed_since_it_was_read_is_refused_and_nothing_is_written() {
        let f = fixture(Some(json!({ "hooks": { "Stop": group("theirs.sh") } })));
        let before = std::fs::read_to_string(&f.path).unwrap();
        let err = patch_settings_at(
            &f.path,
            &[
                event("PreToolUse", None, Some(group("guard.sh"))),
                // This caller read Stop before someone else changed it.
                event("Stop", Some(group("mine.sh")), None),
            ],
            true,
            &f.locks,
        )
        .expect_err("conflict");
        assert!(err.starts_with(SETTINGS_CONFLICT_TAG), "{err}");
        assert!(err.contains("hooks.Stop"), "{err}");
        assert_eq!(std::fs::read_to_string(&f.path).unwrap(), before);
    }

    #[test]
    fn removing_the_last_entry_drops_the_block_and_an_empty_list_removes_an_event() {
        let f = fixture(Some(json!({
            "hooks": { "Stop": group("stop.sh") },
            "builtinHookOverrides": { "command-auth-gate": true },
        })));
        patch_settings_at(
            &f.path,
            &[
                event("Stop", Some(group("stop.sh")), Some(json!([]))),
                builtin("command-auth-gate", Some(json!(true)), None),
            ],
            true,
            &f.locks,
        )
        .expect("patch");
        let back = read_back(&f.path);
        assert!(back.get("hooks").is_none(), "{back}");
        assert!(back.get("builtinHookOverrides").is_none(), "{back}");
    }

    #[test]
    fn a_file_that_cannot_be_read_as_settings_is_never_written() {
        for (raw, needle) in [
            ("{ not json", "parse"),
            ("[]", "not a JSON object"),
            (r#"{ "hooks": [] }"#, "hooks in"),
            (r#"{ "model": 5 }"#, "parse"),
        ] {
            let f = fixture(None);
            std::fs::write(&f.path, raw).unwrap();
            let err = patch_settings_at(
                &f.path,
                &[event("Stop", None, Some(group("x.sh")))],
                true,
                &f.locks,
            )
            .expect_err(raw);
            assert!(err.contains(needle), "{raw}: {err}");
            assert_eq!(std::fs::read_to_string(&f.path).unwrap(), raw);
        }
    }

    #[test]
    fn malformed_patches_are_refused_before_the_file_is_touched() {
        let f = fixture(None);
        let cases = [
            vec![],
            vec![event(" ", None, Some(group("x.sh")))],
            vec![event("Stop", None, Some(json!({ "not": "a list" })))],
            vec![builtin("pii-safety-guard", None, Some(json!("off")))],
            vec![
                event("Stop", None, Some(group("a.sh"))),
                event("Stop", None, Some(group("b.sh"))),
            ],
        ];
        for patches in cases {
            assert!(patch_settings_at(&f.path, &patches, true, &f.locks).is_err());
        }
        assert!(!f.path.exists());
    }

    #[test]
    fn a_new_project_file_is_created_but_a_missing_user_directory_is_not() {
        let root = tempfile::tempdir().unwrap();
        let locks = root.path().join("locks");
        let project = root
            .path()
            .join("repo")
            .join(".claude")
            .join("settings.json");
        patch_settings_at(
            &project,
            &[event("Stop", None, Some(group("x.sh")))],
            false,
            &locks,
        )
        .expect("project scope creates .claude/");
        assert_eq!(read_back(&project)["hooks"]["Stop"], group("x.sh"));

        let user = root
            .path()
            .join("home")
            .join(".claude")
            .join("settings.json");
        let err = patch_settings_at(
            &user,
            &[event("Stop", None, Some(group("x.sh")))],
            true,
            &locks,
        )
        .expect_err("user scope needs Claude Code installed");
        assert!(err.contains("not installed"), "{err}");
        assert!(!user.exists());
    }

    #[test]
    fn concurrent_patches_of_different_fields_all_land() {
        let f = fixture(Some(json!({})));
        let path = Arc::new(f.path.clone());
        let locks = Arc::new(f.locks.clone());
        let start = Arc::new(Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|i| {
                let (path, locks, start) = (path.clone(), locks.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    patch_settings_at(
                        &path,
                        &[builtin(&format!("guard-{i}"), None, Some(json!(true)))],
                        true,
                        &locks,
                    )
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap().expect("each disjoint patch lands");
        }
        let back = read_back(&f.path);
        for i in 0..4 {
            assert_eq!(
                back["builtinHookOverrides"][format!("guard-{i}")],
                json!(true)
            );
        }
    }

    #[test]
    fn concurrent_patches_of_one_field_from_one_snapshot_let_exactly_one_win() {
        let f = fixture(Some(json!({})));
        let path = Arc::new(f.path.clone());
        let locks = Arc::new(f.locks.clone());
        let start = Arc::new(Barrier::new(2));
        let handles: Vec<_> = ["a.sh", "b.sh"]
            .into_iter()
            .map(|command| {
                let (path, locks, start) = (path.clone(), locks.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    patch_settings_at(
                        &path,
                        &[event("Stop", None, Some(group(command)))],
                        true,
                        &locks,
                    )
                    .map(|_| command)
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let winners: Vec<_> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
        assert_eq!(winners.len(), 1, "{results:?}");
        let loser = results.iter().find_map(|r| r.as_ref().err()).unwrap();
        assert!(loser.starts_with(SETTINGS_CONFLICT_TAG), "{loser}");
        assert_eq!(read_back(&f.path)["hooks"]["Stop"], group(winners[0]));
    }

    #[test]
    fn a_lock_held_by_another_open_file_makes_the_writer_wait_then_give_up() {
        let f = fixture(Some(json!({})));
        let key = lock_key(&f.path);
        // Holding the lock through a second descriptor stands in for another
        // process.
        let wait = Duration::from_millis(150);
        let other = lock_file(&key, &f.locks, wait).expect("first holder");
        let started = Instant::now();
        let err = lock_file(&key, &f.locks, wait).expect_err("second holder waits, then gives up");
        assert!(err.starts_with(SETTINGS_BUSY_TAG), "{err}");
        assert!(started.elapsed() >= wait);
        drop(other);
        lock_file(&key, &f.locks, wait).expect("free once the holder closes it");
    }

    #[test]
    fn both_spellings_of_one_folder_share_a_lock() {
        let f = fixture(Some(json!({})));
        let dir = f.path.parent().unwrap();
        let dotted = dir.join(".").join("settings.json");
        assert_eq!(lock_key(&f.path), lock_key(&dotted));
    }

    #[test]
    fn patches_deserialize_from_the_renderer_shape() {
        let patches: Vec<SettingsFieldPatch> = serde_json::from_value(json!([
            { "field": { "kind": "hookEvent", "event": "Stop" }, "expected": null, "value": [] },
            { "field": { "kind": "builtinHookOverride", "id": "pii-safety-guard" }, "value": false },
        ]))
        .unwrap();
        assert_eq!(
            patches[0].field,
            SettingsField::HookEvent {
                event: "Stop".into()
            }
        );
        assert_eq!(patches[0].expected, None);
        assert_eq!(patches[1].value, Some(json!(false)));
        let scope: SettingsScope = serde_json::from_value(json!("local")).unwrap();
        assert_eq!(scope, SettingsScope::Local);
    }

    #[test]
    fn the_scope_resolves_to_its_file_and_project_scopes_need_a_folder() {
        let (path, must_exist) = settings_path(SettingsScope::Local, Some("/repo")).unwrap();
        assert_eq!(path, PathBuf::from("/repo/.claude/settings.local.json"));
        assert!(!must_exist);
        let (path, _) = settings_path(SettingsScope::Project, Some("/repo")).unwrap();
        assert_eq!(path, PathBuf::from("/repo/.claude/settings.json"));
        assert!(settings_path(SettingsScope::Project, Some("  ")).is_err());
        assert!(settings_path(SettingsScope::Local, None).is_err());
    }
}
