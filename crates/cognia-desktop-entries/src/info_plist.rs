//! `Contents/Info.plist` of a macOS entry. The crate sets the keys that make
//! the folder a launchable, Dock-less app; the caller adds string keys of its
//! own (the launcher's `CogniaArtifactAppInstallId` and the localized
//! no-host alert text), which may not shadow any key the OS interprets.

use std::collections::BTreeMap;

use plist::{Dictionary, Value};

use crate::error::EntryError;
use crate::ids::BundleId;

/// Must match `bundle.macOS.minimumSystemVersion` in
/// `src-tauri/tauri.conf.json`: the entry is useless on a system the host
/// cannot run on. A test reads that file and pins the two together.
pub const MINIMUM_SYSTEM_VERSION: &str = "14.4";

/// `Contents/Resources/<this>`, named by `CFBundleIconFile`.
pub const ICON_FILE_NAME: &str = "AppIcon.icns";

/// Keys this crate writes. A caller key may not replace one of them.
const CRATE_KEYS: [&str; 11] = [
    "CFBundleDisplayName",
    "CFBundleExecutable",
    "CFBundleIconFile",
    "CFBundleIdentifier",
    "CFBundleInfoDictionaryVersion",
    "CFBundleName",
    "CFBundlePackageType",
    "CFBundleShortVersionString",
    "CFBundleVersion",
    "LSMinimumSystemVersion",
    "LSUIElement",
];

/// Apple's namespaces: keys there change how the OS launches, sandboxes or
/// lists the bundle, so a caller can never set one.
const RESERVED_PREFIXES: [&str; 3] = ["CF", "LS", "NS"];

pub const MAX_EXTRA_KEYS: usize = 32;
pub const MAX_EXTRA_KEY_BYTES: usize = 128;
pub const MAX_EXTRA_VALUE_BYTES: usize = 4096;

/// Refuse caller keys that are malformed, too many, in Apple's namespaces or
/// one of the crate's, and values XML cannot carry.
pub fn validate_extra_keys(extra: &BTreeMap<String, String>) -> Result<(), EntryError> {
    let invalid = |key: &str, reason: &'static str| EntryError::InvalidInfoKey {
        key: key.chars().take(64).collect(),
        reason,
    };
    if extra.len() > MAX_EXTRA_KEYS {
        return Err(invalid("*", "too many extra keys"));
    }
    for (key, value) in extra {
        let well_formed = !key.is_empty()
            && key.len() <= MAX_EXTRA_KEY_BYTES
            && key.as_bytes()[0].is_ascii_alphabetic()
            && key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
        if !well_formed {
            return Err(invalid(
                key,
                "keys are ASCII letters, digits, `_`, `.` and `-`",
            ));
        }
        if CRATE_KEYS.contains(&key.as_str())
            || RESERVED_PREFIXES
                .iter()
                .any(|prefix| key.starts_with(prefix))
        {
            return Err(invalid(key, "reserved for the OS or this crate"));
        }
        if value.len() > MAX_EXTRA_VALUE_BYTES {
            return Err(invalid(key, "value is too long"));
        }
        // XML 1.0 cannot carry other C0 controls; `plutil -lint` would
        // reject the file and the launcher could not read its own plist.
        if value
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(invalid(key, "value has control characters"));
        }
    }
    Ok(())
}

pub struct InfoPlist<'a> {
    pub bundle_id: &'a BundleId,
    /// Already cleaned by `naming::clean_display_name`.
    pub display_name: &'a str,
    /// File name in `Contents/MacOS`.
    pub executable: &'a str,
    /// The operation generation, as `CFBundleVersion`.
    pub generation: u64,
    pub extra: &'a BTreeMap<String, String>,
}

impl InfoPlist<'_> {
    pub fn to_xml(&self) -> Result<Vec<u8>, EntryError> {
        validate_extra_keys(self.extra)?;
        let mut dict = Dictionary::new();
        for (key, value) in self.extra {
            dict.insert(key.clone(), Value::String(value.clone()));
        }
        let text = |value: &str| Value::String(value.to_owned());
        dict.insert("CFBundleIdentifier".into(), text(self.bundle_id.as_str()));
        dict.insert("CFBundleName".into(), text(self.display_name));
        dict.insert("CFBundleDisplayName".into(), text(self.display_name));
        dict.insert("CFBundleExecutable".into(), text(self.executable));
        dict.insert("CFBundleIconFile".into(), text(ICON_FILE_NAME));
        dict.insert("CFBundlePackageType".into(), text("APPL"));
        dict.insert("CFBundleInfoDictionaryVersion".into(), text("6.0"));
        // LaunchServices compares CFBundleVersion when it re-registers a
        // bundle at the same path; a rebuilt entry carries a higher one, so
        // the new icon and name replace the cached ones.
        let version = self.generation.to_string();
        dict.insert("CFBundleVersion".into(), text(&version));
        dict.insert("CFBundleShortVersionString".into(), text(&version));
        dict.insert(
            "LSMinimumSystemVersion".into(),
            text(MINIMUM_SYSTEM_VERSION),
        );
        // No Dock tile and no menu bar while the launcher runs for a few
        // milliseconds (evidence O5, decision D1).
        dict.insert("LSUIElement".into(), Value::Boolean(true));
        let mut xml = Vec::new();
        Value::Dictionary(dict)
            .to_writer_xml(&mut xml)
            .map_err(|error| EntryError::InvalidInfoKey {
                key: "*".into(),
                reason: if error.is_io() {
                    "the plist could not be written"
                } else {
                    "the plist could not be encoded"
                },
            })?;
        Ok(xml)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extra() -> BTreeMap<String, String> {
        BTreeMap::from([
            (
                "CogniaArtifactAppInstallId".to_string(),
                "0f8fad5b-d9cb-469f-a165-70867728950e".to_string(),
            ),
            (
                "CogniaHostMissingTitle".to_string(),
                "找不到 Cognia".to_string(),
            ),
            (
                "CogniaHostMissingMessage".to_string(),
                "请重新安装 Cognia。\n然后再打开这个应用。".to_string(),
            ),
        ])
    }

    fn parse(xml: &[u8]) -> Dictionary {
        Value::from_reader_xml(xml)
            .unwrap()
            .into_dictionary()
            .unwrap()
    }

    #[test]
    fn the_plist_has_every_launch_key_plus_the_callers() {
        let bundle_id = BundleId::parse("com.cognia.desktop.app.0f8fad5b").unwrap();
        let extra = extra();
        let xml = InfoPlist {
            bundle_id: &bundle_id,
            display_name: "待办 / Todo",
            executable: "cognia-app-launcher",
            generation: 7,
            extra: &extra,
        }
        .to_xml()
        .unwrap();
        let dict = parse(&xml);
        let string = |key: &str| dict.get(key).and_then(Value::as_string).unwrap().to_owned();
        assert_eq!(
            string("CFBundleIdentifier"),
            "com.cognia.desktop.app.0f8fad5b"
        );
        assert_eq!(string("CFBundleName"), "待办 / Todo");
        assert_eq!(string("CFBundleDisplayName"), "待办 / Todo");
        assert_eq!(string("CFBundleExecutable"), "cognia-app-launcher");
        assert_eq!(string("CFBundleIconFile"), "AppIcon.icns");
        assert_eq!(string("CFBundlePackageType"), "APPL");
        assert_eq!(string("CFBundleVersion"), "7");
        assert_eq!(string("LSMinimumSystemVersion"), MINIMUM_SYSTEM_VERSION);
        assert_eq!(
            dict.get("LSUIElement").and_then(Value::as_boolean),
            Some(true)
        );
        for (key, value) in extra {
            assert_eq!(string(&key), value);
        }
    }

    #[test]
    fn caller_keys_cannot_shadow_os_keys() {
        for key in [
            "CFBundleIdentifier",
            "LSUIElement",
            "NSAppTransportSecurity",
            "LSEnvironment",
            "CFBundleURLTypes",
        ] {
            let error = validate_extra_keys(&BTreeMap::from([(key.to_string(), "x".to_string())]))
                .unwrap_err();
            assert_eq!(error.code(), "desktop_entries_invalid_info_key", "{key}");
        }
        for key in ["", "1Cognia", "Cognia Key", "Cognia/Key", &"K".repeat(129)] {
            assert!(
                validate_extra_keys(&BTreeMap::from([(key.to_string(), "x".to_string())])).is_err(),
                "{key}"
            );
        }
        let control = BTreeMap::from([("CogniaX".to_string(), "a\u{1}b".to_string())]);
        assert!(validate_extra_keys(&control).is_err());
        let long = BTreeMap::from([("CogniaX".to_string(), "x".repeat(MAX_EXTRA_VALUE_BYTES + 1))]);
        assert!(validate_extra_keys(&long).is_err());
        let many: BTreeMap<String, String> = (0..=MAX_EXTRA_KEYS)
            .map(|index| (format!("Cognia{index}"), "x".to_string()))
            .collect();
        assert!(validate_extra_keys(&many).is_err());
        assert!(validate_extra_keys(&extra()).is_ok());
    }

    #[test]
    fn minimum_system_version_matches_the_desktop_app() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src-tauri/tauri.conf.json");
        let config: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            config["bundle"]["macOS"]["minimumSystemVersion"].as_str(),
            Some(MINIMUM_SYSTEM_VERSION),
            "keep MINIMUM_SYSTEM_VERSION in step with {}",
            path.display()
        );
    }
}
