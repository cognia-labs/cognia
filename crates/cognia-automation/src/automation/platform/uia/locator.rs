//! Windows glue between live UI Automation elements and the platform-agnostic
//! {@link crate::automation::platform::shared::element_locator} recipe — the
//! UIA twin of `platform/ax/locator.rs`.
//!
//! The matching rules live in the shared module, unit-tested against a fake
//! tree; this file only supplies the node accessors and the two walks:
//!
//!   - **capture** walks *up* from an element to its top-level window through
//!     the raw view (`RawViewWalker::GetParent`), recording one step per hop;
//!   - **resolve** finds the process's top-level window by title and replays
//!     the path.
//!
//! Children are always the raw view's (`FindAll(Children, TrueCondition)`),
//! the same view the UIA backend's tree walk projects, so a recipe's ordinals
//! and the tree the agent reads count siblings the same way. The vocabulary is
//! the inspector's (`ElementInfo`): role = control type, subrole = class name,
//! identifier = AutomationId.

use uiautomation::core::UICondition;
use uiautomation::types::TreeScope;
use uiautomation::{UIAutomation, UIElement};

use crate::automation::platform::shared::element_locator::{
    describe_step, resolve_action_path, resolve_action_window, AncestryStep, AppIdentity,
    ElementLocator, LocatorBackend, LocatorNode, WindowIdentity,
};
use crate::automation::types::{AutomationError, Rect, Result};

/// Cap on the upward walk; see `ax::locator::MAX_ANCESTRY_DEPTH`.
const MAX_ANCESTRY_DEPTH: usize = 64;

fn non_empty(value: uiautomation::Result<String>) -> Option<String> {
    value.ok().filter(|value| !value.is_empty())
}

/// The control type as the inspector names it (`format!("{:?}")`, e.g.
/// `"Button"`), so recipes, pins and `ElementInfo.control_type` agree.
pub fn control_type_name(element: &UIElement) -> Option<String> {
    element
        .get_control_type()
        .ok()
        .map(|kind| format!("{kind:?}"))
}

pub fn class_name(element: &UIElement) -> Option<String> {
    non_empty(element.get_classname())
}

pub fn automation_id(element: &UIElement) -> Option<String> {
    non_empty(element.get_automation_id())
}

pub fn name(element: &UIElement) -> Option<String> {
    non_empty(element.get_name())
}

pub fn bounds(element: &UIElement) -> Option<Rect> {
    let rect = element.get_bounding_rectangle().ok()?;
    Some(Rect {
        x: rect.get_left(),
        y: rect.get_top(),
        width: rect.get_right() - rect.get_left(),
        height: rect.get_bottom() - rect.get_top(),
    })
}

/// A UIA element plus the condition its children are listed under.
#[derive(Clone)]
pub struct UiaNode {
    pub element: UIElement,
    condition: UICondition,
}

impl UiaNode {
    pub fn new(element: UIElement, condition: UICondition) -> Self {
        Self { element, condition }
    }
}

impl LocatorNode for UiaNode {
    fn identifier(&self) -> Option<String> {
        automation_id(&self.element)
    }
    fn role(&self) -> Option<String> {
        control_type_name(&self.element)
    }
    fn subrole(&self) -> Option<String> {
        class_name(&self.element)
    }
    fn name(&self) -> Option<String> {
        name(&self.element)
    }
    fn children(&self) -> Vec<Self> {
        self.element
            .find_all(TreeScope::Children, &self.condition)
            .unwrap_or_default()
            .into_iter()
            .map(|element| UiaNode::new(element, self.condition.clone()))
            .collect()
    }
}

fn same(automation: &UIAutomation, left: &UIElement, right: &UIElement) -> bool {
    automation.compare_elements(left, right).unwrap_or(false)
}

/// A locator for the top-level `window` itself (an empty path).
pub fn window_locator(window: &UIElement, pid: u32, process_name: Option<&str>) -> ElementLocator {
    let mut locator = ElementLocator::new(
        LocatorBackend::Uia,
        AppIdentity {
            pid,
            bundle_id: None,
            process_name: process_name.map(str::to_owned),
        },
    );
    locator.window = WindowIdentity {
        title: name(window),
        ordinal: None,
    };
    locator
}

/// A locator for `element` rooted at its top-level `window`. `None` when the
/// raw-view parent chain does not reach `window` within the depth bound, or a
/// hop cannot find itself among its parent's children — better no reference
/// than one that resolves to another control.
pub fn locator_for_element_in_window(
    automation: &UIAutomation,
    element: &UIElement,
    window: &UIElement,
    pid: u32,
    process_name: Option<&str>,
) -> Option<ElementLocator> {
    let condition = automation.create_true_condition().ok()?;
    let walker = automation.get_raw_view_walker().ok()?;
    let mut reversed: Vec<AncestryStep> = Vec::new();
    let mut current = element.clone();
    let mut reached_root = same(automation, &current, window);
    for _ in 0..MAX_ANCESTRY_DEPTH {
        if reached_root {
            break;
        }
        let parent = walker.get_parent(&current).ok()?;
        let parent_node = UiaNode::new(parent.clone(), condition.clone());
        let index = parent_node
            .children()
            .iter()
            .position(|child| same(automation, &child.element, &current))?;
        reversed.push(describe_step(&parent_node, index)?);
        current = parent;
        reached_root = same(automation, &current, window);
    }
    if !reached_root {
        return None;
    }
    reversed.reverse();
    let mut locator = window_locator(window, pid, process_name);
    locator.path = reversed;
    Some(locator)
}

/// `recipe` in the process that runs its application now.
pub fn in_current_process(
    automation: &UIAutomation,
    recipe: ElementLocator,
) -> Option<ElementLocator> {
    let condition = automation.create_true_condition().ok()?;
    let windows = automation
        .get_root_element()
        .and_then(|root| root.find_all(TreeScope::Children, &condition))
        .ok()?;
    let processes: std::collections::BTreeSet<u32> = windows
        .iter()
        .filter_map(|window| window.get_process_id().ok())
        .collect();
    let running: Vec<_> = processes
        .into_iter()
        .map(|pid| AppIdentity {
            pid,
            bundle_id: None,
            process_name: super::process_name(pid),
        })
        .collect();
    recipe.in_current_process(&running)
}

/// Replay a UIA locator: the process's top-level windows (children of the
/// desktop root), the one the title singles out, then the path. Every failure
/// is `StaleElement`, as on macOS; ambiguity refuses rather than guesses.
pub fn resolve_locator(automation: &UIAutomation, locator: &ElementLocator) -> Result<UIElement> {
    if locator.backend != LocatorBackend::Uia {
        return Err(AutomationError::StaleElement);
    }
    fn stale<E>(_: E) -> AutomationError {
        AutomationError::StaleElement
    }
    let condition = automation.create_true_condition().map_err(stale)?;
    let root = automation.get_root_element().map_err(stale)?;
    let windows: Vec<UiaNode> = root
        .find_all(TreeScope::Children, &condition)
        .map_err(stale)?
        .into_iter()
        .filter(|window| window.get_process_id().ok() == Some(locator.app.pid))
        .map(|window| UiaNode::new(window, condition.clone()))
        .collect();
    let window = resolve_action_window(windows, &locator.window).map_err(stale)?;
    resolve_action_path(window, &locator.path)
        .map(|node| node.element)
        .map_err(stale)
}

#[cfg(test)]
mod tests {
    //! Against the live desktop root, which every Windows session has: the
    //! recipe rules themselves are covered by `shared::element_locator`'s fake
    //! tree, so these pin only the UIA glue around them.

    use super::*;

    fn automation() -> UIAutomation {
        UIAutomation::new().expect("UI Automation is available in a Windows session")
    }

    #[test]
    fn a_window_locator_names_the_process_and_the_window_and_has_no_path() {
        let automation = automation();
        let root = automation.get_root_element().unwrap();
        let locator = window_locator(&root, 42, Some("notepad.exe"));
        assert_eq!(locator.backend, LocatorBackend::Uia);
        assert_eq!(locator.app.pid, 42);
        assert_eq!(locator.app.process_name.as_deref(), Some("notepad.exe"));
        assert_eq!(locator.app.bundle_id, None);
        assert_eq!(locator.window.title, name(&root));
        assert!(locator.path.is_empty());
    }

    #[test]
    fn an_element_that_is_its_own_window_gets_the_window_locator() {
        let automation = automation();
        let root = automation.get_root_element().unwrap();
        assert_eq!(
            locator_for_element_in_window(&automation, &root, &root, 7, None),
            Some(window_locator(&root, 7, None))
        );
    }

    #[test]
    fn a_locator_another_backend_minted_is_stale_here() {
        let automation = automation();
        let ax = ElementLocator::new(
            LocatorBackend::Macos,
            AppIdentity {
                pid: 7,
                bundle_id: Some("com.apple.TextEdit".into()),
                process_name: None,
            },
        );
        assert!(matches!(
            resolve_locator(&automation, &ax),
            Err(AutomationError::StaleElement)
        ));
    }

    #[test]
    fn a_process_with_no_top_level_window_resolves_to_nothing() {
        let automation = automation();
        let locator = ElementLocator::new(
            LocatorBackend::Uia,
            AppIdentity {
                pid: u32::MAX,
                bundle_id: None,
                process_name: Some("gone.exe".into()),
            },
        );
        assert!(matches!(
            resolve_locator(&automation, &locator),
            Err(AutomationError::StaleElement)
        ));
    }
}
