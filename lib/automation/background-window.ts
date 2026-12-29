import { isTauri, localTransport } from "@/lib/tauri"
import type { WindowAreaPick } from "@/lib/tauri/region-picker"
import { isRemoteHostActive, onBeforeRemoteTransportChange } from "@/lib/tauri/transport-routing"
import {
  bindBackgroundWindowPresentation,
  clearBackgroundWindowPresentation,
} from "./computer-use-pip"
import { parseAutomationError, type Capabilities, type Rect } from "./types"

export type WindowScope = {
  sessionId: string
  source: "inspector" | "chat"
  turnId?: string
  /** W1 omits the field on the wire so older local Hosts keep working. */
  slot?: number
}
export type WindowCandidate = {
  windowNumber?: number
  candidateId: string
  title: string | null
  bounds: Rect
}
export type WindowBinding = { windowRef: string; appName: string }
export type WindowControl = {
  alias: string
  role: string
  name?: string
  value?: string
  enabled: boolean
  action?: WindowAction["kind"]
  /** One of several equal controls. It has no action until one is framed. */
  unclear?: boolean
}
/** The row for the area a person framed. No native control has this role. */
export const RESULT_AREA = "resultArea"
export type WindowFindResult = {
  status: "matched" | "noMatch" | "inconclusive"
  matchCount: number
}

export function validWindowQuery(text: string) {
  return (
    text.trim().length > 0 && new TextEncoder().encode(text).length <= 256 && !/\p{Cc}/u.test(text)
  )
}

// Reject unpaired surrogates before TextEncoder can silently replace them.
export function validWindowInsertion(text: string) {
  return (
    text.length > 0 && new TextEncoder().encode(text).length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(text)
  )
}

export type WindowRevision = { revision: number; turnToken: string; controls: WindowControl[] }
export type WindowGoal = {
  alias: string
  kind: "exists" | "absent" | "valueEquals" | "valueContains" | "nameContains" | "actionEffect"
  text?: string
}
export type WindowAction =
  | { alias: string; kind: "setValue" | "insertText"; value: string }
  | { alias: string; kind: "click" | "zoomIn" | "zoomOut" | "sortByName" }
export type WindowOutcome = {
  disposition: "notDelivered" | "deliveredUnverified" | "deliveryUncertain"
  actionId: string
}
export type WindowWaitResult = {
  status:
    "matched" | "timedOut" | "cancelled" | "windowInvalidated" | "permissionDenied" | "inconclusive"
  verified: boolean
  revision?: WindowRevision
}

export function supportsBackgroundWindow(caps: Capabilities) {
  const ops = caps.operations
  return caps.platform === "macos" && ops?.strictBackgroundWindow === 1
}

// The selection never travels in a message, model argument, or persisted store.
// Mirror the native Windows::prune lifetime. A disconnected slot is free,
// but an expired chat slot still excludes desktop input until user dismissal.
const CHAT_BINDING_MS = 600_000
type Selection = {
  scope: WindowScope
  binding: WindowBinding
  expiresAt?: number
  timer?: ReturnType<typeof setTimeout>
}
const selected = new Map<string, Selection>()
const expiryListeners = new Set<(scope: WindowScope) => void>()
const pending = new Map<string, symbol>()
const slots = [1, 2, 3, 4] as const
const key = (scope: WindowScope) => JSON.stringify([scope.source, scope.sessionId, scope.slot ?? 1])
const wireScope = ({ slot, ...scope }: WindowScope): WindowScope =>
  slot === undefined || slot === 1 ? scope : { ...scope, slot }

// Share concurrent Inspector/composer probes, never a previous grant.
type WindowSupport = { slots: number; find: boolean }
const unsupported: WindowSupport = { slots: 0, find: false }
let probing: Promise<WindowSupport> | undefined
let cancellableRead = false
function probe(): Promise<WindowSupport> {
  if (!isTauri() || isRemoteHostActive()) return Promise.resolve(unsupported)
  if (!probing) {
    const request: Promise<WindowSupport> = Promise.resolve()
      .then(() => localTransport.call<Capabilities>("desktop_capabilities", {}))
      .then((caps) => {
        if (request !== probing || isRemoteHostActive() || !supportsBackgroundWindow(caps))
          return unsupported
        return {
          slots: caps.operations?.strictBackgroundWindowSlots === slots.length ? slots.length : 1,
          find: caps.operations?.strictBackgroundWindowFind === 1,
        }
      })
      .catch(() => unsupported)
      .then((support) => {
        if (request !== probing) return unsupported
        probing = undefined
        cancellableRead = support.slots === slots.length
        return support
      })
    probing = request
  }
  return probing
}

function requireLocal(scope: WindowScope) {
  if (!scope.sessionId || !isTauri() || isRemoteHostActive()) throw new Error("WINDOW_LOCAL_ONLY")
  if (
    scope.slot !== undefined &&
    (!Number.isInteger(scope.slot) || scope.slot < 1 || scope.slot > slots.length)
  )
    throw new Error("WINDOW_INVALID_SLOT")
}

async function requireSlot(slot: number) {
  if (slot > (await probe()).slots) throw new Error("WINDOW_INVALID_SLOT")
}

function expire(entry: Selection) {
  if (!entry.expiresAt || selected.get(key(entry.scope)) !== entry) return
  clearTimeout(entry.timer)
  entry.expiresAt = 0
  for (const notify of expiryListeners) notify(entry.scope)
}

function expired(entry: Selection) {
  // The WebView may have suspended its timer while the Host clock advanced.
  if (entry.expiresAt === undefined || entry.expiresAt > Date.now()) return false
  expire(entry)
  return true
}

function takeSelection(id: string) {
  const entry = selected.get(id)
  if (entry) {
    clearTimeout(entry.timer)
    selected.delete(id)
    const { scope } = entry
    if (scope.source === "chat") clearBackgroundWindowPresentation(scope.sessionId, scope.slot ?? 1)
  }
  return entry
}

function release(scope: WindowScope, binding: WindowBinding) {
  return localTransport.call<void>("desktop_unbind_window", {
    args: { scope: wireScope(scope), windowRef: binding.windowRef },
  })
}

async function invoke<T>(
  scope: WindowScope,
  command: string,
  params: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  requireLocal(scope)
  signal?.throwIfAborted()
  const entry = selected.get(key(scope))
  if (!entry || (scope.source === "chat" && !scope.turnId)) throw new Error("WINDOW_NOT_BOUND")
  if (expired(entry)) throw new Error("WINDOW_INVALIDATED")
  const windowRef = entry.binding.windowRef
  const owner = wireScope(scope)
  const waitId = params.waitId ?? params.operationId
  const cancel = () => {
    void localTransport
      .call("desktop_cancel_window_wait", {
        args: { scope: owner, windowRef, waitId },
      })
      .catch(() => undefined)
  }
  if (waitId) signal?.addEventListener("abort", cancel, { once: true })
  try {
    const result = await localTransport.call<T>(command, {
      args: { scope: owner, windowRef, ...params },
    })
    signal?.throwIfAborted()
    if (selected.get(key(scope)) !== entry || expired(entry)) throw new Error("WINDOW_INVALIDATED")
    return result
  } catch (error) {
    // Reads have no observation token to go stale. A failed action or wait
    // can instead mean only that its short-lived observation expired.
    if (command === "desktop_read_window" && parseAutomationError(error)?.code === "STALE_ELEMENT")
      expire(entry)
    throw error
  } finally {
    signal?.removeEventListener("abort", cancel)
  }
}

export const backgroundWindow = {
  async supported() {
    return (await probe()).slots > 0
  },
  async canFind() {
    return (await probe()).find
  },
  async find(
    scope: WindowScope,
    findText: string,
    signal?: AbortSignal
  ): Promise<WindowFindResult> {
    requireLocal(scope)
    signal?.throwIfAborted()
    if (!validWindowQuery(findText)) throw new Error("WINDOW_INVALID_QUERY")
    const selection = selected.get(key(scope))
    if (!selection) throw new Error("WINDOW_NOT_BOUND")
    const support = await probe()
    if (!support.find || (scope.slot ?? 1) > support.slots)
      throw new Error("WINDOW_FIND_UNAVAILABLE")
    if (selected.get(key(scope)) !== selection) throw new Error("WINDOW_INVALIDATED")
    const { status, matchCount } = await invoke<WindowFindResult>(
      scope,
      "desktop_read_window",
      { operationId: crypto.randomUUID(), findText },
      signal
    )
    if (
      !Number.isSafeInteger(matchCount) ||
      !(status === "matched"
        ? matchCount > 0
        : (status === "noMatch" || status === "inconclusive") && matchCount === 0)
    )
      throw new Error("WINDOW_INVALID_RESULT")
    return { status, matchCount }
  },
  async slotLimit() {
    return (await probe()).slots || 1
  },
  async list(scope: WindowScope, processId: number) {
    requireLocal(scope)
    if (scope.slot && scope.slot > 1) await requireSlot(scope.slot)
    requireLocal(scope)
    return localTransport.call<WindowCandidate[]>("desktop_list_windows", {
      args: { scope: wireScope(scope), processId },
    })
  },
  async bind(scope: WindowScope, candidateId: string) {
    requireLocal(scope)
    const id = key(scope)
    const attempt = Symbol()
    pending.set(id, attempt)
    try {
      if (scope.slot && scope.slot > 1) await requireSlot(scope.slot)
      if (pending.get(id) !== attempt) throw new Error("WINDOW_INVALIDATED")
      const previous = takeSelection(id)
      if (previous) await release(previous.scope, previous.binding)
      if (pending.get(id) !== attempt) throw new Error("WINDOW_INVALIDATED")
      requireLocal(scope)
      const binding = await localTransport.call<WindowBinding>("desktop_bind_window", {
        args: { scope: wireScope(scope), candidateId },
      })
      if (pending.get(id) !== attempt) {
        await release(scope, binding)
        throw new Error("WINDOW_INVALIDATED")
      }
      const entry: Selection = { scope: wireScope(scope), binding }
      selected.set(id, entry)
      if (scope.source === "chat") {
        entry.expiresAt = Date.now() + CHAT_BINDING_MS
        entry.timer = setTimeout(() => expire(entry), CHAT_BINDING_MS)
        bindBackgroundWindowPresentation(scope.sessionId, scope.slot ?? 1)
      }
      return binding
    } finally {
      if (pending.get(id) === attempt) pending.delete(id)
    }
  },
  onExpired(notify: (scope: WindowScope) => void) {
    expiryListeners.add(notify)
    return () => expiryListeners.delete(notify)
  },
  reserved(scope: WindowScope) {
    return slots.some((slot) => selected.has(key({ ...scope, slot })))
  },
  selected(scope: WindowScope) {
    const entry = selected.get(key(scope))
    return entry && !expired(entry) ? entry.binding : undefined
  },
  targets(scope: WindowScope) {
    return slots.flatMap((slot) => {
      const binding = backgroundWindow.selected({ ...scope, slot })
      return binding ? [{ slot, binding }] : []
    })
  },
  async unbindAll(scope: WindowScope) {
    await Promise.all(slots.map((slot) => backgroundWindow.unbind({ ...scope, slot })))
  },
  async unbind(scope: WindowScope) {
    const id = key(scope)
    pending.delete(id)
    const entry = takeSelection(id)
    if (entry) await release(entry.scope, entry.binding)
  },
  /**
   * Tell equal controls apart by where a person framed. What was read before
   * no longer counts, and a window that changes size loses its area.
   */
  async frame(scope: WindowScope, { area, processId, window }: WindowAreaPick) {
    requireLocal(scope)
    const entry = selected.get(key(scope))
    if (!entry || expired(entry)) throw new Error("WINDOW_INVALIDATED")
    await localTransport.call("desktop_frame_window_area", {
      args: {
        scope: entry.scope,
        windowRef: entry.binding.windowRef,
        framed: { area, processId, window },
      },
    })
  },
  read(scope: WindowScope, signal?: AbortSignal) {
    const params = signal && cancellableRead ? { operationId: crypto.randomUUID() } : {}
    return invoke<WindowRevision>(scope, "desktop_read_window", params, signal)
  },
  async act(
    scope: WindowScope,
    state: WindowRevision,
    action: WindowAction,
    goal: WindowGoal | undefined,
    operationId: string,
    signal?: AbortSignal
  ) {
    const needsEffect = action.kind !== "click" && action.kind !== "setValue"
    if (
      needsEffect !== (goal?.kind === "actionEffect") ||
      (needsEffect && (goal?.alias !== action.alias || goal.text !== undefined)) ||
      (action.kind === "insertText" && !validWindowInsertion(action.value))
    )
      throw new Error("WINDOW_INVALID_ACTION")
    return invoke<WindowOutcome>(
      scope,
      "desktop_perform_window_action",
      {
        revision: state.revision,
        turnToken: state.turnToken,
        action,
        goal,
        operationId,
      },
      signal
    )
  },
  async wait(
    scope: WindowScope,
    goal: WindowGoal,
    actionId: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal
  ) {
    if (goal.kind === "actionEffect" && (!actionId || goal.text !== undefined))
      throw new Error("WINDOW_INVALID_GOAL")
    return invoke<WindowWaitResult>(
      scope,
      "desktop_wait_for_condition",
      {
        waitId: crypto.randomUUID(),
        goal,
        actionId,
        timeoutMs,
      },
      signal
    )
  },
}

onBeforeRemoteTransportChange(() => {
  probing = undefined
  cancellableRead = false
  pending.clear()
  for (const { scope } of selected.values())
    void backgroundWindow.unbind(scope).catch(() => undefined)
})
