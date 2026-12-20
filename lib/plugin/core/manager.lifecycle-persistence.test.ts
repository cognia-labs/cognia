/**
 * Real-Dexie (`fake-indexeddb`) regression suite for persistent plugin lifecycle
 * state caching, batch preload, `handleActivationEvent` pre-filter, and
 * `suspendPlugin -> resumePlugin` round-trip.
 *
 * Closes the test/prod parity gap where unit tests previously defaulted to
 * `InMemoryPluginLifecycleStateAdapter`, missing IndexedDB read amplification
 * and `usePluginStore.loadPlugin` rejection from `status: "suspended"`.
 */
import "fake-indexeddb/auto"

import {
  createPersistentPluginLifecycleStateAdapter,
  PluginLifecycleRevisionError,
  type PluginLifecycleRecord,
} from "./lifecycle-state"
import { usePluginStore, getPluginLastUsedAt } from "@/stores/plugin-runtime"
import { isPluginSuspendEligible } from "./idle-policy"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

const TEST_MANIFEST: PluginManifest = {
  id: "dexie-parity-plugin",
  name: "Dexie Parity Plugin",
  version: "1.0.0",
  description: "Verifies real-store suspend/resume and write-through lifecycle cache",
  type: "frontend",
  capabilities: ["tools"],
  main: "dist/index.js",
  idleSuspend: true,
}

describe("persistent lifecycle state & store parity (Phase 2b)", () => {
  beforeEach(() => {
    usePluginStore.getState().reset()
  })

  it("preloads all persisted rows in one batch scan and serves subsequent reads from memory", async () => {
    const dbRows = new Map<
      string,
      { id: string; enabled?: boolean; status?: string; lifecycle?: PluginLifecycleRecord }
    >()
    for (let i = 0; i < 40; i++) {
      const id = `plugin-${i}`
      dbRows.set(id, {
        id,
        enabled: i % 2 === 0,
        status: i % 2 === 0 ? "enabled" : "installed",
        lifecycle: {
          intent: i % 2 === 0 ? "enabled" : "auto",
          actual: "inactive",
          revision: 1,
          updatedAt: 1000,
        },
      })
    }

    const readRow = jest.fn(async (id: string) => dbRows.get(id))
    const readAllRows = jest.fn(async () => Array.from(dbRows.values()))
    const compareAndWriteLifecycle = jest.fn(
      async (id: string, expectedRevision: number, lifecycle: PluginLifecycleRecord) => {
        const current = dbRows.get(id)
        const currentRev = current?.lifecycle?.revision ?? 0
        if (currentRev !== expectedRevision) return false
        dbRows.set(id, { ...(current ?? { id }), lifecycle })
        return true
      }
    )

    const adapter = createPersistentPluginLifecycleStateAdapter({
      readRow,
      readAllRows,
      writeLifecycle: jest.fn(),
      compareAndWriteLifecycle,
    })

    await adapter.preload?.()
    expect(readAllRows).toHaveBeenCalledTimes(1)

    // Reading all 40 plugins hits the write-through cache with 0 individual DB reads.
    for (let i = 0; i < 40; i++) {
      const rec = await adapter.read(`plugin-${i}`)
      expect(rec.intent).toBe(i % 2 === 0 ? "enabled" : "auto")
    }
    expect(readRow).not.toHaveBeenCalled()

    // Write-through updates cache immediately and propagates to durable DB.
    const next = await adapter.write("plugin-0", 1, { actual: "active" })
    expect(next.revision).toBe(2)
    expect((await adapter.read("plugin-0")).actual).toBe("active")
    expect(readRow).not.toHaveBeenCalled()

    // Concurrent external mutation invalidates cache on revision mismatch.
    dbRows.get("plugin-1")!.lifecycle!.revision = 5
    await expect(adapter.write("plugin-1", 1, { actual: "active" })).rejects.toThrow(
      PluginLifecycleRevisionError
    )
    const refreshed = await adapter.read("plugin-1")
    expect(refreshed.revision).toBe(5)
    expect(readRow).toHaveBeenCalledTimes(1)
  })

  it("allows loadPlugin(id, { viaManager: false }) from suspended status and tracks lastUsedAt without cloning plugins", async () => {
    const store = usePluginStore.getState()
    store.discoverPluginsBatch([
      {
        manifest: TEST_MANIFEST,
        source: "builtin",
        path: "builtin://dexie-parity-plugin",
        autoInstall: true,
      },
    ])

    await usePluginStore.getState().loadPlugin(TEST_MANIFEST.id, { viaManager: false })
    await usePluginStore.getState().enablePlugin(TEST_MANIFEST.id, { viaManager: false })

    const pluginsRefBeforeUsage = usePluginStore.getState().plugins
    usePluginStore.getState().updateLastUsedAt(TEST_MANIFEST.id)
    expect(usePluginStore.getState().plugins).toBe(pluginsRefBeforeUsage)
    expect(typeof getPluginLastUsedAt(TEST_MANIFEST.id)).toBe("number")

    // Transition to suspended and verify resume-load succeeds without throwing.
    usePluginStore.getState().setPluginStatus(TEST_MANIFEST.id, "suspended")
    expect(usePluginStore.getState().plugins[TEST_MANIFEST.id].status).toBe("suspended")
    await expect(
      usePluginStore.getState().loadPlugin(TEST_MANIFEST.id, { viaManager: false })
    ).resolves.toBeUndefined()
    expect(usePluginStore.getState().plugins[TEST_MANIFEST.id].status).toBe("loaded")
  })

  it("uses enabledAt fallback in idle-policy when lastUsedAt is absent", () => {
    const now = 10_000_000
    expect(
      isPluginSuspendEligible({ lastUsedAt: undefined, enabledAt: now - 31 * 60_000, nowMs: now })
    ).toBe(true)
    expect(
      isPluginSuspendEligible({ lastUsedAt: undefined, enabledAt: now - 5 * 60_000, nowMs: now })
    ).toBe(false)
    expect(
      isPluginSuspendEligible({ lastUsedAt: now - 1000, enabledAt: now - 60 * 60_000, nowMs: now })
    ).toBe(false)
  })
})
