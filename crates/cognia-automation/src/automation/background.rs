//! Strict local window operations. No member of this API accepts an AppLocator,
//! a pixel to act on, a legacy element handle, or an arbitrary native action
//! name. The one position it takes is an area a person framed, which only tells
//! equal controls apart.
use super::types::{AutomationError, Rect, Result};
use serde::Deserialize;
use std::sync::Arc;

pub(crate) const WINDOW_SLOTS: u8 = 4;

fn first_slot() -> u8 {
    1
}

fn window_slot<'de, D: serde::Deserializer<'de>>(input: D) -> std::result::Result<u8, D::Error> {
    let slot = u8::deserialize(input)?;
    if (1..=WINDOW_SLOTS).contains(&slot) {
        Ok(slot)
    } else {
        Err(serde::de::Error::custom("invalid background window slot"))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WindowScope {
    pub session_id: String,
    pub source: String,
    pub turn_id: Option<String>,
    /// A slot identifies a local UI selection, never a new run or session.
    /// Legacy callers have exactly one selection and always refer to W1.
    #[serde(default = "first_slot", deserialize_with = "window_slot")]
    pub slot: u8,
    #[serde(skip)]
    pub owner: String,
}

impl WindowScope {
    pub(crate) fn same_session(&self, other: &Self) -> bool {
        self.owner == other.owner
            && self.session_id == other.session_id
            && self.source == other.source
    }

    pub(crate) fn selection(&self) -> Self {
        Self {
            turn_id: None,
            ..self.clone()
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WindowGoal {
    pub kind: String,
    pub alias: String,
    pub text: Option<String>,
}

impl WindowGoal {
    pub(crate) fn valid(&self) -> bool {
        if self.alias.is_empty() || self.alias.len() > 128 {
            return false;
        }
        match (self.kind.as_str(), self.text.as_deref()) {
            ("exists" | "absent" | "actionEffect", None) => true,
            ("valueEquals", Some(text)) => text.len() <= 512,
            ("valueContains" | "nameContains", Some(text)) => !text.is_empty() && text.len() <= 512,
            _ => false,
        }
    }

    pub(crate) fn evaluate(
        &self,
        present: bool,
        name: Option<&str>,
        value: Option<&str>,
    ) -> Option<bool> {
        if !self.valid() {
            return None;
        }
        Some(match self.kind.as_str() {
            "exists" => present,
            "absent" => !present,
            "valueEquals" if present => value? == self.text.as_deref()?,
            "valueContains" if present => value?.contains(self.text.as_deref()?),
            "nameContains" if present => name?.contains(self.text.as_deref()?),
            _ => return None,
        })
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WindowAction {
    pub kind: String,
    pub alias: String,
    pub value: Option<String>,
}

impl std::fmt::Debug for WindowAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WindowAction")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

impl WindowAction {
    pub(crate) fn accepts(&self, goal: Option<&WindowGoal>) -> bool {
        if !self.valid() || goal.is_some_and(|g| !g.valid()) {
            return false;
        }
        match self.kind.as_str() {
            "setValue" | "click" => goal.is_none_or(|g| g.kind != "actionEffect"),
            _ => goal.is_some_and(|g| g.kind == "actionEffect" && g.alias == self.alias),
        }
    }

    pub(crate) fn valid(&self) -> bool {
        !self.alias.is_empty()
            && self.alias.len() <= 128
            && match (self.kind.as_str(), self.value.as_deref()) {
                ("setValue" | "insertText", Some(s)) => {
                    !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
                }
                ("click" | "zoomIn" | "zoomOut" | "sortByName", None) => true,
                _ => false,
            }
    }
}

/// An area a person framed on a window, in desktop units, and the window as it
/// was then.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FramedArea {
    pub area: Rect,
    pub process_id: u32,
    pub window: Rect,
}

impl FramedArea {
    pub(crate) fn valid(&self) -> bool {
        use super::region_pick::geometry::intersect;
        (1..=i32::MAX as u32).contains(&self.process_id)
            && intersect(self.area, self.window) == Some(self.area)
    }
}

/// Never include a local content query in operation diagnostics. Explicit
/// null is invalid so malformed searches cannot become broad control reads.
#[derive(Clone)]
pub(crate) struct FindText(String);

impl std::fmt::Debug for FindText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[local search]")
    }
}

impl FindText {
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn deserialize_optional<'de, D: serde::Deserializer<'de>>(
        input: D,
    ) -> std::result::Result<Option<Self>, D::Error> {
        let value = String::deserialize(input)?;
        if value.len() > 256 || value.trim().is_empty() || value.chars().any(char::is_control) {
            return Err(serde::de::Error::custom("invalid local search"));
        }
        Ok(Some(Self(value)))
    }
}

#[derive(Clone, Debug)]
pub(crate) enum WindowOp {
    List {
        process_id: u32,
    },
    Bind {
        candidate_id: String,
    },
    Unbind {
        window_ref: String,
    },
    Frame {
        window_ref: String,
        framed: FramedArea,
    },
    Read {
        window_ref: String,
        operation_id: Option<String>,
        find_text: Option<FindText>,
    },
    Act {
        window_ref: String,
        revision: u64,
        turn_token: String,
        action: WindowAction,
        goal: Option<WindowGoal>,
        operation_id: String,
    },
    Wait {
        window_ref: String,
        wait_id: String,
        goal: WindowGoal,
        action_id: Option<String>,
        timeout_ms: u64,
    },
}

impl WindowOp {
    pub(crate) fn reference(&self) -> Option<&str> {
        match self {
            Self::List { .. } | Self::Bind { .. } => None,
            Self::Read { window_ref, .. }
            | Self::Frame { window_ref, .. }
            | Self::Act { window_ref, .. }
            | Self::Wait { window_ref, .. }
            | Self::Unbind { window_ref } => Some(window_ref),
        }
    }
}

#[derive(Clone)]
pub(crate) struct WindowRequest {
    pub scope: WindowScope,
    pub op: WindowOp,
    pub recheck: Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WindowFacts {
    pub bundle_id: String,
    pub process_name: String,
    pub window_title: Option<String>,
    pub target_url: Option<String>,
    pub window_number: Option<u32>,
    pub process_id: u32,
    pub birth: String,
}

pub(crate) fn denied() -> AutomationError {
    AutomationError::PermissionDenied {
        reason: "Strict window operation unavailable".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn strict_window_requires_a_structural_effect_for_document_actions() {
        for kind in ["insertText", "zoomIn", "zoomOut", "sortByName"] {
            let mut action = WindowAction {
                alias: "a".into(),
                kind: kind.into(),
                value: (kind == "insertText").then(|| "hello".to_string()),
            };
            assert!(action.valid());
            let goal = WindowGoal {
                kind: "actionEffect".into(),
                alias: "a".into(),
                text: None,
            };
            assert!(goal.valid());
            assert!(action.accepts(Some(&goal)));
            assert!(!action.accepts(None));
            assert!(!action.accepts(Some(&WindowGoal {
                alias: "other".into(),
                ..goal.clone()
            })));
            assert!(!action.accepts(Some(&WindowGoal {
                kind: "exists".into(),
                ..goal.clone()
            })));
            assert!(!format!("{action:?}").contains("hello"));
            assert_eq!(goal.evaluate(true, Some("echo"), Some("hello")), None);
            action.value = Some("\n".into());
            assert!(!action.valid());
        }
    }
    #[test]
    fn strict_window_rejects_unknown_actions_and_pixel_fields() {
        for val in [
            json!({"alias":"a","kind":"click","x":4}),
            json!({"alias":"a","kind":"focus"}),
            json!({"alias":"a","kind":"setValue","value":"\n"}),
            json!({"alias":"a","kind":"click","value":"extra"}),
        ] {
            assert!(!serde_json::from_value::<WindowAction>(val).is_ok_and(|a| a.valid()));
        }
    }
    #[test]
    fn strict_window_takes_only_an_area_inside_the_framed_window() {
        let framed = |area: serde_json::Value| {
            serde_json::from_value::<FramedArea>(json!({
                "area": area,
                "processId": 7,
                "window": {"x":100,"y":50,"width":400,"height":300},
            }))
            .is_ok_and(|framed| framed.valid())
        };
        assert!(framed(json!({"x":120,"y":60,"width":40,"height":20})));
        assert!(framed(json!({"x":100,"y":50,"width":400,"height":300})));
        for area in [
            json!({"x":90,"y":60,"width":40,"height":20}),
            json!({"x":480,"y":60,"width":40,"height":20}),
            json!({"x":120,"y":60,"width":0,"height":20}),
            json!({"x":120,"y":60,"width":-4,"height":20}),
        ] {
            assert!(!framed(area));
        }
    }
    #[test]
    fn strict_window_missing_text_is_never_empty_evidence() {
        let mut goal = WindowGoal {
            kind: "valueEquals".into(),
            alias: "b".into(),
            text: Some(String::new()),
        };
        assert_eq!(goal.evaluate(true, None, None), None);
        assert_eq!(goal.evaluate(true, None, Some("")), Some(true));
        goal.kind = "nameContains".into();
        assert!(!goal.valid());
        goal.kind = "absent".into();
        goal.text = None;
        assert_eq!(goal.evaluate(false, None, None), Some(true));
    }
}

pub(crate) enum Reply {
    Facts(WindowFacts),
    Complete(serde_json::Value),
    Pending,
}

#[cfg(target_os = "macos")]
pub(crate) mod sessions;
