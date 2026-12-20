/**
 * `trigger.desktop.event` fan-out — bridges the Rust automation backend's
 * native UIA and AX events (`automation:uia-event`) to
 * subscribed workflows.
 *
 * Lifecycle: `initDesktopEventTrigger()` (mounted by
 * `WorkflowRuntimeProvider`, Tauri-only) opens a Dexie liveQuery over the
 * `workflows` table; active nodes are grouped by their exact `{kinds, scope}`
 * filter and each distinct group owns one backend subscription. Incoming
 * subscription ids route events back to only the trigger nodes in that group.
 *
 * Bots are the second consumer. Through `bot-dispatch` the runner watches the
 * `desktop.<kind>` types the enabled Bot installations listen for and keeps
 * one unscoped subscription for those kinds (shared with a workflow group
 * that has the same filter), so a Bot watching desktop events fires whether
 * or not any workflow does. Only events from that subscription are handed to
 * the Bots, each exactly once.
 *
 * Safety gates:
 *  1. **PII red-line** — the focused element's `name` may carry user text
 *     (document titles, form contents); it is forwarded only when
 *     `hasNoLeakingPii` passes, else omitted.
 *  2. **Loop guard** — a workflow's own desktop actions (windowFocus /
 *     launchApp) cause focus events. Per-workflow `cooldownMs` (param,
 *     default 2000) plus an in-flight guard (skip while a run this trigger
 *     started is still executing) keep a workflow from re-triggering itself.
 *
 * Best-effort and never throws into the provider — a bridge failure only
 * means desktop-event workflows don't fire (logged once).
 */

import Dexie, { type Subscription } from "dexie"

import { getDb } from "@/lib/db/schema"
import { loadPort } from "@/lib/modules/ports"
import { elementRef, type EventFilter, type EventKind } from "@/lib/automation/types"
import { loggers } from "@cognia/logging"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

const log = loggers.scheduler

const DEFAULT_COOLDOWN_MS = 2_000

export interface DesktopEventTriggerDeps {
  /** Subscribe the backend watcher; resolves the subscription id. */
  subscribe?: (filter: EventFilter) => Promise<number>
  /** Release a backend subscription. */
  unsubscribe?: (sub: number) => Promise<void>
  /** Listen for `automation:uia-event`; resolves the unlisten fn. */
  listen?: (handler: (payload: DesktopUiaEvent) => void) => Promise<() => void>
  /** Injectable clock for the cooldown gate. */
  now?: () => number
}

export interface DesktopUiaEvent {
  subscriptionId?: number
  kind: string
  name?: string
  controlType?: string
  processId?: number
  property?: string
  structureChangeType?: string
  runtimeId?: number[]
  at: number
}

interface BackendSubscription {
  id: number
  triggerKeys: Set<string>
  /** Events from this subscription are handed to the Bots. */
  bots: boolean
}

interface RunnerState {
  workflowsSub?: Subscription
  /** Stops watching the desktop event types the Bots listen for. */
  stopBotWatch?: () => void
  /** The UI automation kinds the Bots listen for. */
  botKinds: EventKind[]
  /** The last workflow rows seen, so a Bot change can reconcile without a read. */
  lastRows: WorkflowRow[]
  uiaUnlisten?: (() => void) | null
  backendSubs: Map<string, BackendSubscription>
  subscriptionsById: Map<number, BackendSubscription>
  reconcileChain: Promise<void>
  /** Per-workflow last-fire timestamps (cooldown gate). */
  lastFired: Map<string, number>
  /** Workflows with an in-flight run started by this trigger. */
  inflight: Set<string>
  deps: Required<DesktopEventTriggerDeps>
  active: boolean
}

let state: RunnerState | null = null

/** Tells apart UI automation events the backend stamps with the same millisecond. */
let uiaSequence = 0

async function defaultSubscribe(filter: EventFilter): Promise<number> {
  const { desktop } = await import("@/lib/automation/client")
  return desktop.subscribeEvents(filter)
}

async function defaultUnsubscribe(sub: number): Promise<void> {
  const { desktop } = await import("@/lib/automation/client")
  await desktop.unsubscribeEvents(sub)
}

async function defaultListen(handler: (payload: DesktopUiaEvent) => void): Promise<() => void> {
  const { listenUiaEvents } = await import("@/lib/automation/client")
  return listenUiaEvents(handler)
}

// Selection changes can fire on every caret move. Only explicit subscriptions receive them.
const DEFAULT_EVENT_KINDS: EventKind[] = ["focus-changed", "structure-changed", "property-changed"]
const ALL_EVENT_KINDS: EventKind[] = [...DEFAULT_EVENT_KINDS, "text-selection-changed"]

interface DesiredBackendSubscription {
  filter: EventFilter
  triggerKeys: Set<string>
  bots: boolean
}

/** The UI automation kinds named by Bot `desktop.<kind>` types; others are not this runner's. */
export function botEventKinds(types: ReadonlySet<string>): EventKind[] {
  return ALL_EVENT_KINDS.filter((kind) => types.has(`desktop.${kind}`))
}

function triggerKey(workflowId: string, nodeId: string): string {
  return JSON.stringify([workflowId, nodeId])
}

function desiredSubscriptions(
  rows: WorkflowRow[],
  botKinds: readonly EventKind[]
): Map<string, DesiredBackendSubscription> {
  const desired = new Map<string, DesiredBackendSubscription>()
  for (const workflow of rows) {
    if (workflow.isTemplate || workflow.isBuiltIn) continue
    for (const node of workflow.nodes) {
      if (node.type !== "trigger.desktop.event" || node.data.disabled) continue
      const rawKinds = Array.isArray(node.data.params.kinds)
        ? node.data.params.kinds.filter((kind): kind is EventKind =>
            ALL_EVENT_KINDS.includes(kind as EventKind)
          )
        : []
      const kinds = [...new Set(rawKinds.length > 0 ? rawKinds : DEFAULT_EVENT_KINDS)].sort()
      const rawScope = node.data.params.scope
      const scopeValue =
        typeof rawScope === "string"
          ? rawScope
          : Array.isArray(rawScope) && typeof rawScope[0] === "string"
            ? rawScope[0]
            : undefined
      const key = JSON.stringify({ kinds, scope: scopeValue ?? null })
      const existing = desired.get(key)
      if (existing) {
        existing.triggerKeys.add(triggerKey(workflow.id, node.id))
      } else {
        desired.set(key, {
          filter: { kinds, ...(scopeValue ? { scope: elementRef(scopeValue) } : {}) },
          triggerKeys: new Set([triggerKey(workflow.id, node.id)]),
          bots: false,
        })
      }
    }
  }
  if (botKinds.length > 0) {
    const kinds = [...botKinds].sort()
    const key = JSON.stringify({ kinds, scope: null })
    const shared = desired.get(key)
    if (shared) shared.bots = true
    else desired.set(key, { filter: { kinds }, triggerKeys: new Set(), bots: true })
  }
  return desired
}

async function reconcileNow(s: RunnerState, rows: WorkflowRow[]): Promise<void> {
  if (!s.active || state !== s) return
  const desired = desiredSubscriptions(rows, s.botKinds)

  for (const [key, current] of [...s.backendSubs]) {
    if (desired.has(key)) continue
    s.backendSubs.delete(key)
    s.subscriptionsById.delete(current.id)
    await s.deps.unsubscribe(current.id).catch(() => undefined)
  }

  if (desired.size > 0 && !s.uiaUnlisten) {
    const unlisten = await s.deps.listen((payload) => void onUiaEvent(payload))
    // Disposed (or replaced) while the listener was being attached: a listener
    // kept now would feed every later event to the next runner a second time.
    if (!s.active || state !== s) {
      unlisten()
      return
    }
    s.uiaUnlisten = unlisten
  }

  for (const [key, wanted] of desired) {
    const current = s.backendSubs.get(key)
    if (current) {
      current.triggerKeys = wanted.triggerKeys
      current.bots = wanted.bots
      continue
    }
    try {
      const id = await s.deps.subscribe(wanted.filter)
      if (!s.active || state !== s) {
        await s.deps.unsubscribe(id).catch(() => undefined)
        return
      }
      const registered = { id, triggerKeys: wanted.triggerKeys, bots: wanted.bots }
      s.backendSubs.set(key, registered)
      s.subscriptionsById.set(id, registered)
      log.info?.("desktop-event-trigger: backend subscription active", {
        id,
        filter: wanted.filter,
      })
    } catch (err) {
      log.warn?.("desktop-event-trigger: subscribe failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (desired.size === 0 && s.uiaUnlisten) {
    s.uiaUnlisten()
    s.uiaUnlisten = null
  }
}

function queueReconcile(rows: WorkflowRow[]): void {
  const s = state
  if (!s) return
  s.lastRows = rows
  s.reconcileChain = s.reconcileChain
    .then(() => reconcileNow(s, rows))
    .catch((err) =>
      log.warn?.("desktop-event-trigger: reconcile failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    )
}

async function onUiaEvent(payload: DesktopUiaEvent): Promise<void> {
  const s = state
  if (!s || !s.active) return
  try {
    const [{ dispatchTrigger }, { findMatchingWorkflows }, { hasNoLeakingPii }] = await Promise.all(
      [import("./trigger-bridge"), import("./trigger-subscriptions"), import("@cognia/redact")]
    )
    const routed =
      payload.subscriptionId === undefined
        ? undefined
        : s.subscriptionsById.get(payload.subscriptionId)
    if (payload.subscriptionId !== undefined && !routed) return

    // PII red-line: element names carry user text (titles, form contents).
    const safeName = payload.name && hasNoLeakingPii(payload.name) ? payload.name : undefined
    const now = s.deps.now()

    // Bots get the events of the subscription kept for them, once each. A
    // backend that does not tag events with a subscription id gets the Bots'
    // kinds instead. Handed the ALREADY REDACTED name, never the raw one, so
    // this fan-out cannot become the place a window title leaks.
    const forBots = routed ? routed.bots : s.botKinds.includes(payload.kind as EventKind)
    if (forBots)
      void (async () => {
        const bots = await loadPort("bot-dispatch")
        await bots?.desktopEvent({
          type: `desktop.${payload.kind}`,
          sourceRecordId: `uia:${payload.kind}:${payload.at}:${++uiaSequence}`,
          payload: { kind: payload.kind, ...(safeName ? { name: safeName } : {}) },
          occurredAt: now,
        })
      })().catch(() => undefined)

    const matches = findMatchingWorkflows("trigger.desktop.event", {
      desktopEventKind: payload.kind,
    }).filter((match) => {
      if (routed) return routed.triggerKeys.has(triggerKey(match.workflowId, match.nodeId))
      // Untagged events have no subscription id to isolate opt-in listeners.
      return (
        payload.kind !== "text-selection-changed" ||
        (Array.isArray(match.params.kinds) && match.params.kinds.includes(payload.kind))
      )
    })
    if (matches.length === 0) return

    await Promise.all(
      matches.map(async (match) => {
        // Loop guard 1 — a run this trigger started is still executing.
        if (s.inflight.has(match.workflowId)) return
        // Loop guard 2 — per-workflow cooldown.
        const cooldown =
          typeof match.params.cooldownMs === "number"
            ? match.params.cooldownMs
            : DEFAULT_COOLDOWN_MS
        const last = s.lastFired.get(match.workflowId) ?? 0
        if (now - last < cooldown) return
        s.lastFired.set(match.workflowId, now)
        s.inflight.add(match.workflowId)
        try {
          await dispatchTrigger({
            workflowId: match.workflowId,
            kind: "trigger.desktop.event",
            triggerId: match.nodeId,
            payload: {
              kind: payload.kind,
              ...(safeName ? { name: safeName } : {}),
              ...(payload.controlType ? { controlType: payload.controlType } : {}),
              ...(payload.processId !== undefined ? { processId: payload.processId } : {}),
              ...(payload.property ? { property: payload.property } : {}),
              ...(payload.structureChangeType
                ? { structureChangeType: payload.structureChangeType }
                : {}),
              ...(payload.runtimeId ? { runtimeId: payload.runtimeId } : {}),
              at: payload.at,
            },
            originAt: now,
          })
        } catch {
          // Per-match isolation — one bad workflow can't block the others.
        } finally {
          s.inflight.delete(match.workflowId)
        }
      })
    )
  } catch {
    // Workflow runtime unavailable — best-effort.
  }
}

/**
 * Open the liveQuery + (lazily) the backend subscription. Idempotent —
 * calling twice disposes the previous runner first.
 */
export function initDesktopEventTrigger(deps: DesktopEventTriggerDeps = {}): void {
  if (typeof window === "undefined") return
  disposeDesktopEventTrigger()
  const s: RunnerState = {
    backendSubs: new Map(),
    subscriptionsById: new Map(),
    reconcileChain: Promise.resolve(),
    botKinds: [],
    lastRows: [],
    lastFired: new Map(),
    inflight: new Set(),
    active: true,
    deps: {
      subscribe: deps.subscribe ?? defaultSubscribe,
      unsubscribe: deps.unsubscribe ?? defaultUnsubscribe,
      listen: deps.listen ?? defaultListen,
      now: deps.now ?? Date.now,
    },
  }
  state = s
  // The Bots' kinds join the reconcile as they change. With no `bot-dispatch`
  // provider there are no Bots and only the workflows subscribe.
  void loadPort("bot-dispatch")
    .then((bots) => {
      if (!bots || !s.active || state !== s) return
      s.stopBotWatch = bots.watchDesktopEventTypes((types) => {
        if (!s.active || state !== s) return
        s.botKinds = botEventKinds(types)
        queueReconcile(s.lastRows)
      })
    })
    .catch((err) =>
      log.warn?.("desktop-event-trigger: bot watch failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    )
  try {
    // Deterministic initial reconcile (liveQuery's first emission is
    // scheduler-dependent); reconcile is idempotent, so the liveQuery's own
    // initial emission is a harmless no-op afterwards.
    void getDb()
      .workflows.toArray()
      .then((rows) => queueReconcile(rows))
      .catch(() => undefined)
    // `Dexie.liveQuery`, not a named `liveQuery` import. Dexie's CJS build (what
    // Jest resolves) defines `liveQuery` as a NON-ENUMERABLE property of
    // `module.exports` and sets no `__esModule` marker. Importing the `Dexie`
    // default alongside it, as this module now does, routes the module through
    // SWC's `_interop_require_wildcard`, which copies enumerable keys only, so a
    // named `liveQuery` binding would silently be `undefined`. The static is the
    // same function (`Dexie.liveQuery === liveQuery` under real ESM) and is
    // correct through either path.
    const observable = Dexie.liveQuery(() => getDb().workflows.toArray())
    s.workflowsSub = observable.subscribe({
      next: (rows) => {
        queueReconcile(rows)
      },
      error: (err) => {
        log.warn?.("desktop-event-trigger: liveQuery error", {
          error: err instanceof Error ? err.message : String(err),
        })
      },
    })
  } catch (err) {
    log.warn?.("desktop-event-trigger: subscribe failed", {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Tear the runner down (unlisten + release the backend subscription). */
export function disposeDesktopEventTrigger(): void {
  const s = state
  if (!s) return
  s.active = false
  state = null
  try {
    s.workflowsSub?.unsubscribe()
  } catch {
    // best-effort
  }
  s.stopBotWatch?.()
  s.stopBotWatch = undefined
  s.uiaUnlisten?.()
  s.uiaUnlisten = null
  for (const subscription of s.backendSubs.values()) {
    void s.deps.unsubscribe(subscription.id).catch(() => undefined)
  }
  s.backendSubs.clear()
  s.subscriptionsById.clear()
}

/** Test-only — drive one event through the runner without a Tauri bridge. */
export async function _injectUiaEventForTest(payload: {
  subscriptionId?: number
  kind: string
  name?: string
  controlType?: string
  processId?: number
  property?: string
  structureChangeType?: string
  runtimeId?: number[]
  at: number
}): Promise<void> {
  await onUiaEvent(payload)
}
