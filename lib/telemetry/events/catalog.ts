/**
 * Canonical telemetry event catalog (`TELEMETRY_EVENT_CATALOG`), event schema
 * types, and attribute validator (`validateTelemetryEventAttributes`).
 *
 * Defines every allowed product telemetry event name, its privacy category,
 * and strict per-attribute validation rules.
 */
import type { SupportReportSurface } from "@/lib/support-report/types"

import type { BehaviorTelemetryCategory } from "./settings"

type AiSurface = "chat" | "agent-team" | "workflow" | "connector"

/** The section kinds a conversation-list row can live in — the prefix of `conversationSectionKey`. */
export type ConversationListSectionKind =
  "pinned" | "folder" | "date" | "recent" | "workspace" | "agent" | "team" | "search"

export interface TelemetryEventCatalog {
  "chat.message.sent": {
    sessionId: string
    provider: string
    surface: AiSurface
  }
  "chat.turn.completed": {
    sessionId: string
    provider: string
    surface: AiSurface
    durationMs?: number
  }
  "chat.turn.failed": {
    sessionId: string
    provider?: string
    surface: AiSurface
    errorType?: string
    durationMs?: number
  }
  /**
   * Client-side chat turn SLO journey sample (ADR-0259).
   * Carries phase timings, terminal outcome, normalized failure class, and
   * visibility qualifiers — never prompt or response content.
   */
  "chat.turn.measured": {
    rail: string
    outcome: "completed" | "failed" | "cancelled"
    failureClass?: string
    hiddenBeforePaint: boolean
    firstVisibleSkippedReason?: string
    admissionMs?: number
    dispatchMs?: number
    firstChunkMs?: number
    firstVisibleTextMs?: number
    responseStreamMs?: number
    persistenceMs?: number
    turnMs: number
  }
  // --- Reference / citation lifecycle -------------------------------------
  // Attribute values are enums, ids and counts only — never a snapshot body,
  // a record title, or anything the user typed.
  /** A context chip was staged into the composer (a `@`/`⌘K` pick resolved). */
  "chat.reference.staged": {
    /** The referenced record's noun — `memory` / `session` / `message` / … */
    entityKind: string
    /** Where the pick happened. */
    via: "composer" | "palette" | "surface"
  }
  /**
   * A reference picker's search settled: what one query, of one kind, found.
   * The first of three questions the events answer — was it found, was it
   * delivered, can it be traced back — each with counts and enums only.
   */
  "chat.reference.searched": {
    entityKind: string
    /** Rows the picker could offer. */
    resultCount: number
    /** Whether the rows cover the history, or why not. */
    coverage: "complete" | "partial" | "indexing" | "failed"
    /** Answered from this device's history, by the paired host, or from the device's copy when the host could not answer. */
    reach: "local" | "host" | "device-copy"
    /** The recent list (nothing typed) or a typed query. */
    query: "empty" | "typed"
    /** From the query settling to the answer. */
    durationMs: number
  }
  /** A sent turn carried references. `kinds` is the sorted, `+`-joined ref kinds. */
  "chat.reference.sent": {
    kinds: string
    /** How many of the sent references were flagged stale at send time. */
    staleCount: number
    /** Context references (chips) the turn sent. */
    referenceCount: number
    /** Of those, how many bodies were cut to fit. */
    truncatedCount: number
    /** Of those, how many could not be checked against their record. */
    unverifiedCount: number
    /** From pressing send to handing the turn over: freshness checks and link previews. */
    prepareMs: number
    /** Submitted while a turn ran, so it waits in the follow-up queue. */
    queued: boolean
  }
  /** A queued follow-up that carried references left the queue. */
  "chat.reference.queue_settled": {
    /** Reached the model, went back to the composer, or was refused. */
    outcome: "delivered" | "put_back" | "failed"
    referenceCount: number
  }
  /** A jump to a cited or citing turn ended. */
  "chat.reference.jumped": {
    /** From a backlinks list, or a message link (a reference card's source, a shared link). */
    via: "backlink" | "permalink"
    outcome: "landed" | "missing" | "left" | "unavailable"
  }
  /** A chip rendered its "source changed" badge to the user. */
  "chat.reference.stale_shown": {
    entityKind: string
  }
  // --- Conversation list (desktop sidebar + mobile list) -------------------
  // Attribute values are ids and enums only: never a title, a query string, a
  // folder / preset name or anything else the user typed.
  /** A conversation was activated from the list. */
  "chat.list.opened": {
    sessionId: string
    /** How it was activated: a row click, Enter on the focused row, or the branch-lineage chip. */
    via: "click" | "keyboard" | "parent-link"
  }
  /** A new conversation was started from the list's primary action. */
  "chat.list.created": { kind: "direct" | "team" }
  /** A (debounced) search query produced results. Carries the query *length*, never its text. */
  "chat.list.searched": {
    /**
     * How far the search reached: `"title"` for the unwidened default (the
     * value the old two-state scope reported, kept so the metric stays
     * comparable), otherwise the widened axes joined with `+` —
     * `content`, `archived`, `allWorkspaces`. Built by
     * `lib/chat/conversation-search-scope.ts:describeConversationSearchScope`,
     * which never includes anything the user typed.
     */
    scope: string
    queryLength: number
    resultCount: number
    /** True when the content index reported more history than it searched. */
    truncated: boolean
  }
  /**
   * A row was moved to a new position inside a section: dragged by pointer or
   * keyboard, or stepped one place from its menu (Move up / Move down).
   */
  "chat.list.reordered": {
    section: ConversationListSectionKind
    from: number
    to: number
    size: number
    via: "pointer" | "keyboard" | "menu"
  }
  /** A per-row or bulk action from the row menu / selection toolbar. */
  "chat.list.row.action": {
    action:
      | "pin"
      | "unpin"
      | "archive"
      | "unarchive"
      | "delete"
      | "rename"
      | "assign-folder"
      | "unassign-folder"
      // Opening the multi-conversation share dialog from the selection
      // toolbar. Reported when the dialog is requested, not when a link is
      // minted — the share subsystem owns that half (ADR-0037).
      | "share"
      // One row's own read state, flipped from its menu.
      | "mark-read"
      | "mark-unread"
      // The whole conversation branched into a new one (`branchWholeConversation`).
      | "branch"
      // "Copy link to conversation" — private navigation, not a share link.
      | "copy-link"
      // The single-conversation export / share-link dialog was opened.
      | "export"
      // The live band's row actions (ADR-0270 §4).
      | "snooze"
      | "unsnooze"
      | "mark-handled"
    /** Rows affected — 1 for a row action, the selection size for a bulk one. */
    count: number
    bulk: boolean
  }
  /** A display / ordering knob in the list's view menu changed. */
  "chat.list.layout.changed": {
    setting: string
    /** Enum / boolean rendered as a string; array-valued settings report their size. */
    value: string
  }
  /** Active ⇄ archived switch. */
  "chat.list.view.changed": { view: "active" | "archived" }
  /** A folder or workspace / agent group was folded or unfolded. */
  "chat.list.section.toggled": { section: ConversationListSectionKind; collapsed: boolean }
  /** A quick filter changed. `facet` names the control, `activeCount` the filters now narrowing the list. */
  "chat.list.filtered": {
    facet: string
    activeCount: number
  }
  "voice.connection.ready": { provider: string; durationMs: number }
  "voice.first-audio": {
    provider: string
    eouToAudioMs: number
  }
  "voice.first-audible-audio": {
    provider: string
    eouToAudioMs: number
    eouToAudibleAudioMs: number
  }
  "voice.interrupted": { provider: string; playedMs: number }
  "voice.reconnect": {
    provider: string
    attempt: number
    outcome: "started" | "succeeded" | "failed"
  }
  "voice.tool.completed": {
    provider: string
    status: string
    durationMs: number
  }
  "voice.error": { provider: string; code: string }
  "workflow.run.started": { runId: string; trigger: string }
  "workflow.run.completed": { runId: string; durationMs?: number }
  "workflow.run.failed": { runId: string; durationMs?: number; errorCode?: string }
  "workflow.run.cancelled": { runId: string; durationMs?: number }
  "connector.message.received": { adapterId: string; platform: string }
  "connector.message.sent": {
    adapterId: string
    platform: string
    outcome: "succeeded" | "failed"
    errorCode?: string
  }
  "agent.teammate.started": { runId: string; teamId: string; role: string }
  "agent.teammate.completed": {
    runId: string
    teamId: string
    channel: "text" | "sidecar" | "external"
    durationMs?: number
  }
  "agent.teammate.failed": {
    runId: string
    teamId: string
    errorType: string
    durationMs?: number
  }
  // --- Shell / app usage ---------------------------------------------------
  // The product-analytics floor. Without a launch and a screen event there is
  // no active-user count, no retention curve and no version-adoption view —
  // every other event in this catalog describes *what* a session did without
  // anything describing *that* it happened.
  /** The app finished booting. Emitted once per app session, per shell. */
  "app.launched": {
    /** `tauri` | `browser` | `capacitor-ios` | `capacitor-android`. */
    runtime: string
    appVersion: string
    /** Active UI locale, e.g. `en` / `zh-CN`. */
    locale: string
    /** True when this install had never recorded a launch before. */
    firstLaunch: boolean
  }
  /**
   * A top-level route became visible. Carries the route path only — the app is
   * a fully static export with no dynamic segments, so a path is a route
   * pattern and never an id. Anything unexpected reports `other`.
   */
  "app.screen.viewed": { route: string }
  /**
   * Scalar Web Vitals only; no browser entries, DOM attribution, or URLs. One
   * `id` is one measurement, reported again as it updates: keep the latest per
   * id. A visit is the page load (`navigationKind` `hard`) or one in-app
   * navigation (`soft`); aggregate the two apart, each by its own `visitId`.
   */
  "app.web_vital": {
    name: string
    id: string
    value: number
    delta: number
    rating: string
    navigationType: string
    navigationKind: "hard" | "bfcache" | "soft"
    visitId: string
    route: string
    runtime: string
    appVersion: string
    /** Safe phase breakdown for slow INP samples; never DOM/user text. */
    interactionPhase?: "input-delay" | "processing" | "presentation"
  }
  /**
   * Per-visit Web Vitals summary with monotonic revision key so backends can
   * idempotently apply late CLS/INP revisions after a subsequent navigation
   * begins (ADR-0259).
   */
  "app.web_vital_visit": {
    visitId: string
    revision: number
    route: string
    navigationType: string
    navigationKind: "hard" | "bfcache" | "soft"
    runtime: string
    appVersion: string
    softNavigationSupported: boolean
    supportedMetrics: string
    measuredMetrics: string
    lcpMs?: number
    inpMs?: number
    cls?: number
    fcpMs?: number
    ttfbMs?: number
  }
  /**
   * Key business-view readiness duration. Finite view/action
   * enums only — never conversation titles, queries, or record ids.
   */
  "app.view.ready": {
    viewKind: "chat" | "search" | "inbox" | "workflow"
    actionKind: string
    outcome: "ready" | "empty" | "error" | "cancelled"
    durationMs: number
    route: string
    runtime: string
    hiddenDuringAttempt?: boolean
  }
  /**
   * Unified cross-shell startup summary. Separates cold/warm/BFCache
   * launches, clock source, foreground state, and first interactive readiness.
   */
  "app.boot.measured": {
    shell: "browser" | "tauri-webview" | "capacitor-webview"
    launchKind: "cold" | "warm" | "bfcache" | "reload"
    clockSource: "native" | "js-time-origin"
    durationMs: number
    firstInteractiveMs?: number
    hiddenDuringBoot: boolean
    initialRoute: string
  }
  /** A slash command ran from the composer. `command` is a registered name, never user text. */
  "app.command.executed": {
    command: string
    kind: "action" | "template"
    outcome: "succeeded" | "failed"
  }
  /** The unified ⌘K palette opened (ADR-0129). */
  "app.search.opened": {
    /** `shortcut` for the keybinding, `request` for a programmatic entry point. */
    via: string
    scope: string
    /** True when the opener seeded a query. Its text is never collected. */
    seeded: boolean
  }
  /** A palette result was chosen. Identifies the *kind* of result, never its label. */
  "app.search.activated": { kind: string; actionType: string }
  /** A marketplace plugin install finished (ADR-0026). */
  "app.plugin.installed": {
    outcome: "succeeded" | "cancelled" | "failed"
    /** Which stage produced the outcome, e.g. `install` / `config` / `permissions`. */
    stage?: string
  }
  // --- PWA install lifecycle (web shell only — Tauri/Capacitor never emit) ---
  /** The Settings → About install entry rendered its native-prompt button (a deferred `beforeinstallprompt` was captured). */
  "app.pwa.install.shown": Record<string, never>
  /** The browser's install dialog resolved `accepted`. Install itself is confirmed separately by `app.pwa.installed`. */
  "app.pwa.install.accepted": Record<string, never>
  /** The browser's install dialog resolved `dismissed`. */
  "app.pwa.install.dismissed": Record<string, never>
  /** `appinstalled` fired — the PWA reached the device's app list. */
  "app.pwa.installed": Record<string, never>
  "telemetry.preference.changed": { enabled: boolean }
  "telemetry.posthog.test": { source: "settings" }
  /** ADR-0090: an authoritative resolver decision drove an execution. */
  "agent.execution.resolved": {
    surface: string
    runtime: string
    routeKind: string
    executionKind: string
    legacyMigrated: boolean
  }
  "support.session.opened": { sessionId: string }
  "support.diagnostics.consent.changed": {
    enabled: boolean
    surface: "chat" | "settings"
  }
  "support.feedback.draft.opened": {
    surface: SupportReportSurface
    sessionId?: string
  }
  "support.feedback.draft.exported": {
    surface: SupportReportSurface
    channel: string
    sessionId?: string
  }
  // --- Right panel (Chat Dock & shared Context Workbench) ------------------
  // Closed-enum, zero-PII product analytics (ADR-0074). Never carry titles,
  // URLs, file paths, task/file ids, plugin ids, or raw error text.
  /** Visible right-panel entry shown to the user (denominator for entry CTR). */
  "right_panel.entry.exposed": {
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    entry: "header-toggle" | "tab-strip" | "new-tab" | "message-card" | "unavailable-recovery"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    layout: "desktop-narrow" | "desktop-wide" | "desktop-focus" | "mobile-sheet"
  }
  /** An explicit right-panel open/refresh attempt started (denominator for readiness rate). */
  "right_panel.attempt.started": {
    attemptId: string
    visitId: string
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    entry:
      | "header"
      | "shortcut"
      | "message"
      | "new-tab"
      | "command-palette"
      | "command-recent"
      | "auto-reveal"
      | "restore"
      | "reopen"
      | "manual-refresh"
      | "auto-refresh"
      | "other"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    layout: "desktop-narrow" | "desktop-wide" | "desktop-focus" | "mobile-sheet"
    warmth: "cold" | "warm"
  }
  /** Terminal outcome for one right-panel open/refresh attempt, paired by `attemptId`. */
  "right_panel.attempt.settled": {
    attemptId: string
    visitId: string
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    entry:
      | "header"
      | "shortcut"
      | "message"
      | "new-tab"
      | "command-palette"
      | "command-recent"
      | "auto-reveal"
      | "restore"
      | "reopen"
      | "manual-refresh"
      | "auto-refresh"
      | "other"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    layout: "desktop-narrow" | "desktop-wide" | "desktop-focus" | "mobile-sheet"
    warmth: "cold" | "warm"
    outcome:
      | "ready"
      | "unverified"
      | "empty"
      | "blocked"
      | "failed"
      | "timeout"
      | "cancelled"
      | "degraded"
      | "abandoned"
    reasonCode?:
      | "none"
      | "host-not-paired"
      | "host-offline"
      | "no-session"
      | "no-project"
      | "no-project-root"
      | "pro-ide-open-failed"
      | "runtime-error"
      | "iframe-blocked"
      | "network"
      | "not-authorized"
      | "not-found"
      | "provider-error"
      | "stale-cache-fallback"
      | "superseded"
      | "unmounted"
      | "other"
    durationMs: number
    hiddenDuringAttempt: boolean
    staleCacheShown?: boolean
  }
  /** Real value-action completion receipt (copy, export, download, comment, apply-change, refresh). */
  "right_panel.action.completed": {
    visitId: string
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    actionKind:
      | "copy"
      | "export"
      | "download"
      | "save-to-project"
      | "comment"
      | "apply-change"
      | "refresh"
      | "open-external"
    outcome: "succeeded" | "handed-off" | "cancelled" | "failed"
    confirmationKind?:
      "written" | "handed-off" | "provider-receipt" | "clipboard" | "applied" | "none"
    reasonCode?:
      | "none"
      | "host-not-paired"
      | "host-offline"
      | "no-session"
      | "no-project"
      | "no-project-root"
      | "pro-ide-open-failed"
      | "runtime-error"
      | "iframe-blocked"
      | "network"
      | "not-authorized"
      | "not-found"
      | "provider-error"
      | "stale-cache-fallback"
      | "superseded"
      | "unmounted"
      | "other"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    layout: "desktop-narrow" | "desktop-wide" | "desktop-focus" | "mobile-sheet"
    repeatInVisit: boolean
    returnVisit: boolean
  }
  /** User started a recovery action from an unavailable right-panel state. */
  "right_panel.recovery.started": {
    recoveryId: string
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    unavailableReason:
      | "host-not-paired"
      | "host-offline"
      | "no-session"
      | "no-project"
      | "no-project-root"
      | "provider-unavailable"
      | "other"
    recoveryKind: "pair" | "reconnect" | "configure-project" | "link-project" | "provider-auth"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
  }
  /** Original recovery target became available again (or failed/abandoned). */
  "right_panel.recovery.settled": {
    recoveryId: string
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    unavailableReason:
      | "host-not-paired"
      | "host-offline"
      | "no-session"
      | "no-project"
      | "no-project-root"
      | "provider-unavailable"
      | "other"
    recoveryKind: "pair" | "reconnect" | "configure-project" | "link-project" | "provider-auth"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    outcome: "recovered" | "failed" | "abandoned"
    durationMs: number
  }
  /** Separates layout restore, warm/cold content continuation, and explicit reopen. */
  "right_panel.continuity.recorded": {
    continuityKind: "layout-restore" | "content-continue" | "explicit-reopen"
    surface: "chat-dock" | "project-workbench" | "canvas-workbench" | "workflow-workbench"
    panelCategory:
      | "workspace"
      | "review"
      | "artifact"
      | "browser"
      | "document"
      | "sidechat"
      | "overview"
      | "comments"
      | "runs"
      | "plugin"
      | "other"
    drawerVisible: boolean
    warmth: "cold" | "warm"
    platform: "tauri" | "browser" | "capacitor-ios" | "capacitor-android"
    layout: "desktop-narrow" | "desktop-wide" | "desktop-focus" | "mobile-sheet"
  }
  // --- Settings task & discovery funnels -----------------------------------
  // Strictly closed enums, bucketed counts, and allowlisted section/control
  // ids. Raw search queries, old/new values, URLs, keys, and raw exception
  // text are forbidden.
  /** Canonical settings section view across desktop `/settings` and compact `/me/*`. */
  "settings.section.viewed": {
    sectionId: string
    shell: "desktop" | "compact"
    source: "sidebar" | "search" | "deep_link" | "mobile_me" | "redirect" | "initial"
    reachable: boolean
  }
  /** Settled settings search result bucket and latency across palette, sidebar, and `/me`. */
  "settings.search.completed": {
    surface: "global_search" | "settings_sidebar" | "mobile_me"
    hitBucket: "0" | "1" | "2_5" | "6_plus"
    durationMs: number
  }
  /** Settings search closed or cleared without activating any result. */
  "settings.search.abandoned": {
    surface: "global_search" | "settings_sidebar" | "mobile_me"
    hadHits: boolean
    durationMs: number
  }
  /** Control-level `?focus=` resolution outcome and latency. */
  "settings.control.focused": {
    sectionId: string
    controlId: string
    outcome: "found" | "not_found"
    durationMs: number
  }
  /** Unified save-vs-effective settlement signal for settings writes. */
  "settings.change.settled": {
    surface: "logs_draft" | "quick_toggle_data" | "quick_toggle_mobile" | "settings_action"
    outcome: "persisted" | "applied_restart_required" | "host_applied" | "sync_pending" | "failed"
    errorCode?: string
  }
  /** Provider first-setup funnel: started (F09, correlated via `beginTelemetryAttempt`). */
  "settings.provider.setup.started": {
    entry: "quick_add" | "custom_dialog" | "onboarding"
    presetCategory?: "china" | "global" | "proxy" | "custom"
  }
  /** Provider first-setup funnel: connection probe attempted. */
  "settings.provider.setup.tested": {
    entry: "quick_add" | "custom_dialog" | "onboarding"
    outcome: "succeeded" | "auth_error" | "network_error" | "config_blocked" | "failed"
    durationMs: number
  }
  /** Provider first-setup funnel: terminal save or abandonment outcome. */
  "settings.provider.setup.completed": {
    entry: "quick_add" | "custom_dialog" | "onboarding"
    outcome: "saved" | "failed" | "abandoned"
    testState: "passed" | "failed" | "skipped"
    durationMs: number
  }
  /** Settings profile transfer, section reset, global reset, and changed-item recovery outcome. */
  "settings.maintenance.completed": {
    operation:
      | "profile_export"
      | "profile_import"
      | "section_reset"
      | "reset_all"
      | "changed_item_reset"
      | "changed_group_reset"
    outcome: "succeeded" | "failed" | "invalid"
    appliedBucket?: "0" | "1" | "2_5" | "6_plus"
    skippedBucket?: "0" | "1" | "2_5" | "6_plus"
    errorCode?: string
  }
}

export type TelemetryEventName = keyof TelemetryEventCatalog

export type TelemetryAttributeRule =
  | { type: "string"; required?: boolean; maxLength?: number; enum?: readonly string[] }
  | { type: "number"; required?: boolean; min?: number; max?: number; integer?: boolean }
  | { type: "boolean"; required?: boolean }

export interface TelemetryEventDefinition {
  category: BehaviorTelemetryCategory
  /**
   * Runtime per-event field allowlist enforced before persistence and remote
   * fan-out. Any attribute not declared here — or failing its type/enum rule —
   * is rejected at the sender boundary rather than relying solely on compile-
   * time types or PII regexes.
   */
  attributes: Readonly<Record<string, TelemetryAttributeRule>>
}

const REQ_STR: TelemetryAttributeRule = { type: "string", required: true }
const OPT_STR: TelemetryAttributeRule = { type: "string" }
const REQ_NUM: TelemetryAttributeRule = { type: "number", required: true }
const OPT_NUM: TelemetryAttributeRule = { type: "number" }
const REQ_BOOL: TelemetryAttributeRule = { type: "boolean", required: true }
const OPT_BOOL: TelemetryAttributeRule = { type: "boolean" }
const reqEnum = (values: readonly string[]): TelemetryAttributeRule => ({
  type: "string",
  required: true,
  enum: values,
})
const optEnum = (values: readonly string[]): TelemetryAttributeRule => ({
  type: "string",
  enum: values,
})

const AI_SURFACES = ["chat", "agent-team", "workflow", "connector"] as const
const CONVERSATION_SECTIONS = [
  "pinned",
  "folder",
  "date",
  "recent",
  "workspace",
  "agent",
  "team",
  "search",
] as const
const SUPPORT_REPORT_SURFACES = ["chat", "mobile", "error-page", "notification", "tray"] as const
const ROW_ACTIONS = [
  "pin",
  "unpin",
  "archive",
  "unarchive",
  "delete",
  "rename",
  "assign-folder",
  "unassign-folder",
  "share",
  "mark-read",
  "mark-unread",
  "branch",
  "copy-link",
  "export",
  "snooze",
  "unsnooze",
  "mark-handled",
] as const

const RIGHT_PANEL_SURFACES = [
  "chat-dock",
  "project-workbench",
  "canvas-workbench",
  "workflow-workbench",
] as const
const RIGHT_PANEL_CATEGORIES = [
  "workspace",
  "review",
  "artifact",
  "browser",
  "document",
  "sidechat",
  "overview",
  "comments",
  "runs",
  "plugin",
  "other",
] as const
const RIGHT_PANEL_PLATFORMS = ["tauri", "browser", "capacitor-ios", "capacitor-android"] as const
const SETTINGS_COUNT_BUCKETS = ["0", "1", "2_5", "6_plus"] as const
const SETTINGS_SEARCH_SURFACES = ["global_search", "settings_sidebar", "mobile_me"] as const
const SETTINGS_PROVIDER_ENTRIES = ["quick_add", "custom_dialog", "onboarding"] as const
const RIGHT_PANEL_LAYOUTS = [
  "desktop-narrow",
  "desktop-wide",
  "desktop-focus",
  "mobile-sheet",
] as const
const RIGHT_PANEL_EXPOSURE_ENTRIES = [
  "header-toggle",
  "tab-strip",
  "new-tab",
  "message-card",
  "unavailable-recovery",
] as const
const RIGHT_PANEL_ATTEMPT_ENTRIES = [
  "header",
  "shortcut",
  "message",
  "new-tab",
  "command-palette",
  "command-recent",
  "auto-reveal",
  "restore",
  "reopen",
  "manual-refresh",
  "auto-refresh",
  "other",
] as const
const RIGHT_PANEL_ATTEMPT_OUTCOMES = [
  "ready",
  "unverified",
  "empty",
  "blocked",
  "failed",
  "timeout",
  "cancelled",
  "degraded",
  "abandoned",
] as const
const RIGHT_PANEL_REASON_CODES = [
  "none",
  "host-not-paired",
  "host-offline",
  "no-session",
  "no-project",
  "no-project-root",
  "pro-ide-open-failed",
  "runtime-error",
  "iframe-blocked",
  "network",
  "not-authorized",
  "not-found",
  "provider-error",
  "stale-cache-fallback",
  "superseded",
  "unmounted",
  "other",
] as const
const RIGHT_PANEL_ACTION_KINDS = [
  "copy",
  "export",
  "download",
  "save-to-project",
  "comment",
  "apply-change",
  "refresh",
  "open-external",
] as const
const RIGHT_PANEL_ACTION_OUTCOMES = ["succeeded", "handed-off", "cancelled", "failed"] as const
const RIGHT_PANEL_CONFIRMATION_KINDS = [
  "written",
  "handed-off",
  "provider-receipt",
  "clipboard",
  "applied",
  "none",
] as const
const RIGHT_PANEL_UNAVAILABLE_REASONS = [
  "host-not-paired",
  "host-offline",
  "no-session",
  "no-project",
  "no-project-root",
  "provider-unavailable",
  "other",
] as const
const RIGHT_PANEL_RECOVERY_KINDS = [
  "pair",
  "reconnect",
  "configure-project",
  "link-project",
  "provider-auth",
] as const
const RIGHT_PANEL_CONTINUITY_KINDS = [
  "layout-restore",
  "content-continue",
  "explicit-reopen",
] as const

export const TELEMETRY_EVENT_CATALOG: Readonly<
  Record<TelemetryEventName, TelemetryEventDefinition>
> = {
  "chat.message.sent": {
    category: "chat",
    attributes: {
      sessionId: REQ_STR,
      provider: REQ_STR,
      surface: reqEnum(AI_SURFACES),
    },
  },
  "chat.turn.completed": {
    category: "chat",
    attributes: {
      sessionId: REQ_STR,
      provider: REQ_STR,
      surface: reqEnum(AI_SURFACES),
      durationMs: OPT_NUM,
    },
  },
  "chat.turn.failed": {
    category: "chat",
    attributes: {
      sessionId: REQ_STR,
      provider: OPT_STR,
      surface: reqEnum(AI_SURFACES),
      errorType: OPT_STR,
      durationMs: OPT_NUM,
    },
  },
  "chat.turn.measured": {
    category: "chat",
    attributes: {
      rail: REQ_STR,
      outcome: reqEnum(["completed", "failed", "cancelled"]),
      failureClass: OPT_STR,
      hiddenBeforePaint: REQ_BOOL,
      firstVisibleSkippedReason: OPT_STR,
      admissionMs: OPT_NUM,
      dispatchMs: OPT_NUM,
      firstChunkMs: OPT_NUM,
      firstVisibleTextMs: OPT_NUM,
      responseStreamMs: OPT_NUM,
      persistenceMs: OPT_NUM,
      turnMs: REQ_NUM,
    },
  },
  "chat.reference.staged": {
    category: "chat",
    attributes: {
      entityKind: REQ_STR,
      via: reqEnum(["composer", "palette", "surface"]),
    },
  },
  "chat.reference.searched": {
    category: "chat",
    attributes: {
      entityKind: REQ_STR,
      resultCount: REQ_NUM,
      coverage: reqEnum(["complete", "partial", "indexing", "failed"]),
      reach: reqEnum(["local", "host", "device-copy"]),
      query: reqEnum(["empty", "typed"]),
      durationMs: REQ_NUM,
    },
  },
  "chat.reference.sent": {
    category: "chat",
    attributes: {
      kinds: REQ_STR,
      staleCount: REQ_NUM,
      referenceCount: REQ_NUM,
      truncatedCount: REQ_NUM,
      unverifiedCount: REQ_NUM,
      prepareMs: REQ_NUM,
      queued: REQ_BOOL,
    },
  },
  "chat.reference.queue_settled": {
    category: "chat",
    attributes: {
      outcome: reqEnum(["delivered", "put_back", "failed"]),
      referenceCount: REQ_NUM,
    },
  },
  "chat.reference.jumped": {
    category: "chat",
    attributes: {
      via: reqEnum(["backlink", "permalink"]),
      outcome: reqEnum(["landed", "missing", "left", "unavailable"]),
    },
  },
  "chat.reference.stale_shown": {
    category: "chat",
    attributes: {
      entityKind: REQ_STR,
    },
  },
  "chat.list.opened": {
    category: "chat",
    attributes: {
      sessionId: REQ_STR,
      via: reqEnum(["click", "keyboard", "parent-link"]),
    },
  },
  "chat.list.created": {
    category: "chat",
    attributes: {
      kind: reqEnum(["direct", "team"]),
    },
  },
  "chat.list.searched": {
    category: "chat",
    attributes: {
      scope: REQ_STR,
      queryLength: REQ_NUM,
      resultCount: REQ_NUM,
      truncated: REQ_BOOL,
    },
  },
  "chat.list.reordered": {
    category: "chat",
    attributes: {
      section: reqEnum(CONVERSATION_SECTIONS),
      from: REQ_NUM,
      to: REQ_NUM,
      size: REQ_NUM,
      via: reqEnum(["pointer", "keyboard", "menu"]),
    },
  },
  "chat.list.row.action": {
    category: "chat",
    attributes: {
      action: reqEnum(ROW_ACTIONS),
      count: REQ_NUM,
      bulk: REQ_BOOL,
    },
  },
  "chat.list.layout.changed": {
    category: "chat",
    attributes: {
      setting: REQ_STR,
      value: REQ_STR,
    },
  },
  "chat.list.view.changed": {
    category: "chat",
    attributes: {
      view: reqEnum(["active", "archived"]),
    },
  },
  "chat.list.section.toggled": {
    category: "chat",
    attributes: {
      section: reqEnum(CONVERSATION_SECTIONS),
      collapsed: REQ_BOOL,
    },
  },
  "chat.list.filtered": {
    category: "chat",
    attributes: {
      facet: REQ_STR,
      activeCount: REQ_NUM,
    },
  },
  "voice.connection.ready": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      durationMs: REQ_NUM,
    },
  },
  "voice.first-audio": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      eouToAudioMs: REQ_NUM,
    },
  },
  "voice.first-audible-audio": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      eouToAudioMs: REQ_NUM,
      eouToAudibleAudioMs: REQ_NUM,
    },
  },
  "voice.interrupted": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      playedMs: REQ_NUM,
    },
  },
  "voice.reconnect": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      attempt: REQ_NUM,
      outcome: reqEnum(["started", "succeeded", "failed"]),
    },
  },
  "voice.tool.completed": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      status: REQ_STR,
      durationMs: REQ_NUM,
    },
  },
  "voice.error": {
    category: "chat",
    attributes: {
      provider: REQ_STR,
      code: REQ_STR,
    },
  },
  "workflow.run.started": {
    category: "workflow",
    attributes: {
      runId: REQ_STR,
      trigger: REQ_STR,
    },
  },
  "workflow.run.completed": {
    category: "workflow",
    attributes: {
      runId: REQ_STR,
      durationMs: OPT_NUM,
    },
  },
  "workflow.run.failed": {
    category: "workflow",
    attributes: {
      runId: REQ_STR,
      durationMs: OPT_NUM,
      errorCode: OPT_STR,
    },
  },
  "workflow.run.cancelled": {
    category: "workflow",
    attributes: {
      runId: REQ_STR,
      durationMs: OPT_NUM,
    },
  },
  "connector.message.received": {
    category: "connector",
    attributes: {
      adapterId: REQ_STR,
      platform: REQ_STR,
    },
  },
  "connector.message.sent": {
    category: "connector",
    attributes: {
      adapterId: REQ_STR,
      platform: REQ_STR,
      outcome: reqEnum(["succeeded", "failed"]),
      errorCode: OPT_STR,
    },
  },
  "agent.teammate.started": {
    category: "agentTeam",
    attributes: {
      runId: REQ_STR,
      teamId: REQ_STR,
      role: REQ_STR,
    },
  },
  "agent.teammate.completed": {
    category: "agentTeam",
    attributes: {
      runId: REQ_STR,
      teamId: REQ_STR,
      channel: reqEnum(["text", "sidecar", "external"]),
      durationMs: OPT_NUM,
    },
  },
  "agent.teammate.failed": {
    category: "agentTeam",
    attributes: {
      runId: REQ_STR,
      teamId: REQ_STR,
      errorType: REQ_STR,
      durationMs: OPT_NUM,
    },
  },
  "app.launched": {
    category: "app",
    attributes: {
      runtime: REQ_STR,
      appVersion: REQ_STR,
      locale: REQ_STR,
      firstLaunch: REQ_BOOL,
    },
  },
  "app.screen.viewed": {
    category: "app",
    attributes: {
      route: REQ_STR,
    },
  },
  "app.web_vital": {
    category: "app",
    attributes: {
      name: REQ_STR,
      id: REQ_STR,
      value: REQ_NUM,
      delta: REQ_NUM,
      rating: REQ_STR,
      navigationType: REQ_STR,
      navigationKind: reqEnum(["hard", "bfcache", "soft"]),
      visitId: REQ_STR,
      route: REQ_STR,
      runtime: REQ_STR,
      appVersion: REQ_STR,
      interactionPhase: optEnum(["input-delay", "processing", "presentation"]),
    },
  },
  "app.web_vital_visit": {
    category: "app",
    attributes: {
      visitId: REQ_STR,
      revision: REQ_NUM,
      route: REQ_STR,
      navigationType: REQ_STR,
      navigationKind: reqEnum(["hard", "bfcache", "soft"]),
      runtime: REQ_STR,
      appVersion: REQ_STR,
      softNavigationSupported: REQ_BOOL,
      supportedMetrics: REQ_STR,
      measuredMetrics: REQ_STR,
      lcpMs: OPT_NUM,
      inpMs: OPT_NUM,
      cls: OPT_NUM,
      fcpMs: OPT_NUM,
      ttfbMs: OPT_NUM,
    },
  },
  "app.view.ready": {
    category: "app",
    attributes: {
      viewKind: reqEnum(["chat", "search", "inbox", "workflow"]),
      actionKind: REQ_STR,
      outcome: reqEnum(["ready", "empty", "error", "cancelled"]),
      durationMs: REQ_NUM,
      route: REQ_STR,
      runtime: REQ_STR,
      hiddenDuringAttempt: OPT_BOOL,
    },
  },
  "app.boot.measured": {
    category: "app",
    attributes: {
      shell: reqEnum(["browser", "tauri-webview", "capacitor-webview"]),
      launchKind: reqEnum(["cold", "warm", "bfcache", "reload"]),
      clockSource: reqEnum(["native", "js-time-origin"]),
      durationMs: REQ_NUM,
      firstInteractiveMs: OPT_NUM,
      hiddenDuringBoot: REQ_BOOL,
      initialRoute: REQ_STR,
    },
  },
  "app.command.executed": {
    category: "app",
    attributes: {
      command: REQ_STR,
      kind: reqEnum(["action", "template"]),
      outcome: reqEnum(["succeeded", "failed"]),
    },
  },
  "app.search.opened": {
    category: "app",
    attributes: {
      via: REQ_STR,
      scope: REQ_STR,
      seeded: REQ_BOOL,
    },
  },
  "app.search.activated": {
    category: "app",
    attributes: {
      kind: REQ_STR,
      actionType: REQ_STR,
    },
  },
  "app.plugin.installed": {
    category: "app",
    attributes: {
      outcome: reqEnum(["succeeded", "cancelled", "failed"]),
      stage: OPT_STR,
    },
  },
  "app.pwa.install.shown": { category: "app", attributes: {} },
  "app.pwa.install.accepted": { category: "app", attributes: {} },
  "app.pwa.install.dismissed": { category: "app", attributes: {} },
  "app.pwa.installed": { category: "app", attributes: {} },
  "telemetry.preference.changed": {
    category: "system",
    attributes: {
      enabled: REQ_BOOL,
    },
  },
  "telemetry.posthog.test": {
    category: "system",
    attributes: {
      source: reqEnum(["settings"]),
    },
  },
  "agent.execution.resolved": {
    category: "system",
    attributes: {
      surface: REQ_STR,
      runtime: REQ_STR,
      routeKind: REQ_STR,
      executionKind: REQ_STR,
      legacyMigrated: REQ_BOOL,
    },
  },
  "support.session.opened": {
    category: "system",
    attributes: {
      sessionId: REQ_STR,
    },
  },
  "support.diagnostics.consent.changed": {
    category: "system",
    attributes: {
      enabled: REQ_BOOL,
      surface: reqEnum(["chat", "settings"]),
    },
  },
  "support.feedback.draft.opened": {
    category: "system",
    attributes: {
      surface: reqEnum(SUPPORT_REPORT_SURFACES),
      sessionId: OPT_STR,
    },
  },
  "support.feedback.draft.exported": {
    category: "system",
    attributes: {
      surface: reqEnum(SUPPORT_REPORT_SURFACES),
      channel: REQ_STR,
      sessionId: OPT_STR,
    },
  },
  "right_panel.entry.exposed": {
    category: "app",
    attributes: {
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      entry: reqEnum(RIGHT_PANEL_EXPOSURE_ENTRIES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      layout: reqEnum(RIGHT_PANEL_LAYOUTS),
    },
  },
  "right_panel.attempt.started": {
    category: "app",
    attributes: {
      attemptId: { type: "string", required: true, maxLength: 64 },
      visitId: { type: "string", required: true, maxLength: 64 },
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      entry: reqEnum(RIGHT_PANEL_ATTEMPT_ENTRIES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      layout: reqEnum(RIGHT_PANEL_LAYOUTS),
      warmth: reqEnum(["cold", "warm"]),
    },
  },
  "right_panel.attempt.settled": {
    category: "app",
    attributes: {
      attemptId: { type: "string", required: true, maxLength: 64 },
      visitId: { type: "string", required: true, maxLength: 64 },
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      entry: reqEnum(RIGHT_PANEL_ATTEMPT_ENTRIES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      layout: reqEnum(RIGHT_PANEL_LAYOUTS),
      warmth: reqEnum(["cold", "warm"]),
      outcome: reqEnum(RIGHT_PANEL_ATTEMPT_OUTCOMES),
      reasonCode: optEnum(RIGHT_PANEL_REASON_CODES),
      durationMs: { type: "number", required: true, min: 0 },
      hiddenDuringAttempt: REQ_BOOL,
      staleCacheShown: OPT_BOOL,
    },
  },
  "right_panel.action.completed": {
    category: "app",
    attributes: {
      visitId: { type: "string", required: true, maxLength: 64 },
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      actionKind: reqEnum(RIGHT_PANEL_ACTION_KINDS),
      outcome: reqEnum(RIGHT_PANEL_ACTION_OUTCOMES),
      confirmationKind: optEnum(RIGHT_PANEL_CONFIRMATION_KINDS),
      reasonCode: optEnum(RIGHT_PANEL_REASON_CODES),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      layout: reqEnum(RIGHT_PANEL_LAYOUTS),
      repeatInVisit: REQ_BOOL,
      returnVisit: REQ_BOOL,
    },
  },
  "right_panel.recovery.started": {
    category: "app",
    attributes: {
      recoveryId: { type: "string", required: true, maxLength: 64 },
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      unavailableReason: reqEnum(RIGHT_PANEL_UNAVAILABLE_REASONS),
      recoveryKind: reqEnum(RIGHT_PANEL_RECOVERY_KINDS),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
    },
  },
  "right_panel.recovery.settled": {
    category: "app",
    attributes: {
      recoveryId: { type: "string", required: true, maxLength: 64 },
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      unavailableReason: reqEnum(RIGHT_PANEL_UNAVAILABLE_REASONS),
      recoveryKind: reqEnum(RIGHT_PANEL_RECOVERY_KINDS),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      outcome: reqEnum(["recovered", "failed", "abandoned"]),
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "right_panel.continuity.recorded": {
    category: "app",
    attributes: {
      continuityKind: reqEnum(RIGHT_PANEL_CONTINUITY_KINDS),
      surface: reqEnum(RIGHT_PANEL_SURFACES),
      panelCategory: reqEnum(RIGHT_PANEL_CATEGORIES),
      drawerVisible: REQ_BOOL,
      warmth: reqEnum(["cold", "warm"]),
      platform: reqEnum(RIGHT_PANEL_PLATFORMS),
      layout: reqEnum(RIGHT_PANEL_LAYOUTS),
    },
  },
  "settings.section.viewed": {
    category: "app",
    attributes: {
      sectionId: REQ_STR,
      shell: reqEnum(["desktop", "compact"]),
      source: reqEnum(["sidebar", "search", "deep_link", "mobile_me", "redirect", "initial"]),
      reachable: REQ_BOOL,
    },
  },
  "settings.search.completed": {
    category: "app",
    attributes: {
      surface: reqEnum(SETTINGS_SEARCH_SURFACES),
      hitBucket: reqEnum(SETTINGS_COUNT_BUCKETS),
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "settings.search.abandoned": {
    category: "app",
    attributes: {
      surface: reqEnum(SETTINGS_SEARCH_SURFACES),
      hadHits: REQ_BOOL,
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "settings.control.focused": {
    category: "app",
    attributes: {
      sectionId: REQ_STR,
      controlId: REQ_STR,
      outcome: reqEnum(["found", "not_found"]),
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "settings.change.settled": {
    category: "system",
    attributes: {
      surface: reqEnum([
        "logs_draft",
        "quick_toggle_data",
        "quick_toggle_mobile",
        "settings_action",
      ]),
      outcome: reqEnum([
        "persisted",
        "applied_restart_required",
        "host_applied",
        "sync_pending",
        "failed",
      ]),
      errorCode: OPT_STR,
    },
  },
  "settings.provider.setup.started": {
    category: "app",
    attributes: {
      entry: reqEnum(SETTINGS_PROVIDER_ENTRIES),
      presetCategory: optEnum(["china", "global", "proxy", "custom"]),
    },
  },
  "settings.provider.setup.tested": {
    category: "app",
    attributes: {
      entry: reqEnum(SETTINGS_PROVIDER_ENTRIES),
      outcome: reqEnum(["succeeded", "auth_error", "network_error", "config_blocked", "failed"]),
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "settings.provider.setup.completed": {
    category: "app",
    attributes: {
      entry: reqEnum(SETTINGS_PROVIDER_ENTRIES),
      outcome: reqEnum(["saved", "failed", "abandoned"]),
      testState: reqEnum(["passed", "failed", "skipped"]),
      durationMs: { type: "number", required: true, min: 0 },
    },
  },
  "settings.maintenance.completed": {
    category: "app",
    attributes: {
      operation: reqEnum([
        "profile_export",
        "profile_import",
        "section_reset",
        "reset_all",
        "changed_item_reset",
        "changed_group_reset",
      ]),
      outcome: reqEnum(["succeeded", "failed", "invalid"]),
      appliedBucket: optEnum(SETTINGS_COUNT_BUCKETS),
      skippedBucket: optEnum(SETTINGS_COUNT_BUCKETS),
      errorCode: OPT_STR,
    },
  },
}

/**
 * Runtime allowlist validation for one behavior event payload.
 * Rejects unknown keys, missing required fields, non-finite numbers, oversize
 * strings, and out-of-enum values before persistence or remote export.
 */
export function validateTelemetryEventAttributes(
  name: TelemetryEventName,
  value: unknown
): Record<string, string | number | boolean> | null {
  if (!Object.prototype.hasOwnProperty.call(TELEMETRY_EVENT_CATALOG, name)) return null
  const definition = TELEMETRY_EVENT_CATALOG[name]
  if (!definition) return null
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const entries = Object.entries(value)
  if (entries.length > 32) return null

  const normalized: Record<string, string | number | boolean> = {}
  const rules = definition.attributes
  for (const [key, attribute] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) return null
    if (!Object.prototype.hasOwnProperty.call(rules, key)) return null
    const rule = rules[key]
    if (attribute === undefined) {
      if (rule.required) return null
      continue
    }
    if (rule.type === "string") {
      if (typeof attribute !== "string") return null
      const maxLen = rule.maxLength ?? 512
      if (attribute.length > maxLen) return null
      if (rule.enum && !rule.enum.includes(attribute)) return null
      normalized[key] = attribute
      continue
    }
    if (rule.type === "number") {
      if (typeof attribute !== "number" || !Number.isFinite(attribute)) return null
      if (rule.min !== undefined && attribute < rule.min) return null
      if (rule.max !== undefined && attribute > rule.max) return null
      if (rule.integer && !Number.isInteger(attribute)) return null
      normalized[key] = attribute
      continue
    }
    if (rule.type === "boolean") {
      if (typeof attribute !== "boolean") return null
      normalized[key] = attribute
      continue
    }
    return null
  }

  for (const [key, rule] of Object.entries(rules)) {
    if (rule.required && !(key in normalized)) return null
  }
  return normalized
}
