//! The macOS entry: a minimal `.app` bundle.
//!
//! ```text
//! <Name>.app/Contents/Info.plist                         bundle id, LSUIElement, caller keys
//! <Name>.app/Contents/MacOS/<launcher>                   copy of the host's launcher, 0755
//! <Name>.app/Contents/Resources/AppIcon.icns             from the PNG tile
//! <Name>.app/Contents/Resources/cognia-entry-owner.json  ownership marker
//! ```
//!
//! The launcher is the same Mach-O for every entry (decision D1); only the
//! plist and icon differ. Writing the files is plain filesystem work and is
//! built and tested on every platform; only the default [`Signer`] and
//! [`Registrar`] are macOS-specific.

use std::fs;
use std::io::Read;
use std::path::Path;

use crate::error::{EntryError, Result};
use crate::fsops;
use crate::icns;
use crate::ids::BundleId;
use crate::info_plist::{self, InfoPlist};
use crate::registrar::{Registrar, RegistrationOutcome};
use crate::signer::{self, Signer};
use crate::writer::{EntrySpec, EntryWriter, OwnerMarker, StageReport, WriterKind};

/// The ownership marker's file name in `Contents/Resources`. Inside the
/// bundle, so the signature seals it with everything else.
pub const MARKER_FILE_NAME: &str = "cognia-entry-owner.json";

/// The launcher is ~52 KB (evidence O4); anything near this bound is the
/// wrong file.
pub const MAX_LAUNCHER_BYTES: u64 = 16 * 1024 * 1024;

const MAX_MARKER_BYTES: u64 = 4096;

/// Mach-O and universal-binary magics as they appear on disk.
const MACH_O_MAGICS: [[u8; 4]; 4] = [
    [0xcf, 0xfa, 0xed, 0xfe], // MH_MAGIC_64, little-endian
    [0xce, 0xfa, 0xed, 0xfe], // MH_MAGIC, little-endian
    [0xca, 0xfe, 0xba, 0xbe], // FAT_MAGIC
    [0xca, 0xfe, 0xba, 0xbf], // FAT_MAGIC_64
];

pub struct MacAppBundleWriter {
    signer: Box<dyn Signer>,
    registrar: Box<dyn Registrar>,
}

impl MacAppBundleWriter {
    pub fn new(signer: Box<dyn Signer>, registrar: Box<dyn Registrar>) -> Self {
        Self { signer, registrar }
    }

    /// `codesign -s - --force` and LaunchServices.
    #[cfg(target_os = "macos")]
    pub fn system() -> Self {
        Self::new(
            Box::new(crate::signer::CodesignSigner::default()),
            Box::new(crate::registrar::LaunchServicesRegistrar),
        )
    }
}

/// The executable's name in `Contents/MacOS`: the launcher's own file name,
/// which must be a plain, non-hidden ASCII name.
fn executable_name(launcher: &Path) -> Result<&str> {
    let invalid = |reason: &str| EntryError::InvalidLauncher {
        path: launcher.to_path_buf(),
        reason: reason.to_owned(),
    };
    let name = launcher
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("the launcher path has no file name"))?;
    let plain = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if plain {
        Ok(name)
    } else {
        Err(invalid("the launcher's file name must be plain ASCII"))
    }
}

/// Read the launcher after checking it is an absolute path to a regular
/// Mach-O file of sane size.
fn read_launcher(launcher: &Path, whole: bool) -> Result<Vec<u8>> {
    let invalid = |reason: String| EntryError::InvalidLauncher {
        path: launcher.to_path_buf(),
        reason,
    };
    if !launcher.is_absolute() {
        return Err(invalid("the launcher path must be absolute".into()));
    }
    executable_name(launcher)?;
    let metadata = fs::metadata(launcher).map_err(|error| invalid(error.to_string()))?;
    if !metadata.is_file() {
        return Err(invalid("not a regular file".into()));
    }
    if metadata.len() > MAX_LAUNCHER_BYTES {
        return Err(invalid(format!("{} bytes is too large", metadata.len())));
    }
    let file = fs::File::open(launcher).map_err(|error| invalid(error.to_string()))?;
    let limit = if whole { MAX_LAUNCHER_BYTES + 1 } else { 4 };
    let mut bytes = Vec::new();
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|error| invalid(error.to_string()))?;
    if bytes.len() as u64 > MAX_LAUNCHER_BYTES {
        return Err(invalid("the launcher grew while it was read".into()));
    }
    let magic: Option<[u8; 4]> = bytes.get(..4).and_then(|head| head.try_into().ok());
    if !magic.is_some_and(|magic| MACH_O_MAGICS.contains(&magic)) {
        return Err(invalid("not a Mach-O executable".into()));
    }
    Ok(bytes)
}

impl EntryWriter for MacAppBundleWriter {
    fn kind(&self) -> WriterKind {
        WriterKind::MacAppBundle
    }

    fn validate(&self, spec: &EntrySpec<'_>) -> Result<()> {
        read_launcher(spec.launcher, false)?;
        icns::check_icon_png(spec.icon_png)?;
        info_plist::validate_extra_keys(spec.extra_info)
    }

    fn stage(
        &self,
        spec: &EntrySpec<'_>,
        marker: &OwnerMarker,
        staging: &Path,
    ) -> Result<StageReport> {
        // Everything is computed before the first byte is written, so a bad
        // input never leaves a partial bundle behind.
        let launcher = read_launcher(spec.launcher, true)?;
        let executable = executable_name(spec.launcher)?;
        let icon = icns::icns_from_png(spec.icon_png)?;
        let plist = InfoPlist {
            bundle_id: spec.bundle_id,
            display_name: spec.display_name,
            executable,
            generation: spec.generation,
            extra: spec.extra_info,
        }
        .to_xml()?;
        let marker_json = serde_json::to_vec(marker).map_err(|error| {
            EntryError::io("encode marker", staging, std::io::Error::from(error))
        })?;

        let contents = staging.join("Contents");
        let macos = contents.join("MacOS");
        let resources = contents.join("Resources");
        for dir in [staging, &contents, &macos, &resources] {
            fsops::create_dir(dir)?;
        }
        fsops::write_new_file(&contents.join("Info.plist"), &plist, 0o644)?;
        fsops::write_new_file(&macos.join(executable), &launcher, 0o755)?;
        fsops::write_new_file(&resources.join(info_plist::ICON_FILE_NAME), &icon, 0o644)?;
        fsops::write_new_file(&resources.join(MARKER_FILE_NAME), &marker_json, 0o644)?;

        // Never sign a published bundle in place (evidence O12): sign the
        // staged one, then make the signature durable with the rest.
        let signing = signer::sign_entry(self.signer.as_ref(), staging);
        fsops::sync_tree(staging).map_err(|error| EntryError::io("sync", staging, error))?;
        Ok(StageReport {
            signing: Some(signing),
        })
    }

    fn read_marker(&self, entry: &Path) -> Result<Option<OwnerMarker>> {
        if fsops::node(entry)? != fsops::Node::Dir {
            return Ok(None);
        }
        let Some(path) =
            fsops::regular_file_below(entry, &["Contents", "Resources", MARKER_FILE_NAME])?
        else {
            return Ok(None);
        };
        let Some(bytes) = fsops::read_bounded(&path, MAX_MARKER_BYTES)? else {
            return Ok(None);
        };
        // A marker that does not parse is not ours: someone else's file, or
        // ours mangled beyond proof. Either way it is never deleted.
        Ok(serde_json::from_slice(&bytes).ok())
    }

    fn register(&self, entry: &Path, bundle_id: &BundleId) -> Option<RegistrationOutcome> {
        Some(self.registrar.register(entry, bundle_id))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::ids::{EntryId, OwnerToken};
    use crate::signer::SigningOutcome;

    /// A signer that records calls and answers as told.
    #[derive(Clone, Default)]
    pub(crate) struct FakeSigner {
        pub(crate) fail: bool,
        pub(crate) calls: Arc<AtomicUsize>,
    }

    impl Signer for FakeSigner {
        fn sign(&self, entry: &Path) -> std::result::Result<(), String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert!(
                entry
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(crate::naming::STAGING_PREFIX),
                "only a staged bundle is ever signed"
            );
            if self.fail {
                Err("errSecInternalComponent".into())
            } else {
                Ok(())
            }
        }
    }

    #[derive(Clone, Default)]
    pub(crate) struct FakeRegistrar {
        pub(crate) calls: Arc<AtomicUsize>,
    }

    impl Registrar for FakeRegistrar {
        fn register(&self, _entry: &Path, _bundle_id: &BundleId) -> RegistrationOutcome {
            self.calls.fetch_add(1, Ordering::SeqCst);
            RegistrationOutcome::Confirmed
        }
    }

    /// A file that passes the Mach-O check.
    pub(crate) fn fake_launcher(dir: &Path) -> PathBuf {
        let path = dir.join("cognia-app-launcher");
        let mut bytes = vec![0xcf, 0xfa, 0xed, 0xfe];
        bytes.extend_from_slice(&[0u8; 60]);
        fs::write(&path, bytes).unwrap();
        path
    }

    fn writer(fail: bool) -> MacAppBundleWriter {
        MacAppBundleWriter::new(
            Box::new(FakeSigner {
                fail,
                calls: Arc::default(),
            }),
            Box::new(FakeRegistrar::default()),
        )
    }

    fn marker() -> OwnerMarker {
        OwnerMarker {
            entry_id: EntryId::parse("0f8fad5b-d9cb-469f-a165-70867728950e").unwrap(),
            owner_token: OwnerToken::generate(),
            generation: 4,
        }
    }

    #[test]
    fn a_staged_bundle_has_the_full_layout() {
        let dir = tempfile::tempdir().unwrap();
        let launcher = fake_launcher(dir.path());
        let png = crate::icns::tests::tile_png(256, 256);
        let bundle_id = BundleId::parse("com.example.todo").unwrap();
        let extra = BTreeMap::from([(
            "CogniaArtifactAppInstallId".to_string(),
            "0f8fad5b-d9cb-469f-a165-70867728950e".to_string(),
        )]);
        let spec = EntrySpec {
            display_name: "Todo",
            bundle_id: &bundle_id,
            icon_png: &png,
            launcher: &launcher,
            extra_info: &extra,
            generation: 4,
        };
        let writer = writer(false);
        writer.validate(&spec).unwrap();
        let staging = dir.path().join(".cognia-staging-x.app");
        let marker = marker();
        let report = writer.stage(&spec, &marker, &staging).unwrap();
        assert_eq!(report.signing, Some(SigningOutcome::Signed));
        let exe = staging.join("Contents/MacOS/cognia-app-launcher");
        assert_eq!(fs::read(&exe).unwrap(), fs::read(&launcher).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&exe).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }
        let icon = fs::read(staging.join("Contents/Resources/AppIcon.icns")).unwrap();
        assert_eq!(&icon[..4], b"icns");
        let plist = plist::Value::from_file(staging.join("Contents/Info.plist")).unwrap();
        let dict = plist.as_dictionary().unwrap();
        assert_eq!(
            dict.get("CFBundleExecutable")
                .and_then(plist::Value::as_string),
            Some("cognia-app-launcher")
        );
        assert_eq!(writer.read_marker(&staging).unwrap(), Some(marker));
        // Staging into an existing path is refused rather than merged.
        assert!(writer.stage(&spec, &self::marker(), &staging).is_err());
    }

    #[test]
    fn a_failed_signature_is_recorded_and_the_build_still_completes() {
        let dir = tempfile::tempdir().unwrap();
        let launcher = fake_launcher(dir.path());
        let png = crate::icns::tests::tile_png(64, 64);
        let bundle_id = BundleId::parse("com.example.todo").unwrap();
        let extra = BTreeMap::new();
        let spec = EntrySpec {
            display_name: "Todo",
            bundle_id: &bundle_id,
            icon_png: &png,
            launcher: &launcher,
            extra_info: &extra,
            generation: 1,
        };
        let staging = dir.path().join(".cognia-staging-y.app");
        let report = writer(true).stage(&spec, &marker(), &staging).unwrap();
        assert!(matches!(
            report.signing,
            Some(SigningOutcome::Failed { ref detail }) if detail == "errSecInternalComponent"
        ));
        assert!(staging.join("Contents/Info.plist").is_file());
    }

    #[test]
    fn launchers_must_be_absolute_mach_o_files() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("launcher.sh");
        fs::write(&script, "#!/bin/sh\nopen cognia://x\n").unwrap();
        assert_eq!(
            read_launcher(&script, true).unwrap_err().code(),
            "desktop_entries_invalid_launcher"
        );
        assert!(read_launcher(Path::new("relative/launcher"), true).is_err());
        assert!(read_launcher(dir.path(), true).is_err());
        assert!(read_launcher(&dir.path().join("missing"), true).is_err());
        let hidden = dir.path().join(".hidden");
        fs::copy(fake_launcher(dir.path()), &hidden).unwrap();
        assert!(read_launcher(&hidden, true).is_err());
        let universal = dir.path().join("universal");
        fs::write(&universal, [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]).unwrap();
        assert!(read_launcher(&universal, true).is_ok());
    }

    #[test]
    fn markers_are_only_read_from_real_bundles() {
        let dir = tempfile::tempdir().unwrap();
        let writer = writer(false);
        assert_eq!(
            writer.read_marker(&dir.path().join("missing.app")).unwrap(),
            None
        );
        let file = dir.path().join("File.app");
        fs::write(&file, "x").unwrap();
        assert_eq!(writer.read_marker(&file).unwrap(), None);
        let garbled = dir.path().join("Garbled.app");
        fs::create_dir_all(garbled.join("Contents/Resources")).unwrap();
        fs::write(
            garbled.join("Contents/Resources").join(MARKER_FILE_NAME),
            "{",
        )
        .unwrap();
        assert_eq!(writer.read_marker(&garbled).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_marker_reached_through_a_symlink_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(outside.path().join("Contents/Resources")).unwrap();
        fs::write(
            outside
                .path()
                .join("Contents/Resources")
                .join(MARKER_FILE_NAME),
            serde_json::to_vec(&marker()).unwrap(),
        )
        .unwrap();
        // The bundle itself is a link: not a real bundle, so not ours.
        let linked = dir.path().join("Linked.app");
        std::os::unix::fs::symlink(outside.path(), &linked).unwrap();
        assert_eq!(writer(false).read_marker(&linked).unwrap(), None);
        // A real bundle whose Resources is a link: refused outright.
        let bundle = dir.path().join("Bundle.app");
        fs::create_dir_all(bundle.join("Contents")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("Contents/Resources"),
            bundle.join("Contents/Resources"),
        )
        .unwrap();
        assert_eq!(
            writer(false).read_marker(&bundle).unwrap_err().code(),
            "desktop_entries_unsafe_path"
        );
    }
}
