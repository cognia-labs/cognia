//! The platform seam. [`EntryManager`](crate::EntryManager) owns naming,
//! receipts, the stage machine and the atomic publish; an [`EntryWriter`]
//! owns what an entry *is* on one platform: how to build it, where its
//! ownership marker lives, and how the OS learns about it.
//!
//! macOS writes `.app` bundles ([`MacAppBundleWriter`]). The Windows writer
//! (a Start-menu `.lnk` with the AppUserModelID `Cognia.App.<id>` and relaunch
//! properties, ADR-0261 §6) implements this same trait in a later phase and
//! adds its own [`WriterKind`]; until then Windows gets a typed
//! [`EntryError::Unsupported`], never a half-working writer.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{EntryError, Result};
use crate::ids::{BundleId, EntryId, OwnerToken};
use crate::registrar::RegistrationOutcome;
use crate::root::ManagedRoot;
use crate::signer::SigningOutcome;

/// Which writer made an entry. Recorded in the receipt, so a receipt written
/// by one writer is never acted on by another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriterKind {
    /// A `.app` bundle under the managed root.
    MacAppBundle,
}

impl WriterKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MacAppBundle => "macos-app-bundle",
        }
    }

    /// The extension of entry names in the managed root.
    pub fn extension(self) -> &'static str {
        match self {
            Self::MacAppBundle => "app",
        }
    }
}

/// What the caller asked to build, after the manager validated the ids and
/// cleaned the display name.
#[derive(Clone, Copy, Debug)]
pub struct EntrySpec<'a> {
    pub display_name: &'a str,
    pub bundle_id: &'a BundleId,
    pub icon_png: &'a [u8],
    pub launcher: &'a Path,
    pub extra_info: &'a BTreeMap<String, String>,
    pub generation: u64,
}

/// The per-entry ownership marker the writer stores inside every entry it
/// builds. The manager deletes an entry only when the marker's id and token
/// match the receipt, and tells an old build from a new one by generation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerMarker {
    pub entry_id: EntryId,
    pub owner_token: OwnerToken,
    pub generation: u64,
}

impl OwnerMarker {
    pub fn is_owned_by(&self, entry_id: &EntryId, owner_token: &OwnerToken) -> bool {
        &self.entry_id == entry_id && &self.owner_token == owner_token
    }
}

/// What building an entry did besides writing files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StageReport {
    /// `None` for writers whose entries are not signed.
    pub signing: Option<SigningOutcome>,
}

pub trait EntryWriter: Send + Sync {
    fn kind(&self) -> WriterKind;

    /// Check a request without writing anything, so a bad launcher or icon
    /// is refused before a receipt changes.
    fn validate(&self, spec: &EntrySpec<'_>) -> Result<()>;

    /// Build a complete entry at `staging`, a path inside the managed root
    /// that does not exist yet, carrying `marker`. Everything written must be
    /// durable when this returns: the manager publishes it by rename next.
    /// On error the manager removes whatever was left at `staging`.
    fn stage(
        &self,
        spec: &EntrySpec<'_>,
        marker: &OwnerMarker,
        staging: &Path,
    ) -> Result<StageReport>;

    /// The marker of the entry at `entry`, never following a symlink.
    /// `Ok(None)` when there is no readable marker: the entry is not ours.
    fn read_marker(&self, entry: &Path) -> Result<Option<OwnerMarker>>;

    /// Tell the OS about a published entry. `None` when the platform has no
    /// such step. Best effort: the outcome is recorded, never fatal.
    fn register(&self, entry: &Path, bundle_id: &BundleId) -> Option<RegistrationOutcome>;
}

/// The platforms a host build can run on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostPlatform {
    MacOs,
    Windows,
    Linux,
    Other,
}

impl HostPlatform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Other
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::MacOs => "macos",
            Self::Windows => "windows",
            Self::Linux => "linux",
            Self::Other => "this platform",
        }
    }
}

/// The writer this build uses on `platform`, with the OS signer and
/// registrar. Only a macOS build on macOS has one today.
pub fn system_writer(platform: HostPlatform) -> Result<Box<dyn EntryWriter>> {
    match platform {
        #[cfg(target_os = "macos")]
        HostPlatform::MacOs => Ok(Box::new(crate::macos_bundle::MacAppBundleWriter::system())),
        #[cfg(not(target_os = "macos"))]
        HostPlatform::MacOs => Err(EntryError::Unsupported {
            platform: "macos",
            detail: "this build was not compiled for macOS",
        }),
        HostPlatform::Windows => Err(EntryError::Unsupported {
            platform: "windows",
            detail: "the Start-menu shortcut writer is not part of this build",
        }),
        HostPlatform::Linux | HostPlatform::Other => Err(EntryError::Unsupported {
            platform: platform.name(),
            detail: "there is no managed app entry on this platform",
        }),
    }
}

/// The managed root this build uses on `platform`.
pub fn system_root(platform: HostPlatform) -> Result<ManagedRoot> {
    // The root and the writer come as a pair: no root without a writer.
    system_writer(platform)?;
    match platform {
        HostPlatform::MacOs => ManagedRoot::macos_default(),
        _ => Err(EntryError::Unsupported {
            platform: platform.name(),
            detail: "there is no managed app entry on this platform",
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_and_linux_are_typed_unsupported() {
        for platform in [
            HostPlatform::Windows,
            HostPlatform::Linux,
            HostPlatform::Other,
        ] {
            let error = system_writer(platform).err().unwrap();
            assert_eq!(error.code(), "desktop_entries_unsupported");
            assert!(matches!(error, EntryError::Unsupported { .. }));
            assert_eq!(
                system_root(platform).unwrap_err().code(),
                "desktop_entries_unsupported"
            );
        }
        assert!(matches!(
            system_writer(HostPlatform::Windows),
            Err(EntryError::Unsupported {
                platform: "windows",
                ..
            })
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_builds_write_app_bundles() {
        assert_eq!(HostPlatform::current(), HostPlatform::MacOs);
        let writer = system_writer(HostPlatform::MacOs).unwrap();
        assert_eq!(writer.kind(), WriterKind::MacAppBundle);
        assert_eq!(writer.kind().extension(), "app");
        assert!(system_root(HostPlatform::MacOs)
            .unwrap()
            .path()
            .ends_with("Applications/Cognia Apps"));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_builds_have_no_macos_writer() {
        assert_eq!(
            system_writer(HostPlatform::MacOs).err().unwrap().code(),
            "desktop_entries_unsupported"
        );
    }

    #[test]
    fn markers_prove_ownership_by_id_and_token() {
        let id = EntryId::parse("0f8fad5b-d9cb-469f-a165-70867728950e").unwrap();
        let token = OwnerToken::generate();
        let marker = OwnerMarker {
            entry_id: id.clone(),
            owner_token: token.clone(),
            generation: 2,
        };
        assert!(marker.is_owned_by(&id, &token));
        assert!(!marker.is_owned_by(&id, &OwnerToken::generate()));
        let other = EntryId::parse("1b4e28ba-2fa1-41d2-883f-0016d3cca427").unwrap();
        assert!(!marker.is_owned_by(&other, &token));
        let json = serde_json::to_string(&marker).unwrap();
        assert_eq!(serde_json::from_str::<OwnerMarker>(&json).unwrap(), marker);
    }
}
