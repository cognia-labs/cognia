//! Desktop half of the `list_pi_sessions` host command (ADR-0119).
//!
//! Pi's RPC protocol has no session listing (`switch_session` takes a path
//! the caller must already know), and the renderer cannot read the disk. So
//! the host reads Pi's own store the way Pi's `SessionManager.list` does:
//! `<sessions root>/<encoded cwd>/*.jsonl`, header line first, last
//! `session_info` entry for the display name. The sessions root comes from the
//! shared vendor-root table (`$PI_CODING_AGENT_SESSION_DIR`, else
//! `<$PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions`), the same one the session
//! importer reads, so a relocated store is listed where Pi writes it. Nothing
//! is written, and message bodies never leave this module. The CLI's answer is
//! `cli/src/agent/tool-host/pi-sessions.ts`, and both emit the same record shape.

use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiSessionRecord {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// Files larger than this keep their header but skip the name scan.
const NAME_SCAN_LIMIT: u64 = 16 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 1024 * 1024;

fn validate_override_dir(raw: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(raw.trim());
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("Pi session directory override must be absolute without '..'".to_string());
    }
    Ok(path)
}

/// Pi's session store, from the shared vendor-root table or an explicit config override.
fn pi_sessions_root(agent_dir: Option<&str>, session_dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(dir) = session_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return validate_override_dir(dir);
    }
    if let Some(dir) = agent_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(validate_override_dir(dir)?.join("sessions"));
    }
    let dir = crate::agents::paths::vendor_roots().pi_session_dir;
    if dir.is_empty() {
        Err("no home directory".to_string())
    } else {
        Ok(PathBuf::from(dir))
    }
}

fn normalize_cwd(cwd: &str) -> String {
    let trimmed = cwd.trim();
    if trimmed == "/" || trimmed == "\\" {
        return trimmed.to_string();
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.ends_with(':') && stripped.len() == 2 {
        format!("{stripped}\\")
    } else if stripped.is_empty() {
        trimmed.to_string()
    } else {
        stripped.to_string()
    }
}

fn canonical_or_normalized_cwd(cwd: &str) -> String {
    let normalized = normalize_cwd(cwd);
    std::fs::canonicalize(&normalized)
        .ok()
        .map(|p| normalize_cwd(&p.to_string_lossy()))
        .unwrap_or(normalized)
}

/// Pi's session directory name for a working directory (`session-manager.js`).
pub fn pi_session_dir_name(cwd: &str) -> String {
    let normalized = normalize_cwd(cwd);
    let trimmed = normalized
        .strip_prefix('/')
        .or_else(|| normalized.strip_prefix('\\'))
        .unwrap_or(&normalized);
    let encoded: String = trimmed
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c == ':' {
                '-'
            } else {
                c
            }
        })
        .collect();
    format!("--{encoded}--")
}

fn parse_header(line: &str) -> Option<(String, Option<String>, Option<String>)> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("type")?.as_str()? != "session" {
        return None;
    }
    let id = value.get("id")?.as_str()?.to_string();
    if id.is_empty() {
        return None;
    }
    let cwd = value
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let created = value
        .get("timestamp")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Some((id, cwd, created))
}

fn read_header_and_name(
    path: &Path,
    file_len: u64,
) -> Result<Option<((String, Option<String>, Option<String>), Option<String>)>, String> {
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed to open Pi session {}: {e}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line_buf = Vec::new();
    let mut scanned = 0usize;
    let mut header = None;
    while scanned < MAX_HEADER_BYTES {
        line_buf.clear();
        let read = reader
            .read_until(b'\n', &mut line_buf)
            .map_err(|e| format!("failed to read Pi session {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        scanned += read;
        let line = String::from_utf8_lossy(&line_buf);
        if line.trim().is_empty() {
            continue;
        }
        header = parse_header(&line);
        break;
    }
    let Some(parsed_header) = header else {
        return Ok(None);
    };
    if file_len > NAME_SCAN_LIMIT {
        return Ok(Some((parsed_header, None)));
    }
    let mut name = None;
    loop {
        line_buf.clear();
        let Ok(read) = reader.read_until(b'\n', &mut line_buf) else {
            break;
        };
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&line_buf);
        if !line.contains("\"session_info\"") {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
            if v.get("type").and_then(|t| t.as_str()) == Some("session_info") {
                if let Some(n) = v
                    .get("name")
                    .and_then(|n| n.as_str())
                    .filter(|n| !n.is_empty())
                {
                    name = Some(n.to_string());
                }
            }
        }
    }
    Ok(Some((parsed_header, name)))
}

fn read_records_checked(
    dir: &Path,
    cwd_filter: Option<(&str, &str)>,
) -> Result<Vec<PiSessionRecord>, String> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(out);
        }
        Err(e) => {
            return Err(format!(
                "failed to read Pi sessions directory {}: {e}",
                dir.display()
            ));
        }
    };
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read Pi session entry: {e}"))?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("failed to stat Pi session {}: {e}", path.display())),
        };
        if !meta.is_file() {
            continue;
        }
        let Some(((id, cwd, created), name)) = read_header_and_name(&path, meta.len())? else {
            continue;
        };
        if let Some((normalized_filter, canonical_filter)) = cwd_filter {
            match cwd.as_deref() {
                Some(c)
                    if normalize_cwd(c) == normalized_filter
                        || canonical_or_normalized_cwd(c) == canonical_filter => {}
                _ => continue,
            }
        }
        let updated = meta.modified().ok().map(|t| {
            chrono::DateTime::<chrono::Utc>::from(t)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        });
        out.push(PiSessionRecord {
            id,
            cwd,
            name,
            created_at: created,
            updated_at: updated,
        });
    }
    Ok(out)
}

pub fn list_in_sessions_root_checked(
    root: &Path,
    cwd: Option<&str>,
) -> Result<Vec<PiSessionRecord>, String> {
    let mut records = match cwd {
        Some(cwd) => {
            let normalized = normalize_cwd(cwd);
            let canonical = canonical_or_normalized_cwd(cwd);
            let filter = Some((normalized.as_str(), canonical.as_str()));
            let mut dir_names = vec![pi_session_dir_name(&normalized)];
            let canonical_dir = pi_session_dir_name(&canonical);
            if !dir_names.contains(&canonical_dir) {
                dir_names.push(canonical_dir);
            }
            let mut seen = std::collections::HashSet::new();
            let mut merged = Vec::new();
            for dir_name in dir_names {
                for record in read_records_checked(&root.join(dir_name), filter)? {
                    if seen.insert(record.id.clone()) {
                        merged.push(record);
                    }
                }
            }
            merged
        }
        None => match std::fs::read_dir(root) {
            Ok(entries) => {
                let mut merged = Vec::new();
                for entry in entries {
                    let entry =
                        entry.map_err(|e| format!("failed to read Pi sessions root: {e}"))?;
                    if entry.path().is_dir() {
                        merged.extend(read_records_checked(&entry.path(), None)?);
                    }
                }
                merged
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                Vec::new()
            }
            Err(e) => {
                return Err(format!(
                    "failed to read Pi sessions root {}: {e}",
                    root.display()
                ))
            }
        },
    };
    records.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(records)
}

/// Sessions for one working directory, or for every directory when `cwd` is
/// absent. Newest activity first.
pub fn list_in_sessions_root(root: &Path, cwd: Option<&str>) -> Vec<PiSessionRecord> {
    list_in_sessions_root_checked(root, cwd).unwrap_or_default()
}

#[tauri::command]
pub fn list_pi_sessions(
    cwd: Option<String>,
    agent_dir: Option<String>,
    session_dir: Option<String>,
) -> Result<Vec<PiSessionRecord>, String> {
    let root = pi_sessions_root(agent_dir.as_deref(), session_dir.as_deref())?;
    let cwd = cwd.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    list_in_sessions_root_checked(&root, cwd.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, cwd: &str, file: &str, lines: &[&str]) {
        let dir = root.join(pi_session_dir_name(cwd));
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(dir.join(file), format!("{}\n", lines.join("\n"))).expect("write");
    }

    #[test]
    fn encodes_like_pi() {
        assert_eq!(
            pi_session_dir_name("/Users/me/Project/app"),
            "--Users-me-Project-app--"
        );
        assert_eq!(pi_session_dir_name("C:\\work\\x"), "--C--work-x--");
    }

    #[test]
    fn reads_header_and_last_name_scoped_to_cwd() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cwd = "/w/one";
        write(
            tmp.path(),
            cwd,
            "a.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"id-a","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/one"}"#,
                r#"{"type":"session_info","id":"x","parentId":null,"name":"first"}"#,
                r#"{"type":"message","id":"y","parentId":"x","message":{"role":"user","content":"hi"}}"#,
                r#"{"type":"session_info","id":"z","parentId":"y","name":"final"}"#,
            ],
        );
        write(
            tmp.path(),
            cwd,
            "moved.jsonl",
            &[r#"{"type":"session","id":"id-m","cwd":"/w/other"}"#],
        );
        write(
            tmp.path(),
            cwd,
            "junk.jsonl",
            &[r#"{"type":"message","id":"n"}"#],
        );
        write(
            tmp.path(),
            "/w/other",
            "b.jsonl",
            &[r#"{"type":"session","id":"id-b","cwd":"/w/other"}"#],
        );

        let scoped = list_in_sessions_root(tmp.path(), Some(cwd));
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "id-a");
        assert_eq!(scoped[0].name.as_deref(), Some("final"));
        assert_eq!(
            scoped[0].created_at.as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        assert!(scoped[0].updated_at.is_some());

        let mut all: Vec<String> = list_in_sessions_root(tmp.path(), None)
            .into_iter()
            .map(|r| r.id)
            .collect();
        all.sort();
        assert_eq!(all, vec!["id-a", "id-b", "id-m"]);
    }

    #[test]
    fn a_missing_store_is_empty_not_an_error() {
        let tmp = tempfile::tempdir().expect("tempdir");
        assert!(list_in_sessions_root(&tmp.path().join("absent"), Some("/x")).is_empty());
    }

    #[test]
    fn keeps_valid_header_when_body_contains_invalid_utf8_and_normalizes_trailing_slash() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().join(pi_session_dir_name("/w/project/"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let mut raw =
            br#"{"type":"session","version":3,"id":"id-raw","cwd":"/w/project"}"#.to_vec();
        raw.push(b'\n');
        raw.extend_from_slice(&[0xff, 0xfe, b'\n']);
        std::fs::write(dir.join("raw.jsonl"), raw).expect("write");

        let found = list_in_sessions_root_checked(tmp.path(), Some("/w/project/")).expect("list");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "id-raw");
    }
}
