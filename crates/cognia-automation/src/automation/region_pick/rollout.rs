//! Rollout and kill-switch state controlling whether the region picker and
//! individual-control snapping are enabled.
//!
//! Each supported desktop platform ships a default, and the person can still
//! override either switch in Settings. If a platform later shows a stray click,
//! the overlay in an image, or a cross-account read, turning a switch off
//! closes every entry point at once: [`super::RegionPicker::capabilities`] is
//! the one gate that the shell's `begin`, the selection toolbar, the attach
//! menu and the shortcut all read.
//!
//! The choice is kept on this device, beside the automation settings
//! (`<data_dir>/cognia/automation/region-picker.json`). It concerns this
//! machine's displays and accessibility permissions, so it is not synced with
//! the account.

use std::path::PathBuf;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};

use crate::automation::persist;

/// The two switches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Switches {
    /// The picker itself: screenshots, window snapping, free rectangles.
    pub enabled: bool,
    /// Snapping to individual controls and adding them as references.
    /// Turning only this off keeps window snapping and screenshots.
    pub element_snap: bool,
}

/// Default switches on macOS: region capture and AX control snapping enabled.
#[cfg(target_os = "macos")]
pub const PLATFORM_DEFAULTS: Switches = Switches {
    enabled: true,
    element_snap: true,
};

/// Default switches on Windows: region capture and UIA control snapping enabled.
#[cfg(target_os = "windows")]
pub const PLATFORM_DEFAULTS: Switches = Switches {
    enabled: true,
    element_snap: true,
};

/// Default switches on Linux: X11 window snapping / free drag and Wayland
/// screenshot portal enabled; AT-SPI control snapping stays off until verified.
#[cfg(target_os = "linux")]
pub const PLATFORM_DEFAULTS: Switches = Switches {
    enabled: true,
    element_snap: false,
};

/// Unsupported targets: the switches cannot open what is not there.
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub const PLATFORM_DEFAULTS: Switches = Switches {
    enabled: false,
    element_snap: false,
};

/// The person's own choices. `None` follows the platform default, so a
/// platform that later passes acceptance turns on for everyone who never
/// touched the switch.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionPickerPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_snap: Option<bool>,
}

impl RegionPickerPreferences {
    /// The switches in force.
    pub fn resolve(self, defaults: Switches) -> Switches {
        Switches {
            enabled: self.enabled.unwrap_or(defaults.enabled),
            element_snap: self.element_snap.unwrap_or(defaults.element_snap),
        }
    }
}

/// The switches as Settings shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RolloutState {
    /// In force: the person's choice, else the platform default.
    pub enabled: bool,
    pub element_snap: bool,
    /// What an unset switch follows here.
    pub defaults: Switches,
    pub preferences: RegionPickerPreferences,
}

impl RolloutState {
    pub fn new(preferences: RegionPickerPreferences, defaults: Switches) -> Self {
        let resolved = preferences.resolve(defaults);
        Self {
            enabled: resolved.enabled,
            element_snap: resolved.element_snap,
            defaults,
            preferences,
        }
    }
}

/// Where the choices live, and the copy in force.
pub struct PreferenceStore {
    /// `None` keeps the choices for this run only: tests, and a machine with
    /// no data directory (logged once at load).
    path: Option<PathBuf>,
    current: RwLock<RegionPickerPreferences>,
}

impl PreferenceStore {
    /// `<data_dir>/cognia/automation/region-picker.json`.
    pub fn default_path() -> Option<PathBuf> {
        persist::dir().map(|dir| dir.join("region-picker.json"))
    }

    /// Read the stored choices. A missing file means none were made. An
    /// unreadable or malformed one is treated the same way, which falls back
    /// to the platform defaults, so a corrupt file can only switch the
    /// picker off, never on.
    pub fn load(path: Option<PathBuf>) -> Self {
        let current = match &path {
            Some(path) => match std::fs::read_to_string(path) {
                Ok(json) => serde_json::from_str(&json).unwrap_or_else(|error| {
                    log::warn!("region picker: preferences unreadable, using defaults ({error})");
                    RegionPickerPreferences::default()
                }),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    RegionPickerPreferences::default()
                }
                Err(error) => {
                    log::warn!("region picker: preferences unreadable, using defaults ({error})");
                    RegionPickerPreferences::default()
                }
            },
            None => {
                log::warn!("region picker: no data directory; switch changes last this run only");
                RegionPickerPreferences::default()
            }
        };
        Self {
            path,
            current: RwLock::new(current),
        }
    }

    /// Choices that are never written anywhere.
    pub fn in_memory(initial: RegionPickerPreferences) -> Self {
        Self {
            path: None,
            current: RwLock::new(initial),
        }
    }

    pub fn get(&self) -> RegionPickerPreferences {
        *self.current.read()
    }

    /// Write the choices, then put them in force. When the write fails,
    /// nothing changes: a switch that reads "off" in Settings must not come
    /// back on at the next start.
    pub fn set(&self, preferences: RegionPickerPreferences) -> Result<(), String> {
        let mut current = self.current.write();
        if let Some(path) = &self.path {
            persist::write_json(path, &preferences).map_err(|error| error.to_string())?;
        }
        *current = preferences;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OFF: Switches = Switches {
        enabled: false,
        element_snap: false,
    };
    const ON: Switches = Switches {
        enabled: true,
        element_snap: true,
    };

    #[test]
    fn unset_switches_follow_the_platform_default() {
        let none = RegionPickerPreferences::default();
        assert_eq!(none.resolve(OFF), OFF);
        assert_eq!(none.resolve(ON), ON);
    }

    #[test]
    fn a_choice_overrides_the_default_either_way() {
        let picker_only = RegionPickerPreferences {
            enabled: Some(true),
            element_snap: Some(false),
        };
        assert_eq!(
            picker_only.resolve(OFF),
            Switches {
                enabled: true,
                element_snap: false
            }
        );
        let off = RegionPickerPreferences {
            enabled: Some(false),
            element_snap: None,
        };
        assert_eq!(
            off.resolve(ON),
            Switches {
                enabled: false,
                element_snap: true
            }
        );
    }

    #[test]
    fn desktop_platforms_default_on_with_platform_appropriate_element_snap() {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        assert_eq!(PLATFORM_DEFAULTS, ON);
        #[cfg(target_os = "linux")]
        assert_eq!(
            PLATFORM_DEFAULTS,
            Switches {
                enabled: true,
                element_snap: false,
            }
        );
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        assert_eq!(PLATFORM_DEFAULTS, OFF);
    }

    #[test]
    fn the_state_reports_what_is_in_force_and_why() {
        let state = RolloutState::new(
            RegionPickerPreferences {
                enabled: Some(true),
                element_snap: None,
            },
            OFF,
        );
        assert!(state.enabled);
        assert!(!state.element_snap);
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            serde_json::json!({
                "enabled": true,
                "elementSnap": false,
                "defaults": { "enabled": false, "elementSnap": false },
                "preferences": { "enabled": true },
            })
        );
    }

    #[test]
    fn choices_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("region-picker.json");
        let store = PreferenceStore::load(Some(path.clone()));
        assert_eq!(store.get(), RegionPickerPreferences::default());
        let chosen = RegionPickerPreferences {
            enabled: Some(true),
            element_snap: Some(false),
        };
        store.set(chosen).unwrap();
        assert_eq!(PreferenceStore::load(Some(path)).get(), chosen);
    }

    #[test]
    fn a_corrupt_file_reads_as_no_choice_so_it_can_only_switch_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("region-picker.json");
        std::fs::write(&path, "{ not json").unwrap();
        let store = PreferenceStore::load(Some(path));
        assert_eq!(store.get(), RegionPickerPreferences::default());
        assert_eq!(store.get().resolve(OFF), OFF);
    }

    #[test]
    fn a_failed_write_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be: the write cannot replace it.
        let path = dir.path().join("region-picker.json");
        std::fs::create_dir(&path).unwrap();
        let store = PreferenceStore::load(Some(path));
        let before = store.get();
        let result = store.set(RegionPickerPreferences {
            enabled: Some(true),
            element_snap: Some(true),
        });
        assert!(result.is_err());
        assert_eq!(store.get(), before);
    }

    #[test]
    fn in_memory_choices_apply_without_a_file() {
        let store = PreferenceStore::in_memory(RegionPickerPreferences::default());
        let chosen = RegionPickerPreferences {
            enabled: Some(true),
            element_snap: None,
        };
        store.set(chosen).unwrap();
        assert_eq!(store.get(), chosen);
    }
}
