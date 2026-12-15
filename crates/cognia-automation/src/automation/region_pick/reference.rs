//! A desktop control the user pinned to a conversation (plan §5, D8).
//!
//! The reference is stored in the chat history and outlives this process, so
//! it carries a *recipe* (the `ael1:` locator) rather than a live handle, plus
//! the identity needed to tell whether the control re-resolved later is still
//! the one the user picked. It grants nothing: acting on the control still
//! needs a fresh handle, a turn token and the automation policy's checks.

use serde::{Deserialize, Serialize};

use crate::automation::types::Rect;

/// Longest value text kept on a reference. The value is context for the model
/// ("the field says 42"), not a copy of the field.
pub const MAX_REFERENCE_VALUE_CHARS: usize = 200;

/// The application that owned the control.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceApp {
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_name: Option<String>,
}

/// The top-level window the control was in.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceWindow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
}

/// What a confirmed "add as control reference" produces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopElementReference {
    /// `"macos"` or `"windows"`. A reference never re-resolves on another
    /// platform.
    pub platform: String,
    pub app: ReferenceApp,
    pub window: ReferenceWindow,
    /// `true` when the user pinned the window itself rather than a control in
    /// it.
    pub is_window: bool,
    /// AX role / UIA control type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// AX subrole / UIA class name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    /// AXIdentifier / UIA AutomationId.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Truncated to [`MAX_REFERENCE_VALUE_CHARS`]. Never read from a password
    /// field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Bounds at confirmation, in desktop units.
    pub bounds: Rect,
    /// The opaque `ael1:` locator.
    pub locator: String,
    /// See [`reference_fingerprint`].
    pub fingerprint: String,
    pub captured_at: i64,
}

/// The four fields a reference's fingerprint covers, read the same way when
/// the picker mints a reference and when a pin is looked up again
/// (`platform::*::reference_identity`). One reader per platform is what keeps
/// the two fingerprints comparable.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReferenceIdentity {
    pub role: Option<String>,
    pub subrole: Option<String>,
    pub identifier: Option<String>,
    /// `None` for password fields, whose label is all that is read anyway.
    pub name: Option<String>,
}

impl ReferenceIdentity {
    pub fn fingerprint(&self) -> String {
        reference_fingerprint(
            self.role.as_deref(),
            self.subrole.as_deref(),
            self.identifier.as_deref(),
            self.name.as_deref(),
        )
    }
}

/// A stable fingerprint over the control's identity fields.
///
/// FNV-1a rather than `DefaultHasher`: the value is persisted in the chat
/// history and compared after an app update, and the standard library makes no
/// promise that its hasher's output is stable across releases. Geometry is
/// excluded — a moved window must not orphan a pin.
pub fn reference_fingerprint(
    role: Option<&str>,
    subrole: Option<&str>,
    identifier: Option<&str>,
    name: Option<&str>,
) -> String {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET;
    for field in [role, subrole, identifier, name] {
        // A presence marker (`0x01` before a value, a lone `0x00` for none)
        // and a unit separator after each field, so `(None, Some("a"))`,
        // `(Some("a"), None)` and `Some("\0")` versus `None` all differ.
        let (marker, bytes): (u8, &[u8]) = match field {
            Some(value) => (0x01, value.as_bytes()),
            None => (0x00, &[]),
        };
        let field_bytes = std::iter::once(&marker)
            .chain(bytes.iter())
            .chain(std::iter::once(&0x1f_u8));
        for byte in field_bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(PRIME);
        }
    }
    format!("{hash:016x}")
}

/// Trim a control value to what a reference keeps. Whitespace is collapsed so
/// a multi-line text area does not turn into a wall of newlines in the
/// prompt.
pub fn trim_reference_value(value: Option<String>) -> Option<String> {
    let value = value?;
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let mut chars = collapsed.chars();
    let kept: String = chars.by_ref().take(MAX_REFERENCE_VALUE_CHARS).collect();
    Some(if chars.next().is_some() {
        format!("{kept}…")
    } else {
        kept
    })
}

/// Whether a live control still is the one the reference describes.
pub fn fingerprint_matches(
    reference: &DesktopElementReference,
    role: Option<&str>,
    subrole: Option<&str>,
    identifier: Option<&str>,
    name: Option<&str>,
) -> bool {
    reference.fingerprint == reference_fingerprint(role, subrole, identifier, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_stable_and_field_sensitive() {
        let a = reference_fingerprint(Some("AXButton"), None, Some("submit"), Some("Submit"));
        let again = reference_fingerprint(Some("AXButton"), None, Some("submit"), Some("Submit"));
        assert_eq!(a, again);
        assert_eq!(a.len(), 16);
        let renamed = reference_fingerprint(Some("AXButton"), None, Some("submit"), Some("Send"));
        assert_ne!(a, renamed);
        // Shifting a value between fields changes the fingerprint.
        assert_ne!(
            reference_fingerprint(None, Some("x"), None, None),
            reference_fingerprint(Some("x"), None, None, None)
        );
        assert_ne!(
            reference_fingerprint(Some("\0"), None, None, None),
            reference_fingerprint(None, None, None, None)
        );
        // Pinned (computed independently) so a refactor cannot silently change
        // the fingerprints already stored in chat messages.
        assert_eq!(
            reference_fingerprint(None, None, None, None),
            "cb0a5e972279c0b5"
        );
        assert_eq!(a, "6f131ffc4056fe1b");
        let identity = ReferenceIdentity {
            role: Some("AXButton".into()),
            subrole: None,
            identifier: Some("submit".into()),
            name: Some("Submit".into()),
        };
        assert_eq!(identity.fingerprint(), a);
    }

    #[test]
    fn values_are_collapsed_and_truncated() {
        assert_eq!(trim_reference_value(None), None);
        assert_eq!(trim_reference_value(Some("  \n ".into())), None);
        assert_eq!(
            trim_reference_value(Some("a\n\n b\tc".into())),
            Some("a b c".into())
        );
        let long = "x".repeat(MAX_REFERENCE_VALUE_CHARS + 5);
        let trimmed = trim_reference_value(Some(long)).unwrap();
        assert_eq!(trimmed.chars().count(), MAX_REFERENCE_VALUE_CHARS + 1);
        assert!(trimmed.ends_with('…'));
    }

    #[test]
    fn fingerprint_matches_compares_identity_fields() {
        let reference = DesktopElementReference {
            platform: "macos".into(),
            app: ReferenceApp {
                pid: 1,
                name: None,
                bundle_id: None,
                process_name: None,
            },
            window: ReferenceWindow::default(),
            is_window: false,
            role: Some("AXButton".into()),
            subrole: None,
            identifier: None,
            name: Some("OK".into()),
            value: None,
            bounds: Rect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            },
            locator: "ael1:".into(),
            fingerprint: reference_fingerprint(Some("AXButton"), None, None, Some("OK")),
            captured_at: 0,
        };
        assert!(fingerprint_matches(
            &reference,
            Some("AXButton"),
            None,
            None,
            Some("OK")
        ));
        assert!(!fingerprint_matches(
            &reference,
            Some("AXButton"),
            None,
            None,
            Some("Cancel")
        ));
    }
}
