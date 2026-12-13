//! Validated identifiers. Each one is checked once, at the boundary, so the
//! rest of the crate can use it in a file name or a receipt without asking
//! again. Receipts read back from disk go through the same checks via serde.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::EntryError;

/// The opaque id of one managed entry: a lowercase hyphenated RFC 4122 UUID,
/// exactly what the launcher stub accepts from its Info.plist. The caller
/// makes it (the host uses `crypto.randomUUID()`); this crate only checks it.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct EntryId(String);

impl EntryId {
    pub fn parse(value: &str) -> Result<Self, EntryError> {
        let bytes = value.as_bytes();
        let valid = bytes.len() == 36
            && bytes.iter().enumerate().all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => *byte == b'-',
                _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
            });
        if valid {
            Ok(Self(value.to_owned()))
        } else {
            Err(EntryError::InvalidEntryId)
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The first eight hex digits: the short collision suffix in file names.
    pub fn short(&self) -> &str {
        &self.0[..8]
    }

    /// All 32 hex digits without hyphens: the long collision suffix.
    pub fn compact(&self) -> String {
        self.0.replace('-', "")
    }
}

impl TryFrom<String> for EntryId {
    type Error = EntryError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<EntryId> for String {
    fn from(value: EntryId) -> Self {
        value.0
    }
}

impl fmt::Display for EntryId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// The account an entry was created for (plan C6). Opaque here: it is only
/// stored in the receipt and compared, so per-account purge can find every
/// entry of a deleted account. Never used in a path.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct AccountId(String);

impl AccountId {
    pub fn parse(value: &str) -> Result<Self, EntryError> {
        if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
            return Err(EntryError::InvalidAccountId);
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for AccountId {
    type Error = EntryError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<AccountId> for String {
    fn from(value: AccountId) -> Self {
        value.0
    }
}

/// `CFBundleIdentifier` of the entry: reverse-DNS, ASCII letters, digits and
/// hyphens in at least two dot-separated labels (Apple's documented charset).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct BundleId(String);

impl BundleId {
    pub fn parse(value: &str) -> Result<Self, EntryError> {
        let labels_ok = value.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        });
        if value.len() > 255 || !value.contains('.') || !labels_ok {
            return Err(EntryError::InvalidBundleId(
                value.chars().take(64).collect(),
            ));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for BundleId {
    type Error = EntryError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<BundleId> for String {
    fn from(value: BundleId) -> Self {
        value.0
    }
}

/// A random 128-bit token kept in the receipt and in the entry's own marker.
/// An entry id alone is not proof of ownership: a copied or hand-made bundle
/// can name any id, but it cannot know the token.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct OwnerToken(String);

impl OwnerToken {
    pub fn generate() -> Self {
        Self(uuid::Uuid::new_v4().simple().to_string())
    }

    pub fn parse(value: &str) -> Result<Self, EntryError> {
        if value.len() == 32
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            Ok(Self(value.to_owned()))
        } else {
            Err(EntryError::ReceiptUnreadable {
                name: "owner token".into(),
                detail: "not 32 lowercase hex digits".into(),
            })
        }
    }
}

impl TryFrom<String> for OwnerToken {
    type Error = EntryError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<OwnerToken> for String {
    fn from(value: OwnerToken) -> Self {
        value.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    #[test]
    fn entry_id_accepts_only_the_launcher_shape() {
        let id = EntryId::parse(ID).unwrap();
        assert_eq!(id.short(), "0f8fad5b");
        assert_eq!(id.compact(), "0f8fad5bd9cb469fa16570867728950e");
        for bad in [
            "",
            "0F8FAD5B-D9CB-469F-A165-70867728950E",
            "0f8fad5bd9cb469fa16570867728950e",
            "0f8fad5b-d9cb-469f-a165-70867728950",
            "0f8fad5b-d9cb-469f-a165-70867728950e0",
            "../../../../../../etc/passwd/x/yy",
            "0f8fad5b_d9cb_469f_a165_70867728950e",
            "0f8fad5b-d9cb-469f-a165-70867728950g",
        ] {
            assert!(EntryId::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ids_round_trip_through_serde_and_reject_bad_values() {
        let id: EntryId = serde_json::from_str(&format!("\"{ID}\"")).unwrap();
        assert_eq!(serde_json::to_string(&id).unwrap(), format!("\"{ID}\""));
        assert!(serde_json::from_str::<EntryId>("\"nope\"").is_err());
        assert!(serde_json::from_str::<OwnerToken>("\"abc\"").is_err());
        assert!(serde_json::from_str::<BundleId>("\"no dots\"").is_err());
    }

    #[test]
    fn account_ids_are_opaque_but_bounded() {
        assert!(AccountId::parse("acct_0123456789abcdef01234567").is_ok());
        assert!(AccountId::parse("账户-1").is_ok());
        assert!(AccountId::parse("").is_err());
        assert!(AccountId::parse("a\nb").is_err());
        assert!(AccountId::parse(&"a".repeat(257)).is_err());
    }

    #[test]
    fn bundle_ids_are_reverse_dns() {
        assert!(BundleId::parse("com.cognia.desktop.app.0f8fad5b").is_ok());
        assert!(BundleId::parse("a-b.c1").is_ok());
        for bad in [
            "single",
            "com..cognia",
            ".com.cognia",
            "com.cognia.",
            "com.co gnia",
            "com.cögnia",
            "com/cognia.x",
        ] {
            assert!(BundleId::parse(bad).is_err(), "{bad}");
        }
        assert!(BundleId::parse(&format!("a.{}", "b".repeat(254))).is_err());
    }

    #[test]
    fn owner_tokens_are_random_hex() {
        let a = OwnerToken::generate();
        let b = OwnerToken::generate();
        assert_ne!(a, b);
        assert!(OwnerToken::parse(&String::from(a)).is_ok());
        assert!(OwnerToken::parse(&"A".repeat(32)).is_err());
    }
}
