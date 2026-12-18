//! Environment variables a person named in a plugin's settings.
//!
//! A plugin config value `$ENV:NAME` stands for an environment variable of the
//! desktop process. The renderer resolves only the references the person typed
//! (`lib/plugin/core/config-references.ts`) and asks this command for exactly
//! those names. The command never lists the environment: it answers for the
//! names it is given, each a portable variable name (the same pattern
//! `basic-validation.ts` accepts after `$ENV:`), a bounded number at a time. A
//! variable that is unset, empty or not valid UTF-8 answers `null`, because an
//! empty credential or endpoint is not a value.
//!
//! The values are the Cognia process's own. On macOS an app opened from the
//! Finder or the Dock inherits launchd's environment rather than a login
//! shell's, so a variable exported only in a shell profile reads as unset; the
//! settings page says so instead of guessing at a shell.

use std::collections::BTreeMap;
use std::ffi::OsString;

use crate::error::PluginError;

/// Most names one call may ask for.
pub const MAX_ENV_NAMES: usize = 64;
/// Longest name accepted, in bytes.
pub const MAX_ENV_NAME_BYTES: usize = 128;

/// Whether `name` is a portable environment variable name:
/// `[A-Za-z_][A-Za-z0-9_]*`, at most [`MAX_ENV_NAME_BYTES`] bytes.
pub fn is_env_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_ENV_NAME_BYTES {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

/// Look up each of `names` with `lookup`, refusing the whole call when a name
/// is malformed or there are too many. Duplicates collapse to one entry.
pub fn read_env_values<F>(
    names: &[String],
    lookup: F,
) -> Result<BTreeMap<String, Option<String>>, PluginError>
where
    F: Fn(&str) -> Option<OsString>,
{
    if names.len() > MAX_ENV_NAMES {
        return Err(PluginError::InvalidArgument(format!(
            "at most {MAX_ENV_NAMES} environment variable names per call, got {}",
            names.len()
        )));
    }
    if let Some(bad) = names.iter().find(|name| !is_env_name(name)) {
        let shown: String = bad.chars().take(40).collect();
        return Err(PluginError::InvalidArgument(format!(
            "not an environment variable name: {shown:?}"
        )));
    }
    Ok(names
        .iter()
        .map(|name| {
            let value = lookup(name)
                .and_then(|raw| raw.into_string().ok())
                .filter(|value| !value.is_empty());
            (name.clone(), value)
        })
        .collect())
}

/// Read the named environment variables of the desktop process for a
/// plugin's `$ENV:NAME` config references. Output `{ [name]: string | null }`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_config_read_env(
    names: Vec<String>,
) -> Result<BTreeMap<String, Option<String>>, PluginError> {
    read_env_values(&names, |name| std::env::var_os(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(name: &str) -> Option<OsString> {
        match name {
            "API_TOKEN" => Some(OsString::from("secret-value")),
            "EMPTY" => Some(OsString::new()),
            _ => None,
        }
    }

    fn names(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn accepts_portable_names_only() {
        for good in ["A", "_", "_private", "OPENAI_API_KEY", "lower_case9"] {
            assert!(is_env_name(good), "{good}");
        }
        let long = "A".repeat(MAX_ENV_NAME_BYTES + 1);
        for bad in ["", "9LIVES", "HAS-DASH", "HAS SPACE", "A=B", "ÄPFEL", "A.B", long.as_str()] {
            assert!(!is_env_name(bad), "{bad}");
        }
        assert!(is_env_name(&"A".repeat(MAX_ENV_NAME_BYTES)));
    }

    #[test]
    fn answers_each_name_with_its_value_or_null() {
        let values = read_env_values(&names(&["API_TOKEN", "MISSING", "EMPTY"]), lookup).unwrap();
        assert_eq!(values.len(), 3);
        assert_eq!(values["API_TOKEN"].as_deref(), Some("secret-value"));
        assert_eq!(values["MISSING"], None);
        assert_eq!(values["EMPTY"], None, "an empty value counts as unset");
    }

    #[test]
    fn duplicates_collapse_and_an_empty_request_answers_nothing() {
        let values = read_env_values(&names(&["API_TOKEN", "API_TOKEN"]), lookup).unwrap();
        assert_eq!(values.len(), 1);
        assert!(read_env_values(&[], lookup).unwrap().is_empty());
    }

    #[test]
    fn a_malformed_name_refuses_the_whole_call() {
        let error = read_env_values(&names(&["API_TOKEN", "NOT-A-NAME"]), lookup).unwrap_err();
        assert!(matches!(error, PluginError::InvalidArgument(_)));
        assert!(error.to_string().contains("NOT-A-NAME"));
    }

    #[test]
    fn too_many_names_are_refused() {
        let many: Vec<String> = (0..=MAX_ENV_NAMES).map(|index| format!("VAR_{index}")).collect();
        let error = read_env_values(&many, lookup).unwrap_err();
        assert!(matches!(error, PluginError::InvalidArgument(_)));
        let exactly: Vec<String> = many[..MAX_ENV_NAMES].to_vec();
        assert_eq!(read_env_values(&exactly, lookup).unwrap().len(), MAX_ENV_NAMES);
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_value_reads_as_unset() {
        use std::os::unix::ffi::OsStringExt as _;
        let values = read_env_values(&names(&["RAW"]), |_| {
            Some(OsString::from_vec(vec![0x66, 0x6f, 0xff]))
        })
        .unwrap();
        assert_eq!(values["RAW"], None);
    }
}
