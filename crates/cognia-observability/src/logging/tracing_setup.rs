//! Structured tracing subscriber.
//!
//! Installs a `tracing` subscriber *alongside* `tauri-plugin-log`. The plugin
//! remains the sole owner of the global `log` logger — we deliberately do **not**
//! call `LogTracer::init` (only one global `log` logger may exist). New Rust code
//! emits structured `tracing` events that are written as JSON to
//! `cognia-structured.log`, gated by a runtime-mutable per-target level filter
//! whose semantics mirror the frontend's `perModuleLevels` (longest-prefix wins).
//!
//! The level map lives behind a `Lazy<Mutex<...>>` (the same pattern as
//! `platform::PLATFORM_LOGGING_STATE`). Changing levels rebuilds the tracing
//! callsite interest cache so the new thresholds take effect immediately.

use std::fs::{create_dir_all, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tracing::{Level, Metadata};
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::Layer;

#[cfg(feature = "otel-export")]
use opentelemetry_sdk::trace::SdkTracer;
#[cfg(feature = "otel-export")]
use tracing_subscriber::registry::Registry;
#[cfg(feature = "otel-export")]
use tracing_subscriber::reload;

use crate::log_query::STRUCTURED_LOG_FILE;
use crate::logging::log_dir;
use crate::privacy::{redact_json_line, redact_text};

const STRUCTURED_LOG_ROTATED_PREFIX: &str = "cognia-structured_";
const STRUCTURED_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const STRUCTURED_LOG_KEEP: usize = 5;

/// A single per-target level rule. `target` is matched as a hierarchy prefix
/// (segments split on `:` / `::`), `level` is one of trace/debug/info/warn/error
/// (the frontend's `fatal` maps to `error`).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TargetLevel {
    pub target: String,
    pub level: String,
}

/// Status payload returned to the frontend.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TracingLevelsStatus {
    /// Whether the structured tracing subscriber was successfully installed.
    pub active: bool,
    /// Global default level (applies when no per-target rule matches).
    pub default_level: String,
    /// Active per-target rules.
    pub rules: Vec<TargetLevel>,
}

struct TracingState {
    default_level: Level,
    /// (prefix, level) rules; resolution picks the longest matching prefix.
    rules: Vec<(String, Level)>,
}

static TRACING_STATE: Lazy<Mutex<TracingState>> = Lazy::new(|| {
    Mutex::new(TracingState {
        default_level: Level::INFO,
        rules: Vec::new(),
    })
});

static INSTALLED: AtomicBool = AtomicBool::new(false);
static STRUCTURED_WRITER: Lazy<Mutex<Option<SharedFileWriter>>> = Lazy::new(|| Mutex::new(None));

#[cfg(feature = "otel-export")]
type OtelLayer = tracing_opentelemetry::OpenTelemetryLayer<Registry, SdkTracer>;
#[cfg(feature = "otel-export")]
type OtelReloadHandle = reload::Handle<Option<OtelLayer>, Registry>;
#[cfg(feature = "otel-export")]
static OTEL_RELOAD_HANDLE: Lazy<Mutex<Option<OtelReloadHandle>>> = Lazy::new(|| Mutex::new(None));

#[cfg(feature = "otel-export")]
pub fn configure_otel_tracer(tracer: Option<SdkTracer>) -> Result<(), String> {
    let mut handle = OTEL_RELOAD_HANDLE
        .lock()
        .map_err(|_| "native OTLP reload handle lock poisoned".to_string())?;
    let Some(handle) = handle.as_mut() else {
        return if tracer.is_none() {
            // Disabling is intentionally idempotent: persisted telemetry can
            // be turned off before logging initialization has installed the
            // optional reload layer.
            Ok(())
        } else {
            Err("structured tracing subscriber is not initialized".to_string())
        };
    };
    handle
        .reload(tracer.map(|tracer| tracing_opentelemetry::layer().with_tracer(tracer)))
        .map_err(|error| format!("native OTLP layer reload failed: {error}"))
}

/// Parse a level name into a `tracing::Level`. Unknown values fall back to
/// `INFO`; the frontend's `fatal` collapses to `error` (tracing has 5 levels).
fn parse_level(name: &str) -> Level {
    match name.trim().to_ascii_lowercase().as_str() {
        "trace" => Level::TRACE,
        "debug" => Level::DEBUG,
        "warn" | "warning" => Level::WARN,
        "error" | "fatal" => Level::ERROR,
        _ => Level::INFO,
    }
}

fn level_name(level: &Level) -> &'static str {
    match *level {
        Level::TRACE => "trace",
        Level::DEBUG => "debug",
        Level::INFO => "info",
        Level::WARN => "warn",
        Level::ERROR => "error",
    }
}

/// Resolve the effective level for `target` from the current rules using
/// longest-prefix matching, falling back to the default level.
fn resolve_level(state: &TracingState, target: &str) -> Level {
    let mut effective = state.default_level;
    let mut best_len = 0usize;
    for (prefix, level) in &state.rules {
        let matches = target == prefix
            || target.starts_with(&format!("{prefix}::"))
            || target.starts_with(&format!("{prefix}:"));
        if matches && prefix.len() > best_len {
            best_len = prefix.len();
            effective = *level;
        }
    }
    effective
}

/// Per-event filter decision. tracing orders levels so that
/// `TRACE > DEBUG > INFO > WARN > ERROR`; an event is shown when its level is at
/// least as severe as the effective threshold (`event_level <= threshold`).
fn event_enabled(meta: &Metadata<'_>) -> bool {
    let Ok(state) = TRACING_STATE.lock() else {
        return true;
    };
    let threshold = resolve_level(&state, meta.target());
    meta.level() <= &threshold
}

struct RotatingLogFile {
    path: PathBuf,
    file: std::fs::File,
    written_bytes: u64,
    max_bytes: u64,
    keep_rotated: usize,
}

impl RotatingLogFile {
    fn open(path: PathBuf, max_bytes: u64, keep_rotated: usize) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let written_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            file,
            written_bytes,
            max_bytes,
            keep_rotated,
        })
    }

    fn maybe_rotate(&mut self, incoming_len: u64) -> io::Result<()> {
        if self.max_bytes == 0
            || self.written_bytes == 0
            || self.written_bytes + incoming_len <= self.max_bytes
        {
            return Ok(());
        }
        let _ = self.file.flush();
        let Some(parent) = self.path.parent() else {
            return Ok(());
        };
        let stamp = chrono::Utc::now().format("%Y-%m-%d_%H-%M-%S-%3f");
        let mut rotated = parent.join(format!("{STRUCTURED_LOG_ROTATED_PREFIX}{stamp}.log"));
        let mut suffix = 1usize;
        while rotated.exists() {
            rotated = parent.join(format!(
                "{STRUCTURED_LOG_ROTATED_PREFIX}{stamp}-{suffix}.log"
            ));
            suffix += 1;
        }
        if std::fs::rename(&self.path, &rotated).is_err() {
            // Preserve true file size if rename failed (e.g. locked file on Windows)
            // rather than zeroing `written_bytes` and letting the file grow unbounded.
            self.written_bytes = self
                .file
                .metadata()
                .map(|m| m.len())
                .unwrap_or(self.written_bytes);
            return Ok(());
        }
        prune_rotated_structured_logs(parent, self.keep_rotated);
        if let Ok(fresh) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            self.written_bytes = fresh.metadata().map(|m| m.len()).unwrap_or(0);
            self.file = fresh;
        }
        Ok(())
    }

    fn write_redacted(&mut self, buf: &[u8]) -> io::Result<usize> {
        let raw = String::from_utf8_lossy(buf);
        let redacted = redact_json_line(&raw);
        let bytes = redacted.as_bytes();
        let _ = self.maybe_rotate(bytes.len() as u64);
        self.file.write_all(bytes)?;
        self.written_bytes += bytes.len() as u64;
        // Report original buf.len() to satisfy std::io::Write contract.
        Ok(buf.len())
    }
}

fn prune_rotated_structured_logs(dir: &std::path::Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut rotated: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.starts_with(STRUCTURED_LOG_ROTATED_PREFIX) && name.ends_with(".log")
                })
        })
        .collect();
    if rotated.len() <= keep {
        return;
    }
    rotated.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    for old in rotated.into_iter().skip(keep) {
        let _ = std::fs::remove_file(old);
    }
}

#[derive(Clone)]
struct SharedFileWriter(Arc<Mutex<RotatingLogFile>>);

impl Write for SharedFileWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self.0.lock() {
            Ok(mut file) => file.write_redacted(buf),
            // A poisoned lock must not crash the logging path; drop the line.
            Err(_) => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.0.lock() {
            Ok(mut state) => state.file.flush(),
            Err(_) => Ok(()),
        }
    }
}

impl<'a> MakeWriter<'a> for SharedFileWriter {
    type Writer = SharedFileWriter;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

fn structured_log_path() -> Option<PathBuf> {
    let dir = log_dir()?;
    if create_dir_all(&dir).is_err() {
        return None;
    }
    Some(dir.join(STRUCTURED_LOG_FILE))
}

/// Install the structured tracing subscriber. Idempotent and safe to call once
/// at startup. Returns `false` (without erroring) when the log file can't be
/// opened or a global subscriber is already set.
pub fn init() -> bool {
    if INSTALLED.load(Ordering::SeqCst) {
        return true;
    }

    let Some(path) = structured_log_path() else {
        return false;
    };
    let rotating = match RotatingLogFile::open(path, STRUCTURED_LOG_MAX_BYTES, STRUCTURED_LOG_KEEP)
    {
        Ok(file) => file,
        Err(_) => return false,
    };

    let writer = SharedFileWriter(Arc::new(Mutex::new(rotating)));

    #[cfg(feature = "otel-export")]
    let installed = {
        let file_layer = tracing_subscriber::fmt::layer()
            .json()
            .with_ansi(false)
            .with_writer(writer.clone())
            .with_filter(filter_fn(event_enabled));
        let (otel_layer, otel_handle) = reload::Layer::new(None::<OtelLayer>);
        let subscriber = tracing_subscriber::registry()
            .with(otel_layer)
            .with(file_layer);
        let installed = tracing::subscriber::set_global_default(subscriber).is_ok();
        if installed {
            if let Ok(mut slot) = STRUCTURED_WRITER.lock() {
                *slot = Some(writer.clone());
            }
            if let Ok(mut handle) = OTEL_RELOAD_HANDLE.lock() {
                *handle = Some(otel_handle);
            }
            match crate::telemetry::configure_exporter_from_env() {
                Ok(true) => {}
                Ok(false) => log::info!(
                    "native OTLP exporter idle: no OTEL_EXPORTER_OTLP_* endpoint is configured"
                ),
                Err(error) => log::warn!("native OTLP exporter disabled: {error}"),
            }
        }
        installed
    };
    #[cfg(not(feature = "otel-export"))]
    let installed = {
        let file_layer = tracing_subscriber::fmt::layer()
            .json()
            .with_ansi(false)
            .with_writer(writer.clone())
            .with_filter(filter_fn(event_enabled));
        let subscriber = tracing_subscriber::registry().with(file_layer);
        tracing::subscriber::set_global_default(subscriber).is_ok()
    };
    if !installed {
        eprintln!(
            "native_logging: structured tracing subscriber not installed (a global subscriber may already be active)"
        );
        return false;
    }

    if let Ok(mut slot) = STRUCTURED_WRITER.lock() {
        *slot = Some(writer);
    }
    INSTALLED.store(true, Ordering::SeqCst);
    tracing::info!(target: "logging", "structured tracing subscriber installed");
    true
}

fn log_level_to_tracing(level: log::Level) -> Level {
    match level {
        log::Level::Error => Level::ERROR,
        log::Level::Warn => Level::WARN,
        log::Level::Info => Level::INFO,
        log::Level::Debug => Level::DEBUG,
        log::Level::Trace => Level::TRACE,
    }
}

/// Bridge a `log::Record` (emitted via `log::*` macros across `src-tauri` and
/// workspace crates) into `cognia-structured.log` under the same per-target
/// level rules, rotation, and redaction pipeline as `tracing::*` events.
pub fn record_log_record(record: &log::Record<'_>) {
    let event_level = log_level_to_tracing(record.level());
    let enabled = TRACING_STATE
        .lock()
        .map(|state| event_level <= resolve_level(&state, record.target()))
        .unwrap_or(true);
    if !enabled {
        return;
    }

    let writer = STRUCTURED_WRITER.lock().ok().and_then(|slot| slot.clone());
    let Some(mut writer) = writer else {
        return;
    };

    let line = serde_json::json!({
        "timestamp": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "level": record.level().as_str(),
        "target": redact_text(record.target()),
        "fields": {
            "message": redact_text(&record.args().to_string()),
        }
    });
    if let Ok(mut serialized) = serde_json::to_string(&line) {
        serialized.push('\n');
        let _ = writer.write_all(serialized.as_bytes());
    }
}

#[cfg(feature = "desktop-host")]
pub fn structured_log_dispatch_target() -> tauri_plugin_log::Target {
    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Dispatch(
        fern::Dispatch::new().chain(fern::Output::call(|record| {
            record_log_record(record);
        })),
    ))
}

/// Current per-target level configuration.
pub fn get_levels() -> TracingLevelsStatus {
    let state = TRACING_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    TracingLevelsStatus {
        active: INSTALLED.load(Ordering::SeqCst),
        default_level: level_name(&state.default_level).to_string(),
        rules: state
            .rules
            .iter()
            .map(|(target, level)| TargetLevel {
                target: target.clone(),
                level: level_name(level).to_string(),
            })
            .collect(),
    }
}

/// Replace the per-target level rules (and optionally the global default), then
/// rebuild the tracing interest cache so the change takes effect immediately.
pub fn set_levels(rules: Vec<TargetLevel>, default_level: Option<String>) -> TracingLevelsStatus {
    if let Ok(mut state) = TRACING_STATE.lock() {
        if let Some(default_level) = default_level {
            state.default_level = parse_level(&default_level);
        }
        state.rules = rules
            .into_iter()
            .filter(|rule| !rule.target.trim().is_empty())
            .map(|rule| (rule.target.trim().to_string(), parse_level(&rule.level)))
            .collect();
    }
    // Force callsites to re-evaluate their interest against the new thresholds.
    tracing::callsite::rebuild_interest_cache();
    get_levels()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(default: Level, rules: &[(&str, Level)]) -> TracingState {
        TracingState {
            default_level: default,
            rules: rules.iter().map(|(t, l)| (t.to_string(), *l)).collect(),
        }
    }

    #[test]
    fn resolve_falls_back_to_default_without_rules() {
        let st = state(Level::INFO, &[]);
        assert_eq!(resolve_level(&st, "network"), Level::INFO);
    }

    #[test]
    fn resolve_honors_exact_and_prefix_matches() {
        let st = state(Level::INFO, &[("network", Level::DEBUG)]);
        assert_eq!(resolve_level(&st, "network"), Level::DEBUG);
        assert_eq!(resolve_level(&st, "network::lark"), Level::DEBUG);
        assert_eq!(resolve_level(&st, "network:lark"), Level::DEBUG);
    }

    #[test]
    fn resolve_prefers_longest_prefix() {
        let st = state(
            Level::INFO,
            &[("network", Level::DEBUG), ("network::lark", Level::TRACE)],
        );
        assert_eq!(resolve_level(&st, "network::lark::ws"), Level::TRACE);
        assert_eq!(resolve_level(&st, "network::slack"), Level::DEBUG);
    }

    #[test]
    fn resolve_ignores_sibling_targets() {
        let st = state(Level::INFO, &[("net", Level::TRACE)]);
        assert_eq!(resolve_level(&st, "network"), Level::INFO);
    }

    #[test]
    fn event_enabled_respects_threshold_ordering() {
        let st = state(Level::INFO, &[]);
        // INFO threshold: WARN/ERROR/INFO shown, DEBUG/TRACE hidden.
        assert!(Level::WARN <= st.default_level);
        assert!(Level::INFO <= st.default_level);
        assert!(Level::DEBUG > st.default_level);
        assert!(Level::TRACE > st.default_level);
    }

    #[test]
    fn parse_level_maps_fatal_to_error_and_unknown_to_info() {
        assert_eq!(parse_level("fatal"), Level::ERROR);
        assert_eq!(parse_level("ERROR"), Level::ERROR);
        assert_eq!(parse_level("trace"), Level::TRACE);
        assert_eq!(parse_level("nonsense"), Level::INFO);
    }

    #[cfg(feature = "otel-export")]
    #[test]
    fn disabling_otel_before_subscriber_initialization_is_idempotent() {
        assert!(configure_otel_tracer(None).is_ok());
    }

    #[test]
    fn rotating_structured_writer_redacts_secrets_and_caps_rotated_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        let mut writer = RotatingLogFile::open(path.clone(), 80, 2).unwrap();

        for i in 0..5 {
            let line = format!(
                "{{\"i\":{i},\"msg\":\"Bearer secretToken12345 sk-abcdefghijklmnopqrstuvwxyz0123 user@example.com\"}}\n"
            );
            writer.write_redacted(line.as_bytes()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }

        let live = std::fs::read_to_string(&path).unwrap();
        assert!(!live.contains("secretToken12345"));
        assert!(!live.contains("sk-abcdefghijklmnopqrstuvwxyz0123"));
        assert!(!live.contains("user@example.com"));

        let rotated_count = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(STRUCTURED_LOG_ROTATED_PREFIX))
            })
            .count();
        assert!(
            rotated_count <= 2,
            "expected <= 2 rotated files, got {rotated_count}"
        );
    }

    #[test]
    fn rapid_same_millisecond_rotations_do_not_overwrite_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STRUCTURED_LOG_FILE);
        let mut writer = RotatingLogFile::open(path, 20, 10).unwrap();

        for i in 0..4 {
            let line = format!("{{\"i\":{i},\"msg\":\"rapid rotation burst\"}}\n");
            writer.write_redacted(line.as_bytes()).unwrap();
        }

        let rotated_count = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(STRUCTURED_LOG_ROTATED_PREFIX))
            })
            .count();
        assert_eq!(rotated_count, 3);
    }
}
