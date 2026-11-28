//! The cognia home directory: `$COGNIA_HOME`, or `~/.cognia`.
//!
//! One resolver for every crate that reads or writes a file the standalone CLI
//! shares with the desktop (`cli/src/config/load.ts:resolveHome`): agent
//! paths, the Host trust file, MCP config. Foundation-level so a platform crate
//! can use it without a same-layer edge.

use std::path::PathBuf;

/// Pure core of [`cognia_home`]: `override_val` (when set and non-empty after
/// trimming) wins; otherwise `<home_dir>/.cognia`.
pub fn cognia_home_from(override_val: Option<String>, home_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(v) = override_val {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    home_dir.map(|h| h.join(".cognia"))
}

/// The cognia home directory: `$COGNIA_HOME` or `~/.cognia`.
pub fn cognia_home() -> Option<PathBuf> {
    cognia_home_from(std::env::var("COGNIA_HOME").ok(), dirs::home_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cognia_home_prefers_override() {
        let got = cognia_home_from(Some("/custom/home".to_string()), Some(PathBuf::from("/h")));
        assert_eq!(got, Some(PathBuf::from("/custom/home")));
    }

    #[test]
    fn cognia_home_trims_and_ignores_blank_override() {
        let got = cognia_home_from(Some("   ".to_string()), Some(PathBuf::from("/h")));
        assert_eq!(got, Some(PathBuf::from("/h").join(".cognia")));
    }

    #[test]
    fn cognia_home_falls_back_to_dot_cognia() {
        let got = cognia_home_from(None, Some(PathBuf::from("/h")));
        assert_eq!(got, Some(PathBuf::from("/h").join(".cognia")));
    }

    #[test]
    fn cognia_home_none_without_home() {
        assert_eq!(cognia_home_from(None, None), None);
    }
}
