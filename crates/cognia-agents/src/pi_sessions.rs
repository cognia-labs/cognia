//! Host-neutral Pi on-disk session listing (`list_pi_sessions`, ADR-0119).
//!
//! Pi's RPC protocol has no session listing (`switch_session` takes a path
//! the caller must already know), and the renderer cannot read the disk. So
//! both desktop and headless Hosts read Pi's own store the way Pi's
//! `SessionManager.list` / `findById` do:
//!
//! - Default storage: `<$PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/--<encoded-cwd>--/*.jsonl`
//! - Custom storage (`$PI_CODING_AGENT_SESSION_DIR` or `session_dir` override):
//!   `<session_dir>/*.jsonl` flat, filtered by `header.cwd` (with deduplicated
//!   fallback into `--<encoded-cwd>--` subdirectories for legacy layouts)
//!
//! Only header lines and the last `session_info` display name are read; message
//! bodies never leave this module and nothing is written.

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

#[derive(Debug, Clone)]
struct PiSessionsStore {
    root: PathBuf,
    /// Pi writes `.jsonl` files flat directly inside a custom `--session-dir` /
    /// `PI_CODING_AGENT_SESSION_DIR` (filtering by `header.cwd`), whereas default
    /// storage groups files under `<agent-dir>/sessions/--<encoded-cwd>--/`.
    is_custom_session_dir: bool,
}

fn expand_leading_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        if let Some(home) = dirs::home_dir() {
            if trimmed == "~" {
                return home;
            }
            return home.join(&trimmed[2..]);
        }
    }
    PathBuf::from(trimmed)
}

fn validate_override_dir(raw: &str) -> Result<PathBuf, String> {
    let path = expand_leading_tilde(raw);
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("Pi session directory override must be absolute without '..'".to_string());
    }
    Ok(path)
}

fn read_settings_session_dir(settings_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(settings_path).ok()?;
    let parsed: serde_json::Value =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    parsed
        .get("sessionDir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn resolve_settings_session_dir(raw: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let expanded = expand_leading_tilde(raw);
    if expanded.is_absolute() {
        return Some(expanded);
    }
    cwd.map(|base| Path::new(base).join(expanded))
}

/// The `sessionDir` of the user's `<agent_dir>/settings.json`, for a scan that
/// runs outside any project: a relative one has nothing to start from there.
///
/// The caller opens this directory to the history reader, so one that holds the
/// whole home directory is refused. `readPiConfiguredSessionDir` in
/// `lib/session-import/adapters/pi.ts` accepts the same values.
pub fn configured_session_dir(agent_dir: &Path) -> Option<PathBuf> {
    let raw = read_settings_session_dir(&agent_dir.join("settings.json"))?;
    let dir = validate_override_dir(&raw).ok()?;
    let holds_home = dirs::home_dir().is_some_and(|home| home.starts_with(&dir));
    (!holds_home).then_some(dir)
}

/// Pi's session store, following Pi 1.10.0 precedence:
/// `--session-dir` override > `PI_CODING_AGENT_SESSION_DIR` > project
/// `<cwd>/.pi/settings.json` `sessionDir` > global `<agent-dir>/settings.json`
/// `sessionDir` > `<agent-dir>/sessions`.
fn pi_sessions_store(
    cwd: Option<&str>,
    agent_dir: Option<&str>,
    session_dir: Option<&str>,
) -> Result<PiSessionsStore, String> {
    if let Some(dir) = session_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(PiSessionsStore {
            root: validate_override_dir(dir)?,
            is_custom_session_dir: true,
        });
    }
    let explicit_agent_dir = agent_dir.map(str::trim).filter(|s| !s.is_empty());
    let resolved_agent_dir = if let Some(dir) = explicit_agent_dir {
        validate_override_dir(dir)?
    } else {
        let env_session_dir = std::env::var("PI_CODING_AGENT_SESSION_DIR")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        if let Some(dir) = env_session_dir {
            return Ok(PiSessionsStore {
                root: expand_leading_tilde(&dir),
                is_custom_session_dir: true,
            });
        }
        let vendor = crate::paths::vendor_roots();
        if vendor.pi_agent_dir.is_empty() {
            if vendor.pi_session_dir.is_empty() {
                return Err("no home directory".to_string());
            }
            return Ok(PiSessionsStore {
                root: expand_leading_tilde(&vendor.pi_session_dir),
                is_custom_session_dir: false,
            });
        }
        expand_leading_tilde(&vendor.pi_agent_dir)
    };

    let expanded_cwd = cwd.map(expand_leading_tilde);
    if let Some(ref work_dir) = expanded_cwd {
        if let Some(raw) =
            read_settings_session_dir(&work_dir.join(".pi").join("settings.json"))
        {
            if let Some(resolved) =
                resolve_settings_session_dir(&raw, work_dir.to_str())
            {
                return Ok(PiSessionsStore {
                    root: resolved,
                    is_custom_session_dir: true,
                });
            }
        }
    }

    if let Some(raw) = read_settings_session_dir(&resolved_agent_dir.join("settings.json")) {
        if let Some(resolved) =
            resolve_settings_session_dir(&raw, expanded_cwd.as_deref().and_then(Path::to_str))
        {
            return Ok(PiSessionsStore {
                root: resolved,
                is_custom_session_dir: true,
            });
        }
    }

    Ok(PiSessionsStore {
        root: resolved_agent_dir.join("sessions"),
        is_custom_session_dir: false,
    })
}

fn normalize_cwd(cwd: &str) -> String {
    let expanded = expand_leading_tilde(cwd);
    let raw = expanded.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed == "/" || trimmed == "\\" {
        return trimmed.to_string();
    }
    // Collapse redundant separators and `.`/`..` segments lexically without
    // touching the filesystem (preserving UNC prefixes, drive roots, and leading `..`).
    let is_unc = trimmed.starts_with("\\\\");
    let is_windows_style = is_unc
        || trimmed.as_bytes().get(1) == Some(&b':')
        || (trimmed.contains('\\') && !trimmed.contains('/'));
    if is_windows_style {
        let normalized_sep = trimmed.replace('/', "\\");
        let (prefix, rest) = if is_unc {
            ("\\\\", normalized_sep.trim_start_matches('\\'))
        } else if normalized_sep.as_bytes().get(1) == Some(&b':') {
            (&normalized_sep[..2], normalized_sep[2..].trim_start_matches('\\'))
        } else {
            ("", normalized_sep.as_str())
        };
        let mut parts: Vec<&str> = Vec::new();
        for seg in rest.split('\\') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                if !parts.is_empty() && parts.last() != Some(&"..") {
                    parts.pop();
                } else if prefix.is_empty() {
                    parts.push("..");
                }
                continue;
            }
            parts.push(seg);
        }
        return if is_unc {
            format!("\\\\{}", parts.join("\\"))
        } else if prefix.is_empty() {
            parts.join("\\")
        } else if parts.is_empty() {
            format!("{prefix}\\")
        } else {
            format!("{prefix}\\{}", parts.join("\\"))
        };
    }
    let leading_slash = trimmed.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !parts.is_empty() && parts.last() != Some(&"..") {
                parts.pop();
            } else if !leading_slash {
                parts.push("..");
            }
            continue;
        }
        parts.push(seg);
    }
    if leading_slash {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    }
}

fn cwds_match(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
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

enum HeaderLineVerdict {
    Session((String, Option<String>, Option<String>)),
    NonSessionJson,
    Malformed,
}

fn classify_header_line(line: &str) -> HeaderLineVerdict {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
        return HeaderLineVerdict::Malformed;
    };
    if value.get("type").and_then(|v| v.as_str()) != Some("session") {
        return HeaderLineVerdict::NonSessionJson;
    }
    let Some(id) = value.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return HeaderLineVerdict::NonSessionJson;
    };
    let cwd = value
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let created = value
        .get("timestamp")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    HeaderLineVerdict::Session((id.to_string(), cwd, created))
}

fn parse_rfc3339_ms(raw: &str) -> Option<(i64, String)> {
    let dt = chrono::DateTime::parse_from_rfc3339(raw.trim()).ok()?;
    let utc = dt.with_timezone(&chrono::Utc);
    Some((
        utc.timestamp_millis(),
        utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    ))
}

fn extract_message_timestamp_ms(v: &serde_json::Value) -> Option<(i64, String)> {
    if v.get("type").and_then(|t| t.as_str()) != Some("message") {
        return None;
    }
    let role = v
        .get("message")
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())?;
    if role != "user" && role != "assistant" {
        return None;
    }
    // Prefer numeric `message.timestamp` (matching Pi's `buildSessionInfo`),
    // falling back to RFC3339 `entry.timestamp`.
    if let Some(ms) = v
        .get("message")
        .and_then(|m| m.get("timestamp"))
        .and_then(|t| t.as_i64())
    {
        if let Some(dt) = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms) {
            return Some((ms, dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
        }
    }
    v.get("timestamp")
        .and_then(|t| t.as_str())
        .and_then(parse_rfc3339_ms)
}

fn read_header_and_name(
    path: &Path,
    file_len: u64,
) -> Result<
    Option<(
        (String, Option<String>, Option<String>),
        Option<String>,
        Option<String>,
    )>,
    String,
> {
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
        // Match Pi's `readSessionHeader`: skip blank/malformed lines, but stop
        // immediately on the first valid non-session JSON line.
        match classify_header_line(&line) {
            HeaderLineVerdict::Session(parsed) => {
                header = Some(parsed);
                break;
            }
            HeaderLineVerdict::NonSessionJson => return Ok(None),
            HeaderLineVerdict::Malformed => continue,
        }
    }
    let Some(parsed_header) = header else {
        return Ok(None);
    };
    if file_len > NAME_SCAN_LIMIT {
        return Ok(Some((parsed_header, None, None)));
    }
    let mut name = None;
    let mut last_message: Option<(i64, String)> = None;
    loop {
        line_buf.clear();
        let Ok(read) = reader.read_until(b'\n', &mut line_buf) else {
            break;
        };
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&line_buf);
        let check_info = line.contains("\"session_info\"");
        let check_msg = line.contains("\"message\"");
        if !check_info && !check_msg {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
            if check_info && v.get("type").and_then(|t| t.as_str()) == Some("session_info") {
                name = v
                    .get("name")
                    .and_then(|n| n.as_str())
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(str::to_string);
            } else if check_msg {
                if let Some((ms, iso)) = extract_message_timestamp_ms(&v) {
                    if last_message.as_ref().is_none_or(|(prev_ms, _)| ms > *prev_ms) {
                        last_message = Some((ms, iso));
                    }
                }
            }
        }
    }
    Ok(Some((
        parsed_header,
        name,
        last_message.map(|(_, iso)| iso),
    )))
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
        let Some(((id, cwd, created), name, last_message_ts)) =
            read_header_and_name(&path, meta.len())?
        else {
            continue;
        };
        if let Some((normalized_filter, canonical_filter)) = cwd_filter {
            match cwd.as_deref() {
                Some(c)
                    if cwds_match(&normalize_cwd(c), normalized_filter)
                        || cwds_match(&canonical_or_normalized_cwd(c), canonical_filter) => {}
                _ => continue,
            }
        }
        let mtime = meta.modified().ok().map(|t| {
            chrono::DateTime::<chrono::Utc>::from(t)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        });
        let created_normalized = created
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .map(|(_, iso)| iso);
        let updated = last_message_ts.or(created_normalized).or(mtime);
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

fn push_unique_records(
    seen: &mut std::collections::HashSet<String>,
    records: &mut Vec<PiSessionRecord>,
    batch: Vec<PiSessionRecord>,
) {
    for record in batch {
        if seen.insert(record.id.clone()) {
            records.push(record);
        }
    }
}

fn list_in_sessions_store_checked(
    store: &PiSessionsStore,
    cwd: Option<&str>,
) -> Result<Vec<PiSessionRecord>, String> {
    let root = &store.root;
    let mut seen = std::collections::HashSet::new();
    let mut records = Vec::new();
    match cwd {
        Some(cwd) => {
            let normalized = normalize_cwd(cwd);
            let canonical = canonical_or_normalized_cwd(cwd);
            let filter = Some((normalized.as_str(), canonical.as_str()));
            // Real Pi stores `.jsonl` files flat directly inside a custom
            // `--session-dir` / `PI_CODING_AGENT_SESSION_DIR`, filtered by `header.cwd`.
            if store.is_custom_session_dir {
                push_unique_records(&mut seen, &mut records, read_records_checked(root, filter)?);
            }
            let mut dir_names = vec![pi_session_dir_name(&normalized)];
            let canonical_dir = pi_session_dir_name(&canonical);
            if !dir_names.contains(&canonical_dir) {
                dir_names.push(canonical_dir);
            }
            if let Ok(target) = std::fs::read_link(&normalized) {
                let resolved_link = if target.is_absolute() {
                    target
                } else {
                    Path::new(&normalized)
                        .parent()
                        .unwrap_or_else(|| Path::new("/"))
                        .join(target)
                };
                let link_dir = pi_session_dir_name(&resolved_link.to_string_lossy());
                if !dir_names.contains(&link_dir) {
                    dir_names.push(link_dir);
                }
            }
            for dir_name in &dir_names {
                push_unique_records(
                    &mut seen,
                    &mut records,
                    read_records_checked(&root.join(dir_name), filter)?,
                );
            }
            if records.is_empty() && normalized != canonical {
                if let Ok(entries) = std::fs::read_dir(root) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if !dir_names.contains(&name) && entry.path().is_dir() {
                            push_unique_records(
                                &mut seen,
                                &mut records,
                                read_records_checked(&entry.path(), filter)?,
                            );
                        }
                    }
                }
            }
        }
        None => {
            if store.is_custom_session_dir {
                push_unique_records(&mut seen, &mut records, read_records_checked(root, None)?);
            }
            match std::fs::read_dir(root) {
                Ok(entries) => {
                    for entry in entries {
                        let entry =
                            entry.map_err(|e| format!("failed to read Pi sessions root: {e}"))?;
                        if entry.path().is_dir() {
                            push_unique_records(
                                &mut seen,
                                &mut records,
                                read_records_checked(&entry.path(), None)?,
                            );
                        }
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) => {}
                Err(e) => {
                    return Err(format!(
                        "failed to read Pi sessions root {}: {e}",
                        root.display()
                    ))
                }
            }
        }
    }
    records.sort_by(|a, b| {
        let a_ms = a
            .updated_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .map(|(ms, _)| ms)
            .unwrap_or(i64::MIN);
        let b_ms = b
            .updated_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .map(|(ms, _)| ms)
            .unwrap_or(i64::MIN);
        b_ms.cmp(&a_ms).then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    Ok(records)
}

pub fn list_in_sessions_root_checked(
    root: &Path,
    cwd: Option<&str>,
) -> Result<Vec<PiSessionRecord>, String> {
    list_in_sessions_store_checked(
        &PiSessionsStore {
            root: root.to_path_buf(),
            is_custom_session_dir: false,
        },
        cwd,
    )
}

/// Sessions for one working directory, or for every directory when `cwd` is
/// absent. Newest activity first.
pub fn list_in_sessions_root(root: &Path, cwd: Option<&str>) -> Vec<PiSessionRecord> {
    list_in_sessions_root_checked(root, cwd).unwrap_or_default()
}

/// Host-neutral entry point shared by the desktop Tauri command and headless
/// Companion RPC (`list_pi_sessions`).
pub fn list_pi_sessions_for_host(
    cwd: Option<&str>,
    agent_dir: Option<&str>,
    session_dir: Option<&str>,
) -> Result<Vec<PiSessionRecord>, String> {
    let cwd = cwd.map(str::trim).filter(|c| !c.is_empty());
    let store = pi_sessions_store(cwd, agent_dir, session_dir)?;
    list_in_sessions_store_checked(&store, cwd)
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
        assert_eq!(
            pi_session_dir_name("/Users/me//Project/./sub/../app/"),
            "--Users-me-Project-app--"
        );
        assert_eq!(pi_session_dir_name("C:\\work\\x"), "--C--work-x--");
        assert_eq!(normalize_cwd("\\\\server\\share\\repo\\"), "\\\\server\\share\\repo");
        assert_eq!(normalize_cwd("../relative/app"), "../relative/app");
    }

    #[test]
    fn compares_message_timestamps_chronologically_across_timezones_and_rejects_non_session_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cwd = "/w/tz";
        write(
            tmp.path(),
            cwd,
            "tz-earlier.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"s-earlier","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/tz"}"#,
                r#"{"type":"message","id":"m1","parentId":null,"timestamp":"2026-05-01T10:00:00+08:00","message":{"role":"user","content":"02:00Z"}}"#,
            ],
        );
        write(
            tmp.path(),
            cwd,
            "tz-later.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"s-later","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/tz"}"#,
                r#"{"type":"message","id":"m2","parentId":null,"timestamp":"2026-05-01T05:00:00.000Z","message":{"role":"user","content":"05:00Z"}}"#,
            ],
        );
        write(
            tmp.path(),
            cwd,
            "not-a-session.jsonl",
            &[
                r#"{"type":"event","payload":"hello"}"#,
                r#"{"type":"session","version":3,"id":"s-embedded","cwd":"/w/tz"}"#,
            ],
        );
        let listed = list_in_sessions_root(tmp.path(), Some(cwd));
        assert_eq!(
            listed.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["s-later", "s-earlier"]
        );
    }

    #[test]
    fn orders_updated_at_by_latest_message_timestamp_instead_of_mtime() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cwd = "/w/order";
        write(
            tmp.path(),
            cwd,
            "older-msg-newer-file.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"s-older","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/order"}"#,
                r#"{"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-02T00:00:00.000Z","message":{"role":"user","content":"old"}}"#,
            ],
        );
        write(
            tmp.path(),
            cwd,
            "newer-msg.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"s-newer","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/order"}"#,
                r#"{"type":"message","id":"m2","parentId":null,"timestamp":"2026-05-01T12:00:00.000Z","message":{"role":"assistant","content":"recent"}}"#,
            ],
        );
        let listed = list_in_sessions_root(tmp.path(), Some(cwd));
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "s-newer");
        assert_eq!(
            listed[0].updated_at.as_deref(),
            Some("2026-05-01T12:00:00.000Z")
        );
        assert_eq!(listed[1].id, "s-older");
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

    /// Twin of the `readPiConfiguredSessionDir` cases in
    /// `lib/session-import/adapters/pi.test.ts`.
    #[test]
    fn configured_session_dir_accepts_only_an_absolute_directory_below_or_beside_home() {
        let agent_dir = tempfile::tempdir().unwrap();
        let configured = |value: serde_json::Value| {
            std::fs::write(
                agent_dir.path().join("settings.json"),
                format!("\u{feff}{}", serde_json::json!({ "sessionDir": value })),
            )
            .unwrap();
            configured_session_dir(agent_dir.path())
        };
        assert_eq!(configured_session_dir(agent_dir.path()), None);

        let home = dirs::home_dir().unwrap();
        let elsewhere = agent_dir.path().join("pi-sessions");
        assert_eq!(
            configured(serde_json::json!(elsewhere)),
            Some(elsewhere.clone())
        );
        assert_eq!(
            configured(serde_json::json!("  ~/pi-sessions ")),
            Some(home.join("pi-sessions"))
        );
        for refused in [
            serde_json::json!("relative/dir"),
            serde_json::json!(elsewhere.join("..").join("etc")),
            serde_json::json!("~"),
            serde_json::json!(home.parent().unwrap()),
            serde_json::json!(""),
            serde_json::json!(7),
        ] {
            assert_eq!(configured(refused.clone()), None, "{refused}");
        }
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

    #[test]
    fn custom_session_dir_reads_flat_jsonl_files_filtered_by_header_cwd() {
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            tmp.path().join("flat-a.jsonl"),
            r#"{"type":"session","version":3,"id":"flat-a","cwd":"/w/alpha"}"#.to_string() + "\n",
        )
        .expect("write");
        std::fs::write(
            tmp.path().join("flat-b.jsonl"),
            r#"{"type":"session","version":3,"id":"flat-b","cwd":"/w/beta"}"#.to_string() + "\n",
        )
        .expect("write");

        let alpha =
            list_pi_sessions_for_host(Some("/w/alpha"), None, tmp.path().to_str()).expect("alpha");
        assert_eq!(alpha.len(), 1);
        assert_eq!(alpha[0].id, "flat-a");

        let mut all: Vec<String> =
            list_pi_sessions_for_host(None, None, tmp.path().to_str())
                .expect("all")
                .into_iter()
                .map(|r| r.id)
                .collect();
        all.sort();
        assert_eq!(all, vec!["flat-a", "flat-b"]);
    }

    #[test]
    fn rejects_relative_or_parent_traversal_overrides() {
        assert!(list_pi_sessions_for_host(None, None, Some("relative/dir")).is_err());
        assert!(list_pi_sessions_for_host(None, None, Some("/tmp/../etc")).is_err());
    }

    #[test]
    fn clears_session_name_on_empty_session_info_and_skips_leading_corrupt_line() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cwd = "/w/clear";
        write(
            tmp.path(),
            cwd,
            "cleared.jsonl",
            &[
                "{truncated-leading-line",
                r#"{"type":"session","version":3,"id":"id-clear","cwd":"/w/clear"}"#,
                r#"{"type":"session_info","id":"s1","parentId":null,"name":"Initial"}"#,
                r#"{"type":"session_info","id":"s2","parentId":"s1","name":"   "}"#,
            ],
        );
        let records = list_in_sessions_root(tmp.path(), Some(cwd));
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "id-clear");
        assert_eq!(records[0].name, None);
    }

    #[test]
    fn resolves_session_dir_from_project_and_global_settings_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let agent_dir = tmp.path().join("agent");
        let global_store = tmp.path().join("global-sessions");
        let project_cwd = tmp.path().join("repo");
        let project_store = project_cwd.join("custom-rel-sessions");
        std::fs::create_dir_all(&agent_dir).expect("mkdir agent");
        std::fs::create_dir_all(&global_store).expect("mkdir global");
        std::fs::create_dir_all(project_cwd.join(".pi")).expect("mkdir .pi");
        std::fs::create_dir_all(&project_store).expect("mkdir project store");

        std::fs::write(
            agent_dir.join("settings.json"),
            serde_json::json!({ "sessionDir": global_store.to_string_lossy() }).to_string(),
        )
        .expect("write global settings");
        std::fs::write(
            global_store.join("g.jsonl"),
            serde_json::json!({
                "type": "session",
                "version": 3,
                "id": "global-id",
                "cwd": project_cwd.to_string_lossy(),
            })
            .to_string()
                + "\n",
        )
        .expect("write global session");

        let from_global = list_pi_sessions_for_host(
            project_cwd.to_str(),
            agent_dir.to_str(),
            None,
        )
        .expect("global");
        assert_eq!(from_global.len(), 1);
        assert_eq!(from_global[0].id, "global-id");

        // Project `.pi/settings.json` relative `sessionDir` overrides global settings.
        std::fs::write(
            project_cwd.join(".pi").join("settings.json"),
            serde_json::json!({ "sessionDir": "custom-rel-sessions" }).to_string(),
        )
        .expect("write project settings");
        std::fs::write(
            project_store.join("p.jsonl"),
            serde_json::json!({
                "type": "session",
                "version": 3,
                "id": "project-id",
                "cwd": project_cwd.to_string_lossy(),
            })
            .to_string()
                + "\n",
        )
        .expect("write project session");

        let from_project = list_pi_sessions_for_host(
            project_cwd.to_str(),
            agent_dir.to_str(),
            None,
        )
        .expect("project");
        assert_eq!(from_project.len(), 1);
        assert_eq!(from_project[0].id, "project-id");
    }
}
