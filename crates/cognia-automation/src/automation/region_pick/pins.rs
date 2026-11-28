//! Desktop element references the user pinned in chat, found again for the
//! agent.
//!
//! A reference ([`super::reference::DesktopElementReference`]) carries a
//! locator and a fingerprint, never a live handle and never any authority.
//! When the agent reads an application's state (`get_app_state`) during a turn
//! whose conversation carries pinned references, each one is re-resolved here
//! and matched to the node of the fresh tree that is the same control. The
//! tree marks that node `pinned` and the revision lists every reference's
//! status. The agent then acts on the node through the ordinary action path,
//! with the same consent, policy and audit as any other node: a pin only says
//! which node the user meant (plan D9–D11).

use serde::{Deserialize, Serialize};

use crate::automation::types::{ElementInfo, Rect};

/// How many references one read resolves. Each is a live accessibility
/// round-trip on the automation worker; a conversation that pinned more than
/// this has its newest ones honoured.
pub const MAX_PINNED_ELEMENTS: usize = 8;

/// Desktop units a live bound may differ from the tree's and still be the
/// same control. Both are read moments apart from the same element; only
/// rounding separates them.
const BOUNDS_TOLERANCE: i32 = 1;

/// A pinned reference as the frontend sends it with `get_app_state`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinnedElementRequest {
    /// The reference's id in the conversation, echoed back in the status so
    /// the agent can tie a node to the chip the user sees.
    pub reference_id: String,
    pub locator: String,
    pub fingerprint: String,
    /// What the chip says ("Send button in Mail"). Shown to the agent; never
    /// used to find anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The pinned control as it is now, read through its locator with the same
/// identity rules the picker used when it minted the fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivePin {
    pub pid: u32,
    pub fingerprint: String,
    pub role: Option<String>,
    pub subrole: Option<String>,
    pub identifier: Option<String>,
    pub bounds: Option<Rect>,
}

/// Why a reference could not be read live.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinLookupFailure {
    /// The locator no longer picks out exactly one control.
    NotFound,
    /// Minted by another platform's backend, or not a locator at all.
    Unsupported,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PinStatus {
    /// The node at `node_index` is the pinned control.
    Pinned,
    /// The locator still finds a control, but not the one the user pinned
    /// (its role, identifier or name changed). Nothing is marked.
    Changed,
    /// The locator no longer finds exactly one control.
    NotFound,
    /// The control exists but is not among this tree's nodes: it belongs to
    /// another application or window, or lies past the node budget.
    NotInTree,
    /// The reference cannot be resolved on this platform.
    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinnedElementStatus {
    pub reference_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: PinStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_index: Option<usize>,
}

/// Read one reference live, with this platform's accessibility API. Must run
/// on a thread that may block on other applications (the automation worker).
pub fn describe(locator: &str) -> Result<LivePin, PinLookupFailure> {
    super::platform::describe_pin(locator)
}

/// One request and what its live lookup returned.
pub type ResolvedPin = (PinnedElementRequest, Result<LivePin, PinLookupFailure>);

/// Look every request up once. Duplicate reference ids collapse to the last
/// occurrence, and only the newest [`MAX_PINNED_ELEMENTS`] are read.
pub fn resolve_pins(
    requests: &[PinnedElementRequest],
    mut describe: impl FnMut(&str) -> Result<LivePin, PinLookupFailure>,
) -> Vec<ResolvedPin> {
    let mut unique: Vec<&PinnedElementRequest> = Vec::new();
    for request in requests.iter().rev() {
        if unique.len() == MAX_PINNED_ELEMENTS {
            break;
        }
        if !unique
            .iter()
            .any(|seen| seen.reference_id == request.reference_id)
        {
            unique.push(request);
        }
    }
    unique.reverse();
    unique
        .into_iter()
        .map(|request| (request.clone(), describe(&request.locator)))
        .collect()
}

fn normalized(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn bounds_match(live: Rect, node: Rect) -> bool {
    (live.x - node.x).abs() <= BOUNDS_TOLERANCE
        && (live.y - node.y).abs() <= BOUNDS_TOLERANCE
        && (live.width - node.width).abs() <= BOUNDS_TOLERANCE
        && (live.height - node.height).abs() <= BOUNDS_TOLERANCE
}

/// Is `element` the control `live` describes? Shape (role, subrole,
/// identifier — `control_type`, `class_name`, `automation_id` in the tree's
/// vocabulary) plus where it is. Names are left out: a tree node's name may
/// be projected from a field's value, a pin's never is.
fn same_control(live: &LivePin, element: &ElementInfo) -> bool {
    let Some(live_bounds) = live.bounds else {
        return false;
    };
    let Some(node_bounds) = element.bounding_rect else {
        return false;
    };
    element.process_id.is_none_or(|pid| pid == live.pid)
        && normalized(element.control_type.as_deref()) == normalized(live.role.as_deref())
        && normalized(element.class_name.as_deref()) == normalized(live.subrole.as_deref())
        && normalized(element.automation_id.as_deref()) == normalized(live.identifier.as_deref())
        && bounds_match(live_bounds, node_bounds)
}

/// Match each resolved reference against a tree's nodes. `nodes` pairs each
/// node's index in the projected tree with its element; `app_pid` is the
/// application the tree belongs to. A reference that matches several nodes
/// is not marked: pointing the agent at the wrong one of two identical
/// controls is worse than pointing at neither.
pub fn match_pins<'a>(
    resolved: Vec<ResolvedPin>,
    app_pid: u32,
    nodes: impl Iterator<Item = (usize, &'a ElementInfo)> + Clone,
) -> Vec<PinnedElementStatus> {
    resolved
        .into_iter()
        .map(|(request, lookup)| {
            let (status, node_index) = match lookup {
                Err(PinLookupFailure::NotFound) => (PinStatus::NotFound, None),
                Err(PinLookupFailure::Unsupported) => (PinStatus::Unsupported, None),
                Ok(live) if live.fingerprint != request.fingerprint => (PinStatus::Changed, None),
                Ok(live) if live.pid != app_pid => (PinStatus::NotInTree, None),
                Ok(live) => {
                    let mut matches = nodes
                        .clone()
                        .filter(|(_, element)| same_control(&live, element))
                        .map(|(index, _)| index);
                    match (matches.next(), matches.next()) {
                        (Some(index), None) => (PinStatus::Pinned, Some(index)),
                        _ => (PinStatus::NotInTree, None),
                    }
                }
            };
            PinnedElementStatus {
                reference_id: request.reference_id,
                label: request.label,
                status,
                node_index,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::ElementRef;

    fn request(id: &str, fingerprint: &str) -> PinnedElementRequest {
        PinnedElementRequest {
            reference_id: id.into(),
            locator: format!("ael1:{id}"),
            fingerprint: fingerprint.into(),
            label: Some(format!("{id} label")),
        }
    }

    fn rect(x: i32, y: i32) -> Rect {
        Rect {
            x,
            y,
            width: 80,
            height: 24,
        }
    }

    fn live(fingerprint: &str, bounds: Rect) -> LivePin {
        LivePin {
            pid: 7,
            fingerprint: fingerprint.into(),
            role: Some("AXButton".into()),
            subrole: None,
            identifier: Some("send".into()),
            bounds: Some(bounds),
        }
    }

    fn element(role: &str, identifier: Option<&str>, bounds: Rect) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef(String::new()),
            name: Some("Send".into()),
            automation_id: identifier.map(str::to_string),
            control_type: Some(role.into()),
            class_name: Some(String::new()),
            bounding_rect: Some(bounds),
            is_enabled: true,
            is_focused: false,
            process_id: Some(7),
            process_name: None,
            window_title: None,
            children: None,
        }
    }

    #[test]
    fn resolve_keeps_the_newest_unique_references() {
        let mut requests: Vec<_> = (0..12).map(|i| request(&format!("r{i}"), "f")).collect();
        requests.push(request("r11", "f2"));
        let mut asked = Vec::new();
        let resolved = resolve_pins(&requests, |locator| {
            asked.push(locator.to_string());
            Err(PinLookupFailure::NotFound)
        });
        assert_eq!(resolved.len(), MAX_PINNED_ELEMENTS);
        // r11 appears twice; the later one (fingerprint f2) wins, once.
        assert_eq!(resolved.last().unwrap().0.fingerprint, "f2");
        assert_eq!(resolved.first().unwrap().0.reference_id, "r4");
        assert_eq!(asked.len(), MAX_PINNED_ELEMENTS);
    }

    #[test]
    fn a_unique_same_control_is_pinned() {
        let nodes = [
            element("AXWindow", None, rect(0, 0)),
            element("AXButton", Some("send"), rect(100, 41)),
            element("AXButton", Some("cancel"), rect(200, 40)),
        ];
        let statuses = match_pins(
            vec![(request("a", "f"), Ok(live("f", rect(100, 40))))],
            7,
            nodes.iter().enumerate(),
        );
        assert_eq!(statuses[0].status, PinStatus::Pinned);
        assert_eq!(statuses[0].node_index, Some(1));
        assert_eq!(statuses[0].label.as_deref(), Some("a label"));
    }

    #[test]
    fn a_changed_fingerprint_is_reported_not_pinned() {
        let nodes = [element("AXButton", Some("send"), rect(100, 40))];
        let statuses = match_pins(
            vec![(request("a", "old"), Ok(live("new", rect(100, 40))))],
            7,
            nodes.iter().enumerate(),
        );
        assert_eq!(statuses[0].status, PinStatus::Changed);
        assert_eq!(statuses[0].node_index, None);
    }

    #[test]
    fn other_apps_moved_controls_and_twins_are_not_in_the_tree() {
        let nodes = [element("AXButton", Some("send"), rect(100, 40))];
        let other_app = match_pins(
            vec![(request("a", "f"), Ok(live("f", rect(100, 40))))],
            8,
            nodes.iter().enumerate(),
        );
        assert_eq!(other_app[0].status, PinStatus::NotInTree);

        let moved = match_pins(
            vec![(request("a", "f"), Ok(live("f", rect(300, 40))))],
            7,
            nodes.iter().enumerate(),
        );
        assert_eq!(moved[0].status, PinStatus::NotInTree);

        let twins = [
            element("AXButton", Some("send"), rect(100, 40)),
            element("AXButton", Some("send"), rect(100, 40)),
        ];
        let ambiguous = match_pins(
            vec![(request("a", "f"), Ok(live("f", rect(100, 40))))],
            7,
            twins.iter().enumerate(),
        );
        assert_eq!(ambiguous[0].status, PinStatus::NotInTree);
    }

    #[test]
    fn lookup_failures_map_to_statuses() {
        let statuses = match_pins(
            vec![
                (request("a", "f"), Err(PinLookupFailure::NotFound)),
                (request("b", "f"), Err(PinLookupFailure::Unsupported)),
            ],
            7,
            std::iter::empty(),
        );
        assert_eq!(statuses[0].status, PinStatus::NotFound);
        assert_eq!(statuses[1].status, PinStatus::Unsupported);
    }

    #[test]
    fn statuses_serialize_camel_case() {
        let status = PinnedElementStatus {
            reference_id: "a".into(),
            label: None,
            status: PinStatus::NotInTree,
            node_index: None,
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({"referenceId": "a", "status": "notInTree"})
        );
    }
}
