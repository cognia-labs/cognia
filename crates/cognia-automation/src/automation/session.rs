//! App-scoped Computer Use sessions.
//!
//! A session couples one accessibility-tree revision with the screenshot and
//! coordinate surface observed in the same turn. Mutating actions must present
//! the fresh turn token issued by that revision; consuming the token forces the
//! caller to observe again before it can mutate a second time.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::automation::instruction_pack::{InstructionPack, InstructionPackRegistry};
use crate::automation::permission::TargetMeta;
use crate::automation::platform::shared::screenshot as shared_screenshot;
use crate::automation::platform::shared::tree_shape::{self, TreeCut};
use crate::automation::types::{
    DragOpts, ElementInfo, ElementRef, KeyChord, Locator, MouseButton, Point, Rect, Screenshot,
    ScrollOpts,
};

pub const MODEL_TREE_MAX_NODES: usize = 1_000;
pub const MODEL_TREE_MAX_BYTES: usize = 256 * 1024;
pub const INSPECTOR_TREE_MAX_NODES: usize = 25_000;
pub const INSPECTOR_TREE_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const EXPANSION_PAGE_MAX_NODES: usize = 250;
pub const TURN_TOKEN_TTL: Duration = Duration::from_secs(30);
/// How many sessions may hold a full-resolution `zoom_source` at once.
///
/// The shown frame is downscaled to the operator's vision budget, but the
/// capture it was made from is several MB of base64 on a Retina display, and
/// `sessions` is keyed by session id with no expiry: one entry per app the
/// agent ever touched, kept for the life of the process. Only the frame the
/// caller is currently reasoning about is worth that, so older sessions drop
/// theirs and `zoom_region` falls back to cropping the shown frame, which is
/// exactly what it already does when no scaling happened.
const MAX_RETAINED_ZOOM_SOURCES: usize = 2;
/// What the trees and frames of all sessions may add up to.
const SESSION_STORE_MAX_BYTES: usize = 96 * 1024 * 1024;
/// The agent-desktop engine keeps a directory for each of at most 64.
const SESSION_STORE_MAX_COUNT: usize = 48;
/// A session used this recently is never released to make room. Longer than a
/// person may take to answer the consent prompt of an action on it.
const SESSION_IN_USE: Duration = Duration::from_secs(120);
/// An observation this old no longer describes anything worth keeping.
const SESSION_IDLE_LIMIT: Duration = Duration::from_secs(30 * 60);
/// Less room than this holds an ordinary node, not the start of a long text.
const CLIPPED_NODE_MIN_BYTES: usize = 4 * 1024;

/// How the caller names an application.
///
/// `rename_all_fields` is load-bearing, not cosmetic: `rename_all` alone renames
/// only the *variant* tags, so the payload fields stayed `bundle_id` /
/// `display_name` while every TypeScript producer — `lib/automation/types.ts`,
/// the `DesktopAppLocator` zod schema, and the inspector — has always sent
/// `bundleId` / `displayName`. Those two variants therefore failed to
/// deserialize; only `path` worked, because it is a single word.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AppLocator {
    BundleId { bundle_id: String },
    Path { path: String },
    DisplayName { display_name: String },
}

impl AppLocator {
    /// Whether `app` is an application this locator asks for.
    pub(crate) fn names(&self, app: &ResolvedApplication) -> bool {
        match self {
            Self::BundleId { bundle_id } => app
                .bundle_id
                .as_deref()
                .is_some_and(|known| known.eq_ignore_ascii_case(bundle_id)),
            Self::Path { path } => app.path.as_deref().is_some_and(|known| {
                known == path || (cfg!(target_os = "windows") && known.eq_ignore_ascii_case(path))
            }),
            Self::DisplayName { display_name } => {
                app.display_name.eq_ignore_ascii_case(display_name)
            }
        }
    }

    /// The same text for two locators that ask for the same application.
    #[cfg(any(windows, target_os = "macos", test))]
    pub(crate) fn key(&self) -> String {
        match self {
            Self::BundleId { bundle_id } => format!("bundle:{}", bundle_id.to_ascii_lowercase()),
            Self::Path { path } if cfg!(target_os = "windows") => {
                format!("path:{}", path.to_ascii_lowercase())
            }
            Self::Path { path } => format!("path:{path}"),
            Self::DisplayName { display_name } => {
                format!("name:{}", display_name.to_ascii_lowercase())
            }
        }
    }
}

/// The one application among those a locator names. It cannot tell two
/// instances apart, so the caller has to; neither is taken for the other.
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) fn only_instance(
    mut matches: Vec<ResolvedApplication>,
) -> crate::automation::types::Result<Option<ResolvedApplication>> {
    if matches.len() > 1 {
        let instances: Vec<_> = matches
            .iter()
            .map(|app| format!("{} (processId {})", app.display_name, app.process_id))
            .collect();
        return Err(crate::automation::types::AutomationError::BackendError {
            message: format!(
                "several running applications match: {}. Say which one with processId.",
                instances.join(", ")
            ),
        });
    }
    Ok(matches.pop())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedApplication {
    pub bundle_id: Option<String>,
    pub path: Option<String>,
    pub display_name: String,
    pub process_id: u32,
}

/// An application that runs, with the windows of it a caller can choose from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunningApplication {
    #[serde(flatten)]
    pub app: ResolvedApplication,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub windows: Vec<ApplicationWindowChoice>,
}

impl From<ResolvedApplication> for RunningApplication {
    fn from(app: ResolvedApplication) -> Self {
        Self {
            app,
            windows: Vec::new(),
        }
    }
}

/// A window by the number [`GetAppStateOptions::window_id`] takes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationWindowChoice {
    pub window_id: u32,
    pub title: String,
    pub focused: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CoordinateSpace {
    GlobalLogicalPoints,
    ScreenshotPixels,
    ModelPixels,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiSurface {
    pub window_id: Option<u64>,
    pub display_id: Option<String>,
    pub logical_bounds: Rect,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub scale_factor: f64,
    pub coordinate_space: CoordinateSpace,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedUiState {
    pub session_id: String,
    pub turn_binding: String,
    pub app: ResolvedApplication,
    #[serde(default)]
    pub input_focus: Option<ElementRef>,
    pub surface: UiSurface,
    /// The frame the caller will be shown, already scaled to the operator's
    /// budget. `surface.pixel_width` / `pixel_height` describe THIS frame, so
    /// every pixel coordinate in and out of the session speaks one space.
    pub screenshot: Option<Screenshot>,
    /// The frame as captured, kept only when it is larger than `screenshot`.
    /// `zoom` crops this one, which is the whole reason downscaling the shown
    /// frame costs no detail: whatever the scaling threw away is still here to
    /// be looked at one region at a time.
    #[serde(default)]
    pub zoom_source: Option<Screenshot>,
    pub roots: Vec<ElementInfo>,
    /// Why `roots` is not everything the window holds.
    #[serde(default)]
    pub cut: Option<TreeCut>,
    /// The depth the caller asked for.
    #[serde(default)]
    pub max_depth: Option<u32>,
    pub captured_at: i64,
    #[serde(default = "default_model_node_budget")]
    pub max_nodes: usize,
    #[serde(default)]
    pub projection: UiTreeProjectionKind,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UiTreeProjectionKind {
    #[default]
    Model,
    Inspector,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GetAppStateOptions {
    pub disable_diff: bool,
    pub allow_launch: bool,
    pub max_nodes: usize,
    pub max_depth: Option<u32>,
    pub projection: UiTreeProjectionKind,
    /// The running instance the caller chose. The locator alone cannot tell two
    /// instances of one application apart. Never launches anything.
    pub process_id: Option<u32>,
    /// The window of `process_id` the caller chose, by its number in
    /// [`RunningApplication::windows`] or [`UiSurface::window_id`]. The front
    /// window without it.
    pub window_id: Option<u32>,
    /// Keep nothing of this session once it is answered, for a caller that will
    /// neither act on it nor ask about it again.
    pub one_shot: bool,
    /// Desktop elements the user pinned in this conversation with the region
    /// picker. Each is looked up live and, when it is in the tree read here,
    /// its node is marked `pinned` (`region_pick::pins`). Carries no
    /// authority: the agent still acts through the ordinary action path.
    pub pinned_elements: Vec<super::region_pick::pins::PinnedElementRequest>,
}

impl Default for GetAppStateOptions {
    fn default() -> Self {
        Self {
            disable_diff: false,
            allow_launch: false,
            max_nodes: MODEL_TREE_MAX_NODES,
            max_depth: None,
            projection: UiTreeProjectionKind::Model,
            process_id: None,
            window_id: None,
            one_shot: false,
            pinned_elements: Vec::new(),
        }
    }
}

fn default_model_node_budget() -> usize {
    MODEL_TREE_MAX_NODES
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ElementHandle {
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    pub index: usize,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTreeNode {
    pub handle: ElementHandle,
    pub parent_index: Option<usize>,
    pub element: ElementInfo,
    /// The control a reference the user pinned in chat resolved to. See
    /// `UiStateRevision::pinned_elements` for which reference.
    #[serde(default, skip_serializing_if = "is_false")]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTreeProjection {
    pub nodes: Vec<UiTreeNode>,
    pub total_nodes: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandedElements {
    pub nodes: Vec<UiTreeNode>,
    pub continuation_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTreeDiff {
    pub from_revision: u64,
    pub to_revision: u64,
    pub added: Vec<ElementInfo>,
    pub removed: Vec<String>,
    pub updated: Vec<ElementInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TruncationDescriptor {
    pub reason: String,
    pub materialized_nodes: usize,
    pub omitted_nodes: usize,
    /// More is missing than `omitted_nodes` counts, and nobody knows how much.
    #[serde(default, skip_serializing_if = "is_false")]
    pub omitted_unknown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiStateRevision {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_engine: Option<SessionEngineInfo>,
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    pub turn_token: String,
    pub app: ResolvedApplication,
    pub surface: UiSurface,
    pub screenshot: Option<Screenshot>,
    pub projection: UiTreeProjectionKind,
    pub tree: UiTreeProjection,
    pub diff: Option<UiTreeDiff>,
    pub truncation: Vec<TruncationDescriptor>,
    pub instruction_pack: Option<InstructionPack>,
    pub captured_at: i64,
    /// Set when `AutomationSettings::screenshot_dedup` withheld a frame that
    /// was byte-identical to the one this session last showed. `screenshot`
    /// still carries the dimensions so a pixel target stays addressable; only
    /// `bytes` is cleared. See `automation::screenshot_dedup`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub screenshot_unchanged: bool,
    /// Short text the model reads in place of a withheld frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_note: Option<String>,
    /// One entry per pinned reference the read was asked about
    /// (`GetAppStateOptions::pinned_elements`), with the node it resolved to.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_elements: Vec<super::region_pick::pins::PinnedElementStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEngineInfo {
    pub engine: super::engine_config::SessionEngineId,
    pub semantic_actions: Vec<String>,
    pub native_actions: Vec<String>,
    pub observation_complete: bool,
    pub observe_after_action: bool,
    pub automatic_fallback: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ActionStrategy {
    Semantic,
    Pixel,
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PixelTarget {
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    pub point: Point,
    pub screenshot_width: u32,
    pub screenshot_height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ActionTarget {
    Element { handle: ElementHandle },
    Pixel { target: PixelTarget },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum UiAction {
    /// Deliberate activation, followed by a fresh observation before input.
    Focus,
    Click {
        #[serde(default)]
        button: Option<MouseButton>,
        #[serde(default)]
        count: Option<u32>,
    },
    Drag {
        to: Point,
        #[serde(default)]
        opts: DragOpts,
    },
    Scroll {
        #[serde(default)]
        opts: ScrollOpts,
    },
    PressKey {
        chord: KeyChord,
    },
    TypeText {
        text: String,
    },
    SetValue {
        value: String,
    },
    SelectText {
        start: usize,
        end: usize,
    },
    SecondaryAction {
        name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionRequest {
    pub turn_token: String,
    pub target: ActionTarget,
    pub action: UiAction,
    pub strategy: ActionStrategy,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ActionStatus {
    Delivered,
    NotDelivered,
    Refused,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ActionMethod {
    Ax,
    Synthetic,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActionEvidence {
    pub kind: String,
    pub message: String,
    pub revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActionPolicyDecision {
    pub allowed: bool,
    pub reason: Option<String>,
}

/// One `zoom` result: a crop of the revision's frame plus where that crop sits
/// inside it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomedRegion {
    /// Host-owned geometry used for action policy; never supplied by the caller.
    pub surface: UiSurface,
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    pub screenshot: Screenshot,
    /// Where the crop sits, in the pixel space of the frame the caller was
    /// shown. Without this a zoom is worse than useless for grounding: the
    /// caller would report coordinates in crop space and the click would land
    /// somewhere else.
    pub region: Rect,
    /// Crop pixels per `region` pixel. The crop is taken from the frame as
    /// captured, which is larger than the frame the caller was shown whenever
    /// screenshot scaling is on. A point read off the crop maps back with
    /// `region.origin + crop_point / scale`, and `scale` is 1.0 whenever no
    /// scaling was applied.
    pub scale: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<ActionDelivery>,
    pub status: ActionStatus,
    pub method: Option<ActionMethod>,
    pub before_revision: u64,
    pub after_revision: Option<u64>,
    pub evidence: Vec<ActionEvidence>,
    pub policy_decision: ActionPolicyDecision,
    pub duration_ms: u64,
}

impl ActionResult {
    /// The application was observed to change. Not proof of this action's
    /// effect, but proof that repeating it is not a loop that goes nowhere.
    pub(crate) fn saw_change(&self) -> bool {
        self.delivery
            .as_ref()
            .is_some_and(|delivery| delivery.disposition == DeliveryDisposition::Verified)
            || self
                .evidence
                .iter()
                .any(|evidence| matches!(evidence.kind.as_str(), "treeChanged" | "windowChanged"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeliveryDisposition {
    #[serde(rename = "notDelivered")]
    NotDelivered,
    #[serde(rename = "deliveryUncertain")]
    Uncertain,
    #[serde(rename = "deliveredUnverified")]
    Unverified,
    #[serde(rename = "deliveredVerified")]
    Verified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionDelivery {
    pub engine: DeliveryEngine,
    pub disposition: DeliveryDisposition,
    pub mechanism: Option<ActionMethod>,
    pub verification_scope: Option<String>,
    pub replay_allowed: bool,
}

/// The actual executor is separate from the local, configurable session engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryEngine {
    Native,
    AgentDesktop,
    Remote,
}

#[derive(Debug, Clone, Error, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionError {
    #[error("turn token is unknown")]
    TurnTokenUnknown,
    #[error("turn token was already consumed")]
    TurnTokenConsumed,
    #[error("turn token has expired")]
    TurnTokenExpired,
    #[error("turn token belongs to another authenticated model turn")]
    TurnBindingMismatch,
    #[error("element handle belongs to another session")]
    CrossSessionHandle,
    #[error("element handle belongs to a stale revision")]
    StaleRevision,
    #[error("stale element fingerprint no longer matches the current revision")]
    StaleElementNotFound,
    #[error("stale element handle cannot be proven to mean the matching element of the current revision")]
    StaleElementAmbiguous,
    #[error("element handle is invalid")]
    InvalidHandle,
    #[error("continuation token is unknown, expired, or belongs to another element")]
    ContinuationTokenInvalid,
    #[error("pixel target dimensions do not match the revision screenshot")]
    PixelSurfaceMismatch,
    #[error("the revision has no screenshot for a pixel action")]
    PixelSurfaceMissing,
}

#[derive(Debug, Clone)]
struct TokenRecord {
    admission: Option<super::execution::Admission>,
    session_id: String,
    lineage_id: String,
    revision: u64,
    consumed: bool,
    issued_at: Instant,
    turn_binding: String,
}

#[derive(Debug, Clone)]
struct SessionRecord {
    admission: Option<super::execution::Admission>,
    lineage_id: String,
    revision: u64,
    app_identity: String,
    current: UiStateRevision,
    /// See `CapturedUiState::zoom_source`. `None` means the shown frame was
    /// already the captured one, so `zoom` crops `current.screenshot`.
    zoom_source: Option<Screenshot>,
    canonical: Vec<FlatNode>,
    input_focus: Option<ElementRef>,
    /// Canonical indexes of the nodes pinned references resolved to in this
    /// revision, so nodes handed out later by `expand_elements` carry the
    /// mark too.
    pinned: Vec<usize>,
    max_depth: Option<u32>,
    baseline: Baseline,
    /// For each structural shape, the first of the unbroken run of revisions up
    /// to this one in which exactly one element had it. A tree that was not
    /// read to the end proves that of no shape.
    unique_since: HashMap<String, u64>,
    last_used: Instant,
    tree_bytes: usize,
}

impl SessionRecord {
    fn scope(&self) -> HandleScope<'_> {
        HandleScope {
            session_id: &self.current.session_id,
            lineage_id: &self.lineage_id,
            revision: self.revision,
            pinned: &self.pinned,
        }
    }

    fn bytes(&self) -> usize {
        [&self.current.screenshot, &self.zoom_source]
            .into_iter()
            .flatten()
            .fold(self.tree_bytes, |sum, shot| {
                sum.saturating_add(shot.bytes.len())
            })
    }
}

#[derive(Debug, Clone)]
struct ExpansionRecord {
    handle: ElementHandle,
    offset: usize,
}

#[derive(Default)]
pub struct UiSessionManager {
    sessions: HashMap<String, SessionRecord>,
    tokens: HashMap<String, TokenRecord>,
    expansion_tokens: HashMap<String, ExpansionRecord>,
    instruction_packs: InstructionPackRegistry,
}

#[derive(Debug, Clone)]
pub(crate) struct PreparedAction {
    pub state: UiStateRevision,
    pub element: Option<ElementInfo>,
    pub point: Option<Point>,
    pub refetched_from_revision: Option<u64>,
    pub pixel_surface: bool,
    pub turn_binding: String,
    pub input_focus: Option<ElementRef>,
    /// The depth the observation was read with.
    pub max_depth: Option<u32>,
}

/// The application and the window below `root`, as the access rules name them.
pub(crate) fn target_meta(app: &ResolvedApplication, root: Option<&ElementInfo>) -> TargetMeta {
    TargetMeta {
        process_name: Some(app.display_name.clone()),
        window_title: root.and_then(|root| root.window_title.clone().or_else(|| root.name.clone())),
    }
}

/// The places on the screen `request` would act at: under a point, in the
/// middle of a control, and where a drag ends.
pub(crate) fn action_points(
    surface: &UiSurface,
    request: &ActionRequest,
    element: Option<&ElementInfo>,
) -> Result<Vec<Point>, SessionError> {
    let on_picture = matches!(request.target, ActionTarget::Pixel { .. });
    let mut points = Vec::with_capacity(2);
    match &request.target {
        ActionTarget::Pixel { target } => {
            points.push(pixel_to_global_point(surface, target.point)?);
        }
        ActionTarget::Element { .. } => points.extend(
            element
                .and_then(|element| element.bounding_rect)
                .map(tree_shape::rect_center),
        ),
    }
    if let UiAction::Drag { to, .. } = &request.action {
        points.push(if on_picture {
            pixel_to_global_point(surface, *to)?
        } else {
            *to
        });
    }
    Ok(points)
}

/// What an observation made right after an action found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AfterAction {
    pub revision: u64,
    /// Whether anything differs from the snapshot the action was decided on.
    /// `None` when the two trees cannot be compared.
    pub changed: Option<bool>,
}

impl UiSessionManager {
    pub(crate) fn forget_sessions(&mut self, sessions: &[String]) {
        if sessions.is_empty() {
            return;
        }
        for session in sessions {
            self.sessions.remove(session);
        }
        self.tokens
            .retain(|_, token| !sessions.contains(&token.session_id));
        self.expansion_tokens
            .retain(|_, token| !sessions.contains(&token.handle.session_id));
    }

    pub(crate) fn holds(&self, session_id: &str) -> bool {
        self.sessions.contains_key(session_id)
    }

    /// What the kept observation of `session_id` is of.
    pub(crate) fn target_of(&self, session_id: &str) -> Option<TargetMeta> {
        self.sessions.get(session_id).map(|record| {
            target_meta(
                &record.current.app,
                record.canonical.first().map(|root| &root.element),
            )
        })
    }

    /// The process and the window that observation is of.
    pub(crate) fn window_of(&self, session_id: &str) -> Option<(u32, Option<u64>)> {
        let state = &self.sessions.get(session_id)?.current;
        Some((state.app.process_id, state.surface.window_id))
    }

    /// Release what nobody can use any more, and beyond the limits the sessions
    /// nobody has used for longest.
    pub(crate) fn prune(&mut self) {
        self.prune_at(Instant::now(), SESSION_STORE_MAX_BYTES);
    }

    fn prune_at(&mut self, now: Instant, max_bytes: usize) {
        let idle = |record: &SessionRecord| now.saturating_duration_since(record.last_used);
        let mut released: Vec<String> = Vec::new();
        let mut held = 0usize;
        let mut kept = 0usize;
        let mut unused = Vec::new();
        for (id, record) in &self.sessions {
            let run_ended = record
                .admission
                .as_ref()
                .is_some_and(|admission| admission.live().is_err());
            if run_ended || idle(record) > SESSION_IDLE_LIMIT {
                released.push(id.clone());
                continue;
            }
            held = held.saturating_add(record.bytes());
            kept += 1;
            if idle(record) > SESSION_IN_USE {
                unused.push((record.last_used, id.clone(), record.bytes()));
            }
        }
        unused.sort_unstable_by_key(|(last_used, ..)| *last_used);
        for (_, id, bytes) in unused {
            if held <= max_bytes && kept <= SESSION_STORE_MAX_COUNT {
                break;
            }
            held = held.saturating_sub(bytes);
            kept -= 1;
            released.push(id);
        }
        self.forget_sessions(&released);
    }

    /// A session the caller names, now in use.
    fn touch(&mut self, session_id: &str) -> Result<&mut SessionRecord, SessionError> {
        let record = self
            .sessions
            .get_mut(session_id)
            .ok_or(SessionError::CrossSessionHandle)?;
        record.last_used = Instant::now();
        Ok(record)
    }

    pub(crate) fn publish_engine_metadata(&mut self, state: &mut UiStateRevision, complete: bool) {
        let writable = super::execution::current().is_ok_and(|admission| admission.is_run_bound());
        state.session_engine = Some(SessionEngineInfo {
            engine: super::engine_config::SessionEngineId::AgentDesktop,
            semantic_actions: if writable {
                vec![
                    "click:left:single".into(),
                    "setValue".into(),
                    "secondaryAction:toggle".into(),
                ]
            } else {
                Vec::new()
            },
            native_actions: if writable {
                vec!["focus:windowOnly".into(), "explicitPixelTarget".into()]
            } else {
                Vec::new()
            },
            observation_complete: complete,
            observe_after_action: true,
            automatic_fallback: false,
        });
        if let Some(record) = self.sessions.get_mut(&state.session_id) {
            record.current = state.clone();
        }
    }
    /// Match pinned references, already looked up live, against the
    /// revision just recorded: mark their nodes and list their statuses.
    /// Matched against every node of the read, not only the projected ones,
    /// so a pin past the node budget still names its index for
    /// `expand_elements` to reach.
    pub(crate) fn apply_pins(
        &mut self,
        state: &mut UiStateRevision,
        resolved: Vec<super::region_pick::pins::ResolvedPin>,
    ) {
        if resolved.is_empty() {
            return;
        }
        let Some(record) = self.sessions.get_mut(&state.session_id) else {
            return;
        };
        if record.revision != state.revision {
            return;
        }
        let statuses = super::region_pick::pins::match_pins(
            resolved,
            state.app.process_id,
            record
                .canonical
                .iter()
                .enumerate()
                .map(|(index, node)| (index, &node.element)),
        );
        record.pinned = statuses
            .iter()
            .filter_map(|status| status.node_index)
            .collect();
        for node in &mut state.tree.nodes {
            node.pinned = record.pinned.contains(&node.handle.index);
        }
        state.pinned_elements = statuses;
        record.current = state.clone();
    }

    /// Record a snapshot for the caller, compared with the last one it was given.
    pub fn record_state(
        &mut self,
        capture: CapturedUiState,
    ) -> Result<UiStateRevision, SessionError> {
        Ok(self.record(capture, true).0)
    }

    /// Record what the application looks like right after an action. The caller
    /// learns only the revision, so its next snapshot is still compared with the
    /// last one it was given, not with this.
    pub(crate) fn record_after_action(&mut self, capture: CapturedUiState) -> AfterAction {
        let (state, changed) = self.record(capture, false);
        AfterAction {
            revision: state.revision,
            changed,
        }
    }

    fn record(
        &mut self,
        mut capture: CapturedUiState,
        published: bool,
    ) -> (UiStateRevision, Option<bool>) {
        let instruction_pack = capture
            .app
            .bundle_id
            .as_deref()
            .and_then(|bundle_id| self.instruction_packs.for_bundle_id(bundle_id))
            .cloned();
        let app_identity = application_identity(&capture.app);
        let admission = super::execution::current().ok();
        let session_id = capture.session_id;
        let previous = self.sessions.remove(&session_id).filter(|record| {
            record.app_identity == app_identity
                && record.current.surface.window_id == capture.surface.window_id
                && match (&record.admission, &admission) {
                    (Some(previous), Some(current)) => previous.same_run(current),
                    (None, None) => true,
                    _ => false,
                }
        });
        let (lineage_id, revision) = previous.as_ref().map_or_else(
            || (Uuid::now_v7().to_string(), 1),
            |record| (record.lineage_id.clone(), record.revision.saturating_add(1)),
        );

        let (projection_max_nodes, projection_max_bytes) = match capture.projection {
            UiTreeProjectionKind::Model => (MODEL_TREE_MAX_NODES, MODEL_TREE_MAX_BYTES),
            UiTreeProjectionKind::Inspector => (INSPECTOR_TREE_MAX_NODES, INSPECTOR_TREE_MAX_BYTES),
        };
        let max_nodes = capture.max_nodes.clamp(1, projection_max_nodes);
        let roots = std::mem::take(&mut capture.roots);
        let (canonical, total_nodes) = flatten_roots(&roots, INSPECTOR_TREE_MAX_NODES);
        drop_element_trees_iteratively(roots);
        let cut = capture
            .cut
            .or((total_nodes > canonical.len()).then_some(TreeCut::NodeBudget));
        let projected = HandleScope {
            session_id: &session_id,
            lineage_id: &lineage_id,
            revision,
            pinned: &[],
        }
        .project(
            canonical.iter().enumerate().take(max_nodes),
            projection_max_bytes,
        );
        let truncation = truncations(&projected, total_nodes, cut);
        let tree = UiTreeProjection {
            total_nodes,
            truncated: !truncation.is_empty(),
            nodes: projected.nodes,
        };

        let comparison = previous
            .as_ref()
            .and_then(|record| record.baseline.compare(&canonical, cut, capture.max_depth));
        let changed = comparison.as_ref().map(|comparison| !comparison.is_empty());
        let diff =
            comparison
                .filter(|_| published)
                .zip(previous.as_ref())
                .map(|(comparison, record)| {
                    comparison.publish(&tree, record.baseline.revision, revision)
                });
        let mut unique_since = HashMap::with_capacity(canonical.len());
        if cut.is_none() {
            let mut places = HashMap::with_capacity(canonical.len());
            let mut shared = std::collections::HashSet::new();
            for (index, node) in canonical.iter().enumerate() {
                if places.insert(node.fingerprint.as_str(), index).is_some() {
                    shared.insert(node.fingerprint.as_str());
                }
            }
            places.retain(|shape, _| !shared.contains(shape));
            let now = Surroundings::of(&canonical);
            let before = previous.as_ref().map(|record| {
                let places: HashMap<&str, usize> = record
                    .canonical
                    .iter()
                    .enumerate()
                    .map(|(index, node)| (node.fingerprint.as_str(), index))
                    .collect();
                (record, Surroundings::of(&record.canonical), places)
            });
            for (shape, index) in places {
                let since = before.as_ref().and_then(|(record, before, places)| {
                    let since = record.unique_since.get(shape)?;
                    before
                        .are_left_in(*places.get(shape)?, &now, index)
                        .then_some(*since)
                });
                unique_since.insert(shape.to_owned(), since.unwrap_or(revision));
            }
        }
        let baseline = match previous {
            Some(record) if !published => record.baseline,
            _ => Baseline::of(
                &canonical,
                tree.nodes.len(),
                revision,
                cut,
                capture.max_depth,
            ),
        };

        let turn_token = Uuid::now_v7().to_string();
        let state = UiStateRevision {
            session_engine: None,
            session_id: session_id.clone(),
            lineage_id: lineage_id.clone(),
            revision,
            turn_token: turn_token.clone(),
            app: capture.app,
            surface: capture.surface,
            screenshot: capture.screenshot,
            projection: capture.projection,
            tree,
            diff,
            truncation,
            instruction_pack,
            captured_at: capture.captured_at,
            // Filled in by `screenshot_dedup` at the command boundary, which
            // is where the operator setting and the calling surface are known.
            screenshot_unchanged: false,
            screenshot_note: None,
            pinned_elements: Vec::new(),
        };
        self.tokens
            .retain(|_, record| record.session_id != session_id);
        self.expansion_tokens
            .retain(|_, record| record.handle.session_id != session_id);
        if published {
            self.tokens.insert(
                turn_token,
                TokenRecord {
                    admission: admission.clone(),
                    session_id: session_id.clone(),
                    lineage_id: lineage_id.clone(),
                    revision,
                    consumed: false,
                    issued_at: Instant::now(),
                    turn_binding: capture.turn_binding,
                },
            );
        }
        let tree_bytes = tree_bytes(&canonical, &state.tree);
        self.sessions.insert(
            session_id.clone(),
            SessionRecord {
                admission,
                lineage_id,
                revision,
                app_identity,
                current: state.clone(),
                zoom_source: capture.zoom_source,
                canonical,
                input_focus: capture.input_focus,
                pinned: Vec::new(),
                max_depth: capture.max_depth,
                baseline,
                unique_since,
                last_used: Instant::now(),
                tree_bytes,
            },
        );
        self.trim_zoom_sources(&session_id);
        (state, changed)
    }

    /// Release every full-resolution frame beyond the newest few.
    ///
    /// Ordering is by capture time, with the session just recorded pinned so a
    /// clock that did not advance cannot drop the frame the caller is about to
    /// zoom into. Dropping one only costs detail: `zoom_region` falls back to
    /// the shown frame.
    fn trim_zoom_sources(&mut self, keep: &str) {
        let mut retained: Vec<(i64, String)> = self
            .sessions
            .iter()
            .filter(|(id, record)| record.zoom_source.is_some() && id.as_str() != keep)
            .map(|(id, record)| (record.current.captured_at, id.clone()))
            .collect();
        // `keep` occupies one of the slots, so the rest share what is left.
        let budget = MAX_RETAINED_ZOOM_SOURCES.saturating_sub(1);
        if retained.len() <= budget {
            return;
        }
        // Newest first, then release everything past the budget.
        retained.sort_unstable_by_key(|(captured_at, _)| std::cmp::Reverse(*captured_at));
        for (_, id) in retained.into_iter().skip(budget) {
            if let Some(record) = self.sessions.get_mut(&id) {
                record.zoom_source = None;
            }
        }
    }

    pub(crate) fn prepare_action(
        &mut self,
        request: &ActionRequest,
        turn_binding: &str,
    ) -> Result<PreparedAction, SessionError> {
        let (session_id, lineage_id) = match &request.target {
            ActionTarget::Element { handle } => {
                (handle.session_id.as_str(), handle.lineage_id.as_str())
            }
            ActionTarget::Pixel { target } => {
                (target.session_id.as_str(), target.lineage_id.as_str())
            }
        };
        let token = self
            .tokens
            .get(&request.turn_token)
            .ok_or(SessionError::TurnTokenUnknown)?;
        if token.consumed {
            return Err(SessionError::TurnTokenConsumed);
        }
        // The backend checks an element against the live window again before it
        // acts. A bare point gets no such check, so it keeps the plain limit.
        let consent_wait = match &request.target {
            ActionTarget::Element { .. } => super::execution::current()
                .map(|admission| admission.consent_wait())
                .unwrap_or_default(),
            ActionTarget::Pixel { .. } => Duration::ZERO,
        };
        if token.issued_at.elapsed().saturating_sub(consent_wait) > TURN_TOKEN_TTL {
            return Err(SessionError::TurnTokenExpired);
        }
        if token.turn_binding != turn_binding {
            return Err(SessionError::TurnBindingMismatch);
        }
        if let Some(expected) = &token.admission {
            expected
                .live()
                .map_err(|_| SessionError::TurnBindingMismatch)?;
            let current =
                super::execution::current().map_err(|_| SessionError::TurnBindingMismatch)?;
            if !expected.same_run(&current) {
                return Err(SessionError::TurnBindingMismatch);
            }
        }
        if token.session_id != session_id || token.lineage_id != lineage_id {
            return Err(SessionError::CrossSessionHandle);
        }
        let session = self
            .sessions
            .get(session_id)
            .ok_or(SessionError::CrossSessionHandle)?;
        if session.lineage_id != lineage_id {
            return Err(SessionError::CrossSessionHandle);
        }
        if token.revision != session.revision {
            return Err(SessionError::StaleRevision);
        }

        let (element, point, refetched_from_revision) = match &request.target {
            ActionTarget::Element { handle } => {
                let (index, refetched_from_revision) = session.resolve_handle(handle)?;
                let element = session.canonical[index].element.clone();
                (Some(element), None, refetched_from_revision)
            }
            ActionTarget::Pixel { target } => {
                if session.revision != target.revision || token.revision != target.revision {
                    return Err(SessionError::StaleRevision);
                }
                let screenshot = session
                    .current
                    .screenshot
                    .as_ref()
                    .ok_or(SessionError::PixelSurfaceMissing)?;
                if screenshot.width != target.screenshot_width
                    || screenshot.height != target.screenshot_height
                    || session.current.surface.pixel_width != target.screenshot_width
                    || session.current.surface.pixel_height != target.screenshot_height
                {
                    return Err(SessionError::PixelSurfaceMismatch);
                }
                (
                    None,
                    Some(pixel_to_global_point(
                        &session.current.surface,
                        target.point,
                    )?),
                    None,
                )
            }
        };
        self.tokens
            .get_mut(&request.turn_token)
            .ok_or(SessionError::TurnTokenUnknown)?
            .consumed = true;
        let session = self.touch(session_id)?;
        Ok(PreparedAction {
            state: session.current.clone(),
            element,
            point,
            refetched_from_revision,
            pixel_surface: matches!(&request.target, ActionTarget::Pixel { .. }),
            turn_binding: turn_binding.to_string(),
            input_focus: session.input_focus.clone(),
            max_depth: session.max_depth,
        })
    }

    pub fn expand_element(
        &mut self,
        handle: &ElementHandle,
        continuation_token: Option<&str>,
        limit: usize,
    ) -> Result<ExpandedElements, SessionError> {
        let offset = match continuation_token {
            None => 0,
            Some(token) => {
                let record = self
                    .expansion_tokens
                    .remove(token)
                    .ok_or(SessionError::ContinuationTokenInvalid)?;
                if record.handle != *handle {
                    return Err(SessionError::ContinuationTokenInvalid);
                }
                record.offset
            }
        };
        let session = self.validate_handle(handle)?;
        let limit = limit.clamp(1, EXPANSION_PAGE_MAX_NODES);
        let children = session
            .canonical
            .iter()
            .enumerate()
            .filter(|(_, node)| node.parent_index == Some(handle.index))
            .collect::<Vec<_>>();
        let nodes = session
            .scope()
            .project(
                children.iter().skip(offset).take(limit).copied(),
                MODEL_TREE_MAX_BYTES,
            )
            .nodes;
        let consumed = offset.saturating_add(nodes.len());
        let next = (consumed < children.len()).then(|| {
            let token = Uuid::now_v7().to_string();
            (token, consumed)
        });
        let continuation_token = next.as_ref().map(|(token, _)| token.clone());
        if let Some((token, offset)) = next {
            self.expansion_tokens.insert(
                token,
                ExpansionRecord {
                    handle: handle.clone(),
                    offset,
                },
            );
        }
        Ok(ExpandedElements {
            nodes,
            continuation_token,
        })
    }

    /// Crop the frame a revision was captured with, so the model can look at
    /// one region at the resolution it was captured rather than at whatever
    /// survives being squeezed into a vision budget.
    ///
    /// The crop comes from a STORED frame, not a fresh capture. That keeps the
    /// zoom in the exact coordinate space the model already measured against.
    /// A re-capture could race the UI and hand back a region that no longer
    /// matches the revision the model is reasoning about, which is the
    /// stale-frame class of bug the pixel-target guard exists to prevent.
    ///
    /// `region` arrives in the pixel space of the frame the model was SHOWN.
    /// When screenshot scaling shrank that frame, the crop is taken from the
    /// full-resolution capture instead, which is what makes the scaling free:
    /// the base frame stays cheap and the detail is still reachable one region
    /// at a time.
    pub fn zoom_region(
        &mut self,
        session_id: &str,
        lineage_id: &str,
        revision: u64,
        region: Rect,
    ) -> Result<ZoomedRegion, SessionError> {
        let session = self.touch(session_id)?;
        if session.lineage_id != lineage_id || session.revision != revision {
            return Err(SessionError::StaleRevision);
        }
        let shown = session
            .current
            .screenshot
            .as_ref()
            .filter(|shot| shot.width > 0 && shot.height > 0)
            .ok_or(SessionError::PixelSurfaceMissing)?;
        let source = session
            .zoom_source
            .as_ref()
            .or(session.current.screenshot.as_ref())
            .filter(|shot| !shot.bytes.is_empty())
            .ok_or(SessionError::PixelSurfaceMissing)?
            .clone();

        // Clamp in the space the caller measured in, so an overhanging region
        // is reported back with the same numbers the caller can reason about.
        let (x, y, w, h) = shared_screenshot::clamp_crop_region(region, shown.width, shown.height);
        let scale = f64::from(source.width) / f64::from(shown.width);
        // Rounding a frame to whole pixels gives its two axes slightly different
        // ratios, so each is converted by its own, and by its two ends.
        let (left, width) = source_span(x, w, source.width, shown.width);
        let (top, height) = source_span(y, h, source.height, shown.height);
        let scaled = Rect {
            x: left,
            y: top,
            width,
            height,
        };
        let screenshot = shared_screenshot::crop_encoded(source, scaled)
            .map_err(|_| SessionError::PixelSurfaceMismatch)?;

        Ok(ZoomedRegion {
            surface: session.current.surface.clone(),
            session_id: session.current.session_id.clone(),
            lineage_id: session.lineage_id.clone(),
            revision: session.revision,
            region: Rect {
                x: i32::try_from(x).unwrap_or(i32::MAX),
                y: i32::try_from(y).unwrap_or(i32::MAX),
                width: i32::try_from(w).unwrap_or(i32::MAX),
                height: i32::try_from(h).unwrap_or(i32::MAX),
            },
            // The ratio of the frames, not of this crop: a crop a few pixels wide
            // is rounded to whole pixels, which says nothing about its height.
            scale,
            screenshot,
        })
    }

    pub fn query_elements(
        &mut self,
        session_id: &str,
        lineage_id: &str,
        revision: u64,
        locator: &Locator,
        limit: usize,
    ) -> Result<Vec<UiTreeNode>, SessionError> {
        let session = self.touch(session_id)?;
        if session.lineage_id != lineage_id || session.revision != revision {
            return Err(SessionError::StaleRevision);
        }
        let matches = elements_in_scope(&session.canonical, locator)?.filter(|(_, node)| {
            tree_shape::matches_locator(&tree_shape::fields_of(&node.element), locator)
        });
        Ok(session
            .scope()
            .project(
                matches.take(limit.clamp(1, MODEL_TREE_MAX_NODES)),
                MODEL_TREE_MAX_BYTES,
            )
            .nodes)
    }

    fn validate_handle(&mut self, handle: &ElementHandle) -> Result<&SessionRecord, SessionError> {
        let session = self.touch(&handle.session_id)?;
        if session.lineage_id != handle.lineage_id || session.revision != handle.revision {
            return Err(SessionError::StaleRevision);
        }
        let node = session
            .canonical
            .get(handle.index)
            .ok_or(SessionError::InvalidHandle)?;
        if node.fingerprint != handle.fingerprint {
            return Err(SessionError::InvalidHandle);
        }
        Ok(session)
    }
}

/// What a requested action points at, for the person who has to allow it. Read
/// from the observation the request names, so it carries no authority.
#[derive(Debug, Clone)]
pub(crate) struct ActionPreview {
    pub app: ResolvedApplication,
    pub window_title: Option<String>,
    pub element: Option<ElementInfo>,
    /// Name of the closest named ancestor of `element`.
    pub within: Option<String>,
    /// One-based position of `element` among the controls with its role and name.
    pub position: Option<(usize, usize)>,
    pub point: Option<Point>,
    /// The places on the screen the action would act at.
    pub acts_at: Vec<Point>,
    /// How long the observation stays usable for this target.
    pub usable_for: Duration,
}

impl ActionPreview {
    pub(crate) fn target(&self) -> TargetMeta {
        TargetMeta {
            process_name: Some(self.app.display_name.clone()),
            window_title: self.window_title.clone(),
        }
    }
}

impl UiSessionManager {
    pub(crate) fn preview_action(
        &self,
        request: &ActionRequest,
    ) -> Result<ActionPreview, SessionError> {
        let session_id = match &request.target {
            ActionTarget::Element { handle } => &handle.session_id,
            ActionTarget::Pixel { target } => &target.session_id,
        };
        let token = self
            .tokens
            .get(&request.turn_token)
            .ok_or(SessionError::TurnTokenUnknown)?;
        if token.consumed {
            return Err(SessionError::TurnTokenConsumed);
        }
        let usable_for = TURN_TOKEN_TTL.saturating_sub(token.issued_at.elapsed());
        if usable_for.is_zero() {
            return Err(SessionError::TurnTokenExpired);
        }
        let session = self
            .sessions
            .get(session_id)
            .filter(|_| token.session_id == *session_id)
            .ok_or(SessionError::CrossSessionHandle)?;
        if token.revision != session.revision {
            return Err(SessionError::StaleRevision);
        }
        let (index, point) = match &request.target {
            ActionTarget::Element { handle } => (Some(session.resolve_handle(handle)?.0), None),
            ActionTarget::Pixel { target } => {
                let point = pixel_to_global_point(&session.current.surface, target.point)?;
                (session.smallest_node_at(point), Some(target.point))
            }
        };
        let root = session.canonical.first().map(|root| &root.element);
        Ok(ActionPreview {
            app: session.current.app.clone(),
            window_title: target_meta(&session.current.app, root).window_title,
            acts_at: action_points(
                &session.current.surface,
                request,
                index.map(|index| &session.canonical[index].element),
            )?,
            within: index.and_then(|index| session.named_ancestor(index)),
            position: index.and_then(|index| session.position_among_equals(index)),
            element: index.map(|index| session.canonical[index].element.clone()),
            point,
            usable_for,
        })
    }
}

impl SessionRecord {
    /// The control a handle stands for now, and the revision it was given out
    /// in if that was an earlier one.
    fn resolve_handle(&self, handle: &ElementHandle) -> Result<(usize, Option<u64>), SessionError> {
        if handle.revision >= self.revision {
            return self
                .canonical
                .get(handle.index)
                .filter(|node| {
                    handle.revision == self.revision && node.fingerprint == handle.fingerprint
                })
                .map(|_| (handle.index, None))
                .ok_or(SessionError::InvalidHandle);
        }
        let mut matches = (0..self.canonical.len())
            .filter(|index| self.canonical[*index].fingerprint == handle.fingerprint);
        let index = matches.next().ok_or(SessionError::StaleElementNotFound)?;
        // One match now is not enough. If the shape was shared, or may have
        // been, since the handle was given out, or if what stood around it is
        // gone, then the element left over can be another one. The snapshot
        // the turn token came with has a new handle for it.
        let proven = self
            .unique_since
            .get(&handle.fingerprint)
            .is_some_and(|since| *since <= handle.revision);
        if matches.next().is_some() || !proven {
            return Err(SessionError::StaleElementAmbiguous);
        }
        Ok((index, Some(handle.revision)))
    }

    fn smallest_node_at(&self, point: Point) -> Option<usize> {
        self.canonical
            .iter()
            .enumerate()
            .filter_map(|(index, node)| Some((index, node.element.bounding_rect?)))
            .filter(|(_, rect)| {
                (rect.x..rect.x.saturating_add(rect.width)).contains(&point.x)
                    && (rect.y..rect.y.saturating_add(rect.height)).contains(&point.y)
            })
            // The later of two equal boxes is the one drawn inside the other.
            .min_by_key(|(index, rect)| {
                (
                    i64::from(rect.width) * i64::from(rect.height),
                    std::cmp::Reverse(*index),
                )
            })
            .map(|(index, _)| index)
    }

    fn named_ancestor(&self, index: usize) -> Option<String> {
        let own = self.canonical[index].element.name.as_deref();
        let mut parent = self.canonical[index].parent_index;
        while let Some(current) = parent {
            let node = &self.canonical[current];
            let name = node.element.name.as_deref().map(str::trim);
            if let Some(name) = name.filter(|name| !name.is_empty() && Some(*name) != own) {
                return Some(name.to_owned());
            }
            parent = node.parent_index;
        }
        None
    }

    fn position_among_equals(&self, index: usize) -> Option<(usize, usize)> {
        let target = &self.canonical[index].element;
        target.name.as_ref()?;
        let equals: Vec<usize> = self
            .canonical
            .iter()
            .enumerate()
            .filter(|(_, node)| {
                node.element.name == target.name && node.element.control_type == target.control_type
            })
            .map(|(candidate, _)| candidate)
            .collect();
        let position = equals.iter().position(|candidate| *candidate == index)? + 1;
        (equals.len() > 1).then_some((position, equals.len()))
    }
}

/// The nodes a locator looks at: everything, or what lies below its `from`, no
/// deeper than its `depth`. The element it starts at has depth 0.
fn elements_in_scope<'n>(
    canonical: &'n [FlatNode],
    locator: &Locator,
) -> Result<impl Iterator<Item = (usize, &'n FlatNode)>, SessionError> {
    let start = locator
        .from
        .as_ref()
        .map(|from| {
            canonical
                .iter()
                .position(|node| node.element.element_ref == *from)
                .ok_or(SessionError::StaleElementNotFound)
        })
        .transpose()?;
    let max_depth = locator.depth.unwrap_or(u32::MAX);
    // A parent always comes before its children.
    let mut depths: Vec<Option<u32>> = Vec::with_capacity(canonical.len());
    for (index, node) in canonical.iter().enumerate() {
        let below_parent = node
            .parent_index
            .and_then(|parent| depths[parent])
            .map(|depth| depth.saturating_add(1));
        let starts_here = match start {
            Some(start) => start == index,
            None => node.parent_index.is_none(),
        };
        depths.push(below_parent.or(starts_here.then_some(0)));
    }
    Ok(canonical
        .iter()
        .enumerate()
        .zip(depths)
        .filter(move |(_, depth)| depth.is_some_and(|depth| depth <= max_depth))
        .map(|(node, _)| node))
}

#[derive(Debug, Clone)]
struct FlatNode {
    parent_index: Option<usize>,
    element: ElementInfo,
    fingerprint: String,
}

/// What a handle says besides which element it means.
struct HandleScope<'a> {
    session_id: &'a str,
    lineage_id: &'a str,
    revision: u64,
    pinned: &'a [usize],
}

#[derive(Default)]
struct Projected {
    nodes: Vec<UiTreeNode>,
    /// A text was shortened to fit.
    clipped: bool,
    /// A node was left out because there was no room for it.
    full: bool,
}

impl HandleScope<'_> {
    fn node(&self, index: usize, node: &FlatNode) -> UiTreeNode {
        UiTreeNode {
            handle: ElementHandle {
                session_id: self.session_id.to_owned(),
                lineage_id: self.lineage_id.to_owned(),
                revision: self.revision,
                index,
                fingerprint: node.fingerprint.clone(),
            },
            parent_index: node.parent_index,
            element: node.element.clone(),
            pinned: self.pinned.contains(&index),
        }
    }

    /// The nodes as the caller gets them, together no larger than `max_bytes`.
    /// A long text is shortened rather than letting it hide every later node.
    /// The handle still names the element by its full text.
    fn project<'n>(
        &self,
        nodes: impl Iterator<Item = (usize, &'n FlatNode)>,
        max_bytes: usize,
    ) -> Projected {
        let mut projected = Projected::default();
        let mut left = max_bytes;
        for (index, node) in nodes {
            let mut node = self.node(index, node);
            let mut bytes = encoded_bytes(&node);
            if bytes > left {
                let room = left / 2;
                if room >= CLIPPED_NODE_MIN_BYTES && clip_texts(&mut node.element, bytes, room) {
                    projected.clipped = true;
                    bytes = encoded_bytes(&node);
                } else if !projected.nodes.is_empty() {
                    projected.full = true;
                    break;
                }
            }
            left = left.saturating_sub(bytes);
            projected.nodes.push(node);
        }
        projected
    }
}

fn encoded_bytes(node: &UiTreeNode) -> usize {
    serde_json::to_vec(node).map_or(usize::MAX, |encoded| encoded.len())
}

/// Shorten the texts of an element that takes `bytes` so that it takes about
/// `room`. `false` when the rest of the node alone needs that much.
fn clip_texts(element: &mut ElementInfo, bytes: usize, room: usize) -> bool {
    let texts = [
        &mut element.name,
        &mut element.automation_id,
        &mut element.control_type,
        &mut element.class_name,
        &mut element.process_name,
        &mut element.window_title,
    ];
    let text_bytes: usize = texts
        .iter()
        .filter_map(|text| text.as_deref())
        .map(json_bytes)
        .sum();
    let Some(room) = room.checked_sub(bytes.saturating_sub(text_bytes)) else {
        return false;
    };
    let each = room / texts.len();
    for text in texts.into_iter().flatten() {
        clip_text(text, each);
    }
    true
}

/// How many bytes a character takes inside a JSON string.
fn json_char_bytes(character: char) -> usize {
    match character {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        '\0'..='\u{1f}' => 6,
        other => other.len_utf8(),
    }
}

fn json_bytes(text: &str) -> usize {
    text.chars().map(json_char_bytes).sum()
}

fn clip_text(text: &mut String, max_bytes: usize) {
    if json_bytes(text) <= max_bytes {
        return;
    }
    const MARK: char = '\u{2026}';
    let mut left = max_bytes.saturating_sub(MARK.len_utf8());
    let end = text
        .char_indices()
        .find(|(_, character)| {
            let bytes = json_char_bytes(*character);
            let fits = bytes <= left;
            left = left.saturating_sub(bytes);
            !fits
        })
        .map_or(text.len(), |(index, _)| index);
    text.truncate(end);
    text.push(MARK);
}

fn truncations(
    projected: &Projected,
    total_nodes: usize,
    cut: Option<TreeCut>,
) -> Vec<TruncationDescriptor> {
    let materialized_nodes = projected.nodes.len();
    let omitted_nodes = total_nodes.saturating_sub(materialized_nodes);
    let describe =
        |reason: &str, omitted_nodes: usize, omitted_unknown: bool| TruncationDescriptor {
            reason: reason.into(),
            materialized_nodes,
            omitted_nodes,
            omitted_unknown,
        };
    let mut out = Vec::new();
    if omitted_nodes > 0 {
        let reason = if projected.full {
            TreeCut::ByteBudget
        } else {
            TreeCut::NodeBudget
        };
        out.push(describe(reason.name(), omitted_nodes, false));
    }
    if projected.clipped {
        out.push(describe("textClipped", 0, false));
    }
    if let Some(cut) = cut {
        out.push(describe(cut.name(), 0, true));
    }
    out
}

/// Roughly what a session keeps for a tree, both as read and as handed out.
fn tree_bytes(canonical: &[FlatNode], tree: &UiTreeProjection) -> usize {
    let element = |element: &ElementInfo| {
        std::mem::size_of::<UiTreeNode>()
            + element.element_ref.0.len()
            + [
                &element.name,
                &element.automation_id,
                &element.control_type,
                &element.class_name,
                &element.process_name,
                &element.window_title,
            ]
            .into_iter()
            .flatten()
            .map(String::len)
            .sum::<usize>()
    };
    canonical
        .iter()
        .map(|node| element(&node.element))
        .chain(tree.nodes.iter().map(|node| element(&node.element)))
        .sum()
}

fn flatten_roots(roots: &[ElementInfo], max_nodes: usize) -> (Vec<FlatNode>, usize) {
    let mut out = Vec::new();
    let mut total = 0usize;
    let mut stack = roots
        .iter()
        .rev()
        .map(|root| (root, None))
        .collect::<Vec<_>>();
    while let Some((element, parent_index)) = stack.pop() {
        total = total.saturating_add(1);
        let this_index = (out.len() < max_nodes).then_some(out.len());
        if let Some(this_index) = this_index {
            out.push(FlatNode {
                parent_index,
                fingerprint: element_fingerprint(element, parent_index),
                element: clone_without_children(element),
            });
            if let Some(children) = element.children.as_ref() {
                for child in children.iter().rev() {
                    stack.push((child, Some(this_index)));
                }
            }
        } else if let Some(children) = element.children.as_ref() {
            for child in children.iter().rev() {
                stack.push((child, parent_index));
            }
        }
    }
    (out, total)
}

fn clone_without_children(element: &ElementInfo) -> ElementInfo {
    ElementInfo {
        element_ref: element.element_ref.clone(),
        name: element.name.clone(),
        automation_id: element.automation_id.clone(),
        control_type: element.control_type.clone(),
        class_name: element.class_name.clone(),
        bounding_rect: element.bounding_rect,
        is_enabled: element.is_enabled,
        is_focused: element.is_focused,
        process_id: element.process_id,
        process_name: element.process_name.clone(),
        window_title: element.window_title.clone(),
        children: None,
    }
}

fn drop_element_trees_iteratively(roots: Vec<ElementInfo>) {
    let mut stack = roots;
    while let Some(mut element) = stack.pop() {
        if let Some(children) = element.children.take() {
            stack.extend(children);
        }
    }
}

fn application_identity(app: &ResolvedApplication) -> String {
    app.bundle_id
        .as_ref()
        .or(app.path.as_ref())
        .cloned()
        .unwrap_or_else(|| app.display_name.to_lowercase())
}

/// How large the part of a tree around one element may be to count as its row,
/// form or dialog.
const SURROUNDINGS_MAX_NODES: usize = 40;

/// Whether controls of this kind stand beside their equals: `AXRow`,
/// `ListItem`, `table row`, `page tab`. A cell or a group does not, because the
/// one beside it can hold the name of the row. Windows calls both the row and
/// the cell of a grid `DataItem`, so that one counts as a cell.
fn comes_in_lists(control_type: &str) -> bool {
    let kind = control_type.to_ascii_lowercase();
    !matches!(kind.as_str(), "dataitem" | "data item")
        && [
            "row",
            "item",
            "tab",
            "option",
            "radiobutton",
            "radio button",
        ]
        .iter()
        .any(|ending| kind.ends_with(ending))
}

/// The names that tell one `Delete` button from the one in the row that took
/// its place.
struct Surroundings<'n> {
    nodes: &'n [FlatNode],
    /// How many nodes the subtree of each node has, with the node itself. A
    /// subtree is one piece, because a parent comes before its children.
    sizes: Vec<usize>,
}

impl<'n> Surroundings<'n> {
    fn of(nodes: &'n [FlatNode]) -> Self {
        let mut sizes = vec![1usize; nodes.len()];
        for (index, node) in nodes.iter().enumerate().rev() {
            if let Some(parent) = node.parent_index {
                sizes[parent] += sizes[index];
            }
        }
        Self { nodes, sizes }
    }

    fn collect(&self, subtree: usize, names: &mut Vec<&'n str>) {
        let nodes = &self.nodes[subtree..subtree + self.sizes[subtree]];
        names.extend(
            nodes
                .iter()
                .filter_map(|node| node.element.name.as_deref())
                .map(str::trim)
                .filter(|name| !name.is_empty()),
        );
    }

    /// What is in the element, and what stands beside it on every level of its
    /// row or dialog. The other rows of a list come and go without saying
    /// anything about it, once its own row has a name.
    fn around(&self, index: usize) -> Vec<&'n str> {
        let mut names = Vec::new();
        if self.sizes[index] <= SURROUNDINGS_MAX_NODES {
            self.collect(index, &mut names);
        }
        let own = names.len();
        let mut current = index;
        while let Some(parent) = self.nodes[current].parent_index {
            if self.sizes[parent] > SURROUNDINGS_MAX_NODES {
                break;
            }
            let kind = &self.nodes[current].element.control_type;
            let has_equals = kind.as_deref().is_some_and(comes_in_lists)
                && (current == index || names.len() > own);
            let mut child = parent + 1;
            while child < parent + self.sizes[parent] {
                if child != current
                    && !(has_equals && self.nodes[child].element.control_type == *kind)
                {
                    self.collect(child, &mut names);
                }
                child += self.sizes[child];
            }
            let name = self.nodes[parent].element.name.as_deref().map(str::trim);
            names.extend(name.filter(|name| !name.is_empty()));
            current = parent;
        }
        names.sort_unstable();
        names
    }

    /// Whether everything around the node `index` is also around `there` in
    /// `now`. More of it is no sign of another element.
    fn are_left_in(&self, index: usize, now: &Surroundings<'_>, there: usize) -> bool {
        let now = now.around(there);
        let mut now = now.iter();
        self.around(index)
            .into_iter()
            .all(|name| now.find(|candidate| **candidate >= name) == Some(&name))
    }
}

fn element_fingerprint(element: &ElementInfo, parent_index: Option<usize>) -> String {
    let mut hasher = DefaultHasher::new();
    element.automation_id.hash(&mut hasher);
    element.control_type.hash(&mut hasher);
    element.class_name.hash(&mut hasher);
    element.name.hash(&mut hasher);
    element.process_id.hash(&mut hasher);
    element.window_title.hash(&mut hasher);
    // Parent indices and geometry are deliberately excluded: insertion of an
    // unrelated sibling or a window move must not invalidate a structural
    // handle. A duplicate stable shape is rejected as ambiguous at refetch.
    let _ = parent_index;
    format!("{:016x}", hasher.finish())
}

/// Every captured pixel that `length` shown pixels from `start` cover, as a
/// start and a length. Both ends lie inside the captured frame.
fn source_span(start: u32, length: u32, source: u32, shown: u32) -> (i32, i32) {
    let shown = u64::from(shown);
    let first = u64::from(start) * u64::from(source) / shown;
    let end = ((u64::from(start) + u64::from(length)) * u64::from(source))
        .div_ceil(shown)
        .min(u64::from(source));
    let clamp = |value: u64| i32::try_from(value).unwrap_or(i32::MAX);
    (clamp(first), clamp(end.saturating_sub(first)))
}

/// The logical point under the centre of a screenshot pixel. A pixel inside the
/// frame always maps to a point inside the window, also in the last column.
pub(crate) fn pixel_to_global_point(
    surface: &UiSurface,
    point: Point,
) -> Result<Point, SessionError> {
    if surface.pixel_width == 0
        || surface.pixel_height == 0
        || surface.logical_bounds.width <= 0
        || surface.logical_bounds.height <= 0
        || point.x < 0
        || point.y < 0
        || u32::try_from(point.x).map_or(true, |x| x >= surface.pixel_width)
        || u32::try_from(point.y).map_or(true, |y| y >= surface.pixel_height)
    {
        return Err(SessionError::PixelSurfaceMismatch);
    }
    let along = |origin: i32, length: i32, pixel: i32, pixels: u32| {
        let offset = (2 * i64::from(pixel) + 1) * i64::from(length) / (2 * i64::from(pixels));
        i32::try_from(i64::from(origin) + offset).unwrap_or(i32::MAX)
    };
    let bounds = surface.logical_bounds;
    Ok(Point {
        x: along(bounds.x, bounds.width, point.x, surface.pixel_width),
        y: along(bounds.y, bounds.height, point.y, surface.pixel_height),
    })
}

/// What the last snapshot the caller was given held, kept for the next
/// comparison. Every node that was read counts, whether the snapshot had room
/// for it or not, so a different budget never looks like a different window.
#[derive(Debug, Clone)]
struct Baseline {
    revision: u64,
    cut: Option<TreeCut>,
    max_depth: Option<u32>,
    nodes: HashMap<u64, BaselineNode>,
}

#[derive(Debug, Clone)]
struct BaselineNode {
    content: u64,
    /// Only of a node the caller was given.
    shown: Option<String>,
}

struct Comparison {
    /// Canonical indexes.
    added: Vec<usize>,
    updated: Vec<usize>,
    /// Fingerprints of the nodes the caller had seen.
    removed: Vec<String>,
    removed_unseen: bool,
}

impl Baseline {
    fn of(
        canonical: &[FlatNode],
        shown: usize,
        revision: u64,
        cut: Option<TreeCut>,
        max_depth: Option<u32>,
    ) -> Self {
        let nodes = node_keys(canonical)
            .into_iter()
            .zip(canonical)
            .enumerate()
            .map(|(index, (key, node))| {
                (
                    key,
                    BaselineNode {
                        content: element_content(&node.element),
                        shown: (index < shown).then(|| node.fingerprint.clone()),
                    },
                )
            })
            .collect();
        Self {
            revision,
            cut,
            max_depth,
            nodes,
        }
    }

    /// `None` when a node can be missing from one side for another reason than
    /// that it is gone. A depth limit is no such reason if both sides had it.
    fn compare(
        &self,
        canonical: &[FlatNode],
        cut: Option<TreeCut>,
        max_depth: Option<u32>,
    ) -> Option<Comparison> {
        let whole = self.cut.is_none() && cut.is_none();
        let same_depth = self.max_depth == max_depth
            && [self.cut, cut]
                .into_iter()
                .flatten()
                .all(|cut| cut == TreeCut::DepthLimit);
        if !whole && !same_depth {
            return None;
        }
        let keys = node_keys(canonical);
        let mut comparison = Comparison {
            added: Vec::new(),
            updated: Vec::new(),
            removed: Vec::new(),
            removed_unseen: false,
        };
        for (index, (key, node)) in keys.iter().zip(canonical).enumerate() {
            match self.nodes.get(key) {
                None => comparison.added.push(index),
                Some(before) if before.content != element_content(&node.element) => {
                    comparison.updated.push(index);
                }
                Some(_) => {}
            }
        }
        let current: std::collections::HashSet<u64> = keys.into_iter().collect();
        for (_, node) in self.nodes.iter().filter(|(key, _)| !current.contains(key)) {
            match &node.shown {
                Some(fingerprint) => comparison.removed.push(fingerprint.clone()),
                None => comparison.removed_unseen = true,
            }
        }
        Some(comparison)
    }
}

impl Comparison {
    fn is_empty(&self) -> bool {
        self.added.is_empty()
            && self.updated.is_empty()
            && self.removed.is_empty()
            && !self.removed_unseen
    }

    /// The differences among the nodes the caller is given now.
    fn publish(
        mut self,
        tree: &UiTreeProjection,
        from_revision: u64,
        to_revision: u64,
    ) -> UiTreeDiff {
        let elements = |indexes: Vec<usize>| {
            let mut elements: Vec<ElementInfo> = indexes
                .into_iter()
                .filter_map(|index| tree.nodes.get(index))
                .map(|node| node.element.clone())
                .collect();
            elements.sort_by_key(element_sort_key);
            elements
        };
        self.removed.sort();
        UiTreeDiff {
            from_revision,
            to_revision,
            added: elements(self.added),
            removed: self.removed,
            updated: elements(self.updated),
        }
    }
}

fn hash_of(value: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

/// One key per node that a later read of the same tree gives it again. It is
/// built from the keys above it, so a node that appears in one place does not
/// rename every node that follows it.
fn node_keys(canonical: &[FlatNode]) -> Vec<u64> {
    let mut occurrences = HashMap::<u64, usize>::new();
    let mut keys: Vec<u64> = Vec::with_capacity(canonical.len());
    for node in canonical {
        let parent = node.parent_index.map(|parent| keys[parent]);
        // Native references change with every read. They name a capability, not
        // something a person would see change.
        let shape = match &node.element.automation_id {
            Some(id) => hash_of((parent, "id", id)),
            None => hash_of((parent, "shape", &node.fingerprint)),
        };
        let ordinal = occurrences.entry(shape).or_default();
        keys.push(hash_of((shape, *ordinal)));
        *ordinal += 1;
    }
    keys
}

/// Everything about an element that can change in front of the user.
fn element_content(element: &ElementInfo) -> u64 {
    hash_of((
        &element.name,
        &element.automation_id,
        &element.control_type,
        &element.class_name,
        element
            .bounding_rect
            .map(|rect| (rect.x, rect.y, rect.width, rect.height)),
        element.is_enabled,
        element.is_focused,
        element.process_id,
        &element.process_name,
        &element.window_title,
    ))
}

fn element_sort_key(element: &ElementInfo) -> String {
    format!(
        "{}:{}:{}",
        element.automation_id.as_deref().unwrap_or_default(),
        element.control_type.as_deref().unwrap_or_default(),
        element.name.as_deref().unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::{ElementInfo, ElementRef};

    #[test]
    fn app_locator_wire_shape_matches_the_typescript_mirror() {
        // These are the exact payloads `lib/automation/types.ts` declares and the
        // `DesktopAppLocator` zod schema validates. Before `rename_all_fields`,
        // `bundleId` and `displayName` failed to deserialize here while `path`
        // worked, so the mismatch was invisible in the one variant anyone tested.
        let bundle: AppLocator =
            serde_json::from_str(r#"{"kind":"bundleId","bundleId":"com.apple.Safari"}"#).unwrap();
        assert_eq!(
            bundle,
            AppLocator::BundleId {
                bundle_id: "com.apple.Safari".into()
            }
        );

        let display: AppLocator =
            serde_json::from_str(r#"{"kind":"displayName","displayName":"Safari"}"#).unwrap();
        assert_eq!(
            display,
            AppLocator::DisplayName {
                display_name: "Safari".into()
            }
        );

        let path: AppLocator =
            serde_json::from_str(r#"{"kind":"path","path":"/Applications/Safari.app"}"#).unwrap();
        assert_eq!(
            path,
            AppLocator::Path {
                path: "/Applications/Safari.app".into()
            }
        );

        // And it serializes back into the same shape the renderer stores.
        assert_eq!(
            serde_json::to_string(&bundle).unwrap(),
            r#"{"kind":"bundleId","bundleId":"com.apple.Safari"}"#
        );
        assert_eq!(
            serde_json::to_string(&display).unwrap(),
            r#"{"kind":"displayName","displayName":"Safari"}"#
        );
    }

    fn root(name: &str) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef(format!("ref:{name}")),
            name: Some(name.to_string()),
            automation_id: Some("root".into()),
            control_type: Some("window".into()),
            class_name: None,
            bounding_rect: None,
            is_enabled: true,
            is_focused: true,
            process_id: Some(42),
            process_name: Some("Notes".into()),
            window_title: Some("Notes".into()),
            children: None,
        }
    }

    impl CapturedUiState {
        pub(crate) fn fixture(root: ElementInfo) -> Self {
            Self {
                session_id: "session:test".into(),
                turn_binding: "turn:test".into(),
                app: ResolvedApplication {
                    bundle_id: Some("com.apple.Notes".into()),
                    path: Some("/System/Applications/Notes.app".into()),
                    display_name: "Notes".into(),
                    process_id: 42,
                },
                input_focus: None,
                surface: UiSurface {
                    window_id: Some(7),
                    display_id: Some("main".into()),
                    logical_bounds: crate::automation::types::Rect {
                        x: 0,
                        y: 0,
                        width: 800,
                        height: 600,
                    },
                    pixel_width: 1_600,
                    pixel_height: 1_200,
                    scale_factor: 2.0,
                    coordinate_space: CoordinateSpace::ScreenshotPixels,
                },
                screenshot: None,
                zoom_source: None,
                roots: vec![root],
                cut: None,
                max_depth: None,
                captured_at: 1,
                max_nodes: MODEL_TREE_MAX_NODES,
                projection: UiTreeProjectionKind::Model,
            }
        }
    }

    #[test]
    fn pinned_references_mark_their_node_and_survive_expansion() {
        use crate::automation::region_pick::pins::{
            LivePin, PinLookupFailure, PinStatus, PinnedElementRequest,
        };
        let button = |id: &str, x: i32| ElementInfo {
            element_ref: ElementRef(format!("ref:{id}")),
            name: Some(id.into()),
            automation_id: Some(id.into()),
            control_type: Some("AXButton".into()),
            class_name: None,
            bounding_rect: Some(crate::automation::types::Rect {
                x,
                y: 10,
                width: 60,
                height: 20,
            }),
            is_enabled: true,
            is_focused: false,
            process_id: Some(42),
            process_name: Some("Notes".into()),
            window_title: None,
            children: None,
        };
        let mut window = root("Notes");
        window.children = Some(vec![button("save", 10), button("share", 100)]);
        let mut manager = UiSessionManager::default();
        let mut state = manager
            .record_state(CapturedUiState::fixture(window))
            .unwrap();
        let request = |id: &str| PinnedElementRequest {
            reference_id: id.into(),
            locator: format!("ael1:{id}"),
            fingerprint: "fp".into(),
            label: None,
        };
        let live = LivePin {
            pid: 42,
            fingerprint: "fp".into(),
            role: Some("AXButton".into()),
            subrole: None,
            identifier: Some("share".into()),
            bounds: Some(crate::automation::types::Rect {
                x: 100,
                y: 10,
                width: 60,
                height: 20,
            }),
        };
        manager.apply_pins(
            &mut state,
            vec![
                (request("pin-share"), Ok(live)),
                (request("pin-gone"), Err(PinLookupFailure::NotFound)),
            ],
        );
        let share_index = state
            .tree
            .nodes
            .iter()
            .find(|node| node.element.automation_id.as_deref() == Some("share"))
            .unwrap()
            .handle
            .index;
        assert_eq!(state.pinned_elements.len(), 2);
        assert_eq!(state.pinned_elements[0].status, PinStatus::Pinned);
        assert_eq!(state.pinned_elements[0].node_index, Some(share_index));
        assert_eq!(state.pinned_elements[1].status, PinStatus::NotFound);
        let pinned: Vec<_> = state
            .tree
            .nodes
            .iter()
            .filter(|node| node.pinned)
            .map(|node| node.handle.index)
            .collect();
        assert_eq!(pinned, vec![share_index]);

        let root_handle = state.tree.nodes[0].handle.clone();
        let expanded = manager.expand_element(&root_handle, None, 10).unwrap();
        let marks: Vec<_> = expanded
            .nodes
            .iter()
            .map(|node| (node.element.automation_id.clone().unwrap(), node.pinned))
            .collect();
        assert_eq!(
            marks,
            vec![("save".to_string(), false), ("share".to_string(), true)]
        );

        // The next revision starts unpinned until its read is asked again.
        let next = manager
            .record_state(CapturedUiState::fixture(root("Notes")))
            .unwrap();
        assert!(next.pinned_elements.is_empty());
        assert!(next.tree.nodes.iter().all(|node| !node.pinned));
    }

    #[test]
    fn an_observation_token_cannot_cross_a_revoked_host_run_with_the_same_client_tags() {
        let control = super::super::execution::ExecutionControl::default();
        control.begin_run("first".into(), "chat".into(), "turn".into());
        let first = control.admit(Some("chat"), Some("turn"), true).unwrap();
        let mut sessions = UiSessionManager::default();
        let state = first.deliver(|| {
            sessions
                .record_state(CapturedUiState::fixture(root("Notes")))
                .unwrap()
        });
        let request = ActionRequest {
            turn_token: state.turn_token,
            target: ActionTarget::Element {
                handle: state.tree.nodes[0].handle.clone(),
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        control.revoke_run("first");
        control.begin_run("second".into(), "chat".into(), "turn".into());
        let second = control.admit(Some("chat"), Some("turn"), true).unwrap();
        let error = second.deliver(|| sessions.prepare_action(&request, "turn:test").unwrap_err());
        assert_eq!(error, SessionError::TurnBindingMismatch);
    }

    #[test]
    fn waiting_for_consent_does_not_age_an_element_but_does_age_a_point() {
        let control = super::super::execution::ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        let mut capture = CapturedUiState::fixture(root("Notes"));
        capture.screenshot = Some(png_shot(1_600, 1_200));
        let mut sessions = UiSessionManager::default();
        let state = call.deliver(|| sessions.record_state(capture).unwrap());
        let request = |target| ActionRequest {
            turn_token: state.turn_token.clone(),
            target,
            action: UiAction::Click {
                button: None,
                count: None,
            },
            strategy: ActionStrategy::Auto,
        };
        let element = request(ActionTarget::Element {
            handle: state.tree.nodes[0].handle.clone(),
        });
        let point = request(ActionTarget::Pixel {
            target: PixelTarget {
                session_id: state.session_id.clone(),
                lineage_id: state.lineage_id.clone(),
                revision: state.revision,
                point: Point { x: 10, y: 10 },
                screenshot_width: 1_600,
                screenshot_height: 1_200,
            },
        });
        // Observed 91 s ago, 80 of them spent in the consent prompt.
        sessions
            .tokens
            .get_mut(&state.turn_token)
            .unwrap()
            .issued_at = Instant::now()
            .checked_sub(Duration::from_secs(91))
            .expect("the clock is older than two minutes");
        let approved = call.renewed(Duration::from_secs(80)).unwrap();
        assert!(matches!(
            approved.deliver(|| sessions.prepare_action(&point, "turn:test")),
            Err(SessionError::TurnTokenExpired)
        ));
        // Without a prompt the same observation is simply too old.
        assert!(matches!(
            call.deliver(|| sessions.prepare_action(&element, "turn:test")),
            Err(SessionError::TurnTokenExpired)
        ));
        assert!(matches!(
            call.renewed(Duration::from_secs(60))
                .unwrap()
                .deliver(|| sessions.prepare_action(&element, "turn:test")),
            Err(SessionError::TurnTokenExpired)
        ));
        assert!(approved
            .deliver(|| sessions.prepare_action(&element, "turn:test"))
            .is_ok());
    }

    #[test]
    fn a_preview_tells_equal_controls_apart_and_names_what_is_under_a_point() {
        let button = |reference: &str, x: i32| {
            let mut element = root("Delete");
            element.element_ref = ElementRef(reference.into());
            element.control_type = Some("AXButton".into());
            element.automation_id = Some(reference.into());
            element.bounding_rect = Some(Rect {
                x,
                y: 10,
                width: 40,
                height: 20,
            });
            element
        };
        let mut toolbar = root("Toolbar");
        toolbar.children = Some(vec![button("first", 0), button("second", 100)]);
        let mut window = root("Drafts");
        window.window_title = Some("Drafts".into());
        window.children = Some(vec![toolbar]);
        let mut sessions = UiSessionManager::default();
        let state = sessions
            .record_state(CapturedUiState::fixture(window))
            .unwrap();
        let mut request = ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Element {
                handle: state.tree.nodes[3].handle.clone(),
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        let preview = sessions.preview_action(&request).unwrap();
        assert_eq!(preview.app.display_name, "Notes");
        assert_eq!(preview.position, Some((2, 2)));
        assert_eq!(preview.within.as_deref(), Some("Toolbar"));
        assert!(preview.point.is_none());
        assert!(preview.usable_for <= TURN_TOKEN_TTL && !preview.usable_for.is_zero());

        // Logical (10, 20) is pixel (20, 40) on this Retina surface.
        request.target = ActionTarget::Pixel {
            target: PixelTarget {
                session_id: state.session_id.clone(),
                lineage_id: state.lineage_id.clone(),
                revision: state.revision,
                point: Point { x: 20, y: 40 },
                screenshot_width: 1_600,
                screenshot_height: 1_200,
            },
        };
        let preview = sessions.preview_action(&request).unwrap();
        assert_eq!(
            preview.element.unwrap().automation_id.as_deref(),
            Some("first")
        );
        assert_eq!(preview.position, Some((1, 2)));

        request.turn_token = "made-up".into();
        assert!(matches!(
            sessions.preview_action(&request),
            Err(SessionError::TurnTokenUnknown)
        ));
    }

    /// The prompt names the control the action would hit, found the same way.
    #[test]
    fn a_preview_follows_an_older_handle_exactly_as_the_action_does() {
        let row = |reference: &str| {
            let mut element = root(reference);
            element.element_ref = ElementRef(reference.into());
            element.control_type = Some("AXRow".into());
            element.automation_id = Some(reference.into());
            element
        };
        let look = |sessions: &mut UiSessionManager, rows: Vec<ElementInfo>| {
            let mut window = root("List");
            window.children = Some(rows);
            sessions
                .record_state(CapturedUiState::fixture(window))
                .unwrap()
        };
        let mut sessions = UiSessionManager::default();
        let first = look(&mut sessions, vec![row("kept"), row("gone")]);
        let handles: Vec<_> = first.tree.nodes[1..]
            .iter()
            .map(|node| node.handle.clone())
            .collect();
        let second = look(&mut sessions, vec![row("new"), row("kept")]);
        let mut request = ActionRequest {
            turn_token: second.turn_token.clone(),
            target: ActionTarget::Element {
                handle: handles[0].clone(),
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        let preview = sessions.preview_action(&request).unwrap();
        assert_eq!(preview.element.unwrap().name.as_deref(), Some("kept"));

        // Nobody is asked about a control that is no longer there.
        request.target = ActionTarget::Element {
            handle: handles[1].clone(),
        };
        assert!(matches!(
            sessions.preview_action(&request),
            Err(SessionError::StaleElementNotFound)
        ));
    }

    #[test]
    fn old_handles_cannot_refetch_across_host_runs_or_target_windows() {
        let control = super::super::execution::ExecutionControl::default();
        control.begin_run("first".into(), "chat".into(), "first".into());
        let first = control.admit(Some("chat"), Some("first"), true).unwrap();
        let mut sessions = UiSessionManager::default();
        let old = first.deliver(|| {
            sessions
                .record_state(CapturedUiState::fixture(root("Notes")))
                .unwrap()
        });
        control.revoke_run("first");
        control.begin_run("second".into(), "chat".into(), "second".into());
        let second = control.admit(Some("chat"), Some("second"), true).unwrap();
        let fresh = second.deliver(|| {
            sessions
                .record_state(CapturedUiState::fixture(root("Notes")))
                .unwrap()
        });
        assert_ne!(old.lineage_id, fresh.lineage_id);
        let request = ActionRequest {
            turn_token: fresh.turn_token,
            target: ActionTarget::Element {
                handle: old.tree.nodes[0].handle.clone(),
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        assert_eq!(
            second.deliver(|| sessions.prepare_action(&request, "turn:test").unwrap_err()),
            SessionError::CrossSessionHandle
        );
        let mut another_window = CapturedUiState::fixture(root("Notes"));
        another_window.surface.window_id = Some(8);
        let other = second.deliver(|| sessions.record_state(another_window).unwrap());
        assert_ne!(fresh.lineage_id, other.lineage_id);
    }

    fn png_shot(w: u32, h: u32) -> Screenshot {
        use base64::Engine as _;
        use base64::engine::general_purpose;
        use xcap::image::{self, RgbaImage};
        let img = RgbaImage::new(w, h);
        let mut bytes = std::io::Cursor::new(Vec::new());
        img.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        Screenshot {
            bytes: general_purpose::STANDARD.encode(bytes.into_inner()),
            width: w,
            height: h,
            captured_at: 1,
            format: crate::automation::types::ImageFormat::Png,
            source_width: None,
            source_height: None,
        }
    }

    #[test]
    fn zoom_returns_the_region_and_where_it_sits() {
        let mut sessions = UiSessionManager::default();
        let mut state = CapturedUiState::fixture(root("Notes"));
        state.screenshot = Some(png_shot(1_600, 1_200));
        let revision = sessions.record_state(state).unwrap();

        let zoom = sessions
            .zoom_region(
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 400,
                    y: 300,
                    width: 320,
                    height: 240,
                },
            )
            .expect("zoom");

        assert_eq!((zoom.screenshot.width, zoom.screenshot.height), (320, 240));
        // Without the origin a zoom is worse than useless for grounding: the
        // model would report coordinates in crop space and the click would
        // land somewhere else entirely.
        assert_eq!(zoom.region.x, 400);
        assert_eq!(zoom.region.y, 300);
        assert_eq!(zoom.revision, revision.revision);
    }

    #[test]
    fn zoom_crops_the_captured_frame_not_the_one_that_was_shown() {
        // The whole point of scaling the shown frame: the detail it drops is
        // still reachable, because `zoom` reads the capture.
        let mut sessions = UiSessionManager::default();
        let mut state = CapturedUiState::fixture(root("Notes"));
        state.screenshot = Some(png_shot(800, 600));
        state.zoom_source = Some(png_shot(1_600, 1_200));
        let revision = sessions.record_state(state).unwrap();

        let zoom = sessions
            .zoom_region(
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 200,
                    y: 150,
                    width: 160,
                    height: 120,
                },
            )
            .expect("zoom");

        // Asked for 160x120 of the shown frame, got 320x240 real pixels.
        assert_eq!((zoom.screenshot.width, zoom.screenshot.height), (320, 240));
        // Reported back in the space the caller measured in, so the origin can
        // be added to a coordinate without converting anything first.
        assert_eq!((zoom.region.x, zoom.region.y), (200, 150));
        assert_eq!((zoom.region.width, zoom.region.height), (160, 120));
        assert_eq!(zoom.scale, 2.0);
        assert_eq!(zoom.surface, revision.surface);
    }

    #[test]
    fn zoom_reports_unit_scale_when_nothing_was_downscaled() {
        let mut sessions = UiSessionManager::default();
        let mut state = CapturedUiState::fixture(root("Notes"));
        state.screenshot = Some(png_shot(800, 600));
        let revision = sessions.record_state(state).unwrap();

        let zoom = sessions
            .zoom_region(
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 10,
                    y: 20,
                    width: 100,
                    height: 80,
                },
            )
            .expect("zoom");

        assert_eq!(zoom.scale, 1.0);
        assert_eq!((zoom.screenshot.width, zoom.screenshot.height), (100, 80));
    }

    #[test]
    fn zoom_clamps_an_overhanging_region_in_the_space_the_caller_measured_in() {
        let mut sessions = UiSessionManager::default();
        let mut state = CapturedUiState::fixture(root("Notes"));
        state.screenshot = Some(png_shot(800, 600));
        state.zoom_source = Some(png_shot(1_600, 1_200));
        let revision = sessions.record_state(state).unwrap();

        let zoom = sessions
            .zoom_region(
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 700,
                    y: 500,
                    width: 400,
                    height: 400,
                },
            )
            .expect("zoom");

        // Clamped against the SHOWN frame (800x600), not the capture, so the
        // numbers coming back are the ones the caller can reason about.
        assert_eq!((zoom.region.width, zoom.region.height), (100, 100));
        assert_eq!((zoom.screenshot.width, zoom.screenshot.height), (200, 200));
        assert_eq!(zoom.scale, 2.0);
    }

    #[test]
    fn only_the_newest_sessions_keep_a_full_resolution_frame() {
        // The captured frame is several MB on a Retina display and `sessions`
        // never expires, so retaining one per app the agent ever touched hands
        // back the memory the downscale exists to save.
        let mut sessions = UiSessionManager::default();
        for index in 0..(MAX_RETAINED_ZOOM_SOURCES + 2) {
            let mut state = CapturedUiState::fixture(root("Notes"));
            state.session_id = format!("desktop-{index}");
            state.captured_at = index as i64;
            state.screenshot = Some(png_shot(800, 600));
            state.zoom_source = Some(png_shot(1_600, 1_200));
            sessions.record_state(state).unwrap();
        }
        let retained = sessions
            .sessions
            .values()
            .filter(|record| record.zoom_source.is_some())
            .count();
        assert_eq!(retained, MAX_RETAINED_ZOOM_SOURCES);
        // Releasing one costs detail, never correctness: the zoom falls back
        // to cropping the frame that was shown.
        let oldest = sessions.sessions.get("desktop-0").expect("session kept");
        assert!(oldest.zoom_source.is_none());
        assert!(oldest.current.screenshot.is_some());
    }

    #[test]
    fn the_session_just_recorded_always_keeps_its_frame() {
        // A clock that did not advance must not let the sweep drop the frame
        // the caller is about to zoom into.
        let mut sessions = UiSessionManager::default();
        for index in 0..(MAX_RETAINED_ZOOM_SOURCES + 2) {
            let mut state = CapturedUiState::fixture(root("Notes"));
            state.session_id = format!("desktop-{index}");
            state.captured_at = 7;
            state.screenshot = Some(png_shot(800, 600));
            state.zoom_source = Some(png_shot(1_600, 1_200));
            sessions.record_state(state).unwrap();
        }
        let newest = format!("desktop-{}", MAX_RETAINED_ZOOM_SOURCES + 1);
        assert!(sessions.sessions[&newest].zoom_source.is_some());
    }

    #[test]
    fn zoom_refuses_a_stale_revision() {
        let mut sessions = UiSessionManager::default();
        let mut state = CapturedUiState::fixture(root("Notes"));
        state.screenshot = Some(png_shot(400, 400));
        let revision = sessions.record_state(state).unwrap();

        let err = sessions.zoom_region(
            &revision.session_id,
            &revision.lineage_id,
            revision.revision + 1,
            Rect {
                x: 0,
                y: 0,
                width: 10,
                height: 10,
            },
        );
        assert!(matches!(err, Err(SessionError::StaleRevision)));
    }

    #[test]
    fn zoom_refuses_a_revision_with_no_frame() {
        // A withheld (deduped) frame has empty bytes — cropping nothing and
        // returning a blank image would look like a real answer.
        let mut sessions = UiSessionManager::default();
        let revision = sessions
            .record_state(CapturedUiState::fixture(root("Notes")))
            .unwrap();
        let err = sessions.zoom_region(
            &revision.session_id,
            &revision.lineage_id,
            revision.revision,
            Rect {
                x: 0,
                y: 0,
                width: 10,
                height: 10,
            },
        );
        assert!(matches!(err, Err(SessionError::PixelSurfaceMissing)));
    }

    #[test]
    fn recording_state_issues_a_revision_and_model_turn_bound_single_use_token() {
        let mut sessions = UiSessionManager::default();
        let state = sessions
            .record_state(CapturedUiState::fixture(root("Notes")))
            .expect("record state");

        assert_eq!(state.revision, 1);
        assert_eq!(state.tree.nodes.len(), 1);
        assert!(!state.turn_token.is_empty());
        assert_eq!(
            state
                .instruction_pack
                .as_ref()
                .expect("bundle-matched built-in instruction pack")
                .bundle_id,
            "com.apple.Notes"
        );

        let handle = state.tree.nodes[0].handle.clone();
        let request = ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Element {
                handle: handle.clone(),
            },
            action: UiAction::Click {
                button: None,
                count: None,
            },
            strategy: ActionStrategy::Semantic,
        };
        assert!(matches!(
            sessions.prepare_action(&request, "another-turn"),
            Err(SessionError::TurnBindingMismatch)
        ));
        sessions
            .prepare_action(&request, "turn:test")
            .expect("fresh token");
        assert!(matches!(
            sessions.prepare_action(&request, "turn:test"),
            Err(SessionError::TurnTokenConsumed)
        ));
    }

    #[test]
    fn a_new_reference_for_the_same_element_is_not_a_change() {
        let mut sessions = UiSessionManager::default();
        let mut observed = root("Notes");
        sessions
            .record_state(CapturedUiState::fixture(observed.clone()))
            .expect("first capture");
        observed.element_ref = ElementRef("another-read".into());
        let second = sessions
            .record_state(CapturedUiState::fixture(observed))
            .expect("second capture");
        let diff = second.diff.expect("comparison to first capture");
        assert!(diff.added.is_empty());
        assert!(diff.removed.is_empty());
        assert!(diff.updated.is_empty());
    }

    #[test]
    fn rotating_uia_refs_preserve_duplicate_nodes_and_real_changes() {
        let mut sessions = UiSessionManager::default();
        let mut observed = root("Notes");
        observed.children = Some(vec![root("unnamed-button"), root("unnamed-button")]);
        sessions
            .record_state(CapturedUiState::fixture(observed.clone()))
            .unwrap();
        observed.element_ref = ElementRef("new-uia-root".into());
        for (index, child) in observed.children.as_mut().unwrap().iter_mut().enumerate() {
            child.element_ref = ElementRef(format!("new-uia-{index}"));
        }
        let unchanged = sessions
            .record_state(CapturedUiState::fixture(observed.clone()))
            .unwrap();
        let diff = unchanged.diff.unwrap();
        assert!(diff.added.is_empty() && diff.removed.is_empty() && diff.updated.is_empty());
        observed.children.as_mut().unwrap()[1].is_enabled = false;
        let changed = sessions
            .record_state(CapturedUiState::fixture(observed))
            .unwrap();
        let diff = changed.diff.unwrap();
        assert!(diff.added.is_empty() && diff.removed.is_empty());
        assert_eq!(diff.updated.len(), 1);
        assert!(!diff.updated[0].is_enabled);
    }

    #[test]
    fn consecutive_states_publish_a_deterministic_tree_diff() {
        let mut sessions = UiSessionManager::default();
        let mut first_root = root("Notes");
        let mut save = root("Save");
        save.automation_id = Some("save".into());
        save.control_type = Some("button".into());
        first_root.children = Some(vec![save.clone()]);
        sessions
            .record_state(CapturedUiState::fixture(first_root))
            .expect("first state");

        save.is_enabled = false;
        let mut cancel = root("Cancel");
        cancel.automation_id = Some("cancel".into());
        cancel.control_type = Some("button".into());
        let mut second_root = root("Notes");
        second_root.children = Some(vec![save, cancel]);
        let second = sessions
            .record_state(CapturedUiState::fixture(second_root))
            .expect("second state");

        let diff = second.diff.expect("diff from previous revision");
        assert_eq!(diff.from_revision, 1);
        assert_eq!(diff.to_revision, 2);
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.updated.len(), 1);
        assert!(diff.removed.is_empty());
        assert_eq!(diff.added[0].automation_id.as_deref(), Some("cancel"));
        assert_eq!(diff.updated[0].automation_id.as_deref(), Some("save"));
    }

    #[test]
    fn expansion_pages_children_from_the_canonical_tree_not_the_model_projection() {
        let mut parent = root("Notes");
        parent.children = Some(
            (0..300)
                .map(|index| {
                    let mut child = root(&format!("Row {index}"));
                    child.automation_id = Some(format!("row-{index}"));
                    child.control_type = Some("row".into());
                    child
                })
                .collect(),
        );
        let mut capture = CapturedUiState::fixture(parent);
        capture.max_nodes = 1;
        let mut sessions = UiSessionManager::default();
        let state = sessions.record_state(capture).expect("state");

        assert_eq!(state.tree.nodes.len(), 1);
        assert!(state.tree.truncated);
        let first = sessions
            .expand_element(&state.tree.nodes[0].handle, None, 999)
            .expect("first page");
        assert_eq!(first.nodes.len(), 250);
        assert!(first.continuation_token.is_some());
        let second = sessions
            .expand_element(
                &state.tree.nodes[0].handle,
                first.continuation_token.as_deref(),
                250,
            )
            .expect("second page");
        assert_eq!(second.nodes.len(), 50);
        assert_eq!(second.continuation_token, None);
        assert_eq!(
            second.nodes[49].element.automation_id.as_deref(),
            Some("row-299")
        );
    }

    #[test]
    fn inspector_projection_materializes_beyond_the_model_node_limit() {
        let mut parent = root("Notes");
        parent.children = Some(
            (0..1_250)
                .map(|index| {
                    let mut child = root(&format!("Row {index}"));
                    child.automation_id = Some(format!("row-{index}"));
                    child.control_type = Some("row".into());
                    child
                })
                .collect(),
        );
        let mut capture = CapturedUiState::fixture(parent);
        capture.max_nodes = INSPECTOR_TREE_MAX_NODES;
        capture.projection = UiTreeProjectionKind::Inspector;
        let state = UiSessionManager::default()
            .record_state(capture)
            .expect("inspector state");

        assert_eq!(state.projection, UiTreeProjectionKind::Inspector);
        assert_eq!(state.tree.nodes.len(), 1_251);
        assert!(!state.tree.truncated);
    }

    #[test]
    fn session_flattens_and_releases_a_ten_thousand_level_tree_iteratively() {
        #[derive(Clone)]
        struct ChainNode(u32);

        let deep_root = tree_shape::walk_tree(
            &ChainNode(10_000),
            crate::automation::platform::shared::tree_shape::TreeBudget {
                max_nodes: 10_001,
                max_bytes: 64 * 1024 * 1024,
                ..crate::automation::platform::shared::tree_shape::TreeBudget::DEFAULT
            },
            &|node| root(&format!("Depth {}", node.0)),
            &|node, limit| {
                let child = (node.0 > 0).then(|| ChainNode(node.0 - 1));
                tree_shape::ChildPage::first(child.into_iter().collect(), limit)
            },
        )
        .roots
        .remove(0);
        let mut capture = CapturedUiState::fixture(deep_root);
        capture.max_nodes = INSPECTOR_TREE_MAX_NODES;
        capture.projection = UiTreeProjectionKind::Inspector;

        let state = UiSessionManager::default()
            .record_state(capture)
            .expect("deep state");

        assert_eq!(state.tree.nodes.len(), 10_001);
        assert_eq!(state.tree.nodes.last().unwrap().parent_index, Some(9_999));
    }

    #[test]
    fn query_searches_the_canonical_tree_and_returns_current_revision_handles() {
        let mut parent = root("Notes");
        parent.children = Some(
            (0..20)
                .map(|index| {
                    let mut child = root(&format!("Row {index}"));
                    child.automation_id = Some(format!("row-{index}"));
                    child.control_type = Some("row".into());
                    child
                })
                .collect(),
        );
        let mut capture = CapturedUiState::fixture(parent);
        capture.max_nodes = 1;
        let mut sessions = UiSessionManager::default();
        let state = sessions.record_state(capture).expect("state");

        let matches = sessions
            .query_elements(
                &state.session_id,
                &state.lineage_id,
                state.revision,
                &crate::automation::types::Locator {
                    automation_id: Some("row-19".into()),
                    ..Default::default()
                },
                10,
            )
            .expect("query");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].handle.index, 20);
        assert_eq!(matches[0].handle.revision, state.revision);
    }

    #[test]
    fn stale_handle_refetches_only_on_one_structural_match() {
        let mut first_root = root("Notes");
        let mut save = root("Save");
        save.automation_id = Some("save".into());
        save.control_type = Some("button".into());
        first_root.children = Some(vec![save.clone()]);
        let mut sessions = UiSessionManager::default();
        let first = sessions
            .record_state(CapturedUiState::fixture(first_root))
            .unwrap();
        let stale_handle = first.tree.nodes[1].handle.clone();

        save.bounding_rect = Some(crate::automation::types::Rect {
            x: 300,
            y: 200,
            width: 80,
            height: 30,
        });
        let mut second_root = root("Notes");
        second_root.children = Some(vec![save]);
        let second = sessions
            .record_state(CapturedUiState::fixture(second_root))
            .unwrap();
        let prepared = sessions
            .prepare_action(
                &ActionRequest {
                    turn_token: second.turn_token,
                    target: ActionTarget::Element {
                        handle: stale_handle,
                    },
                    action: UiAction::Click {
                        button: None,
                        count: None,
                    },
                    strategy: ActionStrategy::Semantic,
                },
                "turn:test",
            )
            .unwrap();

        assert_eq!(prepared.refetched_from_revision, Some(1));
        assert_eq!(
            prepared.element.unwrap().automation_id.as_deref(),
            Some("save")
        );
    }

    #[test]
    fn stale_handle_refetch_rejects_ambiguous_fingerprints() {
        let mut first_root = root("Notes");
        let mut save = root("Save");
        save.automation_id = Some("save".into());
        save.control_type = Some("button".into());
        first_root.children = Some(vec![save.clone()]);
        let mut sessions = UiSessionManager::default();
        let first = sessions
            .record_state(CapturedUiState::fixture(first_root))
            .unwrap();
        let stale_handle = first.tree.nodes[1].handle.clone();

        let mut second_root = root("Notes");
        second_root.children = Some(vec![save.clone(), save]);
        let second = sessions
            .record_state(CapturedUiState::fixture(second_root))
            .unwrap();
        let error = sessions
            .prepare_action(
                &ActionRequest {
                    turn_token: second.turn_token,
                    target: ActionTarget::Element {
                        handle: stale_handle,
                    },
                    action: UiAction::Click {
                        button: None,
                        count: None,
                    },
                    strategy: ActionStrategy::Semantic,
                },
                "turn:test",
            )
            .unwrap_err();

        assert_eq!(error, SessionError::StaleElementAmbiguous);
    }

    #[test]
    fn stale_handle_refetch_rejects_missing_fingerprint() {
        let mut first_root = root("Notes");
        let mut save = root("Save");
        save.automation_id = Some("save".into());
        save.control_type = Some("button".into());
        first_root.children = Some(vec![save]);
        let mut sessions = UiSessionManager::default();
        let first = sessions
            .record_state(CapturedUiState::fixture(first_root))
            .unwrap();
        let stale_handle = first.tree.nodes[1].handle.clone();

        let second = sessions
            .record_state(CapturedUiState::fixture(root("Notes")))
            .unwrap();
        let error = sessions
            .prepare_action(
                &ActionRequest {
                    turn_token: second.turn_token,
                    target: ActionTarget::Element {
                        handle: stale_handle,
                    },
                    action: UiAction::Click {
                        button: None,
                        count: None,
                    },
                    strategy: ActionStrategy::Semantic,
                },
                "turn:test",
            )
            .unwrap_err();

        assert_eq!(error, SessionError::StaleElementNotFound);
    }

    fn button(name: &str, reference: &str) -> ElementInfo {
        let mut element = root(name);
        element.element_ref = ElementRef(reference.into());
        element.automation_id = None;
        element.control_type = Some("button".into());
        element
    }

    fn window_with(children: Vec<ElementInfo>) -> CapturedUiState {
        let mut window = root("Notes");
        window.children = Some(children);
        CapturedUiState::fixture(window)
    }

    fn click(token: &str, handle: &ElementHandle) -> ActionRequest {
        ActionRequest {
            turn_token: token.into(),
            target: ActionTarget::Element {
                handle: handle.clone(),
            },
            action: UiAction::Click {
                button: None,
                count: None,
            },
            strategy: ActionStrategy::Semantic,
        }
    }

    /// Two rows have the same delete button. When one row goes, the button that
    /// is left matches the old handle, but it may be the other one.
    #[test]
    fn a_handle_is_not_moved_to_the_last_of_several_equal_elements() {
        let a = || button("Delete", "row-a");
        let b = || button("Delete", "row-b");
        for revisions in [
            vec![vec![a(), b()], vec![b()]],
            // The handle was given out before the second one appeared.
            vec![vec![a()], vec![a(), b()], vec![b()]],
            // Or while neither was there.
            vec![vec![a()], vec![], vec![b()]],
        ] {
            let mut sessions = UiSessionManager::default();
            let mut states = revisions
                .into_iter()
                .map(|children| sessions.record_state(window_with(children)).unwrap())
                .collect::<Vec<_>>();
            let last = states.pop().unwrap();
            let old = &states[0].tree.nodes[1].handle;
            assert_eq!(
                sessions
                    .prepare_action(&click(&last.turn_token, old), "turn:test")
                    .unwrap_err(),
                SessionError::StaleElementAmbiguous
            );
            // Nothing was spent: the element can be chosen again right away.
            let chosen = &last.tree.nodes[1].handle;
            let prepared = sessions
                .prepare_action(&click(&last.turn_token, chosen), "turn:test")
                .unwrap();
            assert_eq!(prepared.element.unwrap().element_ref.0, "row-b");
        }
    }

    #[test]
    fn a_handle_does_not_move_to_the_row_that_took_the_place_of_its_own() {
        let row = |title: &str| {
            let mut row = button(title, title);
            row.control_type = Some("row".into());
            row.name = None;
            let mut label = button(title, &format!("label-{title}"));
            label.control_type = Some("text".into());
            let mut actions = button("actions", "actions");
            actions.name = None;
            actions.control_type = Some("group".into());
            actions.children = Some(vec![button("Edit", "edit"), button("Delete", title)]);
            row.children = Some(vec![label, actions]);
            row
        };
        let list = |rows: Vec<ElementInfo>| {
            let mut list = button("Invoices", "list");
            list.control_type = Some("list".into());
            list.children = Some(rows);
            window_with(vec![list])
        };
        for (after, moved) in [
            (vec![row("B")], true),
            // Only more than before: the row is still there.
            (vec![button("Note", "note"), row("A")], false),
        ] {
            let mut sessions = UiSessionManager::default();
            let first = sessions.record_state(list(vec![row("A")])).unwrap();
            let last = sessions.record_state(list(after)).unwrap();
            let delete = |state: &UiStateRevision| {
                let node = state
                    .tree
                    .nodes
                    .iter()
                    .find(|node| node.element.name.as_deref() == Some("Delete"));
                node.unwrap().handle.clone()
            };
            let result =
                sessions.prepare_action(&click(&last.turn_token, &delete(&first)), "turn:test");
            assert_eq!(
                result.err(),
                moved.then_some(SessionError::StaleElementAmbiguous)
            );
            if moved {
                // The new row's own handle works with the same token.
                sessions
                    .prepare_action(&click(&last.turn_token, &delete(&last)), "turn:test")
                    .unwrap();
            }
        }
    }

    /// The name of a row can stand in a part of the same kind as the part that
    /// holds the button, or be a button itself.
    #[test]
    fn a_row_is_told_apart_by_parts_of_any_kind() {
        let part = |kind: &str, children: Vec<ElementInfo>| {
            let mut part = button("", kind);
            part.name = None;
            part.control_type = Some(kind.into());
            part.children = Some(children);
            part
        };
        let text = |title: &str| {
            let mut text = button(title, title);
            text.control_type = Some("text".into());
            text
        };
        let delete = || button("Delete", "delete");
        let layouts: [&dyn Fn(&str) -> Vec<ElementInfo>; 7] = [
            &|title| {
                vec![part(
                    "AXRow",
                    vec![
                        part("AXCell", vec![text(title)]),
                        part("AXCell", vec![delete()]),
                    ],
                )]
            },
            &|title| {
                vec![part(
                    "AXGroup",
                    vec![
                        part("AXGroup", vec![text(title)]),
                        part("AXGroup", vec![delete()]),
                    ],
                )]
            },
            // A picture beside the button is no name of the row.
            &|title| {
                vec![part(
                    "table row",
                    vec![
                        part("table cell", vec![text(title)]),
                        part("table cell", vec![text("trash"), delete()]),
                    ],
                )]
            },
            &|title| vec![part("ListItem", vec![button(title, title), delete()])],
            // Cells without a row around them.
            &|title| {
                vec![
                    part("DataItem", vec![text(title)]),
                    part("DataItem", vec![delete()]),
                ]
            },
            // `Edit` beside `Delete` does not name the row either.
            &|title| {
                vec![
                    part("DataItem", vec![text(title)]),
                    part("DataItem", vec![button("Edit", "edit"), delete()]),
                ]
            },
            &|title| {
                vec![part(
                    "DataItem",
                    vec![
                        part("DataItem", vec![text(title)]),
                        part("DataItem", vec![button("Edit", "edit"), delete()]),
                    ],
                )]
            },
        ];
        for (layout, row) in layouts.iter().enumerate() {
            for (after, moved) in [("A", false), ("B", true)] {
                let mut sessions = UiSessionManager::default();
                let first = sessions.record_state(window_with(row("A"))).unwrap();
                let last = sessions.record_state(window_with(row(after))).unwrap();
                let old = first
                    .tree
                    .nodes
                    .iter()
                    .find(|node| node.element.name.as_deref() == Some("Delete"))
                    .unwrap();
                assert_eq!(
                    sessions
                        .prepare_action(&click(&last.turn_token, &old.handle), "turn:test")
                        .err(),
                    moved.then_some(SessionError::StaleElementAmbiguous),
                    "layout {layout} after {after}"
                );
            }
        }
    }

    #[test]
    fn a_control_outlives_the_other_rows_of_its_list() {
        let row = |title: &str| {
            let mut row = button(title, title);
            row.control_type = Some("row".into());
            row.children = Some(vec![button(&format!("Open {title}"), title)]);
            row
        };
        let mut sessions = UiSessionManager::default();
        let first = sessions
            .record_state(window_with(vec![row("A"), row("B")]))
            .unwrap();
        let last = sessions
            .record_state(window_with(vec![row("C"), row("B")]))
            .unwrap();
        let old = &first.tree.nodes[4];
        assert_eq!(old.element.name.as_deref(), Some("Open B"));
        let prepared = sessions
            .prepare_action(&click(&last.turn_token, &old.handle), "turn:test")
            .unwrap();
        assert_eq!(prepared.element.unwrap().element_ref.0, "B");
    }

    #[test]
    fn a_question_that_was_replaced_takes_its_buttons_along() {
        let dialog = |question: &str| {
            let mut text = button(question, "question");
            text.control_type = Some("text".into());
            window_with(vec![
                text,
                button("Delete", "delete"),
                button("Cancel", "cancel"),
            ])
        };
        let mut sessions = UiSessionManager::default();
        let first = sessions.record_state(dialog("Delete draft?")).unwrap();
        let last = sessions.record_state(dialog("Delete account?")).unwrap();
        assert_eq!(
            sessions
                .prepare_action(
                    &click(&last.turn_token, &first.tree.nodes[2].handle),
                    "turn:test"
                )
                .unwrap_err(),
            SessionError::StaleElementAmbiguous
        );
    }

    #[test]
    fn a_large_part_of_the_window_does_not_count_as_the_surroundings_of_a_control() {
        let window = |clock: &str| {
            let mut toolbar = button("Toolbar", "toolbar");
            toolbar.children = Some(vec![button("Save", "save")]);
            let mut log = button("Log", "log");
            log.children = Some(
                (0..SURROUNDINGS_MAX_NODES)
                    .map(|line| button(&format!("{clock} {line}"), &format!("line-{line}")))
                    .collect(),
            );
            window_with(vec![toolbar, log])
        };
        let mut sessions = UiSessionManager::default();
        let first = sessions.record_state(window("10:00")).unwrap();
        let last = sessions.record_state(window("10:01")).unwrap();
        let prepared = sessions
            .prepare_action(
                &click(&last.turn_token, &first.tree.nodes[2].handle),
                "turn:test",
            )
            .unwrap();
        assert_eq!(prepared.element.unwrap().element_ref.0, "save");
    }

    #[test]
    fn a_tree_that_was_not_read_to_the_end_proves_no_element_unique() {
        for (first_cut, second_cut) in [(true, false), (false, true)] {
            let capture = |cut: bool| {
                let mut capture = window_with(vec![button("Save", "save")]);
                capture.cut = cut.then_some(TreeCut::TimeBudget);
                capture
            };
            let mut sessions = UiSessionManager::default();
            let first = sessions.record_state(capture(first_cut)).unwrap();
            let second = sessions.record_state(capture(second_cut)).unwrap();
            assert_eq!(
                sessions
                    .prepare_action(
                        &click(&second.turn_token, &first.tree.nodes[1].handle),
                        "turn:test"
                    )
                    .unwrap_err(),
                SessionError::StaleElementAmbiguous
            );
        }
    }

    #[test]
    fn a_query_starts_where_it_is_told_and_goes_no_deeper() {
        let panel = |id: &str, buttons: Vec<ElementInfo>| {
            let mut panel = button(id, id);
            panel.control_type = Some("group".into());
            panel.children = Some(buttons);
            panel
        };
        let mut nested = panel("inner", vec![button("Save", "b-deep")]);
        nested.process_id = Some(7);
        let mut sessions = UiSessionManager::default();
        let state = sessions
            .record_state(window_with(vec![
                panel("a", vec![button("Save", "a-save")]),
                panel("b", vec![button("Save", "b-save"), nested]),
            ]))
            .unwrap();
        let mut find = |locator: Locator, limit: usize| {
            sessions
                .query_elements(
                    &state.session_id,
                    &state.lineage_id,
                    state.revision,
                    &locator,
                    limit,
                )
                .map(|nodes| {
                    nodes
                        .into_iter()
                        .map(|node| node.element.element_ref.0)
                        .collect::<Vec<_>>()
                })
        };
        let save = |from: Option<&str>, depth: Option<u32>| Locator {
            name: Some("Save".into()),
            from: from.map(|from| ElementRef(from.into())),
            depth,
            ..Default::default()
        };
        // The scope comes before the limit.
        assert_eq!(find(save(Some("b"), None), 1).unwrap(), vec!["b-save"]);
        assert_eq!(
            find(save(Some("b"), None), 9).unwrap(),
            vec!["b-save", "b-deep"]
        );
        assert_eq!(find(save(Some("b"), Some(1)), 9).unwrap(), vec!["b-save"]);
        assert_eq!(
            find(save(None, Some(2)), 9).unwrap(),
            vec!["a-save", "b-save"]
        );
        let everything = |depth| Locator {
            depth: Some(depth),
            ..Default::default()
        };
        assert_eq!(find(everything(0), 9).unwrap(), vec!["ref:Notes"]);
        assert_eq!(find(everything(1), 9).unwrap().len(), 3);
        // A start that is not there finds nothing, not everything.
        assert_eq!(
            find(save(Some("gone"), None), 9).unwrap_err(),
            SessionError::StaleElementNotFound
        );
        let of_process = |process_id| Locator {
            process_id: Some(process_id),
            ..Default::default()
        };
        assert_eq!(find(of_process(7), 9).unwrap(), vec!["inner"]);
        assert!(find(of_process(1234), 9).unwrap().is_empty());
    }

    #[test]
    fn a_tree_that_stopped_early_says_so_even_when_all_of_it_is_shown() {
        let mut capture = CapturedUiState::fixture(root("Notes"));
        capture.cut = Some(TreeCut::DepthLimit);
        capture.max_depth = Some(1);
        let state = UiSessionManager::default().record_state(capture).unwrap();
        assert_eq!((state.tree.nodes.len(), state.tree.total_nodes), (1, 1));
        assert!(state.tree.truncated);
        assert_eq!(
            serde_json::to_value(&state.truncation).unwrap(),
            serde_json::json!([{
                "reason": "depthLimit",
                "materializedNodes": 1,
                "omittedNodes": 0,
                "omittedUnknown": true,
            }])
        );
        let whole = UiSessionManager::default()
            .record_state(CapturedUiState::fixture(root("Notes")))
            .unwrap();
        assert!(!whole.tree.truncated && whole.truncation.is_empty());
    }

    #[test]
    fn a_different_budget_does_not_look_like_a_different_window() {
        let rows = || (0..6).map(|n| button(&format!("Row {n}"), &format!("r{n}")));
        let mut sessions = UiSessionManager::default();
        let mut small = window_with(rows().collect());
        small.max_nodes = 2;
        sessions.record_state(small).unwrap();
        let same = sessions
            .record_state(window_with(rows().collect()))
            .unwrap()
            .diff
            .unwrap();
        assert!(same.added.is_empty() && same.removed.is_empty() && same.updated.is_empty());

        // Nothing can be said about nodes the other read did not reach.
        for (cut, max_depth) in [(TreeCut::DepthLimit, Some(1)), (TreeCut::TimeBudget, None)] {
            let mut partial = CapturedUiState::fixture(root("Notes"));
            partial.cut = Some(cut);
            partial.max_depth = max_depth;
            assert!(sessions.record_state(partial).unwrap().diff.is_none());
            assert!(sessions
                .record_state(window_with(rows().collect()))
                .unwrap()
                .diff
                .is_none());
        }
    }

    #[test]
    fn a_node_inserted_first_is_the_only_difference() {
        let mut sessions = UiSessionManager::default();
        let mut panel = button("Panel", "panel");
        panel.children = Some(vec![button("Save", "save")]);
        sessions
            .record_state(window_with(vec![panel.clone()]))
            .unwrap();
        let diff = sessions
            .record_state(window_with(vec![button("Banner", "banner"), panel]))
            .unwrap()
            .diff
            .unwrap();
        assert_eq!(
            diff.added
                .iter()
                .map(|one| one.name.as_deref())
                .collect::<Vec<_>>(),
            vec![Some("Banner")]
        );
        assert!(diff.removed.is_empty() && diff.updated.is_empty());
    }

    #[test]
    fn one_enormous_text_is_shortened_and_marked_without_losing_the_element() {
        // Each of these takes six bytes in JSON and three in memory, or two
        // and one. Cutting between bytes would not even be a string.
        let long = "\u{1}".repeat(100_000) + &"\u{4f60}\"".repeat(100_000);
        let mut editor = button(&long, "editor");
        editor.automation_id = Some("editor".into());
        let children = vec![editor, button("Save", "save"), button("Close", "close")];
        let mut sessions = UiSessionManager::default();
        let state = sessions.record_state(window_with(children)).unwrap();
        assert!(serde_json::to_vec(&state.tree.nodes).unwrap().len() <= MODEL_TREE_MAX_BYTES + 8);
        // The nodes after it are still there.
        assert_eq!(state.tree.nodes.len(), 4);
        assert!(state.tree.truncated);
        assert_eq!(state.truncation[0].reason, "textClipped");
        let shown = state.tree.nodes[1].element.name.clone().unwrap();
        assert!(shown.ends_with('\u{2026}'));
        assert!(long.starts_with(shown.trim_end_matches('\u{2026}')));

        // The handle still means the element with its whole text.
        let prepared = sessions
            .prepare_action(
                &click(&state.turn_token, &state.tree.nodes[1].handle),
                "turn:test",
            )
            .unwrap();
        assert_eq!(prepared.element.unwrap().name.unwrap(), long);

        let alone = UiSessionManager::default()
            .record_state(CapturedUiState::fixture(button(
                &"x".repeat(524_288),
                "editor",
            )))
            .unwrap();
        assert_eq!(alone.tree.nodes.len(), 1);
        assert!(alone.tree.truncated);
        assert!(serde_json::to_vec(&alone.tree.nodes).unwrap().len() <= MODEL_TREE_MAX_BYTES);
    }

    #[test]
    fn a_page_of_long_texts_is_split_by_size_too() {
        let rows = (0..8)
            .map(|n| button(&format!("{n}{}", "x".repeat(60_000)), &format!("r{n}")))
            .collect();
        let mut capture = window_with(rows);
        capture.max_nodes = 1;
        let mut sessions = UiSessionManager::default();
        let state = sessions.record_state(capture).unwrap();
        let mut token = None;
        let mut seen = Vec::new();
        loop {
            let page = sessions
                .expand_element(&state.tree.nodes[0].handle, token.as_deref(), 250)
                .unwrap();
            assert!(serde_json::to_vec(&page.nodes).unwrap().len() <= MODEL_TREE_MAX_BYTES + 8);
            seen.extend(
                page.nodes
                    .into_iter()
                    .map(|node| node.element.element_ref.0),
            );
            token = page.continuation_token;
            if token.is_none() {
                break;
            }
        }
        assert_eq!(seen, (0..8).map(|n| format!("r{n}")).collect::<Vec<_>>());
    }

    #[test]
    fn a_thousand_sessions_do_not_stay_after_their_run() {
        let control = super::super::execution::ExecutionControl::default();
        control.begin_run("run".into(), "chat".into(), "turn".into());
        let run = control.admit(Some("chat"), Some("turn"), true).unwrap();
        let mut sessions = UiSessionManager::default();
        for index in 0..1_000 {
            let mut capture = CapturedUiState::fixture(root("Notes"));
            capture.session_id = format!("s{index}");
            run.deliver(|| sessions.record_state(capture).unwrap());
        }
        // All of them are in use, so none may be taken away.
        sessions.prune();
        assert_eq!(sessions.sessions.len(), 1_000);
        control.revoke_run("run");
        sessions.prune();
        assert!(sessions.sessions.is_empty() && sessions.tokens.is_empty());
    }

    #[test]
    fn only_unused_sessions_make_room_and_the_oldest_go_first() {
        let mut sessions = UiSessionManager::default();
        for index in 0..4 {
            let mut capture = CapturedUiState::fixture(root("Notes"));
            capture.session_id = format!("s{index}");
            capture.screenshot = Some(png_shot(64, 64));
            sessions.record_state(capture).unwrap();
        }
        let now = Instant::now() + SESSION_IN_USE + Duration::from_secs(10);
        for (id, age) in [("s0", 40), ("s1", 60), ("s2", 20), ("s3", 0)] {
            sessions.sessions.get_mut(id).unwrap().last_used =
                now - SESSION_IN_USE - Duration::from_secs(age);
        }
        let one = sessions.sessions["s0"].bytes();
        sessions.prune_at(now, 4 * one);
        assert_eq!(sessions.sessions.len(), 4);
        sessions.prune_at(now, 2 * one);
        assert!(sessions.holds("s2") && sessions.holds("s3"));
        assert_eq!(sessions.sessions.len(), 2);
        // The last one is in use, whatever it costs.
        sessions.prune_at(now, 0);
        assert!(sessions.holds("s3"));
        assert_eq!(sessions.sessions.len(), 1);
        sessions.prune_at(now + SESSION_IDLE_LIMIT, usize::MAX);
        assert!(sessions.sessions.is_empty());
    }

    #[test]
    fn looking_into_a_session_keeps_it() {
        let mut sessions = UiSessionManager::default();
        let state = sessions
            .record_state(CapturedUiState::fixture(root("Notes")))
            .unwrap();
        let old = Instant::now().checked_sub(SESSION_IN_USE * 2).unwrap();
        sessions
            .sessions
            .get_mut(&state.session_id)
            .unwrap()
            .last_used = old;
        sessions
            .query_elements(
                &state.session_id,
                &state.lineage_id,
                state.revision,
                &Locator::default(),
                1,
            )
            .unwrap();
        sessions.prune_at(Instant::now(), 0);
        assert!(sessions.holds(&state.session_id));
    }

    #[test]
    fn every_pixel_of_a_frame_lands_inside_its_window() {
        for (origin, logical, pixels) in [
            (0, 100, 200),
            (-1512, 1512, 3024),
            (-7, 101, 151),
            (3, 101, 101),
            (-1920, 1279, 853),
            (5, 1, 2),
        ] {
            let surface = UiSurface {
                window_id: Some(1),
                display_id: None,
                logical_bounds: Rect {
                    x: origin,
                    y: origin,
                    width: logical,
                    height: logical,
                },
                pixel_width: pixels,
                pixel_height: pixels,
                scale_factor: 1.0,
                coordinate_space: CoordinateSpace::ScreenshotPixels,
            };
            let mut previous = i32::MIN;
            for pixel in 0..pixels as i32 {
                let at = pixel_to_global_point(&surface, Point { x: pixel, y: pixel }).unwrap();
                assert!((origin..origin + logical).contains(&at.x), "{pixel} {at:?}");
                assert!(at.x >= previous && at.x == at.y);
                previous = at.x;
            }
        }
    }

    #[test]
    fn a_zoom_covers_what_was_asked_on_both_axes() {
        // 3024x1964 shown as 1280x831: the axes do not shrink by one ratio.
        assert_eq!(source_span(0, 1280, 3024, 1280), (0, 3024));
        assert_eq!(source_span(0, 831, 1964, 831), (0, 1964));
        assert_eq!(source_span(830, 1, 1964, 831), (1961, 3));
        let mut sessions = UiSessionManager::default();
        let mut capture = CapturedUiState::fixture(root("Notes"));
        capture.screenshot = Some(png_shot(128, 83));
        capture.zoom_source = Some(png_shot(302, 196));
        let state = sessions.record_state(capture).unwrap();
        // One pixel wide and full height: the width says nothing about the ratio.
        let zoom = sessions
            .zoom_region(
                &state.session_id,
                &state.lineage_id,
                state.revision,
                Rect {
                    x: 3,
                    y: 0,
                    width: 1,
                    height: 83,
                },
            )
            .unwrap();
        assert_eq!(zoom.screenshot.height, 196);
        let bottom = f64::from(zoom.screenshot.height) / zoom.scale;
        assert!((bottom - 83.0).abs() < 1.0, "{bottom}");
    }

    #[test]
    fn a_locator_names_an_application_by_one_property() {
        let app = ResolvedApplication {
            bundle_id: Some("com.apple.Notes".into()),
            path: Some("/System/Applications/Notes.app".into()),
            display_name: "Notes".into(),
            process_id: 42,
        };
        let by_bundle = |id: &str| AppLocator::BundleId {
            bundle_id: id.into(),
        };
        assert!(by_bundle("com.apple.notes").names(&app));
        assert!(!by_bundle("com.apple.Mail").names(&app));
        assert!(AppLocator::Path {
            path: "/System/Applications/Notes.app".into()
        }
        .names(&app));
        assert!(!AppLocator::DisplayName {
            display_name: "Note".into()
        }
        .names(&app));
        let bare = ResolvedApplication {
            bundle_id: None,
            ..app
        };
        assert!(!by_bundle("com.apple.notes").names(&bare));
    }

    #[test]
    fn pixel_surface_maps_retina_and_negative_display_origins() {
        let surface = UiSurface {
            window_id: Some(77),
            display_id: Some("2".into()),
            logical_bounds: crate::automation::types::Rect {
                x: -1512,
                y: 100,
                width: 1512,
                height: 982,
            },
            pixel_width: 3024,
            pixel_height: 1964,
            scale_factor: 2.0,
            coordinate_space: CoordinateSpace::ScreenshotPixels,
        };

        assert_eq!(
            pixel_to_global_point(&surface, Point { x: 1512, y: 982 }).unwrap(),
            Point { x: -756, y: 591 }
        );
        assert_eq!(
            pixel_to_global_point(&surface, Point { x: 3024, y: 0 }),
            Err(SessionError::PixelSurfaceMismatch)
        );
    }
}
