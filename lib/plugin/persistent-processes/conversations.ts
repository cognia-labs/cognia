/**
 * Which instance of a process a conversation used last, and whether its user has
 * seen how it stands. Kept in this window only.
 *
 * A panel shows this instance when a workspace has several, and marks its tab
 * when an agent starts one, instead of coming to the front.
 */

import { create } from "zustand"

import { isLiveProcessState, type PersistentProcessRecord } from "./client"
import { onProcessRecord, usePersistentProcessStore } from "./store"

interface ProcessUse {
  instanceId: string
  /** {@link standing} of the instance when the panel was last in sight. */
  seen?: string
}

interface UseState {
  uses: Record<string, ProcessUse>
}

export const useProcessUseStore = create<UseState>(() => ({ uses: {} }))

function keyOf(sessionId: string, pluginId: string, declarationId: string): string {
  return JSON.stringify([sessionId, pluginId, declarationId])
}

/** Changes with a start and with an end, not with every step in between. */
function standing(record: PersistentProcessRecord): string {
  return `${record.jobId ?? ""}/${isLiveProcessState(record.state)}`
}

export function noteProcessUse(sessionId: string, record: PersistentProcessRecord): void {
  const key = keyOf(sessionId, record.ownerId, record.declarationId)
  useProcessUseStore.setState(({ uses }) =>
    uses[key]?.instanceId === record.instanceId
      ? { uses }
      : { uses: { ...uses, [key]: { instanceId: record.instanceId } } }
  )
}

/** The panel shows the instance now. */
export function markProcessSeen(sessionId: string, record: PersistentProcessRecord): void {
  const key = keyOf(sessionId, record.ownerId, record.declarationId)
  const seen = standing(record)
  useProcessUseStore.setState(({ uses }) =>
    uses[key]?.instanceId === record.instanceId && uses[key].seen === seen
      ? { uses }
      : { uses: { ...uses, [key]: { instanceId: record.instanceId, seen } } }
  )
}

export function usedProcess(
  uses: UseState["uses"],
  sessionId: string,
  pluginId: string,
  declarationId: string
): string | undefined {
  return uses[keyOf(sessionId, pluginId, declarationId)]?.instanceId
}

/** 1 when the conversation's instance started or ended unseen. */
export function processBadge(sessionId: string, pluginId: string, declarationId: string): number {
  const use = useProcessUseStore.getState().uses[keyOf(sessionId, pluginId, declarationId)]
  const record = use && usePersistentProcessStore.getState().records[use.instanceId]
  return record && standing(record) !== use.seen ? 1 : 0
}

/** Called when a badge may have changed. Returns the unsubscribe. */
export function onProcessBadgeChange(listener: () => void): () => void {
  const last = new Map<string, string>()
  const unsubscribeRecords = onProcessRecord((record) => {
    const now = standing(record)
    if (last.get(record.instanceId) === now) return
    last.set(record.instanceId, now)
    listener()
  })
  const unsubscribeUses = useProcessUseStore.subscribe((state, before) => {
    if (state.uses !== before.uses) listener()
  })
  return () => {
    unsubscribeRecords()
    unsubscribeUses()
  }
}

export function clearProcessUses(): void {
  useProcessUseStore.setState({ uses: {} })
}
