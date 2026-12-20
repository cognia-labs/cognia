// Read-only discovery of the OpenCode CLI's legacy auth.json.
//
// Location: $XDG_DATA_HOME/opencode/auth.json, defaulting to
// ~/.local/share/opencode/auth.json on every platform. The historical
// Windows location is a fallback only when the default file is absent.
// Current V2 accounts are discovered through the service API instead.
//
// Override via the `OPENCODE_AUTH_PATH` env var (useful for testing and for
// users who symlink their auth.json into an alt location).
//
// Schema is open-ended on the upstream side — every provider entry is a free
// map under its provider id. We surface only the whitelisted set
// (`anthropic` / `openai` / `opencode` / `opencode-go` / `opencode-zen`) and
// return the verbatim JSON payload so the UI can render either an apiKey
// badge or an OAuth-token badge depending on the shape. Managed-plan entries
// look like `{"type":"api","key":"sk-..."}`.

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use super::is_whitelisted_sub_provider;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredOpencodeAuth {
    /// Resolved path that was read (or the path we *would* have read if it
    /// existed — useful for UI hints like "Drop your OpenCode auth.json into
    /// ~/.local/share/opencode/").
    pub auth_json_path: String,
    /// One row per whitelisted sub-provider that was actually present in
    /// auth.json. Empty when no whitelisted entries were found.
    pub entries: Vec<DiscoveredOpencodeEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredOpencodeEntry {
    /// Whitelist value: "anthropic" | "openai" | "opencode" | "opencode-go"
    /// | "opencode-zen".
    pub sub_provider: String,
    /// Variant of the entry: "api-key" when the row carries a literal API key
    /// field (`apiKey`/`api_key`/`key`, or `type: "api"` — the shape the
    /// managed Zen/Go plans use), "oauth" when it carries `type: "oauth"`,
    /// "unknown" otherwise.
    pub kind: String,
    /// Verbatim JSON object for this sub-provider as a string. The renderer
    /// inspects it to decide how to display the row (badges, redaction).
    pub payload_json: String,
}

/// Resolve legacy auth.json: explicit override, XDG_DATA_HOME, then the default.
///
/// On Windows, the historical local-data path is a fallback when the
/// default file is absent. Explicit overrides and XDG_DATA_HOME remain
/// authoritative even if their file does not exist.
pub fn opencode_auth_file_path() -> Option<PathBuf> {
    let legacy = if cfg!(target_os = "windows") {
        dirs::data_local_dir().map(|d| d.join("opencode").join("auth.json"))
    } else {
        None
    };
    resolve_auth_path(
        std::env::var("OPENCODE_AUTH_PATH").ok(),
        std::env::var("XDG_DATA_HOME").ok(),
        dirs::home_dir(),
        legacy,
    )
}

/// Explicit locations remain authoritative even when absent: falling back
/// would silently import another installation's stale credentials.
fn resolve_auth_path(
    explicit: Option<String>,
    data_home: Option<String>,
    home: Option<PathBuf>,
    legacy: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(path) = explicit.filter(|value| !value.trim().is_empty()) {
        return Some(PathBuf::from(path.trim()));
    }
    if let Some(path) = data_home.filter(|value| !value.trim().is_empty()) {
        return Some(
            PathBuf::from(path.trim())
                .join("opencode")
                .join("auth.json"),
        );
    }
    let xdg = home.map(|h| {
        h.join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json")
    });
    match xdg {
        Some(path) if path.is_file() => Some(path),
        default => legacy.filter(|path| path.is_file()).or(default),
    }
}

/// Resolve OpenCode V2's SQLite database (`opencode.db`), honoring
/// `OPENCODE_DB` (skipping `:memory:`), `XDG_DATA_HOME`, `~/.local/share/opencode`,
/// and the Windows platform data fallback.
pub fn opencode_db_file_path() -> Option<PathBuf> {
    let legacy = if cfg!(target_os = "windows") {
        dirs::data_local_dir().map(|d| d.join("opencode").join("opencode.db"))
    } else {
        None
    };
    resolve_db_path(
        std::env::var("OPENCODE_DB").ok(),
        std::env::var("XDG_DATA_HOME").ok(),
        dirs::home_dir(),
        legacy,
    )
}

fn resolve_db_path(
    explicit_db: Option<String>,
    data_home: Option<String>,
    home: Option<PathBuf>,
    legacy: Option<PathBuf>,
) -> Option<PathBuf> {
    let xdg_dir = data_home
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(s).join("opencode"))
        .or_else(|| {
            home.as_ref()
                .map(|h| h.join(".local").join("share").join("opencode"))
        });
    if let Some(raw) = explicit_db
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ":memory:")
    {
        let path = PathBuf::from(raw);
        if path.is_absolute() {
            return Some(path);
        }
        return xdg_dir.map(|dir| dir.join(path));
    }
    let primary = xdg_dir.map(|dir| dir.join("opencode.db"));
    match primary {
        Some(path) if path.is_file() => Some(path),
        default => legacy.filter(|p| p.is_file()).or(default),
    }
}

/// Read whitelisted active/latest provider credentials from OpenCode V2's
/// `credential` table in `opencode.db` (read-only). Returns empty when the
/// database or table does not exist.
pub fn discover_opencode_v2_db_entries(db_path: &Path) -> Vec<DiscoveredOpencodeEntry> {
    if !db_path.is_file() {
        return Vec::new();
    }
    let Ok(conn) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return Vec::new();
    };
    let _ = conn.busy_timeout(std::time::Duration::from_secs(2));
    let has_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map(|v| v != 0)
        .unwrap_or(false);
    if !has_table {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare(
        "SELECT integration_id, value FROM credential ORDER BY active DESC, time_updated DESC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();
    for row in rows.flatten() {
        let (integration_id, value_raw) = row;
        if !is_whitelisted_sub_provider(&integration_id) || !seen.insert(integration_id.clone()) {
            continue;
        }
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(&value_raw) else {
            continue;
        };
        let payload_json = serde_json::to_string(&payload).unwrap_or(value_raw);
        let kind = classify_entry(&payload);
        entries.push(DiscoveredOpencodeEntry {
            sub_provider: integration_id,
            kind,
            payload_json,
        });
    }
    entries.sort_by_key(|e| whitelist_rank(&e.sub_provider));
    entries
}

/// Read OpenCode credentials, checking OpenCode V2's SQLite `credential` table
/// first (when `OPENCODE_AUTH_PATH` is not explicitly pinned) and merging any
/// additional whitelisted entries from legacy `auth.json`. Returns
/// `DiscoveredOpencodeAuth { entries: [] }` when neither source has whitelisted
/// entries, or `Ok(None)` only when no path is resolvable.
pub fn discover_opencode_auth() -> Result<Option<DiscoveredOpencodeAuth>, String> {
    let explicit_auth = std::env::var("OPENCODE_AUTH_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let path = match opencode_auth_file_path() {
        Some(p) => p,
        None => return Ok(None),
    };
    let mut source_path_str = path.to_string_lossy().into_owned();
    let mut entries = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if explicit_auth.is_none() {
        if let Some(db_path) = opencode_db_file_path().filter(|p| p.is_file()) {
            let db_entries = discover_opencode_v2_db_entries(&db_path);
            if !db_entries.is_empty() {
                source_path_str = db_path.to_string_lossy().into_owned();
                for entry in db_entries {
                    seen.insert(entry.sub_provider.clone());
                    entries.push(entry);
                }
            }
        }
    }

    if !path.is_file() {
        return Ok(Some(DiscoveredOpencodeAuth {
            auth_json_path: source_path_str,
            entries,
        }));
    }

    let raw =
        std::fs::read_to_string(&path).map_err(|e| format!("read {}: {}", path.display(), e))?;
    if raw.trim().is_empty() {
        return Ok(Some(DiscoveredOpencodeAuth {
            auth_json_path: source_path_str,
            entries,
        }));
    }

    // OpenCode auth.json is a flat object: { "<provider>": { ... }, ... }.
    let root: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("parse {}: {}", path.display(), e))?;
    let map = match root {
        serde_json::Value::Object(map) => map,
        other => {
            return Err(format!(
                "expected auth.json root to be an object, got {}",
                kind_name(&other)
            ));
        }
    };

    for (sub_provider, payload) in map {
        if !is_whitelisted_sub_provider(&sub_provider) || seen.contains(&sub_provider) {
            continue;
        }
        let payload_json = serde_json::to_string(&payload).unwrap_or_default();
        let kind = classify_entry(&payload);
        entries.push(DiscoveredOpencodeEntry {
            sub_provider,
            kind,
            payload_json,
        });
    }
    // Stable ordering: anthropic, openai, opencode, opencode-go, opencode-zen.
    entries.sort_by_key(|e| whitelist_rank(&e.sub_provider));

    Ok(Some(DiscoveredOpencodeAuth {
        auth_json_path: source_path_str,
        entries,
    }))
}

fn classify_entry(payload: &serde_json::Value) -> String {
    let obj = match payload.as_object() {
        Some(o) => o,
        None => return "unknown".into(),
    };
    if let Some(serde_json::Value::String(t)) = obj.get("type") {
        if t == "oauth" {
            return "oauth".into();
        }
        // Managed Zen/Go plan entries: {"type":"api","key":"sk-..."}.
        if t == "api" {
            return "api-key".into();
        }
    }
    if obj.contains_key("apiKey") || obj.contains_key("api_key") || obj.contains_key("key") {
        return "api-key".into();
    }
    if obj.contains_key("access") || obj.contains_key("accessToken") {
        return "oauth".into();
    }
    "unknown".into()
}

fn whitelist_rank(name: &str) -> u8 {
    match name {
        "anthropic" => 0,
        "openai" => 1,
        "opencode" => 2,
        "opencode-go" => 3,
        "opencode-zen" => 4,
        _ => u8::MAX,
    }
}

fn kind_name(v: &serde_json::Value) -> &'static str {
    match v {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "bool",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::sync::{Mutex, MutexGuard};

    static OPENCODE_AUTH_ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn resolves_explicit_and_xdg_paths_without_falling_back_to_stale_credentials() {
        let home = Some(PathBuf::from("/home/test"));
        assert_eq!(
            resolve_auth_path(
                Some(" /override/auth.json ".into()),
                Some("/data".into()),
                home.clone(),
                None
            ),
            Some(PathBuf::from("/override/auth.json"))
        );
        assert_eq!(
            resolve_auth_path(
                None,
                Some("/data".into()),
                home.clone(),
                Some(PathBuf::from("/legacy/auth.json"))
            ),
            Some(PathBuf::from("/data/opencode/auth.json"))
        );
        assert_eq!(
            resolve_auth_path(Some(" ".into()), Some(" ".into()), home, None),
            Some(PathBuf::from("/home/test/.local/share/opencode/auth.json"))
        );
        assert_eq!(
            resolve_auth_path(None, Some("/data".into()), None, None),
            Some(PathBuf::from("/data/opencode/auth.json"))
        );
    }

    #[test]
    fn falls_back_to_existing_windows_legacy_file_only_when_default_is_absent() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let legacy = temp.path().join("legacy.json");
        fs::write(&legacy, "{}").unwrap();
        assert_eq!(
            resolve_auth_path(None, None, Some(home.clone()), Some(legacy.clone())),
            Some(legacy)
        );
        let primary = home.join(".local/share/opencode/auth.json");
        fs::create_dir_all(primary.parent().unwrap()).unwrap();
        fs::write(&primary, "{}").unwrap();
        assert_eq!(
            resolve_auth_path(
                None,
                None,
                Some(home),
                Some(temp.path().join("legacy.json"))
            ),
            Some(primary)
        );
    }

    struct AuthPathRestore {
        prev: Option<String>,
    }

    impl AuthPathRestore {
        fn set(path: &Path) -> Self {
            let prev = std::env::var("OPENCODE_AUTH_PATH").ok();
            std::env::set_var("OPENCODE_AUTH_PATH", path);
            Self { prev }
        }
    }

    impl Drop for AuthPathRestore {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("OPENCODE_AUTH_PATH", v),
                None => std::env::remove_var("OPENCODE_AUTH_PATH"),
            }
        }
    }

    fn auth_env_lock() -> MutexGuard<'static, ()> {
        OPENCODE_AUTH_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn with_auth_path<F: FnOnce()>(path: &Path, f: F) {
        let _lock = auth_env_lock();
        let _restore = AuthPathRestore::set(path);
        f();
    }

    /// Set `OPENCODE_AUTH_PATH` to a temp file, run the closure, restore env.
    fn with_auth_file<F: FnOnce(&std::path::Path)>(contents: &str, f: F) {
        let tmp = tempfile::tempdir().unwrap();
        let auth = tmp.path().join("auth.json");
        fs::write(&auth, contents).unwrap();
        with_auth_path(&auth, || f(&auth));
    }

    #[test]
    fn whitelist_filter_drops_non_whitelisted() {
        with_auth_file(
            r#"{
                "anthropic":  {"apiKey": "sk-ant-1"},
                "openai":     {"apiKey": "sk-1"},
                "opencode":   {"type": "api", "key": "sk-zen-1"},
                "opencode-go": {"type": "api", "key": "sk-go-1"},
                "opencode-zen": {"type": "oauth", "access": "ozk", "refresh": "rt"},
                "github-copilot": {"type": "oauth", "access": "gho", "refresh": "gho"},
                "google":     {"apiKey": "g-1"},
                "groq":       {"apiKey": "g-2"}
            }"#,
            |_| {
                let got = discover_opencode_auth().unwrap().unwrap();
                let names: Vec<_> = got
                    .entries
                    .iter()
                    .map(|e| e.sub_provider.as_str())
                    .collect();
                assert_eq!(
                    names,
                    vec![
                        "anthropic",
                        "openai",
                        "opencode",
                        "opencode-go",
                        "opencode-zen"
                    ]
                );
            },
        );
    }

    #[test]
    fn classify_managed_plan_type_api_as_api_key() {
        // Real shape written by the opencode CLI for the Go plan
        // (verified against a live install 2026-06-07).
        with_auth_file(
            r#"{"opencode-go": {"type": "api", "key": "sk-go-secret"}}"#,
            |_| {
                let got = discover_opencode_auth().unwrap().unwrap();
                assert_eq!(got.entries.len(), 1);
                assert_eq!(got.entries[0].sub_provider, "opencode-go");
                assert_eq!(got.entries[0].kind, "api-key");
                assert!(got.entries[0].payload_json.contains("sk-go-secret"));
            },
        );
    }

    #[test]
    fn classify_bare_key_field_as_api_key() {
        with_auth_file(r#"{"opencode": {"key": "sk-zen-x"}}"#, |_| {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert_eq!(got.entries[0].kind, "api-key");
        });
    }

    #[test]
    fn classify_api_key() {
        with_auth_file(r#"{"anthropic": {"apiKey": "sk-ant-test"}}"#, |_| {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert_eq!(got.entries.len(), 1);
            assert_eq!(got.entries[0].kind, "api-key");
            assert!(got.entries[0].payload_json.contains("sk-ant-test"));
        });
    }

    #[test]
    fn classify_oauth_via_type_field() {
        with_auth_file(
            r#"{"opencode-zen": {"type": "oauth", "access": "ozk", "refresh": "rt"}}"#,
            |_| {
                let got = discover_opencode_auth().unwrap().unwrap();
                assert_eq!(got.entries[0].kind, "oauth");
            },
        );
    }

    #[test]
    fn classify_oauth_via_access_field() {
        with_auth_file(r#"{"openai": {"access": "tok", "refresh": "rt"}}"#, |_| {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert_eq!(got.entries[0].kind, "oauth");
        });
    }

    #[test]
    fn classify_unknown_when_no_recognised_field() {
        with_auth_file(r#"{"anthropic": {"unrelated": "value"}}"#, |_| {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert_eq!(got.entries[0].kind, "unknown");
        });
    }

    #[test]
    fn empty_file_returns_empty_entries() {
        with_auth_file("", |path| {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert!(got.entries.is_empty());
            assert_eq!(got.auth_json_path, path.to_string_lossy());
        });
    }

    #[test]
    fn missing_file_returns_empty_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("nonexistent.json");
        with_auth_path(&path, || {
            let got = discover_opencode_auth().unwrap().unwrap();
            assert!(got.entries.is_empty());
        });
    }

    #[test]
    fn malformed_json_surfaces_parse_error() {
        with_auth_file("{not json", |_| {
            assert!(discover_opencode_auth().is_err());
        });
    }

    #[test]
    fn non_object_root_surfaces_error() {
        with_auth_file(r#"["unexpected", "array"]"#, |_| {
            assert!(discover_opencode_auth().is_err());
        });
    }

    #[test]
    fn entries_are_deterministically_ordered() {
        // Even when auth.json lists them in shuffled order, we always emit
        // anthropic → openai → opencode → opencode-go → opencode-zen.
        with_auth_file(
            r#"{
                "opencode-zen": {"type": "oauth", "access": "x"},
                "opencode-go":  {"type": "api", "key": "x"},
                "openai":       {"apiKey": "x"},
                "opencode":     {"type": "api", "key": "x"},
                "anthropic":    {"apiKey": "x"}
            }"#,
            |_| {
                let got = discover_opencode_auth().unwrap().unwrap();
                let order: Vec<_> = got
                    .entries
                    .iter()
                    .map(|e| e.sub_provider.as_str())
                    .collect();
                assert_eq!(
                    order,
                    vec![
                        "anthropic",
                        "openai",
                        "opencode",
                        "opencode-go",
                        "opencode-zen"
                    ]
                );
            },
        );
    }

    #[test]
    fn discovers_whitelisted_credentials_from_v2_opencode_db() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("opencode.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE credential (
                id TEXT PRIMARY KEY,
                integration_id TEXT NOT NULL,
                label TEXT,
                value TEXT NOT NULL,
                connector_id TEXT,
                method_id TEXT,
                active INTEGER NOT NULL DEFAULT 0,
                time_created INTEGER NOT NULL DEFAULT 0,
                time_updated INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO credential VALUES ('c1', 'opencode-go', 'Go', '{\"type\":\"api\",\"key\":\"oc_sk_go\"}', NULL, 'key', 1, 1, 10);
            INSERT INTO credential VALUES ('c2', 'anthropic', 'Old', '{\"type\":\"api\",\"key\":\"old\"}', NULL, 'key', 0, 1, 5);
            INSERT INTO credential VALUES ('c3', 'anthropic', 'Active', '{\"type\":\"oauth\",\"access\":\"tok\"}', NULL, 'oauth', 1, 2, 20);
            INSERT INTO credential VALUES ('c4', 'groq', 'Ignored', '{\"type\":\"api\",\"key\":\"g\"}', NULL, 'key', 1, 1, 10);
            ",
        )
        .unwrap();
        drop(conn);

        let entries = discover_opencode_v2_db_entries(&db_path);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].sub_provider, "anthropic");
        assert_eq!(entries[0].kind, "oauth");
        assert!(entries[0].payload_json.contains("tok"));
        assert_eq!(entries[1].sub_provider, "opencode-go");
        assert_eq!(entries[1].kind, "api-key");
        assert!(entries[1].payload_json.contains("oc_sk_go"));
    }
}
