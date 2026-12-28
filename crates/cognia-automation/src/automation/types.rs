//! Cross-platform types for the UI automation subsystem.
//!
//! These are the JSON-shape contracts that flow through the Tauri command
//! surface; each back-end (UIA / AXAPI / AT-SPI) converts to/from its own
//! platform-native representation.
//!
//! Design constraints:
//!
//! - Every type must derive `Serialize + Deserialize` so it round-trips
//!   cleanly across the Tauri IPC boundary.
//! - Discriminated unions use serde `#[serde(tag = "kind")]` to match the
//!   TypeScript mirror in `lib/automation/types.ts`.
//! - All identifiers are camelCase on the wire — the renderer doesn't see
//!   Rust snake_case.

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Capabilities the active back-end exposes. Renderer reads this to enable
/// or hide UI affordances (e.g., "find element" button is hidden when
/// `hasUia` is false).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub platform: Platform,
    pub has_uia: bool,
    pub has_input_sim: bool,
    pub has_screenshot: bool,
    pub has_events: bool,
    /// The back-end exposes a cross-platform accessibility tree independent of
    /// Windows UIA. `#[serde(default)]` keeps older persisted/round-tripped
    /// payloads deserializing.
    #[serde(default)]
    pub has_a11y_tree: bool,
    /// The application and title of a window can be read. Without it the user
    /// cannot be told which window a request is about.
    #[serde(default)]
    pub has_window_info: bool,
    /// Only on Linux, where it decides what can be read at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linux_session: Option<LinuxSession>,
    /// Monitors visible to the capture backend. Empty when the backend
    /// can't enumerate (stub / remote). `#[serde(default)]` keeps older
    /// persisted/round-tripped payloads deserializing.
    #[serde(default)]
    pub monitors: Vec<MonitorInfo>,
    #[serde(default)]
    pub operations: OperationCapabilities,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinuxSession {
    X11,
    /// Wayland with an X server for the applications that still need one.
    Xwayland,
    Wayland,
    /// No display server at all.
    Headless,
}

/// Operation-specific support; coarse tree/input flags do not imply these.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationCapabilities {
    /// Host-owned local IPC. Older hosts omit this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_background_window: Option<u8>,
    /// Number of independent, user-selected local window targets per session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_background_window_slots: Option<u8>,
    /// Local, read-only content matching. No control snapshots or write tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_background_window_find: Option<u8>,
    pub app_sessions: bool,
    pub window_op: bool,
    pub element_click: bool,
    pub element_scroll: bool,
    pub invoke_patterns: Vec<String>,
}

/// One physical (or virtual) monitor as enumerated by xcap. `x`/`y` are
/// virtual-desktop pixels — the same coordinate space `click` /
/// `mouse_move` / `pick_at_point` use, so a caller can target a specific
/// monitor by offsetting into its rect.
// `PartialEq` so types that embed a monitor list (the recorder's
// `BundleManifest`) can be compared in tests. `scale_factor` is an `f32`, so
// `Eq` is deliberately absent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub scale_factor: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Windows,
    Macos,
    Linux,
    Unsupported,
}

/// Opaque reference to an element in the back-end's tree. The renderer never
/// inspects the inner string — it just passes it back to subsequent commands.
///
/// Format on Windows: a hex-encoded RuntimeId. On macOS/Linux it's a
/// path-like locator string. Treat it as opaque on the TS side.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct ElementRef(pub String);

/// Cached snapshot of an element's accessibility properties. The renderer
/// can render this directly in the inspector without an extra round-trip.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementInfo {
    pub element_ref: ElementRef,
    pub name: Option<String>,
    pub automation_id: Option<String>,
    pub control_type: Option<String>,
    pub class_name: Option<String>,
    pub bounding_rect: Option<Rect>,
    pub is_enabled: bool,
    pub is_focused: bool,
    pub process_id: Option<u32>,
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    pub children: Option<Vec<ElementInfo>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// ADR-0194 — one capture of the frontmost application's window, taken for
/// the desktop chat copilot. `redacted` is true when a credential window was
/// focused and the frame was blanked before leaving the worker.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontmostWindowCapture {
    pub screenshot: Screenshot,
    pub app_name: String,
    pub bundle_id: Option<String>,
    pub window_title: Option<String>,
    pub process_id: u32,
    pub logical_bounds: Rect,
    pub scale_factor: f64,
    pub redacted: bool,
    /// The element focused when the shortcut fired, in global logical points.
    /// Usually the app's message composer, whose extent tells the renderer
    /// where the conversation pane is.
    pub focus_bounds: Option<Rect>,
    /// That element's role / control type (`AXTextArea`, `Edit`, …).
    pub focus_role: Option<String>,
}

/// Element-locator query — the cross-platform analog of UIA's `UIMatcher`.
/// `None` fields are wildcards; multiple non-None fields are ANDed.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Locator {
    pub name: Option<String>,
    pub name_contains: Option<String>,
    pub automation_id: Option<String>,
    pub control_type: Option<String>,
    pub class_name: Option<String>,
    pub process_id: Option<u32>,
    pub process_name: Option<String>,
    pub window_title_contains: Option<String>,
    pub depth: Option<u32>,
    pub from: Option<ElementRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TreeOpts {
    pub max_depth: Option<u32>,
    pub cache_props: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotOpts {
    pub region: Option<Rect>,
    pub format: Option<ImageFormat>,
    /// Capture a specific monitor (id from `Capabilities.monitors`).
    /// Absent / unknown id falls back to the primary monitor.
    #[serde(default)]
    pub monitor_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ImageFormat {
    #[default]
    Png,
    Jpeg,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Screenshot {
    /// Base64-encoded image bytes.
    pub bytes: String,
    pub width: u32,
    pub height: u32,
    pub captured_at: i64,
    pub format: ImageFormat,
    /// Pre-downscale dimensions, set by `downscale_encoded` when the
    /// screenshot-scaling setting shrank the frame. `None` means no
    /// scaling was applied (`width`/`height` ARE the physical pixels).
    /// The renderer-side coordinate scaler uses these to map model
    /// coordinates back to physical pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClickTarget {
    Element {
        #[serde(rename = "elementRef", alias = "element_ref")]
        element_ref: ElementRef,
    },
    Point {
        x: i32,
        y: i32,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClickOpts {
    pub button: Option<MouseButton>,
    pub double: Option<bool>,
    /// Number of consecutive clicks (1 = single, 2 = double, 3 = triple).
    /// When unset, falls back to `double` (true → 2, false/None → 1).
    /// Backends repeat the click using the OS double-click cadence so
    /// applications see a real native triple-click rather than three
    /// independent presses.
    pub count: Option<u32>,
}

/// Cross-platform 2D point in screen coordinates.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

/// Options for `AutomationBackend::drag`. The path is straight-line; the
/// backend interpolates intermediate moves so the OS sees a real-looking
/// drag rather than a teleport (which some apps reject).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DragOpts {
    pub button: Option<MouseButton>,
    /// How long the move from start → end should take in milliseconds.
    /// Defaults to ~150ms.
    pub duration_ms: Option<u32>,
    /// Number of interpolated steps (default ~12 — produces smooth-looking
    /// drag without overwhelming the input queue).
    pub steps: Option<u32>,
}

/// Either a screen point or an element (its bounding-rect center is used).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ScrollTarget {
    Point {
        x: i32,
        y: i32,
    },
    Element {
        #[serde(rename = "elementRef", alias = "element_ref")]
        element_ref: ElementRef,
    },
}

/// Scroll deltas. Positive `dy` scrolls down; positive `dx` scrolls right.
/// Magnitude is in OS-native wheel units (typically 120 per "notch").
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScrollOpts {
    #[serde(default)]
    pub dx: i32,
    #[serde(default)]
    pub dy: i32,
}

/// Mouse button down / up transition for `mouse_button` calls.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ButtonTransition {
    Down,
    Up,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    #[default]
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TypeOpts {
    pub delay_ms: Option<u32>,
    pub target: Option<ElementRef>,
}

/// Key chord parsed from strings like `"ctrl+shift+t"` or `"alt+F4"`.
/// Modifier order doesn't matter; the final key is the last token.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeyChord(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EventFilter {
    pub kinds: Option<Vec<EventKind>>,
    pub scope: Option<ElementRef>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum EventKind {
    FocusChanged,
    StructureChanged,
    PropertyChanged,
    /// The selected-text range changed somewhere on the desktop.
    ///
    /// Deliberately NOT part of any default filter: it fires on every keystroke
    /// in every text field, so a subscriber has to ask for it explicitly.
    TextSelectionChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubscriptionId(pub u64);

/// Errors returned across the Tauri boundary. Each variant gets a stable
/// `code` string so the TS side can match without parsing free-form text.
#[derive(Debug, Clone, Error, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AutomationError {
    /// The active platform has no real implementation (macOS/Linux in M1).
    #[error("automation not supported on this platform")]
    UnsupportedPlatform,
    /// The global kill switch is engaged. All in-flight calls fail with this.
    #[error("automation kill switch is active")]
    KillSwitchActive,
    /// The configured tier denies this call.
    #[error("permission denied: {reason}")]
    PermissionDenied { reason: String },
    /// The user declined an HITL consent prompt.
    #[error("user declined consent")]
    UserDeclined,
    /// The target process/window is not on the whitelist.
    #[error("target outside whitelist")]
    WhitelistMiss,
    /// `find` returned None — caller asked for an element that doesn't exist.
    #[error("element not found")]
    ElementNotFound,
    /// The element ref was valid but the target window has since closed.
    #[error("stale element reference")]
    StaleElement,
    /// A human takeover fenced this agent command before it reached the guest.
    #[error("human took over the sandbox desktop")]
    PreemptedBeforeSend,
    /// The back-end raised an OS-level error (UIA HRESULT, AXAPI error, …).
    #[error("backend error: {message}")]
    BackendError { message: String },
    /// Anything we couldn't classify. Should be rare.
    #[error("internal error: {message}")]
    Internal { message: String },
}

pub type Result<T> = std::result::Result<T, AutomationError>;

/// One operation on a Host-managed desktop (ADR-0233 A5). Local desktops and
/// Docker sandboxes take their input through the revision-bound envelope in
/// `session.rs` instead.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Screenshot {
        #[serde(default)]
        opts: ScreenshotOpts,
    },
    Click {
        target: ClickTarget,
        #[serde(default)]
        opts: ClickOpts,
    },
    MouseMove {
        point: Point,
    },
    Drag {
        from: Point,
        to: Point,
        #[serde(default)]
        opts: DragOpts,
    },
    MouseButton {
        button: MouseButton,
        transition: ButtonTransition,
    },
    Scroll {
        target: ScrollTarget,
        #[serde(default)]
        opts: ScrollOpts,
    },
    Type {
        text: String,
        #[serde(default)]
        opts: TypeOpts,
    },
    Keys {
        chord: KeyChord,
    },
    HoldKey {
        chord: KeyChord,
        duration_ms: u32,
    },
    Wait {
        duration_ms: u32,
    },
    CursorPosition,
    Capabilities,
    ReadTree {
        #[serde(default)]
        root: Option<ElementRef>,
        #[serde(default)]
        opts: TreeOpts,
    },
}

/// What a managed desktop answers to an [`Action`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ActionOutput {
    Void,
    Screenshot(Screenshot),
    Cursor(Point),
    Tree(Vec<ElementInfo>),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newtype_refs_serialize_as_bare_strings() {
        // `ElementRef` and `KeyChord` are newtype structs, and serde renders a
        // newtype struct transparently — so both cross the wire as a plain JSON
        // string. The TypeScript mirror used to declare them as the
        // one-element tuple `{0: string}`, which meant the renderer sent
        // `["ctrl+c"]` where this side expects `"ctrl+c"`, and read the first
        // *character* back out of a real ref. Pin the shape so the two sides
        // cannot drift again.
        assert_eq!(
            serde_json::to_string(&ElementRef("abc".into())).unwrap(),
            "\"abc\""
        );
        assert_eq!(
            serde_json::to_string(&KeyChord("ctrl+c".into())).unwrap(),
            "\"ctrl+c\""
        );
        assert_eq!(
            serde_json::from_str::<ElementRef>("\"abc\"").unwrap(),
            ElementRef("abc".into())
        );
        assert_eq!(
            serde_json::from_str::<KeyChord>("\"ctrl+c\"").unwrap(),
            KeyChord("ctrl+c".into())
        );
        // The old tuple shape must NOT round-trip — that is the whole point.
        assert!(serde_json::from_str::<ElementRef>("[\"abc\"]").is_err());
    }

    fn roundtrip<T: Serialize + for<'de> Deserialize<'de> + std::fmt::Debug>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    /// The wire values are a cross-language contract: `lib/automation/types.ts`
    /// and the zod `DesktopEventKind` in `lib/workflow/nodes/params-schemas.ts`
    /// hold the matching literals, and a workflow desktop-event trigger rejects
    /// any kind it does not recognize.
    #[test]
    fn event_kinds_use_kebab_case_wire_values() {
        for (kind, wire) in [
            (EventKind::FocusChanged, "\"focus-changed\""),
            (EventKind::StructureChanged, "\"structure-changed\""),
            (EventKind::PropertyChanged, "\"property-changed\""),
            (
                EventKind::TextSelectionChanged,
                "\"text-selection-changed\"",
            ),
        ] {
            assert_eq!(serde_json::to_string(&kind).unwrap(), wire);
            assert_eq!(roundtrip(&kind), kind);
        }
    }

    #[test]
    fn strict_window_capabilities_leave_legacy_backends_unchanged() {
        let legacy = serde_json::to_value(OperationCapabilities::default()).unwrap();
        assert!(legacy.get("strictBackgroundWindowSlots").is_none());
        assert!(legacy.get("strictBackgroundWindowFind").is_none());
        let decoded: OperationCapabilities = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.strict_background_window_slots, None);
        let strict = OperationCapabilities {
            strict_background_window: Some(1),
            strict_background_window_slots: Some(crate::automation::background::WINDOW_SLOTS),
            strict_background_window_find: Some(1),
            ..decoded
        };
        let encoded = serde_json::to_value(strict).unwrap();
        assert_eq!(encoded["strictBackgroundWindowFind"], 1);
        assert_eq!(encoded["strictBackgroundWindow"], 1);
        assert_eq!(encoded["strictBackgroundWindowSlots"], 4);
    }

    #[test]
    fn capabilities_roundtrip_camel_case() {
        let caps = Capabilities {
            operations: OperationCapabilities::default(),
            platform: Platform::Windows,
            has_uia: true,
            has_input_sim: true,
            has_screenshot: true,
            has_events: true,
            has_a11y_tree: true,
            has_window_info: true,
            linux_session: None,
            monitors: vec![MonitorInfo {
                id: "1".into(),
                name: "Primary".into(),
                x: 0,
                y: 0,
                width: 2560,
                height: 1440,
                is_primary: true,
                scale_factor: 1.25,
            }],
        };
        let json = serde_json::to_string(&caps).unwrap();
        assert!(json.contains("\"hasUia\":true"));
        assert!(json.contains("\"hasA11yTree\":true"));
        assert!(json.contains("\"platform\":\"windows\""));
        assert!(json.contains("\"isPrimary\":true"));
        assert!(json.contains("\"scaleFactor\":1.25"));
        // Older payloads without `monitors` must keep deserializing.
        let legacy = r#"{"platform":"windows","hasUia":true,"hasInputSim":true,"hasScreenshot":true,"hasEvents":true,"hasA11yTree":true}"#;
        let parsed: Capabilities = serde_json::from_str(legacy).unwrap();
        assert!(parsed.monitors.is_empty());
    }

    #[test]
    fn locator_omits_none_fields() {
        let l = Locator {
            name: Some("OK".into()),
            ..Locator::default()
        };
        let json = serde_json::to_string(&l).unwrap();
        // serde keeps None fields as null by default; this assertion just
        // ensures the field name is camelCased correctly.
        assert!(json.contains("\"name\":\"OK\""));
    }

    #[test]
    fn click_target_tagged_union() {
        let t = ClickTarget::Element {
            element_ref: ElementRef("abc".into()),
        };
        let json = serde_json::to_string(&t).unwrap();
        assert!(json.contains("\"kind\":\"element\""));
        let back: ClickTarget = serde_json::from_str(&json).unwrap();
        match back {
            ClickTarget::Element { element_ref } => assert_eq!(element_ref.0, "abc"),
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn element_target_wire_matches_the_renderer_contract() {
        let wire = serde_json::json!({ "kind": "element", "elementRef": "native-ref" });
        let click: ClickTarget = serde_json::from_value(wire.clone()).unwrap();
        let scroll: ScrollTarget = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(click).unwrap(), wire);
        assert_eq!(serde_json::to_value(scroll).unwrap(), wire);

        // Existing native callers using the older field remain readable.
        let legacy = serde_json::json!({ "kind": "element", "element_ref": "native-ref" });
        let click: ClickTarget = serde_json::from_value(legacy.clone()).unwrap();
        let scroll: ScrollTarget = serde_json::from_value(legacy).unwrap();
        assert_eq!(serde_json::to_value(click).unwrap(), wire);
        assert_eq!(serde_json::to_value(scroll).unwrap(), wire);
    }

    #[test]
    fn every_error_variant_roundtrips() {
        let variants = vec![
            AutomationError::UnsupportedPlatform,
            AutomationError::KillSwitchActive,
            AutomationError::PermissionDenied {
                reason: "off".into(),
            },
            AutomationError::UserDeclined,
            AutomationError::WhitelistMiss,
            AutomationError::ElementNotFound,
            AutomationError::StaleElement,
            AutomationError::PreemptedBeforeSend,
            AutomationError::BackendError {
                message: "HRESULT".into(),
            },
            AutomationError::Internal {
                message: "oops".into(),
            },
        ];
        for v in &variants {
            let json = serde_json::to_string(v).unwrap();
            // Code field is tagged at top level — proves the SCREAMING_SNAKE_CASE rename.
            assert!(json.contains("\"code\":"));
            let _back: AutomationError = serde_json::from_str(&json).unwrap();
        }
    }

    #[test]
    fn error_codes_are_stable_screaming_snake_case() {
        let json = serde_json::to_string(&AutomationError::UnsupportedPlatform).unwrap();
        assert!(json.contains("\"code\":\"UNSUPPORTED_PLATFORM\""));
        let json = serde_json::to_string(&AutomationError::KillSwitchActive).unwrap();
        assert!(json.contains("\"code\":\"KILL_SWITCH_ACTIVE\""));
        let json = serde_json::to_string(&AutomationError::WhitelistMiss).unwrap();
        assert!(json.contains("\"code\":\"WHITELIST_MISS\""));
    }

    #[test]
    fn point_roundtrips_camel_case() {
        let p = Point { x: 100, y: 200 };
        let json = serde_json::to_string(&p).unwrap();
        assert!(json.contains("\"x\":100"));
        assert!(json.contains("\"y\":200"));
        let back: Point = serde_json::from_str(&json).unwrap();
        assert_eq!(back, p);
    }

    #[test]
    fn drag_opts_optional_fields() {
        let opts = DragOpts {
            button: Some(MouseButton::Left),
            duration_ms: Some(200),
            steps: Some(15),
        };
        let json = serde_json::to_string(&opts).unwrap();
        assert!(json.contains("\"durationMs\":200"));
        assert!(json.contains("\"steps\":15"));
        let back: DragOpts = serde_json::from_str(&json).unwrap();
        assert_eq!(back.steps, Some(15));
    }

    #[test]
    fn scroll_target_tagged_union() {
        let p = ScrollTarget::Point { x: 5, y: 10 };
        let json = serde_json::to_string(&p).unwrap();
        assert!(json.contains("\"kind\":\"point\""));
        let elt = ScrollTarget::Element {
            element_ref: ElementRef("ff".into()),
        };
        let json = serde_json::to_string(&elt).unwrap();
        assert!(json.contains("\"kind\":\"element\""));
        let _back: ScrollTarget = serde_json::from_str(&json).unwrap();
    }

    #[test]
    fn button_transition_roundtrips() {
        let json = serde_json::to_string(&ButtonTransition::Down).unwrap();
        assert_eq!(json, "\"down\"");
        let back: ButtonTransition = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ButtonTransition::Down);
    }

    #[test]
    fn click_opts_count_roundtrips() {
        let opts = ClickOpts {
            count: Some(3),
            ..Default::default()
        };
        let json = serde_json::to_string(&opts).unwrap();
        assert!(json.contains("\"count\":3"));
        let back: ClickOpts = serde_json::from_str(&json).unwrap();
        assert_eq!(back.count, Some(3));

        // Missing field deserializes to None for backward compatibility.
        let legacy: ClickOpts = serde_json::from_str(r#"{"button":"left"}"#).unwrap();
        assert!(legacy.count.is_none());
    }

    #[test]
    fn action_click_roundtrips_with_kind_tag() {
        let a = Action::Click {
            target: ClickTarget::Point { x: 10, y: 20 },
            opts: ClickOpts {
                button: Some(MouseButton::Right),
                count: Some(2),
                ..Default::default()
            },
        };
        let json = serde_json::to_string(&a).unwrap();
        assert!(json.contains("\"kind\":\"click\""));
        let back: Action = serde_json::from_str(&json).unwrap();
        match back {
            Action::Click { target, opts } => {
                assert!(matches!(target, ClickTarget::Point { x: 10, y: 20 }));
                assert_eq!(opts.button, Some(MouseButton::Right));
                assert_eq!(opts.count, Some(2));
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn action_omitted_opts_default() {
        // The renderer may send only `{ "kind": "screenshot" }`.
        let a: Action = serde_json::from_str(r#"{"kind":"screenshot"}"#).unwrap();
        assert!(matches!(a, Action::Screenshot { .. }));
        let a: Action = serde_json::from_str(r#"{"kind":"cursorPosition"}"#).unwrap();
        assert!(matches!(a, Action::CursorPosition));
    }

    #[test]
    fn action_output_variants_roundtrip() {
        let out = ActionOutput::Cursor(Point { x: 1, y: 2 });
        let json = serde_json::to_string(&out).unwrap();
        assert!(json.contains("\"kind\":\"cursor\""));
        let _back: ActionOutput = serde_json::from_str(&json).unwrap();
    }
}
