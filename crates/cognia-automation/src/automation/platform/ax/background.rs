//! Native AX objects stay on the existing automation thread. Window identity
//! is CFEqual on the retained element plus the process incarnation. Geometry,
//! names and identifiers are never used to recover a lost window.
use super::raw::{self, AxElement};
use crate::automation::{
    agent_desktop::process_birth,
    background::{denied, WindowFacts},
    execution,
    types::{AutomationError, Rect, Result},
    virtual_display::driver_macos,
};
use std::time::{Duration, Instant};

mod effects;
pub(crate) use effects::{prepare, Expected};

// Roll out only for explicitly selected, locally validated native apps.
// Never accept a wildcard, substring or a renderer-supplied allowlist.
fn enrolled(bundle: Option<&str>) -> bool {
    std::env::var("COGNIA_BACKGROUND_WINDOW_APPS").is_ok_and(|list| {
        list.split(',').map(str::trim).any(|b| {
            !b.is_empty()
                && b.contains('.')
                && !b.contains('*')
                && bundle.is_none_or(|expected| expected == b)
        })
    })
}
pub(crate) fn available() -> bool {
    enrolled(None) && raw::is_trusted() && matches!(driver_macos::target(), Ok(None))
}

const PREVIEW: &str = "com.apple.Preview";
const TEXT_EDIT: &str = "com.apple.TextEdit";
const FINDER: &str = "com.apple.finder";

pub(crate) fn find_available() -> bool {
    [PREVIEW, TEXT_EDIT, FINDER]
        .into_iter()
        .any(|app| enrolled(Some(app)))
}

const TEMPORARY: &str = "Strict window temporarily unavailable";
fn temporarily_unavailable() -> AutomationError {
    AutomationError::PermissionDenied {
        reason: TEMPORARY.into(),
    }
}

pub(crate) fn is_temporary(error: &AutomationError) -> bool {
    matches!(error, AutomationError::PermissionDenied { reason } if reason == TEMPORARY)
}

pub(crate) struct Window {
    root: AxElement,
    pid: u32,
    birth: String,
    generation: u64,
    pub number: u32,
}

#[cfg(test)]
impl Window {
    /// For tests of what is observed inside a window, which never touch it.
    pub(crate) fn detached() -> Self {
        Self {
            root: AxElement::application(1),
            pid: 1,
            birth: String::new(),
            generation: 0,
            number: 1,
        }
    }
}

#[derive(Clone)]
pub(crate) struct Control {
    pub element: AxElement,
    pub role: String,
    pub name: Option<String>,
    pub value: Option<String>,
    pub enabled: bool,
    pub action: Option<&'static str>,
    pub state: Option<effects::State>,
    /// Whether it lies in the area a person framed. `None` without an area, or
    /// when the control does not say where it is.
    pub framed: Option<bool>,
    /// One of several equal controls, so it has no action until a person frames
    /// the one they mean.
    pub unclear: bool,
}

fn lies_in(area: Rect, control: Rect) -> bool {
    let holds = |from: i32, length: i32, at: i32, size: i32| {
        let middle = i64::from(at) + i64::from(size) / 2;
        (i64::from(from)..i64::from(from) + i64::from(length)).contains(&middle)
    };
    holds(area.x, area.width, control.x, control.width)
        && holds(area.y, area.height, control.y, control.height)
}

/// Whether `kind` names at most one control. Of several, the one that lies in
/// the framed area is the one that was meant. Otherwise none keeps its action.
fn single(controls: &mut [Control], kind: &str) -> bool {
    let of_kind = |c: &Control| c.action == Some(kind);
    if controls.iter().filter(|c| of_kind(c)).count() <= 1 {
        return true;
    }
    let meant = |c: &Control| of_kind(c) && c.framed == Some(true);
    let found = controls.iter().filter(|c| meant(c)).count() == 1;
    for control in controls.iter_mut().filter(|c| of_kind(c)) {
        if !found || control.framed != Some(true) {
            control.action = None;
            control.unclear = !found;
        }
    }
    found
}

/// Leave an action only where it is clear which control it is for.
fn settle_actions(controls: &mut [Control]) {
    for kind in ["insertText", "zoomIn", "zoomOut", "sortByName"] {
        single(controls, kind);
    }
    // A generic text field may accept AXValue without updating its SwiftUI
    // binding. Require one unambiguous native search field and at most one
    // enabled search button in this root.
    let field = single(controls, "setValue");
    let button = single(controls, "click");
    let has_field = controls.iter().any(|c| c.action == Some("setValue"));
    if !(field && button && has_field) {
        for control in controls
            .iter_mut()
            .filter(|c| matches!(c.action, Some("setValue" | "click")))
        {
            control.action = None;
        }
    }
}

fn check_time(start: Instant) -> Result<()> {
    execution::checkpoint()?;
    if start.elapsed() >= Duration::from_secs(2) {
        return Err(denied());
    }
    Ok(())
}

pub(crate) fn facts(pid: u32, window: Option<&Window>) -> Result<WindowFacts> {
    let mut facts = super::checked_window_facts(pid, window.map(|w| &w.root), None, |bundle| {
        enrolled(Some(bundle))
    })?;
    facts.window_number = window.map(|w| w.number);
    Ok(facts)
}

fn roots(pid: u32) -> Result<Vec<AxElement>> {
    let app = AxElement::application(pid);
    raw::set_messaging_timeout(&app, 0.2);
    let windows = app.windows().ok_or_else(temporarily_unavailable)?;
    if windows.len() > 32 {
        return Err(denied());
    }
    Ok(windows)
}

pub(crate) fn list(app: &WindowFacts) -> Result<Vec<Window>> {
    let mut out = Vec::new();
    let start = Instant::now();
    for root in roots(app.process_id)? {
        check_time(start)?;
        raw::set_messaging_timeout(&root, 0.2);
        let window = Window {
            pid: app.process_id,
            root,
            birth: app.birth.clone(),
            generation: driver_macos::generation(),
            number: out.len() as u32 + 1,
        };
        if window.validate().is_ok() && window.bounds().is_ok() {
            out.push(window)
        }
    }
    Ok(out)
}

fn verify_membership(matches: Result<usize>, prove_retained: impl FnOnce() -> bool) -> Result<()> {
    match matches {
        Ok(1) => return Ok(()),
        Ok(0) => {}
        Ok(_) => return Err(AutomationError::StaleElement),
        Err(error) if is_temporary(&error) => {}
        Err(error) => return Err(error),
    }
    if prove_retained() {
        Ok(())
    } else {
        Err(temporarily_unavailable())
    }
}

impl Window {
    pub fn same_root(&self, other: &Self) -> bool {
        self.pid == other.pid
            && self.birth == other.birth
            && raw::same_element(&self.root, &other.root)
    }

    pub fn bounds(&self) -> Result<Rect> {
        raw::read_rect(&self.root)
            .filter(|r| r.width > 0 && r.height > 0)
            .ok_or(AutomationError::StaleElement)
    }

    pub fn validate(&self) -> Result<WindowFacts> {
        execution::checkpoint()?;
        if !raw::is_trusted() {
            return Err(denied());
        }
        if self.generation != driver_macos::generation() || self.birth != process_birth(self.pid)? {
            return Err(AutomationError::StaleElement);
        }
        let listed = roots(self.pid);
        // A document edit may keep the app's main thread busy after the
        // write returns. The last tree walk set a shorter per-node timeout.
        // Recheck the retained root itself before declaring the identity lost.
        raw::set_messaging_timeout(&self.root, 1.25);
        let Some(role) = self.root.role() else {
            return Err(match listed {
                Err(error) => error,
                Ok(windows) if windows.is_empty() => temporarily_unavailable(),
                Ok(_) => AutomationError::StaleElement,
            });
        };
        if raw::element_pid(&self.root) != Some(self.pid)
            || role != "AXWindow"
            || raw::read_bool(&self.root, "AXMinimized") != Some(false)
            || raw::read_bool(&self.root, "AXModal") == Some(true)
        {
            return Err(AutomationError::StaleElement);
        }
        let matches = listed.map(|windows| {
            windows
                .iter()
                .filter(|w| raw::same_element(w, &self.root))
                .count()
        });
        verify_membership(matches, || self.prove_retained_root())?;
        let app = facts(self.pid, Some(self))?;
        if app.birth != self.birth || self.generation != driver_macos::generation() {
            return Err(AutomationError::StaleElement);
        }
        Ok(app)
    }

    // AXWindows and AXChildren on the application may both omit windows on
    // another Space. Never resolve a replacement. Ask this exact retained
    // object for its owning application and require an independent round trip
    // from a direct child to the same top-level window.
    fn prove_retained_root(&self) -> bool {
        if self.root.subrole().as_deref() != Some("AXStandardWindow")
            || raw::read_bool(&self.root, "AXModal") != Some(false)
        {
            return false;
        }
        let Some(parent) = raw::parent(&self.root) else {
            return false;
        };
        raw::set_messaging_timeout(&parent, 0.2);
        if raw::element_pid(&parent) != Some(self.pid)
            || !raw::same_element(&parent, &AxElement::application(self.pid))
            || parent.role().as_deref() != Some("AXApplication")
            || raw::read_bool(&parent, "AXHidden") != Some(false)
        {
            return false;
        }
        let Some(child) = raw::read_children_page(&self.root, 1).nodes.pop() else {
            return false;
        };
        raw::set_messaging_timeout(&child, 0.2);
        let same_root = |el: AxElement| raw::same_element(&el, &self.root);
        raw::element_pid(&child) == Some(self.pid)
            && !raw::same_element(&child, &self.root)
            && raw::parent(&child).is_some_and(same_root)
            && raw::window_of(&child).is_some_and(same_root)
            && raw::top_level_of(&child).is_some_and(same_root)
    }

    pub fn observe(
        &self,
        facts: &WindowFacts,
        area: Option<Rect>,
        check: impl Fn() -> Result<()>,
    ) -> Result<Vec<Control>> {
        let framed = |node: &AxElement| {
            let area = area?;
            raw::read_rect(node).map(|rect| lies_in(area, rect))
        };
        let mut targets = effects::Targets::default();
        let start = Instant::now();
        let mut stack = vec![(self.root.clone(), 0)];
        let mut controls = Vec::new();
        let mut left = 256usize;
        let mut bytes = 0;
        while let Some((node, depth)) = stack.pop() {
            check_time(start)?;
            check()?;
            if depth > 16 || left == 0 {
                return Err(denied());
            }
            left -= 1;
            let role = self.checked_role(&node)?;
            targets.visit(facts, &role, &node, &self.root);
            if role == "AXTextArea" && facts.bundle_id == TEXT_EDIT {
                if !raw::belongs_to_window(&node, &self.root) || controls.len() >= 96 {
                    return Err(denied());
                }
                if let Some(state) = effects::editor(&node, &self.root) {
                    let enabled = matches!(state, effects::State::Editor { caret: Some(_), .. });
                    controls.push(Control {
                        framed: framed(&node),
                        element: node,
                        role,
                        name: None,
                        value: None,
                        enabled,
                        action: enabled.then_some("insertText"),
                        state: Some(state),
                        unclear: false,
                    });
                }
                continue;
            }
            if matches!(role.as_str(), "AXButton" | "AXTextField" | "AXStaticText") {
                if !raw::belongs_to_window(&node, &self.root) {
                    return Err(AutomationError::StaleElement);
                }
                let name = node
                    .title()
                    .or_else(|| node.description())
                    .or_else(|| node.string_attribute("AXPlaceholderValue"));
                let search = if role == "AXTextField" {
                    node.subrole().as_deref() == Some("AXSearchField")
                } else {
                    name.as_deref().is_some_and(search_label)
                };
                // Never read arbitrary form values, including password-like text fields.
                if role == "AXTextField" && !search {
                    continue;
                }
                let enabled = raw::read_bool(&node, "AXEnabled") == Some(true);
                let action = match role.as_str() {
                    "AXButton" if enabled && search && node.supports_press() == Ok(true) => {
                        Some("click")
                    }
                    "AXTextField" if enabled && search && node.value_writable() == Ok(true) => {
                        Some("setValue")
                    }
                    _ => None,
                };
                let value = if role == "AXButton" {
                    None
                } else {
                    node.exact_text()
                };
                bytes +=
                    name.as_ref().map_or(0, String::len) + value.as_ref().map_or(0, String::len);
                if bytes > 16384 || controls.len() >= 96 {
                    return Err(denied());
                }
                controls.push(Control {
                    framed: framed(&node),
                    element: node,
                    role,
                    name,
                    value,
                    enabled,
                    action,
                    state: None,
                    unclear: false,
                });
            } else {
                let children = node.bounded_children(left).ok_or_else(denied)?;
                stack.extend(children.into_iter().rev().map(|child| (child, depth + 1)));
            }
        }
        for control in &mut controls {
            if control.role == "AXButton" && control.enabled && control.action.is_none() {
                if let Some((kind, state)) =
                    targets.button(&facts.bundle_id, &control.element, &self.root)
                {
                    if control.element.supports_press() == Ok(true) {
                        control.action = Some(kind);
                        control.state = Some(state);
                    }
                }
            }
        }
        check_time(start)?;
        check()?;
        settle_actions(&mut controls);
        Ok(controls)
    }

    fn checked_role(&self, node: &AxElement) -> Result<String> {
        raw::set_messaging_timeout(node, 0.15);
        let role = node.role().ok_or(AutomationError::StaleElement)?;
        if raw::element_pid(node) != Some(self.pid)
            || matches!(
                role.as_str(),
                "AXWebArea" | "AXSheet" | "AXDialog" | "AXSecureTextField"
            )
            || node.subrole().as_deref() == Some("AXSecureTextField")
        {
            return Err(denied());
        }
        Ok(role)
    }

    /// Count literal occurrences in a fresh accessibility traversal. Incomplete
    /// walks discard partial counts, including any earlier positive matches.
    pub fn find(
        &self,
        facts: &WindowFacts,
        query: &str,
        check: impl Fn() -> Result<()>,
    ) -> Result<Option<usize>> {
        let bundle = facts.bundle_id.as_str();
        if !matches!(bundle, PREVIEW | TEXT_EDIT | FINDER) {
            return Ok(None);
        }
        let start = Instant::now();
        let mut stack = vec![(self.root.clone(), 0, Content::Other)];
        let mut pages = Vec::new();
        let mut seen = Vec::new();
        let mut count = 0;
        let mut bytes = 0;
        let mut left = 256usize;
        while let Some((node, depth, parent)) = stack.pop() {
            check()?;
            if depth > 16 || left == 0 || start.elapsed() >= Duration::from_secs(2) {
                return Ok(None);
            }
            left -= 1;
            let role = self.checked_role(&node)?;
            let child = match (bundle, parent, role.as_str()) {
                (_, _, "AXWindow") if depth == 0 => Content::Window,
                (TEXT_EDIT, Content::Window, "AXScrollArea") => Content::Editor,
                (PREVIEW, _, "AXGroup")
                    if node.subrole().as_deref() == Some("AXSharedDocumentContainer") =>
                {
                    Content::Document
                }
                (PREVIEW, Content::Document, "AXPage") => {
                    pages.push(false);
                    Content::Page(pages.len() - 1)
                }
                (PREVIEW, Content::Page(_), "AXGroup") => parent,
                (FINDER, _, "AXOutline") if node.identifier().as_deref() == Some("ListView") => {
                    Content::Items
                }
                (FINDER, Content::Items, "AXRow") => Content::Row,
                (FINDER, Content::Row, "AXCell") => Content::Cell,
                _ => Content::Other,
            };
            if parent.is_content(&role) {
                if !raw::belongs_to_window(&node, &self.root)
                    || seen.iter().any(|other| raw::same_element(other, &node))
                {
                    return Ok(None);
                }
                let text = match parent {
                    Content::Cell => {
                        if node.subrole().as_deref() == Some("AXSearchField") {
                            return Ok(None);
                        }
                        // Use the item's file metadata, never editable AXValue.
                        let name = node.string_attribute("AXFilename");
                        let path = raw::finder_item_path(&node);
                        name.filter(|n| {
                            direct_item(n, path.as_deref(), facts.window_title.as_deref())
                        })
                    }
                    Content::Page(index) => {
                        pages[index] = true;
                        node.exact_text().filter(|s| !s.trim().is_empty())
                    }
                    Content::Editor if seen.is_empty() => node.exact_text(),
                    _ => None,
                };
                let Some(text) = text else { return Ok(None) };
                bytes += text.len();
                if bytes > 16384 || seen.len() >= 96 {
                    return Ok(None);
                }
                count += text.matches(query).count();
                seen.push(node);
            } else if !matches!(
                role.as_str(),
                "AXButton" | "AXTextField" | "AXStaticText" | "AXTextArea"
            ) {
                let Some(children) = node.bounded_children(left) else {
                    return Ok(None);
                };
                stack.extend(children.into_iter().rev().map(|c| (c, depth + 1, child)));
            }
        }
        check()?;
        Ok((!seen.is_empty()
            && pages.iter().all(|p| *p)
            && start.elapsed() < Duration::from_secs(2))
        .then_some(count))
    }
}

#[derive(Clone, Copy)]
enum Content {
    Other,
    Window,
    Editor,
    Document,
    Page(usize),
    Items,
    Row,
    Cell,
}

impl Content {
    fn is_content(self, role: &str) -> bool {
        matches!(
            (self, role),
            (Self::Editor, "AXTextArea")
                | (Self::Page(_), "AXStaticText")
                | (Self::Cell, "AXTextField")
        )
    }
}

// Finder also exposes sidebar rows, expanded subfolders and search results.
// Do not read files. Require a local item directly beneath the displayed folder.
fn direct_item(name: &str, path: Option<&std::path::Path>, folder: Option<&str>) -> bool {
    let Some(path) = path.filter(|p| p.is_absolute()) else {
        return false;
    };
    !name.is_empty()
        && path.file_name().and_then(|s| s.to_str()) == Some(name)
        && folder.is_some_and(|title| {
            path.parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                == Some(title)
        })
}

fn search_label(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "search" | "搜索" | "搜尋"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acts(action: Option<&'static str>, framed: Option<bool>) -> Control {
        Control {
            element: AxElement::application(1),
            role: "AXButton".into(),
            name: None,
            value: None,
            enabled: true,
            action,
            state: None,
            framed,
            unclear: false,
        }
    }

    fn zoom() -> Option<&'static str> {
        Some("zoomIn")
    }

    fn settled(mut controls: Vec<Control>) -> Vec<Option<&'static str>> {
        settle_actions(&mut controls);
        controls.iter().map(|c| c.action).collect()
    }

    #[test]
    fn strict_window_equal_controls_keep_no_action_without_a_framed_area() {
        let (field, search) = (Some("setValue"), Some("click"));
        assert_eq!(
            settled(vec![acts(field, None), acts(search, None)]),
            [field, search]
        );
        assert_eq!(
            settled(vec![
                acts(field, None),
                acts(search, None),
                acts(search, None)
            ]),
            [None; 3]
        );
        assert_eq!(settled(vec![acts(search, None)]), [None]);
        assert_eq!(
            settled(vec![acts(zoom(), None), acts(zoom(), None)]),
            [None; 2]
        );
        assert_eq!(settled(vec![acts(zoom(), None)]), [zoom()]);
    }

    #[test]
    fn strict_window_of_equal_controls_the_framed_one_keeps_its_action() {
        let (field, search) = (Some("setValue"), Some("click"));
        let (inside, outside) = (Some(true), Some(false));
        assert_eq!(
            settled(vec![
                acts(field, outside),
                acts(search, outside),
                acts(search, inside)
            ]),
            [field, None, search]
        );
        for places in [[inside, inside], [outside, outside], [None, outside]] {
            assert_eq!(
                settled(vec![
                    acts(field, outside),
                    acts(search, places[0]),
                    acts(search, places[1])
                ]),
                [None; 3]
            );
        }
        let unclear = |inside| {
            let mut controls = vec![acts(zoom(), outside), acts(zoom(), inside)];
            settle_actions(&mut controls);
            controls.iter().map(|c| c.unclear).collect::<Vec<_>>()
        };
        assert_eq!(unclear(outside), [true; 2]);
        assert_eq!(unclear(inside), [false; 2]);
        // Framing where the result shows takes nothing from the only button.
        assert_eq!(
            settled(vec![acts(field, outside), acts(search, outside)]),
            [field, search]
        );
    }

    #[test]
    fn strict_window_places_a_control_by_its_middle() {
        let rect = |x, y, width, height| Rect {
            x,
            y,
            width,
            height,
        };
        let area = rect(100, 100, 50, 20);
        assert!(lies_in(area, rect(110, 105, 10, 10)));
        assert!(lies_in(area, rect(80, 90, 60, 40)));
        assert!(!lies_in(area, rect(140, 105, 40, 10)));
        assert!(!lies_in(area, rect(110, 118, 10, 10)));
    }

    #[test]
    fn strict_window_find_excludes_toolbar_sidebar_and_other_folders() {
        assert!(!Content::Other.is_content("AXStaticText"));
        assert!(!Content::Editor.is_content("AXTextField"));
        assert!(Content::Editor.is_content("AXTextArea"));
        assert!(Content::Page(0).is_content("AXStaticText"));
        assert!(!Content::Page(0).is_content("AXTextField"));
        assert!(!Content::Items.is_content("AXTextField"));
        assert!(!Content::Cell.is_content("AXStaticText"));
        assert!(Content::Cell.is_content("AXTextField"));
        let item =
            |s: &str| direct_item("ok.txt", Some(std::path::Path::new(s)), Some("My Folder"));
        assert!(item("/tmp/My Folder/ok.txt"));
        assert!(!item("/tmp/My Folder/child/ok.txt"));
        assert!(!item("/tmp/My Folder/evil.txt"));
        assert!(!item("https://example.com/My%20Folder/ok.txt"));
    }

    #[test]
    fn strict_window_missing_roots_are_transient_only() {
        let error = temporarily_unavailable();
        assert!(is_temporary(&error));
        assert!(!is_temporary(&denied()));
        assert!(!is_temporary(&AutomationError::StaleElement));
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({"code":"PERMISSION_DENIED","reason":"Strict window temporarily unavailable"})
        );
    }

    #[test]
    fn strict_window_other_space_requires_fresh_retained_root_proof() {
        for unavailable in [Ok(0), Err(temporarily_unavailable())] {
            let error = verify_membership(unavailable.clone(), || false).unwrap_err();
            assert!(is_temporary(&error));
            assert!(verify_membership(unavailable, || true).is_ok());
        }
        assert!(verify_membership(Ok(1), || panic!("already listed")).is_ok());
    }

    #[test]
    fn strict_window_other_space_never_overrides_ambiguity_or_denial() {
        assert!(matches!(
            verify_membership(Ok(2), || panic!("ambiguous root")),
            Err(AutomationError::StaleElement)
        ));
        let error = verify_membership(Err(denied()), || panic!("enumeration denied")).unwrap_err();
        assert!(!is_temporary(&error));
    }
    #[test]
    fn strict_window_requires_a_captured_insertion_point() {
        assert_eq!(super::editor_caret(None), None);
        for caret in [None, Some(0), Some(42)] {
            let state = super::effects::State::Editor {
                content: [0; 32],
                caret,
            };
            assert_eq!(super::editor_caret(Some(&state)), caret);
        }
    }
    #[test]
    fn strict_window_communication_loss_is_never_safe_to_replay() {
        use crate::automation::session::DeliveryDisposition::*;
        use objc2_application_services::AXError;
        assert_eq!(
            super::disposition(Err(AXError::CannotComplete.0)),
            Uncertain
        );
        assert_eq!(
            super::disposition(Err(AXError::ActionUnsupported.0)),
            NotDelivered
        );
        assert_eq!(super::disposition(Ok(())), Unverified);
    }
    #[test]
    fn strict_window_never_classifies_a_partial_button_label_as_search() {
        for name in [
            "Search and send",
            "Clear search",
            "Click to Search",
            "Delete",
            "",
        ] {
            assert!(!super::search_label(name))
        }
        assert!(super::search_label("Search"));
        assert!(super::search_label("搜索"));
    }
}

fn disposition(
    result: std::result::Result<(), i32>,
) -> crate::automation::session::DeliveryDisposition {
    use crate::automation::session::DeliveryDisposition::*;
    use objc2_application_services::AXError;
    match result {
        Ok(()) => Unverified,
        Err(code)
            if matches!(
                AXError(code),
                AXError::IllegalArgument
                    | AXError::AttributeUnsupported
                    | AXError::ActionUnsupported
                    | AXError::NotImplemented
                    | AXError::InvalidUIElement
                    | AXError::APIDisabled
            ) =>
        {
            NotDelivered
        }
        Err(_) => Uncertain,
    }
}

fn editor_caret(state: Option<&effects::State>) -> Option<usize> {
    match state {
        Some(effects::State::Editor { caret, .. }) => *caret,
        _ => None,
    }
}

pub(crate) fn dispatch(
    control: &Control,
    action: &crate::automation::background::WindowAction,
) -> crate::automation::session::DeliveryDisposition {
    use crate::automation::session::DeliveryDisposition::NotDelivered;
    if !control.enabled || !action.valid() || control.action != Some(action.kind.as_str()) {
        return NotDelivered;
    }
    let element = &control.element;
    match (action.kind.as_str(), action.value.as_deref()) {
        ("setValue", Some(value))
            if element.subrole().as_deref() == Some("AXSearchField")
                && element.value_writable() == Ok(true) =>
        {
            disposition(raw::set_string_value(element, "AXValue", value))
        }
        ("insertText", Some(value)) => editor_caret(control.state.as_ref())
            .and_then(|pos| super::insert_at_caret(element, pos, value, 0.15))
            .map_or(NotDelivered, disposition),
        ("click" | "zoomIn" | "zoomOut" | "sortByName", None)
            if element.supports_press() == Ok(true) =>
        {
            disposition(raw::perform_action(element, "AXPress"))
        }
        _ => NotDelivered,
    }
}
