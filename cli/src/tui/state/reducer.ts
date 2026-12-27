import {
  createExternalAgentUiState,
  reduceExternalAgentUiState,
} from "@/lib/ai/agent/external/session/extension-ui-state"
import { nextPasteId, placeholderFor } from "@/lib/paste-collapse"
import { historyDown, historyUp, inHistory } from "../input/history"
import { moveVisualRow } from "../input/composer-viewport"
import { settingsSections } from "../runtime/settings-sections"
import { agentStatusLimits } from "../runtime/limits-data"
import { backendModelMetaTarget } from "../runtime/backend-identity"
import {
  collapseImageRefs,
  createImagePaste,
  atomicImageEdit,
  pastePlaceholderAt,
  expandComposerPastes,
  removeImagePlaceholders,
  splitAttachmentCommand,
} from "../input/image-attachments"
/**
 * The TUI reducer — the single source of truth for the chat app's screen state.
 *
 * Pure and synchronous: every screen change is an action. Cell ids come from a
 * monotonic `seq` counter (never Date.now / Math.random — both are unavailable
 * in the esbuild build and would make tests non-deterministic).
 *
 * Streaming model: assistant text and reasoning accumulate in `inflight` and are
 * "committed" to permanent cells at tool boundaries and turn end, which keeps
 * the visual order (text → tool → text → …) faithful to arrival order.
 */
import { emptyInputState } from "./initial"
import { filterByQuery } from "../components/select-list-state"
import {
  filterInspectItems,
  filterProviderOptions,
  filterQuickActions,
  filterSelectItems,
  sessionOverlayRows,
} from "./overlay-search"
import { compactTodoCalls, foldTodoCalls, isTodoTool, isTodoWriteTool } from "../format/tools"
import { formatCompactBoundary } from "../format/compaction"
import {
  accumulateModelTotals,
  accumulateUsage,
  contextTokens,
  emptySessionTotals,
  knownTurnCostUsd,
} from "../format/usage"
import { resolveBackendModel, withModeModel } from "../../config/active-model"
import {
  builtinCapabilities as capabilitiesForBuiltin,
  isBuiltinBackend,
} from "../runtime/backend-capabilities"
import {
  isExitPlanTool,
  looksLikePlan,
  looksLikeQuestion,
  planBodyFromExitInput,
  PLAN_APPROVAL_CHOICES,
} from "../runtime/plan"
import { EDIT_BRANCH_CHOICES } from "../runtime/edit-branch"
import type { ModelPricing } from "@cognia/provider-types/provider"
import type {
  Cell,
  HistoryState,
  Inflight,
  InputBuffer,
  InputState,
  LogEntry,
  McpLogEntry,
  Overlay,
  ToolCell,
  TodoCell,
  ToolStat,
  Toast,
  TuiAction,
  TuiState,
  UsageInfo,
} from "./types"
import { applyInputEdit, bufferText, bufferFromText, insertText, isEmpty } from "../input/buffer"

/**
 * Append a composer history entry, skipping a consecutive duplicate (re-running
 * the same line shouldn't stack it twice) and capping the in-memory ring so a
 * long session can't grow it without bound. Mirrors the persisted-history cap.
 */
function pushHistoryEntry(prev: string[], entry: string): HistoryState {
  const deduped = prev[prev.length - 1] === entry ? prev : [...prev, entry]
  const entries =
    deduped.length > HISTORY_LIMIT ? deduped.slice(deduped.length - HISTORY_LIMIT) : deduped
  return { entries, index: -1, draft: "" }
}

/** Carry undelivered submissions (and the sequence) across a draft reset. */
function withSubmissions(input: InputState): Pick<InputState, "submissions" | "submissionSeq"> {
  return {
    ...(input.submissions ? { submissions: input.submissions } : {}),
    ...(input.submissionSeq !== undefined ? { submissionSeq: input.submissionSeq } : {}),
  }
}

function makeId(seq: number): string {
  return `c${seq}`
}

function patchToolCellInPlace(
  state: TuiState,
  callKey: string,
  patch: (cell: ToolCell) => ToolCell,
  skipNoop = false
): TuiState | null {
  const isNoop = (prior: ToolCell, next: ToolCell) =>
    skipNoop &&
    next.toolName === prior.toolName &&
    next.displayTitle === prior.displayTitle &&
    sameToolInput(next.input, prior.input)

  const inflightIdx = state.inflight.tools.findIndex((tool) => tool.callKey === callKey)
  if (inflightIdx >= 0) {
    const prior = state.inflight.tools[inflightIdx]
    const next = patch(prior)
    if (isNoop(prior, next)) return state
    const tools = [...state.inflight.tools]
    tools[inflightIdx] = next
    return { ...state, inflight: { ...state.inflight, tools } }
  }
  const pendingIdx = state.pendingCells.findIndex(
    (cell) => cell.kind === "tool" && cell.callKey === callKey
  )
  if (pendingIdx >= 0) {
    const prior = state.pendingCells[pendingIdx] as ToolCell
    const next = patch(prior)
    if (isNoop(prior, next)) return state
    const pendingCells = [...state.pendingCells]
    pendingCells[pendingIdx] = next
    return { ...state, pendingCells }
  }
  const committedIdx = state.cells.findIndex(
    (cell) => cell.kind === "tool" && cell.callKey === callKey
  )
  if (committedIdx >= 0) {
    const prior = state.cells[committedIdx] as ToolCell
    const next = patch(prior)
    if (isNoop(prior, next)) return state
    const cells = [...state.cells]
    cells[committedIdx] = next
    return { ...state, cells }
  }
  return null
}

function patchConfigAndPop(state: TuiState, patch: Partial<TuiState["config"]>): TuiState {
  return {
    ...state,
    config: { ...state.config, ...patch },
    ...popStackedOverlay(state),
  }
}

function appendBoundedRing<T>(existing: T[], added: T[], highWater: number, trimTo: number): T[] {
  const grown = existing.concat(added)
  return grown.length > highWater ? grown.slice(grown.length - trimTo) : grown
}

type SearchableOverlayKind =
  "model" | "select" | "sessions" | "inspect" | "quickActions" | "provider"
type SearchableOverlay = Extract<Overlay, { kind: SearchableOverlayKind }>

const MODEL_QUERY_OVERLAY_KINDS: readonly SearchableOverlayKind[] = ["model"]
const GENERIC_QUERY_OVERLAY_KINDS: readonly SearchableOverlayKind[] = [
  "select",
  "sessions",
  "inspect",
  "quickActions",
  "provider",
]

function isAllowedSearchableOverlay(
  overlay: Overlay,
  allowedKinds: readonly SearchableOverlayKind[]
): overlay is SearchableOverlay {
  return (allowedKinds as readonly string[]).includes(overlay.kind)
}

function setOverlayQuery(
  state: TuiState,
  query: string,
  allowedKinds: readonly SearchableOverlayKind[]
): TuiState {
  if (!isAllowedSearchableOverlay(state.overlay, allowedKinds)) return state
  // Reset the highlight to the top of the freshly-filtered list — a typeahead
  // refinement should land on the best (first) match, not a stale row index.
  return { ...state, overlay: { ...state.overlay, query, index: 0 } }
}

/** Max transient toasts kept on screen at once (newest win; oldest drop). */
const MAX_TOASTS = 3

/** Max captured MCP log lines kept in the session ring buffer (oldest drop). */
const MAX_MCP_LOGS = 1000
/**
 * Unified log buffer sizing. The buffer is allowed to grow to
 * {@link LOG_HIGH_WATER} before a trim cuts it back to {@link LOG_TRIM_TO} —
 * amortizing the trim's O(n) slice over ~1000 lines instead of paying it on
 * every single append (which is what `MCP_LOG_APPEND` above still does).
 */
const LOG_HIGH_WATER = 2000
const LOG_TRIM_TO = 1000

/** Append a toast, keeping only the most recent {@link MAX_TOASTS}. Pure. */
function pushToast(list: Toast[], toast: Toast): Toast[] {
  const next = [...list, toast]
  return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next
}

/**
 * Locate the bash cell a streamed-output action targets. With an `id`, find that
 * exact cell (running or not); without one, fall back to the most recent
 * still-running bash cell (legacy behaviour for callers that don't pass ids).
 */
function bashCellIndex(cells: Cell[], id: string | undefined): number {
  if (id !== undefined) {
    return cells.findIndex((c) => c.id === id && c.kind === "bash")
  }
  for (let i = cells.length - 1; i >= 0; i--) {
    const c = cells[i]
    if (c.kind === "bash" && c.status === "running") return i
  }
  return -1
}

/** Index of the last user-message cell, or null when there are none. */
function lastUserCellIndex(cells: Cell[]): number | null {
  for (let i = cells.length - 1; i >= 0; i--) if (cells[i].kind === "user") return i
  return null
}

/** Index of the nearest user cell from `from` in direction `dir` (-1 earlier,
 * +1 later), or null when there's no further user cell that way. */
function adjacentUserCellIndex(cells: Cell[], from: number, dir: -1 | 1): number | null {
  for (let i = from + dir; i >= 0 && i < cells.length; i += dir) {
    if (cells[i].kind === "user") return i
  }
  return null
}

/** Max per-turn token samples kept for the usage-panel sparkline. */
const USAGE_HISTORY_LIMIT = 60

/** Append one turn's total tokens (prompt incl. cache + output) to the history. */
function pushUsageHistory(history: number[], usage: UsageInfo): number[] {
  const next = [...history, contextTokens(usage)]
  return next.length > USAGE_HISTORY_LIMIT ? next.slice(next.length - USAGE_HISTORY_LIMIT) : next
}

/** Append one turn's USD cost (SDK figure or priced estimate) to the history;
 * `null` when nothing priced the turn. */
function pushCostHistory(
  history: (number | null)[],
  usage: UsageInfo,
  pricing?: Partial<ModelPricing>
): (number | null)[] {
  const next = [...history, knownTurnCostUsd(usage, pricing)]
  return next.length > USAGE_HISTORY_LIMIT ? next.slice(next.length - USAGE_HISTORY_LIMIT) : next
}

/** Bump a tool's `calls` or `errors` tally (creating the entry on first sight). */
function bumpToolStat(
  stats: Record<string, ToolStat>,
  toolName: string,
  field: keyof ToolStat
): Record<string, ToolStat> {
  const prev = stats[toolName] ?? { calls: 0, errors: 0 }
  return { ...stats, [toolName]: { ...prev, [field]: prev[field] + 1 } }
}

/** Canonical assistant snapshots can repeat the same tool call while its JSON
 * input is still being assembled. Compare the merged payload structurally so
 * an exact repeat remains a reducer no-op (and does not bump stream activity). */
function sameToolInput(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/** A terminal turn must never leave an hourglass in static history. */
function settleRunningTools(
  tools: ToolCell[],
  status: "error" | "cancelled",
  result: string
): ToolCell[] {
  return tools.map((tool) =>
    tool.status === "running" ? { ...tool, status, result, isError: status === "error" } : tool
  )
}

/** Max composer-history entries kept in memory (matches the persisted cap). */
const HISTORY_LIMIT = 100

/** Max undo/redo snapshots kept per composer draft. */
const UNDO_LIMIT = 100

/** Push onto an undo/redo stack, dropping the oldest entry past the cap. */
function pushBounded(stack: InputBuffer[], entry: InputBuffer): InputBuffer[] {
  const next = [...stack, entry]
  return next.length > UNDO_LIMIT ? next.slice(next.length - UNDO_LIMIT) : next
}

function sameBufferText(a: InputBuffer, b: InputBuffer): boolean {
  if (a.lines === b.lines) return true
  if (a.lines.length !== b.lines.length) return false
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) return false
  }
  return true
}

/**
 * Commit any pending reasoning + assistant text in `inflight` to permanent
 * cells. Returns the grown cell list, the advanced seq, and a cleared inflight.
 */
function commitInflight(
  cells: Cell[],
  inflight: Inflight,
  seq: number
): { cells: Cell[]; seq: number; inflight: Inflight } {
  let nextSeq = seq
  const next = [...cells]
  if (inflight.thinking.length > 0) {
    next.push({ id: makeId(nextSeq++), kind: "thinking", text: inflight.thinking, collapsed: true })
  }
  if (inflight.text.length > 0) {
    next.push({ id: makeId(nextSeq++), kind: "assistant", raw: inflight.text })
  }
  return { cells: next, seq: nextSeq, inflight: { text: "", thinking: "", tools: inflight.tools } }
}

/** Seal the current text segment and commit only the prefix before a running tool.
 * Later cells stay live in arrival order; a faster concurrent result cannot
 * leapfrog a running card in the append-only transcript.
 */
function advanceTranscript(state: TuiState): TuiState {
  const sealed = commitInflight([], state.inflight, state.seq)
  const live: Cell[] = [...state.inflight.tools, ...sealed.cells, ...state.pendingCells]
  const blocked = live.findIndex((cell) => cell.kind === "tool" && cell.status === "running")
  const boundary = blocked < 0 ? live.length : blocked
  const remaining = live.slice(boundary)
  let toolCount = 0
  while (remaining[toolCount]?.kind === "tool") toolCount++
  return {
    ...state,
    // Nothing commits while the first live card still runs: keep the history's
    // identity so the transcript does not re-index or re-print it (C04).
    cells: boundary > 0 ? [...state.cells, ...live.slice(0, boundary)] : state.cells,
    seq: sealed.seq,
    inflight: { text: "", thinking: "", tools: remaining.slice(0, toolCount) as ToolCell[] },
    pendingCells: remaining.slice(toolCount),
  }
}

function appendPendingDelta(
  state: TuiState,
  kind: "assistant" | "thinking",
  delta: string
): TuiState {
  const pendingCells = [...state.pendingCells]
  const last = pendingCells.at(-1)
  if (kind === "assistant" && last?.kind === "assistant") {
    pendingCells[pendingCells.length - 1] = { ...last, raw: last.raw + delta }
  } else if (kind === "thinking" && last?.kind === "thinking") {
    pendingCells[pendingCells.length - 1] = { ...last, text: last.text + delta }
  } else {
    pendingCells.push(
      kind === "assistant"
        ? { id: makeId(state.seq), kind, raw: delta }
        : { id: makeId(state.seq), kind, text: delta, collapsed: true }
    )
    return { ...state, pendingCells, seq: state.seq + 1 }
  }
  return { ...state, pendingCells }
}

/** True while the live region still has something painted under `cells`. */
function liveRegionBusy(state: TuiState): boolean {
  return (
    state.inflight.text.length > 0 ||
    state.inflight.thinking.length > 0 ||
    state.inflight.tools.length > 0 ||
    state.pendingCells.length > 0
  )
}

/**
 * Append a transcript cell that describes the moment it arrived.
 *
 * Straight into `cells` when nothing is live, because there is nothing for it
 * to jump over. Into {@link TuiState.pendingCells} otherwise, so it paints
 * under the tool cards and the reply already on screen instead of over them,
 * and joins `cells` once that content commits.
 */
function appendTranscriptCell(state: TuiState, make: (id: string) => Cell): TuiState {
  const cell = make(makeId(state.seq))
  return liveRegionBusy(state)
    ? { ...state, pendingCells: [...state.pendingCells, cell], seq: state.seq + 1 }
    : { ...state, cells: [...state.cells, cell], seq: state.seq + 1 }
}

function sessionTodoCell(state: TuiState): TodoCell | undefined {
  // Match `replaceTodoCalls` order (`cells`, then `pendingCells`).
  for (const cell of state.cells) if (cell.kind === "todo") return cell
  for (const cell of state.pendingCells) if (cell.kind === "todo") return cell
  return undefined
}

/** Keep one visible list and its ordered source calls together across turns. */
function replaceTodoCalls(state: TuiState, toolCalls: ToolCell[]): TuiState {
  const todos = foldTodoCalls(toolCalls)
  for (const key of ["cells", "pendingCells"] as const) {
    const index = state[key].findIndex((cell) => cell.kind === "todo")
    if (index < 0) continue
    const cells = [...state[key]]
    cells[index] = { ...(cells[index] as TodoCell), todos, toolCalls }
    return { ...state, [key]: cells }
  }
  return appendTranscriptCell(state, (id) => ({ id, kind: "todo", todos, toolCalls }))
}

/** A commentary message belongs to its turn: one still open when the turn ends
 * will receive no more text. Settling it lets native scrollback print it (A11). */
function settleCommentary(state: TuiState): TuiState {
  const settle = (cells: Cell[]): Cell[] =>
    cells.some((cell) => cell.kind === "commentary" && !cell.done)
      ? cells.map((cell) =>
          cell.kind === "commentary" && !cell.done ? { ...cell, done: true } : cell
        )
      : cells
  const cells = settle(state.cells)
  const pendingCells = settle(state.pendingCells)
  return cells === state.cells && pendingCells === state.pendingCells
    ? state
    : { ...state, cells, pendingCells }
}

/** End result correlation at every turn boundary, including a new turn that
 * follows a missing terminal event. Late id-less results must not claim an old
 * call. Compact only here so same-turn streamed refinements retain order. */
function settleTodoCalls(state: TuiState, status: "done" | "cancelled"): TuiState {
  const calls = sessionTodoCell(state)?.toolCalls
  if (!calls?.length) return state
  return replaceTodoCalls(
    state,
    compactTodoCalls(
      calls.map((call) =>
        call.status === "running"
          ? {
              ...call,
              // TodoWrite's input already IS the authoritative snapshot. Only an
              // explicit failed result invalidates it; cancelling the turn does not.
              status: isTodoWriteTool(call.toolName) ? "done" : status,
            }
          : call
      )
    )
  )
}

/**
 * Move queued cells onto the end of a freshly committed cell list.
 *
 * Called at the boundaries that empty the live region, and always last, because
 * last is where the live frame has been painting them. Returns a fresh array
 * the callers go on to push their own closing cell onto.
 */
function drained(cells: Cell[], pending: Cell[]): Cell[] {
  return pending.length > 0 ? [...cells, ...pending] : [...cells]
}

/** Commit the turn's final plan text after its tools and reasoning.
 * Explicit plan signals use COMMIT_PLAN so they can stay behind live tools.
 */
function commitPlan(
  cells: Cell[],
  inflight: Inflight,
  seq: number,
  raw: string,
  prevRaw: string | undefined
): {
  cells: Cell[]
  seq: number
  inflight: Inflight
  lastPlan: { raw: string; seq: number; prevRaw?: string }
} {
  let nextSeq = seq
  const next = [...cells]
  if (inflight.thinking.length > 0) {
    next.push({ id: makeId(nextSeq++), kind: "thinking", text: inflight.thinking, collapsed: true })
  }
  const planSeq = nextSeq
  next.push({ id: makeId(nextSeq++), kind: "plan", raw })
  return {
    cells: next,
    seq: nextSeq,
    inflight: { text: "", thinking: "", tools: inflight.tools },
    lastPlan: { raw, seq: planSeq, ...(prevRaw ? { prevRaw } : {}) },
  }
}

/** How many selectable rows an overlay has (null = not a movable list). */
function overlayLength(overlay: Overlay): number | null {
  switch (overlay.kind) {
    case "permission":
      return overlay.choices.length
    case "model":
      // The `/model` overlay navigates the FILTERED view, so its length must
      // reflect the active typeahead query (else OVERLAY_MOVE/SET_INDEX would
      // range over hidden rows and the highlight could land off-screen).
      return filterByQuery(overlay.options, overlay.query).length
    case "mode":
      return overlay.options.length
    case "provider":
      // The `/provider` picker navigates the FILTERED view (same reason as
      // `model`), so the length must reflect the active typeahead query.
      return filterProviderOptions(overlay.options, overlay.query ?? "").length
    case "subagentModels":
      return overlay.rows.length
    case "settings":
      return overlay.sections[overlay.section]?.rows.length ?? 0
    case "sessions":
      // Searchable overlays navigate the FILTERED view (same reason as `model`),
      // so the length must reflect the active typeahead query — or, while it
      // searches what was said, the sessions that search matched.
      return sessionOverlayRows(overlay).length
    case "select":
      return filterSelectItems(overlay.items, overlay.query ?? "").length
    case "inspect":
      return filterInspectItems(overlay.items, overlay.query ?? "").length
    case "quickActions":
      return filterQuickActions(overlay.rows, overlay.query ?? "").length
    case "plan":
      return PLAN_APPROVAL_CHOICES.length
    case "editBranch":
      return EDIT_BRANCH_CHOICES.length
    default:
      return null
  }
}

/** Pop the most recently pushed overlay (e.g. `/settings`) when a sub-overlay
 * commits a config change, or close to `{ kind: "none" }` when unstacked. */
function popStackedOverlay(state: TuiState): Pick<TuiState, "overlay" | "overlayStack"> {
  const stack = state.overlayStack ?? []
  if (stack.length > 0) {
    const restored = stack[stack.length - 1]
    const remaining = stack.slice(0, -1)
    return {
      overlay: restored,
      overlayStack: remaining.length > 0 ? remaining : undefined,
    }
  }
  return { overlay: { kind: "none" }, overlayStack: undefined }
}

// Only ever called for an overlay `overlayLength` reported as indexable, so the
// spread always lands on a member that carries `index`.
function withOverlayIndex(overlay: Overlay, index: number): Overlay {
  return { ...overlay, index } as Overlay
}

/** Actions that signal live stream activity — each bumps `streamSeq` so the App
 * can timestamp "last activity" for the stall hint without the reducer touching
 * a clock (which is unavailable in the build and would break determinism). */
const STREAM_ACTIVITY = new Set<TuiAction["type"]>([
  "INFLIGHT_TEXT",
  "INFLIGHT_THINKING",
  "COMMENTARY_DELTA",
  "CONTENT_PART_UPSERT",
  "TOOL_CALL",
  "TOOL_UPDATE",
  "TOOL_RESULT",
  "SET_USAGE",
  "SET_CONTEXT_USAGE",
])

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  const next = reduceInner(state, action)
  // Bump the monotonic stream-activity counter on each delta (only when the
  // action actually produced new state) so the stall watcher re-arms.
  return next !== state && STREAM_ACTIVITY.has(action.type)
    ? { ...next, streamSeq: next.streamSeq + 1 }
    : next
}

function reduceInner(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    // ── Streaming ─────────────────────────────────────────────────────────────
    case "INFLIGHT_TEXT": {
      if (!action.delta) return state
      if (state.pendingCells.length > 0 || state.inflight.thinking.length > 0) {
        state = advanceTranscript(state)
      }
      if (state.pendingCells.length > 0) return appendPendingDelta(state, "assistant", action.delta)
      return { ...state, inflight: { ...state.inflight, text: state.inflight.text + action.delta } }
    }
    case "INFLIGHT_THINKING": {
      if (!action.delta) return state
      if (state.pendingCells.length > 0 || state.inflight.text.length > 0) {
        state = advanceTranscript(state)
      }
      if (state.pendingCells.length > 0) return appendPendingDelta(state, "thinking", action.delta)
      return {
        ...state,
        inflight: { ...state.inflight, thinking: state.inflight.thinking + action.delta },
      }
    }
    case "COMMENTARY_DELTA": {
      for (const key of ["cells", "pendingCells"] as const) {
        const existing = state[key].findIndex(
          (cell) => cell.kind === "commentary" && cell.messageId === action.messageId
        )
        if (existing < 0) continue
        const cells = [...state[key]]
        const cell = cells[existing]
        if (cell.kind !== "commentary") return state
        cells[existing] = { ...cell, text: cell.text + action.delta, done: action.done }
        return { ...state, [key]: cells }
      }
      return appendTranscriptCell(state, (id) => ({
        id,
        kind: "commentary",
        messageId: action.messageId,
        text: action.delta,
        done: action.done,
      }))
    }
    case "CONTENT_PART_UPSERT": {
      for (const key of ["cells", "pendingCells"] as const) {
        const existing = state[key].findIndex(
          (cell) => cell.kind === "content-part" && cell.partId === action.partId
        )
        if (existing < 0) continue
        const cells = [...state[key]]
        const cell = cells[existing]
        if (cell.kind !== "content-part") return state
        cells[existing] = { ...cell, part: action.part }
        return { ...state, [key]: cells }
      }
      return appendTranscriptCell(state, (id) => ({
        id,
        kind: "content-part",
        partId: action.partId,
        part: action.part,
      }))
    }
    case "CONTENT_PART_REMOVE": {
      const keep = (cell: Cell): boolean =>
        cell.kind !== "content-part" || cell.partId !== action.partId
      const cells = state.cells.filter(keep)
      const pendingCells = state.pendingCells.filter(keep)
      return cells.length === state.cells.length &&
        pendingCells.length === state.pendingCells.length
        ? state
        : { ...state, cells, pendingCells }
    }
    case "CANONICAL_EVENT_NOTICE": {
      if (action.ephemeral) {
        return {
          ...state,
          toasts: pushToast(state.toasts, {
            id: action.eventId,
            severity: action.level === "warning" ? "warn" : action.level,
            message: `${action.title}: ${action.summary}`,
          }),
        }
      }
      const isDuplicateCanonicalEvent = (cell: Cell) =>
        cell.kind === "canonical-event" && cell.eventId === action.eventId
      if (
        state.cells.some(isDuplicateCanonicalEvent) ||
        state.pendingCells.some(isDuplicateCanonicalEvent)
      ) {
        return state
      }
      return appendTranscriptCell(state, (id) => ({
        id,
        kind: "canonical-event",
        eventId: action.eventId,
        level: action.level,
        title: action.title,
        summary: action.summary,
      }))
    }
    case "COMMIT_PLAN": {
      // Programmatic plan capture from the `/plan explore` pipeline: the Plan
      // subagent's markdown IS the plan (no ExitPlanMode tool call). Route it
      // through the SAME commit path as the tool signal so it lands in `lastPlan`
      // and the App opens the approval overlay. Independent of permission mode —
      // the pipeline can be kicked from any mode.
      const raw = action.raw.trim()
      if (!raw) return state
      state = advanceTranscript(state)
      const planSeq = state.seq
      const placed = appendTranscriptCell(state, (id) => ({ id, kind: "plan", raw }))
      return {
        ...placed,
        lastPlan: { raw, seq: planSeq, ...(state.lastPlan ? { prevRaw: state.lastPlan.raw } : {}) },
        planCapturedThisTurn: true,
      }
    }
    case "TOOL_CALL": {
      // Primary plan-ready signal: in plan mode, an `ExitPlanMode` /
      // `exit_plan_mode` tool call means the agent is presenting its final plan
      // (never a clarifying question — those stay plain text). Capture the plan
      // body from the tool input into a PlanCell + `lastPlan` (the App opens the
      // approval overlay) and DON'T render a ⏳ tool cell for it. The
      // `planCapturedThisTurn` flag both suppresses the TURN_COMMIT heuristic
      // and guards against a duplicate capture from an assistant-snapshot echo.
      if (state.config.permissionMode === "plan" && isExitPlanTool(action.toolName)) {
        if (state.planCapturedThisTurn) return state
        const body = planBodyFromExitInput(action.input)
        if (body) {
          return reduceInner(state, { type: "COMMIT_PLAN", raw: body })
        }
        // Malformed input (no usable plan body): fall through to render it as a
        // normal tool cell rather than swallowing the call.
      }
      if (isTodoTool(action.toolName)) {
        const toolCalls = [...(sessionTodoCell(state)?.toolCalls ?? [])]
        const index = toolCalls.findIndex(
          (call) => !call.taskCheckpoint && call.callKey === action.callKey
        )
        // ACP reuses a correlation key for independent authoritative snapshots;
        // those are new events, unlike refinements of an ordinary tool call.
        const planSnapshot = action.callKey === "external-plan" && action.toolName === "TodoWrite"
        if (index >= 0 && !planSnapshot) {
          const prior = toolCalls[index]
          toolCalls[index] = {
            ...prior,
            toolName: action.toolName,
            input: { ...prior.input, ...action.input },
          }
        } else {
          if (index >= 0) toolCalls.splice(index, 1)
          state = advanceTranscript(state)
          toolCalls.push({
            id: action.callKey,
            kind: "tool",
            callKey: action.callKey,
            toolName: action.toolName,
            input: action.input,
            status: planSnapshot ? "done" : "running",
            collapsed: true,
          })
          state = { ...state, toolStats: bumpToolStat(state.toolStats, action.toolName, "calls") }
        }
        return replaceTodoCalls(state, toolCalls)
      }
      // Canonical snapshots repeat tool_use blocks as streamed input becomes
      // available. Treat every repeat of the same stable callKey as an in-place
      // refinement — running OR already settled — so it cannot create another
      // ordering boundary/card. This also upgrades the initial `{}` input to the
      // final structured payload used by the detail panel.
      const refined = patchToolCellInPlace(
        state,
        action.callKey,
        (tool) => ({
          ...tool,
          toolName: action.toolName || tool.toolName,
          ...(action.displayTitle ? { displayTitle: action.displayTitle } : {}),
          input: { ...tool.input, ...action.input },
        }),
        true
      )
      if (refined) return refined
      state = advanceTranscript(state)
      let seq = state.seq
      const remainingTools = [...state.inflight.tools]
      const toolStats = bumpToolStat(state.toolStats, action.toolName, "calls")
      // ── add the new tool to the live inflight area ───────────────────────
      const tool: ToolCell = {
        id: makeId(seq++),
        kind: "tool",
        callKey: action.callKey,
        toolName: action.toolName,
        ...(action.displayTitle ? { displayTitle: action.displayTitle } : {}),
        input: action.input,
        status: "running",
        // Tools collapse by default (Claude-Code look); a user pref can flip it.
        collapsed: state.config.render?.collapseToolsByDefault !== false,
      }
      if (state.pendingCells.length > 0) {
        return { ...state, seq, pendingCells: [...state.pendingCells, tool], toolStats }
      }
      remainingTools.push(tool)
      return {
        ...state,
        seq,
        inflight: { text: "", thinking: "", tools: remainingTools },
        toolStats,
      }
    }
    case "TOOL_UPDATE": {
      const taskCall = sessionTodoCell(state)?.toolCalls?.find(
        (call) => !call.taskCheckpoint && call.callKey === action.callKey
      )
      if (taskCall || (action.toolName && isTodoTool(action.toolName))) {
        return reduceInner(state, {
          type: "TOOL_CALL",
          callKey: action.callKey,
          toolName: action.toolName ?? taskCall!.toolName,
          input: action.input ?? {},
        })
      }
      const patched = patchToolCellInPlace(state, action.callKey, (cell) => ({
        ...cell,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.displayTitle ? { displayTitle: action.displayTitle } : {}),
        ...(action.input ? { input: { ...cell.input, ...action.input } } : {}),
      }))
      if (patched) return patched
      // The update outran its `TOOL_CALL` (or the call was never announced):
      // materialize the card rather than dropping the content. Idempotent —
      // every later update for this key now finds it above.
      return reduceInner(state, {
        type: "TOOL_CALL",
        callKey: action.callKey,
        toolName: action.toolName ?? "external",
        input: action.input ?? {},
        ...(action.displayTitle ? { displayTitle: action.displayTitle } : {}),
      })
    }
    case "TOOL_RESULT": {
      const toolCalls = [...(sessionTodoCell(state)?.toolCalls ?? [])]
      const taskIndex = toolCalls.findIndex(
        (call) =>
          call.status === "running" &&
          (action.callKey
            ? call.callKey === action.callKey
            : !!action.toolName && call.toolName === action.toolName)
      )
      if (taskIndex >= 0) {
        const prior = toolCalls[taskIndex]
        toolCalls[taskIndex] = {
          ...prior,
          status: action.isError ? "error" : "done",
          result: action.result,
          isError: action.isError,
        }
        state = replaceTodoCalls(
          {
            ...state,
            toolStats: action.isError
              ? bumpToolStat(state.toolStats, prior.toolName, "errors")
              : state.toolStats,
          },
          toolCalls
        )
        // Failed task mutations must roll back the list AND retain the same
        // visible/searchable/exportable error record as any other failed tool.
        return action.isError
          ? appendTranscriptCell(state, (id) => ({ ...toolCalls[taskIndex], id }))
          : state
      }
      // Search hot regions first (`inflight.tools`, then `pendingCells`, then `state.cells`)
      // without building a flatMap copy of the entire transcript history on every tool result.
      type ToolLocation = {
        tool: ToolCell
        index: number
        region: "tools" | "pendingCells" | "cells"
      }
      let match: ToolLocation | undefined
      let settledKeySeen = false
      let nameFallback: ToolLocation | undefined
      let runningCount = 0
      let soleRunning: ToolLocation | undefined

      const inspectTool = (
        tool: ToolCell,
        index: number,
        region: ToolLocation["region"]
      ): boolean => {
        if (tool.status === "running") {
          runningCount += 1
          if (runningCount === 1) soleRunning = { tool, index, region }
          if (action.callKey && tool.callKey === action.callKey) {
            match = { tool, index, region }
            return true
          }
          if (!nameFallback && action.toolName && tool.toolName === action.toolName) {
            nameFallback = { tool, index, region }
          }
        } else if (action.callKey && tool.callKey === action.callKey) {
          settledKeySeen = true
        }
        return false
      }

      let foundExact = false
      for (let i = 0; i < state.inflight.tools.length; i += 1) {
        if (inspectTool(state.inflight.tools[i]!, i, "tools")) {
          foundExact = true
          break
        }
      }
      if (!foundExact) {
        for (let i = 0; i < state.pendingCells.length; i += 1) {
          const cell = state.pendingCells[i]!
          if (cell.kind === "tool" && inspectTool(cell, i, "pendingCells")) {
            foundExact = true
            break
          }
        }
      }
      if (!foundExact) {
        for (let i = 0; i < state.cells.length; i += 1) {
          const cell = state.cells[i]!
          if (cell.kind === "tool" && inspectTool(cell, i, "cells")) {
            foundExact = true
            break
          }
        }
      }
      // A key whose call already settled is a repeat (a re-sent envelope, a
      // replay): it must never settle a different call of the same name (A13).
      if (!match && action.callKey && settledKeySeen) return state
      if (!match && action.toolName) match = nameFallback
      // ADR0053: never guess among concurrent tools for a nameless/keyless result.
      if (!match && !action.callKey && !action.toolName && runningCount === 1) match = soleRunning
      if (!match) return state
      const { tool, index, region } = match
      const updated: ToolCell = {
        ...tool,
        status: action.isError ? "error" : "done",
        result: action.result,
        isError: action.isError,
      }
      const toolStats = action.isError
        ? bumpToolStat(state.toolStats, tool.toolName, "errors")
        : state.toolStats
      if (region === "tools") {
        const tools = [...state.inflight.tools]
        tools[index] = updated
        return { ...state, inflight: { ...state.inflight, tools }, toolStats }
      }
      const cells = [...state[region]]
      cells[index] = updated
      return { ...state, [region]: cells, toolStats }
    }

    // ── Usage (per-turn, streamed from the SDK result message) ──────────────────
    case "SET_USAGE": {
      // Attribute this turn to the model that ran it (resolved from the active
      // config) so the panel can break usage down per model like `/usage`.
      const turnModel =
        resolveBackendModel(state.config, state.backendCapabilities?.presetId) ?? "default"
      const reportedWindow = action.usage.contextWindow
      return {
        ...state,
        usage: action.usage,
        ...(reportedWindow && reportedWindow > 0
          ? {
              modelMeta: {
                ...state.modelMeta,
                modelId: turnModel,
                contextWindow: reportedWindow,
                runtime: true,
              },
            }
          : {}),
        sessionTotals: accumulateUsage(state.sessionTotals, action.usage, state.modelMeta?.pricing),
        modelTotals: accumulateModelTotals(
          state.modelTotals,
          turnModel,
          action.usage,
          state.modelMeta?.pricing
        ),
        usageHistory: pushUsageHistory(state.usageHistory, action.usage),
        costHistory: pushCostHistory(state.costHistory, action.usage, state.modelMeta?.pricing),
        usageSeenThisTurn: true,
      }
    }
    case "SET_CONTEXT_USAGE": {
      const turnModel =
        resolveBackendModel(state.config, state.backendCapabilities?.presetId) ?? "default"
      return {
        ...state,
        usage: {
          ...state.usage,
          contextTokens: action.used,
          contextWindow: action.size,
        },
        modelMeta: {
          ...state.modelMeta,
          modelId: turnModel,
          contextWindow: action.size,
          runtime: true,
        },
      }
    }
    case "SET_RATE_LIMITS":
      // Account-level live quota — persists across /clear (a fresh chat doesn't
      // reset the API key's per-window remaining), overwritten by each response.
      return isBuiltinBackend(state.config.agentBackend)
        ? { ...state, rateLimits: action.snapshot }
        : state
    case "SET_AGENT_RATE_LIMIT": {
      const key = action.event.rateLimitType ?? "default"
      const agentRateLimits = {
        ...state.agentRateLimits,
        [key]: {
          ...action.event,
          ...(Number.isFinite(action.receivedAt) ? { receivedAt: action.receivedAt } : {}),
        },
      }
      const provider = backendModelMetaTarget(
        state.config,
        state.backendCapabilities?.presetId
      ).provider
      const snapshots = agentStatusLimits(
        provider,
        agentRateLimits,
        state.overlay.kind === "limits" ? state.overlay.now : Date.now(),
        state.config.locale
      )
      const toastId = `agent-quota:${key}`
      // Warn only on a status transition, and remove that warning when the
      // provider reports recovery. Repeated pushes must not create a storm.
      const statusToasts =
        action.event.status === "allowed"
          ? state.toasts.filter((toast) => toast.id !== toastId)
          : state.agentRateLimits?.[key]?.status === action.event.status
            ? state.toasts
            : pushToast(state.toasts, {
                id: toastId,
                severity: action.event.status === "rejected" ? "error" : "warn",
                message:
                  snapshots[0].meters.find((meter) => meter.id === `native/${key}`)?.label ?? key,
              })
      // Codex-parity early warning: the status toast only fires once the
      // provider flips to warning/rejected — often too late to pace a turn.
      // Fire once on the UPWARD 50%-utilization crossing instead (a window
      // reset drops utilization below the mark, re-arming the next window).
      const halfToastId = `agent-quota:half:${key}`
      const prevUtil = state.agentRateLimits?.[key]?.utilization
      const nextUtil = action.event.utilization
      const toasts =
        typeof nextUtil === "number" && Number.isFinite(nextUtil)
          ? nextUtil >= 0.5
            ? typeof prevUtil === "number" && Number.isFinite(prevUtil) && prevUtil >= 0.5
              ? statusToasts
              : pushToast(
                  statusToasts.filter((toast) => toast.id !== halfToastId),
                  {
                    id: halfToastId,
                    severity: "warn",
                    message: `${action.event.rateLimitType ?? key} window ${Math.round(nextUtil * 100)}% used`,
                    hint: "Half the quota window is gone — check /limits for reset timing.",
                  }
                )
            : statusToasts.filter((toast) => toast.id !== halfToastId)
          : // No utilization reading: an `allowed` recovery still retires the
            // early warning (the window reset behind it).
            action.event.status === "allowed"
            ? statusToasts.filter((toast) => toast.id !== halfToastId)
            : statusToasts
      return {
        ...state,
        agentRateLimits,
        toasts,
        ...(state.overlay.kind === "limits"
          ? {
              overlay: {
                ...state.overlay,
                loading: false,
                requestId: undefined,
                snapshots,
              },
            }
          : {}),
      }
    }
    case "CLEAR_AGENT_RATE_LIMITS":
      return {
        ...state,
        agentRateLimits: undefined,
        toasts: state.toasts.filter((toast) => !toast.id.startsWith("agent-quota:")),
        rateLimits: undefined,
        overlay: state.overlay.kind === "limits" ? { kind: "none" } : state.overlay,
      }
    case "SET_MODEL_META": {
      // A catalog lookup may have started before the live backend reported its
      // actual window. Keep the authoritative runtime value while still taking
      // any late-arriving pricing metadata; a model/provider switch clears
      // modelMeta, so this cannot leak a window across models.
      const runtimeMeta = state.modelMeta
      if (runtimeMeta?.runtime && runtimeMeta.modelId === action.meta.modelId) {
        return {
          ...state,
          modelMeta: {
            ...action.meta,
            contextWindow: runtimeMeta.contextWindow,
            runtime: true,
          },
        }
      }
      return { ...state, modelMeta: action.meta }
    }

    // ── Turn lifecycle ──────────────────────────────────────────────────────────
    case "REMOTE_USER_INPUT":
      return {
        ...state,
        cells: [...state.cells, { id: makeId(state.seq), kind: "user", text: action.text }],
        seq: state.seq + 1,
      }
    case "TURN_START": {
      state = settleTodoCalls(state, "cancelled")
      // A queue can survive a turn that never reached a commit boundary. Flush
      // it ahead of the new prompt rather than losing it or letting it drift
      // into the next turn's output.
      const cells = [
        ...drained(state.cells, state.pendingCells),
        ...(action.echo === false
          ? []
          : [
              {
                id: makeId(state.seq),
                kind: "user",
                text: action.prompt,
                ...(action.turn === undefined ? {} : { turn: action.turn }),
              } as Cell,
            ]),
      ]
      return {
        ...state,
        cells,
        pendingCells: [],
        seq: state.seq + (action.echo === false ? 0 : 1),
        inflight: { text: "", thinking: "", tools: [] },
        // A new turn's reveal must start from zero rather than inherit the
        // previous turn's character count.
        streamEpoch: state.streamEpoch + 1,
        turnStatus: "streaming",
        turnActivity: undefined,
        usageSeenThisTurn: false,
        planCapturedThisTurn: false,
        // A Host turn may start while a local subagent is waiting on a gate.
        overlay:
          state.attached &&
          (state.overlay.kind === "permission" || state.overlay.kind === "askUser")
            ? state.overlay
            : { kind: "none" },
        // A fresh send respawns a dead sidecar, so clear the "backend down" flag.
        sidecarDown: false,
      }
    }
    case "REMOTE_PERMISSION_RESOLVED":
      return state.overlay.kind === "permission" && state.overlay.req.requestId === action.requestId
        ? { ...state, overlay: { kind: "none" } }
        : state
    case "TURN_COMMIT": {
      state = settleCommentary(settleTodoCalls(state, "done"))
      // Guarded fallback to the text heuristic: only when the structured
      // ExitPlanMode signal did NOT already capture a plan this turn, we're in
      // plan mode, the reply reads like a plan, AND it is not a clarifying
      // question. The exit-plan tool (handled in TOOL_CALL) is the primary
      // trigger; this catches providers/cases that present a plan as plain text.
      const isPlan =
        !state.planCapturedThisTurn &&
        state.config.permissionMode === "plan" &&
        looksLikePlan(state.inflight.text) &&
        !looksLikeQuestion(state.inflight.text)
      // Flush any remaining inflight tools BEFORE committing the trailing text.
      // A tool's preceding narration was already committed at its own TOOL_CALL,
      // so whatever text sits in inflight now streamed AFTER these tools — and the
      // live Inflight frame renders tools above that text. Committing text first
      // would flip a finished tool card below the final answer (the "tool output
      // ends up after the answer" bug). Seeding the commit base with the tools
      // keeps the static transcript order identical to the live frame.
      const baseCells =
        state.inflight.tools.length > 0 ? [...state.cells, ...state.inflight.tools] : state.cells
      let committed: { cells: Cell[]; seq: number; inflight: Inflight }
      let lastPlan = state.lastPlan
      if (isPlan) {
        const p = commitPlan(
          baseCells,
          state.inflight,
          state.seq,
          state.inflight.text,
          state.lastPlan?.raw
        )
        committed = { cells: p.cells, seq: p.seq, inflight: p.inflight }
        lastPlan = p.lastPlan
      } else {
        committed = commitInflight(baseCells, state.inflight, state.seq)
      }
      // Queued notices land last, which is exactly where the live frame has
      // been painting them: the committed transcript reads the same as the
      // screen it replaces.
      const finalCells = drained(committed.cells, state.pendingCells)
      // The native Anthropic path streams usage via SET_USAGE; only fall back to
      // the resolved result's usage when no stream event landed (ai-sdk path),
      // so a turn's tokens/cost are never counted twice.
      const fallbackUsage =
        !state.usageSeenThisTurn && action.result.usage ? action.result.usage : undefined
      // Most external adapters emit done{tokenUsage} without a duration — the
      // SET_USAGE that landed therefore can't feed the tok/s readout or the
      // session-duration total. The resolved result measured the same
      // wall-clock window, so backfill it (never overwriting a duration the
      // stream did carry).
      const missingDurationMs =
        !fallbackUsage &&
        state.usage?.durationMs === undefined &&
        typeof action.result.usage?.durationMs === "number" &&
        action.result.usage.durationMs > 0
          ? action.result.usage.durationMs
          : undefined
      const turnModel =
        resolveBackendModel(state.config, state.backendCapabilities?.presetId) ?? "default"
      return {
        ...state,
        cells: finalCells,
        pendingCells: [],
        seq: committed.seq,
        inflight: { text: "", thinking: "", tools: [] },
        turnStatus: "idle",
        turnActivity: undefined,
        lastPlan,
        lastCompletion: { kind: "turn", status: "done", label: "Response ready" },
        ...(missingDurationMs !== undefined && state.usage
          ? {
              usage: { ...state.usage, durationMs: missingDurationMs },
              sessionTotals: {
                ...state.sessionTotals,
                durationMs: state.sessionTotals.durationMs + missingDurationMs,
              },
              modelTotals: state.modelTotals[turnModel]
                ? {
                    ...state.modelTotals,
                    [turnModel]: {
                      ...state.modelTotals[turnModel],
                      durationMs: state.modelTotals[turnModel].durationMs + missingDurationMs,
                    },
                  }
                : state.modelTotals,
            }
          : {}),
        ...(fallbackUsage
          ? {
              usage: fallbackUsage,
              sessionTotals: accumulateUsage(
                state.sessionTotals,
                fallbackUsage,
                state.modelMeta?.pricing
              ),
              modelTotals: accumulateModelTotals(
                state.modelTotals,
                turnModel,
                fallbackUsage,
                state.modelMeta?.pricing
              ),
              usageHistory: pushUsageHistory(state.usageHistory, fallbackUsage),
              costHistory: pushCostHistory(
                state.costHistory,
                fallbackUsage,
                state.modelMeta?.pricing
              ),
            }
          : {}),
      }
    }
    case "TURN_ERROR": {
      state = settleCommentary(settleTodoCalls(state, "cancelled"))
      // Flush tools before the trailing text (see TURN_COMMIT) so an interrupted
      // turn's finished tool cards stay above the partial answer, not below it.
      const terminalTools = settleRunningTools(
        state.inflight.tools,
        "error",
        `Turn ended before this tool completed: ${action.message}`
      )
      const baseCells = terminalTools.length > 0 ? [...state.cells, ...terminalTools] : state.cells
      const committed = commitInflight(baseCells, state.inflight, state.seq)
      const finalCells = drained(
        committed.cells,
        state.pendingCells.map((cell) =>
          cell.kind === "tool"
            ? settleRunningTools(
                [cell],
                "error",
                `Turn ended before this tool completed: ${action.message}`
              )[0]
            : cell
        )
      )
      finalCells.push({
        id: makeId(committed.seq),
        kind: "error",
        message: action.message,
        ...(action.hint ? { hint: action.hint } : {}),
        ...(action.category ? { category: action.category } : {}),
      })
      return {
        ...state,
        cells: finalCells,
        pendingCells: [],
        seq: committed.seq + 1,
        inflight: { text: "", thinking: "", tools: [] },
        turnStatus: "idle",
        turnActivity: undefined,
        lastCompletion: { kind: "turn", status: "error", label: action.title ?? "Error" },
      }
    }
    case "TURN_ABORTED": {
      state = settleCommentary(settleTodoCalls(state, "cancelled"))
      // Flush tools before the trailing text (see TURN_COMMIT) so an aborted
      // turn's finished tool cards stay above the partial answer, not below it.
      const terminalTools = settleRunningTools(
        state.inflight.tools,
        "cancelled",
        "Cancelled by user."
      )
      // The key handler adds an immediate interruption boundary so a blocked
      // permission/tool call acknowledges the keypress synchronously. Move that
      // boundary behind the settled tools/partial reply instead of duplicating it.
      // It is queued rather than committed while the turn is still live, so the
      // queue is where to look for it first.
      const queued = state.pendingCells
      const isInterruption = (cell: Cell): boolean =>
        cell.kind === "notice" && cell.tone === "interrupted"
      const lastCell = state.cells.at(-1)
      const priorCells =
        lastCell && isInterruption(lastCell) ? state.cells.slice(0, -1) : state.cells
      const carried = queued
        .filter((cell) => !isInterruption(cell))
        .map((cell) =>
          cell.kind === "tool"
            ? settleRunningTools([cell], "cancelled", "Cancelled by user.")[0]
            : cell
        )
      const baseCells = terminalTools.length > 0 ? [...priorCells, ...terminalTools] : priorCells
      const committed = commitInflight(baseCells, state.inflight, state.seq)
      const finalCells = drained(committed.cells, carried)
      finalCells.push({
        id: makeId(committed.seq),
        kind: "notice",
        message: "Turn stopped by user.",
        tone: "interrupted",
      })
      return {
        ...state,
        cells: finalCells,
        pendingCells: [],
        seq: committed.seq + 1,
        inflight: { text: "", thinking: "", tools: [] },
        turnStatus: "idle",
        turnActivity: undefined,
        lastCompletion: { kind: "turn", status: "aborted", label: "Interrupted" },
      }
    }

    // ── Background activity ────────────────────────────────────────────────────
    case "ACTIVITY_START":
      return {
        ...state,
        activity: {
          kind: action.kind,
          label: action.label,
          status: "running",
          ...(action.max !== undefined ? { max: action.max } : {}),
        },
      }
    case "ACTIVITY_PROGRESS":
      if (!state.activity) return state
      return {
        ...state,
        activity: {
          ...state.activity,
          turns: action.turns ?? state.activity.turns,
          note: action.note ?? state.activity.note,
        },
      }
    case "ACTIVITY_END": {
      // Human label for the notification + the error toast, derived from the
      // running activity (kind + label) so a run that ends while you're tabbed
      // away is identifiable. Falls back to a generic phrase if the pill is gone.
      const runLabel = state.activity
        ? `${state.activity.label || state.activity.kind} ${action.status}`
        : `Background run ${action.status}`
      let seq = state.seq
      const cells = [...state.cells]
      if (action.summary) {
        cells.push({ id: makeId(seq++), kind: "notice" as const, message: action.summary })
      }
      // An errored run used to vanish silently when it carried no summary — the
      // pill just disappeared. Always surface the failure as an error toast so it
      // can't pass unnoticed (in addition to any summary notice above).
      let toasts = state.toasts
      if (action.status === "error") {
        toasts = pushToast(toasts, {
          id: makeId(seq++),
          severity: "error",
          message: runLabel,
          ...(action.summary ? {} : { hint: "See the transcript above for details." }),
        })
      }
      return {
        ...state,
        cells,
        seq,
        toasts,
        activity: undefined,
        lastCompletion: { kind: "activity", status: action.status, label: runLabel },
      }
    }
    case "WORKFLOW_RUN_START":
      return { ...state, workflowRun: { steps: action.steps, completed: 0 } }
    case "WORKFLOW_RUN_STEP":
      return {
        ...state,
        workflowRun: {
          steps: action.steps,
          completed: action.completed,
          ...(action.currentId !== undefined ? { currentId: action.currentId } : {}),
          ...(action.usage !== undefined ? { usage: action.usage } : {}),
          ...(action.events !== undefined ? { events: action.events } : {}),
        },
      }
    case "WORKFLOW_RUN_END":
      return { ...state, workflowRun: undefined }

    // ── Workflow Copilot mode ──────────────────────────────────────────────────
    case "COPILOT_ENTER":
      return {
        ...state,
        copilot: {
          workflowId: action.workflowId,
          name: action.name,
          isNew: action.isNew,
          dirty: action.isNew,
        },
      }
    case "COPILOT_EXIT":
      return { ...state, copilot: undefined }
    case "COPILOT_SET_PROPOSAL":
      if (!state.copilot) return state
      return { ...state, copilot: { ...state.copilot, pendingProposalId: action.proposalId } }
    case "COPILOT_CLEAR_PROPOSAL": {
      if (!state.copilot) return state
      const { pendingProposalId: _drop, ...rest } = state.copilot
      return { ...state, copilot: rest }
    }
    case "COPILOT_MARK_DIRTY":
      if (!state.copilot) return state
      return { ...state, copilot: { ...state.copilot, dirty: true } }

    // ── Shell-out ────────────────────────────────────────────────────────────────
    case "BASH_START":
      return {
        ...state,
        cells: [
          ...state.cells,
          {
            id: action.id ?? makeId(state.seq),
            kind: "bash",
            command: action.command,
            output: "",
            status: "running",
          },
        ],
        seq: state.seq + 1,
      }
    case "BASH_APPEND": {
      // Stream a chunk into the target bash cell so output appears live (the
      // fullscreen transcript re-renders in place). With an `id`, target that
      // cell exactly; otherwise the most recent still-running one. A no-op when
      // the cell is gone / already settled (the result already landed).
      const idx = bashCellIndex(state.cells, action.id)
      if (idx < 0) return state
      const updated = [...state.cells]
      const cell = updated[idx] as Extract<Cell, { kind: "bash" }>
      const MAX_LIVE_OUTPUT_CHARS = 2 * 1024 * 1024
      const combined = cell.output + action.chunk
      const bounded =
        combined.length > MAX_LIVE_OUTPUT_CHARS
          ? combined.slice(combined.length - MAX_LIVE_OUTPUT_CHARS)
          : combined
      updated[idx] = { ...cell, output: bounded }
      return { ...state, cells: updated }
    }
    case "BASH_RESULT": {
      const idx = bashCellIndex(state.cells, action.id)
      if (idx < 0) return state
      const updated = [...state.cells]
      updated[idx] = {
        ...(updated[idx] as Extract<Cell, { kind: "bash" }>),
        output: action.output,
        status: action.status,
        // The command has settled — drop the background marker so the cell
        // renders as a plain done/error result.
        background: false,
        ...(action.exitCode !== undefined ? { exitCode: action.exitCode } : {}),
      }
      return { ...state, cells: updated }
    }
    case "BASH_BACKGROUND": {
      const updated = state.cells.map((c) =>
        c.id === action.id && c.kind === "bash" && c.status === "running"
          ? { ...c, background: true }
          : c
      )
      return { ...state, cells: updated }
    }
    case "BASH_FOREGROUND": {
      // Only a still-running cell can come back to the foreground; every other
      // running bash cell is demoted so at most one renders as foreground.
      const target = state.cells.find(
        (c) => c.id === action.id && c.kind === "bash" && c.status === "running"
      )
      if (!target) return state
      const updated = state.cells.map((c) =>
        c.kind === "bash" && c.status === "running" ? { ...c, background: c.id !== action.id } : c
      )
      return { ...state, cells: updated }
    }

    // ── Cells ────────────────────────────────────────────────────────────────────
    case "TOGGLE_COLLAPSE": {
      const cells = state.cells.map((c) => {
        if (c.id !== action.id) return c
        if (c.kind === "tool" || c.kind === "thinking") {
          return { ...c, collapsed: !c.collapsed }
        }
        return c
      })
      return { ...state, cells }
    }
    case "TOGGLE_COLLAPSE_ALL": {
      // If anything is currently collapsed, expand everything; otherwise collapse
      // everything — so the first press always reveals tool output, the next hides.
      const anyCollapsed = state.cells.some(
        (c) => (c.kind === "tool" || c.kind === "thinking") && c.collapsed
      )
      const next = !anyCollapsed
      const cells = state.cells.map((c) =>
        c.kind === "tool" || c.kind === "thinking" ? { ...c, collapsed: next } : c
      )
      // Bump the epoch: committed cells live in `<Static>`, which never
      // re-renders in place, so the new collapsed state only shows after a
      // forced re-print.
      return { ...state, cells, renderEpoch: state.renderEpoch + 1 }
    }
    case "TOGGLE_VERBOSE":
      return { ...state, verbose: !state.verbose, renderEpoch: state.renderEpoch + 1 }
    case "REPAINT":
      return { ...state, renderEpoch: state.renderEpoch + 1 }
    // Backtrack selection drives a highlight on the chosen user cell. In the
    // scrollback layout that highlight lives in `<Static>`, which never repaints
    // in place — so every selection change bumps `renderEpoch` to force a
    // re-print (paired with a `clearScreen()` at the dispatch site). The
    // fullscreen layout re-renders live and ignores the epoch, so the bump is a
    // harmless no-op there.
    case "BACKTRACK_ENTER": {
      const index = lastUserCellIndex(state.cells)
      return index === null
        ? state
        : { ...state, backtrack: { index }, renderEpoch: state.renderEpoch + 1 }
    }
    case "BACKTRACK_MOVE": {
      if (!state.backtrack) return state
      const next = adjacentUserCellIndex(state.cells, state.backtrack.index, action.dir)
      return next === null
        ? state
        : { ...state, backtrack: { index: next }, renderEpoch: state.renderEpoch + 1 }
    }
    case "BACKTRACK_CANCEL":
      return state.backtrack
        ? { ...state, backtrack: undefined, renderEpoch: state.renderEpoch + 1 }
        : state
    case "BACKTRACK_COMMIT":
      return {
        ...state,
        backtrack: undefined,
        editTarget: { index: action.index },
        renderEpoch: state.renderEpoch + 1,
      }
    case "EDIT_CLEAR":
      return state.editTarget ? { ...state, editTarget: undefined } : state
    case "NOTICE": {
      const placed = appendTranscriptCell(state, (id) => ({
        id,
        kind: "notice" as const,
        message: action.message,
        ...(action.compactMessage ? { compactMessage: action.compactMessage } : {}),
        ...(action.tone ? { tone: action.tone } : {}),
      }))
      // When flagged, also surface a transient toast so the message isn't lost in
      // scrollback (uses a second seq tick for a stable, unique toast id).
      if (action.toast) {
        return {
          ...placed,
          seq: placed.seq + 1,
          toasts: pushToast(placed.toasts, {
            id: makeId(placed.seq),
            severity: action.severity ?? "info",
            message: action.message,
          }),
        }
      }
      return placed
    }
    case "TOAST_PUSH": {
      const next = {
        ...state,
        toasts: pushToast(state.toasts, {
          id: makeId(state.seq),
          severity: action.severity,
          message: action.message,
          ...(action.hint ? { hint: action.hint } : {}),
        }),
        seq: state.seq + 1,
      }
      // Errors must remain reviewable after the transient stack expires or overflows.
      return action.severity === "error"
        ? appendTranscriptCell(next, (id) => ({
            id,
            kind: "notice",
            message: [action.message, action.hint].filter(Boolean).join("\n"),
          }))
        : next
    }
    case "TOAST_DISMISS":
      return { ...state, toasts: state.toasts.filter((t) => t.id !== action.id) }
    case "SIDECAR_STATUS":
      return {
        ...state,
        sidecarDown: action.down,
        ...(action.down
          ? {
              agentRateLimits: undefined,
              rateLimits: undefined,
              overlay:
                state.overlay.kind === "limits" ? ({ kind: "none" } as const) : state.overlay,
            }
          : {}),
      }
    case "COMPACT_BOUNDARY":
      // Render the boundary inline as a notice cell (reuses the notice renderer).
      return appendTranscriptCell(state, (id) => ({
        id,
        kind: "notice",
        message: formatCompactBoundary(action.trigger, action.preTokens, action.postTokens),
      }))
    case "SET_TURN_ACTIVITY":
      // Self-superseding runtime phase: the latest report wins, `null` (the
      // provider's `idle` phase) clears it. No dedup — successive identical
      // reports are cheap, and `turnStatus: idle` is not forced here (a
      // compaction report can legitimately precede the turn's busy flag).
      return { ...state, turnActivity: action.activity ?? undefined }
    case "LOAD_CELLS":
      // Loaded history streams nothing more into its messages.
      return settleCommentary({
        ...state,
        cells: action.cells,
        pendingCells: [],
        inflight: { text: "", thinking: "", tools: [] },
      })
    case "SET_INIT_DRAFT":
      return { ...state, initDraft: { target: action.target, content: action.content } }
    case "CLEAR_INIT_DRAFT":
      return { ...state, initDraft: undefined }
    case "SET_COMMIT_DRAFT":
      return { ...state, commitDraft: { message: action.message } }
    case "CLEAR_COMMIT_DRAFT":
      return { ...state, commitDraft: undefined }
    case "SET_PR_DRAFT":
      return {
        ...state,
        prDraft: {
          title: action.title,
          body: action.body,
          base: action.base,
          ...(action.ready ? { ready: true } : {}),
        },
      }
    case "CLEAR_PR_DRAFT":
      return { ...state, prDraft: undefined }
    case "RESET": {
      // Overlays belong to the conversation they opened in: the stack an agent
      // prompt or a pushed panel left, and the composer cursor saved for their
      // close, go with it so closing a later overlay never reopens the old
      // session's document (C03).
      const { savedCursor: _overlayCursor, ...input } = state.input
      return {
        ...state,
        input,
        overlayStack: undefined,
        // A reset conversation is a new print in native scrollback: `<Static>`
        // starts its log over even when the session id stays (an in-place cut).
        renderEpoch: state.renderEpoch + 1,
        sessionId: action.sessionId,
        attached: action.attached,
        parkedSessionId: action.attached ? (state.parkedSessionId ?? state.sessionId) : undefined,
        pendingCells: [],
        steerQueue: [],
        costHistory: [],
        activity: undefined,
        workflowRun: undefined,
        copilot: undefined,
        lastCompletion: undefined,
        lastCtrlCAt: undefined,
        extensionUi: undefined,
        cells: [],
        inflight: { text: "", thinking: "", tools: [] },
        overlay: { kind: "none" },
        usage: undefined,
        sessionTotals: emptySessionTotals(),
        modelTotals: {},
        usageHistory: [],
        toolStats: {},
        usageSeenThisTurn: false,
        turnStatus: "idle",
        turnActivity: undefined,
        lastPlan: undefined,
        planCapturedThisTurn: false,
        initDraft: undefined,
        commitDraft: undefined,
        prDraft: undefined,
        backtrack: undefined,
        editTarget: undefined,
        stashedDraft: undefined,
        toasts: [],
        sidecarDown: false,
      }
    }

    // ── Config switches ──────────────────────────────────────────────────────────
    case "SET_MODEL": {
      // Remember the model for the ACTIVE provider (per-provider memory) and
      // mirror it onto the top-level `model` the displays read. Keying it to the
      // provider is what stops the pick from bleeding onto other providers.
      //
      // On an external backend the pick belongs to THAT agent, not to the
      // built-in chat provider: writing it into `providers[provider]` would make
      // choosing a Codex model silently rewrite the model the built-in sidecar
      // runs with. It goes to the per-backend namespace instead, keyed by the
      // resolved preset id.
      const externalKey = isBuiltinBackend(state.config.agentBackend)
        ? undefined
        : (state.backendCapabilities?.presetId ?? state.config.agentBackend)
      return {
        ...state,
        config: {
          ...state.config,
          model: action.model,
          ...(externalKey
            ? {
                agentBackends: {
                  ...state.config.agentBackends,
                  [externalKey]: {
                    ...state.config.agentBackends?.[externalKey],
                    model: action.model,
                  },
                },
              }
            : {
                providers: {
                  ...state.config.providers,
                  [state.config.provider]: {
                    ...state.config.providers[state.config.provider],
                    model: action.model,
                  },
                },
              }),
        },
        // Discard the per-model context window + pricing from the PREVIOUS model
        // — the App's useEffect will fire resolveMeta for the new model and land
        // SET_MODEL_META, but until then the Footer falls back to the pattern table
        // (which keys on config.model, already updated). Without this, a stale
        // contextWindow from the old model would win over the fallback.
        modelMeta: undefined,
        ...popStackedOverlay(state),
      }
    }
    case "SET_MODE":
      return patchConfigAndPop(state, {
        permissionMode: action.mode,
        permissionModeExplicit: true,
      })
    case "BYPASS_ACK":
      return { ...state, bypassAcknowledged: true }
    case "SET_THINKING":
      return patchConfigAndPop(state, {
        thinkingLevel: action.level,
        // The effort slider couples `"ultracode"` to the dynamic-workflow
        // plugin tools, so it passes the resolved gate alongside the level.
        ...(action.pluginTools !== undefined ? { pluginTools: action.pluginTools } : {}),
      })
    case "SET_PROVIDER": {
      // Switching provider re-points the displayed model to THAT provider's
      // remembered model (or its catalog default) so a previous provider's model
      // never lingers on screen. `resolveActiveModel` ignores the stale top-level
      // pin for a known provider, so no Claude-id bleed.
      // Backend-aware: while an external agent is answering, the built-in
      // provider's model is not what runs, so switching provider must not
      // re-point `config.model` at it — that would undo the honest "no model"
      // and start sending the built-in id to the external agent again.
      const nextConfig = { ...state.config, provider: action.provider }
      return {
        ...state,
        rateLimits: undefined,
        agentRateLimits: undefined,
        config: {
          ...nextConfig,
          model: resolveBackendModel(nextConfig, state.backendCapabilities?.presetId),
        },
        // Discard the per-model context window from the previous provider's model
        // — same reasoning as SET_MODEL above.
        modelMeta: undefined,
        ...popStackedOverlay(state),
      }
    }
    case "SET_PROVIDER_CREDENTIAL":
      // Merge the secret into the provider's config entry so the next session
      // authenticates with it. Leaves the overlay untouched — the caller drives
      // the switch/close (usually via a following SET_PROVIDER).
      return {
        ...state,
        config: {
          ...state.config,
          providers: {
            ...state.config.providers,
            [action.providerId]: {
              ...state.config.providers[action.providerId],
              [action.credentialKind]: action.secret,
            },
          },
        },
      }
    case "SET_STATUS_BAR":
      return patchConfigAndPop(state, {
        statusBar: { ...state.config.statusBar, ...action.statusBar },
      })
    case "SET_MASCOT":
      return patchConfigAndPop(state, {
        mascot: { ...state.config.mascot, ...action.mascot },
      })
    case "SET_EDITOR":
      return {
        ...state,
        config: {
          ...state.config,
          editor: { ...state.config.editor, ...action.editor },
        },
      }
    case "SET_THEME":
      return patchConfigAndPop(state, { theme: action.theme })
    case "SET_OUTPUT_STYLE":
      return patchConfigAndPop(state, { outputStyle: action.style })
    case "SET_AGENT_MODE":
      return {
        ...state,
        // An empty id clears the active mode (back to plain chat).
        config: withModeModel(
          { ...state.config, agentMode: action.modeId || undefined },
          action.modeModel,
          state.backendCapabilities?.presetId
        ),
        modelMeta: undefined,
        ...popStackedOverlay(state),
      }
    case "SET_LAYOUT":
      return patchConfigAndPop(state, { layout: action.layout })
    case "SET_MOUSE":
      return patchConfigAndPop(state, { mouse: action.mode })
    case "SET_SELECTION":
      return patchConfigAndPop(state, { selection: action.mode })
    case "SET_CONFIG_PATCH":
      // Generic live merge — does NOT close the overlay, so the settings panel
      // stays open and re-renders the updated value. Nested objects are
      // pre-merged by the caller, so a shallow spread is correct here.
      return { ...state, config: { ...state.config, ...action.patch } }

    // ── Overlays ─────────────────────────────────────────────────────────────────
    case "OVERLAY_OPEN": {
      // Live refresh: re-opening a `document` with the SAME title (e.g. the
      // auto-refreshing `/workflow inspect`) replaces only the body so the pager
      // stays mounted and the scroll position isn't reset on every emit.
      if (
        action.overlay.kind === "document" &&
        state.overlay.kind === "document" &&
        state.overlay.title === action.overlay.title
      ) {
        return { ...state, overlay: { ...state.overlay, body: action.overlay.body } }
      }
      // Push the prior overlay onto `overlayStack` ONLY when explicitly
      // requested (`push: true`, e.g. Doctor → crash report) or when an agent
      // prompt (`permission`/`askUser`/`plan`) interrupts an open user panel.
      // Ordinary panel-to-panel switches (`provider ↔ providerKey`,
      // `settings ↔ provider`, `mcp ↔ mcpTools`) replace directly so manual
      // back-navigation never loops infinitely (P11).
      const isAgentPrompt =
        action.overlay.kind === "permission" ||
        action.overlay.kind === "askUser" ||
        action.overlay.kind === "plan"
      const shouldPush =
        !action.replace &&
        !(
          (state.overlay.kind === "permission" || state.overlay.kind === "askUser") &&
          state.overlay.host
        ) &&
        !action.clearStack &&
        (action.push === true || isAgentPrompt || state.overlay.kind === "extensions") &&
        state.overlay.kind !== "none" &&
        action.overlay.kind !== "none" &&
        action.overlay.kind !== state.overlay.kind
      const prevStack = action.clearStack ? [] : (state.overlayStack ?? [])
      const nextStack = shouldPush ? [...prevStack.slice(-15), state.overlay] : prevStack
      const buffer = state.input.buffer
      return {
        ...state,
        overlay: action.overlay,
        ...(nextStack.length > 0 ? { overlayStack: nextStack } : { overlayStack: undefined }),
        input: {
          ...state.input,
          savedCursor:
            state.overlay.kind === "none"
              ? { row: buffer.cursorRow, col: buffer.cursorCol }
              : state.input.savedCursor,
        },
      }
    }
    case "LIMITS_LOADED":
      // A refresh may finish after the user has closed or replaced the panel.
      // Never resurrect a stale limits overlay in that case.
      return state.overlay.kind === "limits" && state.overlay.requestId === action.requestId
        ? {
            ...state,
            overlay: { ...state.overlay, snapshots: action.snapshots, loading: false },
          }
        : state
    case "GIT_DIFF_RESULT":
      if (state.overlay.kind !== "gitDiff" || state.overlay.requestId !== action.requestId)
        return state
      return {
        ...state,
        overlay: {
          kind: "gitDiff",
          requestId: action.requestId,
          loading: false,
          review: action.review ?? state.overlay.review,
          error: action.error,
        },
      }
    case "OVERLAY_CLOSE": {
      if (action.ifKind && state.overlay.kind !== action.ifKind) return state
      if (!action.clearStack && (state.overlayStack?.length ?? 0) > 0) {
        return { ...state, ...popStackedOverlay(state) }
      }
      const { savedCursor, ...restInput } = state.input
      const buffer = state.input.buffer
      // Restore the cursor only when the saved position is still valid for the
      // current buffer (i.e. the buffer text wasn't changed while the overlay was
      // open). An out-of-range snapshot means the text changed → drop it.
      const valid =
        savedCursor !== undefined &&
        savedCursor.row < buffer.lines.length &&
        savedCursor.col <= buffer.lines[savedCursor.row].length
      return {
        ...state,
        overlay: { kind: "none" },
        overlayStack: undefined,
        input: valid
          ? {
              ...restInput,
              buffer: { ...buffer, cursorRow: savedCursor.row, cursorCol: savedCursor.col },
            }
          : restInput,
      }
    }
    case "OVERLAY_MOVE": {
      const len = overlayLength(state.overlay)
      if (len === null || len === 0) return state
      const current = (state.overlay as { index?: number }).index ?? 0
      const next = (((current + action.delta) % len) + len) % len
      return { ...state, overlay: withOverlayIndex(state.overlay, next) }
    }
    case "OVERLAY_SET_INDEX": {
      const len = overlayLength(state.overlay)
      if (len === null) return state
      const clamped = Math.max(0, Math.min(action.index, len - 1))
      return { ...state, overlay: withOverlayIndex(state.overlay, clamped) }
    }
    case "OVERLAY_REFRESH_MODEL_OPTIONS": {
      // Only applies while the model picker is the active overlay (a close /
      // other-open between dispatch and resolve silently drops it). Keep the
      // current selection if its id survives the refresh, else clamp to range.
      if (state.overlay.kind !== "model") return state
      if (action.options.length === 0) return state
      const { query } = state.overlay
      // `index` points into the filtered view, so resolve the selected id there
      // and re-find it within the freshly-filtered new catalog.
      const currentId = filterByQuery(state.overlay.options, query)[state.overlay.index]
      const nextIndex = Math.max(0, filterByQuery(action.options, query).indexOf(currentId))
      return {
        ...state,
        overlay: { kind: "model", options: action.options, index: nextIndex, query },
      }
    }
    case "OVERLAY_MODEL_QUERY":
      return setOverlayQuery(state, action.query, MODEL_QUERY_OVERLAY_KINDS)
    case "OVERLAY_QUERY":
      return setOverlayQuery(state, action.query, GENERIC_QUERY_OVERLAY_KINDS)
    case "SESSIONS_BODY_TOGGLE": {
      if (state.overlay.kind !== "sessions") return state
      const { body, ...picker } = state.overlay
      return {
        ...state,
        overlay: body
          ? { ...picker, index: 0 }
          : {
              ...picker,
              index: 0,
              body: { query: "", matches: [], scanned: 0, total: 0, done: false },
            },
      }
    }
    case "SESSIONS_BODY_RESULTS": {
      if (state.overlay.kind !== "sessions" || !state.overlay.body) return state
      const overlay = { ...state.overlay, body: action.results }
      // Results for the same query only grow below the highlight; a new
      // query's results start over from the top (typing reset the index).
      const last = Math.max(0, sessionOverlayRows(overlay).length - 1)
      return { ...state, overlay: { ...overlay, index: Math.min(overlay.index, last) } }
    }
    case "OVERLAY_PROVIDER_KEY_INPUT": {
      if (state.overlay.kind !== "providerKey") return state
      // Typing clears any prior validation error so the hint isn't stale.
      return { ...state, overlay: { ...state.overlay, value: action.value, error: undefined } }
    }
    case "OVERLAY_PROVIDER_KEY_REVEAL": {
      if (state.overlay.kind !== "providerKey") return state
      return { ...state, overlay: { ...state.overlay, reveal: !state.overlay.reveal } }
    }
    case "OVERLAY_PROVIDER_KEY_ERROR": {
      if (state.overlay.kind !== "providerKey") return state
      return { ...state, overlay: { ...state.overlay, error: action.error } }
    }
    case "MARKETPLACE_PATCH_ENTRY": {
      // Live status from an in-place plugin action (enable/disable) — only applies
      // while the marketplace browser is the active overlay.
      if (state.overlay.kind === "marketplacePreset") {
        return {
          ...state,
          overlayStack: state.overlayStack?.map((overlay) =>
            overlay.kind === "marketplace"
              ? {
                  ...overlay,
                  entries: overlay.entries.map((entry) =>
                    entry.installRef === action.ref ? { ...entry, ...action.patch } : entry
                  ),
                }
              : overlay
          ),
        }
      }
      if (state.overlay.kind !== "marketplace") return state
      const entries = state.overlay.entries.map((e) =>
        e.installRef === action.ref ? { ...e, ...action.patch } : e
      )
      return { ...state, overlay: { ...state.overlay, entries } }
    }
    case "FORM_UPDATE":
      if (state.overlay.kind !== "form") return state
      return { ...state, overlay: { kind: "form", form: action.form } }

    case "MCP_SERVERS_REPLACE": {
      if (state.overlay.kind !== "mcp") return state
      if (action.sessionId && action.sessionId !== state.sessionId) return state
      if (
        action.runtimeBackend &&
        action.runtimeBackend !== (state.config.agentBackend ?? "builtin")
      )
        return state
      return {
        ...state,
        overlay: {
          ...state.overlay,
          servers: action.servers,
          runtimeBackend: action.runtimeBackend,
        },
      }
    }

    case "MCP_STATUS_PATCH": {
      // Live status from the async probe — only applies while the MCP panel is
      // the active overlay (an interleaved close/other-open silently drops it).
      if (state.overlay.kind !== "mcp") return state
      const servers = state.overlay.servers.map((s) =>
        (s.id ?? s.name) === action.name ? { ...s, ...action.patch } : s
      )
      return {
        ...state,
        overlay: {
          ...state.overlay,
          servers,
          probing: action.doneProbing ? false : state.overlay.probing,
        },
      }
    }

    case "MCP_LOG_APPEND": {
      // Stamp a stable id from the monotonic seq and trim amortized at 2×
      // high-water mark (matching LOG_APPEND_BATCH, P15) instead of slicing on
      // every single line.
      const seq = state.seq + 1
      const entry: McpLogEntry = { id: makeId(seq), ...action.entry }
      const mcpLogs = appendBoundedRing(state.mcpLogs, [entry], MAX_MCP_LOGS * 2, MAX_MCP_LOGS)
      return { ...state, seq, mcpLogs }
    }

    case "MCP_LOG_CLEAR":
      return state.mcpLogs.length === 0 ? state : { ...state, mcpLogs: [] }

    case "LOG_APPEND_BATCH": {
      // One dispatch per coalescer flush window. Ids come from the same
      // monotonic `seq` as cells (no Date.now/Math.random here — the reducer
      // stays deterministic), ticked once PER ENTRY so a batch can't mint
      // duplicate row keys.
      if (action.entries.length === 0) return state
      let seq = state.seq
      const appended: LogEntry[] = action.entries.map((entry) => ({ id: makeId(++seq), ...entry }))
      // ONE buffer copy per flush, and the O(n) trim only once the high-water
      // mark is crossed — not on every line.
      const logs = appendBoundedRing(state.logs, appended, LOG_HIGH_WATER, LOG_TRIM_TO)
      return { ...state, seq, logs }
    }

    case "LOG_CLEAR":
      return state.logs.length === 0 ? state : { ...state, logs: [] }

    case "SKILL_ROW_TOGGLE": {
      if (state.overlay.kind !== "skills") return state
      const rows = state.overlay.rows.map((r) =>
        r.id === action.id ? { ...r, enabled: !r.enabled } : r
      )
      return { ...state, overlay: { kind: "skills", rows } }
    }

    case "SKILL_ROWS_SET_MANY": {
      if (state.overlay.kind !== "skills") return state
      const targets = new Set(action.ids)
      const rows = state.overlay.rows.map((r) =>
        targets.has(r.id) ? { ...r, enabled: action.enabled } : r
      )
      return { ...state, overlay: { kind: "skills", rows } }
    }

    // ── Input editor ─────────────────────────────────────────────────────────────
    case "RESTORE_QUEUED_INPUT": {
      const draft = bufferText(state.input.buffer)
      const text = action.text ? (draft ? `${draft}\n\n${action.text}` : action.text) : draft
      const next = tuiReducer(state, { type: "INPUT_SET", buffer: bufferFromText(text) })
      return action.imagePaths.length
        ? tuiReducer(next, { type: "INPUT_ADD_IMAGES", paths: action.imagePaths })
        : next
    }
    case "EXTENSION_UI_UPDATE": {
      const prior = state.extensionUi ?? createExternalAgentUiState()
      const extensionUi = reduceExternalAgentUiState(prior, action.event)
      const next = { ...state, extensionUi }
      const update = action.event.update
      if (update.kind === "editor" && prior.editor?.id !== action.event.id) {
        return tuiReducer(next, { type: "INPUT_SET", buffer: bufferFromText(update.text) })
      }
      if (update.kind === "notification" && extensionUi !== prior) {
        return tuiReducer(next, {
          type: "TOAST_PUSH",
          severity: update.level === "warning" ? "warn" : update.level,
          message: update.message,
        })
      }
      return next
    }
    case "INPUT_SET": {
      // Snapshot the prior buffer onto the undo stack only when the TEXT changed
      // — a cursor-only move (arrows, home/end) shouldn't create an undo step.
      // Any text edit invalidates the redo stack.
      const prev = state.input.buffer
      const textChanged = !sameBufferText(prev, action.buffer)
      return {
        ...state,
        input: {
          ...state.input,
          buffer: action.buffer,
          undo: textChanged ? pushBounded(state.input.undo, prev) : state.input.undo,
          redo: textChanged ? [] : state.input.redo,
        },
      }
    }
    case "INPUT_VIM_MODE":
      return { ...state, input: { ...state.input, vimMode: action.mode } }
    case "INPUT_STASH": {
      const { buffer, undo, redo, pastes, vimMode, history } = state.input
      const parked = isEmpty(buffer)
        ? undefined
        : { buffer, undo, redo, pastes, vimMode, editTarget: state.editTarget }
      if (!parked && !state.stashedDraft) return state
      const { editTarget, ...restored } = state.stashedDraft ?? {}
      return {
        ...state,
        stashedDraft: parked,
        editTarget,
        input: {
          ...emptyInputState(),
          ...restored,
          history: { entries: history.entries, index: -1, draft: "" },
          ...withSubmissions(state.input),
        },
      }
    }
    case "INPUT_PASTE": {
      const { buffer, pastes } = state.input
      const id = placeholderFor(action.lineCount, nextPasteId(bufferText(buffer), pastes))
      const next = tuiReducer(state, { type: "INPUT_EDIT", edit: { op: "insert", text: id } })
      return { ...next, input: { ...next.input, pastes: { ...pastes, [id]: action.text } } }
    }
    case "INPUT_VERTICAL": {
      const { buffer, pastes, history } = state.input
      const moved = moveVisualRow(buffer, action.textColumns, action.dir)
      if (moved) return { ...state, input: { ...state.input, buffer: moved } }
      if (action.dir === "down" && !inHistory(history)) return state
      const result =
        action.dir === "up" ? historyUp(history, bufferText(buffer)) : historyDown(history)
      if (result.history === history) return state
      const recalled = collapseImageRefs(result.text, pastes)
      const next = tuiReducer(state, { type: "INPUT_SET", buffer: bufferFromText(recalled.text) })
      return {
        ...next,
        input: {
          ...next.input,
          history: result.history,
          pastes: { ...pastes, ...recalled.pastes },
        },
      }
    }
    case "INPUT_EDIT": {
      // Apply the op to the LIVE buffer so a burst of keystrokes batched into one
      // render compose sequentially (a→ab→abc) instead of each recomputing from a
      // stale closure and the last one winning (which dropped all but one key).
      const prev = state.input.buffer
      const next =
        atomicImageEdit(prev, action.edit, state.input.pastes) ?? applyInputEdit(prev, action.edit)
      const textChanged = !sameBufferText(prev, next)
      // Coalesce consecutive single non-whitespace character inserts on the
      // same line into one word-level undo entry so typing a long sentence
      // doesn't exhaust the 100-entry undo stack (P32).
      const prevLine = prev.lines[prev.cursorRow] ?? ""
      const charBeforeCursor = prev.cursorCol > 0 ? prevLine[prev.cursorCol - 1] : ""
      const coalesce =
        textChanged &&
        state.input.undo.length > 0 &&
        action.edit.op === "insert" &&
        action.edit.text.length === 1 &&
        !/\s/.test(action.edit.text) &&
        charBeforeCursor !== "" &&
        !/\s/.test(charBeforeCursor) &&
        !(
          charBeforeCursor === "]" &&
          pastePlaceholderAt(prevLine, prev.cursorCol - 1, state.input.pastes)
        )
      return {
        ...state,
        input: {
          ...state.input,
          buffer: next,
          undo: textChanged
            ? coalesce
              ? state.input.undo
              : pushBounded(state.input.undo, prev)
            : state.input.undo,
          redo: textChanged ? [] : state.input.redo,
        },
      }
    }
    case "INPUT_UNDO": {
      if (state.input.undo.length === 0) return state
      const prev = state.input.undo[state.input.undo.length - 1]
      return {
        ...state,
        input: {
          ...state.input,
          buffer: prev,
          undo: state.input.undo.slice(0, -1),
          redo: pushBounded(state.input.redo, state.input.buffer),
        },
      }
    }
    case "INPUT_REDO": {
      if (state.input.redo.length === 0) return state
      const next = state.input.redo[state.input.redo.length - 1]
      return {
        ...state,
        input: {
          ...state.input,
          buffer: next,
          redo: state.input.redo.slice(0, -1),
          undo: pushBounded(state.input.undo, state.input.buffer),
        },
      }
    }
    case "INPUT_HISTORY":
      return { ...state, input: { ...state.input, history: action.history } }
    case "INPUT_ADD_IMAGES": {
      const prev = state.input.buffer
      const images = createImagePaste(action.paths, state.input.pastes, bufferText(prev))
      return {
        ...state,
        input: {
          ...state.input,
          buffer:
            atomicImageEdit(prev, { op: "insert", text: images.text }, state.input.pastes) ??
            insertText(prev, images.text),
          pastes: { ...state.input.pastes, ...images.pastes },
          undo: pushBounded(state.input.undo, prev),
          redo: [],
        },
      }
    }
    case "INPUT_ADD_PASTE":
      return {
        ...state,
        input: { ...state.input, pastes: { ...state.input.pastes, [action.id]: action.text } },
      }
    case "INPUT_REMOVE_IMAGES": {
      const prev = state.input.buffer
      const next = removeImagePlaceholders(prev, action.labels, state.input.pastes)
      if (!next) return state
      return {
        ...state,
        input: {
          ...state.input,
          buffer: next,
          // Keep `pastes` untouched: undo restores the previous buffer and the
          // labels it brings back still resolve through the same entries.
          undo: pushBounded(state.input.undo, prev),
          redo: [],
        },
      }
    }
    case "INPUT_CLEAR":
      // Clear the live draft (after a popup accept or turn start) but preserve
      // the accumulated composer history so ↑ keeps recalling past lines, and
      // a submission the composer has not delivered yet.
      return {
        ...state,
        input: {
          ...emptyInputState(),
          history: state.input.history,
          ...withSubmissions(state.input),
        },
      }
    case "INPUT_PUSH_HISTORY": {
      if (action.entry.trim().length === 0) return state
      return {
        ...state,
        input: {
          ...emptyInputState(),
          history: pushHistoryEntry(state.input.history.entries, action.entry),
          ...withSubmissions(state.input),
        },
      }
    }
    case "INPUT_SUBMIT": {
      const raw = bufferText(state.input.buffer)
      if (raw.trim().length === 0) return state
      // `/images` typed in front of a draft opens that draft's attachments: the
      // command is sent, the draft stays in the composer with its paste map.
      const managed = splitAttachmentCommand(raw)
      if (managed) {
        const seq = (state.input.submissionSeq ?? 0) + 1
        return {
          ...state,
          input: {
            ...state.input,
            buffer: bufferFromText(managed.draft),
            undo: pushBounded(state.input.undo, state.input.buffer),
            redo: [],
            history: { entries: state.input.history.entries, index: -1, draft: "" },
            submissions: [...(state.input.submissions ?? []), { seq, text: managed.command }],
            submissionSeq: seq,
          },
        }
      }
      // The expanded text, exactly as sent. History records it only once the
      // receiver took it as chat (INPUT_HISTORY_RECORD), and records the same
      // expanded text the durable history keeps: a placeholder without its
      // paste map would recall as a literal `[Image 1]`.
      const text = expandComposerPastes(raw, state.input.pastes).trim()
      const seq = (state.input.submissionSeq ?? 0) + 1
      return {
        ...state,
        input: {
          ...emptyInputState(),
          history: { entries: state.input.history.entries, index: -1, draft: "" },
          submissions: [
            ...(state.input.submissions ?? []),
            { seq, text, ...(action.nextTurn ? { nextTurn: true } : {}) },
          ],
          submissionSeq: seq,
        },
      }
    }
    case "INPUT_HISTORY_RECORD": {
      if (action.entry.trim().length === 0) return state
      return {
        ...state,
        input: {
          ...state.input,
          history: pushHistoryEntry(state.input.history.entries, action.entry),
        },
      }
    }
    case "INPUT_SUBMISSIONS_DELIVERED": {
      const pending = state.input.submissions
      if (!pending?.some((entry) => entry.seq <= action.seq)) return state
      const rest = pending.filter((entry) => entry.seq > action.seq)
      const input: InputState = { ...state.input, submissions: rest }
      if (rest.length === 0) delete input.submissions
      return { ...state, input }
    }

    // ── Startup onboarding ───────────────────────────────────────────────────────
    case "STARTUP_TRUST":
      // Trust gates the spawn, not the other way round: only once the folder is
      // trusted may an external agent be started against it as a writable root.
      return {
        ...state,
        phase: isBuiltinBackend(state.config.agentBackend) ? "chat" : "connecting",
      }
    case "BACKEND_CONNECT_STAGE":
      return {
        ...state,
        agentRateLimits: undefined,
        rateLimits: undefined,
        overlay: state.overlay.kind === "limits" ? { kind: "none" } : state.overlay,
        phase: "connecting",
        backendConnect: { backend: action.backend, stage: action.stage },
      }
    case "BACKEND_CONNECT_OK": {
      const {
        backendConnect: _connect,
        backendFailure: _failure,
        backendInstallOption: _installOpt,
        backendInstall: _install,
        backendInstallError: _installErr,
        ...rest
      } = state
      // The launched preset is only known now (`codex` probes for the native CLI
      // and resolves to `codex-app-server`), and the per-backend model memory is
      // keyed by that resolved id. Without this re-resolve a model the user chose
      // for `codex-app-server` would never be found again: mount only knows the
      // alias the user typed, so it would silently fall back to "no model".
      return {
        ...rest,
        phase: "chat",
        backendCapabilities: action.capabilities,
        config: {
          ...state.config,
          model: resolveBackendModel(state.config, action.capabilities.presetId),
        },
      }
    }
    case "BACKEND_CAPABILITIES_UPDATE":
      return { ...state, backendCapabilities: action.capabilities }
    case "BACKEND_CONNECT_FAIL": {
      const {
        backendConnect: _connect,
        backendInstall: _install,
        backendInstallError: _installErr,
        ...rest
      } = state
      return {
        ...rest,
        phase: "connect-failed",
        backendFailure: action.failure,
        // Replaces any prior option — a fresh failure recomputes what can install.
        ...(action.installOption
          ? { backendInstallOption: action.installOption }
          : { backendInstallOption: undefined }),
      }
    }
    case "BACKEND_CONNECT_RETRY": {
      const {
        backendFailure: _failure,
        backendInstallOption: _installOpt,
        backendInstall: _install,
        backendInstallError: _installErr,
        ...rest
      } = state
      return {
        ...rest,
        phase: "connecting",
        backendConnect: { backend: action.backend, stage: "preset" },
      }
    }
    case "BACKEND_INSTALL_START": {
      // Keep `backendFailure` / `backendInstallOption` so a failed install can
      // return to a fully-formed failure page (and retry the install). Clear any
      // prior install error so a retry starts clean.
      const { backendInstallError: _installErr, ...rest } = state
      return {
        ...rest,
        phase: "installing",
        backendInstall: {
          name: action.name,
          display: action.display,
          output: "",
          status: "running",
          ownership: action.ownership,
        },
      }
    }
    case "BACKEND_INSTALL_OUTPUT": {
      // Ignore a late line that arrives after the phase moved on (retry / cancel).
      if (!state.backendInstall) return state
      const MAX_INSTALL_OUTPUT_CHARS = 2 * 1024 * 1024
      const combined = state.backendInstall.output + action.chunk
      return {
        ...state,
        backendInstall: {
          ...state.backendInstall,
          output:
            combined.length > MAX_INSTALL_OUTPUT_CHARS
              ? combined.slice(combined.length - MAX_INSTALL_OUTPUT_CHARS)
              : combined,
        },
      }
    }
    case "BACKEND_INSTALL_FAIL": {
      // Back to the failure page. The original failure + install option are kept
      // (never cleared on START) so the user can retry the install or pick another
      // route; `backendInstallError` tells them why the last attempt failed.
      const { backendInstall: _install, ...rest } = state
      return { ...rest, phase: "connect-failed", backendInstallError: action.message }
    }
    case "BACKEND_INSTALL_CANCEL": {
      const { backendInstall: _install, backendInstallError: _error, ...rest } = state
      return { ...rest, phase: "connect-failed" }
    }
    case "SET_BACKEND": {
      // Drop the previous backend's capabilities immediately — rendering them
      // against the new one is exactly the stale-support lie the gate prevents.
      const {
        backendCapabilities: _caps,
        backendFailure: _failure,
        backendInstallOption: _installOpt,
        backendInstall: _install,
        backendInstallError: _installErr,
        ...rest
      } = state
      return {
        ...rest,
        extensionUi: undefined,
        rateLimits: undefined,
        agentRateLimits: undefined,
        overlay: state.overlay.kind === "limits" ? { kind: "none" } : state.overlay,
        config: {
          ...state.config,
          agentBackend: action.backend,
          model: resolveBackendModel({ ...state.config, agentBackend: action.backend }),
        },
        modelMeta: undefined,
        ...(isBuiltinBackend(action.backend)
          ? { backendCapabilities: capabilitiesForBuiltin() }
          : {}),
      }
    }
    case "SET_CWD":
      return {
        ...state,
        modelMeta: undefined,
        config: withModeModel(action.config, action.modeModel),
        backendCapabilities: isBuiltinBackend(action.config.agentBackend)
          ? capabilitiesForBuiltin()
          : undefined,
        rateLimits: undefined,
        agentRateLimits: undefined,
        bypassAcknowledged: false,
        phase: action.trusted
          ? isBuiltinBackend(action.config.agentBackend)
            ? "chat"
            : "connecting"
          : "startup",
      }

    case "SET_ADDITIONAL_ROOTS": {
      const config = { ...state.config, additionalRoots: action.roots }
      if (state.overlay.kind !== "settings") return { ...state, config }
      const sections = settingsSections(config, state.backendCapabilities)
      return {
        ...state,
        config,
        overlay: {
          ...state.overlay,
          sections,
          index: Math.min(
            state.overlay.index,
            Math.max(0, sections[state.overlay.section].rows.length - 1)
          ),
        },
      }
    }

    // ── Lifecycle ────────────────────────────────────────────────────────────────
    case "CTRL_C":
      return { ...state, lastCtrlCAt: action.at }
    case "CLEAR_CTRL_C":
      // Dismiss the double-press window after the hint timeout expires so a
      // single Ctrl+C doesn't linger waiting for a second press forever.
      // The Footer's exit hint (if any) will exit the DOM alongside this.
      return { ...state, lastCtrlCAt: undefined }
    case "STEER_ENQUEUE": {
      const text = action.text.trim()
      if (!text) return state
      return { ...state, steerQueue: [...state.steerQueue, text] }
    }
    case "STEER_RECALL": {
      if (action.index < 0 || action.index >= state.steerQueue.length) return state
      // The queue holds the expanded line; compact its image refs back into
      // `[Image N]` placeholders the way a history recall does, so the edited
      // message submits exactly what was queued.
      const recalled = collapseImageRefs(state.steerQueue[action.index], state.input.pastes)
      const existing = bufferText(state.input.buffer)
      const merged = existing.trim() ? `${recalled.text}\n${existing}` : recalled.text
      return {
        ...state,
        steerQueue: state.steerQueue.filter((_, i) => i !== action.index),
        input: {
          ...state.input,
          buffer: bufferFromText(merged),
          pastes: recalled.pastes,
          undo: pushBounded(state.input.undo, state.input.buffer),
          redo: [],
        },
      }
    }
    case "STEER_REMOVE": {
      if (action.index < 0 || action.index >= state.steerQueue.length) return state
      return {
        ...state,
        steerQueue: state.steerQueue.filter((_, i) => i !== action.index),
      }
    }
    case "STEER_CLEAR":
      return state.steerQueue.length === 0 ? state : { ...state, steerQueue: [] }
    case "EXIT":
      return { ...state, exit: true }

    default:
      return state
  }
}
