/** `ctx.persistentProcesses` (ADR-0277). */

import type {
  PersistentProcessSnapshot,
  PluginPersistentProcessesAPI,
} from "@cognia/plugin-contract/types/plugin/index"
import { loadPort } from "@/lib/modules/ports"
import { pluginEgressContextResolver } from "@/lib/plugin/core/invocation-identity"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"

import {
  listNativePersistentProcesses,
  PersistentProcessError,
  persistentProcessesSupported,
  readPersistentProcessOutput,
  stopNativePersistentProcess,
  toPersistentProcessSnapshot,
  writePersistentProcessInput,
  type PersistentProcessRecord,
} from "./client"
import { previewUrlOf } from "./preview"
import { PERSISTENT_PROCESS_PERMISSION, startPersistentProcess, type ProcessPlugin } from "./start"
import { followPersistentProcesses, noteProcessRecord, onProcessRecord } from "./store"

/**
 * With the time that the question before a start may take, this stays below the
 * 120 seconds after which the call of a Python plugin is given up.
 */
export const DEFAULT_READY_WAIT_MS = 25_000
/** The longest start that a declaration can ask for. */
const MAX_READY_WAIT_MS = 300_000

export function createPersistentProcessesAPI(plugin: ProcessPlugin): PluginPersistentProcessesAPI {
  const egressContext = pluginEgressContextResolver(plugin.id)

  /** The plugin's own instances. Another plugin's is as good as missing. */
  const own = async (): Promise<PersistentProcessRecord[]> => {
    if (!(await persistentProcessesSupported())) return []
    return listNativePersistentProcesses(plugin.id)
  }
  const find = async (instanceId: string) =>
    (await own()).find((record) => record.instanceId === instanceId)

  /** Follow an instance until its start is over, or until `waitMs` ran out. */
  const startOver = async (
    instanceId: string,
    waitMs: number
  ): Promise<PersistentProcessRecord> => {
    await followPersistentProcesses()
    let resolve: (record?: PersistentProcessRecord) => void = () => undefined
    const changed = new Promise<PersistentProcessRecord | undefined>((done) => (resolve = done))
    // Before the look: a change in between must not go unnoticed.
    const unsubscribe = onProcessRecord((record) => {
      if (record.instanceId === instanceId && record.state !== "starting") resolve(record)
    })
    const timer = setTimeout(() => resolve(), waitMs)
    try {
      const now = await find(instanceId)
      if (!now) throw new PersistentProcessError(undefined, `"${instanceId}" does not exist`)
      if (now.state !== "starting") return now
      return (await changed) ?? (await find(instanceId)) ?? now
    } finally {
      clearTimeout(timer)
      unsubscribe()
    }
  }

  /**
   * The last write to each process. The Host works on calls side by side, so
   * their order is only kept by waiting for one after the other.
   */
  const writes = new Map<string, Promise<void>>()

  return {
    async start(id, options) {
      const source = egressContext()
      return toPersistentProcessSnapshot(await startPersistentProcess(plugin, id, options, source))
    },
    async waitUntilReady(instanceId, options) {
      const asked = options?.timeoutMs ?? DEFAULT_READY_WAIT_MS
      const waitMs = Number.isFinite(asked)
        ? Math.min(Math.max(0, asked), MAX_READY_WAIT_MS)
        : MAX_READY_WAIT_MS
      return toPersistentProcessSnapshot(await startOver(instanceId, waitMs))
    },
    async get(instanceId) {
      const record = await find(instanceId)
      return record ? toPersistentProcessSnapshot(record) : null
    },
    async list() {
      return (await own()).map(toPersistentProcessSnapshot)
    },
    async stop(instanceId) {
      const record = await stopNativePersistentProcess(instanceId, plugin.id)
      noteProcessRecord(record)
      getPermissionGuard().recordUsage(
        plugin.id,
        PERSISTENT_PROCESS_PERMISSION,
        `stop ${record.declarationId}`
      )
      return toPersistentProcessSnapshot(record)
    },
    readOutput: (instanceId, options) =>
      readPersistentProcessOutput(instanceId, options, plugin.id),
    write(instanceId, text, options) {
      const before = writes.get(instanceId)
      const send = () =>
        writePersistentProcessInput(plugin.id, instanceId, String(text), options?.end === true)
      // A write that failed is its own caller's business.
      const write = before ? before.then(send, send) : send()
      writes.set(instanceId, write)
      const done = () => {
        if (writes.get(instanceId) === write) writes.delete(instanceId)
      }
      write.then(done, done)
      return write
    },
    onChange(listener: (snapshot: PersistentProcessSnapshot) => void) {
      void followPersistentProcesses()
      return onProcessRecord((record) => {
        if (record.ownerId === plugin.id) listener(toPersistentProcessSnapshot(record))
      })
    },
    async openPreview(instanceId, options = {}) {
      const record = await find(instanceId)
      const url = record && previewUrlOf(plugin.manifest, record)
      if (!url) return null
      const tabs = await loadPort("plugin-page-tabs")
      if (!tabs) return null
      // Without a conversation: where it is shown already, else on screen.
      const chatSessionId =
        options.chatSessionId ??
        (await tabs.find(plugin.id, instanceId)).find((tab) => tab.url === url)?.chatSessionId
      return tabs.open(plugin.id, url, {
        subject: instanceId,
        ...(chatSessionId ? { chatSessionId } : {}),
      })
    },
    async getPreview(instanceId) {
      const tabs = await loadPort("plugin-page-tabs")
      return (await tabs?.find(plugin.id, instanceId))?.[0] ?? null
    },
    async closePreview(instanceId) {
      const tabs = await loadPort("plugin-page-tabs")
      if (!tabs) return false
      const open = await tabs.find(plugin.id, instanceId)
      const closed = await Promise.all(open.map(({ id }) => tabs.close(plugin.id, id)))
      return closed.includes(true)
    },
  }
}
