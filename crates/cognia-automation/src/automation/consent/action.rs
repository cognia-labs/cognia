//! What a consent prompt says about the action it asks for.
//!
//! The person has to be able to tell this action from the next one, and the
//! same frame reaches a paired phone. So it names the control and never repeats
//! what is about to be typed.

use serde::{Deserialize, Serialize};

use crate::automation::session::{ActionPreview, UiAction};
use crate::automation::types::{KeyChord, MouseButton, Point};

/// Names come from the application being automated, not from Cognia.
const MAX_NAME_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ActionVerb {
    Focus,
    Click,
    DoubleClick,
    RightClick,
    MiddleClick,
    Drag,
    Scroll,
    PressKey,
    TypeText,
    SetValue,
    SelectText,
    SecondaryAction,
}

impl ActionVerb {
    pub fn of(action: &UiAction) -> Self {
        match action {
            UiAction::Focus => Self::Focus,
            UiAction::Click { button, count } => match button {
                Some(MouseButton::Right) => Self::RightClick,
                Some(MouseButton::Middle) => Self::MiddleClick,
                _ if count.unwrap_or(1) > 1 => Self::DoubleClick,
                _ => Self::Click,
            },
            UiAction::Drag { .. } => Self::Drag,
            UiAction::Scroll { .. } => Self::Scroll,
            UiAction::PressKey { .. } => Self::PressKey,
            UiAction::TypeText { .. } => Self::TypeText,
            UiAction::SetValue { .. } => Self::SetValue,
            UiAction::SelectText { .. } => Self::SelectText,
            UiAction::SecondaryAction { .. } => Self::SecondaryAction,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentAction {
    pub verb: ActionVerb,
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ConsentTarget>,
    /// Where a pointer action lands, in the pixels of the observed frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<Point>,
    /// How many characters would be entered. Never which ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_length: Option<usize>,
    /// A shortcut or a named key. A single plain character counts as text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<String>,
    /// The control's own action, such as `expand` or `toggle`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_action: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within: Option<String>,
    /// Set when several controls share this role and name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<ConsentTargetPosition>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentTargetPosition {
    pub index: usize,
    pub total: usize,
}

impl ConsentAction {
    pub(crate) fn describe(action: &UiAction, preview: &ActionPreview) -> Self {
        let text_length = match action {
            UiAction::TypeText { text } => Some(text.chars().count()),
            UiAction::SetValue { value } => Some(value.chars().count()),
            UiAction::PressKey { chord } if types_one_character(chord) => Some(1),
            _ => None,
        };
        let keys = match action {
            UiAction::PressKey { chord } if !types_one_character(chord) => label(&chord.0),
            _ => None,
        };
        let target = preview.element.as_ref().map(|element| {
            let role = element.control_type.as_deref().and_then(label);
            let holds_text = role.as_deref().is_some_and(is_text_entry);
            ConsentTarget {
                // A text field without a title is named by its own content.
                name: element
                    .name
                    .as_deref()
                    .filter(|_| !holds_text)
                    .and_then(label),
                role,
                within: preview.within.as_deref().and_then(label),
                position: preview
                    .position
                    .filter(|_| !holds_text)
                    .map(|(index, total)| ConsentTargetPosition { index, total }),
            }
        });
        Self {
            verb: ActionVerb::of(action),
            app: label(&preview.app.display_name).unwrap_or_default(),
            window_title: preview.window_title.as_deref().and_then(label),
            target,
            point: preview.point,
            text_length,
            keys,
            control_action: match action {
                UiAction::SecondaryAction { name } => label(name),
                _ => None,
            },
        }
    }
}

fn types_one_character(chord: &KeyChord) -> bool {
    chord.0.trim().chars().count() == 1
}

fn is_text_entry(role: &str) -> bool {
    matches!(
        role.to_ascii_lowercase().as_str(),
        "axtextfield"
            | "axtextarea"
            | "axcombobox"
            | "axsearchfield"
            | "edit"
            | "document"
            | "combobox"
            | "entry"
            | "text"
    )
}

/// One readable line. Line breaks and direction overrides would let the
/// automated application rewrite the rest of the prompt.
fn label(value: &str) -> Option<String> {
    let cleaned: String = value
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    *c,
                    '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'
                )
        })
        .collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        return None;
    }
    if cleaned.chars().count() <= MAX_NAME_CHARS {
        return Some(cleaned);
    }
    let head: String = cleaned.chars().take(MAX_NAME_CHARS).collect();
    Some(format!("{head}…"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::session::ResolvedApplication;
    use crate::automation::types::{ElementInfo, ElementRef};
    use std::time::Duration;

    fn element(role: &str, name: &str) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef("ref".into()),
            name: Some(name.into()),
            automation_id: None,
            control_type: Some(role.into()),
            class_name: None,
            bounding_rect: None,
            is_enabled: true,
            is_focused: false,
            process_id: Some(1),
            process_name: None,
            window_title: None,
            children: None,
        }
    }

    fn preview(element: Option<ElementInfo>, position: Option<(usize, usize)>) -> ActionPreview {
        ActionPreview {
            app: ResolvedApplication {
                bundle_id: None,
                path: None,
                display_name: "Notes".into(),
                process_id: 1,
            },
            window_title: Some("Drafts".into()),
            element,
            within: Some("Toolbar".into()),
            position,
            point: None,
            acts_at: Vec::new(),
            usable_for: Duration::from_secs(30),
        }
    }

    #[test]
    fn equal_buttons_and_different_actions_read_differently() {
        let click = UiAction::Click {
            button: None,
            count: None,
        };
        let first = ConsentAction::describe(
            &click,
            &preview(Some(element("AXButton", "Delete")), Some((1, 2))),
        );
        let second = ConsentAction::describe(
            &click,
            &preview(Some(element("AXButton", "Delete")), Some((2, 2))),
        );
        assert_ne!(first, second);
        let focused = ConsentAction::describe(
            &UiAction::Focus,
            &preview(Some(element("AXButton", "Delete")), Some((1, 2))),
        );
        assert_ne!(first, focused);
        let json = serde_json::to_value(&second).unwrap();
        assert_eq!(json["verb"], "click");
        assert_eq!(json["app"], "Notes");
        assert_eq!(json["target"]["name"], "Delete");
        assert_eq!(json["target"]["position"]["index"], 2);
        assert!(json.get("textLength").is_none());
    }

    #[test]
    fn text_that_would_be_entered_never_reaches_the_prompt() {
        let secret = "correct horse battery";
        let target = || preview(Some(element("AXTextField", "already typed")), None);
        for action in [
            UiAction::TypeText {
                text: secret.into(),
            },
            UiAction::SetValue {
                value: secret.into(),
            },
        ] {
            let described = ConsentAction::describe(&action, &target());
            assert_eq!(described.text_length, Some(secret.chars().count()));
            let json = serde_json::to_string(&described).unwrap();
            assert!(!json.contains("horse"), "{json}");
            assert!(!json.contains("already typed"), "{json}");
        }
        let one_letter = ConsentAction::describe(
            &UiAction::PressKey {
                chord: KeyChord("p".into()),
            },
            &target(),
        );
        assert_eq!((one_letter.keys, one_letter.text_length), (None, Some(1)));
        let shortcut = ConsentAction::describe(
            &UiAction::PressKey {
                chord: KeyChord("cmd+enter".into()),
            },
            &target(),
        );
        assert_eq!(shortcut.keys.as_deref(), Some("cmd+enter"));
    }

    #[test]
    fn a_control_name_cannot_rearrange_the_prompt() {
        assert_eq!(
            label("Cancel\n\n\u{202e}Allow\u{0007}  once").as_deref(),
            Some("Cancel Allow once")
        );
        assert_eq!(label(" \u{200b} "), None);
        assert_eq!(
            label(&"长".repeat(500)).unwrap().chars().count(),
            MAX_NAME_CHARS + 1
        );
    }
}
