// Unified Control Center attention → pet events. The attention store already
// combines chat approvals, team HITL gates, and external-agent permission/input
// waits, so the pet observes that one projection instead of subscribing to the
// same upstream stores again.
//
// Emits on zero/non-zero edges AND whenever the primary (front) actionable item
// changes (e.g., resolving A while B remains), so the bubble target never stays
// pinned to a resolved request (F34). Adding items behind the same primary item
// stays silent, avoiding duplicate reactions during bursts. Stale journal
// entries are excluded because their underlying waiter is gone.

import { getAttentionSnapshot, subscribeAttention } from "@/lib/attention/attention-store"
import type { AttentionItem } from "@/lib/attention/types"
import type { PetEmit } from "../pet-event-bus"

export interface AttentionSourceDeps {
  subscribe?: (listener: () => void) => () => void
  getSnapshot?: () => readonly AttentionItem[]
}

function buildAttentionTarget(primary: AttentionItem | undefined) {
  if (!primary) return undefined
  const sessionId = primary.sessionId ?? primary.fleetSession?.sessionId
  const fleetAgent = primary.fleetSession?.agent
  if (!sessionId && !primary.teamId && !primary.runId && !fleetAgent) return undefined
  return {
    source: primary.source,
    attentionId: primary.id,
    ...(sessionId ? { sessionId } : {}),
    ...(primary.teamId ? { teamId: primary.teamId } : {}),
    ...(primary.runId ? { runId: primary.runId } : {}),
    ...(fleetAgent ? { fleetAgent } : {}),
  }
}

function primaryKeyOf(primary: AttentionItem | undefined): string | null {
  if (!primary) return null
  const sessionId = primary.sessionId ?? primary.fleetSession?.sessionId ?? ""
  const fleetAgent = primary.fleetSession?.agent ?? ""
  return `${primary.id}|${primary.source}|${sessionId}|${primary.teamId ?? ""}|${primary.runId ?? ""}|${fleetAgent}`
}

export function createAttentionSource(
  deps: AttentionSourceDeps = {}
): (emit: PetEmit) => () => void {
  const subscribe = deps.subscribe ?? subscribeAttention
  const getSnapshot = deps.getSnapshot ?? getAttentionSnapshot

  return (emit) => {
    let initialized = false
    let active = false
    let primaryKey: string | null = null

    const sync = () => {
      const actionable = getSnapshot().filter((item) => !item.stale)
      const pendingCount = actionable.length
      const nextActive = pendingCount > 0
      const primary = actionable[0]
      const nextPrimaryKey = primaryKeyOf(primary)
      const attentionTarget = buildAttentionTarget(primary)

      if (!initialized) {
        initialized = true
        active = nextActive
        primaryKey = nextPrimaryKey
        if (active) {
          emit({
            source: "attention",
            kind: "waiting",
            xp: 0,
            meta: {
              pendingCount,
              ...(attentionTarget ? { attentionTarget } : {}),
            },
          })
        }
        return
      }

      if (nextActive === active) {
        // Still waiting, but the front actionable target changed (e.g. A was
        // resolved while B remains): republish `waiting` with the fresh target
        // so the bubble never navigates to a stale resolved request (F34).
        if (nextActive && nextPrimaryKey !== primaryKey) {
          primaryKey = nextPrimaryKey
          emit({
            source: "attention",
            kind: "waiting",
            xp: 0,
            meta: {
              pendingCount,
              ...(attentionTarget ? { attentionTarget } : {}),
            },
          })
        }
        return
      }
      active = nextActive
      primaryKey = nextPrimaryKey
      emit({
        source: "attention",
        kind: active ? "waiting" : "review",
        xp: 0,
        meta: {
          pendingCount,
          ...(active && attentionTarget ? { attentionTarget } : {}),
        },
      })
    }

    const dispose = subscribe(sync)
    // Injectable subscribers are not required to synchronously publish their
    // first snapshot, so always seed the current edge explicitly.
    sync()
    return dispose
  }
}

export const wireAttentionSource = createAttentionSource()
