/**
 * Customizable keyboard bindings for the chord-style actions (Ctrl-combos).
 *
 * Only the ctrl-chord actions are rebindable — the semantic keys (Return, Esc,
 * Tab, arrows, Backspace) stay hardcoded in {@link interpretKey} because
 * rebinding them would destabilize core editing. {@link DEFAULT_KEYBINDINGS}
 * reproduces the historic bindings byte-for-byte, so a user who never customizes
 * sees zero behavior change.
 *
 * Pure: parsing/matching/resolution take plain values, so the whole module
 * unit-tests without Ink. `App.tsx` and `keymap.ts` consume the resolved table.
 */
import type { KeyFlags } from "./keymap"

/** The actions a user may rebind. Order is the display order in the settings panel. */
export const KEYBINDABLE_ACTIONS = [
  "inspect",
  "agentsPanel",
  "sidebar",
  "verboseToggle",
  "collapseAll",
  "find",
  "historySearch",
  "pasteImage",
  "attachmentsPanel",
  "workflowInspect",
  "queueSubmit",
  "lineHome",
  "lineEnd",
  "deleteWord",
  "lineKillToStart",
  "lineKillToEnd",
  "undo",
  "redo",
  "copyLast",
  "copySelection",
  "copyLastUser",
  "copyCodeBlock",
  "copyToolOutput",
  "copyTranscript",
  "composeInEditor",
  "stashDraft",
  "mouseToggle",
  "selectionCycle",
  "clearScreen",
] as const

export type KeybindableAction = (typeof KEYBINDABLE_ACTIONS)[number]

/** Default key spec for each action — avoids POSIX control collisions
 * (`Ctrl+I` = Tab, `Ctrl+S` = XOFF, `Ctrl+Z` = SIGTSTP, P30). */
export const DEFAULT_KEYBINDINGS: Record<KeybindableAction, string> = {
  inspect: "ctrl+g",
  agentsPanel: "ctrl+b",
  sidebar: "ctrl+x ctrl+e",
  verboseToggle: "ctrl+o",
  collapseAll: "ctrl+t",
  find: "ctrl+f",
  historySearch: "ctrl+r",
  pasteImage: "ctrl+v",
  // Image-attachment manager. Shares the `Ctrl+X` leader with the copy family —
  // the single ctrl-chords are all claimed (see the copy block below). Not
  // `ctrl+i`: a terminal without the kitty keyboard protocol sends it as Tab.
  attachmentsPanel: "ctrl+x ctrl+f",
  workflowInspect: "ctrl+x ctrl+g",
  queueSubmit: "ctrl+x ctrl+n",
  lineHome: "ctrl+a",
  lineEnd: "ctrl+e",
  deleteWord: "ctrl+w",
  lineKillToStart: "ctrl+u",
  lineKillToEnd: "ctrl+k",
  undo: "alt+z",
  redo: "ctrl+y",
  copyLast: "ctrl+p",
  // The copy family shares a `Ctrl+X` leader (emacs-style), because the free
  // single ctrl-chords ran out. BOTH steps carry ctrl on purpose: the composer
  // ignores unhandled ctrl chords but INSERTS a bare printable key, so a
  // second step like `"ctrl+x b"` would leave a stray "b" in the draft.
  copySelection: "ctrl+x ctrl+y",
  copyLastUser: "ctrl+x ctrl+u",
  copyCodeBlock: "ctrl+x ctrl+b",
  copyToolOutput: "ctrl+x ctrl+o",
  copyTranscript: "ctrl+x ctrl+a",
  composeInEditor: "ctrl+x ctrl+d",
  stashDraft: "ctrl+x ctrl+k",
  mouseToggle: "ctrl+x ctrl+p",
  selectionCycle: "ctrl+x ctrl+s",
  clearScreen: "ctrl+l",
}

/** Human-readable labels for the settings-panel rows. */
export const KEYBINDING_LABELS: Record<KeybindableAction, string> = {
  inspect: "Inspect tool output",
  agentsPanel: "Open running-agents panel",
  sidebar: "Focus or hide sidebar",
  verboseToggle: "Toggle detail mode",
  collapseAll: "Expand / collapse all",
  find: "Find in transcript",
  historySearch: "Search composer history",
  pasteImage: "Paste image from clipboard",
  attachmentsPanel: "Manage image attachments",
  workflowInspect: "Inspect workflow step",
  queueSubmit: "Send on the next turn",
  lineHome: "Move to line start",
  lineEnd: "Move to line end",
  deleteWord: "Delete word left",
  lineKillToStart: "Delete to line start",
  lineKillToEnd: "Delete to line end",
  undo: "Undo edit",
  redo: "Redo edit",
  copyLast: "Copy last reply",
  copySelection: "Copy the selection",
  copyLastUser: "Copy your last message",
  copyCodeBlock: "Copy last code block",
  copyToolOutput: "Copy last tool output",
  copyTranscript: "Copy whole conversation",
  composeInEditor: "Compose draft in $EDITOR",
  stashDraft: "Stash or restore draft",
  mouseToggle: "Toggle mouse model",
  selectionCycle: "Cycle drag-to-select mode",
  clearScreen: "Clear screen",
}

export interface ParsedKeySpec {
  ctrl: boolean
  shift: boolean
  meta: boolean
  /** The base key — a single lowercase character (e.g. `"o"`). */
  key: string
}

const MODIFIERS = new Set(["ctrl", "shift", "meta", "alt", "cmd", "option"])

/**
 * Parse a key spec like `"ctrl+o"` / `"ctrl+shift+x"` into its modifiers + base
 * key. Case-insensitive; `alt`/`option` and `cmd` are treated as `meta`. Returns
 * null for an empty/modifier-only spec or a multi-character base key.
 */
export function parseKeySpec(spec: string): ParsedKeySpec | null {
  const parts = spec
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  if (parts.length === 0) return null
  let ctrl = false
  let shift = false
  let meta = false
  let key: string | undefined
  for (const part of parts) {
    if (part === "ctrl") ctrl = true
    else if (part === "shift") shift = true
    else if (part === "meta" || part === "alt" || part === "cmd" || part === "option") meta = true
    else if (MODIFIERS.has(part)) continue
    else key = part
  }
  if (!key || key.length !== 1) return null
  return { ctrl, shift, meta, key }
}

/** How long a leader-chord prefix stays armed before it lapses (OpenCode's
 * `leader_timeout` default). */
export const LEADER_TIMEOUT_MS = 2000

/**
 * Parse a spec that may be a single chord (`"ctrl+o"`) or an OpenCode-style
 * leader sequence (`"ctrl+x n"` — leader, then action key). Space-separated;
 * at most two steps. Null when any step is malformed.
 */
export function parseKeySequence(spec: string): ParsedKeySpec[] | null {
  const steps = spec.trim().split(/\s+/).filter(Boolean)
  if (steps.length === 0 || steps.length > 2) return null
  const parsed = steps.map(parseKeySpec)
  return parsed.every((p): p is ParsedKeySpec => p !== null) ? parsed : null
}

function matchParsed(p: ParsedKeySpec, input: string, key: KeyFlags): boolean {
  return (
    Boolean(key.ctrl) === p.ctrl &&
    Boolean(key.shift) === p.shift &&
    Boolean(key.meta) === p.meta &&
    input.toLowerCase() === p.key
  )
}

function formatParsed(p: ParsedKeySpec): string {
  const mods: string[] = []
  if (p.ctrl) mods.push("Ctrl")
  if (p.meta) mods.push("Alt")
  if (p.shift) mods.push("Shift")
  return [...mods, p.key.toUpperCase()].join("+")
}

/** Canonical display form of a spec, e.g. `"ctrl+o"` → `"Ctrl+O"`, a leader
 * sequence `"ctrl+x n"` → `"Ctrl+X N"`. Invalid → "—". */
export function formatKeySpec(spec: string): string {
  const seq = parseKeySequence(spec)
  if (!seq) return "—"
  return seq.map(formatParsed).join(" ")
}

/** Does a raw Ink key event match a parsed spec? */
export function matchKeySpec(spec: string, input: string, key: KeyFlags): boolean {
  const p = parseKeySpec(spec)
  return p !== null && matchParsed(p, input, key)
}

/**
 * Merge user overrides onto the defaults. An override that doesn't parse is
 * ignored (the default is kept), so a malformed `config.json` never breaks input.
 * An override that {@link findKeybindingConflict} rejects — the same rule
 * `/keybind` applies before saving — is ignored too, so a hand-edited or
 * previously saved clash can never make an action unreachable at runtime.
 */
export function resolveKeybindings(
  overrides: Record<string, string> | undefined
): Record<KeybindableAction, string> {
  const out: Record<KeybindableAction, string> = { ...DEFAULT_KEYBINDINGS }
  if (!overrides) return out
  for (const action of KEYBINDABLE_ACTIONS) {
    const spec = overrides[action]
    if (typeof spec === "string" && parseKeySequence(spec)) out[action] = spec
  }
  // Restoring a default can expose a clash with another override, so repeat
  // until stable. Every round restores at least one default and the defaults
  // never clash with each other, so this ends after at most one round per action.
  for (;;) {
    const rejected = KEYBINDABLE_ACTIONS.filter(
      (action) =>
        out[action] !== DEFAULT_KEYBINDINGS[action] &&
        findKeybindingConflict(out, action, out[action]) !== null
    )
    if (rejected.length === 0) return out
    for (const action of rejected) out[action] = DEFAULT_KEYBINDINGS[action]
  }
}

/** Safe terminal fallback, offered only while the historic binding remains active
 * and no explicit user binding claims the sequence. */
export function workflowInspectionFallback(
  bindings: Record<KeybindableAction, string>
): string | undefined {
  const fallback = "ctrl+x ctrl+g"
  return formatKeySpec(bindings.workflowInspect) === "Ctrl+I" &&
    !KEYBINDABLE_ACTIONS.some((action) =>
      ["Ctrl+X", formatKeySpec(fallback)].includes(formatKeySpec(bindings[action]))
    )
    ? fallback
    : undefined
}

/** What one key event resolves to under chord-aware matching. */
export type ChordResolution =
  | { kind: "action"; action: KeybindableAction }
  /** The event armed a leader prefix (canonical form, e.g. `"Ctrl+X"`); the
   * caller stores it and passes it back with the next event. */
  | { kind: "prefix"; prefix: string }
  | { kind: "none" }

interface CompiledBindings {
  singles: Array<{ action: KeybindableAction; spec: ParsedKeySpec }>
  chords: Array<{
    action: KeybindableAction
    first: ParsedKeySpec
    second: ParsedKeySpec
    prefix: string
  }>
  workflowFallback: string | undefined
}

const compiledBindingsCache = new WeakMap<Record<KeybindableAction, string>, CompiledBindings>()

function getCompiledBindings(bindings: Record<KeybindableAction, string>): CompiledBindings {
  const cached = compiledBindingsCache.get(bindings)
  if (cached) return cached
  const singles: CompiledBindings["singles"] = []
  const chords: CompiledBindings["chords"] = []
  for (const action of KEYBINDABLE_ACTIONS) {
    const seq = parseKeySequence(bindings[action])
    if (seq?.length === 1) {
      singles.push({ action, spec: seq[0] })
    } else if (seq?.length === 2) {
      chords.push({ action, first: seq[0], second: seq[1], prefix: formatParsed(seq[0]) })
    }
  }
  const compiled: CompiledBindings = {
    singles,
    chords,
    workflowFallback: workflowInspectionFallback(bindings),
  }
  compiledBindingsCache.set(bindings, compiled)
  return compiled
}

/**
 * Chord-aware event resolution. With no pending prefix: a single-step binding
 * that matches wins; otherwise an event matching the FIRST step of any
 * two-step binding arms that prefix (the event is consumed). With a pending
 * prefix: only the second steps of matching sequences are considered — a miss
 * resolves to `none` and the caller lets the key flow on normally.
 */
export function resolveChordEvent(
  bindings: Record<KeybindableAction, string>,
  input: string,
  key: KeyFlags,
  pendingPrefix: string | null
): ChordResolution {
  // A fast Ctrl leader + Ctrl action can arrive in one terminal read.
  // Split only a recognized two-control chord, leaving normal pastes intact.
  if (!pendingPrefix && input.length === 2) {
    const [first, second] = [input.charCodeAt(0), input.charCodeAt(1)]
    if (first >= 1 && first <= 26 && second >= 1 && second <= 26) {
      const leader = resolveChordEvent(
        bindings,
        String.fromCharCode(96 + first),
        { ctrl: true },
        null
      )
      if (leader.kind === "prefix") {
        return resolveChordEvent(
          bindings,
          String.fromCharCode(96 + second),
          { ctrl: true },
          leader.prefix
        )
      }
    }
  }
  const compiled = getCompiledBindings(bindings)
  const workflowFallback = compiled.workflowFallback
  if (pendingPrefix) {
    if (workflowFallback && pendingPrefix === "Ctrl+X" && matchKeySpec("ctrl+g", input, key)) {
      return { kind: "action", action: "workflowInspect" }
    }
    for (const entry of compiled.chords) {
      if (entry.prefix === pendingPrefix && matchParsed(entry.second, input, key)) {
        return { kind: "action", action: entry.action }
      }
    }
    return { kind: "none" }
  }
  for (const entry of compiled.singles) {
    if (matchParsed(entry.spec, input, key)) return { kind: "action", action: entry.action }
  }
  for (const entry of compiled.chords) {
    if (matchParsed(entry.first, input, key)) {
      return { kind: "prefix", prefix: entry.prefix }
    }
  }
  if (workflowFallback && matchKeySpec("ctrl+x", input, key))
    return { kind: "prefix", prefix: "Ctrl+X" }
  return { kind: "none" }
}

/**
 * Whether a step is a key the TUI consumes ahead of every binding, on every
 * terminal. Ctrl+C is the critical input route's interrupt / clear-draft / exit
 * ladder (`components/app/use-global-keys.ts`), which outranks the chord table
 * and matches `key.ctrl && input === "c"` whatever other modifier is held, so a
 * binding that uses it — alone or as either step of a sequence — never fires.
 */
function isReservedStep(step: ParsedKeySpec): boolean {
  return step.ctrl && step.key === "c"
}

/** What a terminal without the kitty keyboard protocol sends for these Ctrl chords. */
const LEGACY_ALIASES: Record<string, "enter" | "tab" | "backspace" | "escape"> = {
  j: "enter",
  m: "enter",
  i: "tab",
  h: "backspace",
  "[": "escape",
}

/**
 * The first step of `spec` that a legacy terminal sends as another key, if any.
 * Ctrl+J/M, Ctrl+I, Ctrl+H and Ctrl+[ share their bytes with Enter, Tab,
 * Backspace and Esc unless the terminal speaks the kitty keyboard protocol, so a
 * binding on them works only there. It stays allowed (it is reachable on those
 * terminals); `/keybind` warns when it is saved.
 */
export function legacyAliasedStep(
  spec: string
): { key: string; sentAs: "enter" | "tab" | "backspace" | "escape" } | undefined {
  const steps = spec.trim().split(/\s+/).filter(Boolean)
  const parsed = parseKeySequence(spec)
  if (!parsed) return undefined
  const index = parsed.findIndex((step) => step.ctrl && !step.meta && step.key in LEGACY_ALIASES)
  if (index < 0) return undefined
  return { key: formatKeySpec(steps[index]!), sentAs: LEGACY_ALIASES[parsed[index]!.key]! }
}

/** Why a key spec cannot be bound to an action (see {@link findKeybindingConflict}). */
export type KeybindingConflict =
  /** A step is a key the TUI consumes before any binding. */
  | { kind: "reserved"; key: string }
  /** Other actions are bound to the same whole sequence. */
  | { kind: "duplicate"; key: string; actions: KeybindableAction[] }
  /** The sequence's first step is other actions' whole single-key binding, which
   * {@link resolveChordEvent} fires first, so the sequence is never reached. */
  | { kind: "shadowed"; key: string; sequence: string; actions: KeybindableAction[] }
  /** The single key is the first step of other actions' sequences, which it
   * would make unreachable. */
  | { kind: "shadows"; key: string; actions: KeybindableAction[] }

/**
 * The one conflict rule for key bindings. Saving (`/keybind <action> <key>`),
 * resetting (`/keybind <action> default`) and {@link resolveKeybindings} — the
 * table {@link resolveChordEvent} dispatches from — all ask whether binding
 * `spec` to `action` within `bindings` can still be reached: no step may be a
 * reserved key, no other action may own the same sequence, and neither may hide
 * the other behind a shared first step. `null` means the binding is reachable,
 * and also for a spec that does not parse (parsing is validated separately).
 */
export function findKeybindingConflict(
  bindings: Record<KeybindableAction, string>,
  action: KeybindableAction,
  spec: string
): KeybindingConflict | null {
  const parsed = parseKeySequence(spec)
  if (!parsed) return null
  const reserved = parsed.find(isReservedStep)
  if (reserved) return { kind: "reserved", key: formatParsed(reserved) }
  const steps = parsed.map(formatParsed)
  const whole = steps.join(" ")
  const duplicate: KeybindableAction[] = []
  const shadowed: KeybindableAction[] = []
  const shadows: KeybindableAction[] = []
  for (const other of KEYBINDABLE_ACTIONS) {
    if (other === action) continue
    const otherSteps = parseKeySequence(bindings[other])?.map(formatParsed)
    if (!otherSteps) continue
    if (otherSteps.join(" ") === whole) duplicate.push(other)
    else if (steps.length === 2 && otherSteps.length === 1 && otherSteps[0] === steps[0])
      shadowed.push(other)
    else if (steps.length === 1 && otherSteps.length === 2 && otherSteps[0] === steps[0])
      shadows.push(other)
  }
  if (duplicate.length > 0) return { kind: "duplicate", key: whole, actions: duplicate }
  if (shadowed.length > 0)
    return { kind: "shadowed", key: steps[0], sequence: whole, actions: shadowed }
  if (shadows.length > 0) return { kind: "shadows", key: whole, actions: shadows }
  return null
}
