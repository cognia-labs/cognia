//! Tauri command surface for the performance panel.
//!
//! All commands return `Result<T, String>` per the project convention. The
//! sampler is started/stopped by the renderer on panel mount/unmount; the
//! registry-backed hotspot commands work whether or not sampling is active.

use cognia_observability::perf::trace::{self, TraceStore};
pub use cognia_observability::perf::trace::{TraceChunk, TraceFile, TraceHandle};
use once_cell::sync::Lazy;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;

use super::registry::{SpanSnapshot, REGISTRY};
use super::sampler::{self, PerfFrame, PerfOpenLeaseRequest, PerfOpenLeaseResult, PerfSnapshot};
use super::PerfState;
use crate::crash::system_info::{self, SystemDetails};

struct TauriPerfHostPort {
    app: tauri::AppHandle,
    event_bus: Option<Arc<crate::companion_api::event_bus::EventBus>>,
}

impl sampler::PerfHostPort for TauriPerfHostPort {
    fn collect_managed(
        &self,
    ) -> Pin<Box<dyn Future<Output = Vec<crate::process_registry::ManagedProcess>> + Send + '_>>
    {
        Box::pin(crate::process_registry::collect(&self.app))
    }

    fn emit(&self, frame: &PerfFrame, deliveries: &[sampler::PerfDelivery]) {
        for delivery in deliveries {
            let mut targeted = frame.clone();
            targeted.lease_id = Some(delivery.lease_id.clone());
            if delivery.remote {
                let Some(event_bus) = self.event_bus.as_ref() else {
                    log::warn!(
                        "remote perf delivery unavailable while Companion server is stopped"
                    );
                    continue;
                };
                let Ok(payload) = serde_json::to_value(&targeted) else {
                    log::warn!("perf frame serialization failed");
                    continue;
                };
                event_bus.publish_ephemeral_to(
                    sampler::FRAME_EVENT.to_string(),
                    payload,
                    delivery.device_id.clone(),
                );
            } else {
                if let Err(error) = self.app.emit(sampler::FRAME_EVENT, &targeted) {
                    log::warn!("perf://frame emit failed: {error}");
                }
            }
        }
    }
}

fn host_port(
    app: tauri::AppHandle,
    event_bus: Option<Arc<crate::companion_api::event_bus::EventBus>>,
) -> Arc<dyn sampler::PerfHostPort> {
    Arc::new(TauriPerfHostPort { app, event_bus })
}

static OPEN_TRACES: Lazy<TraceStore> = Lazy::new(TraceStore::default);

/// The directory dial9 writes binary traces into (mirrors `main.rs`).
fn trace_dir() -> Option<std::path::PathBuf> {
    dirs::data_dir().map(|d| d.join("cognia").join("traces"))
}

#[tauri::command]
pub fn perf_snapshot(state: tauri::State<'_, PerfState>) -> Result<PerfSnapshot, String> {
    state.sampler.snapshot(None, None, super::now_ms())
}

#[tauri::command]
pub fn perf_open_lease(
    app: tauri::AppHandle,
    state: tauri::State<'_, PerfState>,
    companion: tauri::State<'_, crate::companion_api::CompanionServerState>,
    input: PerfOpenLeaseRequest,
    remote: Option<bool>,
) -> Result<PerfOpenLeaseResult, String> {
    Ok(sampler::open_lease(
        state.sampler.clone(),
        input,
        remote.unwrap_or(false),
        host_port(app, companion.event_bus.read().clone()),
    ))
}

#[tauri::command]
pub fn perf_renew_lease(
    state: tauri::State<'_, PerfState>,
    lease_id: String,
    device_id: Option<String>,
) -> Result<(), String> {
    state
        .sampler
        .renew(&lease_id, device_id.as_deref(), super::now_ms())
        .map(|_| ())
}

#[tauri::command]
pub fn perf_close_lease(
    state: tauri::State<'_, PerfState>,
    lease_id: String,
    device_id: Option<String>,
) -> Result<(), String> {
    state.sampler.close(&lease_id, device_id.as_deref())?;
    Ok(())
}

#[tauri::command]
pub fn perf_lease_snapshot(
    state: tauri::State<'_, PerfState>,
    lease_id: String,
    device_id: Option<String>,
) -> Result<PerfSnapshot, String> {
    state
        .sampler
        .snapshot(Some(&lease_id), device_id.as_deref(), super::now_ms())
}

#[tauri::command]
pub fn perf_read_observations(
    state: tauri::State<'_, PerfState>,
    lease_id: String,
    after_sequence: Option<u64>,
    device_id: Option<String>,
) -> Result<Vec<PerfFrame>, String> {
    state.sampler.read_observations(
        &lease_id,
        after_sequence,
        device_id.as_deref(),
        super::now_ms(),
    )
}

#[tauri::command]
pub fn perf_hotspots() -> Result<Vec<SpanSnapshot>, String> {
    Ok(REGISTRY.snapshot())
}

#[tauri::command]
pub fn perf_reset_hotspots() -> Result<(), String> {
    REGISTRY.reset();
    Ok(())
}

#[tauri::command]
pub async fn perf_system_details() -> Result<SystemDetails, String> {
    tokio::task::spawn_blocking(system_info::gather_extended)
        .await
        .map_err(|e| format!("perf_system_details failed: {e}"))
}

#[tauri::command]
pub fn perf_list_traces() -> Result<Vec<TraceFile>, String> {
    let Some(dir) = trace_dir() else {
        return Ok(Vec::new());
    };
    Ok(trace::list(&dir))
}

#[tauri::command]
pub fn perf_trace_open(trace_id: String) -> Result<TraceHandle, String> {
    let dir = trace_dir().ok_or("trace_dir_unavailable")?;
    OPEN_TRACES.open(&dir, trace_id)
}

#[tauri::command]
pub fn perf_trace_read_chunk(
    handle_id: String,
    offset: u64,
    length: Option<usize>,
) -> Result<TraceChunk, String> {
    OPEN_TRACES.read_chunk(&handle_id, offset, length)
}

#[tauri::command]
pub fn perf_trace_close(handle_id: String) -> Result<(), String> {
    OPEN_TRACES.close(&handle_id)
}

#[tauri::command]
pub async fn perf_open_trace_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = trace_dir().ok_or("trace_dir_unavailable")?;
    // Best-effort create so "open folder" works even before the first trace.
    let _ = std::fs::create_dir_all(&dir);
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("open_failed:{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_dir_ends_with_expected_segments() {
        if let Some(dir) = trace_dir() {
            assert!(dir.ends_with("traces"));
            assert!(dir.to_string_lossy().contains("cognia"));
        }
    }

    #[test]
    fn perf_snapshot_struct_serializes_camel_case() {
        let handle = PerfState::new().sampler;
        let snap = handle.snapshot(None, None, crate::perf::now_ms()).unwrap();
        let json = serde_json::to_string(&snap).unwrap();
        assert!(json.contains("\"intervalMs\":1000"));
        assert!(json.contains("\"wireVersion\":1"));
    }

    #[test]
    fn trace_file_serializes_camel_case() {
        let tf = TraceFile {
            trace_id: "trace-opaque".to_string(),
            size_bytes: 42,
            modified_ms: Some(123),
        };
        let json = serde_json::to_string(&tf).unwrap();
        assert!(json.contains("\"sizeBytes\":42"));
        assert!(json.contains("\"traceId\":\"trace-opaque\""));
        assert!(json.contains("\"modifiedMs\":123"));
    }
}
