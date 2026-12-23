//! A host's own update settings and catalog trust, in its data dir.
//!
//! The channel is the owner's: their device pushes the channel its Update
//! Center follows when it pairs and whenever it changes (ADR-0224), and
//! the host panel can change it. Auto-update is on unless someone turned it
//! off. The rollout bucket is drawn once from local randomness and never
//! derived from an account or device id, like the app's
//! (`lib/updates/rollout.ts`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cognia_update_catalog::client::TrustFile;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// `<data dir>/updates`.
pub const UPDATES_DIR: &str = "updates";
const SETTINGS_FILE: &str = "host-update.json";
const TRUST_FILE: &str = "trust.json";

/// Channels an owner may put a host on. `canary` is internal, as in the app.
pub const SELECTABLE_CHANNELS: [&str; 2] = ["stable", "beta"];

/// The channel `raw` names, if it is one a host may follow.
pub fn normalize_channel(raw: &str) -> Option<&'static str> {
    let raw = raw.trim();
    SELECTABLE_CHANNELS
        .into_iter()
        .find(|channel| channel.eq_ignore_ascii_case(raw))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostUpdateSettings {
    pub channel: String,
    pub auto_update: bool,
    /// 0..10000, drawn once.
    pub rollout_bucket: u32,
    /// The device that last set the channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_set_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_set_at_ms: Option<i64>,
}

impl HostUpdateSettings {
    fn fresh() -> Self {
        Self {
            channel: "stable".to_owned(),
            auto_update: true,
            rollout_bucket: rand::random::<u32>() % 10_000,
            channel_set_by: None,
            channel_set_at_ms: None,
        }
    }
}

/// Reads and writes the settings and trust files. This process is the only
/// writer, so the settings are read from disk once and kept.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    dir: PathBuf,
    known: Arc<Mutex<Option<HostUpdateSettings>>>,
}

impl SettingsStore {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join(UPDATES_DIR),
            known: Arc::default(),
        }
    }

    /// The saved settings. A first start, and a file that holds no usable
    /// settings, get fresh ones, saved now so the bucket stays put. A file
    /// that cannot be read is an error: it may say automatic updates are off,
    /// so it is neither replaced nor guessed at.
    pub fn load(&self) -> Result<HostUpdateSettings, String> {
        let mut known = self.known.lock();
        if let Some(settings) = known.as_ref() {
            return Ok(settings.clone());
        }
        let path = self.dir.join(SETTINGS_FILE);
        let saved = match std::fs::read(&path) {
            Ok(raw) => serde_json::from_slice(&raw)
                .ok()
                .filter(|settings: &HostUpdateSettings| {
                    normalize_channel(&settings.channel).is_some()
                        && settings.rollout_bucket < 10_000
                }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("the update settings could not be read: {error}")),
        };
        let settings = saved.unwrap_or_else(|| {
            let fresh = HostUpdateSettings::fresh();
            if let Err(error) = write_json(&path, &fresh) {
                log::warn!("host update: could not save fresh settings: {error}");
            }
            fresh
        });
        *known = Some(settings.clone());
        Ok(settings)
    }

    pub fn save(&self, settings: &HostUpdateSettings) -> Result<(), String> {
        let mut known = self.known.lock();
        write_json(&self.dir.join(SETTINGS_FILE), settings)?;
        *known = Some(settings.clone());
        Ok(())
    }

    /// Where this host keeps the trust state it verifies catalogs with.
    pub fn trust(&self) -> TrustFile {
        TrustFile::new(self.dir.join(TRUST_FILE))
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path.parent().ok_or("settings path has no parent")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let body = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    // Synced before the rename: a power cut must not leave an empty file,
    // which reads as damaged and loses the owner's choice.
    std::io::Write::write_all(&mut temp, &body)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    temp.persist(path)
        .map(|_| ())
        .map_err(|error| error.error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_starts_on_stable_with_updates_on_and_keeps_its_bucket() {
        let tmp = tempfile::tempdir().unwrap();
        let store = SettingsStore::new(tmp.path());
        let first = store.load().unwrap();
        assert_eq!(first.channel, "stable");
        assert!(first.auto_update);
        assert!(first.rollout_bucket < 10_000);
        let restarted = SettingsStore::new(tmp.path());
        assert_eq!(restarted.load().unwrap(), first, "the bucket is drawn once");
    }

    #[test]
    fn only_selectable_channels_are_accepted() {
        assert_eq!(normalize_channel(" Beta "), Some("beta"));
        assert_eq!(normalize_channel("stable"), Some("stable"));
        assert_eq!(normalize_channel("canary"), None);
        assert_eq!(normalize_channel("nightly"), None);
    }

    #[test]
    fn a_damaged_settings_file_is_replaced_not_trusted() {
        let tmp = tempfile::tempdir().unwrap();
        let store = SettingsStore::new(tmp.path());
        std::fs::create_dir_all(tmp.path().join(UPDATES_DIR)).unwrap();
        std::fs::write(
            tmp.path().join(UPDATES_DIR).join(SETTINGS_FILE),
            r#"{"channel":"canary","autoUpdate":false,"rolloutBucket":5}"#,
        )
        .unwrap();
        assert_eq!(store.load().unwrap().channel, "stable");
    }

    /// H12: a settings file that cannot be read right now keeps what its owner
    /// chose; once readable again it says so.
    #[test]
    fn unreadable_settings_are_neither_replaced_nor_guessed_at() {
        let tmp = tempfile::tempdir().unwrap();
        let mut chosen = SettingsStore::new(tmp.path()).load().unwrap();
        chosen.auto_update = false;
        chosen.rollout_bucket = 4_321;
        SettingsStore::new(tmp.path()).save(&chosen).unwrap();

        // A directory in its place is an IO error for every user, root too.
        let file = tmp.path().join(UPDATES_DIR).join(SETTINGS_FILE);
        let aside = tmp.path().join("aside.json");
        std::fs::rename(&file, &aside).unwrap();
        std::fs::create_dir(&file).unwrap();
        let store = SettingsStore::new(tmp.path());
        assert!(store.load().unwrap_err().contains("could not be read"));
        assert!(file.is_dir(), "nothing replaced it");

        std::fs::remove_dir(&file).unwrap();
        std::fs::rename(&aside, &file).unwrap();
        assert_eq!(store.load().unwrap(), chosen);
        // Known from here on: a later failure cannot turn updates back on.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert_eq!(store.load().unwrap(), chosen);
    }
}
