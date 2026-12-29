jest.mock("./environment-outcome-message", () => ({
  outcomeMessage: async () => "Approve this project's environment first.",
}))
jest.mock("@/lib/tauri", () => ({ ...jest.requireActual("@/lib/tauri"), isTauri: jest.fn() }))
jest.mock("./run-environment", () => {
  const real = jest.requireActual("./run-environment")
  return {
    ...real,
    defaultRunEnvironmentSources: jest.fn(real.defaultRunEnvironmentSources),
    placeAgentRun: jest.fn(real.placeAgentRun),
  }
})

import { isTauri } from "@/lib/tauri"
import type { SandboxPlacementOutcome } from "./environment-placement"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useProjectStore } from "@/stores/project/project-store"

import {
  defaultHostAgentPlacementSources,
  withHostRoots,
  ensureHostAgentPlacement,
  placeDispatchedAgent,
  placeHostAgentRun,
  type HostAgentPlacementSources,
} from "./host-agent-placement"
import {
  defaultRunEnvironmentSources,
  placeAgentRun,
  type RunEnvironmentSources,
} from "./run-environment"
import {
  __resetSpawnPlacementsForTests,
  registerSpawnPlacement,
  withSpawnPlacement,
} from "./spawn-placement-registry"

/** A spawn of `agentId` that went out with `placement` attached. */
function spawnedIn(agentId: string, placement: never): void {
  registerSpawnPlacement(agentId, placement)
  withSpawnPlacement({ config: { id: agentId } })
}

const placement = { kind: "container", spec: { specDigest: "sha256:abc" } } as never
const placed: SandboxPlacementOutcome = { kind: "placed", placement, notices: [] }

const PROJECTS = [
  {
    id: "repo",
    roots: [{ id: "r1", path: "/workspaces/repo", isPrimary: true }],
    defaultEnvironmentId: "env-default",
  },
  {
    id: "nested",
    roots: [{ id: "r2", path: "/workspaces/repo/packages/app", isPrimary: true }],
  },
] as never

function sources(overrides: Partial<HostAgentPlacementSources> = {}) {
  const base = {
    selection: jest.fn(async () => ({ runtime: undefined, policy: undefined })),
    host: async () => ({ alwaysOn: true, multiTenant: false }),
  } as unknown as RunEnvironmentSources
  const place = jest.fn(
    async (
      _request: Parameters<HostAgentPlacementSources["place"]>[0],
      _sources: RunEnvironmentSources
    ) => placed
  )
  const runOnHost = jest.fn(async () => undefined)
  const all: HostAgentPlacementSources = {
    isHost: () => true,
    project: async (id) => (PROJECTS as { id: string }[]).find((p) => p.id === id) as never,
    projects: async () => PROJECTS,
    runEnvironment: async () => base,
    place,
    runOnHost,
    ...overrides,
  }
  return { all, place, runOnHost }
}

describe("placeHostAgentRun", () => {
  it("does nothing off an always-on host", async () => {
    const { all, place, runOnHost } = sources({ isHost: () => false })
    await expect(placeHostAgentRun({ agentId: "a", projectId: "repo" }, all)).resolves.toEqual({
      kind: "not-a-host",
    })
    expect(place).not.toHaveBeenCalled()
    expect(runOnHost).not.toHaveBeenCalled()
  })

  it("places a run in its project's environment, with the sources every entry uses", async () => {
    const { all, place } = sources()
    await expect(
      placeHostAgentRun({ agentId: "a", projectId: "repo", cwd: "/workspaces/repo" }, all)
    ).resolves.toEqual({ kind: "resolved", outcome: placed })
    const [request, runEnvironment] = place.mock.calls[0]
    expect(request).toEqual({
      agentId: "a",
      projectId: "repo",
      project: PROJECTS[0],
      executionRoot: "/workspaces/repo",
      surface: "unattended",
    })
    expect(runEnvironment).toBe(await all.runEnvironment())
  })

  it("asks for one project when the run names it, and for all of them only to place a folder", async () => {
    const projects = jest.fn(async () => PROJECTS)
    const { all } = sources({ projects })
    await placeHostAgentRun({ agentId: "a", projectId: "repo", cwd: "/workspaces/repo" }, all)
    // A project this Host does not hold stays the one the run named.
    await placeHostAgentRun({ agentId: "a", projectId: "gone", cwd: "/workspaces/repo" }, all)
    expect(projects).not.toHaveBeenCalled()
    await placeHostAgentRun({ agentId: "a", cwd: "/workspaces/repo" }, all)
    expect(projects).toHaveBeenCalledTimes(1)
  })

  it("finds the project by the closest root holding the working directory", async () => {
    const { all, place } = sources()
    await placeHostAgentRun({ agentId: "a", cwd: "/workspaces/repo/packages/app/src" }, all)
    expect(place.mock.calls[0][0]).toMatchObject({ projectId: "nested" })
    await placeHostAgentRun({ agentId: "b", cwd: "/workspaces/repo/docs" }, all)
    expect(place.mock.calls[1][0]).toMatchObject({ projectId: "repo" })
    // A lease's working copy is found by the checkout it was taken from.
    await placeHostAgentRun(
      { agentId: "c", cwd: "/workspaces/.exec/run-1", projectPath: "/workspaces/repo" },
      all
    )
    expect(place.mock.calls[2][0]).toMatchObject({
      projectId: "repo",
      executionRoot: "/workspaces/.exec/run-1",
    })
  })

  it("runs a project-less run as a process of the Host, unless an organization shares it", async () => {
    const none = sources()
    await expect(
      placeHostAgentRun({ agentId: "a", cwd: "/somewhere/else" }, none.all)
    ).resolves.toEqual({ kind: "resolved", outcome: { kind: "off" } })
    expect(none.runOnHost).toHaveBeenCalledWith("a", "/somewhere/else")
    expect(none.place).not.toHaveBeenCalled()

    // ADR-0272 §4.2.
    const shared = sources({
      runEnvironment: async () =>
        ({ host: async () => ({ alwaysOn: true, multiTenant: true }) }) as never,
    })
    await expect(placeHostAgentRun({ agentId: "a" }, shared.all)).resolves.toEqual({
      kind: "resolved",
      outcome: { kind: "refused", code: "org_host_process_forbidden", notices: [] },
    })
    expect(shared.runOnHost).not.toHaveBeenCalled()
  })
})

describe("ensureHostAgentPlacement", () => {
  afterEach(() => __resetSpawnPlacementsForTests())

  const manager = (status?: string) => ({
    getAgent: jest.fn(() => (status ? { connectionStatus: status } : undefined)),
    reconnect: jest.fn(async () => undefined),
  })

  it("refuses the run before anything starts when its environment is refused", async () => {
    const { all } = sources({
      place: async () => ({
        kind: "refused",
        code: "environment_approval_pending",
        notices: [],
      }),
    })
    const m = manager("connected")
    await expect(
      ensureHostAgentPlacement({ agentId: "a", projectId: "repo" }, m, all)
    ).rejects.toMatchObject({
      name: "RunEnvironmentRefusedError",
      code: "environment_approval_pending",
      message: "Approve this project's environment first.",
    })
    expect(m.reconnect).not.toHaveBeenCalled()
  })

  it("restarts a connected agent that runs somewhere else, and only that", async () => {
    // Running on the host (no spawn record), now placed in a container.
    const m = manager("connected")
    await ensureHostAgentPlacement({ agentId: "a", projectId: "repo" }, m, sources().all)
    expect(m.reconnect).toHaveBeenCalledWith("a")

    // Not connected yet: the next connect picks the placement up by itself.
    const idle = manager("disconnected")
    await ensureHostAgentPlacement({ agentId: "b", projectId: "repo" }, idle, sources().all)
    expect(idle.reconnect).not.toHaveBeenCalled()

    // Already running in exactly that placement.
    spawnedIn("c", placement)
    const same = manager("connected")
    await ensureHostAgentPlacement({ agentId: "c", projectId: "repo" }, same, sources().all)
    expect(same.reconnect).not.toHaveBeenCalled()
  })

  it("brings a containerized agent back to the host when its run belongs there", async () => {
    spawnedIn("a", placement)
    const m = manager("connected")
    await ensureHostAgentPlacement({ agentId: "a", cwd: "/no/project" }, m, sources().all)
    expect(m.reconnect).toHaveBeenCalledWith("a")
  })

  it("is a no-op off an always-on host", async () => {
    const m = manager("connected")
    await expect(
      ensureHostAgentPlacement({ agentId: "a" }, m, sources({ isHost: () => false }).all)
    ).resolves.toEqual({ kind: "not-a-host" })
    expect(m.reconnect).not.toHaveBeenCalled()
  })
})

describe("placeDispatchedAgent", () => {
  const globals = globalThis as Record<string, unknown>
  afterEach(() => {
    delete globals.__COGNIA_HEADLESS__
    jest.mocked(isTauri).mockReset()
    jest
      .mocked(defaultRunEnvironmentSources)
      .mockReset()
      .mockImplementation(jest.requireActual("./run-environment").defaultRunEnvironmentSources)
    jest
      .mocked(placeAgentRun)
      .mockReset()
      .mockImplementation(jest.requireActual("./run-environment").placeAgentRun)
    __resetSpawnPlacementsForTests()
  })

  function desktop(selection: RunEnvironmentSources["selection"]) {
    jest.mocked(isTauri).mockReturnValue(true)
    jest.mocked(defaultRunEnvironmentSources).mockReturnValue({
      selection,
      host: async () => ({ alwaysOn: false, multiTenant: false }),
    } as Partial<RunEnvironmentSources> as RunEnvironmentSources)
    return { getAgent: jest.fn(), reconnect: jest.fn() }
  }

  it("propagates a desktop project's refusal and failed placement lookup", async () => {
    const manager = desktop(async () => ({ runtime: undefined, policy: undefined }))
    jest
      .mocked(placeAgentRun)
      .mockResolvedValueOnce({ kind: "refused", code: "environment_approval_pending", notices: [] })
      .mockRejectedValueOnce(new Error("catalog unavailable"))
    const dispatch = () => placeDispatchedAgent("a", "/repo", manager, { projectId: "repo" })
    await expect(dispatch()).rejects.toMatchObject({ code: "environment_approval_pending" })
    await expect(dispatch()).rejects.toThrow("catalog unavailable")
    expect(manager.getAgent).not.toHaveBeenCalled()
  })

  it("leaves an unconfigured desktop project local and surfaces reconnect failures", async () => {
    const manager = desktop(async () => ({ runtime: undefined, policy: undefined }))
    spawnedIn("a", placement)
    manager.getAgent.mockReturnValue({ connectionStatus: "connected" })
    manager.reconnect.mockRejectedValueOnce(new Error("disconnect failed"))
    await expect(
      placeDispatchedAgent("a", "/repo", manager, { projectId: "repo" })
    ).rejects.toThrow("disconnect failed")
    const [request, run] = jest.mocked(placeAgentRun).mock.calls[0]
    await expect(run!.selection(request.projectId, request.environment)).resolves.toMatchObject({
      runtime: undefined,
    })
  })

  it("returns without touching anything off an always-on host", async () => {
    const m = { getAgent: jest.fn(), reconnect: jest.fn() }
    await placeDispatchedAgent("a", "/workspaces/repo", m)
    expect(m.getAgent).not.toHaveBeenCalled()
  })

  it("on an always-on host brings an agent with no project back from a container", async () => {
    globals.__COGNIA_HEADLESS__ = true
    spawnedIn("a", placement)
    const m = {
      getAgent: jest.fn(() => ({ connectionStatus: "connected" })),
      reconnect: jest.fn(async () => undefined),
    }
    // No project holds this directory (the project store is empty here).
    await placeDispatchedAgent("a", "/tmp/elsewhere", m)
    expect(m.reconnect).toHaveBeenCalledWith("a")
  })
})

describe("withHostRoots (ADR-0224 A11, A11b)", () => {
  const project = {
    id: "project-app",
    roots: [{ id: "r1", path: "/Users/me/app", isPrimary: true }],
  }

  it("adds a workspace's clone and handed-over checkouts as roots, once each", () => {
    const [withRoots] = withHostRoots([project], () => [
      "/srv/sources/app",
      "/srv/executions/handoffs/one",
      "/srv/sources/app",
      "/Users/me/app",
    ])
    expect(withRoots?.roots.map((root) => root.path)).toEqual([
      "/Users/me/app",
      "/srv/sources/app",
      "/srv/executions/handoffs/one",
    ])
    expect(withRoots?.roots.slice(1).every((root) => !root.isPrimary)).toBe(true)
  })

  it("leaves a workspace with nothing extra untouched", () => {
    const [same] = withHostRoots([project], () => [])
    expect(same).toBe(project)
  })

  it("places a run in a handed-over checkout by its workspace, not on the host", async () => {
    const place = jest.fn(async () => ({ kind: "placed" }) as never)
    const runOnHost = jest.fn(async () => {})
    const outcome = await placeHostAgentRun(
      { agentId: "agent-1", cwd: "/srv/executions/handoffs/one/apps/web" },
      {
        isHost: () => true,
        project: async () => undefined,
        projects: async () => withHostRoots([project], () => ["/srv/executions/handoffs/one"]),
        runEnvironment: async () => ({ selection: async () => ({}) }) as never,
        place,
        runOnHost,
      }
    )
    expect(outcome.kind).toBe("resolved")
    expect(place).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-app" }),
      expect.anything()
    )
    expect(runOnHost).not.toHaveBeenCalled()
  })
})

describe("defaultHostAgentPlacementSources", () => {
  const fixture = createDbTestFixture()
  const initial = useProjectStore.getState()
  beforeAll(fixture.initialize)
  afterAll(async () => {
    useProjectStore.setState(initial, true)
    await fixture.dispose()
  })

  it("knows the stored workspaces on a Host where nothing has loaded them", async () => {
    await getDb().projects.put({
      id: "stored",
      name: "Stored",
      roots: [{ id: "r", path: "/srv/stored", isPrimary: true }],
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastAccessedAt: new Date(0),
    } as never)
    useProjectStore.setState({ projects: [], loaded: false })
    const projects = await defaultHostAgentPlacementSources().projects()
    expect(projects.map((project) => project.id)).toContain("stored")
  })

  it("reads the sessions of the named project only, and every project's for a folder", async () => {
    const stored = (id: string) => ({
      id,
      name: id,
      roots: [{ id: "r", path: `/srv/${id}`, isPrimary: true }],
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastAccessedAt: new Date(0),
    })
    const session = (id: string, projectId: string, handedOver = false) => ({
      id,
      projectId,
      title: id,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...(handedOver && { handoffSource: "thread-handoff", workingDir: `/srv/handoffs/${id}` }),
    })
    await getDb().projects.bulkPut([stored("named"), stored("busy")] as never)
    await getDb().sessions.bulkPut([
      session("mine", "named", true),
      session("theirs", "busy", true),
      ...Array.from({ length: 200 }, (_, i) => session(`busy-${i}`, "busy")),
    ] as never)
    useProjectStore.setState({ projects: [], loaded: false })
    const steps = jest.spyOn(IDBCursor.prototype, "continue")
    const hosts = defaultHostAgentPlacementSources()
    await hosts.projects() // loads the store, which is not what is counted here
    steps.mockClear()

    const named = await hosts.project("named")
    expect(named?.roots.map((root) => root.path)).toEqual(["/srv/named", "/srv/handoffs/mine"])
    expect(steps.mock.calls.length).toBeLessThan(5)

    const all = await hosts.projects()
    expect(steps.mock.calls.length).toBeGreaterThan(200)
    expect(all.find(({ id }) => id === "busy")?.roots.map((root) => root.path)).toEqual([
      "/srv/busy",
      "/srv/handoffs/theirs",
    ])
    steps.mockRestore()
    await expect(hosts.project("nowhere")).resolves.toBeUndefined()
  })
})
