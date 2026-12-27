/**
 * `trigger.memory.written` runner (ADR-0069).
 *
 * Subscribes `lib/memory/memory-event-bus.ts`, published by `createMemory`
 * after the row lands. That is the complete chokepoint for a new memory:
 * every surface (the `action.memory.store` node, `ctx.memory.store`, the MCP
 * tool, the companion RPC, turn extraction, project mining) funnels through
 * it, and the consolidator's `ADD` op reaches it through the same extraction
 * writer it uses as its `persist` dependency.
 *
 * A memory a workflow's run wrote never starts that workflow again. The write
 * carries its origin when the `action.memory.store` node made it; a memory an
 * agent step captured is traced back to the run from its session.
 *
 * The payload never carries `text`. See the bus module for why.
 */

import { loggers } from "@cognia/logging"
import type { MemoryWrittenEvent } from "@/lib/memory/memory-event-bus"
import { workflowBehind } from "./event-cause"
import {
  createFanOutState,
  disposeFanOut,
  fanOutTrigger,
  type TriggerFanOutState,
} from "./trigger-fan-out"

const log = loggers.scheduler

let state: TriggerFanOutState | null = null

async function onMemoryWritten(event: MemoryWrittenEvent): Promise<void> {
  const s = state
  if (!s || !s.active) return
  try {
    const { hasTriggerListener } = await import("./trigger-subscriptions")
    if (!hasTriggerListener("trigger.memory.written")) return
    const origin = event.origin ?? (await workflowBehind({ sessionId: event.sourceSessionId }))
    await fanOutTrigger({
      state: s,
      kind: "trigger.memory.written",
      eventId: event.memoryId,
      match: {
        memoryType: event.type,
        memoryScope: event.scope,
        memoryProvenance: event.provenance,
        importance: event.importance,
        memoryKey: event.key,
        characterId: event.characterId,
        projectId: event.projectId,
        agentId: event.agentId,
      },
      payload: {
        memoryId: event.memoryId,
        type: event.type,
        scope: event.scope,
        provenance: event.provenance,
        importance: event.importance,
        sourceChannel: event.sourceChannel,
        characterId: event.characterId,
        projectId: event.projectId,
        agentId: event.agentId,
        key: event.key,
        at: event.at,
      },
      ...(origin?.workflowId ? { causedBy: new Set([origin.workflowId]) } : {}),
      chainDepth: origin?.chainDepth ?? 0,
    })
  } catch (error) {
    log.warn("memory-written-trigger: dispatch failed", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function initMemoryWrittenTrigger(deps: { now?: () => number } = {}): void {
  if (typeof window === "undefined") return
  disposeMemoryWrittenTrigger()
  const s = createFanOutState(deps.now ?? Date.now)
  state = s
  void import("@/lib/memory/memory-event-bus")
    .then(({ onMemoryWritten: subscribe }) => {
      if (!state || state !== s || !s.active) return
      s.unsubscribe = subscribe((event) => void onMemoryWritten(event))
    })
    .catch((error) => {
      log.warn("memory-written-trigger: subscribe failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
}

export function disposeMemoryWrittenTrigger(): void {
  disposeFanOut(state)
  state = null
}

/** Test-only: drive one event through the runner without the live bus. */
export async function _injectMemoryWrittenForTest(event: MemoryWrittenEvent): Promise<void> {
  await onMemoryWritten(event)
}
