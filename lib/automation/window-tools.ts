import type { SendOptions } from "@cognia/agent-config-types"
import { resolvePermission } from "@cognia/plugin-contract/lib/claude/permissions/ruleset"
import { z } from "zod"
import { personalOperationToolIds } from "@/lib/execution/personal-operation"
import type {
  ModuleToolEntry,
  ToolCallContext,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import { toToolSchema } from "./action-schemas"
import {
  backgroundWindow,
  RESULT_AREA,
  validWindowInsertion,
  validWindowQuery,
  type WindowAction,
  type WindowBinding,
  type WindowControl,
  type WindowGoal,
  type WindowOutcome,
  type WindowRevision,
} from "./background-window"
import { beginBackgroundWindowActivity } from "./computer-use-pip"
import { parseAutomationError } from "./types"
import { canUseBackgroundWindowChat } from "./window-chat"

const READ = "desktop_window_read"
const ACT = "desktop_window_act"
const WAIT = "desktop_window_wait"
type WindowTool = typeof READ | typeof ACT | typeof WAIT
export function isWindowTool(name: string): name is WindowTool {
  return name === READ || name === ACT || name === WAIT
}

const bounded = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((text) => new TextEncoder().encode(text).length <= limit && !text.includes("\0"))
const alias = z.string().min(1).max(64)
const conditionKinds = ["exists", "absent", "valueEquals", "valueContains", "nameContains"] as const
const goalSchema = (allowEffect: boolean) =>
  z
    .object({
      alias,
      kind: z.enum(allowEffect ? ([...conditionKinds, "actionEffect"] as const) : conditionKinds),
      text: bounded(512).optional(),
    })
    .strict()
    .refine(({ kind, text }) =>
      kind === "exists" || kind === "absent" || kind === "actionEffect"
        ? text === undefined
        : text !== undefined && (kind === "valueEquals" || text.length > 0)
    )
const slot = z.number().int().min(1).max(4).optional()
const targetSchema = z.object({ slot })
const findSchema = targetSchema
  .extend({ findText: z.string().refine(validWindowQuery).optional() })
  .strict()
const schemas = {
  [READ]: targetSchema.strict(),
  [ACT]: z
    .object({
      slot,
      alias,
      kind: z.enum(["setValue", "click", "insertText", "zoomIn", "zoomOut", "sortByName"]),
      value: bounded(256).optional(),
      goal: goalSchema(true),
    })
    .strict()
    .refine(({ kind, value }) => {
      if (kind === "insertText") return value !== undefined && validWindowInsertion(value)
      if (kind === "setValue") return !!value
      return value === undefined
    }),
  [WAIT]: z
    .object({
      slot,
      goal: goalSchema(false).optional(),
      timeoutMs: z.number().int().min(50).max(30000).optional(),
    })
    .strict(),
}
const descriptions = {
  [READ]:
    "Inspect the user's selected background window. Returns only opaque control aliases, roles and supported actions. Use the latest aliases only. Equal controls are marked unclear and have no action. Ask the user to frame the one they mean with Frame an area in the attach menu, then read again. A resultArea row stands for the area the user framed.",
  [ACT]:
    "Use only the action and latest alias returned for that control. TextEdit insertText inserts value at a collapsed caret (1-256 UTF-8 bytes, no control characters). Preview zoomIn and zoomOut press PDF zoom controls. Finder sortByName presses the Name header and may toggle the sort direction. For these four actions use goal.kind actionEffect and copy the control alias into goal.alias. Omit goal.text. Omit value except for insertText and setValue. Search field setValue requires valueEquals with the same alias and exact value. For search button click compare text on the resultArea, or without one on the only AXStaticText result, using valueContains, valueEquals or nameContains. With several AXStaticText results and no resultArea the click is not sent and returns result_area_needed. Ask the user to frame where the result shows, then read again. Dispatch is unverified. Call desktop_window_wait with no goal next. Never retry or switch to foreground input.",
  [WAIT]:
    "After an action omit goal to verify its original condition against the Host receipt. A verified actionEffect means document text changed, a PDF page grew or shrank, or Finder row order changed. It does not prove a particular sort direction. Otherwise pass a goal to observe the current state. A verified fieldValue proves only a field change. Never claim an app search finished from the input or pre-existing content. Only a verified resultCondition proves the requested search result changed. Stop on failure or uncertainty. Use refreshed aliases from a match.",
}

export function windowToolEntries(slots: number[] = [1], allowFind = false): ModuleToolEntry[] {
  const explicit = slots.length !== 1 || slots[0] !== 1
  const instructions = explicit
    ? " Selected windows: " +
      slots.map((s) => "W" + s).join(", ") +
      ". Set slot to the requested number on every call. Ask if ambiguous. Finish and verify one action before using another window."
    : ""
  return ([READ, ACT, WAIT] as const).map((name) => {
    const finding = allowFind && name === READ
    const schema = toToolSchema(finding ? findSchema : schemas[name])
    const required = Array.isArray(schema.required) ? schema.required : []
    return {
      name,
      description:
        descriptions[name] +
        (finding
          ? " For a local content search, pass findText directly (case-sensitive literal, 1-256 UTF-8 bytes). Returns only a status and count of matches in accessible PDF text in Preview, document text in TextEdit, or folder items in Finder. This does not open the app search UI. Inconclusive means unknown. Read again without findText before writing."
          : "") +
        instructions,
      jsonSchema: {
        ...schema,
        properties: {
          ...(schema.properties as Record<string, unknown>),
          slot: { type: "integer", enum: slots },
        },
        ...(explicit ? { required: [...required, "slot"] } : {}),
      },
    }
  })
}

type Targets = ReturnType<typeof backgroundWindow.targets>
function sameTargets(previous: Targets, current: Targets) {
  return (
    previous.length === current.length &&
    previous.every(
      ({ slot, binding }, i) => slot === current[i].slot && binding === current[i].binding
    )
  )
}

export async function windowToolSurface({
  interactiveWindowTurn,
  agent,
  session,
  settings,
  host,
  signal,
}: ToolSurfaceContext) {
  if (
    host !== "desktop" ||
    !interactiveWindowTurn ||
    !session ||
    !canUseBackgroundWindowChat(session, agent, settings)
  )
    return []
  const scope = { source: "chat" as const, sessionId: session.id }
  const targets = backgroundWindow.targets(scope)
  if (!targets.length) return []
  const [supported, allowFind] = await Promise.all([
    backgroundWindow.supported(),
    backgroundWindow.canFind(),
  ])
  if (!supported || signal?.aborted || !sameTargets(targets, backgroundWindow.targets(scope)))
    return []
  return windowToolEntries(
    targets.map(({ slot }) => slot),
    allowFind
  )
}

// A turn shares the admission ceiling and one approval lane. Revisions,
// aliases and action evidence belong to exactly one selected native window.
interface Turn {
  explicit: boolean
  allowFind: boolean
  pendingSlot?: number
  actions: Set<string>
  sessionId: string
  turnId: string
  runId: string
  tools: Set<WindowTool>
  busy: boolean
  stopped: boolean
}
interface Target {
  turn: Turn
  state?: WindowRevision
  aliases: Map<string, WindowControl>
  pending?: { goal: WindowGoal; outcome: WindowOutcome; kind: WindowAction["kind"] }
}
// Binding object identity changes even when the same app and window are picked
// again. Session messages and model replies cannot carry a grant forward.
const turns = new WeakMap<WindowBinding, Target>()

/** Capture before discovery and grant only tools surviving all resolver ceilings. */
export function captureWindowTurn(sessionId: string, turnId?: string, runId?: string) {
  const scope = { source: "chat" as const, sessionId }
  const targets = backgroundWindow.targets(scope)
  if (!targets.length && !backgroundWindow.reserved(scope)) return undefined
  // Discovery is asynchronous. Reserving the binding before it begins
  // prevents an older resolver from handing out a grant after a new turn.
  const turn: Turn | undefined =
    turnId && runId
      ? {
          sessionId,
          turnId,
          runId,
          tools: new Set(),
          allowFind: false,
          busy: false,
          stopped: false,
          explicit: targets.length !== 1 || targets[0].slot !== 1,
          actions: new Set(),
        }
      : undefined
  for (const { binding } of targets) {
    if (turn) turns.set(binding, { turn, aliases: new Map() })
    else turns.delete(binding)
  }
  return (
    opts: Pick<
      SendOptions,
      | "pluginTools"
      | "allowedTools"
      | "disallowedTools"
      | "permissionRuleset"
      | "permissionMode"
      | "toolSurface"
      | "sandboxRuntimeRef"
      | "personalEgressFenced"
    >,
    pendingAdmission = false
  ) => {
    const tools = new Set<WindowTool>()
    const active =
      targets.length > 0 &&
      sameTargets(targets, backgroundWindow.targets(scope)) &&
      !!turn &&
      targets.every(({ binding }) => turns.get(binding)?.turn === turn) &&
      !opts.sandboxRuntimeRef &&
      (pendingAdmission || !opts.personalEgressFenced) &&
      opts.toolSurface !== "none" &&
      opts.permissionMode !== "plan" &&
      opts.permissionMode !== "dontAsk"
    for (const { name, pluginId } of opts.pluginTools ?? []) {
      if (!active || !isWindowTool(name) || pluginId !== "cognia-automation-builtin") continue
      const aliases = [name, "mcp__cognia-plugin-tools__" + name]
      const permitted =
        (!opts.allowedTools ||
          opts.allowedTools.includes("*") ||
          aliases.some((n) => opts.allowedTools?.includes(n))) &&
        !aliases.some(
          (n) =>
            opts.disallowedTools?.includes(n) ||
            resolvePermission(n, undefined, [opts.permissionRuleset ?? {}]) === "deny"
        )
      if (permitted) tools.add(name)
    }
    if (!tools.has(READ)) tools.clear()
    if (!tools.has(WAIT)) tools.delete(ACT)
    // Preserve eligible declarations through preflight. Nothing is callable
    // until the Host rechecks the admitted run and the same selection.
    if (turn && !pendingAdmission) {
      turn.tools = tools
      const read = opts.pluginTools?.find(
        (t) => t.name === READ && t.pluginId === "cognia-automation-builtin"
      )
      const schema = read?.jsonSchema
      const properties = schema && "properties" in schema ? schema.properties : undefined
      turn.allowFind =
        !!properties && typeof properties === "object" && Object.hasOwn(properties, "findText")
    }
    opts.pluginTools = opts.pluginTools?.filter(({ name, pluginId }) =>
      isWindowTool(name)
        ? pluginId === "cognia-automation-builtin" && tools.has(name)
        : pluginId !== "cognia-computer-use" && pluginId !== "cognia-screenshot"
    )
  }
}

const denied = { ok: false, code: "window_unavailable" } as const
const invalid = { ok: false, code: "invalid_arguments" } as const
const areaNeeded = { ok: false, code: "result_area_needed" } as const
const verification = {
  setValue: { goal: "fieldValue", result: "fieldUpdated" },
  click: { goal: "resultCondition", result: "verified" },
  insertText: { goal: "actionEffect", result: "documentChanged" },
  zoomIn: { goal: "actionEffect", result: "pageEnlarged" },
  zoomOut: { goal: "actionEffect", result: "pageReduced" },
  sortByName: { goal: "actionEffect", result: "orderChanged" },
} as const

// Project through a fixed vocabulary. No native labels, values, identifiers,
// tokens, error strings or user-supplied text enter the transcript.
function project(target: Target, revision: WindowRevision) {
  target.aliases.clear()
  target.state = { revision: revision.revision, turnToken: revision.turnToken, controls: [] }
  return revision.controls.flatMap(({ role, enabled, action, alias, unclear }) => {
    if (!["AXTextField", "AXTextArea", "AXButton", "AXStaticText", RESULT_AREA].includes(role))
      return []
    const permitted =
      enabled &&
      ((role === "AXTextField" && action === "setValue") ||
        (role === "AXTextArea" && action === "insertText") ||
        (role === "AXButton" &&
          (action === "click" ||
            action === "zoomIn" ||
            action === "zoomOut" ||
            action === "sortByName")))
        ? action
        : undefined
    const id = crypto.randomUUID()
    target.aliases.set(id, { alias, role, enabled, action: permitted })
    return [
      {
        alias: id,
        role,
        enabled,
        ...(permitted ? { action: permitted } : {}),
        ...(unclear === true ? { unclear } : {}),
      },
    ]
  })
}

function nativeGoal(target: Target, goal: WindowGoal) {
  const control = target.aliases.get(goal.alias)
  return control ? { ...goal, alias: control.alias } : undefined
}

export async function runWindowTool(name: WindowTool, args: unknown, call: ToolCallContext) {
  const { sessionId, turnId, signal, toolUseId } = call
  const requested = targetSchema.safeParse(args)
  if (!requested.success) return invalid
  const slotNumber = requested.data.slot ?? 1
  const scope = {
    sessionId,
    turnId,
    source: "chat" as const,
    ...(slotNumber === 1 ? {} : { slot: slotNumber }),
  }
  const binding = backgroundWindow.selected(scope)
  const target = binding && turns.get(binding)
  if (!target || !binding) return denied
  const turn = target.turn
  if (
    (turn.explicit && requested.data.slot === undefined) ||
    (turn.pendingSlot !== undefined && (turn.pendingSlot !== slotNumber || name !== WAIT)) ||
    turn.busy ||
    turn.sessionId !== sessionId ||
    turn.turnId !== turnId ||
    turn.runId !== call.executionRunId ||
    !turn.tools.has(name) ||
    !toolUseId ||
    call.sandboxRuntimeRef ||
    !personalOperationToolIds(call, sessionId, "local").includes(toolUseId)
  )
    return denied
  const active = () =>
    !signal?.aborted &&
    backgroundWindow.selected(scope) === binding &&
    turns.get(binding) === target
  turn.busy = true
  let writeRequested = false
  const uncertain = target.pending?.outcome.disposition === "deliveryUncertain"
  let finish: ReturnType<typeof beginBackgroundWindowActivity> | undefined
  try {
    if (!active() || !(await backgroundWindow.supported()) || !active()) return denied
    if (name === READ) {
      const parsed = findSchema.safeParse(args)
      if (!parsed.success) return invalid
      const { findText } = parsed.data
      if (target.pending || turn.stopped) return denied
      if (findText !== undefined && !turn.allowFind) return denied
      target.state = undefined
      target.aliases.clear()
      if (findText !== undefined) {
        finish = beginBackgroundWindowActivity(sessionId, slotNumber, "find")
        const { status, matchCount } = await backgroundWindow.find(scope, findText, signal)
        if (!active()) {
          finish("cancelled")
          return denied
        }
        finish(status === "matched" ? "contentMatched" : status)
        if (status === "inconclusive") return { ok: false, source: "accessibleContent", status }
        return { ok: true, source: "accessibleContent", status, matchCount }
      }
      finish = beginBackgroundWindowActivity(sessionId, slotNumber, "read")
      const revision = await backgroundWindow.read(scope, signal)
      if (!active()) {
        finish("cancelled")
        return denied
      }
      finish("observed")
      return { ok: true, controls: project(target, revision) }
    }
    if (name === ACT) {
      const { data } = schemas[ACT].safeParse(args)
      if (!data) return invalid
      if (
        !target.state ||
        target.pending ||
        turn.stopped ||
        turn.actions.has(toolUseId) ||
        !turn.tools.has(WAIT)
      )
        return denied
      const control = target.aliases.get(data.alias)
      const goal = nativeGoal(target, data.goal)
      if (!control?.enabled || control.action !== data.kind || !goal) return invalid
      // A field echo cannot serve as the result of pressing Search.
      if (data.kind === "click") {
        const results = [...target.aliases.values()].map(({ role }) => role)
        const framed = results.includes(RESULT_AREA)
        if (
          target.aliases.get(data.goal.alias)?.role !== (framed ? RESULT_AREA : "AXStaticText") ||
          !["valueEquals", "valueContains", "nameContains"].includes(data.goal.kind)
        )
          return invalid
        // Which label will show the result is a guess, and a click cannot be
        // taken back to try another one.
        if (!framed && results.filter((role) => role === "AXStaticText").length > 1)
          return areaNeeded
      } else {
        if (data.goal.alias !== data.alias) return invalid
        if (data.kind === "setValue") {
          if (data.goal.kind !== "valueEquals" || data.goal.text !== data.value) return invalid
        } else if (data.goal.kind !== "actionEffect") return invalid
      }
      const state = target.state
      target.state = undefined
      turn.actions.add(toolUseId)
      finish = beginBackgroundWindowActivity(sessionId, slotNumber, data.kind)
      writeRequested = true
      const outcome = await backgroundWindow.act(
        scope,
        state,
        data.kind === "setValue" || data.kind === "insertText"
          ? { kind: data.kind, alias: control.alias, value: data.value! }
          : { kind: data.kind, alias: control.alias },
        goal,
        toolUseId,
        signal
      )
      // A wait without a Host receipt would be a fresh observation, not action evidence.
      if (
        !active() ||
        (outcome.disposition !== "notDelivered" &&
          (typeof outcome.actionId !== "string" || !outcome.actionId.trim()))
      ) {
        turn.stopped = true
        finish("deliveryUncertain")
        return { ok: false, disposition: "deliveryUncertain" }
      }
      finish(outcome.disposition)
      turn.stopped = outcome.disposition !== "deliveredUnverified"
      if (outcome.disposition !== "notDelivered") {
        target.pending = { goal, outcome, kind: data.kind }
        turn.pendingSlot = slotNumber
      }
      return { ok: !turn.stopped, disposition: outcome.disposition }
    }
    const { data } = schemas[WAIT].safeParse(args)
    if (!data || (target.pending && data.goal)) return invalid
    const pending = target.pending
    const goal = pending?.goal ?? (data.goal && nativeGoal(target, data.goal))
    if (!goal || (!pending && (!target.state || turn.stopped))) return denied
    target.state = undefined
    target.pending = undefined
    turn.pendingSlot = undefined
    finish = beginBackgroundWindowActivity(sessionId, slotNumber, "wait")
    const result = await backgroundWindow.wait(
      scope,
      goal,
      pending?.outcome.actionId,
      data.timeoutMs ?? 5000,
      signal
    )
    if (!active()) {
      turn.stopped = true
      finish(uncertain ? "deliveryUncertain" : "cancelled")
      return denied
    }
    const matched = result.status === "matched"
    const evidence =
      matched && pending?.outcome.disposition === "deliveredUnverified" && result.verified === true
        ? verification[pending.kind]
        : undefined
    const verified = evidence !== undefined
    if (!matched || (pending && !verified)) turn.stopped = true
    if (uncertain) finish("deliveryUncertain")
    else if (!matched)
      finish(
        result.status === "timedOut" || result.status === "cancelled"
          ? result.status
          : "unavailable"
      )
    else if (!pending) finish("observed")
    else finish(evidence?.result ?? "unverified")
    return {
      ok: matched && (pending?.goal.kind !== "actionEffect" || verified),
      status: result.status,
      verified,
      ...(evidence ? { verifiedGoal: evidence.goal } : {}),
      ...(matched && result.revision && !turn.stopped
        ? { controls: project(target, result.revision) }
        : {}),
    }
  } catch (error) {
    turn.stopped = true
    const failure = parseAutomationError(error)
    if (
      failure?.code === "PERMISSION_DENIED" &&
      failure.reason === "Strict window temporarily unavailable"
    ) {
      finish?.(uncertain ? "deliveryUncertain" : "windowUnavailable")
      return {
        ok: false,
        code: "window_temporarily_unavailable",
        ...(writeRequested ? { disposition: "notDelivered" } : {}),
      }
    }
    if (!writeRequested) {
      finish?.(uncertain ? "deliveryUncertain" : signal?.aborted ? "cancelled" : "unavailable")
      return denied
    }
    // Only known pre-dispatch refusals rule out delivery. Keep native details local.
    const code = failure?.code
    switch (code) {
      case "USER_DECLINED":
      case "WHITELIST_MISS":
      case "PERMISSION_DENIED":
      case "KILL_SWITCH_ACTIVE":
      case "STALE_ELEMENT":
      case "ELEMENT_NOT_FOUND":
      case "UNSUPPORTED_PLATFORM":
        finish?.("notDelivered")
        return { ok: false, disposition: "notDelivered", code }
      default:
        finish?.("deliveryUncertain")
        return { ok: false, disposition: "deliveryUncertain" }
    }
  } finally {
    turn.busy = false
  }
}
