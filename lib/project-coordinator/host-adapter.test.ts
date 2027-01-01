import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import {
  __resetProjectCoordinatorHostAdapterForTesting,
  createDexieProjectAccessCache,
  createNoopProjectCoordinatorHostAdapter,
  getProjectCoordinatorHostAdapter,
  hasProjectCoordinatorHostAdapter,
  registerProjectCoordinatorHostAdapter,
} from "./host-adapter"

describe("project-coordinator host-adapter", () => {
  afterEach(() => {
    __resetProjectCoordinatorHostAdapterForTesting()
  })

  it("falls back cleanly to a safe no-op adapter when unregistered", async () => {
    expect(hasProjectCoordinatorHostAdapter()).toBe(false)
    const adapter = getProjectCoordinatorHostAdapter()
    expect(adapter.submitMessage("s1", "hi")).toBeNull()
    expect(adapter.sendMessage("s1", "hi")).toBe(false)
    await expect(adapter.stopTurn("s1")).resolves.toBe(false)
    expect(adapter.statusOf("s1")).toBe("idle")
    expect(adapter.pendingApprovalsCount("s1")).toBe(0)
    expect(adapter.listProjects()).toEqual([])
    expect(adapter.listExternalRuntimes()).toEqual([])
    expect(adapter.defaultBuiltinEngine()).toBe("claude-agent-sdk")
    expect(() => adapter.updateCoordinator("missing", { enabled: true })).toThrow(/missing/)
  })

  it("registers and unregisters adapters safely without clobbering newer registrations", () => {
    const first = {
      ...createNoopProjectCoordinatorHostAdapter(),
      statusOf: () => "streaming" as const,
    }
    const second = {
      ...createNoopProjectCoordinatorHostAdapter(),
      statusOf: () => "awaiting_approval" as const,
    }
    const unregisterFirst = registerProjectCoordinatorHostAdapter(first)
    expect(hasProjectCoordinatorHostAdapter()).toBe(true)
    expect(getProjectCoordinatorHostAdapter().statusOf("s1")).toBe("streaming")

    const unregisterSecond = registerProjectCoordinatorHostAdapter(second)
    unregisterFirst()
    expect(getProjectCoordinatorHostAdapter().statusOf("s1")).toBe("awaiting_approval")

    unregisterSecond()
    expect(hasProjectCoordinatorHostAdapter()).toBe(false)
  })

  it("loads and persists coordinator patches through the Dexie project cache", async () => {
    // Renamed since the cache was read: the patch must not put the old name back.
    let stored = { id: "p1", name: "Renamed", coordinator: { enabled: true } } as Project
    const cache = createDexieProjectAccessCache({
      getAllProjects: async () => [
        { id: "p1", name: "Repo", coordinator: { enabled: true } } as Project,
      ],
      changeProject: async (_id, change) => (stored = change(stored)),
      now: () => 999,
    })

    await cache.refresh()
    expect(cache.listProjects()).toHaveLength(1)
    expect(cache.getProject("p1")?.name).toBe("Repo")

    const updated = cache.updateCoordinator("p1", { goal: "Ship v2" })
    expect(updated.coordinator).toEqual({ enabled: true, goal: "Ship v2" })
    expect(updated.updatedAt).toEqual(new Date(999))
    expect(stored).toMatchObject({
      name: "Renamed",
      coordinator: { enabled: true, goal: "Ship v2" },
    })
    expect(() => cache.updateCoordinator("unknown", { enabled: false })).toThrow(/unknown/)
  })
})
