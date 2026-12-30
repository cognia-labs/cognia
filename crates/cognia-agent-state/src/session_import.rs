//! OpenCode session-history reader.
//!
//! Reads OpenCode's local SQLite store (`~/.local/share/opencode/opencode.db`)
//! read-only and returns sessions normalized to the shape the TS `opencode`
//! session-import adapter expects (see
//! `lib/session-import/adapters/opencode-db.ts`). Desktop-only; the frontend
//! calls this through `readOpencodeSessions`.
//!
//! The upstream schema (session / message / part tables, with a polymorphic
//! `data` JSON column) has shifted across OpenCode versions, so the reader is
//! deliberately schema-tolerant: it reads every column of each table, folds any
//! `data` JSON blob into the row map, and looks up fields under several possible
//! key spellings (`sessionID` / `session_id`, `messageID` / `message_id`).

use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionHistoryFsOperation {
    ReadText,
    ReadBlobBase64,
    ReadDir,
    Stat,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryDirEntry {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_file: Option<bool>,
}

fn history_dir_entry(
    name: std::ffi::OsString,
    kind: Option<std::fs::FileType>,
) -> Option<SessionHistoryDirEntry> {
    Some(SessionHistoryDirEntry {
        name: name.into_string().ok()?,
        is_file: kind
            .filter(|kind| !kind.is_symlink())
            .map(|kind| kind.is_file()),
    })
}

#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SessionHistoryFsResult {
    Text {
        content: String,
    },
    Blob {
        base64: String,
    },
    Directory {
        entries: Vec<SessionHistoryDirEntry>,
    },
    Stat {
        exists: bool,
        size: u64,
        #[serde(rename = "isFile")]
        is_file: bool,
    },
}

const MAX_HISTORY_BLOB_BYTES: u64 = 32 * 1024 * 1024;
/// Upper bound on text history payloads returned over IPC (plain or decompressed)
/// to avoid unbounded allocation on corrupted or huge files.
const MAX_HISTORY_TEXT_BYTES: u64 = 64 * 1024 * 1024;

fn is_compressed_jsonl(path: &Path) -> bool {
    path.file_name()
        .and_then(|value| value.to_str())
        .is_some_and(|name| name.to_ascii_lowercase().ends_with(".jsonl.zst"))
}

fn read_bounded_utf8<R: std::io::Read>(reader: R, max_bytes: u64) -> Result<String, String> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    reader
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read history text: {error}"))?;
    if (bytes.len() as u64) > max_bytes {
        return Err(format!(
            "history text exceeds maximum allowed size ({} MiB)",
            max_bytes / (1024 * 1024)
        ));
    }
    String::from_utf8(bytes).map_err(|error| format!("history text is not valid utf-8: {error}"))
}

fn is_sha256_blob_filename(path: &Path) -> bool {
    let parent_ok = path
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        == Some("blobs");
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    parent_ok && name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Choose the lexical vendor history root before filesystem work. Both roots
/// and path must be absolute; roots are supplied by native code, never IPC.
fn confined_history_path(path: &Path, roots: &[PathBuf]) -> Result<Option<PathBuf>, String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("history path must be absolute and contain no parent traversal".into());
    }
    let root = roots
        .iter()
        .filter(|root| root.is_absolute() && path.starts_with(root))
        .max_by_key(|root| root.components().count())
        .ok_or_else(|| "path is outside the native session-history roots".to_string())?;
    let canonical_root = match root.canonicalize() {
        Ok(root) => root,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("resolve history root: {error}")),
    };
    let mut existing = path;
    loop {
        match existing.canonicalize() {
            Ok(canonical) => {
                if !canonical.starts_with(&canonical_root) {
                    return Err("history path escapes its native root through a symlink".into());
                }
                return Ok((existing == path).then_some(canonical));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                existing = existing
                    .parent()
                    .ok_or_else(|| "history path has no existing ancestor".to_string())?;
            }
            Err(error) => return Err(format!("resolve history path: {error}")),
        }
    }
}

/// Narrow directory-existence check for native resume working directories.
///
/// Unlike `session_history_fs` (which confines reads strictly to agent history
/// directories like `~/.codex/sessions`), a resumed session's `cwd` is an
/// ordinary project checkout. This helper only checks whether an absolute path
/// without parent traversal exists as a directory — it never reads files, lists
/// entries, or grants any read/write scope.
pub fn check_resume_cwd_exists(path: &Path) -> Result<bool, String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("working directory must be absolute and contain no parent traversal".into());
    }
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("stat working directory: {error}")),
    }
}

/// Read-only filesystem surface for history adapters. Unlike global plugin-fs
/// scope grants, this does not authorize writes or unrelated credential trees.
pub fn session_history_fs(
    operation: SessionHistoryFsOperation,
    path: &Path,
    trusted_roots: &[PathBuf],
) -> Result<SessionHistoryFsResult, String> {
    let resolved = confined_history_path(path, trusted_roots)?;
    if matches!(operation, SessionHistoryFsOperation::Stat) && resolved.is_none() {
        return Ok(SessionHistoryFsResult::Stat {
            exists: false,
            size: 0,
            is_file: false,
        });
    }
    let resolved = resolved.ok_or_else(|| "history path does not exist".to_string())?;
    match operation {
        SessionHistoryFsOperation::ReadText => {
            let compressed_jsonl = is_compressed_jsonl(path);
            let extension = path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default();
            if !compressed_jsonl
                && !["json", "jsonl", "md"]
                    .iter()
                    .any(|allowed| extension.eq_ignore_ascii_case(allowed))
            {
                return Err("unsupported history text extension".into());
            }
            let metadata = std::fs::metadata(&resolved)
                .map_err(|error| format!("stat history text: {error}"))?;
            if !metadata.is_file() {
                return Err("history text must be a regular file".into());
            }
            if !compressed_jsonl && metadata.len() > MAX_HISTORY_TEXT_BYTES {
                return Err(format!(
                    "history text exceeds maximum allowed size ({} MiB)",
                    MAX_HISTORY_TEXT_BYTES / (1024 * 1024)
                ));
            }
            let file = std::fs::File::open(&resolved)
                .map_err(|error| format!("read history text: {error}"))?;
            let content = if compressed_jsonl {
                let decoder = zstd::stream::read::Decoder::new(file)
                    .map_err(|error| format!("decompress history text: {error}"))?;
                read_bounded_utf8(decoder, MAX_HISTORY_TEXT_BYTES)?
            } else {
                read_bounded_utf8(file, MAX_HISTORY_TEXT_BYTES)?
            };
            Ok(SessionHistoryFsResult::Text { content })
        }
        SessionHistoryFsOperation::ReadBlobBase64 => {
            if !is_sha256_blob_filename(path) {
                return Err("history blob must be a 64-hex sha256 digest under blobs/".into());
            }
            let metadata = std::fs::metadata(&resolved)
                .map_err(|error| format!("stat history blob: {error}"))?;
            if !metadata.is_file() {
                return Err("history blob must be a regular file".into());
            }
            if metadata.len() > MAX_HISTORY_BLOB_BYTES {
                return Err("history blob exceeds maximum allowed size".into());
            }
            std::fs::read(resolved)
                .map(|bytes| SessionHistoryFsResult::Blob {
                    base64: encode_base64(&bytes),
                })
                .map_err(|error| format!("read history blob: {error}"))
        }
        SessionHistoryFsOperation::ReadDir => {
            let mut entries = Vec::new();
            for entry in std::fs::read_dir(resolved)
                .map_err(|error| format!("read history directory: {error}"))?
            {
                // A listing that lost an entry reads as that session being gone.
                let entry = entry.map_err(|error| format!("read history directory: {error}"))?;
                if let Some(entry) = history_dir_entry(entry.file_name(), entry.file_type().ok()) {
                    entries.push(entry);
                }
            }
            Ok(SessionHistoryFsResult::Directory { entries })
        }
        SessionHistoryFsOperation::Stat => match std::fs::metadata(resolved) {
            Ok(metadata) => Ok(SessionHistoryFsResult::Stat {
                exists: true,
                size: metadata.len(),
                is_file: metadata.is_file(),
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(SessionHistoryFsResult::Stat {
                    exists: false,
                    size: 0,
                    is_file: false,
                })
            }
            Err(error) => Err(format!("stat history path: {error}")),
        },
    }
}

/// Candidate on-disk locations for `opencode.db`, most-specific first, with
/// duplicates removed (the platform data dir often *is* one of the others).
///
/// Order: `$XDG_DATA_HOME` → the XDG-style home path OpenCode currently uses
/// on every OS → the platform data dir (`%APPDATA%` on Windows,
/// `~/Library/Application Support` on macOS) → the historic Roaming probe.
fn candidate_db_paths_with_env(
    home: &str,
    opencode_db: Option<&str>,
    xdg_data_home: Option<&str>,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if !out.contains(&p) {
            out.push(p);
        }
    };
    let home_path = PathBuf::from(home);
    let default_data_dir = xdg_data_home
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|xdg| PathBuf::from(xdg).join("opencode"))
        .unwrap_or_else(|| home_path.join(".local").join("share").join("opencode"));
    if let Some(raw_db) = opencode_db.map(str::trim).filter(|s| !s.is_empty()) {
        if raw_db != ":memory:" {
            let db_path = PathBuf::from(raw_db);
            if db_path.is_absolute() {
                push(db_path);
            } else {
                push(default_data_dir.join(db_path));
            }
        }
    }
    if let Some(xdg) = xdg_data_home.map(str::trim).filter(|s| !s.is_empty()) {
        push(PathBuf::from(xdg).join("opencode").join("opencode.db"));
    }
    // OpenCode currently uses this XDG-style path on every observed platform,
    // including macOS. Keep it ahead of the generic platform data directory so
    // a stale fallback database cannot shadow the active store.
    push(
        home_path
            .join(".local")
            .join("share")
            .join("opencode")
            .join("opencode.db"),
    );
    // Platform data dir — this is what makes the Windows probe correct rather
    // than a guess: `dirs::data_dir()` resolves `%APPDATA%` from the real
    // environment instead of assuming `<home>\AppData\Roaming`.
    if let Some(data) = dirs::data_dir() {
        push(data.join("opencode").join("opencode.db"));
    }
    // Historic Roaming probe, kept for hosts where `dirs::data_dir()` is
    // unavailable. The opencode CLI (Bun) has been observed using the
    // XDG-style `~/.local/share/opencode/` even on Windows (see
    // subscription/opencode/discovery.rs).
    push(
        home_path
            .join("AppData")
            .join("Roaming")
            .join("opencode")
            .join("opencode.db"),
    );
    out
}

fn candidate_db_paths(home: &str) -> Vec<PathBuf> {
    candidate_db_paths_with_env(
        home,
        std::env::var("OPENCODE_DB").ok().as_deref(),
        std::env::var("XDG_DATA_HOME").ok().as_deref(),
    )
}

fn value_ref_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).to_string()),
        ValueRef::Blob(_) => Value::Null,
    }
}

fn first_str<'a>(map: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(Value::String(s)) = map.get(*k) {
            return Some(s.as_str());
        }
    }
    None
}

fn nested_num(map: &Map<String, Value>, obj: &str, key: &str, flat: &[&str]) -> i64 {
    if let Some(Value::Object(o)) = map.get(obj) {
        if let Some(v) = o.get(key).and_then(|v| v.as_i64()) {
            return v;
        }
    }
    for k in flat {
        if let Some(v) = map.get(*k).and_then(|v| v.as_i64()) {
            return v;
        }
    }
    0
}

/// Project an assistant message's `tokens` block into the normalized shape the
/// TS `OpencodeTokens` expects. Returns `None` when the turn carries no counts.
fn message_tokens(map: &Map<String, Value>) -> Option<Value> {
    let obj = map.get("tokens").and_then(|t| t.as_object())?;
    let cache = obj.get("cache").and_then(|c| c.as_object());
    let input = obj.get("input").and_then(|v| v.as_i64()).unwrap_or(0);
    let output = obj.get("output").and_then(|v| v.as_i64()).unwrap_or(0);
    // Reasoning tokens are billed as output-side usage; dropping them
    // undercounts thinking-heavy models (the live adapter counts them too).
    let reasoning = obj.get("reasoning").and_then(|v| v.as_i64()).unwrap_or(0);
    let cache_read = cache
        .and_then(|c| c.get("read"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let cache_write = cache
        .and_then(|c| c.get("write"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if input == 0 && output == 0 && reasoning == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    Some(json!({
        "input": input,
        "output": output,
        "reasoning": reasoning,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
    }))
}

fn extract_model_string(map: &Map<String, Value>) -> Option<String> {
    let format_obj = |obj: &Map<String, Value>| -> Option<String> {
        let id = obj
            .get("id")
            .or_else(|| obj.get("modelID"))
            .or_else(|| obj.get("model"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?;
        let provider = obj
            .get("providerID")
            .or_else(|| obj.get("provider"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        Some(match provider {
            Some(p) => format!("{p}/{id}"),
            None => id.to_string(),
        })
    };
    for key in ["modelID", "model"] {
        match map.get(key) {
            Some(Value::String(s)) if !s.is_empty() => {
                if s.trim_start().starts_with('{') {
                    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(s) {
                        if let Some(formatted) = format_obj(&obj) {
                            return Some(formatted);
                        }
                    }
                }
                return Some(s.clone());
            }
            Some(Value::Object(obj)) => {
                if let Some(formatted) = format_obj(obj) {
                    return Some(formatted);
                }
            }
            _ => {}
        }
    }
    None
}

fn extract_directory(map: &Map<String, Value>) -> Option<String> {
    if let Some(dir) = first_str(map, &["directory", "cwd"]).filter(|s| !s.is_empty()) {
        return Some(dir.to_string());
    }
    if let Some(Value::Object(loc)) = map.get("location") {
        if let Some(dir) = first_str(loc, &["directory", "cwd"]).filter(|s| !s.is_empty()) {
            return Some(dir.to_string());
        }
    }
    None
}

fn message_role(map: &Map<String, Value>) -> String {
    if let Some(role) = first_str(map, &["role"]).filter(|s| !s.is_empty()) {
        return role.to_string();
    }
    match first_str(map, &["type"]) {
        Some("assistant") => "assistant".to_string(),
        Some("user") => "user".to_string(),
        Some("shell") => "tool".to_string(),
        Some(
            "system"
            | "synthetic"
            | "skill"
            | "compaction"
            | "agent-switched"
            | "model-switched"
            | "location-switched",
        ) => "system".to_string(),
        _ => "user".to_string(),
    }
}

/// Extract inline parts for OpenCode V2 `session_message` rows that store their
/// payload directly in `data` without child rows in `session_part` (notably
/// `type: "user"` with `data.text`/`data.files`, `type: "shell"`, `compaction`,
/// `system`/`synthetic`/`skill`, or unsplit `assistant` `content` arrays).
fn inline_parts_from_message(map: &Map<String, Value>) -> Vec<Value> {
    if let Some(Value::Array(content)) = map.get("content") {
        if !content.is_empty() {
            return content
                .iter()
                .filter(|item| item.is_object())
                .cloned()
                .collect();
        }
    }
    let kind = first_str(map, &["type"]).unwrap_or("");
    let mut parts = Vec::new();
    match kind {
        "user" => {
            if let Some(text) = first_str(map, &["text"]).filter(|s| !s.is_empty()) {
                parts.push(json!({ "type": "text", "text": text }));
            }
            if let Some(Value::Array(files)) = map.get("files") {
                for file in files {
                    if let Some(obj) = file.as_object() {
                        let mime = first_str(obj, &["mime", "mediaType"])
                            .unwrap_or("application/octet-stream");
                        let url = obj
                            .get("url")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| {
                                obj.get("source")
                                    .and_then(Value::as_object)
                                    .and_then(|s| s.get("uri"))
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                            .or_else(|| {
                                obj.get("data")
                                    .and_then(Value::as_str)
                                    .map(|data| format!("data:{mime};base64,{data}"))
                            });
                        if let Some(url) = url {
                            parts.push(json!({
                                "type": "file",
                                "mime": mime,
                                "filename": first_str(obj, &["filename", "name"]),
                                "url": url,
                            }));
                        }
                    }
                }
            }
        }
        "shell" => {
            let status = first_str(map, &["status"]).unwrap_or("completed");
            let command = first_str(map, &["command"]).unwrap_or("");
            let output = first_str(map, &["output"]).unwrap_or("");
            let exit = map.get("exit").and_then(Value::as_i64);
            let failed =
                status == "timeout" || status == "killed" || exit.is_some_and(|code| code != 0);
            let mut state = json!({
                "status": if failed { "error" } else { status },
                "input": { "command": command },
            });
            if failed {
                state["error"] = json!(if output.is_empty() { status } else { output });
            } else {
                state["output"] = json!(output);
            }
            parts.push(json!({
                "type": "tool",
                "tool": "shell",
                "callID": first_str(map, &["shellID", "shell_id", "id"]).unwrap_or("shell"),
                "state": state,
            }));
        }
        "compaction" => {
            let summary = first_str(map, &["summary", "text"]).unwrap_or("");
            parts.push(json!({
                "type": "compaction",
                "id": first_str(map, &["id"]),
                "text": summary,
            }));
        }
        "system" | "synthetic" | "skill" => {
            if let Some(text) = first_str(map, &["text"]).filter(|s| !s.is_empty()) {
                parts.push(json!({ "type": "text", "text": text }));
            }
        }
        _ => {}
    }
    parts
}

fn find_session_tables(tables: &[String]) -> Vec<String> {
    find_ordered_tables(
        tables,
        &["session", "sessions", "session_v2"],
        |name| {
            name.contains("session")
                && !name.contains("message")
                && !name.contains("part")
                && !name.contains("inbox")
                && !name.contains("asset")
                && !name.contains("codemode")
                && !name.contains("repl")
        },
        |name| name == "session_v2",
    )
}

fn is_auxiliary_table(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.contains("_fts")
        || lower.starts_with("fts_")
        || lower.starts_with("sqlite_")
        || lower.ends_with("_vec")
}

fn find_ordered_tables(
    tables: &[String],
    exact_allowlist: &[&str],
    fallback_predicate: impl Fn(&str) -> bool,
    prefer_later: impl Fn(&str) -> bool,
) -> Vec<String> {
    let candidates: Vec<String> = tables
        .iter()
        .filter(|t| !is_auxiliary_table(t))
        .cloned()
        .collect();
    let mut matched: Vec<String> = candidates
        .iter()
        .filter(|t| {
            let lower = t.to_lowercase();
            exact_allowlist.iter().any(|allowed| *allowed == lower)
        })
        .cloned()
        .collect();
    if matched.is_empty() {
        matched = candidates
            .into_iter()
            .filter(|t| fallback_predicate(&t.to_lowercase()))
            .collect();
    }
    // Place legacy tables first and OpenCode 2.4+ (`session_message` / `session_part`)
    // second so deduplication prefers the newer layout when timestamps tie.
    matched.sort_by_key(|t| prefer_later(&t.to_lowercase()));
    matched
}

fn row_updated_at(row: &Map<String, Value>) -> i64 {
    let updated = nested_num(
        row,
        "time",
        "updated",
        &["updated", "time_updated", "updated_at", "updatedAt"],
    );
    if updated != 0 {
        return updated;
    }
    nested_num(
        row,
        "time",
        "created",
        &["created", "time_created", "created_at", "createdAt"],
    )
}

fn read_and_merge_tables(
    conn: &Connection,
    table_names: &[String],
) -> Result<Vec<Map<String, Value>>, String> {
    if table_names.is_empty() {
        return Ok(Vec::new());
    }
    if table_names.len() == 1 {
        let table = &table_names[0];
        return rows_as_maps_checked(conn, table)
            .map_err(|error| format!("opencode table {table} read failed: {error}"));
    }
    // Multiple layout tables (e.g. legacy `message`/`part` + OpenCode 2.4
    // `session_message`/`session_part`): deduplicate across tables by `id`
    // (keeping the newer timestamp, or the later 2.4 table on ties) while
    // preserving duplicate IDs that appear within a single table.
    let mut merged: Vec<Map<String, Value>> = Vec::new();
    let mut prev_tables_by_id: std::collections::HashMap<String, (usize, i64)> =
        std::collections::HashMap::new();
    for table in table_names {
        let rows = rows_as_maps_checked(conn, table)
            .map_err(|error| format!("opencode table {table} read failed: {error}"))?;
        let mut current_table_entries: Vec<(String, usize, i64)> = Vec::new();
        for row in rows {
            if let Some(id) = first_str(&row, &["id"]).map(str::to_string) {
                let updated = row_updated_at(&row);
                if let Some((slot, prev_updated)) = prev_tables_by_id.get_mut(&id) {
                    if updated >= *prev_updated {
                        merged[*slot] = row;
                        *prev_updated = updated;
                    }
                } else {
                    let slot = merged.len();
                    current_table_entries.push((id, slot, updated));
                    merged.push(row);
                }
            } else {
                merged.push(row);
            }
        }
        for (id, slot, updated) in current_table_entries {
            prev_tables_by_id.entry(id).or_insert((slot, updated));
        }
    }
    Ok(merged)
}

fn part_ordinal(part: &Map<String, Value>) -> Option<i64> {
    part.get("ordinal")
        .and_then(|v| v.as_i64())
        .or_else(|| part.get("index").and_then(|v| v.as_i64()))
}

fn build_sessions(conn: &Connection) -> Result<Vec<Value>, String> {
    let tables: Vec<String> = table_names_checked(conn)
        .map_err(|error| format!("opencode table discovery failed: {error}"))?
        .into_iter()
        .filter(|t| !is_auxiliary_table(t))
        .collect();
    let session_tbls = find_session_tables(&tables);
    let message_tbls = find_ordered_tables(
        &tables,
        &["message", "messages", "session_message", "session_messages"],
        |name| name.ends_with("_message") || name.ends_with("_messages"),
        |name| name.contains("session_message"),
    );
    let part_tbls = find_ordered_tables(
        &tables,
        &["part", "parts", "session_part", "session_parts"],
        |name| name.ends_with("_part") || name.ends_with("_parts"),
        |name| name.contains("session_part"),
    );
    let job_tbl = tables
        .iter()
        .find(|t| {
            let name = t.to_lowercase();
            name == "job" || name == "jobs" || name == "background_job" || name == "background_jobs"
        })
        .cloned();

    // Missing optional tables are valid across upstream schema generations;
    // an existing table that cannot be read must never masquerade as empty.
    let read_table = |table: Option<&str>| -> Result<Vec<Map<String, Value>>, String> {
        match table {
            Some(table) => rows_as_maps_checked(conn, table)
                .map_err(|error| format!("opencode table {table} read failed: {error}")),
            None => Ok(Vec::new()),
        }
    };
    let sessions = read_and_merge_tables(conn, &session_tbls)?;
    let messages = read_and_merge_tables(conn, &message_tbls)?;
    let parts = read_and_merge_tables(conn, &part_tbls)?;
    let jobs = read_table(job_tbl.as_deref())?;

    let mut jobs_by_session: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    for job in &jobs {
        let Some(session_id) = first_str(job, &["sessionID", "session_id", "sessionId"]) else {
            continue;
        };
        let Some(id) = first_str(job, &["id", "jobID", "job_id"]) else {
            continue;
        };
        let created = nested_num(job, "time", "created", &["created", "time_created"]);
        let updated = nested_num(job, "time", "updated", &["updated", "time_updated"]);
        jobs_by_session
            .entry(session_id.to_string())
            .or_default()
            .push(json!({
                "id": id,
                "status": first_str(job, &["status", "state"]),
                "description": first_str(job, &["description", "title", "name"]),
                "parentId": first_str(job, &["parentID", "parent_id", "parentId"]),
                "dependencies": job.get("dependencies").or_else(|| job.get("blockedBy")),
                "createdAt": created,
                "updatedAt": updated,
                "error": first_str(job, &["error", "errorText"]),
            }));
    }

    // Group parts by message id. `SELECT *` gives table-scan order, which is
    // not guaranteed to match creation order — sort by part id (OpenCode ids
    // are lexicographically ordered ULIDs) for a deterministic transcript.
    let mut parts_by_msg: std::collections::HashMap<String, Vec<(Option<i64>, String, Value)>> =
        std::collections::HashMap::new();
    for p in parts {
        let mid = match first_str(&p, &["messageID", "message_id", "messageId"]) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let ord = part_ordinal(&p);
        let pid = first_str(&p, &["id"]).unwrap_or("").to_string();
        parts_by_msg
            .entry(mid)
            .or_default()
            .push((ord, pid, Value::Object(p)));
    }
    for list in parts_by_msg.values_mut() {
        let all_have_ordinal = list.iter().all(|(ord, _, _)| ord.is_some());
        if all_have_ordinal {
            list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        } else {
            list.sort_by(|a, b| a.1.cmp(&b.1));
        }
    }

    // Group messages by session id, carrying their parts.
    let mut msgs_by_session: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    // Most stores have unique IDs. Move each group on its final use instead
    // of cloning every payload; older schemas may contain duplicate IDs, so
    // earlier occurrences still receive the same complete group as before.
    let last_message_use: std::collections::HashMap<&str, usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(index, message)| {
            first_str(message, &["sessionID", "session_id", "sessionId"])?;
            Some((first_str(message, &["id"]).unwrap_or(""), index))
        })
        .collect();
    for (index, m) in messages.iter().enumerate() {
        let sid = match first_str(m, &["sessionID", "session_id", "sessionId"]) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let mid = first_str(m, &["id"]).unwrap_or("").to_string();
        let role = message_role(m);
        let created = nested_num(
            m,
            "time",
            "created",
            &["created", "time_created", "created_at", "createdAt"],
        );
        let mut part_values: Vec<Value> = if last_message_use.get(mid.as_str()) == Some(&index) {
            parts_by_msg
                .remove(&mid)
                .map(|list| list.into_iter().map(|(_, _, value)| value).collect())
                .unwrap_or_default()
        } else {
            parts_by_msg
                .get(&mid)
                .map(|list| list.iter().map(|(_, _, value)| value.clone()).collect())
                .unwrap_or_default()
        };
        if part_values.is_empty() {
            part_values = inline_parts_from_message(m);
        }
        let mut msg = json!({
            "role": role,
            "createdAt": created,
            "parts": [],
        });
        msg["parts"] = Value::Array(part_values);
        // Project the per-turn usage the assistant `data` carries so the TS
        // adapter can reconstruct token/cost stats (see opencode.ts).
        if let Some(model) = extract_model_string(m) {
            msg["model"] = json!(model);
        }
        if let Some(cost) = m.get("cost").and_then(|v| v.as_f64()) {
            msg["cost"] = json!(cost);
        }
        if let Some(tokens) = message_tokens(m) {
            msg["tokens"] = tokens;
        }
        msgs_by_session.entry(sid).or_default().push(msg);
    }
    // Deterministic in-session order: creation time, independent of table-scan
    // order (serde_json arena preserves push order, so the sort is stable).
    for msgs in msgs_by_session.values_mut() {
        msgs.sort_by(|a, b| {
            let ca = a["createdAt"].as_i64().unwrap_or(0);
            let cb = b["createdAt"].as_i64().unwrap_or(0);
            ca.cmp(&cb)
        });
    }

    let last_session_use: std::collections::HashMap<&str, usize> = sessions
        .iter()
        .enumerate()
        .filter_map(|(index, session)| first_str(session, &["id"]).map(|id| (id, index)))
        .collect();
    let mut out = Vec::with_capacity(sessions.len());
    for (index, s) in sessions.iter().enumerate() {
        let id = match first_str(s, &["id"]) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let title = first_str(s, &["title"])
            .unwrap_or("OpenCode session")
            .to_string();
        let cwd = extract_directory(s);
        let model = extract_model_string(s);
        // Subagent (child) sessions carry their parent's id; the TS adapter
        // nests them under the parent instead of listing them as orphans.
        let parent_id = first_str(s, &["parentID", "parent_id", "parentId"]).map(|s| s.to_string());
        let created = nested_num(s, "time", "created", &["created", "time_created"]);
        let updated = nested_num(s, "time", "updated", &["updated", "time_updated"]);
        let (msgs, jobs) = if last_session_use.get(id.as_str()) == Some(&index) {
            (
                msgs_by_session.remove(&id).unwrap_or_default(),
                jobs_by_session.remove(&id).unwrap_or_default(),
            )
        } else {
            (
                msgs_by_session.get(&id).cloned().unwrap_or_default(),
                jobs_by_session.get(&id).cloned().unwrap_or_default(),
            )
        };
        let mut session = json!({
            "id": id,
            "title": title,
            "cwd": cwd,
            "model": model,
            "parentId": parent_id,
            "createdAt": created,
            "updatedAt": if updated != 0 { updated } else { created },
            "messages": [],
            "jobs": [],
        });
        session["messages"] = Value::Array(msgs);
        session["jobs"] = Value::Array(jobs);
        out.push(session);
    }
    Ok(out)
}

/// Lightweight OpenCode session discovery that reads ONLY session metadata and
/// per-session message counts/timestamps, completely skipping the `part` table
/// (which holds the bulk of message/tool payload bytes).
fn build_session_summaries(conn: &Connection) -> Result<Vec<Value>, String> {
    let tables: Vec<String> = table_names_checked(conn)
        .map_err(|error| format!("opencode table discovery failed: {error}"))?
        .into_iter()
        .filter(|t| !is_auxiliary_table(t))
        .collect();
    let session_tbls = find_session_tables(&tables);
    let message_tbls = find_ordered_tables(
        &tables,
        &["message", "messages", "session_message", "session_messages"],
        |name| name.ends_with("_message") || name.ends_with("_messages"),
        |name| name.contains("session_message"),
    );
    let job_tbl = tables
        .iter()
        .find(|t| {
            let name = t.to_lowercase();
            name == "job" || name == "jobs" || name == "background_job" || name == "background_jobs"
        })
        .cloned();

    let read_table = |table: Option<&str>| -> Result<Vec<Map<String, Value>>, String> {
        match table {
            Some(table) => rows_as_maps_checked(conn, table)
                .map_err(|error| format!("opencode table {table} read failed: {error}")),
            None => Ok(Vec::new()),
        }
    };
    let sessions = read_and_merge_tables(conn, &session_tbls)?;
    let messages = read_and_merge_tables(conn, &message_tbls)?;
    let jobs = read_table(job_tbl.as_deref())?;

    let mut msg_counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut msg_max_ts: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for m in &messages {
        let Some(sid) = first_str(m, &["sessionID", "session_id", "sessionId"]) else {
            continue;
        };
        *msg_counts.entry(sid.to_string()).or_insert(0) += 1;
        let ts = row_updated_at(m);
        let entry = msg_max_ts.entry(sid.to_string()).or_insert(0);
        if ts > *entry {
            *entry = ts;
        }
    }
    let mut job_counts: std::collections::HashMap<String, (usize, i64)> =
        std::collections::HashMap::new();
    for job in &jobs {
        let Some(sid) = first_str(job, &["sessionID", "session_id", "sessionId"]) else {
            continue;
        };
        let ts = row_updated_at(job);
        let entry = job_counts.entry(sid.to_string()).or_insert((0, 0));
        entry.0 += 1;
        if ts > entry.1 {
            entry.1 = ts;
        }
    }

    let mut out = Vec::with_capacity(sessions.len());
    for s in &sessions {
        let Some(id) = first_str(s, &["id"]).map(str::to_string) else {
            continue;
        };
        let title = first_str(s, &["title"])
            .unwrap_or("OpenCode session")
            .to_string();
        let cwd = extract_directory(s);
        let model = extract_model_string(s);
        let parent_id = first_str(s, &["parentID", "parent_id", "parentId"]).map(str::to_string);
        let created = nested_num(s, "time", "created", &["created", "time_created"]);
        let updated = nested_num(s, "time", "updated", &["updated", "time_updated"]);
        let message_count = *msg_counts.get(&id).unwrap_or(&0);
        let msg_ts = *msg_max_ts.get(&id).unwrap_or(&0);
        let (job_count, job_ts) = *job_counts.get(&id).unwrap_or(&(0, 0));
        let effective_updated = updated.max(created).max(msg_ts).max(job_ts);
        let watch_revision =
            format!("sum:{id}:{effective_updated}:{message_count}:{job_count}:{job_ts}");
        out.push(json!({
            "id": id,
            "title": title,
            "cwd": cwd,
            "model": model,
            "parentId": parent_id,
            "createdAt": created,
            "updatedAt": effective_updated,
            "messageCount": message_count,
            "watchRevision": watch_revision,
        }));
    }
    Ok(out)
}

/// Read lightweight summaries for every OpenCode session without scanning the
/// `part` table.
pub fn read_opencode_session_summaries(home: String) -> Result<Vec<Value>, String> {
    let path = candidate_db_paths(&home).into_iter().find(|p| p.exists());
    let Some(path) = path else {
        return Ok(Vec::new());
    };
    let conn = match Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => {
            let _ = c.busy_timeout(std::time::Duration::from_secs(5));
            c
        }
        Err(e) => return Err(format!("opencode db open failed: {e}")),
    };
    build_session_summaries(&conn).map_err(|error| {
        format!(
            "opencode db summary read failed at {}: {error}",
            path.display()
        )
    })
}

/// Read only the requested OpenCode sessions (plus their descendants).
pub fn read_opencode_sessions_by_ids(
    home: String,
    session_ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    if session_ids.is_empty() {
        return Ok(Vec::new());
    }
    let all = read_opencode_sessions(home)?;
    let mut children_by_parent: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for session in &all {
        if let (Some(id), Some(parent)) = (
            session.get("id").and_then(Value::as_str),
            session.get("parentId").and_then(Value::as_str),
        ) {
            children_by_parent
                .entry(parent.to_string())
                .or_default()
                .push(id.to_string());
        }
    }
    let mut keep: std::collections::HashSet<String> = session_ids.into_iter().collect();
    let mut frontier: Vec<String> = keep.iter().cloned().collect();
    while let Some(id) = frontier.pop() {
        if let Some(children) = children_by_parent.get(&id) {
            for child in children {
                if keep.insert(child.clone()) {
                    frontier.push(child.clone());
                }
            }
        }
    }
    Ok(all
        .into_iter()
        .filter(|session| {
            session
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| keep.contains(id))
        })
        .collect())
}

/// Read every OpenCode session from the local SQLite store. Returns [] when the
/// DB is absent. Existing unreadable/corrupt databases return an error.
/// The `#[tauri::command]` shell lives in `app_lib` (ADR-0067 Tier C) so this
/// crate stays tauri-free for the headless server; it forwards straight here.
pub fn read_opencode_sessions(home: String) -> Result<Vec<Value>, String> {
    let path = candidate_db_paths(&home).into_iter().find(|p| p.exists());
    let Some(path) = path else {
        return Ok(Vec::new());
    };
    // Read-only so a running OpenCode instance is never disturbed.
    let conn = match Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => {
            let _ = c.busy_timeout(std::time::Duration::from_secs(5));
            c
        }
        Err(e) => return Err(format!("opencode db open failed: {e}")),
    };
    build_sessions(&conn)
        .map_err(|error| format!("opencode db read failed at {}: {error}", path.display()))
}

/// Every `name` below `root`. A directory that is there and cannot be read is an
/// error, like a database that cannot be opened: the sessions in it are not gone.
fn find_named_files(
    root: &Path,
    name: &str,
    max_depth: usize,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if max_depth == 0 {
        return Ok(());
    }
    let failed = |error: std::io::Error| format!("read {}: {error}", root.display());
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(failed(error)),
    };
    for entry in entries {
        let path = entry.map_err(failed)?.path();
        if path.is_file() && path.file_name().and_then(|value| value.to_str()) == Some(name) {
            out.push(path);
        } else if path.is_dir() {
            find_named_files(&path, name, max_depth - 1, out)?;
        }
    }
    Ok(())
}

fn json_string(value: &Value) -> Option<Value> {
    match value {
        Value::String(raw) => serde_json::from_str(raw).ok(),
        _ => None,
    }
}

fn collect_cursor_sessions(value: &Value, out: &mut Vec<Value>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_cursor_sessions(item, out);
            }
        }
        Value::Object(map) => {
            let messages = map
                .get("messages")
                .or_else(|| map.get("conversation"))
                .or_else(|| map.get("bubbles"));
            if let Some(Value::Array(items)) = messages {
                let id = first_str(map, &["sessionId", "conversationId", "composerId", "id"])
                    .unwrap_or("cursor-session");
                let normalized_messages: Vec<Value> = items
                    .iter()
                    .map(|item| {
                        let item_map = item.as_object();
                        let numeric_type = item_map
                            .and_then(|entry| entry.get("type"))
                            .and_then(Value::as_i64);
                        let role = item_map
                            .and_then(|entry| first_str(entry, &["role", "speaker"]))
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if numeric_type == Some(1) {
                                    "user".into()
                                } else {
                                    "assistant".into()
                                }
                            });
                        let content = item_map
                            .and_then(|entry| {
                                entry
                                    .get("content")
                                    .or_else(|| entry.get("text"))
                                    .or_else(|| entry.get("message"))
                            })
                            .cloned()
                            .unwrap_or(Value::Null);
                        json!({
                            "id": item_map.and_then(|entry| first_str(entry, &["id", "bubbleId"])),
                            "role": role,
                            "content": content,
                            "toolCalls": item_map.and_then(|entry| entry.get("toolCalls")).cloned(),
                            "timestamp": item_map.and_then(|entry| entry.get("timestamp")).cloned(),
                        })
                    })
                    .collect();
                out.push(json!({
                    "sessionId": id,
                    "title": first_str(map, &["title", "name"]),
                    "cwd": first_str(map, &["cwd", "workspace", "workspaceRoot"]),
                    "parentSessionId": first_str(map, &["parentSessionId", "parentId"]),
                    "kind": first_str(map, &["kind"]),
                    "messages": normalized_messages,
                }));
                return;
            }
            for child in map.values() {
                collect_cursor_sessions(child, out);
            }
        }
        Value::String(_) => {
            if let Some(parsed) = json_string(value) {
                collect_cursor_sessions(&parsed, out);
            }
        }
        _ => {}
    }
}

fn read_cursor_sessions(home: &str) -> Result<Vec<Value>, String> {
    let base = PathBuf::from(home);
    let roots = [
        base.join(".cursor"),
        base.join("Library/Application Support/Cursor/User/workspaceStorage"),
        base.join(".config/Cursor/User/workspaceStorage"),
        base.join("AppData/Roaming/Cursor/User/workspaceStorage"),
    ];
    let mut databases = Vec::new();
    for root in roots {
        find_named_files(&root, "state.vscdb", 4, &mut databases)?;
    }
    let mut out = Vec::new();
    for path in databases {
        let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("cursor db open failed at {}: {error}", path.display()))?;
        let mut stmt = conn
            .prepare(
                "SELECT key, value FROM ItemTable WHERE lower(key) LIKE '%composer%' OR lower(key) LIKE '%chat%'",
            )
            .map_err(|error| {
                format!("cursor db query prepare failed at {}: {error}", path.display())
            })?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|error| format!("cursor db query failed at {}: {error}", path.display()))?;
        for raw in rows {
            let raw = raw.map_err(|error| {
                format!("cursor db row decode failed at {}: {error}", path.display())
            })?;
            if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                collect_cursor_sessions(&value, &mut out);
            }
        }
    }
    Ok(out)
}

fn parse_json_column(map: &mut Map<String, Value>, key: &str) {
    let Some(Value::String(raw)) = map.get(key).cloned() else {
        return;
    };
    if let Ok(value) = serde_json::from_str::<Value>(&raw) {
        map.insert(key.to_string(), value);
    }
}

fn rows_as_maps_checked(
    conn: &Connection,
    table: &str,
) -> Result<Vec<Map<String, Value>>, rusqlite::Error> {
    let sql = format!("SELECT * FROM \"{}\"", table.replace('"', "\"\""));
    let mut stmt = conn.prepare(&sql)?;
    let col_names: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|name| name.to_string())
        .collect();
    let rows = stmt.query_map([], |row| {
        let mut map = Map::new();
        for (index, name) in col_names.iter().enumerate() {
            map.insert(name.clone(), value_ref_to_json(row.get_ref(index)?));
        }
        Ok(map)
    })?;
    let mut out = Vec::new();
    for row in rows {
        let mut map = row?;
        if let Some(Value::String(data)) = map.get("data") {
            if let Ok(Value::Object(inner)) = serde_json::from_str::<Value>(data) {
                for (key, value) in inner {
                    map.entry(key).or_insert(value);
                }
            }
        }
        out.push(map);
    }
    Ok(out)
}

fn table_names_checked(conn: &Connection) -> Result<Vec<String>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND (sql IS NULL OR UPPER(sql) NOT LIKE 'CREATE VIRTUAL TABLE%')",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    rows.collect()
}

fn build_generic_sessions(conn: &Connection, base_dir: &Path) -> Result<Vec<Value>, String> {
    let tables =
        table_names_checked(conn).map_err(|error| format!("table discovery failed: {error}"))?;
    let Some(session_table) = tables
        .iter()
        .find(|name| name.to_lowercase() == "sessions" || name.to_lowercase() == "session")
    else {
        return Err("sessions table not found".into());
    };
    let message_table = tables
        .iter()
        .find(|name| name.to_lowercase().contains("message"));
    let mut messages_by_session: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    if let Some(table) = message_table {
        for mut message in rows_as_maps_checked(conn, table)
            .map_err(|error| format!("messages table read failed: {error}"))?
        {
            parse_json_column(&mut message, "content_json");
            parse_json_column(&mut message, "metadata_json");
            let Some(session_id) = first_str(
                &message,
                &[
                    "session_id",
                    "sessionId",
                    "conversation_id",
                    "conversationId",
                ],
            ) else {
                continue;
            };
            messages_by_session
                .entry(session_id.to_string())
                .or_default()
                .push(Value::Object(message));
        }
    }

    let mut out = Vec::new();
    for mut session in rows_as_maps_checked(conn, session_table)
        .map_err(|error| format!("sessions table read failed: {error}"))?
    {
        parse_json_column(&mut session, "metadata_json");
        let id = first_str(
            &session,
            &[
                "session_id",
                "sessionId",
                "conversation_id",
                "conversationId",
                "id",
            ],
        )
        .unwrap_or("")
        .to_string();
        if id.is_empty() {
            continue;
        }
        let mut messages = messages_by_session.remove(&id).unwrap_or_default();
        if messages.is_empty() {
            if let Some(path) = first_str(&session, &["messages_path", "messagesPath"]) {
                let path = PathBuf::from(path);
                let path = if path.is_absolute() {
                    path
                } else {
                    base_dir.join(path)
                };
                if let Ok(raw) = std::fs::read_to_string(path) {
                    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) {
                        messages = items;
                    }
                }
            }
        }
        out.push(json!({
            "sessionId": id,
            "title": first_str(&session, &["title", "name"]),
            "cwd": first_str(&session, &["cwd", "workspace_root", "workspaceRoot"]),
            "model": first_str(&session, &["model"]),
            "parentSessionId": first_str(&session, &["parent_session_id", "parentSessionId"]),
            "kind": if session.get("is_subagent").and_then(Value::as_i64) == Some(1) { "subagent" } else { "main" },
            "status": first_str(&session, &["status"]),
            "startedAt": first_str(&session, &["started_at", "startedAt"]),
            "endedAt": first_str(&session, &["ended_at", "endedAt"]),
            "messages": messages,
            "metadata": session,
        }));
    }
    Ok(out)
}

fn read_generic_database(path: &Path) -> Result<Vec<Value>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| format!("database open failed at {}: {error}", path.display()))?;
    build_generic_sessions(&conn, path.parent().unwrap_or_else(|| Path::new("")))
        .map_err(|error| format!("database read failed at {}: {error}", path.display()))
}

fn read_cline_sessions(home: &str) -> Result<Vec<Value>, String> {
    let base = PathBuf::from(home);
    let roots = [
        base.join(".cline"),
        base.join("Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev"),
        base.join(".config/Code/User/globalStorage/saoudrizwan.claude-dev"),
        base.join("AppData/Roaming/Code/User/globalStorage/saoudrizwan.claude-dev"),
    ];
    let mut databases = Vec::new();
    for root in roots {
        find_named_files(&root, "sessions.db", 5, &mut databases)?;
    }
    let mut out = Vec::new();
    for path in databases {
        out.extend(read_generic_database(&path)?);
    }
    Ok(out)
}

fn build_goose_sessions(conn: &Connection) -> Result<Vec<Value>, String> {
    // Check before materializing rows, not after allocating an unbounded table.
    for (table, limit) in [("sessions", 10_000_i64), ("messages", 1_000_000_i64)] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .map_err(|e| format!("Goose {table}: {e}"))?;
        if count > limit {
            return Err("Goose history exceeds import bounds".into());
        }
    }
    let sessions =
        rows_as_maps_checked(conn, "sessions").map_err(|e| format!("Goose sessions: {e}"))?;
    let mut messages =
        rows_as_maps_checked(conn, "messages").map_err(|e| format!("Goose messages: {e}"))?;
    if sessions.len() > 10_000 || messages.len() > 1_000_000 {
        return Err("Goose history exceeds import bounds".into());
    }
    messages.sort_by_key(|m| {
        (
            m.get("created_timestamp")
                .and_then(Value::as_i64)
                .unwrap_or(0),
            m.get("id").and_then(Value::as_i64).unwrap_or(0),
        )
    });
    let mut grouped = std::collections::HashMap::<String, Vec<Value>>::new();
    for mut message in messages {
        let session_id = first_str(&message, &["session_id"])
            .ok_or("Goose message has no session id")?
            .to_string();
        parse_json_column(&mut message, "content_json");
        parse_json_column(&mut message, "metadata_json");
        if !message.get("content_json").is_some_and(Value::is_array) {
            return Err("Goose message content_json must be a valid JSON array".into());
        }
        if message
            .get("metadata_json")
            .is_some_and(|value| !value.is_object() && !value.is_null())
        {
            return Err("Goose message metadata_json must be a valid JSON object".into());
        }
        grouped.entry(session_id).or_default().push(json!({
            "id": message.get("message_id"), "role": message.get("role"),
            "created": message.get("created_timestamp"), "content": message.get("content_json"),
            "metadata": message.get("metadata_json"),
        }));
    }
    let mut out = Vec::new();
    for mut session in sessions {
        parse_json_column(&mut session, "model_config_json");
        let id = first_str(&session, &["id"])
            .ok_or("Goose session has no id")?
            .to_string();
        session.insert(
            "model_config".into(),
            session
                .get("model_config_json")
                .cloned()
                .unwrap_or(Value::Null),
        );
        session.insert(
            "conversation".into(),
            Value::Array(grouped.remove(&id).unwrap_or_default()),
        );
        out.push(Value::Object(session));
    }
    Ok(out)
}

fn read_goose_sessions(home: &str) -> Result<Vec<Value>, String> {
    let home = PathBuf::from(home);
    if !home.exists() {
        return Ok(Vec::new());
    }
    let home = home
        .canonicalize()
        .map_err(|e| format!("Goose history home: {e}"))?;
    let mut candidates = vec![
        home.join(".local/share/goose/sessions/sessions.db"),
        home.join("Library/Application Support/Block/goose/sessions/sessions.db"),
    ];
    // Cognia-owned private roots are separate from Goose's shared default store.
    for root in [
        home.join(".local/share/cognia/external-agents"),
        home.join("Library/Application Support/cognia/external-agents"),
    ] {
        if !root.is_dir() {
            continue;
        }
        for entry in std::fs::read_dir(&root).map_err(|e| format!("Goose private roots: {e}"))? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                candidates.push(entry.path().join("goose/data/sessions/sessions.db"));
            }
        }
    }
    let mut out = Vec::new();
    for path in candidates {
        if !path.exists() {
            continue;
        }
        // Confine any on-disk symlink to the current user's history tree.
        let resolved = path.canonicalize().map_err(|e| e.to_string())?;
        let root = home.canonicalize().map_err(|e| e.to_string())?;
        if !resolved.starts_with(root) || resolved != path {
            return Err("Goose history escapes its designated store".into());
        }
        let conn = Connection::open_with_flags(&resolved, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("Goose history open: {e}"))?;
        let store = path
            .strip_prefix(&home)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned();
        for mut session in build_goose_sessions(&conn)? {
            session
                .as_object_mut()
                .ok_or("Invalid Goose session projection")?
                .insert("_cognia_store".into(), Value::String(store.clone()));
            out.push(session);
        }
    }
    Ok(out)
}

fn read_copilot_sessions(home: &str) -> Result<Vec<Value>, String> {
    read_generic_database(&PathBuf::from(home).join(".copilot/session-store.db"))
}

/// Read a supported external agent's local SQLite store without mutating it.
/// Full file artifacts remain authoritative; this supplies database-only rows.
pub fn read_external_agent_sessions(source: String, home: String) -> Result<Vec<Value>, String> {
    match source.as_str() {
        "goose" => read_goose_sessions(&home),
        "cursor" => read_cursor_sessions(&home),
        "cline" => read_cline_sessions(&home),
        "copilot-cli" => read_copilot_sessions(&home),
        _ => Err(format!("unsupported external session source: {source}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn history_fs_reads_complete_text_and_preserves_wire_shapes() {
        let root = TestRoot::new("history-fs");
        let file = root.0.join("long.JSONL");
        let content = "{\"text\":\"long conversation 世界\"}\n".repeat(40_000);
        std::fs::write(&file, &content).unwrap();
        let roots = [root.0.clone()];
        let text = session_history_fs(SessionHistoryFsOperation::ReadText, &file, &roots).unwrap();
        assert_eq!(
            serde_json::to_value(text).unwrap(),
            json!({ "kind": "text", "content": content })
        );
        let stat = session_history_fs(SessionHistoryFsOperation::Stat, &file, &roots).unwrap();
        assert_eq!(
            serde_json::to_value(stat).unwrap(),
            json!({ "kind": "stat", "exists": true, "size": content.len(), "isFile": true })
        );
        let directory =
            session_history_fs(SessionHistoryFsOperation::ReadDir, &root.0, &roots).unwrap();
        assert_eq!(
            serde_json::to_value(directory).unwrap(),
            json!({ "kind": "directory", "entries": [{"name":"long.JSONL", "isFile": true}] })
        );
        assert!(serde_json::from_value::<SessionHistoryFsOperation>(json!("readText")).is_ok());
        assert!(serde_json::from_value::<SessionHistoryFsOperation>(json!("readDir")).is_ok());
        assert!(serde_json::from_value::<SessionHistoryFsOperation>(json!("writeText")).is_err());
    }

    #[test]
    fn history_fs_rejects_outside_paths_traversal_and_unsupported_text() {
        let root = TestRoot::new("history-gate");
        let sessions = root.0.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("auth.toml"), "secret").unwrap();
        let roots = [sessions.clone()];
        for path in [
            PathBuf::from("relative.json"),
            root.0.join("auth.json"),
            root.0.join("sessions-backup/a.json"),
            sessions.join("../auth.json"),
        ] {
            assert!(session_history_fs(SessionHistoryFsOperation::Stat, &path, &roots).is_err());
        }
        assert!(session_history_fs(
            SessionHistoryFsOperation::ReadText,
            &sessions.join("auth.toml"),
            &roots
        )
        .is_err());
        assert!(session_history_fs(SessionHistoryFsOperation::Stat, &sessions, &[]).is_err());
    }

    #[test]
    fn history_fs_missing_is_distinct_from_io_errors() {
        let root = TestRoot::new("history-missing");
        let roots = [root.0.clone()];
        let missing = root.0.join("not-installed/deep/file.jsonl");
        assert_eq!(
            serde_json::to_value(
                session_history_fs(SessionHistoryFsOperation::Stat, &missing, &roots).unwrap()
            )
            .unwrap(),
            json!({"kind":"stat", "exists":false, "size":0, "isFile":false})
        );
        assert!(session_history_fs(SessionHistoryFsOperation::ReadText, &missing, &roots).is_err());
        let invalid = root.0.join("invalid.json");
        std::fs::write(&invalid, [0xff, 0xfe]).unwrap();
        assert!(session_history_fs(SessionHistoryFsOperation::ReadText, &invalid, &roots).is_err());
        assert!(session_history_fs(
            SessionHistoryFsOperation::Stat,
            &invalid.join("child"),
            &roots
        )
        .is_err());
        let absent_root = root.0.join("uninstalled");
        assert!(matches!(
            session_history_fs(
                SessionHistoryFsOperation::Stat,
                &absent_root,
                std::slice::from_ref(&absent_root)
            ),
            Ok(SessionHistoryFsResult::Stat { exists: false, .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn history_fs_follows_only_confined_symlinks_and_keeps_directory_type_hints() {
        use std::os::unix::fs::symlink;
        let root = TestRoot::new("history-links");
        let sessions = root.0.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("a.json"), "history").unwrap();
        std::fs::write(root.0.join("secret.json"), "private").unwrap();
        symlink(sessions.join("a.json"), sessions.join("inside.json")).unwrap();
        symlink(root.0.join("secret.json"), sessions.join("outside.json")).unwrap();
        symlink(&root.0, sessions.join("outside-dir")).unwrap();
        let roots = [sessions.clone()];
        assert!(matches!(
            session_history_fs(
                SessionHistoryFsOperation::Stat,
                &sessions.join("inside.json"),
                &roots
            ),
            Ok(SessionHistoryFsResult::Stat { is_file: true, .. })
        ));
        assert!(session_history_fs(
            SessionHistoryFsOperation::ReadText,
            &sessions.join("outside.json"),
            &roots
        )
        .is_err());
        assert!(session_history_fs(
            SessionHistoryFsOperation::Stat,
            &sessions.join("outside-dir/missing.json"),
            &roots
        )
        .is_err());
        let listed = serde_json::to_value(
            session_history_fs(SessionHistoryFsOperation::ReadDir, &sessions, &roots).unwrap(),
        )
        .unwrap();
        let link = listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == "inside.json")
            .unwrap();
        assert!(link.get("isFile").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn history_directory_entry_conversion_filters_invalid_names_and_unknown_types() {
        use std::os::unix::ffi::OsStringExt;
        let invalid = std::ffi::OsString::from_vec(vec![0xff, b'.', b'j', b's', b'o', b'n']);
        assert!(history_dir_entry(invalid, None).is_none());
        let unknown = history_dir_entry("unknown.jsonl".into(), None).unwrap();
        assert_eq!(unknown.name, "unknown.jsonl");
        assert!(unknown.is_file.is_none());
    }

    // APFS rejects invalid UTF-8 names at creation. The converter is tested
    // above on all Unix hosts; this actual filesystem fixture requires Linux.
    #[cfg(target_os = "linux")]
    #[test]
    fn history_directory_keeps_valid_siblings_of_unrepresentable_names() {
        use std::os::unix::ffi::OsStringExt;
        let root = TestRoot::new("history-invalid-name");
        std::fs::write(root.0.join("valid.jsonl"), "{}").unwrap();
        let invalid = std::ffi::OsString::from_vec(vec![0xff, b'.', b'j', b's', b'o', b'n']);
        std::fs::write(root.0.join(invalid), "{}").unwrap();
        let result = session_history_fs(
            SessionHistoryFsOperation::ReadDir,
            &root.0,
            std::slice::from_ref(&root.0),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({ "kind": "directory", "entries": [{"name":"valid.jsonl", "isFile": true}] })
        );
    }

    #[test]
    fn history_text_rejects_directories_before_reading() {
        let root = TestRoot::new("history-nonfile");
        let directory = root.0.join("directory.json");
        std::fs::create_dir(&directory).unwrap();
        let error = session_history_fs(
            SessionHistoryFsOperation::ReadText,
            &directory,
            std::slice::from_ref(&root.0),
        )
        .unwrap_err();
        assert!(error.contains("regular file"));
    }

    #[cfg(unix)]
    #[test]
    fn history_text_rejects_sockets_before_reading() {
        // macOS's default temp directory plus fixture name exceeds sockaddr_un.
        let path = PathBuf::from("/tmp").join(format!(
            "cognia-hfs-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&path).unwrap();
        let root = TestRoot(path);
        let socket = root.0.join("s.json");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let error = session_history_fs(
            SessionHistoryFsOperation::ReadText,
            &socket,
            std::slice::from_ref(&root.0),
        )
        .unwrap_err();
        assert!(error.contains("regular file"));
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_store_directory_is_an_error_not_an_empty_history() {
        use std::os::unix::fs::PermissionsExt;
        let root = TestRoot::new("locked-store");
        let locked = root.0.join(".cline/data");
        std::fs::create_dir_all(&locked).unwrap();
        let home = root.0.to_string_lossy().into_owned();
        assert!(read_external_agent_sessions("cline".into(), home.clone())
            .unwrap()
            .is_empty());

        let set_mode = |mode| {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode(0o000);
        // Permission bits do not bind root, which some containers test as.
        let denied = std::fs::read_dir(&locked).is_err();
        let listed = read_external_agent_sessions("cline".into(), home);
        set_mode(0o700);
        if denied {
            assert!(listed.unwrap_err().contains(".cline/data"));
        }
    }

    struct TestRoot(PathBuf);

    impl TestRoot {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "cognia-session-import-{label}-{}-{nonce}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn seed(conn: &Connection) {
        conn.execute_batch(
            r#"
            CREATE TABLE session (id TEXT, title TEXT, data TEXT);
            CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, data TEXT);
            CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, data TEXT);
            CREATE TABLE job (id TEXT, session_id TEXT, status TEXT, data TEXT);
            INSERT INTO session VALUES ('s1', 'Fix bug', '{"directory":"/repo","time":{"created":10,"updated":20}}');
            INSERT INTO session VALUES ('s2', 'Subagent run', '{"parentID":"s1","time":{"created":12,"updated":13}}');
            -- Inserted assistant-first to prove the createdAt sort reorders them.
            INSERT INTO message VALUES ('m2', 's1', 'assistant', '{"time":{"created":15},"modelID":"claude-sonnet","cost":0.02,"tokens":{"input":100,"output":50,"reasoning":30,"cache":{"read":200,"write":10}}}');
            INSERT INTO message VALUES ('m1', 's1', 'user', '{"time":{"created":10}}');
            -- Parts inserted out of id order to prove the id sort reorders them.
            INSERT INTO part VALUES ('p3', 'm2', 'text', '{"type":"text","text":"done"}');
            INSERT INTO part VALUES ('p1', 'm1', 'text', '{"type":"text","text":"hello"}');
            INSERT INTO part VALUES ('p2', 'm2', 'tool', '{"type":"tool","tool":"edit","callID":"c1","state":{"status":"completed","output":"ok"}}');
            INSERT INTO job VALUES ('j1', 's1', 'failed', '{"description":"index repository","blockedBy":["j0"],"error":"process exited"}');
            "#,
        )
        .unwrap();
    }

    /// Manual fixed-workload performance evidence; never a wall-clock CI gate.
    #[test]
    #[ignore]
    fn benchmark_native_opencode_import() {
        let root = TestRoot::new("opencode-benchmark");
        let path = root.0.join("opencode.db");
        let mut writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE session (id TEXT, title TEXT, data TEXT);
             CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, data TEXT);
             CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, data TEXT);
             CREATE TABLE job (id TEXT, session_id TEXT, status TEXT, data TEXT);",
            )
            .unwrap();
        let tx = writer.transaction().unwrap();
        let payload = "x".repeat(4096);
        for session in 0..30 {
            let sid = format!("s{session:04}");
            tx.execute("INSERT INTO session VALUES (?1, ?2, ?3)", rusqlite::params![
                sid, format!("History {session}"),
                json!({"time":{"created":session,"updated":session+1},"parentID": if session == 0 { Value::Null } else { json!("s0000") }}).to_string()
            ]).unwrap();
            tx.execute(
                "INSERT INTO job VALUES (?1, ?2, 'failed', ?3)",
                rusqlite::params![
                    format!("j{session}"),
                    sid,
                    json!({"description":"index","error":"interrupted","blockedBy":["j0"]})
                        .to_string()
                ],
            )
            .unwrap();
            for message in (0..80).rev() {
                let mid = format!("m{session:04}-{message:04}");
                tx.execute("INSERT INTO message VALUES (?1, ?2, 'assistant', ?3)", rusqlite::params![
                    mid,sid,json!({"time":{"created":message},"modelID":"fixture-model","cost":0.02,"tokens":{"input":100,"output":50,"reasoning":30,"cache":{"read":200,"write":10}}}).to_string()
                ]).unwrap();
                for part in (0..3).rev() {
                    tx.execute("INSERT INTO part VALUES (?1, ?2, 'tool', ?3)", rusqlite::params![
                        format!("p{session:04}-{message:04}-{part}"),mid,
                        json!({"tool":"read","callID":format!("call-{message}-{part}"),"state":{"status":"completed","input":{"path":"fixture.rs"},"output":payload}}).to_string()
                    ]).unwrap();
                }
            }
        }
        tx.commit().unwrap();
        drop(writer);
        let mut expected = None;
        for sample in 0..13 {
            let started = std::time::Instant::now();
            let reader =
                Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let sessions = build_sessions(&reader).unwrap();
            let materialize_ms = started.elapsed().as_secs_f64() * 1000.0;
            let encoded = serde_json::to_vec(&sessions).unwrap();
            let total_ms = started.elapsed().as_secs_f64() * 1000.0;
            let hash = encoded.iter().fold(0xcbf29ce484222325u64, |hash, byte| {
                (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
            });
            let identity = (encoded.len(), hash);
            if let Some(expected) = expected {
                assert_eq!(identity, expected);
            } else {
                expected = Some(identity);
            }
            assert_eq!(sessions.len(), 30);
            assert_eq!(sessions[0]["messages"].as_array().unwrap().len(), 80);
            println!(
                "NATIVE_BENCH {}",
                json!({"sample":sample,"warmup":sample==0,"materialize_ms":materialize_ms,"total_ms":total_ms,"output_bytes":encoded.len(),"fnv1a64":format!("{hash:016x}"),"fixture_bytes":std::fs::metadata(&path).unwrap().len()})
            );
        }
    }

    #[test]
    fn builds_sessions_with_grouped_messages_and_parts() {
        let conn = Connection::open_in_memory().unwrap();
        seed(&conn);
        let sessions = build_sessions(&conn).unwrap();
        assert_eq!(sessions.len(), 2);
        let s = sessions.iter().find(|s| s["id"] == "s1").unwrap();
        assert_eq!(s["title"], "Fix bug");
        assert_eq!(s["cwd"], "/repo");
        assert_eq!(s["createdAt"], 10);
        assert_eq!(s["updatedAt"], 20);
        assert_eq!(s["parentId"], Value::Null);
        let msgs = s["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        // Messages come back in createdAt order despite reversed insert order.
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[1]["role"], "assistant");
        let user = &msgs[0];
        assert_eq!(user["parts"][0]["text"], "hello");
        let asst = &msgs[1];
        // Parts come back in id order (p2 before p3) despite insert order.
        assert_eq!(asst["parts"][0]["tool"], "edit");
        assert_eq!(asst["parts"][1]["text"], "done");
        // The assistant turn's usage is projected in the normalized shape.
        assert_eq!(asst["model"], "claude-sonnet");
        assert_eq!(asst["cost"], 0.02);
        assert_eq!(asst["tokens"]["input"], 100);
        assert_eq!(asst["tokens"]["output"], 50);
        assert_eq!(asst["tokens"]["reasoning"], 30);
        assert_eq!(asst["tokens"]["cacheRead"], 200);
        assert_eq!(asst["tokens"]["cacheWrite"], 10);
        assert_eq!(s["jobs"][0]["id"], "j1");
        assert_eq!(s["jobs"][0]["status"], "failed");
        assert_eq!(s["jobs"][0]["dependencies"][0], "j0");
        // Child (subagent) sessions surface their parent id for nesting.
        let child = sessions.iter().find(|s| s["id"] == "s2").unwrap();
        assert_eq!(child["parentId"], "s1");
    }

    #[test]
    fn duplicate_ids_preserve_complete_groups_and_stable_order() {
        let conn = Connection::open_in_memory().unwrap();
        seed(&conn);
        conn.execute_batch(
            r#"
            INSERT INTO message VALUES ('m2', 's2', 'assistant', '{"time":{"created":15}}');
            INSERT INTO message VALUES ('m2', 's1', 'system', '{"time":{"created":15}}');
            INSERT INTO session SELECT * FROM session WHERE id = 's1';
            -- A row without a session cannot consume the group of an earlier valid row.
            INSERT INTO message VALUES ('m2', NULL, 'assistant', '{}');
            INSERT INTO part VALUES ('p4', 'm2', 'text', '{"type":"ignored-collision","text":"retained","unknown":{"deep":[1,2,3]}}');
            "#,
        ).unwrap();
        let sessions = build_sessions(&conn).unwrap();
        assert_eq!(sessions.len(), 3);
        assert_eq!(sessions[0], sessions[2]);
        let messages = sessions[0]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[2]["role"], "system");
        assert_eq!(messages[1]["parts"], messages[2]["parts"]);
        assert_eq!(messages[1]["parts"], sessions[1]["messages"][0]["parts"]);
        let part = &messages[1]["parts"][2];
        assert_eq!(part["type"], "text");
        assert_eq!(part["unknown"]["deep"], json!([1, 2, 3]));
        assert!(part["data"].as_str().unwrap().contains("ignored-collision"));
        assert_eq!(sessions[0]["jobs"][0]["id"], "j1");
    }

    #[test]
    fn missing_message_ids_retain_shared_parts_for_every_valid_row() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE session (id TEXT);
            CREATE TABLE message (session_id TEXT, role TEXT);
            CREATE TABLE part (message_id TEXT, data TEXT);
            INSERT INTO session VALUES ('s');
            INSERT INTO message VALUES ('s', 'user'), ('s', 'assistant');
            INSERT INTO part VALUES ('', '{"text":"shared fallback"}');
            "#,
        )
        .unwrap();
        let sessions = build_sessions(&conn).unwrap();
        assert_eq!(
            sessions[0]["messages"][0]["parts"],
            sessions[0]["messages"][1]["parts"]
        );
        assert_eq!(
            sessions[0]["messages"][1]["parts"][0]["text"],
            "shared fallback"
        );
    }

    #[test]
    fn readonly_file_import_observes_later_commits_without_modifying_source() {
        let root = TestRoot::new("opencode-freshness");
        let path = root.0.join("opencode.db");
        let writer = Connection::open(&path).unwrap();
        seed(&writer);
        let reader = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let before = std::fs::read(&path).unwrap();
        let first = build_sessions(&reader).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
        writer
            .execute(
                "UPDATE part SET data = ?1 WHERE id = 'p3'",
                [r#"{"text":"new committed content"}"#],
            )
            .unwrap();
        let second = build_sessions(&reader).unwrap();
        assert_eq!(first[0]["messages"][1]["parts"][1]["text"], "done");
        assert_eq!(
            second[0]["messages"][1]["parts"][1]["text"],
            "new committed content"
        );
    }

    #[test]
    fn missing_tables_yield_no_sessions() {
        let conn = Connection::open_in_memory().unwrap();
        assert!(build_sessions(&conn).unwrap().is_empty());
    }

    #[test]
    fn missing_db_returns_empty_not_error() {
        let out = read_opencode_sessions("/nonexistent-home-xyz".into()).unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn candidate_db_paths_prefer_xdg_then_known_store_then_platform_fallback() {
        let paths = candidate_db_paths("/home/u");
        assert!(!paths.is_empty());
        // The XDG-style home path OpenCode actually uses is always a candidate.
        let known_index = paths
            .iter()
            .position(|p| {
                p.ends_with("opencode/opencode.db") && p.starts_with("/home/u/.local/share")
            })
            .expect("known OpenCode store path");
        // The platform data dir is probed too, so Windows no longer relies on a
        // hand-assembled Roaming path, but it cannot shadow the known store.
        if let Some(data) = dirs::data_dir() {
            let platform_path = data.join("opencode").join("opencode.db");
            let platform_index = paths
                .iter()
                .position(|path| path == &platform_path)
                .expect("platform data store path");
            let explicit_xdg = std::env::var("XDG_DATA_HOME")
                .ok()
                .filter(|path| !path.is_empty())
                .map(|path| PathBuf::from(path).join("opencode").join("opencode.db"));
            if explicit_xdg.as_ref() != Some(&platform_path) {
                assert!(known_index <= platform_index);
            }
        }
    }

    #[test]
    fn opencode_missing_optional_tables_remain_compatible() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE session(id TEXT, title TEXT); INSERT INTO session VALUES ('s', 'Kept');",
        )
        .unwrap();
        let sessions = build_sessions(&conn).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["messages"], json!([]));
        assert_eq!(sessions[0]["jobs"], json!([]));
    }

    #[test]
    fn opencode_reports_schema_read_failure_instead_of_empty_history() {
        let root = TestRoot::new("opencode-corrupt-schema");
        let path = root.0.join("opencode.db");
        std::fs::write(&path, b"not a sqlite database").unwrap();
        let reader = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let error = build_sessions(&reader).unwrap_err();
        assert!(error.contains("table discovery failed"), "{error}");
    }

    #[test]
    fn opencode_reports_existing_table_read_failure_instead_of_partial_history() {
        use std::io::{Seek, SeekFrom, Write};
        let root = TestRoot::new("opencode-corrupt-message");
        let path = root.0.join("opencode.db");
        let writer = Connection::open(&path).unwrap();
        seed(&writer);
        drop(writer);
        let reader = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let page: u64 = reader
            .query_row(
                "SELECT rootpage FROM sqlite_master WHERE name='message'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let page_size: u64 = reader
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .unwrap();
        // Damage only this private fixture's message B-tree after schema discovery.
        // Schema listing still works, but reading the existing table must fail.
        let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start((page - 1) * page_size)).unwrap();
        file.write_all(&[0]).unwrap();
        file.flush().unwrap();
        drop(file);
        let error = build_sessions(&reader).unwrap_err();
        assert!(error.contains("table message read failed"), "{error}");
    }

    #[test]
    fn candidate_db_paths_are_deduped() {
        let paths = candidate_db_paths("/home/u");
        let mut seen = std::collections::HashSet::new();
        for p in &paths {
            assert!(seen.insert(p.clone()), "duplicate candidate: {:?}", p);
        }
    }

    #[test]
    fn generic_session_store_preserves_parent_lifecycle_and_messages() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (
                session_id TEXT, title TEXT, cwd TEXT, parent_session_id TEXT,
                is_subagent INTEGER, status TEXT, started_at TEXT, ended_at TEXT
            );
            CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT, content TEXT);
            INSERT INTO sessions VALUES ('child', 'Research', '/repo', 'root', 1, 'failed', '2026-08-29T00:00:00Z', '2026-08-29T00:01:00Z');
            INSERT INTO messages VALUES ('m1', 'child', 'user', 'inspect');
            "#,
        )
        .unwrap();
        let sessions = build_generic_sessions(&conn, Path::new("/tmp")).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "child");
        assert_eq!(sessions[0]["parentSessionId"], "root");
        assert_eq!(sessions[0]["kind"], "subagent");
        assert_eq!(sessions[0]["status"], "failed");
        assert_eq!(sessions[0]["messages"][0]["content"], "inspect");
    }

    #[test]
    fn cursor_projection_finds_nested_composer_conversations() {
        let value = json!({
            "composerData": {
                "composerId": "cursor-1",
                "name": "Fix parser",
                "bubbles": [
                    { "bubbleId": "u1", "type": 1, "text": "fix it" },
                    { "bubbleId": "a1", "type": 2, "text": "done" }
                ]
            }
        });
        let mut sessions = Vec::new();
        collect_cursor_sessions(&value, &mut sessions);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "cursor-1");
        assert_eq!(sessions[0]["messages"][0]["role"], "user");
        assert_eq!(sessions[0]["messages"][1]["role"], "assistant");
    }

    #[test]
    fn cursor_projection_traverses_encoded_json_once() {
        let conversation = json!({
            "composerId": "cursor-encoded",
            "bubbles": [{ "bubbleId": "u1", "type": 1, "text": "inspect" }]
        });
        let value = json!({ "encoded": serde_json::to_string(&conversation).unwrap() });
        let mut sessions = Vec::new();
        collect_cursor_sessions(&value, &mut sessions);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "cursor-encoded");
    }

    #[test]
    fn public_cursor_reader_reads_sqlite_fixture() {
        let root = TestRoot::new("cursor");
        let db_path = root.0.join(".cursor/workspace/state.vscdb");
        std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE ItemTable (key TEXT, value TEXT);
            INSERT INTO ItemTable VALUES (
                'composer.chat',
                '{"composerId":"cursor-db","bubbles":[{"bubbleId":"u1","type":1,"text":"hello"}]}'
            );
            "#,
        )
        .unwrap();
        drop(conn);

        let sessions =
            read_external_agent_sessions("cursor".into(), root.0.to_string_lossy().into_owned())
                .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "cursor-db");
    }

    #[test]
    fn cursor_reader_keeps_rows_beyond_the_former_2000_row_limit() {
        let root = TestRoot::new("cursor-many-rows");
        let path = root.0.join(".cursor/state.vscdb");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("CREATE TABLE ItemTable (key TEXT, value TEXT);")
            .unwrap();
        let tx = writer.transaction().unwrap();
        for index in 0..2_005 {
            let data = json!({"composerId": format!("conversation-{index}"), "bubbles": [{"bubbleId":"u", "type":1, "text":"retained"}]});
            tx.execute(
                "INSERT INTO ItemTable VALUES (?1, ?2)",
                rusqlite::params![format!("composer-{index}"), data.to_string()],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        drop(writer);
        let sessions = read_cursor_sessions(&root.0.to_string_lossy()).unwrap();
        assert_eq!(sessions.len(), 2_005);
        assert!(sessions
            .iter()
            .any(|session| session["sessionId"] == "conversation-2004"));
    }

    #[test]
    fn cursor_reader_keeps_databases_beyond_the_former_200_database_limit() {
        let root = TestRoot::new("cursor-many-databases");
        let template = root.0.join("template.db");
        let writer = Connection::open(&template).unwrap();
        writer.execute_batch(r#"CREATE TABLE ItemTable (key TEXT, value TEXT);
            INSERT INTO ItemTable VALUES ('composer', '{"composerId":"retained","bubbles":[{"type":1,"text":"retained"}]}');"#).unwrap();
        drop(writer);
        for index in 0..201 {
            let path = root
                .0
                .join(format!(".cursor/workspace-{index:03}/state.vscdb"));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::copy(&template, path).unwrap();
        }
        let sessions = read_cursor_sessions(&root.0.to_string_lossy()).unwrap();
        assert_eq!(sessions.len(), 201);
    }

    #[test]
    fn public_cline_reader_reads_sqlite_fixture() {
        let root = TestRoot::new("cline");
        let db_path = root.0.join(".cline/storage/sessions.db");
        std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (session_id TEXT, title TEXT, cwd TEXT);
            CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT, content TEXT);
            INSERT INTO sessions VALUES ('cline-db', 'Cline task', '/repo');
            INSERT INTO messages VALUES ('m1', 'cline-db', 'user', 'hello');
            "#,
        )
        .unwrap();
        drop(conn);

        let sessions =
            read_external_agent_sessions("cline".into(), root.0.to_string_lossy().into_owned())
                .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "cline-db");
    }

    #[test]
    fn public_copilot_reader_reads_sqlite_fixture() {
        let root = TestRoot::new("copilot");
        let db_path = root.0.join(".copilot/session-store.db");
        std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (session_id TEXT, title TEXT, status TEXT);
            INSERT INTO sessions VALUES ('copilot-db', 'Copilot task', 'completed');
            "#,
        )
        .unwrap();
        drop(conn);

        let sessions = read_external_agent_sessions(
            "copilot-cli".into(),
            root.0.to_string_lossy().into_owned(),
        )
        .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "copilot-db");
    }

    #[test]
    fn public_goose_reader_preserves_order_content_and_parent_without_writing() {
        let root = TestRoot::new("goose");
        let db = root.0.join(".local/share/goose/sessions/sessions.db");
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(r#"
            CREATE TABLE sessions (id TEXT, name TEXT, working_dir TEXT, session_type TEXT, parent_session_id TEXT, model_config_json TEXT);
            CREATE TABLE messages (id INTEGER, message_id TEXT, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER, metadata_json TEXT);
            INSERT INTO sessions VALUES ('child', 'Task', '/repo', 'sub_agent', 'parent', '{"model":"test"}');
            INSERT INTO messages VALUES (2, 'm2', 'child', 'assistant', '[{"type":"text","text":"second"}]', 5, '{"userVisible":true}');
            INSERT INTO messages VALUES (1, 'm1', 'child', 'user', '[{"type":"text","text":"first"}]', 5, '{"userVisible":true}');
        "#).unwrap();
        drop(conn);
        let before = std::fs::read(&db).unwrap();
        let result =
            read_external_agent_sessions("goose".into(), root.0.to_string_lossy().into_owned())
                .unwrap();
        assert_eq!(result[0]["parent_session_id"], "parent");
        assert_eq!(
            result[0]["_cognia_store"],
            ".local/share/goose/sessions/sessions.db"
        );
        assert_eq!(result[0]["model_config"]["model"], "test");
        assert_eq!(result[0]["conversation"][0]["id"], "m1");
        assert_eq!(result[0]["conversation"][1]["content"][0]["text"], "second");
        assert_eq!(before, std::fs::read(db).unwrap());
        let conn =
            Connection::open(root.0.join(".local/share/goose/sessions/sessions.db")).unwrap();
        conn.execute(
            "UPDATE messages SET content_json = 'corrupt' WHERE id = 1",
            [],
        )
        .unwrap();
        drop(conn);
        let error =
            read_external_agent_sessions("goose".into(), root.0.to_string_lossy().into_owned())
                .unwrap_err();
        assert!(error.contains("content_json must be a valid JSON array"));
        let conn =
            Connection::open(root.0.join(".local/share/goose/sessions/sessions.db")).unwrap();
        conn.execute(
            "UPDATE messages SET content_json = '[]', metadata_json = 'corrupt' WHERE id = 1",
            [],
        )
        .unwrap();
        drop(conn);
        let error =
            read_external_agent_sessions("goose".into(), root.0.to_string_lossy().into_owned())
                .unwrap_err();
        assert!(error.contains("metadata_json must be a valid JSON object"));
    }

    #[test]
    fn public_readers_report_corrupt_and_changed_schema_databases() {
        let cursor_root = TestRoot::new("cursor-corrupt");
        let cursor_db = cursor_root.0.join(".cursor/state.vscdb");
        std::fs::create_dir_all(cursor_db.parent().unwrap()).unwrap();
        std::fs::write(&cursor_db, b"not sqlite").unwrap();
        let cursor_error = read_external_agent_sessions(
            "cursor".into(),
            cursor_root.0.to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert!(cursor_error.contains("state.vscdb"));

        let cline_root = TestRoot::new("cline-schema");
        let cline_db = cline_root.0.join(".cline/sessions.db");
        std::fs::create_dir_all(cline_db.parent().unwrap()).unwrap();
        let conn = Connection::open(&cline_db).unwrap();
        conn.execute_batch("CREATE TABLE unexpected (id TEXT);")
            .unwrap();
        drop(conn);
        let cline_error = read_external_agent_sessions(
            "cline".into(),
            cline_root.0.to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert!(cline_error.contains("sessions table not found"));
    }

    #[test]
    fn external_store_reader_rejects_unregistered_sources() {
        let result = read_external_agent_sessions("unknown".into(), "/tmp".into());
        assert!(result.is_err());
    }

    #[test]
    fn read_blob_base64_accepts_only_sha256_digests_under_confined_blobs_dir() {
        let root = TestRoot::new("omp-blobs");
        let blobs_dir = root.0.join(".omp/agent/blobs");
        let sessions_dir = root.0.join(".omp/agent/sessions");
        std::fs::create_dir_all(&blobs_dir).unwrap();
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let digest = "a".repeat(64);
        let blob_path = blobs_dir.join(&digest);
        std::fs::write(&blob_path, b"hello").unwrap();

        let trusted = vec![blobs_dir.clone(), sessions_dir.clone()];
        match session_history_fs(
            SessionHistoryFsOperation::ReadBlobBase64,
            &blob_path,
            &trusted,
        )
        .expect("valid blob")
        {
            SessionHistoryFsResult::Blob { base64 } => assert_eq!(base64, "aGVsbG8="),
            other => panic!("unexpected variant: {other:?}"),
        }

        let not_digest = blobs_dir.join("auth.json");
        std::fs::write(&not_digest, b"{}").unwrap();
        assert!(session_history_fs(
            SessionHistoryFsOperation::ReadBlobBase64,
            &not_digest,
            &trusted
        )
        .is_err());

        let wrong_parent = sessions_dir.join(&digest);
        std::fs::write(&wrong_parent, b"hello").unwrap();
        assert!(session_history_fs(
            SessionHistoryFsOperation::ReadBlobBase64,
            &wrong_parent,
            &trusted
        )
        .is_err());
    }

    #[test]
    fn opencode_reader_merges_legacy_and_v2_4_session_part_tables_in_ordinal_order() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
            CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, time_created INTEGER, time_updated INTEGER);
            CREATE TABLE session_message (id TEXT, session_id TEXT, role TEXT, time_created INTEGER, time_updated INTEGER);
            CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, text TEXT, time_updated INTEGER);
            CREATE TABLE session_part (id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, text TEXT, time_updated INTEGER);
            INSERT INTO session VALUES ('s1', 'Hybrid', '/repo', 100, 300);
            INSERT INTO message VALUES ('m1', 's1', 'user', 100, 100);
            INSERT INTO message VALUES ('m2', 's1', 'assistant', 200, 200);
            INSERT INTO session_message VALUES ('m2', 's1', 'assistant', 200, 250);
            INSERT INTO session_message VALUES ('m3', 's1', 'assistant', 300, 300);
            INSERT INTO part VALUES ('p1', 'm1', 'text', 'hello', 100);
            INSERT INTO part VALUES ('p2', 'm2', 'text', 'old-reply', 200);
            INSERT INTO session_part VALUES ('p2', 'm2', 0, 'text', 'updated-reply', 250);
            INSERT INTO session_part VALUES ('p_b', 'm3', 1, 'text', 'second-by-ordinal', 300);
            INSERT INTO session_part VALUES ('p_a', 'm3', 0, 'text', 'first-by-ordinal', 300);
            ",
        )
        .unwrap();

        let sessions = build_sessions(&conn).expect("merged sessions");
        assert_eq!(sessions.len(), 1);
        let msgs = sessions[0]["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0]["parts"][0]["text"], "hello");
        assert_eq!(msgs[1]["parts"].as_array().unwrap().len(), 1);
        assert_eq!(msgs[1]["parts"][0]["text"], "updated-reply");
        let m3_parts = msgs[2]["parts"].as_array().unwrap();
        assert_eq!(m3_parts.len(), 2);
        assert_eq!(m3_parts[0]["text"], "first-by-ordinal");
        assert_eq!(m3_parts[1]["text"], "second-by-ordinal");
    }

    #[test]
    fn opencode_reader_ignores_unrelated_tables_like_participant_and_message_draft() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE session (id TEXT, title TEXT);
            CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, created_at INTEGER);
            CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, text TEXT);
            CREATE TABLE participant (id TEXT, message_id TEXT, text TEXT);
            CREATE TABLE message_draft (id TEXT, session_id TEXT, role TEXT, created_at INTEGER);
            INSERT INTO session VALUES ('s1', 'Clean');
            INSERT INTO message VALUES ('m1', 's1', 'user', 10);
            INSERT INTO part VALUES ('p1', 'm1', 'text', 'real');
            INSERT INTO participant VALUES ('p1', 'm1', 'polluted');
            INSERT INTO message_draft VALUES ('m2', 's1', 'assistant', 20);
            ",
        )
        .unwrap();

        let sessions = build_sessions(&conn).unwrap();
        assert_eq!(sessions.len(), 1);
        let msgs = sessions[0]["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["parts"][0]["text"], "real");
    }

    #[test]
    fn read_text_decompresses_zstd_codex_rollout_and_enforces_size_limit() {
        let root = TestRoot::new("codex-zst");
        let archived_dir = root.0.join(".codex/archived_sessions");
        std::fs::create_dir_all(&archived_dir).unwrap();
        let compressed_path = archived_dir.join("rollout-2026-01-01-a.jsonl.zst");
        let raw_line = r#"{"type":"session_meta","payload":{"id":"cx-zst"}}"#;
        let encoded = zstd::stream::encode_all(raw_line.as_bytes(), 1).unwrap();
        std::fs::write(&compressed_path, encoded).unwrap();

        let trusted = vec![archived_dir.clone()];
        match session_history_fs(
            SessionHistoryFsOperation::ReadText,
            &compressed_path,
            &trusted,
        )
        .expect("compressed rollout should read")
        {
            SessionHistoryFsResult::Text { content } => assert_eq!(content, raw_line),
            other => panic!("unexpected variant: {other:?}"),
        }

        // Plain `.zst` without `.jsonl.zst` must remain rejected.
        let other_zst = archived_dir.join("secret.txt.zst");
        std::fs::write(&other_zst, b"nope").unwrap();
        assert!(
            session_history_fs(SessionHistoryFsOperation::ReadText, &other_zst, &trusted).is_err()
        );

        // Bounded reader rejects payloads exceeding the limit.
        let oversized = vec![b'x'; 32];
        let err = read_bounded_utf8(&oversized[..], 16).unwrap_err();
        assert!(err.contains("exceeds maximum allowed size"));
    }

    #[test]
    fn check_resume_cwd_exists_allows_ordinary_project_dirs_and_rejects_traversal() {
        let root = TestRoot::new("resume-cwd");
        let repo_dir = root.0.join("ordinary-project");
        let file_path = repo_dir.join("README.md");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::write(&file_path, b"hi").unwrap();

        assert_eq!(check_resume_cwd_exists(&repo_dir).unwrap(), true);
        assert_eq!(check_resume_cwd_exists(&file_path).unwrap(), false);
        assert_eq!(
            check_resume_cwd_exists(&root.0.join("missing-repo")).unwrap(),
            false
        );
        assert!(check_resume_cwd_exists(Path::new("relative/repo")).is_err());
        assert!(check_resume_cwd_exists(&repo_dir.join("../escape")).is_err());
    }

    #[test]
    fn opencode_summary_reader_skips_part_table_and_counts_messages() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
            CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, time_created INTEGER, time_updated INTEGER);
            INSERT INTO session VALUES ('s1', 'Fast List', '/repo', 100, 200);
            INSERT INTO message VALUES ('m1', 's1', 'user', 100, 150);
            INSERT INTO message VALUES ('m2', 's1', 'assistant', 160, 250);
            ",
        )
        .unwrap();

        let summaries = build_session_summaries(&conn).expect("summaries without part table");
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0]["id"], "s1");
        assert_eq!(summaries[0]["title"], "Fast List");
        assert_eq!(summaries[0]["messageCount"], 2);
        assert_eq!(summaries[0]["updatedAt"], 250);
    }

    #[test]
    fn opencode_v2_6_schema_prefers_session_v2_over_codemode_repl_session_and_reads_v2_rows() {
        let conn = Connection::open_in_memory().unwrap();
        // Mirrors OpenCode v2.6.4 creation order: codemode_repl_session, session_asset,
        // and session_inbox appear BEFORE session_v2 in sqlite_master.
        conn.execute_batch(
            "
            CREATE TABLE codemode_repl_session (session_id TEXT PRIMARY KEY, state TEXT);
            CREATE TABLE session_asset (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
            CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, payload TEXT);
            CREATE TABLE session_v2 (
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                directory TEXT,
                title TEXT,
                model TEXT,
                time_created INTEGER,
                time_updated INTEGER
            );
            CREATE TABLE session_message (
                id TEXT PRIMARY KEY,
                session_id TEXT,
                type TEXT,
                seq INTEGER,
                time_created INTEGER,
                time_updated INTEGER,
                data TEXT
            );
            CREATE TABLE session_part (
                id TEXT PRIMARY KEY,
                message_id TEXT,
                session_id TEXT,
                ordinal INTEGER,
                type TEXT,
                call_id TEXT,
                time_created INTEGER,
                time_updated INTEGER,
                data TEXT
            );
            INSERT INTO codemode_repl_session VALUES ('s_v2', '{}');
            INSERT INTO session_v2 VALUES (
                's_v2',
                NULL,
                '/repo/v2',
                'V2 Session',
                '{\"providerID\":\"anthropic\",\"id\":\"claude-sonnet-5-5\"}',
                1000,
                2000
            );
            INSERT INTO session_message VALUES (
                'm_user',
                's_v2',
                'user',
                1,
                1000,
                1000,
                '{\"text\":\"Explain the parser\"}'
            );
            INSERT INTO session_message VALUES (
                'm_asst',
                's_v2',
                'assistant',
                2,
                1500,
                2000,
                '{\"model\":{\"providerID\":\"anthropic\",\"id\":\"claude-sonnet-5-5\"},\"cost\":0.01,\"tokens\":{\"input\":100,\"output\":40,\"reasoning\":10,\"cache\":{\"read\":0,\"write\":0}}}'
            );
            INSERT INTO session_part VALUES (
                'p_text',
                'm_asst',
                's_v2',
                0,
                'text',
                NULL,
                1500,
                1500,
                '{\"type\":\"text\",\"text\":\"Here is how it works.\"}'
            );
            INSERT INTO session_part VALUES (
                'p_tool',
                'm_asst',
                's_v2',
                1,
                'tool',
                'call_9',
                1600,
                1600,
                '{\"type\":\"tool\",\"id\":\"call_9\",\"name\":\"shell\",\"state\":{\"status\":\"completed\",\"input\":{\"command\":\"ls\"},\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'
            );
            ",
        )
        .unwrap();

        let summaries = build_session_summaries(&conn).expect("v2.6 summaries");
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0]["id"], "s_v2");
        assert_eq!(summaries[0]["model"], "anthropic/claude-sonnet-5-5");
        assert_eq!(summaries[0]["messageCount"], 2);

        let sessions = build_sessions(&conn).expect("v2.6 sessions");
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "s_v2");
        assert_eq!(sessions[0]["cwd"], "/repo/v2");
        assert_eq!(sessions[0]["model"], "anthropic/claude-sonnet-5-5");
        let msgs = sessions[0]["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[0]["parts"][0]["text"], "Explain the parser");
        assert_eq!(msgs[1]["role"], "assistant");
        assert_eq!(msgs[1]["model"], "anthropic/claude-sonnet-5-5");
        assert_eq!(msgs[1]["parts"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn candidate_db_paths_honors_opencode_db_override_and_skips_memory() {
        let abs = candidate_db_paths_with_env("/home/u", Some("/var/oc/custom.db"), None);
        assert_eq!(abs[0], PathBuf::from("/var/oc/custom.db"));

        let rel = candidate_db_paths_with_env("/home/u", Some("alt.db"), Some("/xdg/data"));
        assert_eq!(rel[0], PathBuf::from("/xdg/data/opencode/alt.db"));

        let mem = candidate_db_paths_with_env("/home/u", Some(":memory:"), None);
        assert!(!mem.iter().any(|p| p.to_string_lossy().contains(":memory:")));
    }
}
