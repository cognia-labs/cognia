//! Typed refusals and failures. Each variant has a stable `desktop_entries_*`
//! code that the domain crate maps to a user-facing message; the `Display`
//! text is for logs only and never names file contents.

use std::io;
use std::path::PathBuf;

pub type Result<T> = std::result::Result<T, EntryError>;

#[derive(Debug, thiserror::Error)]
pub enum EntryError {
    #[error("entry id must be a lowercase hyphenated UUID")]
    InvalidEntryId,
    #[error("account id must be 1 to 256 bytes without control characters")]
    InvalidAccountId,
    #[error("display name is empty once made safe for a file name")]
    InvalidDisplayName,
    #[error("bundle id `{0}` is not a reverse-DNS identifier")]
    InvalidBundleId(String),
    #[error("Info.plist key `{key}`: {reason}")]
    InvalidInfoKey { key: String, reason: &'static str },
    #[error("launcher {path}: {reason}")]
    InvalidLauncher { path: PathBuf, reason: String },
    #[error("icon: {0}")]
    InvalidIcon(String),
    #[error("managed root {path}: {reason}")]
    InvalidRoot { path: PathBuf, reason: &'static str },
    #[error("operation generation {requested} is below the high-water mark {high_water}")]
    StaleGeneration { requested: u64, high_water: u64 },
    #[error("entry {0} was removed and is never created again")]
    Tombstoned(String),
    #[error("entry {0} belongs to another account")]
    AccountMismatch(String),
    #[error("bundle id is already used by entry {0}")]
    BundleIdInUse(String),
    #[error("no free file name for the entry in the managed root")]
    NameUnavailable,
    #[error("{0} exists but is not a Cognia-managed folder")]
    RootNotOwned(PathBuf),
    #[error("refusing {path}: {reason}")]
    UnsafePath { path: PathBuf, reason: &'static str },
    #[error("receipt {name} is unreadable: {detail}")]
    ReceiptUnreadable { name: String, detail: String },
    #[error("entry was made by writer `{found}`, this host writes `{expected}`")]
    WriterMismatch { expected: String, found: String },
    #[error("managed entries are not supported on {platform}: {detail}")]
    Unsupported {
        platform: &'static str,
        detail: &'static str,
    },
    #[error("{op} {path}: {source}")]
    Io {
        op: &'static str,
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

impl EntryError {
    /// The stable code a caller maps to a message. Never changes for a variant.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidEntryId => "desktop_entries_invalid_entry_id",
            Self::InvalidAccountId => "desktop_entries_invalid_account_id",
            Self::InvalidDisplayName => "desktop_entries_invalid_display_name",
            Self::InvalidBundleId(_) => "desktop_entries_invalid_bundle_id",
            Self::InvalidInfoKey { .. } => "desktop_entries_invalid_info_key",
            Self::InvalidLauncher { .. } => "desktop_entries_invalid_launcher",
            Self::InvalidIcon(_) => "desktop_entries_invalid_icon",
            Self::InvalidRoot { .. } => "desktop_entries_invalid_root",
            Self::StaleGeneration { .. } => "desktop_entries_stale_generation",
            Self::Tombstoned(_) => "desktop_entries_tombstoned",
            Self::AccountMismatch(_) => "desktop_entries_account_mismatch",
            Self::BundleIdInUse(_) => "desktop_entries_bundle_id_in_use",
            Self::NameUnavailable => "desktop_entries_name_unavailable",
            Self::RootNotOwned(_) => "desktop_entries_root_not_owned",
            Self::UnsafePath { .. } => "desktop_entries_unsafe_path",
            Self::ReceiptUnreadable { .. } => "desktop_entries_receipt_unreadable",
            Self::WriterMismatch { .. } => "desktop_entries_writer_mismatch",
            Self::Unsupported { .. } => "desktop_entries_unsupported",
            Self::Io { .. } => "desktop_entries_io",
        }
    }

    pub(crate) fn io(op: &'static str, path: impl Into<PathBuf>, source: io::Error) -> Self {
        Self::Io {
            op,
            path: path.into(),
            source,
        }
    }
}

/// Bound and clean text that came from another program (codesign's stderr)
/// before it goes into a receipt or a log line.
pub(crate) fn bounded_detail(text: &str) -> String {
    const MAX_CHARS: usize = 300;
    let mut detail: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    detail = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    if detail.chars().count() > MAX_CHARS {
        detail = detail.chars().take(MAX_CHARS).collect::<String>() + "…";
    }
    detail
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_stable_and_prefixed() {
        let samples = [
            EntryError::InvalidEntryId,
            EntryError::StaleGeneration {
                requested: 1,
                high_water: 2,
            },
            EntryError::Unsupported {
                platform: "windows",
                detail: "x",
            },
            EntryError::io("read", "/x", io::Error::other("boom")),
        ];
        let codes: Vec<_> = samples.iter().map(EntryError::code).collect();
        assert_eq!(
            codes,
            [
                "desktop_entries_invalid_entry_id",
                "desktop_entries_stale_generation",
                "desktop_entries_unsupported",
                "desktop_entries_io",
            ]
        );
        assert_eq!(
            samples[1].to_string(),
            "operation generation 1 is below the high-water mark 2"
        );
    }

    #[test]
    fn detail_is_single_line_and_bounded() {
        assert_eq!(bounded_detail("a\n\tb\u{7}  c"), "a b c");
        let long = bounded_detail(&"x".repeat(500));
        assert_eq!(long.chars().count(), 301);
        assert!(long.ends_with('…'));
    }
}
