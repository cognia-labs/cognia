//! Validated identifiers. Everything that arrives from a window, a URL or the
//! OS is checked once here; the rest of the crate takes these types.

use std::fmt;

use cognia_desktop_entries::{AccountId, EntryId};
use serde::{Deserialize, Serialize};

use crate::error::{ArtifactAppError, Result};
use crate::limits::{PUBLICATION_ID_MAX_LEN, SESSION_GENERATION_MAX_LEN};

/// The label of the main window, the only one that may manage installs.
pub const MAIN_WINDOW_LABEL: &str = "main";

/// Every app window's label starts with this; the rest is 32 random
/// lowercase hex digits (`artifact-app-<opaque>`).
pub const APP_WINDOW_LABEL_PREFIX: &str = "artifact-app-";

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn random_hex() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// An Install's id: a lowercase hyphenated UUID. It is also the entry id in
/// `cognia-desktop-entries`, so the locator maps one to the other without a
/// table (the launcher accepts exactly this shape from its Info.plist).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct InstallId(EntryId);

impl InstallId {
    pub fn parse(value: &str) -> Result<Self> {
        EntryId::parse(value)
            .map(Self)
            .map_err(|_| ArtifactAppError::InvalidInstallId)
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// The managed entry this install owns.
    pub fn entry_id(&self) -> &EntryId {
        &self.0
    }
}

impl TryFrom<String> for InstallId {
    type Error = ArtifactAppError;
    fn try_from(value: String) -> Result<Self> {
        Self::parse(&value)
    }
}

impl From<InstallId> for String {
    fn from(value: InstallId) -> Self {
        value.0.into()
    }
}

impl fmt::Display for InstallId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The label of an app window: `artifact-app-` plus 32 random lowercase hex
/// digits. Rust makes every label; a webview can never pick its own.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct AppWindowLabel(String);

impl AppWindowLabel {
    pub fn generate() -> Self {
        Self(format!("{APP_WINDOW_LABEL_PREFIX}{}", random_hex()))
    }

    /// `Some` only for a label of exactly the generated shape.
    pub fn parse(value: &str) -> Option<Self> {
        let opaque = value.strip_prefix(APP_WINDOW_LABEL_PREFIX)?;
        is_lower_hex(opaque, 32).then(|| Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Whether `label` has the app-window shape (a lease is still required).
pub fn is_app_window_label(label: &str) -> bool {
    AppWindowLabel::parse(label).is_some()
}

impl TryFrom<String> for AppWindowLabel {
    type Error = ArtifactAppError;
    fn try_from(value: String) -> Result<Self> {
        Self::parse(&value).ok_or(ArtifactAppError::InvalidRequest("window label"))
    }
}

impl From<AppWindowLabel> for String {
    fn from(value: AppWindowLabel) -> Self {
        value.0
    }
}

impl fmt::Display for AppWindowLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A publication id as the main window names it: 1–128 ASCII letters,
/// digits, `_` and `-` (the TS side makes them with `crypto.randomUUID()`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct PublicationId(String);

impl PublicationId {
    pub fn parse(value: &str) -> Result<Self> {
        let valid = !value.is_empty()
            && value.len() <= PUBLICATION_ID_MAX_LEN
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if valid {
            Ok(Self(value.to_owned()))
        } else {
            Err(ArtifactAppError::InvalidRequest("publication id"))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for PublicationId {
    type Error = ArtifactAppError;
    fn try_from(value: String) -> Result<Self> {
        Self::parse(&value)
    }
}

impl From<PublicationId> for String {
    fn from(value: PublicationId) -> Self {
        value.0
    }
}

macro_rules! opaque_id {
    ($(#[$doc:meta])* $name:ident, $what:literal) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub fn generate() -> Self {
                Self(random_hex())
            }

            pub fn parse(value: &str) -> Result<Self> {
                if is_lower_hex(value, 32) {
                    Ok(Self(value.to_owned()))
                } else {
                    Err(ArtifactAppError::InvalidRequest($what))
                }
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = ArtifactAppError;
            fn try_from(value: String) -> Result<Self> {
                Self::parse(&value)
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> Self {
                value.0
            }
        }
    };
}

opaque_id!(
    /// One question to the main window: "may this install launch now?".
    /// A new one is made each time a launch is (re)asked, so an answer to an
    /// old question never applies to a new one.
    LaunchId,
    "launch id"
);

opaque_id!(
    /// One storage request relayed to the main window. A retry of the same
    /// shell request id after its wait ran out is relayed under a new one.
    HostRequestId,
    "host request id"
);

/// The unlocked account as the host's account session knows it
/// (`src-tauri/src/account_auth`): the non-reusable local account id the
/// receipts carry (plan C6), and the unlock generation that changes on every
/// lock, switch and re-unlock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountSession {
    pub local_account_id: AccountId,
    pub generation: String,
}

impl AccountSession {
    pub fn new(local_account_id: &str, generation: &str) -> Result<Self> {
        let local_account_id = AccountId::parse(local_account_id)?;
        if generation.is_empty()
            || generation.len() > SESSION_GENERATION_MAX_LEN
            || generation.chars().any(char::is_control)
        {
            return Err(ArtifactAppError::InvalidRequest("session generation"));
        }
        Ok(Self {
            local_account_id,
            generation: generation.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4b";

    #[test]
    fn install_ids_accept_only_the_launcher_shape() {
        assert_eq!(InstallId::parse(ID).unwrap().as_str(), ID);
        assert_eq!(InstallId::parse(ID).unwrap().entry_id().as_str(), ID);
        for bad in [
            "",
            "0F8B3C2A-1D4E-4F6A-9B7C-2E5D8A1F3C4B",
            "0f8b3c2a1d4e4f6a9b7c2e5d8a1f3c4b",
            "0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4",
            "../../etc/passwd",
        ] {
            assert_eq!(
                InstallId::parse(bad).unwrap_err().code(),
                "artifact_app_invalid_install_id",
                "{bad}"
            );
        }
        let json = serde_json::to_string(&InstallId::parse(ID).unwrap()).unwrap();
        assert_eq!(json, format!("\"{ID}\""));
        assert!(serde_json::from_str::<InstallId>("\"nope\"").is_err());
    }

    #[test]
    fn window_labels_are_generated_opaque_and_strict() {
        let label = AppWindowLabel::generate();
        assert!(label.as_str().starts_with("artifact-app-"));
        assert_eq!(label.as_str().len(), "artifact-app-".len() + 32);
        assert_eq!(AppWindowLabel::parse(label.as_str()), Some(label.clone()));
        assert_ne!(AppWindowLabel::generate(), label);
        for bad in [
            "main",
            "artifact-app-",
            "artifact-app-XYZ",
            "artifact-app-0123456789abcdef0123456789abcde",
            "artifact-app-0123456789abcdef0123456789ABCDEF",
            "xartifact-app-0123456789abcdef0123456789abcdef",
        ] {
            assert!(!is_app_window_label(bad), "{bad}");
        }
    }

    #[test]
    fn publication_ids_are_bounded_tokens() {
        assert!(PublicationId::parse("pub_1-a").is_ok());
        assert!(PublicationId::parse(&"a".repeat(128)).is_ok());
        assert!(PublicationId::parse(&"a".repeat(129)).is_err());
        assert!(PublicationId::parse("").is_err());
        assert!(PublicationId::parse("a b").is_err());
        assert!(PublicationId::parse("a/b").is_err());
    }

    #[test]
    fn opaque_ids_round_trip_and_refuse_anything_else() {
        let launch = LaunchId::generate();
        assert_eq!(LaunchId::parse(launch.as_str()).unwrap(), launch);
        assert!(LaunchId::parse("launch-1").is_err());
        let host = HostRequestId::generate();
        assert_ne!(host.as_str(), HostRequestId::generate().as_str());
        assert!(HostRequestId::parse(&host.as_str().to_uppercase()).is_err());
    }

    #[test]
    fn account_sessions_validate_both_parts() {
        let session = AccountSession::new("acct_1", "gen-1").unwrap();
        assert_eq!(session.local_account_id.as_str(), "acct_1");
        assert!(AccountSession::new("", "gen").is_err());
        assert!(AccountSession::new("acct", "").is_err());
        assert!(AccountSession::new("acct", "a\u{7}b").is_err());
        assert!(AccountSession::new("acct", &"g".repeat(129)).is_err());
    }
}
