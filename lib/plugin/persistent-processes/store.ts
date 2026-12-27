/**
 * The persistent processes of the active account, as the interface sees them.
 *
 * The Host is the source. Its events carry whole records and may arrive late, so
 * the higher `revision` of an instance wins. A removed instance raises no event:
 * `refreshPersistentProcesses` drops what the Host no longer lists.
 */

import { listen } from "@tauri-apps/api/event"
import { create } from "zustand"

import {
  isLiveProcessState,
  listNativePersistentProcesses,
  PERSISTENT_PROCESS_EVENT,
  persistentProcessesSupported,
  type PersistentProcessRecord,
} from "./client"

interface PersistentProcessState {
  records: Record<string, PersistentProcessRecord>
}

export const usePersistentProcessStore = create<PersistentProcessState>(() => ({ records: {} }))

type RecordListener = (record: PersistentProcessRecord) => void
const listeners = new Set<RecordListener>()

/** Counts teardowns, so that an answer for the last account is not shown to the next one. */
let epoch = 0
/** Instances that an event changed, with the number of the change. */
const touched = new Map<string, number>()
let changes = 0

/** Take over a record that the Host returned or reported. */
export function noteProcessRecord(record: PersistentProcessRecord): void {
  const known = usePersistentProcessStore.getState().records[record.instanceId]
  if (known && known.revision >= record.revision) return
  touched.set(record.instanceId, ++changes)
  usePersistentProcessStore.setState(({ records }) => ({
    records: { ...records, [record.instanceId]: record },
  }))
  for (const listener of [...listeners]) {
    try {
      listener(record)
    } catch (error) {
      console.warn("A persistent process listener failed", error)
    }
  }
}

/** Every change of every instance. Returns the unsubscribe. */
export function onProcessRecord(listener: RecordListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

let feed: Promise<void> | undefined

/** Follow the Host's events. Safe to call often. */
export function followPersistentProcesses(): Promise<void> {
  return (feed ??= (async () => {
    if (!(await persistentProcessesSupported())) return
    await listen<PersistentProcessRecord>(PERSISTENT_PROCESS_EVENT, ({ payload }) =>
      noteProcessRecord(payload)
    )
  })().catch((error: unknown) => {
    // The next caller tries again. Until then the lists still work.
    feed = undefined
    console.warn("Persistent process events are not available", error)
  }))
}

/** Replace what is shown with what the Host has, and keep following it. */
export async function refreshPersistentProcesses(): Promise<PersistentProcessRecord[]> {
  await followPersistentProcesses()
  if (!(await persistentProcessesSupported())) return []
  const asked = epoch
  const before = changes
  const listed = await listNativePersistentProcesses()
  if (asked !== epoch) return []
  usePersistentProcessStore.setState(({ records }) => {
    const next: Record<string, PersistentProcessRecord> = {}
    // A change that arrived while the Host answered may be newer than the list.
    for (const [id, record] of Object.entries(records)) {
      if ((touched.get(id) ?? 0) > before) next[id] = record
    }
    for (const record of listed) {
      const known = records[record.instanceId]
      next[record.instanceId] = known && known.revision > record.revision ? known : record
    }
    return { records: next }
  })
  return Object.values(usePersistentProcessStore.getState().records)
}

/** The account was locked or switched. The next one starts with nothing. */
export function clearPersistentProcesses(): void {
  epoch += 1
  touched.clear()
  usePersistentProcessStore.setState({ records: {} })
}

export function processRecordsOf(pluginId: string): PersistentProcessRecord[] {
  return Object.values(usePersistentProcessStore.getState().records).filter(
    (record) => record.ownerId === pluginId
  )
}

/** Whether a process of the plugin still runs, or is about to. */
export function hasLivePersistentProcess(pluginId: string): boolean {
  return processRecordsOf(pluginId).some((record) => isLiveProcessState(record.state))
}

export function __resetPersistentProcessStoreForTesting(): void {
  clearPersistentProcesses()
  listeners.clear()
  feed = undefined
  changes = 0
}
