//! The locator: install id ↔ managed entry (ADR-0261 §6), on top of
//! `cognia-desktop-entries`.
//!
//! The install id IS the entry id, so there is no mapping table to lose. The
//! locator adds what is Artifact-specific: the entry's bundle id, the
//! launcher and the Info.plist keys it reads, the per-account install limit,
//! and the launch check against the receipt (revoked, other account,
//! unknown).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use cognia_desktop_entries::{
    AccountId, BundleId, EntryManager, EntryState, EntryStatus, InstallReport, InstallRequest,
    ListedReceipt, PurgeReport, RecoveryReport, RemoveReport, RemoveRequest, Stage,
};
use parking_lot::Mutex;

use crate::error::{ArtifactAppError, Result};
use crate::ids::InstallId;
use crate::limits::{ALERT_TEXT_MAX_BYTES, MAX_INSTALLS_PER_ACCOUNT};

/// The launcher's file name: `Contents/MacOS/<this>` in the host bundle (Tauri
/// strips the `-<target-triple>` suffix of `binaries/cognia-app-launcher-*`),
/// next to the debug host in development (`entry-launcher:prepare:dev`), and
/// the executable name inside every entry.
pub const LAUNCHER_FILE_NAME: &str = "cognia-app-launcher";

/// The Info.plist key the launcher reads its install id from.
pub const INSTALL_ID_INFO_KEY: &str = "CogniaArtifactAppInstallId";
/// The launcher's no-host alert, written in the person's language.
pub const HOST_MISSING_TITLE_KEY: &str = "CogniaHostMissingTitle";
pub const HOST_MISSING_MESSAGE_KEY: &str = "CogniaHostMissingMessage";
pub const HOST_MISSING_BUTTON_KEY: &str = "CogniaHostMissingButton";

/// Every entry's bundle id is this prefix plus the install id's 32 hex
/// digits, so it is unique per install and never reused after an uninstall.
pub const ENTRY_BUNDLE_ID_PREFIX: &str = "com.cognia.artifact-app.";

/// The launcher next to `host_executable`: where Tauri puts external binaries
/// in a packaged app and where the dev prepare step copies it.
pub fn launcher_beside(host_executable: &Path) -> Option<PathBuf> {
    host_executable
        .parent()
        .map(|dir| dir.join(LAUNCHER_FILE_NAME))
}

/// The entry's `CFBundleIdentifier`.
pub fn entry_bundle_id(install: &InstallId) -> BundleId {
    BundleId::parse(&format!(
        "{ENTRY_BUNDLE_ID_PREFIX}{}",
        install.entry_id().compact()
    ))
    .expect("the prefix and 32 hex digits form a valid bundle id")
}

/// The launcher's alert when no Cognia can be found, in the person's
/// language. The main window supplies it from its i18n messages.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostMissingAlert {
    pub title: String,
    pub message: String,
    pub button: String,
}

impl HostMissingAlert {
    pub fn new(title: &str, message: &str, button: &str) -> Result<Self> {
        for text in [title, message, button] {
            let trimmed = text.trim();
            if trimmed.is_empty()
                || text.len() > ALERT_TEXT_MAX_BYTES
                || text.chars().any(|c| c.is_control() && c != '\n')
            {
                return Err(ArtifactAppError::InvalidRequest("host missing alert"));
            }
        }
        Ok(Self {
            title: title.trim().to_owned(),
            message: message.trim().to_owned(),
            button: button.trim().to_owned(),
        })
    }
}

/// Create or replace an install's entry.
#[derive(Clone, Debug)]
pub struct CreateEntry {
    pub install_id: InstallId,
    pub local_account_id: AccountId,
    pub display_name: String,
    pub icon_png: Vec<u8>,
    pub generation: u64,
    pub alert: HostMissingAlert,
}

pub struct Locator {
    manager: EntryManager,
    launcher: PathBuf,
    max_installs: usize,
    /// Holds the install count and the create together, so two creates can
    /// never both pass the limit.
    create_lock: Mutex<()>,
}

impl Locator {
    pub fn new(manager: EntryManager, launcher: PathBuf) -> Self {
        Self::with_install_limit(manager, launcher, MAX_INSTALLS_PER_ACCOUNT)
    }

    pub fn with_install_limit(
        manager: EntryManager,
        launcher: PathBuf,
        max_installs: usize,
    ) -> Self {
        Self {
            manager,
            launcher,
            max_installs,
            create_lock: Mutex::new(()),
        }
    }

    /// The locator this build uses here: the OS entry manager with receipts
    /// in `receipts_dir` (a folder in the host's app data), and the launcher
    /// beside the host executable. `Unsupported` where there are no entries.
    pub fn system(receipts_dir: PathBuf, host_executable: &Path) -> Result<Self> {
        let manager = EntryManager::system(receipts_dir)?;
        let launcher = launcher_beside(host_executable).ok_or(ArtifactAppError::Unavailable(
            "the host executable has no folder",
        ))?;
        Ok(Self::new(manager, launcher))
    }

    pub fn launcher(&self) -> &Path {
        &self.launcher
    }

    /// Finish or undo what a crash interrupted. Run once at startup, before
    /// the first operation.
    pub fn recover(&self) -> Result<RecoveryReport> {
        Ok(self.manager.recover()?)
    }

    /// Installs of `account` that count against the limit: every receipt
    /// that is not a tombstone, except `except`.
    fn active_installs(&self, account: &AccountId, except: &InstallId) -> Result<usize> {
        Ok(self
            .manager
            .receipts()?
            .into_iter()
            .filter(|listed| match listed {
                ListedReceipt::Readable(receipt) => {
                    &receipt.local_account_id == account
                        && receipt.stage != Stage::Removed
                        && &receipt.entry_id != except.entry_id()
                }
                ListedReceipt::Unreadable { .. } => false,
            })
            .count())
    }

    pub fn create(&self, request: &CreateEntry) -> Result<InstallReport> {
        let _guard = self.create_lock.lock();
        if self.active_installs(&request.local_account_id, &request.install_id)?
            >= self.max_installs
        {
            return Err(ArtifactAppError::InstallLimit {
                limit: self.max_installs,
            });
        }
        let extra_info = BTreeMap::from([
            (
                INSTALL_ID_INFO_KEY.to_owned(),
                request.install_id.as_str().to_owned(),
            ),
            (
                HOST_MISSING_TITLE_KEY.to_owned(),
                request.alert.title.clone(),
            ),
            (
                HOST_MISSING_MESSAGE_KEY.to_owned(),
                request.alert.message.clone(),
            ),
            (
                HOST_MISSING_BUTTON_KEY.to_owned(),
                request.alert.button.clone(),
            ),
        ]);
        Ok(self.manager.install(&InstallRequest {
            entry_id: request.install_id.entry_id().clone(),
            local_account_id: request.local_account_id.clone(),
            display_name: request.display_name.clone(),
            bundle_id: entry_bundle_id(&request.install_id),
            icon_png: request.icon_png.clone(),
            launcher: self.launcher.clone(),
            extra_info,
            generation: request.generation,
        })?)
    }

    pub fn remove(
        &self,
        install: &InstallId,
        account: &AccountId,
        generation: u64,
    ) -> Result<RemoveReport> {
        Ok(self.manager.remove(&RemoveRequest {
            entry_id: install.entry_id().clone(),
            local_account_id: account.clone(),
            generation,
        })?)
    }

    pub fn status(&self, install: &InstallId) -> Result<EntryStatus> {
        Ok(self.manager.status(install.entry_id())?)
    }

    pub fn purge_account(&self, account: &AccountId) -> Result<PurgeReport> {
        Ok(self.manager.purge_account(account)?)
    }

    /// Whether the receipt lets `install` launch for `account`: a receipt
    /// exists, it is not removed or being removed, and it is that account's.
    /// A missing or foreign entry on disk still launches from inside Cognia;
    /// the main window offers to repair it.
    pub fn launch_check(&self, install: &InstallId, account: &AccountId) -> Result<()> {
        let status = self.status(install)?;
        match status.state {
            EntryState::NotInstalled | EntryState::Unreadable { .. } => {
                return Err(ArtifactAppError::EntryUnknown)
            }
            EntryState::Removing | EntryState::Removed => {
                return Err(ArtifactAppError::InstallRevoked)
            }
            _ => {}
        }
        if status.local_account_id.as_ref() != Some(account) {
            return Err(ArtifactAppError::EntryOtherAccount);
        }
        if !status.launchable {
            return Err(ArtifactAppError::EntryUnknown);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;

    use cognia_desktop_entries::{
        EntryManagerConfig, MacAppBundleWriter, ManagedRoot, Registrar, RegistrationOutcome, Signer,
    };

    use super::*;

    pub(crate) const ID: &str = "0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4b";

    struct NoSigner;
    impl Signer for NoSigner {
        fn sign(&self, _entry: &Path) -> std::result::Result<(), String> {
            Ok(())
        }
    }

    struct NoRegistrar;
    impl Registrar for NoRegistrar {
        fn register(&self, _entry: &Path, _bundle_id: &BundleId) -> RegistrationOutcome {
            RegistrationOutcome::Confirmed
        }
    }

    /// A 64×64 opaque PNG.
    pub(crate) fn icon() -> Vec<u8> {
        // Hand-built: signature, IHDR (64×64, 8-bit gray), one IDAT of a
        // stored (uncompressed) zlib block, IEND.
        fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let mut crc_input = kind.to_vec();
            crc_input.extend_from_slice(data);
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
        }
        fn crc32(bytes: &[u8]) -> u32 {
            let mut crc = 0xffff_ffffu32;
            for &byte in bytes {
                crc ^= u32::from(byte);
                for _ in 0..8 {
                    crc = if crc & 1 != 0 {
                        (crc >> 1) ^ 0xedb8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            !crc
        }
        fn adler32(bytes: &[u8]) -> u32 {
            let (mut a, mut b) = (1u32, 0u32);
            for &byte in bytes {
                a = (a + u32::from(byte)) % 65521;
                b = (b + a) % 65521;
            }
            (b << 16) | a
        }
        let side = 64u32;
        let mut raw = Vec::new();
        for _ in 0..side {
            raw.push(0); // filter: none
            raw.extend(std::iter::repeat_n(0x80u8, side as usize));
        }
        let mut zlib = vec![0x78, 0x01, 0x01];
        zlib.extend_from_slice(&(raw.len() as u16).to_le_bytes());
        zlib.extend_from_slice(&(!(raw.len() as u16)).to_le_bytes());
        zlib.extend_from_slice(&raw);
        zlib.extend_from_slice(&adler32(&raw).to_be_bytes());
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&side.to_be_bytes());
        ihdr.extend_from_slice(&side.to_be_bytes());
        ihdr.extend_from_slice(&[8, 0, 0, 0, 0]);
        chunk(&mut png, b"IHDR", &ihdr);
        chunk(&mut png, b"IDAT", &zlib);
        chunk(&mut png, b"IEND", &[]);
        png
    }

    pub(crate) fn locator_in(dir: &Path, max_installs: usize) -> Locator {
        let launcher = dir.join(LAUNCHER_FILE_NAME);
        let mut bytes = vec![0xcf, 0xfa, 0xed, 0xfe];
        bytes.resize(4096, 0);
        fs::write(&launcher, bytes).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let manager = EntryManager::new(
            EntryManagerConfig {
                root: ManagedRoot::new(dir.join("Applications/Cognia Apps")).unwrap(),
                receipts_dir: dir.join("receipts"),
            },
            Box::new(MacAppBundleWriter::new(
                Box::new(NoSigner),
                Box::new(NoRegistrar),
            )),
        );
        Locator::with_install_limit(manager, launcher, max_installs)
    }

    pub(crate) fn alert() -> HostMissingAlert {
        HostMissingAlert::new("找不到 Cognia", "请重新安装 Cognia。", "好").unwrap()
    }

    pub(crate) fn create(id: &str, account: &str, generation: u64) -> CreateEntry {
        CreateEntry {
            install_id: InstallId::parse(id).unwrap(),
            local_account_id: AccountId::parse(account).unwrap(),
            display_name: "待办".into(),
            icon_png: icon(),
            generation,
            alert: alert(),
        }
    }

    fn id(n: u8) -> String {
        format!("00000000-0000-4000-8000-0000000000{n:02x}")
    }

    #[test]
    fn creates_an_entry_whose_plist_carries_the_install_and_the_alert() {
        let dir = tempfile::tempdir().unwrap();
        let locator = locator_in(dir.path(), 20);
        let report = locator.create(&create(ID, "acct", 1)).unwrap();
        let plist = fs::read_to_string(report.path.join("Contents/Info.plist")).unwrap();
        for text in [
            INSTALL_ID_INFO_KEY,
            ID,
            HOST_MISSING_TITLE_KEY,
            "找不到 Cognia",
            HOST_MISSING_MESSAGE_KEY,
            HOST_MISSING_BUTTON_KEY,
            "com.cognia.artifact-app.0f8b3c2a1d4e4f6a9b7c2e5d8a1f3c4b",
            LAUNCHER_FILE_NAME,
        ] {
            assert!(plist.contains(text), "{text} missing from Info.plist");
        }
        let status = locator.status(&InstallId::parse(ID).unwrap()).unwrap();
        assert!(status.present() && status.launchable);
    }

    #[test]
    fn an_account_holds_at_most_twenty_installs() {
        let dir = tempfile::tempdir().unwrap();
        let locator = locator_in(dir.path(), 3);
        for n in 0..3 {
            locator.create(&create(&id(n), "acct", 1)).unwrap();
        }
        let refused = locator.create(&create(&id(3), "acct", 1)).unwrap_err();
        assert_eq!(refused.code(), "artifact_app_install_limit");
        // Replacing an existing install is not a new one.
        locator.create(&create(&id(0), "acct", 2)).unwrap();
        // Another account has its own allowance.
        locator.create(&create(&id(4), "other", 1)).unwrap();
        // A removed install frees its slot.
        locator
            .remove(
                &InstallId::parse(&id(1)).unwrap(),
                &AccountId::parse("acct").unwrap(),
                2,
            )
            .unwrap();
        locator.create(&create(&id(3), "acct", 1)).unwrap();
        assert_eq!(MAX_INSTALLS_PER_ACCOUNT, 20);
    }

    #[test]
    fn the_launch_check_reads_the_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let locator = locator_in(dir.path(), 20);
        let install = InstallId::parse(ID).unwrap();
        let acct = AccountId::parse("acct").unwrap();
        assert_eq!(
            locator.launch_check(&install, &acct).unwrap_err().code(),
            "artifact_app_entry_unknown"
        );
        locator.create(&create(ID, "acct", 1)).unwrap();
        locator.launch_check(&install, &acct).unwrap();
        assert_eq!(
            locator
                .launch_check(&install, &AccountId::parse("other").unwrap())
                .unwrap_err()
                .code(),
            "artifact_app_entry_other_account"
        );
        // An entry the person deleted from Finder still opens from Cognia.
        let path = locator.status(&install).unwrap();
        if let EntryState::Installed { path } = path.state {
            fs::remove_dir_all(path).unwrap();
        }
        locator.launch_check(&install, &acct).unwrap();
        locator.remove(&install, &acct, 2).unwrap();
        assert_eq!(
            locator.launch_check(&install, &acct).unwrap_err().code(),
            "artifact_app_install_revoked"
        );
    }

    #[test]
    fn alerts_must_be_short_single_purpose_text() {
        assert!(HostMissingAlert::new("t", "line one\nline two", "OK").is_ok());
        assert!(HostMissingAlert::new(" ", "m", "b").is_err());
        assert!(HostMissingAlert::new("t", "m", "b\u{7}").is_err());
        assert!(HostMissingAlert::new("t", &"m".repeat(1025), "b").is_err());
        assert_eq!(HostMissingAlert::new(" t ", "m", "b").unwrap().title, "t");
    }

    #[test]
    fn the_launcher_lives_beside_the_host() {
        assert_eq!(
            launcher_beside(Path::new(
                "/Applications/Cognia.app/Contents/MacOS/cognia-next"
            )),
            Some(PathBuf::from(
                "/Applications/Cognia.app/Contents/MacOS/cognia-app-launcher"
            ))
        );
        assert_eq!(
            entry_bundle_id(&InstallId::parse(ID).unwrap()).as_str(),
            "com.cognia.artifact-app.0f8b3c2a1d4e4f6a9b7c2e5d8a1f3c4b"
        );
    }

    #[test]
    fn the_launcher_source_reads_the_keys_this_crate_writes() {
        let source = include_str!("../native/macos/cognia-app-launcher.c");
        for (macro_name, value) in [
            ("INSTALL_ID_KEY", INSTALL_ID_INFO_KEY),
            ("HOST_MISSING_TITLE_KEY", HOST_MISSING_TITLE_KEY),
            ("HOST_MISSING_MESSAGE_KEY", HOST_MISSING_MESSAGE_KEY),
            ("HOST_MISSING_BUTTON_KEY", HOST_MISSING_BUTTON_KEY),
            (
                "LAUNCH_URL_PREFIX",
                &format!(
                    "{}://{}/",
                    crate::launch_url::LAUNCH_URL_SCHEMES[0],
                    crate::launch_url::LAUNCH_URL_HOST
                ),
            ),
        ] {
            assert!(
                source.contains(&format!("#define {macro_name} \"{value}\"")),
                "{macro_name} is not \"{value}\" in the launcher"
            );
        }
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../../src-tauri/tauri.conf.json")).unwrap();
        let identifier = config["identifier"].as_str().unwrap();
        assert!(source.contains(&format!("#define HOST_BUNDLE_ID \"{identifier}\"")));
        assert!(source.contains("#define INSTALL_ID_LENGTH 36"));
    }
}
