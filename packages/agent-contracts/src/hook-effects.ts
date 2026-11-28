/**
 * What a lifecycle hook can do, event by event, on one entry point (ADR-0040,
 * 2026-11-24 amendment, D12, D13, D24).
 *
 * An entry point is a place a turn runs and settings.json hooks fire: one of
 * Cognia's own runtimes (the Claude Agent SDK rail, the AI SDK rail), or an
 * external protocol, whose hooks the host fires around the agent's events.
 * Each adapter declares its row in its package manifest; the host's generator
 * writes the rows into `protocol/agent-capabilities.json`, and Settings, the
 * CLI, Fleet and the external-agent capability read them from there. A row
 * describes behaviour; it grants nothing.
 *
 * An event a row does not list never fires there ({@link hookEventEffect}
 * answers `noSeam`), so a row lists the events that fire plus any it wants to
 * explain.
 */

/** What a hook's decision at one event can change. */
export const HOOK_EFFECTS = ["observe", "deny", "ask", "rewrite", "inject"] as const
export type HookEffect = (typeof HOOK_EFFECTS)[number]

/**
 * How an entry point's tool calls reach a `PreToolUse` hook before they run.
 *
 * - `every-call`: every call waits on the hook.
 * - `forceable`: the agent runs some calls without asking, and its adapter can
 *   be told to ask for them instead (D24); the host then answers those asks
 *   itself once the hooks pass, so nobody is prompted for them.
 * - `approval-requests`: only the calls the agent itself asks about wait; the
 *   others run unseen until their results arrive.
 * - `none`: no call reaches the host before it runs.
 */
export const HOOK_TOOL_GATES = ["every-call", "forceable", "approval-requests", "none"] as const
export type HookToolGate = (typeof HOOK_TOOL_GATES)[number]

/** Who runs the hooks: the SDK the turn runs in, Cognia's host around the agent, or the agent. */
export const HOOK_EFFECT_OWNERS = ["sdk", "host", "provider"] as const
export type HookEffectOwner = (typeof HOOK_EFFECT_OWNERS)[number]

/** Why an event's effects are narrower than the event allows, or why it never fires. */
export const HOOK_EFFECT_REASON_KEYS = {
  /** The entry point has no place this event happens. */
  noSeam: "noSeam",
  /** The agent reports no tool calls. */
  noToolEvents: "noToolEvents",
  /** No tool call reaches the host before it runs. */
  noApprovalChannel: "noApprovalChannel",
  /** Only the calls the agent asks about wait on the hook. */
  approvalRequestsOnly: "approvalRequestsOnly",
  /** The host learns of it after the fact; a decision changes nothing. */
  observeOnly: "observeOnly",
} as const
export type HookEffectReasonKey =
  (typeof HOOK_EFFECT_REASON_KEYS)[keyof typeof HOOK_EFFECT_REASON_KEYS]

const REASON_KEYS: ReadonlySet<string> = new Set(Object.values(HOOK_EFFECT_REASON_KEYS))

/** One event on one entry point. */
export interface HookEventEffectCell {
  /** What a hook here can change; empty means the event never fires. */
  effects: readonly HookEffect[]
  /** Required when `effects` is empty: why. Also set when the effects are narrowed. */
  reasonKey?: HookEffectReasonKey
}

/** One entry point's row. */
export interface HookEntryPointEffects {
  owner: HookEffectOwner
  toolGate: HookToolGate
  /**
   * The agent reads the machine's managed Claude settings and enforces their
   * hooks itself (Claude Code, D24), so a managed guard needs nothing from the
   * host to hold there.
   */
  nativeManagedSettings?: boolean
  /** Keyed by hook event name. */
  events: Readonly<Record<string, HookEventEffectCell>>
}

/** A preset's refinement of its protocol's row: replaced fields, then replaced events. */
export interface HookEffectsRefinement {
  toolGate?: HookToolGate
  nativeManagedSettings?: boolean
  events?: Readonly<Record<string, HookEventEffectCell>>
}

/**
 * Events whose deny stops something from happening — a prompt reaching the
 * model, a tool call running. A managed hook at one of these must be able to
 * deny every call it may match, or the session does not start (D12, D24).
 */
export const HOOK_GUARD_EVENTS: readonly string[] = [
  "PreToolUse",
  "UserPromptSubmit",
  "PermissionRequest",
]

const NEVER: HookEventEffectCell = { effects: [], reasonKey: HOOK_EFFECT_REASON_KEYS.noSeam }

/** The cell for `event`; an unlisted event never fires. */
export function hookEventEffect(row: HookEntryPointEffects, event: string): HookEventEffectCell {
  return row.events[event] ?? NEVER
}

/** `row` with a preset's refinement applied. */
export function refineHookEffects(
  row: HookEntryPointEffects,
  refinement: HookEffectsRefinement | undefined
): HookEntryPointEffects {
  if (!refinement) return row
  return {
    ...row,
    ...(refinement.toolGate ? { toolGate: refinement.toolGate } : {}),
    ...(refinement.nativeManagedSettings !== undefined
      ? { nativeManagedSettings: refinement.nativeManagedSettings }
      : {}),
    events: { ...row.events, ...refinement.events },
  }
}

/** What the host learns of an external protocol's turn. */
export interface HostBridgeFacts {
  /** The agent reports its tool calls and their results. */
  toolEvents: boolean
  /** How its tool calls reach the host before they run. */
  toolGate: HookToolGate
}

/**
 * The row of an external protocol whose hooks the host fires around the
 * agent's events (`lib/ai/agent/external/agent-hooks.ts`, and the CLI's
 * external session through the same plane):
 *  - `UserPromptSubmit` runs before the host sends the prompt: deny and inject.
 *  - `PreToolUse` and `PermissionRequest` run on each tool approval the agent
 *    sends, before anyone may answer it: deny.
 *  - `PermissionDenied` follows a hook's deny; the post-tool events, `Stop`,
 *    `StopFailure`, `SessionStart` and `SessionEnd` arrive after the fact:
 *    observe.
 */
export function hostBridgeHookEffects(facts: HostBridgeFacts): HookEntryPointEffects {
  const observe: HookEventEffectCell = {
    effects: ["observe"],
    reasonKey: HOOK_EFFECT_REASON_KEYS.observeOnly,
  }
  const approvals: HookEventEffectCell =
    facts.toolGate === "none"
      ? { effects: [], reasonKey: HOOK_EFFECT_REASON_KEYS.noApprovalChannel }
      : facts.toolGate === "approval-requests"
        ? { effects: ["deny"], reasonKey: HOOK_EFFECT_REASON_KEYS.approvalRequestsOnly }
        : { effects: ["deny"] }
  const toolResults: HookEventEffectCell = facts.toolEvents
    ? observe
    : { effects: [], reasonKey: HOOK_EFFECT_REASON_KEYS.noToolEvents }
  return {
    owner: "host",
    toolGate: facts.toolGate,
    events: {
      UserPromptSubmit: { effects: ["deny", "inject"] },
      PreToolUse: approvals,
      PermissionRequest: approvals.effects.length > 0 ? { effects: ["deny"] } : approvals,
      PermissionDenied: approvals.effects.length > 0 ? observe : approvals,
      PostToolUse: toolResults,
      PostToolUseFailure: toolResults,
      SessionStart: observe,
      Stop: observe,
      StopFailure: observe,
      SessionEnd: observe,
    },
  }
}

/** A managed event the entry point cannot enforce, and why. */
export interface ManagedHookGap {
  event: string
  reasonKey: HookEffectReasonKey
}

export type ManagedHookEnforcement =
  /** Every managed hook holds as configured. */
  | { action: "run" }
  /** Hold only once the adapter asks for the calls it would run unasked (D24). */
  | { action: "force-approvals" }
  /** Some managed hook cannot hold here: the session does not start (D12). */
  | { action: "refuse"; gaps: readonly ManagedHookGap[] }

/**
 * Whether the managed hooks at `managedEvents` hold on the entry point `row`.
 *
 * A managed hook must at least fire; at a guard event it must also be able to
 * deny every call it may match. Matchers name tools in each agent's own
 * vocabulary, so a `PreToolUse` guard is taken to cover every call: an entry
 * point that lets some calls run unseen cannot hold it unless its adapter can
 * be made to ask for them.
 */
export function managedHookEnforcement(
  row: HookEntryPointEffects,
  managedEvents: readonly string[]
): ManagedHookEnforcement {
  if (row.nativeManagedSettings || managedEvents.length === 0) return { action: "run" }
  const gaps: ManagedHookGap[] = []
  let force = false
  for (const event of new Set(managedEvents)) {
    const cell = hookEventEffect(row, event)
    if (cell.effects.length === 0) {
      gaps.push({ event, reasonKey: cell.reasonKey ?? HOOK_EFFECT_REASON_KEYS.noSeam })
      continue
    }
    if (!HOOK_GUARD_EVENTS.includes(event)) continue
    if (!cell.effects.includes("deny")) {
      gaps.push({ event, reasonKey: cell.reasonKey ?? HOOK_EFFECT_REASON_KEYS.observeOnly })
      continue
    }
    if (event !== "PreToolUse") continue
    if (row.toolGate === "forceable") force = true
    else if (row.toolGate === "approval-requests") {
      gaps.push({ event, reasonKey: HOOK_EFFECT_REASON_KEYS.approvalRequestsOnly })
    } else if (row.toolGate === "none") {
      gaps.push({ event, reasonKey: HOOK_EFFECT_REASON_KEYS.noApprovalChannel })
    }
  }
  if (gaps.length > 0) return { action: "refuse", gaps }
  return force ? { action: "force-approvals" } : { action: "run" }
}

/**
 * Problems with a row read from a manifest, as `path: message` strings; empty
 * when it is well formed. `knownEvents` is the hook event vocabulary.
 */
export function validateHookEffects(
  where: string,
  raw: unknown,
  knownEvents: readonly string[]
): string[] {
  const problems: string[] = []
  if (!raw || typeof raw !== "object") return [`${where} is not an object`]
  const row = raw as Record<string, unknown>
  if (!(HOOK_EFFECT_OWNERS as readonly unknown[]).includes(row.owner)) {
    problems.push(`${where}.owner: bad owner "${String(row.owner)}"`)
  }
  if (!(HOOK_TOOL_GATES as readonly unknown[]).includes(row.toolGate)) {
    problems.push(`${where}.toolGate: bad gate "${String(row.toolGate)}"`)
  }
  if (row.nativeManagedSettings !== undefined && typeof row.nativeManagedSettings !== "boolean") {
    problems.push(`${where}.nativeManagedSettings must be a boolean`)
  }
  problems.push(...validateHookEventCells(`${where}.events`, row.events, knownEvents))
  return problems
}

/** {@link validateHookEffects} for a preset refinement. */
export function validateHookEffectsRefinement(
  where: string,
  raw: unknown,
  knownEvents: readonly string[]
): string[] {
  if (!raw || typeof raw !== "object") return [`${where} is not an object`]
  const refinement = raw as Record<string, unknown>
  const problems: string[] = []
  if (
    refinement.toolGate !== undefined &&
    !(HOOK_TOOL_GATES as readonly unknown[]).includes(refinement.toolGate)
  ) {
    problems.push(`${where}.toolGate: bad gate "${String(refinement.toolGate)}"`)
  }
  if (
    refinement.nativeManagedSettings !== undefined &&
    typeof refinement.nativeManagedSettings !== "boolean"
  ) {
    problems.push(`${where}.nativeManagedSettings must be a boolean`)
  }
  if (refinement.events !== undefined) {
    problems.push(...validateHookEventCells(`${where}.events`, refinement.events, knownEvents))
  }
  return problems
}

function validateHookEventCells(
  where: string,
  raw: unknown,
  knownEvents: readonly string[]
): string[] {
  if (!raw || typeof raw !== "object") return [`${where} is not an object`]
  const problems: string[] = []
  for (const [event, value] of Object.entries(raw as Record<string, unknown>)) {
    const at = `${where}.${event}`
    if (!knownEvents.includes(event)) problems.push(`${at}: unknown hook event`)
    if (!value || typeof value !== "object") {
      problems.push(`${at} is not an object`)
      continue
    }
    const cell = value as Record<string, unknown>
    if (!Array.isArray(cell.effects)) {
      problems.push(`${at}.effects must be an array`)
      continue
    }
    for (const effect of cell.effects) {
      if (!(HOOK_EFFECTS as readonly unknown[]).includes(effect)) {
        problems.push(`${at}.effects: bad effect "${String(effect)}"`)
      }
    }
    if (cell.reasonKey !== undefined && !REASON_KEYS.has(String(cell.reasonKey))) {
      problems.push(`${at}.reasonKey: unknown reason "${String(cell.reasonKey)}"`)
    }
    if (cell.effects.length === 0 && cell.reasonKey === undefined) {
      problems.push(`${at}: an event that never fires needs a reasonKey`)
    }
  }
  return problems
}
