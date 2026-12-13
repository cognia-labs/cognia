//! Managed OS entries for apps the Cognia desktop host launches (ADR-0261 §6).
//!
//! An entry is the thing the OS lists and the user clicks: on macOS a minimal
//! `.app` in `~/Applications/Cognia Apps/` whose launcher opens a URL in the
//! running host. This crate creates, verifies, replaces and removes such
//! entries and keeps an ownership receipt for each, so every operation can be
//! finished or undone after a crash. It is generic: the caller supplies an
//! opaque entry id, the account, a display name, a bundle id, a PNG icon,
//! the launcher executable, extra Info.plist strings and an operation
//! generation. It knows nothing about Artifacts, enforces no product limits
//! and has no Tauri commands; `cognia-artifact-apps` owns all of that.
//!
//! Start with [`EntryManager`]: [`EntryManager::recover`] at startup, then
//! [`EntryManager::install`], [`EntryManager::remove`],
//! [`EntryManager::status`] and [`EntryManager::purge_account`].

mod error;
mod fsops;
mod icns;
mod ids;
mod info_plist;
mod macos_bundle;
mod manager;
mod naming;
mod receipt;
mod registrar;
mod root;
mod signer;
mod writer;

pub use error::{EntryError, Result};
pub use icns::{check_icon_png, icns_from_png, ICNS_ELEMENTS};
pub use ids::{AccountId, BundleId, EntryId, OwnerToken};
pub use info_plist::{validate_extra_keys, InfoPlist, ICON_FILE_NAME, MINIMUM_SYSTEM_VERSION};
pub use macos_bundle::{MacAppBundleWriter, MARKER_FILE_NAME};
pub use manager::{
    EntryManager, EntryManagerConfig, EntryState, EntryStatus, InstallReport, InstallRequest,
    PurgeReport, RecoveryReport, RemoveReport, RemoveRequest,
};
pub use naming::{candidate_names, clean_display_name, safe_stem};
pub use receipt::{ListedReceipt, Pending, Receipt, Stage};
#[cfg(target_os = "macos")]
pub use registrar::LaunchServicesRegistrar;
pub use registrar::{Registrar, RegistrationOutcome};
pub use root::{ManagedRoot, MACOS_ROOT_FOLDER, ROOT_MARKER_NAME};
#[cfg(target_os = "macos")]
pub use signer::CodesignSigner;
pub use signer::{Signer, SigningOutcome};
pub use writer::{
    system_root, system_writer, EntrySpec, EntryWriter, HostPlatform, OwnerMarker, StageReport,
    WriterKind,
};
