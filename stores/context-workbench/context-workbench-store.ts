/**
 * Persisted Zustand store (`useContextWorkbenchStore`) for per-scope Context
 * Workbench layouts.
 *
 * Manages panel activation, pinning, widths, vertical split state, displaced
 * layout intent recovery, layout pruning, and saved named layouts.
 */

import { createStore } from "zustand/vanilla"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  restoreFields,
} from "@/stores/persist-storage"
import type {
  ContextPanelMode,
  ContextWorkbenchMode,
} from "@cognia/plugin-contract/types/context-workbench"

export interface ContextWorkbenchLayout {
  mode: ContextWorkbenchMode
  /**
   * Width in px, for hosts that size the workbench themselves.
   *
   * **Intentionally dormant on the chat dock.** That host mounts with
   * `manageOwnWidth={false}` because its width belongs to the outer
   * ResizablePanel, so it renders no internal resize separator and never reads
   * this field — its width lives in `artifactDockLayoutStore.dockSize` as a
   * percentage instead. Only the canvas-document and project-file hosts drive
   * it. Kept per-scope (rather than moved out) so those hosts keep a remembered
   * width per resource; pinned by a test so it does not quietly become a second
   * writer for the dock.
   */
  width: number
  /**
   * The width the user last dragged to *while a given panel was in front*,
   * keyed by panel id. `width` above is the live one; this is the memory that
   * puts it back when the panel returns.
   *
   * Kept inside the layout (per scope) rather than in a global panel→width map
   * because `width` itself is per-scope by design — see the note above about
   * hosts keeping a remembered width per resource. A global map would quietly
   * become a second, competing writer for that same number.
   *
   * A panel with no entry here leaves `width` exactly as it was, which is the
   * pre-existing behaviour: dragging is opt-in memory, never a forced resize.
   */
  panelWidths: Record<string, number>
  activePanelId: string | null
  userPinned: boolean
  activatedPanelIds: string[]
  pendingPanelIds: string[]
  lastUsedAt: number
  /**
   * When non-null, the workbench shows two panels stacked vertically. The
   * primary panel is `activePanelId`; the secondary is this one.
   *
   * Three degenerate shapes are impossible by construction, because
   * {@link normalizeLayout} drops them on every read rather than trusting what
   * was persisted: equal to `activePanelId` (a panel split against itself),
   * present while `mode === "narrow"` (no room for two panes), and a
   * non-string. `reconcilePanels` additionally drops one naming a panel that no
   * longer resolves — a plugin being disabled must not leave half the body
   * pointing at nothing.
   *
   * The renderer applies two further *projections* without writing back here:
   * the mobile drawer and any body narrower than
   * {@link CONTEXT_WORKBENCH_SPLIT_MIN_WIDTH} show a single pane while leaving
   * this field intact, so a phone — or a drag past the threshold and back —
   * cannot destroy the desktop layout.
   */
  splitPanelId: string | null
  /**
   * Percentage of height the primary pane occupies, clamped to
   * {@link CONTEXT_WORKBENCH_SPLIT_MIN_RATIO}–{@link CONTEXT_WORKBENCH_SPLIT_MAX_RATIO}.
   *
   * Kept even while `splitPanelId` is null — it is a remembered preference,
   * exactly like `panelWidths`, so re-opening a split lands where the user last
   * left it.
   */
  splitRatio: number
  /**
   * The arrangement the user had before a panel they were looking at stopped
   * resolving, kept so it can come back when the panel does.
   *
   * `reconcilePanels` has to show *something* when the panel in front (or in
   * the second pane) disappears — a plugin restarting, a Host dropping off, a
   * capability flipping — and that fallback is a projection of what can be
   * drawn right now, not a new choice. Writing it over `activePanelId`,
   * `splitPanelId` and `userPinned` used to make every momentary outage
   * permanent: the panel came back and the workbench stayed on the fallback,
   * unpinned and unsplit.
   *
   * Null when nothing is displaced. Cleared by any explicit arrangement the
   * user makes meanwhile (navigating elsewhere, opening or closing a split,
   * pinning, closing a tab): their newer choice wins over the remembered one.
   *
   * Optional only for layouts written before it existed; `normalizeLayout`
   * fills it on every read.
   */
  displacedIntent?: DisplacedLayoutIntent | null
}

/** See {@link ContextWorkbenchLayout.displacedIntent}. */
export interface DisplacedLayoutIntent {
  /** The panel that was in front, when it is the one that went away. */
  activePanelId: string | null
  /** The second pane that was open, when it went away (on its own or with the first). */
  splitPanelId: string | null
  /** Whether the displaced front panel was pinned; restored with it. */
  userPinned: boolean
  /**
   * The panel the reconcile put in front in the displaced one's place. Anything
   * else in front at restore time arrived by an automatic reveal that the pin
   * would have queued, so it is queued then.
   */
  substitutePanelId: string | null
}

/**
 * A workbench arrangement the user saved under a name, to switch back to in one
 * step: what is in front, what sits below it, and how wide the surface is.
 *
 * Saved per resource kind, because panel ids only mean something on the host
 * that drew them (the chat dock's `sidechat` is not a Project panel). Applying
 * one is an explicit navigation, and it only adds: tabs already open stay open,
 * and a panel this resource cannot draw right now is reported, not invented.
 */
export interface NamedWorkbenchLayout {
  id: string
  name: string
  resourceKind: string
  /** A resting width. Focus is a takeover and is saved as Wide. */
  mode: "narrow" | "wide"
  activePanelId: string
  splitPanelId: string | null
  splitRatio: number
  savedAt: number
}

export const NAMED_WORKBENCH_LAYOUT_LIMIT = 20
export const NAMED_WORKBENCH_LAYOUT_NAME_MAX = 60

/** What applying a saved layout could not do, for the caller to say so. */
export interface NamedLayoutApplyResult {
  applied: boolean
  /** Panel ids the layout names that this resource cannot draw right now. */
  missingPanelIds: string[]
}

export interface ContextWorkbenchState {
  navigationStyle: "tabs" | "rail"
  setNavigationStyle: (style: "tabs" | "rail") => void
  closePanelTab: (scopeKey: string, panelId: string) => void
  layouts: Record<string, ContextWorkbenchLayout>
  sessionOverrides: Record<string, string>
  activatePanel: (
    scopeKey: string,
    panelId: string,
    preferredMode?: ContextPanelMode,
    userPinned?: boolean,
    force?: boolean
  ) => boolean
  smartReveal: (scopeKey: string, panelId: string, preferredMode?: ContextPanelMode) => boolean
  navigatePanel: (scopeKey: string, panelId: string, preferredMode?: ContextPanelMode) => boolean
  reconcilePanels: (scopeKey: string, availablePanelIds: string[], fallbackPanelId?: string) => void
  /**
   * The panels each scope's workbench resolved on its last reconcile: the ones
   * it can show now. Runtime only, never persisted: a panel's conditions (a
   * conversation's project roots, a capability, a plugin) are re-evaluated on
   * every mount. The chat dock's tab strip draws panel tabs from
   * `activatedPanelIds`, which outlives those conditions on purpose (it also
   * decides first activation versus restore), so it reads this to leave out a
   * tab whose panel would open blank.
   */
  availablePanelIds: Record<string, readonly string[]>
  /**
   * Record that a panel has been opened in a scope, without touching which
   * panel is showing or how wide the host is.
   *
   * Used for `scope: "session"` panels: the browser and the workspace live on
   * every artifact surface but their content belongs to the conversation, so
   * their *mounted-ness* is tracked once per session while `activePanelId`
   * stays per-resource. Routing through `navigatePanel` instead would drag the
   * session scope's active panel along and make switching artifact tabs change
   * what the session surface shows.
   */
  markPanelActivated: (scopeKey: string, panelId: string) => void
  setMode: (scopeKey: string, mode: ContextWorkbenchMode) => void
  /**
   * Set the live width. Passing `panelId` also records it as that panel's
   * remembered width, so the next reveal of that panel restores it.
   *
   * The parameter is optional rather than required so the existing callers
   * (and any host that genuinely wants a scope-wide width with no panel
   * attribution) keep their two-argument form.
   */
  setWidth: (scopeKey: string, width: number, panelId?: string) => void
  setUserPinned: (scopeKey: string, pinned: boolean) => void
  /**
   * Open a second panel below the active one (vertical split).
   *
   * Fail-closed and boolean-returning, like `activatePanel`: refuses when there
   * is no primary to split from, when `panelId` is the panel already in front,
   * and when the mode has no room for two panes. The renderer gates the menu on
   * the same predicate ({@link isSplitEligibleMode}) so the store and the UI can
   * never disagree about what is offerable.
   */
  activateSplit: (scopeKey: string, panelId: string) => boolean
  /** Close the split panel, returning to single-panel view. Keeps the ratio. */
  closeSplit: (scopeKey: string) => void
  /** Update the split ratio (percentage of height for the primary). */
  setSplitRatio: (scopeKey: string, ratio: number) => void
  removeScope: (scopeKey: string) => void
  setSessionOverride: (resourceKey: string, sessionId: string | null) => void
  /** Saved arrangements, newest last; see {@link NamedWorkbenchLayout}. */
  namedLayouts: NamedWorkbenchLayout[]
  /**
   * Save how `scopeKey` is arranged now under `name`. A layout of the same
   * name (case-insensitive) for the same resource kind is replaced. Returns
   * null when there is nothing to save (no panel in front) or no usable name.
   */
  saveNamedLayout: (
    scopeKey: string,
    resourceKind: string,
    name: string
  ) => NamedWorkbenchLayout | null
  deleteNamedLayout: (id: string) => void
  /**
   * Arrange `scopeKey` as the saved layout `id` says, using only the panels in
   * `availablePanelIds`. Explicit, like any user navigation: it goes through
   * a pin and replaces an outage's remembered arrangement.
   */
  applyNamedLayout: (
    scopeKey: string,
    id: string,
    availablePanelIds: readonly string[]
  ) => NamedLayoutApplyResult
}

export const CONTEXT_WORKBENCH_DEFAULT_WIDTH = 360
export const CONTEXT_WORKBENCH_MIN_WIDTH = 240
export const CONTEXT_WORKBENCH_MAX_WIDTH = 960
export const CONTEXT_WORKBENCH_LAYOUT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const CONTEXT_WORKBENCH_LAYOUT_LIMIT = 200
export const CONTEXT_WORKBENCH_SPLIT_MIN_RATIO = 20
export const CONTEXT_WORKBENCH_SPLIT_MAX_RATIO = 80
export const CONTEXT_WORKBENCH_SPLIT_DEFAULT_RATIO = 50
/**
 * Narrower than this and the two panes are shorter than their own headers.
 *
 * A measured width rather than a mode, because `mode` cannot answer it: a host
 * mounting with `manageOwnWidth={false}` owns its own pixels, so `mode` there
 * states an intent the container may not actually have room for.
 */
export const CONTEXT_WORKBENCH_SPLIT_MIN_WIDTH = 480

/**
 * Modes with room for two stacked panes.
 *
 * `collapsed` is deliberately absent but is *not* the same as ineligible: it is
 * a visibility state, so a split survives it and comes back on expand. Only
 * `narrow` destroys one.
 */
export function isSplitEligibleMode(mode: ContextWorkbenchMode): boolean {
  return mode === "wide" || mode === "focus"
}

function normalizeSplitRatio(ratio: unknown): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return CONTEXT_WORKBENCH_SPLIT_DEFAULT_RATIO
  }
  return Math.max(
    CONTEXT_WORKBENCH_SPLIT_MIN_RATIO,
    Math.min(CONTEXT_WORKBENCH_SPLIT_MAX_RATIO, ratio)
  )
}

/**
 * The panels the user can see: one normally, two while split.
 *
 * Exported because three readers have to agree on it or the workbench starts
 * lying — the renderer's `active` prop (which drives `inert`, `aria-hidden` and
 * `<Activity>`), the lifecycle diff that decides whether `onFirstActivate`
 * fires, and `isPluginContextPanelVisible`. Note that a *host* may narrow this
 * further (mobile, sub-480px); this is the layout's answer, not the screen's.
 */
export function visibleContextPanelIds(layout: ContextWorkbenchLayout): string[] {
  if (!layout.activePanelId) return []
  return layout.splitPanelId && layout.splitPanelId !== layout.activePanelId
    ? [layout.activePanelId, layout.splitPanelId]
    : [layout.activePanelId]
}

function defaultLayout(now = Date.now()): ContextWorkbenchLayout {
  return {
    mode: "narrow",
    width: CONTEXT_WORKBENCH_DEFAULT_WIDTH,
    panelWidths: {},
    activePanelId: null,
    userPinned: false,
    activatedPanelIds: [],
    pendingPanelIds: [],
    lastUsedAt: now,
    splitPanelId: null,
    splitRatio: CONTEXT_WORKBENCH_SPLIT_DEFAULT_RATIO,
    displacedIntent: null,
  }
}

function normalizeDisplacedIntent(
  intent: unknown,
  activePanelId: string | null
): DisplacedLayoutIntent | null {
  if (!intent || typeof intent !== "object") return null
  const candidate = intent as Partial<DisplacedLayoutIntent>
  const id = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null)
  // A displaced front panel that is in front again has been restored already.
  const displacedActive = id(candidate.activePanelId)
  const active = displacedActive === activePanelId ? null : displacedActive
  const split = id(candidate.splitPanelId)
  if (!active && !split) return null
  return {
    activePanelId: active,
    splitPanelId: split,
    userPinned: active ? candidate.userPinned === true : false,
    substitutePanelId: active ? id(candidate.substitutePanelId) : null,
  }
}

function sameDisplacedIntent(
  left: DisplacedLayoutIntent | null,
  right: DisplacedLayoutIntent | null
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.activePanelId === right.activePanelId &&
    left.splitPanelId === right.splitPanelId &&
    left.userPinned === right.userPinned &&
    left.substitutePanelId === right.substitutePanelId
  )
}

function clampWidth(width: number): number {
  return Math.max(CONTEXT_WORKBENCH_MIN_WIDTH, Math.min(CONTEXT_WORKBENCH_MAX_WIDTH, width))
}

/**
 * Re-clamp on every read rather than trusting what was persisted: the bounds
 * have moved before, and a stored width from the old range would otherwise be
 * restored verbatim the moment its panel came back — reintroducing the very
 * unusable dock that `onResetLayout` exists to escape. Non-numeric entries
 * (hand-edited localStorage, a partial write) are dropped outright.
 */
function normalizePanelWidths(
  panelWidths: Record<string, number> | undefined
): Record<string, number> {
  if (!panelWidths) return {}
  return Object.fromEntries(
    Object.entries(panelWidths)
      .filter(([, width]) => typeof width === "number" && Number.isFinite(width))
      .map(([panelId, width]) => [panelId, clampWidth(width)])
  )
}

function normalizeLayout(
  layout: Partial<ContextWorkbenchLayout> | undefined,
  now = Date.now()
): ContextWorkbenchLayout {
  const mode = layout?.mode ?? "narrow"
  const activePanelId = layout?.activePanelId ?? null
  return {
    ...defaultLayout(now),
    ...layout,
    panelWidths: normalizePanelWidths(layout?.panelWidths),
    activatedPanelIds: [...new Set(layout?.activatedPanelIds ?? [])],
    pendingPanelIds: [...new Set(layout?.pendingPanelIds ?? [])],
    lastUsedAt: layout?.lastUsedAt ?? now,
    // The single choke point for the split invariants, for the same reason
    // `normalizePanelWidths` above is one for widths: every read path —
    // `pruneContextWorkbenchLayouts`, `updateLayout`, `partialize`,
    // `merge` — funnels through here, so none of them can reintroduce a shape
    // the renderer would have to defend against a second time.
    //
    // It also closes the `withoutTakeoverModes` seam: a persisted focus+split
    // is downgraded to narrow at the persistence boundary, and narrow has no
    // room for a second pane, so the next normalize drops the split with it.
    splitPanelId:
      typeof layout?.splitPanelId === "string" &&
      layout.splitPanelId.length > 0 &&
      layout.splitPanelId !== activePanelId &&
      mode !== "narrow"
        ? layout.splitPanelId
        : null,
    splitRatio: normalizeSplitRatio(layout?.splitRatio),
    displacedIntent: normalizeDisplacedIntent(layout?.displacedIntent, activePanelId),
  }
}

/**
 * Keep the `limit` most recently used entries younger than `maxAgeMs`.
 *
 * The retention policy for every per-scope record a workbench host keeps —
 * these layouts, and the chat dock's per-task tab memory
 * (`stores/artifact/dock-tabs-store.ts`) — so both forget at the same age and
 * size. Ties on recency fall back to the key, which keeps the cut stable.
 */
export function pruneByLastUsed<T extends { lastUsedAt: number }>(
  entries: Record<string, T>,
  now = Date.now(),
  maxAgeMs = CONTEXT_WORKBENCH_LAYOUT_MAX_AGE_MS,
  limit = CONTEXT_WORKBENCH_LAYOUT_LIMIT
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries)
      .filter(([, entry]) => now - entry.lastUsedAt <= maxAgeMs)
      .sort(([leftKey, left], [rightKey, right]) => {
        const recency = right.lastUsedAt - left.lastUsedAt
        return recency === 0 ? leftKey.localeCompare(rightKey) : recency
      })
      .slice(0, limit)
  )
}

export function pruneContextWorkbenchLayouts(
  layouts: Record<string, ContextWorkbenchLayout>,
  now = Date.now()
): Record<string, ContextWorkbenchLayout> {
  return pruneByLastUsed(
    Object.fromEntries(
      Object.entries(layouts).map(([scopeKey, layout]) => [scopeKey, normalizeLayout(layout, now)])
    ),
    now
  )
}

/**
 * Focus is a takeover, not a resting layout — the same contract a Dialog has.
 * Persisting it meant a reload came back with the workbench covering the whole
 * window (and, if the user had collapsed the dock on the way out, covering it
 * with a surface they had already dismissed). Applied only at the persistence
 * boundary; the live store keeps focus for as long as the user holds it.
 *
 * The downgrade drops any open split along with it. That cannot be left to
 * `normalizeLayout` even though it enforces the same rule: this runs *after*
 * the normalize inside `pruneContextWorkbenchLayouts`, so a focus+split layout
 * would be normalized while still legal and only then rewritten into an
 * illegal narrow+split. The function that creates the violation owns it.
 */
let lastTakeoverLayoutsInput: Record<string, ContextWorkbenchLayout> | null = null
let lastTakeoverLayoutsOutput: Record<string, ContextWorkbenchLayout> = {}

function withoutTakeoverModes(
  layouts: Record<string, ContextWorkbenchLayout>
): Record<string, ContextWorkbenchLayout> {
  if (layouts === lastTakeoverLayoutsInput) return lastTakeoverLayoutsOutput
  let hasFocus = false
  for (const layout of Object.values(layouts)) {
    if (layout.mode === "focus") {
      hasFocus = true
      break
    }
  }
  const result = hasFocus
    ? Object.fromEntries(
        Object.entries(layouts).map(([scopeKey, layout]) => [
          scopeKey,
          layout.mode === "focus"
            ? { ...layout, mode: "narrow" as const, splitPanelId: null }
            : layout,
        ])
      )
    : layouts
  lastTakeoverLayoutsInput = layouts
  lastTakeoverLayoutsOutput = result
  return result
}

function updateLayout(
  layouts: Record<string, ContextWorkbenchLayout>,
  scopeKey: string,
  update: (layout: ContextWorkbenchLayout) => ContextWorkbenchLayout
): Record<string, ContextWorkbenchLayout> {
  const now = Date.now()
  const current = normalizeLayout(layouts[scopeKey] ?? defaultLayout(now), now)
  const updated = normalizeLayout({ ...update(current), lastUsedAt: now }, now)
  const next = { ...layouts, [scopeKey]: updated }
  // Only run the full O(N log N) prune sweep when the scope count exceeds the
  // cap or an entry has aged past the 30-day TTL — avoiding normalizing and
  // sorting up to 200 scopes on every single drag/resize frame.
  const keys = Object.keys(next)
  if (keys.length > CONTEXT_WORKBENCH_LAYOUT_LIMIT) {
    return pruneByLastUsed(next, now)
  }
  for (const key of keys) {
    if (now - next[key].lastUsedAt > CONTEXT_WORKBENCH_LAYOUT_MAX_AGE_MS) {
      return pruneByLastUsed(next, now)
    }
  }
  return next
}

function stateCreator(
  set: (update: (state: ContextWorkbenchState) => Partial<ContextWorkbenchState>) => void,
  get: () => ContextWorkbenchState
): ContextWorkbenchState {
  const reveal = (
    scopeKey: string,
    panelId: string,
    preferredMode: ContextPanelMode = "narrow",
    userPinned = false,
    force = false
  ) => {
    const current = get().layouts[scopeKey]
    if (!force && current?.userPinned && !userPinned) {
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
          ...layout,
          pendingPanelIds: layout.pendingPanelIds.includes(panelId)
            ? layout.pendingPanelIds
            : [...layout.pendingPanelIds, panelId],
        })),
      }))
      return false
    }
    set((state) => ({
      layouts: updateLayout(state.layouts, scopeKey, (layout) => {
        // Navigating to the panel already in the *second* pane swaps the two
        // rather than replacing the first. This has to live here rather than in
        // a caller for the same reason the width restore below does — the rail,
        // the group tabs, the overflow menu and `ctx.contextPanels.reveal()`
        // all funnel through this one `reveal`, so putting it here is what
        // makes every route free.
        //
        // It is also required for correctness, not just for the gesture:
        // without it the same id would land in `activePanelId` and
        // `splitPanelId` at once, and `normalizeLayout` would then silently
        // drop the split as degenerate.
        const swapping = layout.splitPanelId === panelId
        // Nearly every panel reaches `reveal` with `preferredMode` defaulted to
        // "narrow" (see `handleActivate`), so honouring that while a split is
        // open would close it on the very next rail click — the swap above
        // could never be observed. `preferredMode` is a preference, not an
        // instruction; an explicit `setMode("narrow")` still closes the split.
        const keepSplitMode = layout.splitPanelId !== null && preferredMode === "narrow"
        // Focus is a takeover the user entered and leaves on purpose (its own
        // button, Escape). A panel's preferred width is not a way out of it:
        // switching tabs, re-selecting the tab in front, or a reveal from
        // outside used to drop the whole takeover back to the panel's
        // narrow/wide preference. Only a reveal that asks for focus itself
        // still writes the mode.
        const keepFocusMode = layout.mode === "focus" && preferredMode !== "focus"
        const changesArrangement = layout.activePanelId !== panelId
        // A user's own navigation is a newer choice than the arrangement an
        // outage displaced, so it drops the remembered one. An automatic reveal
        // only does when nothing was pinned: under a pin it would have been
        // queued, and the restore queues it then (see `reconcilePanels`).
        const explicit = force || userPinned
        const displacedIntent = !changesArrangement
          ? (layout.displacedIntent ?? null)
          : explicit
            ? null
            : layout.displacedIntent?.userPinned
              ? (layout.displacedIntent ?? null)
              : layout.displacedIntent?.splitPanelId
                ? {
                    ...layout.displacedIntent,
                    activePanelId: null,
                    userPinned: false,
                    substitutePanelId: null,
                  }
                : null
        return {
          ...layout,
          displacedIntent,
          mode: keepSplitMode || keepFocusMode ? layout.mode : preferredMode,
          // Restoring the width here — rather than in the renderer — is what
          // makes every route free. `preferredMode` still decides
          // narrow-vs-wide; this only decides how many pixels "narrow" means
          // for *this* panel, which is a question `preferredMode` was never
          // able to answer.
          width: layout.panelWidths[panelId] ?? layout.width,
          activePanelId: panelId,
          splitPanelId: swapping ? layout.activePanelId : layout.splitPanelId,
          // Mirrored so each panel keeps the height it already had; swapping
          // panes should move the content, not resize it.
          splitRatio: swapping ? normalizeSplitRatio(100 - layout.splitRatio) : layout.splitRatio,
          userPinned: userPinned ? true : layout.userPinned,
          pendingPanelIds: layout.pendingPanelIds.filter((id) => id !== panelId),
          activatedPanelIds: layout.activatedPanelIds.includes(panelId)
            ? layout.activatedPanelIds
            : [...layout.activatedPanelIds, panelId],
        }
      }),
    }))
    return true
  }

  return {
    navigationStyle: "tabs",
    setNavigationStyle: (navigationStyle) => set(() => ({ navigationStyle })),
    closePanelTab: (scopeKey, panelId) =>
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => {
          const remaining = layout.activatedPanelIds.filter((id) => id !== panelId)
          const nextPanelId =
            layout.activePanelId === panelId
              ? layout.splitPanelId && remaining.includes(layout.splitPanelId)
                ? layout.splitPanelId
                : (remaining.at(-1) ?? null)
              : layout.activePanelId
          return {
            ...layout,
            // Closing a tab is the user arranging the workbench themselves.
            displacedIntent: null,
            activatedPanelIds: remaining,
            pendingPanelIds: layout.pendingPanelIds.filter((id) => id !== panelId),
            activePanelId: nextPanelId,
            width: nextPanelId ? (layout.panelWidths[nextPanelId] ?? layout.width) : layout.width,
            splitPanelId:
              layout.splitPanelId === panelId || layout.activePanelId === panelId
                ? null
                : layout.splitPanelId,
          }
        }),
      })),
    layouts: {},
    sessionOverrides: {},
    availablePanelIds: {},
    activatePanel: reveal,
    smartReveal: (scopeKey, panelId, preferredMode) =>
      reveal(scopeKey, panelId, preferredMode, false, false),
    navigatePanel: (scopeKey, panelId, preferredMode = "narrow") =>
      reveal(scopeKey, panelId, preferredMode, false, true),
    reconcilePanels: (scopeKey, availablePanelIds, fallbackPanelId) =>
      set((state) => {
        const availableUnchanged = sameIds(state.availablePanelIds[scopeKey], availablePanelIds)
        const existingLayout = state.layouts[scopeKey]
        const available = new Set(availablePanelIds)
        // Two layers: the arrangement the user asked for (`intended*`, which an
        // earlier outage may have parked in `displacedIntent`), and what can be
        // drawn from it now. Only the second is written over the live fields;
        // whatever of the first cannot be drawn is kept aside, not forgotten.
        const computeNext = (layout: ContextWorkbenchLayout) => {
          const displaced = layout.displacedIntent
          const intendedActive = displaced?.activePanelId ?? layout.activePanelId
          const intendedSplit = displaced?.splitPanelId ?? layout.splitPanelId
          const intendedPinned = displaced?.activePanelId ? displaced.userPinned : layout.userPinned
          const activePanelId =
            intendedActive && available.has(intendedActive)
              ? intendedActive
              : layout.activePanelId && available.has(layout.activePanelId)
                ? layout.activePanelId
                : fallbackPanelId && available.has(fallbackPanelId)
                  ? fallbackPanelId
                  : (availablePanelIds[0] ?? null)
          const activeChanged = activePanelId !== layout.activePanelId
          const restoringActive =
            displaced?.activePanelId != null && activePanelId === displaced.activePanelId
          // What an automatic reveal put in front during the outage. With the
          // pin back it would have been queued, so it is queued now.
          const revealedMeanwhile =
            restoringActive &&
            intendedPinned &&
            layout.activePanelId !== null &&
            layout.activePanelId !== displaced?.substitutePanelId &&
            layout.activePanelId !== activePanelId &&
            available.has(layout.activePanelId)
              ? layout.activePanelId
              : null
          const pendingPanelIds = [
            ...layout.pendingPanelIds,
            ...(revealedMeanwhile && !layout.pendingPanelIds.includes(revealedMeanwhile)
              ? [revealedMeanwhile]
              : []),
          ].filter((panelId) => available.has(panelId) && panelId !== activePanelId)
          // Narrow has no room for a second pane; a split cannot come back into it.
          const splitPanelId =
            intendedSplit &&
            available.has(intendedSplit) &&
            intendedSplit !== activePanelId &&
            layout.mode !== "narrow"
              ? intendedSplit
              : null
          const width =
            activeChanged && activePanelId
              ? (layout.panelWidths[activePanelId] ?? layout.width)
              : layout.width
          const userPinned = restoringActive
            ? intendedPinned
            : activeChanged
              ? false
              : layout.userPinned
          const displacedActive =
            intendedActive && intendedActive !== activePanelId && !available.has(intendedActive)
              ? intendedActive
              : null
          const displacedSplit =
            intendedSplit && splitPanelId !== intendedSplit && layout.mode !== "narrow"
              ? intendedSplit
              : null
          const displacedIntent: DisplacedLayoutIntent | null =
            displacedActive || displacedSplit
              ? {
                  activePanelId: displacedActive,
                  splitPanelId: displacedSplit,
                  userPinned: displacedActive ? intendedPinned : false,
                  substitutePanelId: displacedActive
                    ? activeChanged || !displaced?.activePanelId
                      ? activePanelId
                      : (displaced?.substitutePanelId ?? null)
                    : null,
                }
              : null
          return {
            activePanelId,
            pendingPanelIds,
            splitPanelId,
            width,
            userPinned,
            displacedIntent,
          }
        }

        // Bail out completely when nothing changed so mount/reconcile passes do
        // not mutate `lastUsedAt`, re-prune 200 scopes, or flush localStorage.
        if (existingLayout) {
          const next = computeNext(existingLayout)
          const layoutUnchanged =
            next.activePanelId === existingLayout.activePanelId &&
            next.width === existingLayout.width &&
            next.userPinned === existingLayout.userPinned &&
            next.splitPanelId === existingLayout.splitPanelId &&
            sameIds(existingLayout.pendingPanelIds, next.pendingPanelIds) &&
            sameDisplacedIntent(existingLayout.displacedIntent ?? null, next.displacedIntent)
          if (layoutUnchanged && availableUnchanged) return state
          if (layoutUnchanged) {
            return {
              availablePanelIds: {
                ...state.availablePanelIds,
                [scopeKey]: [...availablePanelIds],
              },
            }
          }
        }

        return {
          availablePanelIds: availableUnchanged
            ? state.availablePanelIds
            : { ...state.availablePanelIds, [scopeKey]: [...availablePanelIds] },
          layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
            ...layout,
            ...computeNext(layout),
          })),
        }
      }),
    markPanelActivated: (scopeKey, panelId) =>
      set((state) =>
        state.layouts[scopeKey]?.activatedPanelIds.includes(panelId)
          ? state
          : {
              layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
                ...layout,
                activatedPanelIds: layout.activatedPanelIds.includes(panelId)
                  ? layout.activatedPanelIds
                  : [...layout.activatedPanelIds, panelId],
              })),
            }
      ),
    setMode: (scopeKey, mode) =>
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
          ...layout,
          mode,
          // Narrow has no room for two stacked panes, so it closes the split.
          //
          // `collapsed` deliberately does NOT: it is a visibility state, not a
          // layout one. `bodyHidden` in the renderer merges this mode with the
          // host-driven `railOnly` precisely so the two collapse routes cannot
          // disagree — and `railOnly` hosts never write mode at all, so closing
          // here would make one route destructive and the other not.
          splitPanelId: mode === "narrow" ? null : layout.splitPanelId,
        })),
      })),
    setWidth: (scopeKey, width, panelId) =>
      set((state) => {
        const clamped = clampWidth(width)
        const existing = state.layouts[scopeKey]
        if (
          existing &&
          existing.width === clamped &&
          (!panelId || existing.panelWidths[panelId] === clamped)
        ) {
          return state
        }
        return {
          layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
            ...layout,
            width: clamped,
            // The clamped value, not the raw one: what gets restored later has
            // to be a width the workbench can actually sit at, or the memory
            // would replay an out-of-bounds drag every time the panel returns.
            panelWidths: panelId
              ? { ...layout.panelWidths, [panelId]: clamped }
              : layout.panelWidths,
          })),
        }
      }),
    setUserPinned: (scopeKey, userPinned) =>
      set((state) => ({
        // Pinning or unpinning now decides the pin; a remembered one from
        // before an outage no longer applies.
        layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
          ...layout,
          userPinned,
          displacedIntent: null,
        })),
      })),
    activateSplit: (scopeKey, panelId) => {
      const layout = get().layouts[scopeKey]
      // Fail closed on every shape `normalizeLayout` would only have to discard
      // again, and on the one the renderer gates its menu with. Returning false
      // rather than silently no-op'ing lets the caller skip the lifecycle work
      // it would otherwise do for a split that never opened.
      if (!panelId) return false
      if (!layout?.activePanelId) return false
      if (panelId === layout.activePanelId) return false
      if (!isSplitEligibleMode(layout.mode)) return false
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (current) => ({
          ...current,
          splitPanelId: panelId,
          displacedIntent: null,
          // `|| 50` was wrong in both directions: it rewrote a legitimate 0 and
          // let a hand-written 150 through. Normalizing handles both.
          splitRatio: normalizeSplitRatio(current.splitRatio),
          // Load-bearing. The renderer's mount gate is
          // `if (!visible && !activatedIn.includes(panel.id)) return null`, so a
          // panel that has never been opened would be dropped into the second
          // pane and render nothing at all.
          activatedPanelIds: current.activatedPanelIds.includes(panelId)
            ? current.activatedPanelIds
            : [...current.activatedPanelIds, panelId],
        })),
      }))
      return true
    },
    closeSplit: (scopeKey) =>
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
          ...layout,
          splitPanelId: null,
          displacedIntent: null,
        })),
      })),
    setSplitRatio: (scopeKey, ratio) =>
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => ({
          ...layout,
          // Not an inline clamp: `Math.max(20, Math.min(80, NaN))` is NaN, and a
          // NaN ratio reaches the renderer as an unparseable grid track.
          splitRatio: normalizeSplitRatio(ratio),
        })),
      })),
    removeScope: (scopeKey) =>
      set((state) => {
        const layouts = { ...state.layouts }
        delete layouts[scopeKey]
        return { layouts }
      }),
    namedLayouts: [],
    saveNamedLayout: (scopeKey, resourceKind, name) => {
      const trimmed = name.trim().slice(0, NAMED_WORKBENCH_LAYOUT_NAME_MAX)
      const layout = get().layouts[scopeKey]
      if (!trimmed || !layout?.activePanelId) return null
      const saved: NamedWorkbenchLayout = {
        id: newNamedLayoutId(),
        name: trimmed,
        resourceKind,
        // `wide` and `focus` save as wide, `narrow` and `collapsed` as narrow —
        // unless a split is open, which needs room for two panes.
        mode:
          layout.mode === "wide" || layout.mode === "focus" || layout.splitPanelId
            ? "wide"
            : "narrow",
        activePanelId: layout.activePanelId,
        splitPanelId: layout.splitPanelId,
        splitRatio: layout.splitRatio,
        savedAt: Date.now(),
      }
      set((state) => ({
        namedLayouts: normalizeNamedLayouts([
          ...state.namedLayouts.filter(
            (entry) =>
              !(
                entry.resourceKind === resourceKind &&
                entry.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase()
              )
          ),
          saved,
        ]),
      }))
      return saved
    },
    deleteNamedLayout: (id) =>
      set((state) =>
        state.namedLayouts.some((entry) => entry.id === id)
          ? { namedLayouts: state.namedLayouts.filter((entry) => entry.id !== id) }
          : state
      ),
    applyNamedLayout: (scopeKey, id, availablePanelIds) => {
      const saved = get().namedLayouts.find((entry) => entry.id === id)
      if (!saved) return { applied: false, missingPanelIds: [] }
      const available = new Set(availablePanelIds)
      const missingPanelIds = [saved.activePanelId, saved.splitPanelId].filter(
        (panelId): panelId is string => panelId !== null && !available.has(panelId)
      )
      const current = get().layouts[scopeKey]
      const frontAvailable = available.has(saved.activePanelId)
      if (!frontAvailable && !current?.activePanelId) {
        return { applied: false, missingPanelIds }
      }
      // Apply front panel, mode, split panel, and split ratio in ONE set()
      // transaction instead of 4 sequential mutations.
      set((state) => ({
        layouts: updateLayout(state.layouts, scopeKey, (layout) => {
          const activePanelId = frontAvailable ? saved.activePanelId : layout.activePanelId
          const canSplit =
            Boolean(saved.splitPanelId) &&
            available.has(saved.splitPanelId!) &&
            saved.splitPanelId !== activePanelId &&
            saved.mode === "wide"
          const splitPanelId = canSplit ? saved.splitPanelId : null
          const activated = [...layout.activatedPanelIds]
          if (activePanelId && !activated.includes(activePanelId)) activated.push(activePanelId)
          if (splitPanelId && !activated.includes(splitPanelId)) activated.push(splitPanelId)
          return {
            ...layout,
            mode: saved.mode,
            activePanelId,
            width: frontAvailable
              ? (layout.panelWidths[saved.activePanelId] ?? layout.width)
              : layout.width,
            splitPanelId,
            splitRatio: canSplit ? normalizeSplitRatio(saved.splitRatio) : layout.splitRatio,
            displacedIntent: null,
            pendingPanelIds: activePanelId
              ? layout.pendingPanelIds.filter((panelId) => panelId !== activePanelId)
              : layout.pendingPanelIds,
            activatedPanelIds: activated,
          }
        }),
      }))
      return { applied: true, missingPanelIds }
    },
    setSessionOverride: (resourceKey, sessionId) =>
      set((state) => {
        const sessionOverrides = { ...state.sessionOverrides }
        if (sessionId) sessionOverrides[resourceKey] = sessionId
        else delete sessionOverrides[resourceKey]
        return { sessionOverrides }
      }),
  }
}

let namedLayoutCounter = 0
function newNamedLayoutId(): string {
  namedLayoutCounter += 1
  return `layout-${Date.now().toString(36)}-${namedLayoutCounter.toString(36)}`
}

/**
 * Keep the saved layouts well-formed and bounded: drop malformed entries (a
 * hand-edited or partially written store), and keep the newest
 * {@link NAMED_WORKBENCH_LAYOUT_LIMIT} per resource kind.
 */
export function normalizeNamedLayouts(entries: unknown): NamedWorkbenchLayout[] {
  if (!Array.isArray(entries)) return []
  const valid = entries.filter(
    (entry): entry is NamedWorkbenchLayout =>
      !!entry &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      typeof entry.name === "string" &&
      entry.name.trim().length > 0 &&
      typeof entry.resourceKind === "string" &&
      (entry.mode === "narrow" || entry.mode === "wide") &&
      typeof entry.activePanelId === "string" &&
      entry.activePanelId.length > 0 &&
      (entry.splitPanelId === null || typeof entry.splitPanelId === "string") &&
      typeof entry.savedAt === "number"
  )
  const perKind = new Map<string, number>()
  const kept: NamedWorkbenchLayout[] = []
  for (const entry of [...valid].reverse()) {
    const count = perKind.get(entry.resourceKind) ?? 0
    if (count >= NAMED_WORKBENCH_LAYOUT_LIMIT) continue
    perKind.set(entry.resourceKind, count + 1)
    kept.push({
      ...entry,
      name: entry.name.trim().slice(0, NAMED_WORKBENCH_LAYOUT_NAME_MAX),
      splitPanelId:
        entry.splitPanelId && entry.splitPanelId !== entry.activePanelId
          ? entry.splitPanelId
          : null,
      splitRatio: normalizeSplitRatio(entry.splitRatio),
    })
  }
  return kept.reverse()
}

function sameIds(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return (
    left !== undefined && left.length === right.length && left.every((id, i) => id === right[i])
  )
}

/** Test-only isolated store; production uses the persisted bound store below. */
export function createContextWorkbenchStoreForTesting() {
  return createStore<ContextWorkbenchState>()(stateCreator)
}

export const useContextWorkbenchStore = create<ContextWorkbenchState>()(
  persist(stateCreator, {
    name: "cognia-context-workbench-v1",
    storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
    version: 3,
    // `splitPanelId` was saved before 3 but never shown. Read now, it would open
    // a second pane nobody asked for.
    migrate: keepSavedState({ startOverBefore: 3 }),
    partialize: (state) => ({
      // `updateLayout` and `merge` already prune and normalize `state.layouts`;
      // avoid sorting 200 scopes a second time on every write.
      layouts: withoutTakeoverModes(state.layouts),
      sessionOverrides: state.sessionOverrides,
      navigationStyle: state.navigationStyle,
      namedLayouts: state.namedLayouts,
    }),
    merge: restoreFields<
      Pick<
        ContextWorkbenchState,
        "layouts" | "sessionOverrides" | "navigationStyle" | "namedLayouts"
      >
    >(
      { layouts: {}, sessionOverrides: {}, navigationStyle: "tabs", namedLayouts: [] },
      {
        layouts: (saved) => withoutTakeoverModes(pruneContextWorkbenchLayouts(saved)),
        navigationStyle: oneOf(["tabs", "rail"], "tabs"),
        namedLayouts: normalizeNamedLayouts,
      }
    ),
  })
)
