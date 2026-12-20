//! System Details — the Minecraft "System Details" block. Self-gathered by
//! Rust so it's available even when the webview (and its `@tauri-apps/plugin-os`
//! bridge) is already dead.
//!
//! Two entry points:
//! - [`gather`] — strictly panic-hook safe (pure `sysinfo` syscalls, zero
//!   subprocesses): OS, kernel, CPU, memory, swap, uptime, and mounted disks.
//! - [`gather_extended`] — used by the `perf_system_details` IPC command; adds
//!   best-effort cached GPU summary and live battery/AC power status.

use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

/// Mounted filesystem capacity summary (S7).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemDiskInfo {
    pub mount_point: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fs_type: Option<String>,
    pub total_bytes: u64,
    pub available_bytes: u64,
    #[serde(default)]
    pub is_data_dir_disk: bool,
}

/// Graphics / accelerator adapter summary (S7).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemGpuInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vram_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
}

/// Battery / AC power readout (S7).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemPowerInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_ac_power: Option<bool>,
    /// Battery charge fraction `0.0..=1.0`, or `None` on desktops without a battery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery_level: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charging: Option<bool>,
}

/// A point-in-time snapshot of the host + build. Cheap to gather; safe to call
/// from inside a panic hook or the crash monitor process.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemDetails {
    pub os: String,
    pub os_version: Option<String>,
    pub kernel_version: Option<String>,
    pub arch: String,
    pub family: String,
    pub hostname: Option<String>,
    pub cpu: Option<String>,
    pub cpu_count: usize,
    pub total_memory_bytes: u64,
    pub used_memory_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap_total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap_used_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uptime_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disks: Vec<SystemDiskInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gpus: Vec<SystemGpuInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power: Option<SystemPowerInfo>,
    pub app_version: String,
    pub tauri_version: String,
    pub profile: &'static str,
    pub enabled_features: Vec<String>,
}

/// Cargo features that are meaningful in a crash report — listing the enabled
/// OCR backends pins down which heavyweight native bindings were linked.
fn enabled_features() -> Vec<String> {
    let mut features = Vec::new();
    if cfg!(feature = "ocr-tesseract") {
        features.push("ocr-tesseract".to_string());
    }
    if cfg!(feature = "ocr-windows") {
        features.push("ocr-windows".to_string());
    }
    // apple-vision is not a Cargo feature: cognia-ocr links Vision.framework
    // whenever the target is macOS. Report it the same way.
    if cfg!(target_os = "macos") {
        features.push("apple-vision".to_string());
    }
    if cfg!(feature = "ocr-ocrs") {
        features.push("ocr-ocrs".to_string());
    }
    if cfg!(feature = "ocr-paddle") {
        features.push("ocr-paddle".to_string());
    }
    features
}

const fn build_profile() -> &'static str {
    if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    }
}

/// Collect mounted physical/local disks, flagging the longest mount-point
/// prefix that contains `data_dir` (e.g. `/` or `/System/Volumes/Data`).
fn gather_disks(data_dir: Option<&Path>) -> Vec<SystemDiskInfo> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut out: Vec<SystemDiskInfo> = disks
        .iter()
        .filter(|d| d.total_space() > 0)
        .filter_map(|d| {
            let mount = d.mount_point().to_string_lossy().to_string();
            // Skip macOS virtual preboot/VM/TimeMachine snapshots that clutter the UI.
            if mount.starts_with("/System/Volumes/")
                && mount != "/System/Volumes/Data"
            {
                return None;
            }
            let name = d.name().to_string_lossy().trim().to_string();
            let fs_type = d.file_system().to_string_lossy().trim().to_string();
            Some(SystemDiskInfo {
                mount_point: mount,
                name: (!name.is_empty()).then_some(name),
                fs_type: (!fs_type.is_empty()).then_some(fs_type),
                total_bytes: d.total_space(),
                available_bytes: d.available_space(),
                is_data_dir_disk: false,
            })
        })
        .collect();

    // Deduplicate identical mount points.
    out.sort_by(|a, b| a.mount_point.cmp(&b.mount_point));
    out.dedup_by(|a, b| a.mount_point == b.mount_point);

    // Flag the best-matching disk containing `data_dir` using path-component
    // boundary matching (`Path::starts_with`), not raw string prefixes.
    if let Some(dir) = data_dir {
        let best_idx = out
            .iter()
            .enumerate()
            .filter(|(_, disk)| dir.starts_with(Path::new(&disk.mount_point)))
            .max_by_key(|(_, disk)| disk.mount_point.len())
            .map(|(i, _)| i);
        if let Some(idx) = best_idx {
            out[idx].is_data_dir_disk = true;
        }
    } else if let Some(root) = out.iter_mut().find(|d| d.mount_point == "/") {
        root.is_data_dir_disk = true;
    }

    // Put the data-dir disk first, then largest disks first; cap to 6 entries.
    out.sort_by(|a, b| {
        b.is_data_dir_disk
            .cmp(&a.is_data_dir_disk)
            .then_with(|| b.total_bytes.cmp(&a.total_bytes))
    });
    out.truncate(6);
    out
}

/// Parse macOS `pmset -g batt` output into [`SystemPowerInfo`].
pub fn parse_macos_pmset_battery(output: &str) -> Option<SystemPowerInfo> {
    let lower = output.to_ascii_lowercase();
    let on_ac_power = if lower.contains("ac power") {
        Some(true)
    } else if lower.contains("battery power") {
        Some(false)
    } else {
        None
    };

    let mut battery_level: Option<f32> = None;
    let mut charging: Option<bool> = None;

    for line in output.lines() {
        if let Some(pct_idx) = line.find('%') {
            let prefix = &line[..pct_idx];
            let digits: String = prefix
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Ok(pct) = digits.parse::<u32>() {
                if pct <= 100 {
                    battery_level = Some(pct as f32 / 100.0);
                }
            }
            let l = line.to_ascii_lowercase();
            if l.contains("; charging") || l.contains("finishing charge") {
                charging = Some(true);
            } else if l.contains("discharging") || l.contains("charged") || l.contains("not charging")
            {
                charging = Some(false);
            }
            break;
        }
    }

    if on_ac_power.is_none() && battery_level.is_none() {
        return None;
    }
    Some(SystemPowerInfo {
        on_ac_power,
        battery_level,
        charging,
    })
}

/// Parse macOS `system_profiler SPDisplaysDataType -json` output into GPUs.
pub fn parse_macos_spdisplays_json(json_text: &str) -> Vec<SystemGpuInfo> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_text) else {
        return Vec::new();
    };
    let Some(items) = val.get("SPDisplaysDataType").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(name) = item
            .get("sppci_model")
            .or_else(|| item.get("_name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let vendor = item
            .get("spdisplays_vendor")
            .and_then(|v| v.as_str())
            .map(|s| s.trim_start_matches("sppci_vendor_").trim().to_string())
            .filter(|s| !s.is_empty());
        let metal = item
            .get("spdisplays_mtlgpufamilysupport")
            .and_then(|v| v.as_str())
            .is_some();
        out.push(SystemGpuInfo {
            name: name.to_string(),
            vendor,
            vram_bytes: None,
            backend: Some(if metal { "metal" } else { "unknown" }.to_string()),
        });
    }
    out
}

/// Parse Linux `/sys/class/power_supply` values (capacity 0-100, status, AC online).
pub fn parse_linux_power_supply(
    ac_online: Option<&str>,
    capacity: Option<&str>,
    status: Option<&str>,
) -> Option<SystemPowerInfo> {
    let on_ac_power = ac_online.and_then(|s| match s.trim() {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    });
    let battery_level = capacity
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&p| p <= 100)
        .map(|p| p as f32 / 100.0);
    let charging = status.map(|s| s.trim().eq_ignore_ascii_case("charging"));
    if on_ac_power.is_none() && battery_level.is_none() {
        return None;
    }
    Some(SystemPowerInfo {
        on_ac_power,
        battery_level,
        charging,
    })
}

fn gather_gpus_cached() -> Vec<SystemGpuInfo> {
    static GPUS: OnceLock<Vec<SystemGpuInfo>> = OnceLock::new();
    GPUS.get_or_init(|| {
        #[cfg(target_os = "macos")]
        {
            if let Ok(output) = std::process::Command::new("system_profiler")
                .args(["SPDisplaysDataType", "-json"])
                .output()
            {
                if output.status.success() {
                    return parse_macos_spdisplays_json(&String::from_utf8_lossy(&output.stdout));
                }
            }
            Vec::new()
        }
        #[cfg(not(target_os = "macos"))]
        {
            Vec::new()
        }
    })
    .clone()
}

fn gather_power_live() -> Option<SystemPowerInfo> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("pmset")
            .args(["-g", "batt"])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_macos_pmset_battery(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(target_os = "linux")]
    {
        let base = Path::new("/sys/class/power_supply");
        let entries = std::fs::read_dir(base).ok()?;
        let mut ac_online = None;
        let mut capacity = None;
        let mut status = None;
        for entry in entries.flatten() {
            let p = entry.path();
            let kind = std::fs::read_to_string(p.join("type")).unwrap_or_default();
            if kind.trim().eq_ignore_ascii_case("mains") {
                ac_online = std::fs::read_to_string(p.join("online")).ok();
            } else if kind.trim().eq_ignore_ascii_case("battery") && capacity.is_none() {
                capacity = std::fs::read_to_string(p.join("capacity")).ok();
                status = std::fs::read_to_string(p.join("status")).ok();
            }
        }
        parse_linux_power_supply(ac_online.as_deref(), capacity.as_deref(), status.as_deref())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Gather the current System Details safely (zero subprocesses, zero mounted-
/// filesystem scans — panic-hook safe even if NFS/FUSE mounts are hung).
/// Uses `sysinfo` for memory/swap/CPU/OS/uptime and `std::env::consts` for
/// arch/family.
pub fn gather() -> SystemDetails {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.refresh_cpu_usage();

    let cpu = sys.cpus().first().map(|c| c.brand().trim().to_string());

    SystemDetails {
        os: sysinfo::System::name().unwrap_or_else(|| std::env::consts::OS.to_string()),
        os_version: sysinfo::System::os_version(),
        kernel_version: sysinfo::System::kernel_version(),
        arch: std::env::consts::ARCH.to_string(),
        family: std::env::consts::FAMILY.to_string(),
        hostname: sysinfo::System::host_name(),
        cpu: cpu.filter(|s| !s.is_empty()),
        cpu_count: sys.cpus().len(),
        total_memory_bytes: sys.total_memory(),
        used_memory_bytes: sys.used_memory(),
        swap_total_bytes: Some(sys.total_swap()),
        swap_used_bytes: Some(sys.used_swap()),
        uptime_sec: Some(sysinfo::System::uptime()),
        disks: Vec::new(),
        gpus: Vec::new(),
        power: None,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tauri_version: tauri::VERSION.to_string(),
        profile: build_profile(),
        enabled_features: enabled_features(),
    }
}

/// Extended snapshot for UI / `perf_system_details` — enriches [`gather`] with
/// mounted disks, cached GPU summary, and live AC/battery power readout. Never
/// call from a panic hook.
pub fn gather_extended() -> SystemDetails {
    let mut details = gather();
    let data_dir = dirs::data_dir();
    details.disks = gather_disks(data_dir.as_deref());
    details.gpus = gather_gpus_cached();
    details.power = gather_power_live();
    details
}

/// Render a single megabyte-rounded "used / total" string for the report.
pub fn format_memory(used: u64, total: u64) -> String {
    let mib = |bytes: u64| bytes / (1024 * 1024);
    format!("{} MiB / {} MiB", mib(used), mib(total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gather_populates_static_fields_and_uptime_and_disks() {
        let d = gather();
        assert_eq!(d.arch, std::env::consts::ARCH);
        assert_eq!(d.family, std::env::consts::FAMILY);
        assert_eq!(d.app_version, env!("CARGO_PKG_VERSION"));
        assert!(matches!(d.profile, "debug" | "release"));
        if sysinfo::IS_SUPPORTED_SYSTEM {
            assert!(d.total_memory_bytes > 0);
            assert!(d.uptime_sec.is_some());
        }
    }

    #[test]
    fn format_memory_rounds_to_mib() {
        assert_eq!(format_memory(0, 2 * 1024 * 1024), "0 MiB / 2 MiB");
        assert_eq!(format_memory(1024 * 1024, 8 * 1024 * 1024), "1 MiB / 8 MiB");
    }

    #[test]
    fn parses_macos_pmset_and_spdisplays() {
        let pmset = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t94%; charging; 0:15 remaining present: true\n";
        let power = parse_macos_pmset_battery(pmset).unwrap();
        assert_eq!(power.on_ac_power, Some(true));
        assert_eq!(power.charging, Some(true));
        assert!((power.battery_level.unwrap() - 0.94).abs() < 0.001);

        let sp = r#"{"SPDisplaysDataType":[{"sppci_model":"Apple M3 Max","spdisplays_vendor":"sppci_vendor_Apple","spdisplays_mtlgpufamilysupport":"spdisplays_metal3"}]}"#;
        let gpus = parse_macos_spdisplays_json(sp);
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].name, "Apple M3 Max");
        assert_eq!(gpus[0].vendor.as_deref(), Some("Apple"));
        assert_eq!(gpus[0].backend.as_deref(), Some("metal"));
    }

    #[test]
    fn parses_linux_power_supply() {
        let power = parse_linux_power_supply(Some("1\n"), Some("82\n"), Some("Charging\n")).unwrap();
        assert_eq!(power.on_ac_power, Some(true));
        assert_eq!(power.charging, Some(true));
        assert!((power.battery_level.unwrap() - 0.82).abs() < 0.001);
        assert!(parse_linux_power_supply(None, None, None).is_none());
    }

    #[test]
    fn enabled_features_is_subset_of_known() {
        let known = [
            "ocr-tesseract",
            "ocr-windows",
            "apple-vision",
            "ocr-ocrs",
            "ocr-paddle",
        ];
        for f in enabled_features() {
            assert!(known.contains(&f.as_str()), "unexpected feature: {f}");
        }
    }

    #[test]
    fn every_enabled_ocr_marker_is_reported() {
        let reported = enabled_features();
        for (enabled, name) in [
            (cfg!(feature = "ocr-tesseract"), "ocr-tesseract"),
            (cfg!(feature = "ocr-windows"), "ocr-windows"),
            (cfg!(feature = "ocr-ocrs"), "ocr-ocrs"),
            (cfg!(feature = "ocr-paddle"), "ocr-paddle"),
        ] {
            assert_eq!(
                enabled,
                reported.iter().any(|f| f == name),
                "{name}: compiled-in state and crash-report state disagree"
            );
        }
    }
}
