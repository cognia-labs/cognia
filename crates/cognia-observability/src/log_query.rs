use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use chrono::{DateTime, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_LIMIT: usize = 200;
pub const MAX_LIMIT: usize = 1000;
pub const MAX_SCAN_BYTES: u64 = 4 * 1024 * 1024;
pub const STRUCTURED_LOG_FILE: &str = "cognia-structured.log";
pub const PLAIN_LOG_FILE: &str = "cognia.log";

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum NativeLogFile {
    #[default]
    Structured,
    Plain,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NativeLogQuery {
    pub file: NativeLogFile,
    pub min_level: Option<String>,
    pub target: Option<String>,
    pub contains: Option<String>,
    pub since_ms: Option<i64>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeLogEntry {
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch_ms: Option<i64>,
    pub level: String,
    pub target: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLogQueryResult {
    pub entries: Vec<NativeLogEntry>,
    pub file_size: u64,
    pub scanned_bytes: u64,
    pub truncated: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLogFileInfo {
    pub name: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
}

pub fn query_log_dir(dir: &Path, query: &NativeLogQuery) -> Result<NativeLogQueryResult, String> {
    query_log_dir_with_bounds(dir, query, MAX_LIMIT, MAX_SCAN_BYTES)
}

/// Query a log directory with explicit caller-supplied `max_limit` and
/// `max_scan_bytes` bounds (used by interactive queries with the default
/// 1,000 / 4 MiB caps and by CLI export with higher offline caps).
pub fn query_log_dir_with_bounds(
    dir: &Path,
    query: &NativeLogQuery,
    max_limit: usize,
    max_scan_bytes: u64,
) -> Result<NativeLogQueryResult, String> {
    let path = log_file_path(query.file, dir);
    if !path.exists() {
        return Ok(NativeLogQueryResult {
            entries: Vec::new(),
            file_size: 0,
            scanned_bytes: 0,
            truncated: false,
            path: path.to_string_lossy().into_owned(),
        });
    }
    let (text, file_size, scanned_bytes) = read_tail_bounded(&path, max_scan_bytes)
        .map_err(|error| format!("log_read_failed:{error}"))?;
    let limit = query
        .limit
        .unwrap_or(DEFAULT_LIMIT)
        .clamp(1, max_limit.max(1));
    let entries = text
        .lines()
        .rev()
        .filter_map(|line| match query.file {
            NativeLogFile::Structured => parse_structured_line(line),
            NativeLogFile::Plain => parse_plain_line(line),
        })
        .filter(|entry| entry_passes(entry, query))
        .take(limit)
        .collect();
    Ok(NativeLogQueryResult {
        entries,
        file_size,
        scanned_bytes,
        truncated: scanned_bytes < file_size,
        path: path.to_string_lossy().into_owned(),
    })
}

pub fn list_log_dir(dir: &Path) -> Vec<NativeLogFileInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".log") {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| NativeLogFileInfo {
                name,
                size: metadata.len(),
                modified_ms: metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_millis() as i64),
            })
        })
        .collect::<Vec<_>>();
    files.sort_by_key(|file| std::cmp::Reverse(file.modified_ms));
    files
}

fn log_file_path(file: NativeLogFile, dir: &Path) -> PathBuf {
    dir.join(match file {
        NativeLogFile::Structured => STRUCTURED_LOG_FILE,
        NativeLogFile::Plain => PLAIN_LOG_FILE,
    })
}

fn read_tail_bounded(path: &Path, max_scan_bytes: u64) -> std::io::Result<(String, u64, u64)> {
    let mut file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let scanned_bytes = file_size.min(max_scan_bytes);
    file.seek(SeekFrom::End(-(scanned_bytes as i64)))?;
    let mut bytes = Vec::with_capacity(scanned_bytes as usize);
    file.read_to_end(&mut bytes)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if scanned_bytes < file_size {
        if let Some(newline) = text.find('\n') {
            text.drain(..=newline);
        }
    }
    Ok((text, file_size, scanned_bytes))
}

fn parse_epoch_ms(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|time| time.timestamp_millis())
        .or_else(|| {
            NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(|time| Utc.from_utc_datetime(&time).timestamp_millis())
        })
}

fn parse_structured_line(line: &str) -> Option<NativeLogEntry> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    let object = value.as_object()?;
    let timestamp = object.get("timestamp")?.as_str()?.to_owned();
    let fields = object.get("fields").and_then(Value::as_object);
    let mut extras = fields
        .map(|fields| {
            fields
                .iter()
                .filter(|(key, _)| key.as_str() != "message")
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect::<serde_json::Map<_, _>>()
        })
        .unwrap_or_default();
    // Preserve tracing span attributes (e.g. trace_id, request_id) instead of
    // discarding them from the queried entry.
    for span_key in ["span", "spans"] {
        if let Some(span_val) = object.get(span_key) {
            if !span_val.is_null() {
                extras
                    .entry(span_key.to_string())
                    .or_insert_with(|| span_val.clone());
            }
        }
    }
    let extra_fields = (!extras.is_empty()).then_some(Value::Object(extras));
    Some(NativeLogEntry {
        epoch_ms: parse_epoch_ms(&timestamp),
        timestamp,
        level: object.get("level")?.as_str()?.to_ascii_lowercase(),
        target: object
            .get("target")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        message: fields
            .and_then(|fields| fields.get("message"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        fields: extra_fields,
    })
}

fn parse_plain_line(line: &str) -> Option<NativeLogEntry> {
    let mut rest = line.trim_end();
    let mut groups = Vec::new();
    while rest.starts_with('[') && groups.len() <= 6 {
        let close = rest.find(']')?;
        groups.push(&rest[1..close]);
        rest = rest[close + 1..].trim_start();
    }
    let level_index = groups.iter().position(|group| {
        matches!(
            group.trim().to_ascii_uppercase().as_str(),
            "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL"
        )
    })?;
    // Support both tauri-plugin-log's real desktop format:
    //   `[YYYY-MM-DD][HH:MM:SS][target][LEVEL] message`  (level_index == 3, target == groups[2])
    // and the alternate format:
    //   `[YYYY-MM-DD][HH:MM:SS][LEVEL][target] message`  (level_index == 2, target == groups[3])
    let (timestamp, target) = if level_index >= 3 && groups.get(level_index + 1).is_none() {
        let ts = groups[..level_index - 1].join(" ").trim().to_owned();
        let tgt = groups[level_index - 1].trim().to_owned();
        (ts, tgt)
    } else {
        let ts = groups[..level_index].join(" ").trim().to_owned();
        let tgt = groups
            .get(level_index + 1)
            .map(|value| value.trim().to_owned())
            .unwrap_or_default();
        (ts, tgt)
    };
    Some(NativeLogEntry {
        epoch_ms: parse_epoch_ms(&timestamp),
        timestamp,
        level: groups[level_index].trim().to_ascii_lowercase(),
        target,
        message: rest.to_owned(),
        fields: None,
    })
}

fn entry_passes(entry: &NativeLogEntry, query: &NativeLogQuery) -> bool {
    if query
        .min_level
        .as_deref()
        .is_some_and(|minimum| level_rank(&entry.level) < level_rank(minimum))
    {
        return false;
    }
    if query.target.as_deref().is_some_and(|prefix| {
        let prefix = prefix.trim();
        !prefix.is_empty()
            && entry.target != prefix
            && !entry.target.starts_with(&format!("{prefix}::"))
            && !entry.target.starts_with(&format!("{prefix}:"))
    }) {
        return false;
    }
    if query.contains.as_deref().is_some_and(|needle| {
        let needle = needle.trim().to_lowercase();
        if needle.is_empty() {
            return false;
        }
        let in_message = entry.message.to_lowercase().contains(&needle);
        let in_target = entry.target.to_lowercase().contains(&needle);
        let in_fields = entry
            .fields
            .as_ref()
            .is_some_and(|f| f.to_string().to_lowercase().contains(&needle));
        !in_message && !in_target && !in_fields
    }) {
        return false;
    }
    // Fail closed when a time lower-bound was requested: entries without a
    // parseable timestamp cannot satisfy `occurred >= since`.
    if let Some(since) = query.since_ms {
        return entry.epoch_ms.is_some_and(|occurred| occurred >= since);
    }
    true
}

fn level_rank(level: &str) -> u8 {
    match level.trim().to_ascii_lowercase().as_str() {
        "trace" => 0,
        "debug" => 1,
        "warn" | "warning" => 3,
        "error" | "fatal" => 4,
        _ => 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn structured_lines() -> String {
        [
            r#"{"timestamp":"2026-07-11T01:00:00Z","level":"INFO","target":"boot","fields":{"message":"started"}}"#,
            r#"{"timestamp":"2026-07-11T01:00:01Z","level":"DEBUG","target":"network::lark","fields":{"message":"ping","seq":7}}"#,
            r#"{"timestamp":"2026-07-11T01:00:02Z","level":"WARN","target":"network","fields":{"message":"slow response"}}"#,
            "not-json",
        ]
        .join("\n")
    }

    #[test]
    fn structured_query_filters_and_returns_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(STRUCTURED_LOG_FILE), structured_lines()).unwrap();
        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                min_level: Some("info".to_owned()),
                target: Some("network".to_owned()),
                contains: Some("SLOW".to_owned()),
                limit: Some(10),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(result.entries.len(), 1);
        assert_eq!(result.entries[0].message, "slow response");
        assert!(!result.truncated);
    }

    #[test]
    fn retains_structured_fields_and_clamps_zero_limit() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(STRUCTURED_LOG_FILE), structured_lines()).unwrap();
        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                limit: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(result.entries.len(), 1);
        assert_eq!(result.entries[0].message, "slow response");
    }

    #[test]
    fn parses_plain_logs_and_lists_only_log_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(PLAIN_LOG_FILE),
            "[2026-07-11][01:00:00][INFO][boot] ready\ninvalid",
        )
        .unwrap();
        std::fs::write(dir.path().join("ignore.txt"), "x").unwrap();
        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Plain,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(result.entries[0].target, "boot");
        assert_eq!(result.entries[0].message, "ready");
        assert_eq!(list_log_dir(dir.path()).len(), 1);
    }

    #[test]
    fn parses_real_tauri_plugin_log_target_before_level_and_enforces_since_ms() {
        let dir = tempfile::tempdir().unwrap();
        let lines = [
            "[2026-07-11][01:00:00][app_lib::startup][WARN] disk space low",
            "[2026-07-11][01:05:00][cognia_sidecar::supervisor][ERROR] sidecar exited",
            "[unparseable-time][app_lib::boot][ERROR] legacy line",
        ]
        .join("\n");
        std::fs::write(dir.path().join(PLAIN_LOG_FILE), lines).unwrap();

        let since_ms = parse_epoch_ms("2026-07-11 01:02:00").unwrap();
        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Plain,
                since_ms: Some(since_ms),
                target: Some("cognia_sidecar".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();

        // Must exclude both the older line and the unparseable-timestamp line (fail closed).
        assert_eq!(result.entries.len(), 1);
        assert_eq!(result.entries[0].target, "cognia_sidecar::supervisor");
        assert_eq!(result.entries[0].level, "error");
        assert_eq!(result.entries[0].message, "sidecar exited");
        assert!(result.entries[0].epoch_ms.is_some());
    }

    #[test]
    fn structured_query_preserves_spans_and_searches_fields() {
        let dir = tempfile::tempdir().unwrap();
        let line = r#"{"timestamp":"2026-07-11T01:00:00Z","level":"WARN","target":"network","fields":{"message":"retrying","attempt":3},"span":{"trace_id":"abc123"}}"#;
        std::fs::write(dir.path().join(STRUCTURED_LOG_FILE), line).unwrap();

        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                contains: Some("abc123".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(result.entries.len(), 1);
        let fields = result.entries[0].fields.as_ref().expect("fields present");
        assert_eq!(fields["span"]["trace_id"], "abc123");
    }

    #[test]
    fn missing_directory_or_file_is_an_empty_result() {
        let dir = tempfile::tempdir().unwrap();
        assert!(query_log_dir(dir.path(), &NativeLogQuery::default())
            .unwrap()
            .entries
            .is_empty());
        assert!(list_log_dir(&dir.path().join("missing")).is_empty());
    }
}
