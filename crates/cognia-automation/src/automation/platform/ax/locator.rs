//! macOS glue between live `AXUIElement`s and the platform-agnostic
//! {@link crate::automation::platform::shared::element_locator} recipe.
//!
//! The FFI lives here; the matching logic — including every ambiguity and
//! drift rule — lives in the shared module where it is unit-tested against a
//! fake tree. This file stays deliberately thin.
//!
//! Two directions:
//!
//!   - **capture** ({@link locator_for_element}) walks *up* from an element to
//!     the window root via `AXParent`, recording one {@link AncestryStep} per
//!     hop, then reverses the path. Walking up is what lets `find`,
//!     `pick_at_point` and `get_focus` hand back a real, re-resolvable ref
//!     instead of the old `macos|role=…|title=…` observability string.
//!   - **resolve** ({@link resolve_locator}) finds the application, picks the
//!     window, and replays the path.
//!
//! Both are bounded: `MAX_ANCESTRY_DEPTH` caps the upward walk so a cyclic or
//! pathological `AXParent` chain cannot hang the worker thread.

use crate::automation::platform::shared::element_locator::{
    AncestryStep, AppIdentity, ElementLocator, LocatorBackend, LocatorNode, ResolveFailure,
    WindowIdentity, describe_step, resolve_action_path, resolve_action_window,
};
use crate::automation::types::{AutomationError, Result};

use super::raw::{self, AxElement};

/// Cap on the upward `AXParent` walk. Real UI hierarchies are well under 30
/// deep; anything beyond this is a broken or cyclic tree, and we refuse rather
/// than spin.
const MAX_ANCESTRY_DEPTH: usize = 64;

/// Newtype so `LocatorNode` (a shared trait) is implemented over the AX
/// element here, and so the FFI-flavoured accessors stay off the shared trait.
#[derive(Clone)]
pub struct AxNode(pub AxElement);

impl LocatorNode for AxNode {
    fn identifier(&self) -> Option<String> {
        self.0.identifier()
    }
    fn role(&self) -> Option<String> {
        self.0.role()
    }
    fn subrole(&self) -> Option<String> {
        self.0.subrole()
    }
    fn name(&self) -> Option<String> {
        // Title first, then description — the same order `ax_element_to_info`
        // projects a display name in, so a recipe's `name` and the inspector's
        // `name` agree. `AXValue` is deliberately NOT consulted: a text field's
        // value changes as the user types, which would rot the recipe.
        self.0.title().or_else(|| self.0.description())
    }
    fn children(&self) -> Vec<Self> {
        raw::read_children_page(&self.0, usize::MAX)
            .nodes
            .into_iter()
            .map(AxNode)
            .collect()
    }
}

/// Build a re-resolvable locator for `element`, rooted at the window that
/// contains it.
///
/// Returns `None` when the element cannot be tied back to a window within the
/// depth bound — better to hand back no locator than one that will resolve to
/// the wrong node.
pub fn locator_for_element(
    element: &AxElement,
    pid: u32,
    process_name: Option<&str>,
) -> Option<ElementLocator> {
    let window = raw::window_of(element)
        .unwrap_or_else(|| raw::resolve_window_root(&AxElement::application(pid)));
    locator_for_element_in_window(element, &window, pid, process_name)
}

/// Build a re-resolvable locator for `element` rooted at `window` — the
/// window the element actually belongs to, which need not be the app's
/// focused window. The region picker pins controls in whatever window the
/// user pointed at, including background windows of an inactive app, so the
/// focused-window root `locator_for_element` walks to would never be reached.
pub fn locator_for_element_in_window(
    element: &AxElement,
    window: &AxElement,
    pid: u32,
    process_name: Option<&str>,
) -> Option<ElementLocator> {
    let mut reversed: Vec<AncestryStep> = Vec::new();
    let mut current = element.clone();
    let mut reached_root = raw::same_element(&current, window);

    for _ in 0..MAX_ANCESTRY_DEPTH {
        if reached_root {
            break;
        }
        let Some(parent) = raw::parent(&current) else {
            break;
        };
        let parent_node = AxNode(parent.clone());
        let index = parent_node
            .children()
            .iter()
            .position(|child| raw::same_element(&child.0, &current))?;
        reversed.push(describe_step(&parent_node, index)?);
        current = parent;
        if raw::same_element(&current, window) {
            reached_root = true;
        }
    }
    if !reached_root {
        return None;
    }
    reversed.reverse();
    let mut locator = window_locator(window, pid, process_name);
    locator.path = reversed;
    Some(locator)
}

/// A locator for `window` itself (an empty path).
pub fn window_locator(window: &AxElement, pid: u32, process_name: Option<&str>) -> ElementLocator {
    let mut locator = ElementLocator::new(
        LocatorBackend::Macos,
        AppIdentity {
            pid,
            bundle_id: super::bundle_id_of(pid),
            process_name: process_name.map(str::to_owned),
        },
    );
    locator.window = WindowIdentity {
        title: AxNode(window.clone()).name(),
        ordinal: None,
    };
    locator
}

/// Build a locator for the window root itself — the ref `get_focus` hands back
/// when it has no more specific element.
pub fn locator_for_window_root(pid: u32, process_name: Option<&str>) -> ElementLocator {
    let window = raw::resolve_window_root(&AxElement::application(pid));
    window_locator(&window, pid, process_name)
}

/// `recipe` in the process that runs its application now.
pub fn in_current_process(recipe: ElementLocator) -> Option<ElementLocator> {
    let running: Vec<_> = super::running_application_index()
        .into_values()
        .map(|app| AppIdentity {
            pid: app.process_id,
            bundle_id: app.bundle_id,
            // The localized name is not the name a recipe was written with.
            process_name: None,
        })
        .collect();
    recipe.in_current_process(&running)
}

/// `recipe` for something that happened in `pid`, if that process runs its
/// application. Most events belong to others, so listing every application
/// comes last.
pub fn in_process(recipe: &ElementLocator, pid: u32) -> Option<ElementLocator> {
    if recipe.app.pid == pid {
        return Some(recipe.clone());
    }
    recipe.app.bundle_id.as_ref()?;
    if recipe.app.bundle_id != super::bundle_id_of(pid) {
        return None;
    }
    in_current_process(recipe.clone()).filter(|recipe| recipe.app.pid == pid)
}

/// Replay a locator against the live tree.
///
/// Every failure mode collapses to `StaleElement`, which is the contract the
/// caller already handles: the ref no longer identifies exactly one node.
/// Ambiguity is a refusal, not a coin flip — acting on an arbitrary one of two
/// matching siblings would click the wrong control.
pub fn resolve_locator(locator: &ElementLocator) -> Result<AxElement> {
    if locator.backend != LocatorBackend::Macos {
        return Err(AutomationError::StaleElement);
    }
    let app = AxElement::application(locator.app.pid);
    raw::set_messaging_timeout(&app, 0.25);
    // A dead pid yields an application element whose window resolution falls
    // back to the app element itself with no children, so the path walk below
    // fails with NotFound → StaleElement. No separate liveness probe needed.
    let window_root = resolve_action_window(
        app.windows()
            .unwrap_or_default()
            .into_iter()
            .map(AxNode)
            .collect(),
        &locator.window,
    )
    .map_err(|_| AutomationError::StaleElement)?;

    match resolve_action_path(window_root, &locator.path) {
        Ok(node) => Ok(node.0),
        Err(ResolveFailure::NotFound) | Err(ResolveFailure::Ambiguous) => {
            Err(AutomationError::StaleElement)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_hears_its_application_after_a_restart_and_no_other_one() {
        let apps = super::super::running_application_index();
        let named = |app: &&crate::automation::session::ResolvedApplication| {
            let same = |other: &&crate::automation::session::ResolvedApplication| {
                other.bundle_id == app.bundle_id
            };
            app.bundle_id.is_some() && apps.values().filter(same).count() == 1
        };
        // A session without a desktop lists no application.
        let Some(app) = apps.values().find(named) else {
            return;
        };
        let recipe = |bundle_id: Option<String>| {
            ElementLocator::new(
                LocatorBackend::Macos,
                AppIdentity {
                    pid: 999_999,
                    bundle_id,
                    process_name: None,
                },
            )
        };
        let heard = |recipe: &ElementLocator, pid| in_process(recipe, pid).map(|r| r.app.pid);

        let stored = recipe(app.bundle_id.clone());
        assert_eq!(heard(&stored, app.process_id), Some(app.process_id));
        assert_eq!(heard(&stored, std::process::id()), None);
        assert_eq!(heard(&recipe(None), app.process_id), None);
        assert_eq!(heard(&recipe(None), 999_999), Some(999_999));
    }
}
