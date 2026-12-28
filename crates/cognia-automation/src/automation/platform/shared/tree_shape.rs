//! Platform-agnostic tree-shaping helpers for the accessibility backends
//! (ADR-0020 cross-platform bounded subset).
//!
//! The macOS (AX) and Linux (AT-SPI) backends own different native element
//! handles, but the *logic* — how deep to walk, how many nodes to keep, how to
//! match a `Locator`, where the coordinate-click point of an element is — is
//! identical across them. Factoring it here keeps the native modules thin (just
//! the FFI to read a node's fields + children) and, crucially, keeps the logic
//! unit-tested on **every** host, including the Windows dev box where the AX /
//! AT-SPI backends don't even compile. The session snapshot path also uses
//! these helpers on every platform.

use crate::automation::types::{ElementInfo, Locator, Point, Rect};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

/// Bounds for a budget-capped tree walk. The native backends don't expose the
/// full (potentially huge) accessibility tree — they walk the frontmost
/// window's subtree under node, byte, and time caps so a snapshot stays
/// bounded. Depth is unlimited unless the caller explicitly narrows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TreeBudget {
    /// Maximum depth, counting the root as depth 0. `1` = root only.
    pub max_depth: u32,
    /// Maximum total nodes materialized across the whole walk.
    pub max_nodes: usize,
    /// Maximum approximate serialized bytes read into the tree.
    pub max_bytes: usize,
    /// Hard wall-clock deadline for one traversal.
    pub max_duration: Duration,
}

impl TreeBudget {
    pub const DEFAULT: TreeBudget = TreeBudget {
        max_depth: u32::MAX,
        max_nodes: 25_000,
        max_bytes: 8 * 1024 * 1024,
        max_duration: Duration::from_secs(10),
    };

    /// Resolve from a caller-supplied `max_depth` (e.g. `TreeOpts.max_depth`),
    /// clamped to at least one level. The node, byte, and time budgets remain
    /// authoritative even when no depth bound is supplied.
    pub fn from_opts(max_depth: Option<u32>) -> Self {
        TreeBudget {
            max_depth: max_depth.unwrap_or(Self::DEFAULT.max_depth).max(1),
            ..Self::DEFAULT
        }
    }
}

/// Why a walk ended before it had seen the whole subtree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TreeCut {
    /// The caller asked for this depth and there is more below it.
    DepthLimit,
    NodeBudget,
    ByteBudget,
    TimeBudget,
    /// An application did not answer when asked for some children.
    ReadFailed,
    /// The agent-desktop engine says that its observation is partial.
    AgentDesktopPartial,
}

impl TreeCut {
    /// The name callers see, the same as in serialized form.
    pub fn name(self) -> &'static str {
        match self {
            Self::DepthLimit => "depthLimit",
            Self::NodeBudget => "nodeBudget",
            Self::ByteBudget => "byteBudget",
            Self::TimeBudget => "timeBudget",
            Self::ReadFailed => "readFailed",
            Self::AgentDesktopPartial => "agentDesktopPartial",
        }
    }
}

/// What one read of an application's tree brought back.
#[derive(Debug, Clone, Default)]
pub struct CollectedTree {
    pub roots: Vec<ElementInfo>,
    /// `None` only when every node below `roots` was read.
    pub cut: Option<TreeCut>,
}

impl CollectedTree {
    pub fn complete(roots: Vec<ElementInfo>) -> Self {
        Self { roots, cut: None }
    }
}

/// The children one node reported, up to the number asked for.
pub struct ChildPage<N> {
    pub nodes: Vec<N>,
    /// The node has children this page leaves out.
    pub more: bool,
    /// The node could not be asked, which is not the same as having none.
    pub failed: bool,
}

impl<N> ChildPage<N> {
    pub fn failed() -> Self {
        Self {
            nodes: Vec::new(),
            more: false,
            failed: true,
        }
    }

    /// The first `limit` of a list that is known in full.
    pub fn first(mut nodes: Vec<N>, limit: usize) -> Self {
        let more = nodes.len() > limit;
        nodes.truncate(limit);
        Self {
            nodes,
            more,
            failed: false,
        }
    }
}

/// The subset of an element's fields a `Locator` can match against. Each
/// backend fills this from its native node; the matching logic stays here.
#[derive(Debug, Default, Clone)]
pub struct MatchFields<'a> {
    pub name: Option<&'a str>,
    pub automation_id: Option<&'a str>,
    pub control_type: Option<&'a str>,
    pub class_name: Option<&'a str>,
    pub process_id: Option<u32>,
    pub process_name: Option<&'a str>,
    pub window_title: Option<&'a str>,
}

fn ci_eq(have: Option<&str>, want: &str) -> bool {
    have.is_some_and(|s| s.trim().eq_ignore_ascii_case(want.trim()))
}

fn ci_contains(have: Option<&str>, want: &str) -> bool {
    have.is_some_and(|s| s.to_lowercase().contains(&want.to_lowercase()))
}

/// Whether `fields` satisfy every constraint set on `locator`. A locator with
/// all-`None` fields matches everything. `name` / `automation_id` /
/// `control_type` / `class_name` / `process_name` are case-insensitive exact
/// (trimmed); `name_contains` / `window_title_contains` are case-insensitive
/// substrings. Where the search starts and how deep it goes are not properties
/// of one element, so `from` and `depth` are the caller's to apply.
pub fn matches_locator(fields: &MatchFields, locator: &Locator) -> bool {
    if let Some(name) = locator.name.as_deref() {
        if !ci_eq(fields.name, name) {
            return false;
        }
    }
    if let Some(sub) = locator.name_contains.as_deref() {
        if !ci_contains(fields.name, sub) {
            return false;
        }
    }
    if let Some(id) = locator.automation_id.as_deref() {
        if !ci_eq(fields.automation_id, id) {
            return false;
        }
    }
    if let Some(ct) = locator.control_type.as_deref() {
        if !ci_eq(fields.control_type, ct) {
            return false;
        }
    }
    if let Some(cn) = locator.class_name.as_deref() {
        if !ci_eq(fields.class_name, cn) {
            return false;
        }
    }
    if locator.process_id.is_some() && fields.process_id != locator.process_id {
        return false;
    }
    if let Some(proc) = locator.process_name.as_deref() {
        if !ci_eq(fields.process_name, proc) {
            return false;
        }
    }
    if let Some(title) = locator.window_title_contains.as_deref() {
        if !ci_contains(fields.window_title, title) {
            return false;
        }
    }
    true
}

/// Borrow an `ElementInfo`'s matchable fields.
pub fn fields_of(info: &ElementInfo) -> MatchFields<'_> {
    MatchFields {
        name: info.name.as_deref(),
        automation_id: info.automation_id.as_deref(),
        control_type: info.control_type.as_deref(),
        class_name: info.class_name.as_deref(),
        process_id: info.process_id,
        process_name: info.process_name.as_deref(),
        window_title: info.window_title.as_deref(),
    }
}

/// Where the pointer goes for an element: the center of its bounding rect.
pub fn rect_center(rect: Rect) -> Point {
    Point {
        x: rect.x.saturating_add(rect.width / 2),
        y: rect.y.saturating_add(rect.height / 2),
    }
}

/// Walk a native element tree into a bounded `ElementInfo`, depth-first.
///
/// `to_info` reads a node's flat fields (without children); `children` lists a
/// node's child handles, at most as many as it is asked for. Generic over the
/// native handle `N` so it's exercised against a fake tree on the Windows dev
/// host while the real backends pass `AXUIElement` / UIA elements.
///
/// The result says when nodes were left out. A node at the edge of the walk is
/// asked for one child, because a leaf there and a subtree there look the same
/// in the returned tree.
pub fn walk_tree<N: Clone>(
    root: &N,
    budget: TreeBudget,
    to_info: &impl Fn(&N) -> ElementInfo,
    children: &impl Fn(&N, usize) -> ChildPage<N>,
) -> CollectedTree {
    struct ArenaNode {
        info: Option<ElementInfo>,
        child_indices: Vec<usize>,
    }

    let mut bytes = 0usize;
    let deadline = Instant::now() + budget.max_duration;
    let mut arena: Vec<ArenaNode> = Vec::new();
    let mut stack = vec![(root.clone(), 0u32, None::<usize>)];
    let mut cut = None::<TreeCut>;
    // A caller that asked for a depth expects that edge. Anything that was lost
    // is the more important thing to report.
    let note = |cut: &mut Option<TreeCut>, reason: TreeCut| {
        if cut.is_none() || (*cut == Some(TreeCut::DepthLimit) && reason != TreeCut::DepthLimit) {
            *cut = Some(reason);
        }
    };
    let spent = |nodes: usize, bytes: usize| {
        if nodes >= budget.max_nodes {
            Some(TreeCut::NodeBudget)
        } else if bytes >= budget.max_bytes {
            Some(TreeCut::ByteBudget)
        } else if Instant::now() >= deadline {
            Some(TreeCut::TimeBudget)
        } else {
            None
        }
    };

    while let Some((node, depth, parent_index)) = stack.pop() {
        if !arena.is_empty() {
            if let Some(reason) = spent(arena.len(), bytes) {
                note(&mut cut, reason);
                break;
            }
        }

        let mut info = to_info(&node);
        info.children = None;
        bytes = bytes.saturating_add(
            serde_json::to_vec(&info)
                .map(|encoded| encoded.len())
                .unwrap_or_default(),
        );
        let index = arena.len();
        arena.push(ArenaNode {
            info: Some(info),
            child_indices: Vec::new(),
        });
        if let Some(parent_index) = parent_index {
            arena[parent_index].child_indices.push(index);
        }

        let edge = match spent(arena.len(), bytes) {
            // Asking again would spend time that is already gone.
            Some(TreeCut::TimeBudget) => {
                note(&mut cut, TreeCut::TimeBudget);
                continue;
            }
            Some(reason) => Some(reason),
            None if depth.saturating_add(1) >= budget.max_depth => Some(TreeCut::DepthLimit),
            None => None,
        };
        if let Some(reason) = edge {
            if cut.is_none() || (cut == Some(TreeCut::DepthLimit) && reason != TreeCut::DepthLimit)
            {
                let page = children(&node, 1);
                if page.failed {
                    note(&mut cut, TreeCut::ReadFailed);
                } else if page.more || !page.nodes.is_empty() {
                    note(&mut cut, reason);
                }
            }
            continue;
        }

        let page = children(&node, budget.max_nodes - arena.len());
        if page.failed {
            note(&mut cut, TreeCut::ReadFailed);
        } else if page.more {
            note(&mut cut, TreeCut::NodeBudget);
        }
        for child in page.nodes.into_iter().rev() {
            stack.push((child, depth.saturating_add(1), Some(index)));
        }
    }

    for index in (0..arena.len()).rev() {
        let child_indices = std::mem::take(&mut arena[index].child_indices);
        let materialized_children = child_indices
            .into_iter()
            .filter_map(|child_index| arena[child_index].info.take())
            .collect::<Vec<_>>();
        if !materialized_children.is_empty() {
            arena[index]
                .info
                .as_mut()
                .expect("arena node must exist until its parent consumes it")
                .children = Some(materialized_children);
        }
    }

    CollectedTree {
        roots: arena
            .first_mut()
            .and_then(|node| node.info.take())
            .into_iter()
            .collect(),
        cut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::ElementRef;

    fn info(name: &str, ct: &str) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef(format!("ref:{name}")),
            name: Some(name.to_string()),
            automation_id: None,
            control_type: Some(ct.to_string()),
            class_name: None,
            bounding_rect: None,
            is_enabled: true,
            is_focused: false,
            process_id: None,
            process_name: Some("App".to_string()),
            window_title: Some("Main Window".to_string()),
            children: None,
        }
    }

    #[test]
    fn empty_locator_matches_anything() {
        assert!(matches_locator(
            &fields_of(&info("Save", "button")),
            &Locator::default()
        ));
    }

    #[test]
    fn matches_exact_and_substring_case_insensitively() {
        let i = info("Save As…", "Button");
        let exact = Locator {
            name: Some("save as…".into()),
            ..Default::default()
        };
        assert!(matches_locator(&fields_of(&i), &exact));
        let sub = Locator {
            name_contains: Some("AS".into()),
            control_type: Some("button".into()),
            ..Default::default()
        };
        assert!(matches_locator(&fields_of(&i), &sub));
    }

    #[test]
    fn anded_constraints_reject_a_partial_match() {
        let i = info("Save", "button");
        let l = Locator {
            name: Some("Save".into()),
            automation_id: Some("save-btn".into()), // node has no automation_id
            ..Default::default()
        };
        assert!(!matches_locator(&fields_of(&i), &l));
    }

    #[test]
    fn window_title_contains_matches_against_window_title_field() {
        let i = info("x", "y");
        let l = Locator {
            window_title_contains: Some("main".into()),
            ..Default::default()
        };
        assert!(matches_locator(&fields_of(&i), &l));
    }

    #[test]
    fn rect_center_is_the_midpoint() {
        let c = rect_center(Rect {
            x: 100,
            y: 200,
            width: 40,
            height: 20,
        });
        assert_eq!(c, Point { x: 120, y: 210 });
    }

    #[test]
    fn budget_clamps_caller_depth() {
        assert_eq!(TreeBudget::from_opts(Some(3)).max_depth, 3);
        assert_eq!(TreeBudget::from_opts(Some(0)).max_depth, 1); // clamped up
        assert_eq!(TreeBudget::from_opts(Some(9999)).max_depth, 9999);
        assert_eq!(TreeBudget::from_opts(None).max_depth, u32::MAX);
    }

    // A toy native node for exercising walk_tree without an OS accessibility API.
    #[derive(Clone)]
    struct Node {
        name: String,
        kids: Vec<Node>,
    }
    fn node(name: &str, kids: Vec<Node>) -> Node {
        Node {
            name: name.to_string(),
            kids,
        }
    }
    fn node_info(n: &Node) -> ElementInfo {
        info(&n.name, "group")
    }
    fn node_children(n: &Node, limit: usize) -> ChildPage<Node> {
        if n.name.starts_with("silent") {
            return ChildPage::failed();
        }
        ChildPage::first(n.kids.clone(), limit)
    }
    fn walk(root: &Node, max_depth: u32, max_nodes: usize) -> CollectedTree {
        let budget = TreeBudget {
            max_depth,
            max_nodes,
            ..TreeBudget::DEFAULT
        };
        walk_tree(root, budget, &node_info, &node_children)
    }

    #[test]
    fn a_depth_edge_with_more_below_it_differs_from_a_leaf() {
        let root = node("root", vec![node("a", vec![node("a1", vec![])])]);
        let limited = walk(&root, 2, 100);
        let child = &limited.roots[0].children.as_ref().unwrap()[0];
        assert_eq!(child.name.as_deref(), Some("a"));
        assert!(child.children.is_none());
        assert_eq!(limited.cut, Some(TreeCut::DepthLimit));

        // The same depth over a tree that really ends there.
        assert_eq!(walk(&root, 3, 100).cut, None);
        assert_eq!(walk(&node("leaf", vec![]), 1, 100).cut, None);
    }

    #[test]
    fn a_node_budget_is_reported_only_when_something_was_left_out() {
        let root = node(
            "root",
            vec![node("a", vec![]), node("b", vec![]), node("c", vec![])],
        );
        let limited = walk(&root, 10, 2);
        assert_eq!(limited.roots[0].children.as_ref().unwrap().len(), 1);
        assert_eq!(limited.cut, Some(TreeCut::NodeBudget));
        assert_eq!(walk(&root, 10, 4).cut, None);

        // The last node that fits can still have children of its own.
        let deep = node("root", vec![node("a", vec![node("a1", vec![])])]);
        assert_eq!(walk(&deep, 10, 2).cut, Some(TreeCut::NodeBudget));
    }

    #[test]
    fn an_application_that_does_not_answer_is_not_an_empty_one() {
        let root = node("root", vec![node("silent", vec![]), node("b", vec![])]);
        let read = walk(&root, 10, 100);
        assert_eq!(read.roots[0].children.as_ref().unwrap().len(), 2);
        assert_eq!(read.cut, Some(TreeCut::ReadFailed));

        // A loss is reported even when the depth limit was met first.
        let mixed = node(
            "root",
            vec![
                node("a", vec![node("a1", vec![node("a2", vec![])])]),
                node("b", vec![node("silent", vec![])]),
            ],
        );
        assert_eq!(walk(&mixed, 3, 100).cut, Some(TreeCut::DepthLimit));
        let lost = node(
            "root",
            vec![node("a", vec![node("a1", vec![])]), node("silent", vec![])],
        );
        assert_eq!(walk(&lost, 2, 100).cut, Some(TreeCut::DepthLimit));
        assert_eq!(walk(&lost, 3, 100).cut, Some(TreeCut::ReadFailed));
    }

    #[test]
    fn byte_and_time_budgets_name_themselves() {
        let root = node("root", vec![node("a", vec![node("a1", vec![])])]);
        for (budget, cut) in [
            (
                TreeBudget {
                    max_bytes: 1,
                    ..TreeBudget::DEFAULT
                },
                TreeCut::ByteBudget,
            ),
            (
                TreeBudget {
                    max_duration: Duration::ZERO,
                    ..TreeBudget::DEFAULT
                },
                TreeCut::TimeBudget,
            ),
        ] {
            let read = walk_tree(&root, budget, &node_info, &node_children);
            assert_eq!(read.roots.len(), 1, "the root is always read");
            assert_eq!(read.cut, Some(cut));
        }
    }

    #[test]
    fn a_process_constraint_is_never_ignored() {
        let mut i = info("Save", "button");
        let wants = |pid| Locator {
            process_id: Some(pid),
            ..Default::default()
        };
        assert!(!matches_locator(&fields_of(&i), &wants(42)));
        i.process_id = Some(42);
        assert!(matches_locator(&fields_of(&i), &wants(42)));
        assert!(!matches_locator(&fields_of(&i), &wants(43)));
    }

    #[test]
    fn walk_tree_handles_a_ten_thousand_level_chain_without_recursion() {
        #[derive(Clone)]
        struct ChainNode(u32);

        let tree = walk_tree(
            &ChainNode(10_000),
            TreeBudget {
                max_nodes: 10_001,
                max_bytes: 64 * 1024 * 1024,
                ..TreeBudget::DEFAULT
            },
            &|node| info(&format!("depth-{}", node.0), "group"),
            &|node, limit| {
                ChildPage::first(
                    (node.0 > 0)
                        .then(|| ChainNode(node.0 - 1))
                        .into_iter()
                        .collect(),
                    limit,
                )
            },
        );
        assert_eq!(tree.cut, None);
        let mut depth = 0usize;
        let mut cursor = &tree.roots[0];
        while let Some(child) = cursor
            .children
            .as_ref()
            .and_then(|children| children.first())
        {
            depth += 1;
            cursor = child;
        }
        assert_eq!(depth, 10_000);

        // The production tree is flattened into a session projection before
        // release. Avoid making this test's deliberately pathological nested
        // value exercise Rust's recursive derived Drop implementation.
        std::mem::forget(tree);
    }

    #[test]
    fn default_budget_reaches_beyond_the_legacy_depth_ten_ceiling() {
        let mut deep = node("level-15", vec![]);
        for depth in (0..15).rev() {
            deep = node(&format!("level-{depth}"), vec![deep]);
        }

        let tree = walk_tree(&deep, TreeBudget::DEFAULT, &node_info, &node_children);
        let mut cursor = &tree.roots[0];
        for expected_depth in 1..=15 {
            cursor = &cursor.children.as_ref().expect("next level")[0];
            assert_eq!(
                cursor.name.as_deref(),
                Some(format!("level-{expected_depth}").as_str())
            );
        }
    }
}
