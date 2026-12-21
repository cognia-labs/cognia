import type { ChatSession } from "@cognia/agent-config-types"
import { createNoopProjectCoordinatorHostAdapter } from "./host-adapter"
import { COORDINATOR_HOLDER_ID, createProjectCoordinatorHostController } from "./host-controller"

const thread = (id: string, extra: Partial<ChatSession> = {}): ChatSession =>
  ({
    id,
    projectId: "p1",
    title: `Thread ${id}`,
    createdAt: 1,
    updatedAt: 1,
    projectRole: "thread",
    projectThread: {
      coordinatorSessionId: "coord",
      brief: "b",
      proposedBy: "coordinator",
    },
    attachedChild: {
      parentSessionId: "coord",
      lifecycleOwnerSessionId: "coord",
      context: { mode: "none" },
      workspace: "independent",
      status: "completed",
      createdAt: 1,
    },
    ...extra,
  }) as ChatSession

describe("createProjectCoordinatorHostController", () => {
  it("reconciles coordinators once, manages holds, syncs PR watches, and flushes reports on dispose", async () => {
    const holds = new Map<string, Set<string>>()
    const adapter = {
      ...createNoopProjectCoordinatorHostAdapter(),
      holdSession: jest.fn((sid: string, holder: string) => {
        const set = holds.get(sid) ?? new Set<string>()
        set.add(holder)
        holds.set(sid, set)
      }),
      releaseSessionHold: jest.fn((sid: string, holder: string) => {
        holds.get(sid)?.delete(holder)
      }),
    }
    const prSync = jest.fn(async () => undefined)
    const prRestore = jest.fn(async () => undefined)
    const resumeThreads = jest.fn(async () => undefined)
    const flushReports = jest.fn(async () => undefined)
    const unsubWatcher = jest.fn()
    const watchTurns = jest.fn(() => unsubWatcher)

    const controller = createProjectCoordinatorHostController({
      adapter: () => adapter,
      prWatch: () => ({ sync: prSync, restore: prRestore }),
      watchTurns,
      resumeThreads,
      flushReports,
      setTimeoutFn: () => 1,
      clearTimeoutFn: jest.fn(),
      setIntervalFn: () => 2,
      clearIntervalFn: jest.fn(),
    })

    controller.start()
    expect(watchTurns).toHaveBeenCalledTimes(1)
    expect(prRestore).toHaveBeenCalledTimes(1)

    const t1 = thread("t1", {
      attachedChild: {
        parentSessionId: "coord",
        lifecycleOwnerSessionId: "coord",
        context: { mode: "none" },
        workspace: "independent",
        status: "running",
        createdAt: 1,
      },
    })
    controller.syncState({
      coordinatorIds: ["coord"],
      pausedCoordinators: new Set(),
      threadsByCoordinator: [["coord", [t1]]],
      statusOf: () => "streaming",
    })
    expect(resumeThreads).toHaveBeenCalledTimes(1)
    expect(holds.get("coord")?.has(COORDINATOR_HOLDER_ID)).toBe(true)
    expect(prSync).toHaveBeenLastCalledWith([t1])

    // Re-syncing while paused drops PR watch and does not re-run one-off reconciliation.
    controller.syncState({
      coordinatorIds: ["coord"],
      pausedCoordinators: new Set(["coord"]),
      threadsByCoordinator: [["coord", [thread("t1")]]],
      statusOf: () => "idle",
    })
    expect(resumeThreads).toHaveBeenCalledTimes(1)
    expect(holds.get("coord")?.has(COORDINATOR_HOLDER_ID)).toBe(false)
    expect(prSync).toHaveBeenLastCalledWith([])

    controller.dispose()
    expect(unsubWatcher).toHaveBeenCalledTimes(1)
    expect(flushReports).toHaveBeenCalledTimes(1)
    expect(prSync).toHaveBeenLastCalledWith([])
  })

  it("sweeps idle threads past the threshold without touching active ones", async () => {
    const adapter = {
      ...createNoopProjectCoordinatorHostAdapter(),
      statusOf: () => "idle" as const,
      pendingApprovalsCount: () => 0,
    }
    const resolved: string[] = []
    const controller = createProjectCoordinatorHostController({
      adapter: () => adapter,
      prWatch: () => ({ sync: async () => undefined, restore: async () => undefined }),
      watchTurns: () => () => undefined,
      resumeThreads: async () => undefined,
      resolveThread: async (id) => {
        resolved.push(id)
      },
      flushReports: async () => undefined,
      now: () => 10 * 24 * 60 * 60 * 1000,
      setTimeoutFn: () => 1,
      clearTimeoutFn: jest.fn(),
      setIntervalFn: () => 2,
      clearIntervalFn: jest.fn(),
    })

    controller.syncState({
      coordinatorIds: ["coord"],
      pausedCoordinators: new Set(),
      threadsByCoordinator: [
        [
          "coord",
          [
            thread("old-idle", { updatedAt: 1000 }),
            thread("fresh-idle", { updatedAt: 9 * 24 * 60 * 60 * 1000 }),
          ],
        ],
      ],
    })

    const count = await controller.runIdleSweep()
    expect(count).toBe(1)
    expect(resolved).toEqual(["old-idle"])
    controller.dispose()
  })
})
