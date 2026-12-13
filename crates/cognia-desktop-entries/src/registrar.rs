//! Telling the OS about a published entry. On macOS that is LaunchServices:
//! `LSRegisterURL` registers the bundle without executing anything, so
//! Spotlight, the app list and `open -b` can find it before its first launch.
//!
//! The spike saw `LSRegisterURL` return `noErr` for a bundle under `/tmp`
//! and register nothing (evidence O6, decision D6), so success is confirmed
//! by looking the bundle id up afterwards. Registration is best effort: an
//! unregistered entry still launches from Finder, which registers it then.
//! Removal needs no deregistration: deleting the bundle drops its
//! LaunchServices record (O7).

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::ids::BundleId;

/// What registering an entry did, as recorded in the receipt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RegistrationOutcome {
    /// LaunchServices lists the entry's path under its bundle id.
    Confirmed,
    /// The OS reported success, but the lookup does not list the entry.
    NotConfirmed,
    /// The OS refused; `code` is its error code (an `OSStatus` on macOS).
    Failed { code: i32 },
}

/// Registers a published entry with the OS. Injectable so tests never touch
/// the user's LaunchServices database.
pub trait Registrar: Send + Sync {
    fn register(&self, entry: &Path, bundle_id: &BundleId) -> RegistrationOutcome;
}

/// Whether any of the paths LaunchServices lists is `entry`. Both sides are
/// canonicalized: LaunchServices reports `/private/var/…` for `/var/…`.
pub(crate) fn lists_entry(listed: &[std::path::PathBuf], entry: &Path) -> bool {
    let wanted = std::fs::canonicalize(entry).unwrap_or_else(|_| entry.to_path_buf());
    listed.iter().any(|path| {
        let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.clone());
        path == wanted
    })
}

/// `LSRegisterURL`, then `LSCopyApplicationURLsForBundleIdentifier`.
#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, Default)]
pub struct LaunchServicesRegistrar;

#[cfg(target_os = "macos")]
impl Registrar for LaunchServicesRegistrar {
    fn register(&self, entry: &Path, bundle_id: &BundleId) -> RegistrationOutcome {
        if let Err(code) = launch_services::register(entry) {
            log::warn!(
                "desktop entries: LSRegisterURL failed for {}: {code}",
                entry.display()
            );
            return RegistrationOutcome::Failed { code };
        }
        if lists_entry(
            &launch_services::registered_paths(bundle_id.as_str()),
            entry,
        ) {
            RegistrationOutcome::Confirmed
        } else {
            log::warn!(
                "desktop entries: LaunchServices does not list {} after registering it",
                entry.display()
            );
            RegistrationOutcome::NotConfirmed
        }
    }
}

#[cfg(target_os = "macos")]
mod launch_services {
    use std::path::{Path, PathBuf};
    use std::ptr;

    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{Boolean, TCFType};
    use core_foundation::error::{CFError, CFErrorRef};
    use core_foundation::string::{CFString, CFStringRef};
    use core_foundation::url::{CFURLRef, CFURL};

    /// `fnfErr`: the path could not become a file URL.
    const FILE_NOT_FOUND: i32 = -43;

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSRegisterURL(in_url: CFURLRef, in_update: Boolean) -> i32;
        fn LSCopyApplicationURLsForBundleIdentifier(
            in_bundle_identifier: CFStringRef,
            out_error: *mut CFErrorRef,
        ) -> CFArrayRef;
    }

    pub(super) fn register(entry: &Path) -> Result<(), i32> {
        let url = CFURL::from_path(entry, true).ok_or(FILE_NOT_FOUND)?;
        // `inUpdate = true`: re-read the bundle even if LaunchServices has a
        // record for this path, so a rebuilt entry's new icon and Info.plist
        // replace the old ones.
        // SAFETY: `url` is a live CFURL for the duration of the call.
        let status = unsafe { LSRegisterURL(url.as_concrete_TypeRef(), 1) };
        if status == 0 {
            Ok(())
        } else {
            Err(status)
        }
    }

    pub(super) fn registered_paths(bundle_id: &str) -> Vec<PathBuf> {
        let id = CFString::new(bundle_id);
        let mut error: CFErrorRef = ptr::null_mut();
        // SAFETY: `id` outlives the call; the result and the error follow the
        // Create rule and are released by their wrappers below.
        let array = unsafe {
            LSCopyApplicationURLsForBundleIdentifier(id.as_concrete_TypeRef(), &mut error)
        };
        if !error.is_null() {
            // "No application" comes back as an error; it only means an
            // empty list here.
            drop(unsafe { CFError::wrap_under_create_rule(error) });
        }
        if array.is_null() {
            return Vec::new();
        }
        let urls: CFArray<CFURL> = unsafe { CFArray::wrap_under_create_rule(array) };
        urls.iter().filter_map(|url| url.to_path()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_compares_canonical_paths() {
        let dir = tempfile::tempdir().unwrap();
        let entry = dir.path().join("Todo.app");
        std::fs::create_dir(&entry).unwrap();
        let canonical = std::fs::canonicalize(&entry).unwrap();
        assert!(lists_entry(&[canonical], &entry));
        assert!(lists_entry(std::slice::from_ref(&entry), &entry));
        assert!(!lists_entry(&[dir.path().join("Other.app")], &entry));
        assert!(!lists_entry(&[], &entry));
    }

    #[test]
    fn outcomes_serialize_with_a_status_tag() {
        let failed = RegistrationOutcome::Failed { code: -10814 };
        let json = serde_json::to_string(&failed).unwrap();
        assert_eq!(json, r#"{"status":"failed","code":-10814}"#);
        assert_eq!(
            serde_json::from_str::<RegistrationOutcome>(&json).unwrap(),
            failed
        );
        assert_eq!(
            serde_json::to_string(&RegistrationOutcome::NotConfirmed).unwrap(),
            r#"{"status":"notConfirmed"}"#
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_unknown_bundle_id_lists_nothing() {
        assert!(
            launch_services::registered_paths("com.cognia.desktop-entries.none.0f8fad5b")
                .is_empty()
        );
    }
}
