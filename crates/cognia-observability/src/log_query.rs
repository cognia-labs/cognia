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
        .filter_map(|line| parse_line(query.file, line))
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

pub(crate) fn log_file_path(file: NativeLogFile, dir: &Path) -> PathBuf {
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

/// Bytes one [`LogFollower::poll`] reads at most, so a burst is handed over in
/// parts instead of being collected in memory first.
const FOLLOW_CHUNK_BYTES: u64 = 1024 * 1024;

/// Reads a log file as it grows, by position rather than by content.
///
/// The follower keeps the file open, so two identical records are two records,
/// an idle poll reads nothing, and a rotated file is read to its end before the
/// new one is started.
pub struct LogFollower {
    path: PathBuf,
    kind: NativeLogFile,
    current: Option<FollowedFile>,
}

struct FollowedFile {
    handle: same_file::Handle,
    /// How far this file has been read.
    offset: u64,
    /// The start of a record whose line end has not been written yet.
    partial: Vec<u8>,
    /// Drop everything up to the next line end: the record's start was not read.
    skip_line: bool,
}

/// What one [`LogFollower::poll`] found, oldest record first.
#[derive(Debug)]
pub struct LogBatch {
    pub entries: Vec<NativeLogEntry>,
    /// More may be waiting already, so poll again without a pause.
    pub more: bool,
}

impl LogFollower {
    /// Start following, and return the last `limit` records already there.
    pub fn start(
        dir: &Path,
        kind: NativeLogFile,
        limit: usize,
    ) -> std::io::Result<(Self, Vec<NativeLogEntry>)> {
        let path = log_file_path(kind, dir);
        let mut follower = Self {
            path,
            kind,
            current: None,
        };
        let Some(handle) = open_if_present(&follower.path)? else {
            return Ok((follower, Vec::new()));
        };
        let size = handle.as_file().metadata()?.len();
        let offset = size.saturating_sub(MAX_SCAN_BYTES);
        let mut current = FollowedFile {
            handle,
            offset,
            partial: Vec::new(),
            skip_line: offset > 0,
        };
        current.handle.as_file_mut().seek(SeekFrom::Start(offset))?;
        let mut backlog = Vec::new();
        while let Some(entries) = current.read_entries(kind)? {
            backlog.extend(entries);
        }
        backlog.drain(..backlog.len().saturating_sub(limit.clamp(1, MAX_LIMIT)));
        follower.current = Some(current);
        Ok((follower, backlog))
    }

    /// Read what was written since the last call.
    pub fn poll(&mut self) -> std::io::Result<LogBatch> {
        if let Some(entries) = self.read_current()? {
            return Ok(LogBatch {
                entries,
                more: true,
            });
        }
        let idle = LogBatch {
            entries: Vec::new(),
            more: false,
        };
        // Missing for a moment while the writer rotates it.
        let Some(handle) = open_if_present(&self.path)? else {
            return Ok(idle);
        };
        if let Some(current) = &mut self.current {
            if current.handle == handle {
                if handle.as_file().metadata()?.len() >= current.offset {
                    return Ok(idle);
                }
                // Emptied in place: what follows is new.
                *current = FollowedFile::from_start(handle);
                return Ok(LogBatch { more: true, ..idle });
            }
            // Rotated. The writer may have added to the old file between the
            // read above and the rotation, and never touches it afterwards.
            if let Some(entries) = current.read_entries(self.kind)? {
                return Ok(LogBatch {
                    entries,
                    more: true,
                });
            }
        }
        self.current = Some(FollowedFile::from_start(handle));
        Ok(LogBatch { more: true, ..idle })
    }

    fn read_current(&mut self) -> std::io::Result<Option<Vec<NativeLogEntry>>> {
        match &mut self.current {
            Some(current) => current.read_entries(self.kind),
            None => Ok(None),
        }
    }
}

impl FollowedFile {
    fn from_start(handle: same_file::Handle) -> Self {
        Self {
            handle,
            offset: 0,
            partial: Vec::new(),
            skip_line: false,
        }
    }

    /// The records completed by the next chunk, or `None` at the end of file.
    fn read_entries(
        &mut self,
        kind: NativeLogFile,
    ) -> std::io::Result<Option<Vec<NativeLogEntry>>> {
        let read = self
            .handle
            .as_file_mut()
            .take(FOLLOW_CHUNK_BYTES)
            .read_to_end(&mut self.partial)?;
        if read == 0 {
            return Ok(None);
        }
        self.offset += read as u64;
        let Some(end) = self.partial.iter().rposition(|byte| *byte == b'\n') else {
            // No record is this long. Give up on the line, not on the log.
            if self.partial.len() as u64 > MAX_SCAN_BYTES {
                self.partial.clear();
                self.skip_line = true;
            }
            return Ok(Some(Vec::new()));
        };
        let complete: Vec<u8> = self.partial.drain(..=end).collect();
        let skipped = usize::from(std::mem::take(&mut self.skip_line));
        Ok(Some(
            String::from_utf8_lossy(&complete)
                .lines()
                .skip(skipped)
                .filter_map(|line| parse_line(kind, line))
                .collect(),
        ))
    }
}

fn open_if_present(path: &Path) -> std::io::Result<Option<same_file::Handle>> {
    match File::open(path) {
        Ok(file) => same_file::Handle::from_file(file).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn parse_line(kind: NativeLogFile, line: &str) -> Option<NativeLogEntry> {
    match kind {
        NativeLogFile::Structured => parse_structured_line(line),
        NativeLogFile::Plain => parse_plain_line(line),
    }
}

fn parse_epoch_ms(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|time| time.timestamp_millis())
        .or_else(|| {
            NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%d %H:%M:%S%.f")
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

fn is_plain_level(group: &str) -> bool {
    matches!(
        group.trim().to_ascii_uppercase().as_str(),
        "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL"
    )
}

fn parse_plain_line(line: &str) -> Option<NativeLogEntry> {
    let mut rest = line.trim_end();
    let mut groups: Vec<(&str, &str)> = Vec::new();
    let mut level_index: Option<usize> = None;

    // Consume up to 4 header bracket groups (`[date][time][target][LEVEL]` or
    // `[date][time][LEVEL][target]`). Never swallow `[tag]` prefixes or
    // unclosed `[` characters from the message body.
    while groups.len() < 4 && rest.starts_with('[') {
        let Some(close) = rest.find(']') else {
            break;
        };
        let group = &rest[1..close];
        let after_bracket = &rest[close + 1..];
        let trimmed_after = after_bracket.trim_start();
        let had_ws_after = trimmed_after.len() != after_bracket.len();

        let idx = groups.len();
        groups.push((group, trimmed_after));
        rest = trimmed_after;

        if level_index.is_none() && is_plain_level(group) {
            level_index = Some(idx);
            if idx >= 3 || had_ws_after {
                break;
            }
        } else if level_index.is_some() {
            // In `[YYYY-MM-DD][HH:MM:SS][info][ERROR] msg`, group 2 is a target
            // whose name happens to be a level word and group 3 is the real
            // `[LEVEL]`. Keep `[LEVEL][target]` when group 2 is uppercase and
            // group 3 is lowercase (e.g. `[INFO][error]`).
            if idx == 3
                && is_plain_level(group)
                && (!group.chars().any(|c| c.is_ascii_lowercase())
                    || groups[2].0.chars().any(|c| c.is_ascii_lowercase()))
            {
                level_index = Some(idx);
            }
            // Consumed the 4th header group (`[target]` or `[LEVEL]`).
            break;
        }
    }

    let level_index = level_index?;
    // Support both tauri-plugin-log's real desktop format:
    //   `[YYYY-MM-DD][HH:MM:SS][target][LEVEL] message`  (level_index == 3, target == groups[2])
    //   `[ISO-TS][target][LEVEL] message`                (level_index == 2, target == groups[1])
    // and the alternate format:
    //   `[YYYY-MM-DD][HH:MM:SS][LEVEL][target] message`  (level_index == 2, target == groups[3])
    let target_before_level = if level_index >= 3 {
        true
    } else if level_index == 2 {
        let joined_two = format!("{} {}", groups[0].0.trim(), groups[1].0.trim());
        let two_is_ts = parse_epoch_ms(&joined_two).is_some();
        let one_is_ts = parse_epoch_ms(groups[0].0.trim()).is_some();
        if one_is_ts && !two_is_ts {
            true
        } else if two_is_ts {
            false
        } else {
            groups.get(level_index + 1).is_none()
        }
    } else {
        false
    };

    let (timestamp, target, message) = if target_before_level {
        let ts = groups[..level_index - 1]
            .iter()
            .map(|(g, _)| g.trim())
            .collect::<Vec<_>>()
            .join(" ");
        let tgt = groups[level_index - 1].0.trim().to_owned();
        let msg = if groups.len() > level_index + 1 {
            groups[level_index].1
        } else {
            rest
        };
        (ts, tgt, msg)
    } else {
        let ts = groups[..level_index]
            .iter()
            .map(|(g, _)| g.trim())
            .collect::<Vec<_>>()
            .join(" ");
        let tgt = groups
            .get(level_index + 1)
            .map(|(g, _)| g.trim().to_owned())
            .unwrap_or_default();
        (ts, tgt, rest)
    };

    Some(NativeLogEntry {
        epoch_ms: parse_epoch_ms(&timestamp),
        timestamp,
        level: groups[level_index].0.trim().to_ascii_lowercase(),
        target,
        message: message.to_owned(),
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
        "error" => 4,
        "fatal" => 5,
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
    fn parses_plain_lines_with_bracketed_message_prefixes_and_unclosed_brackets() {
        let dir = tempfile::tempdir().unwrap();
        let lines = [
            "[2026-07-11][01:05:00][cognia_sidecar::supervisor][ERROR] [claudeAgentSdk] sidecar crashed",
            "[2026-07-11][01:05:01][cognia_sidecar::supervisor][ERROR][tag] adjacent tag",
            "[2026-07-11][01:05:02][cognia_sidecar::supervisor][ERROR] [unclosed bracket payload",
            "[2026-07-11][01:05:03][INFO][boot] [startup] ready",
            "[2026-07-11][01:05:04][WARN] [noTargetTag] warning body",
            "[2026-07-11T01:05:05Z][app_lib::boot][ERROR] [isoTag] iso message",
        ]
        .join("\n");
        std::fs::write(dir.path().join(PLAIN_LOG_FILE), lines).unwrap();

        let since_ms = parse_epoch_ms("2026-07-11 01:04:00").unwrap();
        let result = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Plain,
                since_ms: Some(since_ms),
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(result.entries.len(), 6);
        // Returned newest first:
        assert_eq!(result.entries[0].target, "app_lib::boot");
        assert_eq!(result.entries[0].message, "[isoTag] iso message");
        assert_eq!(result.entries[1].target, "");
        assert_eq!(result.entries[1].message, "[noTargetTag] warning body");
        assert_eq!(result.entries[2].target, "boot");
        assert_eq!(result.entries[2].message, "[startup] ready");
        assert_eq!(result.entries[3].target, "cognia_sidecar::supervisor");
        assert_eq!(result.entries[3].message, "[unclosed bracket payload");
        assert_eq!(result.entries[4].target, "cognia_sidecar::supervisor");
        assert_eq!(result.entries[4].message, "[tag] adjacent tag");
        assert_eq!(result.entries[5].target, "cognia_sidecar::supervisor");
        assert_eq!(
            result.entries[5].message,
            "[claudeAgentSdk] sidecar crashed"
        );
        assert!(result.entries.iter().all(|e| e.epoch_ms.is_some()));
    }

    #[test]
    fn parses_level_named_targets_subsecond_timestamps_and_distinguishes_fatal_from_error() {
        let dir = tempfile::tempdir().unwrap();
        let lines = [
            "[2026-07-11][01:05:00.123][info][ERROR] level-named target error",
            "[2026-07-11][01:05:01.456][INFO][error] alt-format target named error",
            "[2026-07-11][01:05:02.789][boot][FATAL] fatal crash",
        ]
        .join("\n");
        std::fs::write(dir.path().join(PLAIN_LOG_FILE), lines).unwrap();

        let since_ms = parse_epoch_ms("2026-07-11 01:05:00.100").unwrap();
        let all = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Plain,
                since_ms: Some(since_ms),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(all.entries.len(), 3);
        assert_eq!(all.entries[2].target, "info");
        assert_eq!(all.entries[2].level, "error");
        assert_eq!(all.entries[2].message, "level-named target error");
        assert_eq!(all.entries[1].target, "error");
        assert_eq!(all.entries[1].level, "info");
        assert_eq!(all.entries[0].level, "fatal");

        let fatal_only = query_log_dir(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Plain,
                min_level: Some("fatal".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(fatal_only.entries.len(), 1);
        assert_eq!(fatal_only.entries[0].message, "fatal crash");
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

    fn record(target: &str) -> String {
        format!(
            "{{\"timestamp\":\"2026-08-01T00:00:00Z\",\"level\":\"INFO\",\"target\":\"{target}\",\"fields\":{{\"message\":\"same\"}}}}\n"
        )
    }

    fn append(path: &Path, text: &str) {
        use std::io::Write;
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap();
    }

    fn targets(entries: &[NativeLogEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.target.as_str()).collect()
    }

    /// Everything waiting, in the order it is handed over.
    fn drain(follower: &mut LogFollower) -> Vec<NativeLogEntry> {
        let mut entries = Vec::new();
        loop {
            let batch = follower.poll().unwrap();
            entries.extend(batch.entries);
            if !batch.more {
                return entries;
            }
        }
    }

    #[test]
    fn follower_reports_records_that_only_differ_in_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        append(&path, &record("a"));
        let (mut follower, backlog) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 10).unwrap();
        assert_eq!(targets(&backlog), ["a"]);
        assert!(drain(&mut follower).is_empty());

        append(&path, &record("b"));
        append(&path, &record("b"));
        assert_eq!(targets(&drain(&mut follower)), ["b", "b"]);
        assert!(drain(&mut follower).is_empty());
    }

    #[test]
    fn follower_keeps_every_record_of_a_burst_larger_than_its_backlog() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        append(&path, &format!("{}{}", record("old"), record("last")));
        let (mut follower, backlog) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 1).unwrap();
        assert_eq!(targets(&backlog), ["last"]);

        // Several chunks, and far more than the 1,000 records a query returns.
        let burst: String = (0..20_000)
            .map(|index| record(&format!("n{index}")))
            .collect();
        assert!(burst.len() as u64 > FOLLOW_CHUNK_BYTES);
        append(&path, &burst);
        let entries = drain(&mut follower);
        assert_eq!(entries.len(), 20_000);
        assert_eq!(entries[0].target, "n0");
        assert_eq!(entries[19_999].target, "n19999");
    }

    #[test]
    fn follower_waits_for_the_end_of_a_half_written_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        let whole = record("whole");
        let (start, end) = whole.split_at(30);
        let (mut follower, backlog) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 10).unwrap();
        assert!(backlog.is_empty(), "the log does not exist yet");
        append(&path, start);
        assert!(drain(&mut follower).is_empty());
        append(&path, end);
        assert_eq!(targets(&drain(&mut follower)), ["whole"]);
    }

    #[test]
    fn follower_finishes_a_rotated_file_before_the_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        append(&path, &record("before"));
        let (mut follower, _) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 10).unwrap();

        append(&path, &record("last of the old"));
        std::fs::rename(&path, dir.path().join("cognia-structured-1.log")).unwrap();
        assert_eq!(targets(&drain(&mut follower)), ["last of the old"]);
        append(&path, &record("first of the new"));
        assert_eq!(targets(&drain(&mut follower)), ["first of the new"]);
    }

    #[test]
    fn follower_starts_over_in_a_file_emptied_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        append(&path, &format!("{}{}", record("a"), record("b")));
        let (mut follower, _) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 10).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(0)
            .unwrap();
        assert!(drain(&mut follower).is_empty());
        append(&path, &record("c"));
        assert_eq!(targets(&drain(&mut follower)), ["c"]);
    }

    #[test]
    fn an_idle_follower_reads_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        append(&path, &record("a").repeat(1_000));
        let (mut follower, _) =
            LogFollower::start(dir.path(), NativeLogFile::Structured, 10).unwrap();
        let read_so_far = follower.current.as_ref().unwrap().offset;
        assert_eq!(read_so_far, std::fs::metadata(&path).unwrap().len());
        let batch = follower.poll().unwrap();
        assert!(batch.entries.is_empty() && !batch.more);
        assert_eq!(follower.current.as_ref().unwrap().offset, read_so_far);
    }
}
