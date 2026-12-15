use std::{collections::BTreeMap, path::PathBuf, thread, time::Duration};

use anyhow::{Context, Result};
use chrono::Utc;
use cognia_observability::{
    apply_observability_privacy, create_diagnostic_package, list_log_dir,
    log_query::query_log_dir_with_bounds, query_log_dir, redact_text, DiagnosticPackageInput,
    NativeLogEntry, NativeLogFile, NativeLogQuery, ObservabilityEventKind, ObservabilityEventV1,
    ObservabilityPayload, ObservabilityPrivacy, ObservabilityRuntime, ObservabilityScope,
    ObservabilitySeverity, PrivacyApplicationOptions, CLIENT_PRIVACY_MANIFEST_V1,
};
use serde::Serialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    cli::{LogFileKind, LogsCommand, OutputFormat},
    commands::diagnostic_common::{emit, load_or_create_signing_key, resolve_log_dir},
    ui::RuntimeUi,
};

const EXPORT_MAX_LIMIT: usize = 50_000;
const EXPORT_MAX_SCAN_BYTES: u64 = 64 * 1024 * 1024;

fn to_native_log_file(kind: LogFileKind) -> NativeLogFile {
    match kind {
        LogFileKind::Structured => NativeLogFile::Structured,
        LogFileKind::Plain => NativeLogFile::Plain,
    }
}

pub fn run(command: LogsCommand, ui: &mut RuntimeUi) -> Result<()> {
    match command {
        LogsCommand::Tail {
            follow,
            limit,
            file,
            format,
            log_dir,
        } => tail(
            resolve_log_dir(log_dir)?,
            limit,
            follow,
            to_native_log_file(file),
            format,
            ui,
        ),
        LogsCommand::Query {
            min_level,
            target,
            contains,
            since_ms,
            limit,
            file,
            format,
            log_dir,
        } => query(
            resolve_log_dir(log_dir)?,
            NativeLogQuery {
                file: to_native_log_file(file),
                min_level,
                target,
                contains,
                since_ms,
                limit: Some(limit),
            },
            format,
        ),
        LogsCommand::Doctor { format, log_dir } => doctor(resolve_log_dir(log_dir)?, format),
        LogsCommand::Export {
            out,
            limit,
            file,
            log_dir,
            signing_key,
            format,
        } => export(
            resolve_log_dir(log_dir)?,
            out,
            limit,
            to_native_log_file(file),
            signing_key,
            format,
        ),
    }
}

/// Compute newly arrived entries since `last_seen`.
///
/// If a burst pushed `last_seen` completely out of the fetched `limit` window,
/// return the whole slice rather than skipping everything and freezing
/// `tail --follow` forever.
fn compute_unseen_entries(
    entries: Vec<NativeLogEntry>,
    last_seen: &Option<(String, String)>,
) -> Vec<NativeLogEntry> {
    let Some((last_ts, last_msg)) = last_seen.as_ref() else {
        return entries;
    };
    if let Some(pos) = entries
        .iter()
        .rposition(|entry| &entry.timestamp == last_ts && &entry.message == last_msg)
    {
        entries.into_iter().skip(pos + 1).collect()
    } else {
        entries
    }
}

fn tail(
    dir: PathBuf,
    limit: usize,
    follow: bool,
    file: NativeLogFile,
    format: OutputFormat,
    ui: &RuntimeUi,
) -> Result<()> {
    let mut last_seen: Option<(String, String)> = None;
    let mut first_pass = true;
    loop {
        let result = query_log_dir(
            &dir,
            &NativeLogQuery {
                file,
                limit: Some(limit),
                ..Default::default()
            },
        )
        .map_err(anyhow::Error::msg)?;
        let mut entries = result.entries;
        entries.reverse();
        let unseen = compute_unseen_entries(entries, &last_seen);
        if let Some(entry) = unseen.last() {
            last_seen = Some((entry.timestamp.clone(), entry.message.clone()));
        }
        // Emit on the initial pass (even if empty) and only when new entries
        // arrive on subsequent `--follow` polls so JSON mode does not print `[]`
        // every 500ms while idle.
        if first_pass || !unseen.is_empty() {
            emit_entries(format, &unseen)?;
        }
        first_pass = false;
        if !follow {
            return Ok(());
        }
        if !ui.flags.quiet && ui.flags.verbose > 1 {
            ui.verbose(format!("following {}", dir.display()));
        }
        thread::sleep(Duration::from_millis(500));
    }
}

fn query(dir: PathBuf, query: NativeLogQuery, format: OutputFormat) -> Result<()> {
    let result = query_log_dir(&dir, &query).map_err(anyhow::Error::msg)?;
    emit_entries(format, &result.entries)
}

fn emit_entries(format: OutputFormat, entries: &[NativeLogEntry]) -> Result<()> {
    let human = entries
        .iter()
        .map(|entry| {
            format!(
                "{} {:<5} {:<28} {}",
                entry.timestamp,
                entry.level.to_ascii_uppercase(),
                entry.target,
                entry.message
            )
        })
        .collect::<Vec<_>>();
    emit(format, entries, &human)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorReport {
    status: &'static str,
    log_dir: String,
    file_count: usize,
    total_bytes: u64,
    parseable_entries: usize,
    parseable_plain_entries: usize,
    scan_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<&'static str>,
}

fn doctor(dir: PathBuf, format: OutputFormat) -> Result<()> {
    let files = list_log_dir(&dir);
    let structured = query_log_dir(
        &dir,
        &NativeLogQuery {
            file: NativeLogFile::Structured,
            ..Default::default()
        },
    )
    .map_err(anyhow::Error::msg)?;
    let plain = query_log_dir(
        &dir,
        &NativeLogQuery {
            file: NativeLogFile::Plain,
            ..Default::default()
        },
    )
    .map_err(anyhow::Error::msg)?;
    let (status, hint) = if !dir.exists() {
        (
            "unavailable",
            Some("Log directory does not exist yet. Launch Cognia once or pass --log-dir <path>."),
        )
    } else if files.is_empty() {
        (
            "empty",
            Some("No *.log files found in this directory. Verify Cognia logging is enabled or pass --log-dir <path>."),
        )
    } else if structured.entries.is_empty() && plain.entries.is_empty() {
        (
            "degraded",
            Some("Log files exist but no entries parsed. Check file permissions or inspect with --file plain."),
        )
    } else {
        ("healthy", None)
    };
    let report = DoctorReport {
        status,
        log_dir: dir.display().to_string(),
        file_count: files.len(),
        total_bytes: files.iter().map(|file| file.size).sum(),
        parseable_entries: structured.entries.len(),
        parseable_plain_entries: plain.entries.len(),
        scan_truncated: structured.truncated || plain.truncated,
        hint,
    };
    let mut human = vec![
        format!("Status: {}", report.status),
        format!("Directory: {}", report.log_dir),
        format!(
            "Files: {} ({} bytes)",
            report.file_count, report.total_bytes
        ),
        format!(
            "Parseable recent entries: {} structured, {} plain",
            report.parseable_entries, report.parseable_plain_entries
        ),
    ];
    if let Some(hint) = report.hint {
        human.push(format!("Next step: {hint}"));
    }
    emit(format, &report, &human)
}

/// Redact one `NativeLogEntry` through the shared `CLIENT_PRIVACY_MANIFEST_V1`
/// privacy gate before signing and writing it into a `.cognia-diagnostic` archive.
fn redact_native_entry(entry: &NativeLogEntry) -> Result<Value> {
    let mut data_map = Map::new();
    if let Some(Value::Object(fields)) = &entry.fields {
        for (k, v) in fields {
            data_map.insert(k.clone(), v.clone());
        }
    } else if let Some(fields) = &entry.fields {
        data_map.insert("fields".to_owned(), fields.clone());
    }

    let severity = match entry.level.as_str() {
        "trace" => ObservabilitySeverity::Trace,
        "debug" => ObservabilitySeverity::Debug,
        "warn" | "warning" => ObservabilitySeverity::Warn,
        "error" => ObservabilitySeverity::Error,
        "fatal" => ObservabilitySeverity::Fatal,
        _ => ObservabilitySeverity::Info,
    };

    let mut payload = ObservabilityPayload::message(entry.message.clone());
    if !data_map.is_empty() {
        payload = payload.with_data(data_map);
    }

    let synthetic = ObservabilityEventV1::new(
        Uuid::new_v4().to_string(),
        entry.timestamp.clone(),
        ObservabilityEventKind::Log,
        severity,
        "cli.log.export",
        "cli.log.export",
        ObservabilityScope {
            tenant_id: "local".to_owned(),
            installation_id: "cli".to_owned(),
            runtime: ObservabilityRuntime::Cli,
            process_id: std::process::id().to_string(),
            module: if entry.target.is_empty() {
                "native".to_owned()
            } else {
                entry.target.clone()
            },
            plugin_id: None,
            build_id: option_env!("COGNIA_BUILD_ID")
                .unwrap_or("cli-local")
                .to_owned(),
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            origin: Some("cli-export".to_owned()),
        },
        ObservabilityPrivacy::metadata_only(CLIENT_PRIVACY_MANIFEST_V1.version),
        payload,
    );

    let sanitized = apply_observability_privacy(
        &synthetic,
        &PrivacyApplicationOptions::default(),
        Utc::now(),
    );

    let redacted_entry = NativeLogEntry {
        timestamp: entry.timestamp.clone(),
        epoch_ms: entry.epoch_ms,
        level: entry.level.clone(),
        target: redact_text(&entry.target),
        message: sanitized.payload.message,
        fields: sanitized.payload.data.map(Value::Object),
    };
    Ok(serde_json::to_value(redacted_entry)?)
}

fn export(
    dir: PathBuf,
    out: PathBuf,
    limit: usize,
    file: NativeLogFile,
    signing_key: Option<PathBuf>,
    format: OutputFormat,
) -> Result<()> {
    let result = query_log_dir_with_bounds(
        &dir,
        &NativeLogQuery {
            file,
            limit: Some(limit),
            ..Default::default()
        },
        EXPORT_MAX_LIMIT,
        EXPORT_MAX_SCAN_BYTES,
    )
    .map_err(anyhow::Error::msg)?;
    let events = result
        .entries
        .iter()
        .map(redact_native_entry)
        .collect::<Result<Vec<_>>>()?;
    let manifest = create_diagnostic_package(
        &out,
        DiagnosticPackageInput {
            incident_id: Uuid::new_v4(),
            created_at: Utc::now(),
            build_id: option_env!("COGNIA_BUILD_ID")
                .unwrap_or("cli-local")
                .to_owned(),
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            platform: std::env::consts::OS.to_owned(),
            events,
            attachments: Vec::new(),
            source_watermarks: BTreeMap::new(),
            missing_sources: Default::default(),
            redaction_version: CLIENT_PRIVACY_MANIFEST_V1.version.to_owned(),
        },
        &load_or_create_signing_key(signing_key)?,
    )
    .with_context(|| format!("create diagnostic package {}", out.display()))?;
    emit(
        format,
        &manifest,
        &[format!("Exported signed diagnostics to {}", out.display())],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_reports_missing_directory_without_failing() {
        let dir = tempfile::tempdir().unwrap().path().join("missing");
        doctor(dir, OutputFormat::Json).unwrap();
    }

    #[test]
    fn query_supports_human_json_and_ndjson() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("cognia-structured.log"),
            r#"{"timestamp":"2026-08-01T00:00:00Z","level":"INFO","target":"test","fields":{"message":"ok"}}"#,
        )
        .unwrap();
        for format in [
            OutputFormat::Human,
            OutputFormat::Json,
            OutputFormat::Ndjson,
        ] {
            query(dir.path().to_owned(), NativeLogQuery::default(), format).unwrap();
        }
    }

    #[test]
    fn tail_cursor_recovers_when_burst_evicts_last_seen_entry() {
        let mk = |ts: &str, msg: &str| NativeLogEntry {
            timestamp: ts.to_owned(),
            epoch_ms: None,
            level: "info".to_owned(),
            target: "test".to_owned(),
            message: msg.to_owned(),
            fields: None,
        };
        let last_seen = Some(("2026-08-01T00:00:00Z".to_owned(), "old".to_owned()));
        let burst = vec![
            mk("2026-08-01T00:00:05Z", "new-1"),
            mk("2026-08-01T00:00:06Z", "new-2"),
        ];
        // When `last_seen` rolled out of the window, return all new entries instead of freezing.
        let unseen = compute_unseen_entries(burst.clone(), &last_seen);
        assert_eq!(unseen.len(), 2);

        // When `last_seen` is still present, return only strictly newer entries after it.
        let cursor = Some(("2026-08-01T00:00:05Z".to_owned(), "new-1".to_owned()));
        let incremental = compute_unseen_entries(burst, &cursor);
        assert_eq!(incremental.len(), 1);
        assert_eq!(incremental[0].message, "new-2");
    }

    #[test]
    fn export_redacts_secrets_and_exceeds_interactive_1000_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mut lines = String::new();
        for i in 0..1_200 {
            lines.push_str(&format!(
                "{{\"timestamp\":\"2026-08-01T00:00:00Z\",\"level\":\"ERROR\",\"target\":\"net\",\"fields\":{{\"message\":\"failed for user@example.com with sk-abcdefghijklmnopqrstuvwxyz0123 #{i}\",\"apiKey\":\"raw-secret\",\"prompt\":\"private prompt\"}}}}\n"
            ));
        }
        std::fs::write(dir.path().join("cognia-structured.log"), lines).unwrap();

        let result = query_log_dir_with_bounds(
            dir.path(),
            &NativeLogQuery {
                file: NativeLogFile::Structured,
                limit: Some(5_000),
                ..Default::default()
            },
            EXPORT_MAX_LIMIT,
            EXPORT_MAX_SCAN_BYTES,
        )
        .unwrap();
        assert_eq!(result.entries.len(), 1_200);

        let redacted = redact_native_entry(&result.entries[0]).unwrap();
        let serialized = redacted.to_string();
        assert!(!serialized.contains("user@example.com"));
        assert!(!serialized.contains("sk-abcdefghijklmnopqrstuvwxyz0123"));
        assert!(!serialized.contains("raw-secret"));
        assert!(!serialized.contains("private prompt"));
    }
}
