/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

import {
  loadAgentTeamDefinitions,
  writeAgentTeamDefinitions,
} from "@/lib/db/agent-team-definitions"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import {
  __resetAgentTeamDexieBridgeForTesting,
  flushAgentTeamDexieBridge,
  setAgentTeamBindingCandidateResolver,
  startAgentTeamDexieBridge,
  whenAgentTeamDexieBridgeHydrated,
  withAgentTeamDefinitionRestore,
  getAgentTeamDexieBridgeDiagnostics,
} from "./dexie-bridge"
import { useAgentTeamStore } from "./store"
import { applyBackupPackage } from "@/lib/data/apply-package"
import { agentTeamToRow } from "@/lib/db/agent-team-definitions"
import type { BackupPackageV3 } from "@/lib/data/types"
const mockDefinitionFault = {
  failLoad: false,
  failWrite: false,
  onWrite: undefined as (() => void) | undefined,
}
jest.mock("@/lib/db/agent-team-definitions", () => {
  const actual = jest.requireActual("@/lib/db/agent-team-definitions")
  return {
    ...actual,
    writeAgentTeamDefinitions: async (changes: Parameters<typeof writeAgentTeamDefinitions>[0]) => {
      if (mockDefinitionFault.failWrite) throw new Error("write unavailable")
      mockDefinitionFault.onWrite?.()
      return actual.writeAgentTeamDefinitions(changes)
    },
    loadAgentTeamDefinitions: async () => {
      if (mockDefinitionFault.failLoad) throw new Error("reload unavailable")
      return actual.loadAgentTeamDefinitions()
    },
  }
})

function team(id: string, over: Partial<AgentTeam> = {}): AgentTeam {
  return {
    id,
    projectId: "ws_1",
    name: id,
    description: "",
    task: "",
    status: "idle",
    config: {},
    leadId: `${id}_lead`,
    teammateIds: [],
    taskIds: [],
    messageIds: [],
    progress: 0,
    totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    createdAt: new Date(1_000),
    ...over,
  } as AgentTeam
}

/** The bridge coalesces a burst, so a test has to outlast the debounce. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 600))
}

async function emptyTables() {
  const stored = await loadAgentTeamDefinitions()
  await writeAgentTeamDefinitions({
    teams: [],
    teammates: [],
    tasks: [],
    deleteTeamIds: stored.teams.map((t) => t.id),
    deleteTeammateIds: stored.teammates.map((m) => m.id),
    deleteTaskIds: stored.tasks.map((t) => t.id),
  })
}

describe("agent-team dexie bridge", () => {
  let stop: () => void = () => {}

  beforeEach(async () => {
    __resetAgentTeamDexieBridgeForTesting()
    await emptyTables()
    useAgentTeamStore.setState({ teams: {}, teammates: {}, tasks: {} })
  })

  afterEach(() => {
    mockDefinitionFault.failWrite = false
    mockDefinitionFault.onWrite = undefined
    stop()
    __resetAgentTeamDexieBridgeForTesting()
  })

  it("commits both final task results when the Host closes inside the debounce window", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a") } })
    stop = startAgentTeamDexieBridge()
    await whenAgentTeamDexieBridgeHydrated()
    const store = useAgentTeamStore.getState()
    const tasks = ["Reader", "Verifier"].map((title) =>
      store.createTask({ teamId: "a", title, description: "Read", priority: "normal" })
    )
    store.setTaskStatus(tasks[0].id, "completed", "first")
    store.setTaskStatus(tasks[1].id, "in_progress")
    await flushAgentTeamDexieBridge()
    store.setTaskStatus(tasks[1].id, "completed", "last")
    await flushAgentTeamDexieBridge()
    stop()
    const saved = await loadAgentTeamDefinitions()
    expect(saved.tasks).toHaveLength(2)
    expect(saved.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Reader", status: "completed", result: "first" }),
        expect.objectContaining({ title: "Verifier", status: "completed", result: "last" }),
      ])
    )
  })

  it("drains a completion arriving during the shutdown write", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a") } })
    stop = startAgentTeamDexieBridge()
    await whenAgentTeamDexieBridgeHydrated()
    const store = useAgentTeamStore.getState()
    const task = store.createTask({
      teamId: "a",
      title: "Verifier",
      description: "Read",
      priority: "normal",
    })
    store.setTaskStatus(task.id, "in_progress")
    mockDefinitionFault.onWrite = () => {
      mockDefinitionFault.onWrite = undefined
      store.setTaskStatus(task.id, "completed", "late")
    }
    await flushAgentTeamDexieBridge()
    stop()
    expect((await loadAgentTeamDefinitions()).tasks).toEqual([
      expect.objectContaining({ id: task.id, status: "completed", result: "late" }),
    ])
  })

  it("reports a rejected final write and can retry the unsaved snapshot", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a") } })
    stop = startAgentTeamDexieBridge()
    await whenAgentTeamDexieBridgeHydrated()
    await flushAgentTeamDexieBridge()
    useAgentTeamStore.setState({ teams: { a: team("a", { name: "Final" }) } })
    mockDefinitionFault.failWrite = true
    await expect(flushAgentTeamDexieBridge()).rejects.toThrow("write unavailable")
    expect((await loadAgentTeamDefinitions()).teams[0].name).toBe("a")
    mockDefinitionFault.failWrite = false
    await flushAgentTeamDexieBridge()
    expect((await loadAgentTeamDefinitions()).teams[0].name).toBe("Final")
  })

  it("refuses to flush a superseded bridge into a new lifecycle", async () => {
    stop = startAgentTeamDexieBridge()
    await whenAgentTeamDexieBridgeHydrated()
    const closing = flushAgentTeamDexieBridge()
    stop()
    stop = startAgentTeamDexieBridge()
    await expect(closing).rejects.toThrow("Squad persistence is unavailable")
    await whenAgentTeamDexieBridgeHydrated()
  })

  it("preserves concurrent edits to unrelated squads during a deferred restore", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a"), b: team("b") } })
    stop = startAgentTeamDexieBridge()
    await settle()
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const restoration = withAgentTeamDefinitionRestore(async () => {
      enter()
      await gate
      await writeAgentTeamDefinitions({
        teams: [team("a", { name: "Imported" })],
        teammates: [],
        tasks: [],
      })
    })
    await entered
    useAgentTeamStore.setState((state) => ({
      teams: { ...state.teams, b: { ...state.teams.b, name: "Concurrent edit" } },
    }))
    release()
    await restoration
    expect(useAgentTeamStore.getState().teams.a.name).toBe("Imported")
    expect(useAgentTeamStore.getState().teams.b.name).toBe("Concurrent edit")
    expect((await loadAgentTeamDefinitions()).teams.find((row) => row.id === "b")?.name).toBe(
      "Concurrent edit"
    )
  })

  it("disables projection after a committed restore cannot refresh its cache", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a", { name: "Before" }) } })
    stop = startAgentTeamDexieBridge()
    await settle()
    try {
      await expect(
        withAgentTeamDefinitionRestore(async () => {
          await writeAgentTeamDefinitions({
            teams: [team("a", { name: "Imported" })],
            teammates: [],
            tasks: [],
          })
          mockDefinitionFault.failLoad = true
        })
      ).rejects.toThrow()
    } finally {
      mockDefinitionFault.failLoad = false
    }
    expect(getAgentTeamDexieBridgeDiagnostics().hydrated).toBe(false)
    useAgentTeamStore.setState({ teams: { a: team("a", { name: "Stale memory edit" }) } })
    await settle()
    expect((await loadAgentTeamDefinitions()).teams.find((row) => row.id === "a")?.name).toBe(
      "Imported"
    )
  })

  it("refreshes a running store after portable restore and cancels its stale queued projection", async () => {
    useAgentTeamStore.setState({ teams: { restored: team("restored", { name: "Before" }) } })
    stop = startAgentTeamDexieBridge()
    await settle()
    useAgentTeamStore.setState({
      teams: { restored: team("restored", { name: "Queued before restore" }) },
    })
    const pkg: BackupPackageV3 = {
      version: "3.0",
      manifest: {
        version: "3.0",
        schemaVersion: 3,
        traceId: "restore-store",
        exportedAt: "2026-10-21T00:00:00.000Z",
        appVersion: "test",
        backend: "web-dexie",
        integrity: { algorithm: "SHA-256", checksum: "" },
      },
      payload: { agentTeams: [{ ...agentTeamToRow(team("restored", { name: "Imported" })) }] },
    }
    await applyBackupPackage(
      pkg,
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(useAgentTeamStore.getState().teams.restored.name).toBe("Imported")
    await settle()
    expect(
      (await loadAgentTeamDefinitions()).teams.find((row) => row.id === "restored")?.name
    ).toBe("Imported")
  })

  /**
   * The first sync after persist v8 is what moves the old localStorage blob
   * into Dexie: hydration seeds nothing, so everything memory holds is written.
   */
  it("writes what memory already holds down to Dexie", async () => {
    useAgentTeamStore.setState({ teams: { a: team("a") } })
    stop = startAgentTeamDexieBridge()
    await settle()

    expect((await loadAgentTeamDefinitions()).teams.map((t) => t.id)).toEqual(["a"])
  })

  it("seeds memory from Dexie for squads memory does not have", async () => {
    await writeAgentTeamDefinitions({ teams: [team("stored")], teammates: [], tasks: [], now: 1 })
    stop = startAgentTeamDexieBridge()
    await settle()

    expect(Object.keys(useAgentTeamStore.getState().teams)).toContain("stored")
  })

  /** Memory is either what the user is editing or the un-migrated blob. */
  it("lets memory win a conflict with the stored row", async () => {
    await writeAgentTeamDefinitions({
      teams: [team("a", { name: "on disk" })],
      teammates: [],
      tasks: [],
      now: 1,
    })
    useAgentTeamStore.setState({ teams: { a: team("a", { name: "in memory" }) } })
    stop = startAgentTeamDexieBridge()
    await settle()

    expect(useAgentTeamStore.getState().teams.a?.name).toBe("in memory")
    expect((await loadAgentTeamDefinitions()).teams[0]?.name).toBe("in memory")
  })

  it("mirrors a later change through", async () => {
    stop = startAgentTeamDexieBridge()
    await settle()
    useAgentTeamStore.setState({ teams: { later: team("later") } })
    await settle()

    expect((await loadAgentTeamDefinitions()).teams.map((t) => t.id)).toEqual(["later"])
  })

  it("removes a row the store no longer has", async () => {
    useAgentTeamStore.setState({ teams: { gone: team("gone") } })
    stop = startAgentTeamDexieBridge()
    await settle()
    useAgentTeamStore.setState({ teams: {} })
    await settle()

    expect((await loadAgentTeamDefinitions()).teams).toEqual([])
  })

  /**
   * ADR-0169: a definition still carrying the retired runtime selector is
   * upgraded the first time it comes out of Dexie, bindings are inferred only
   * from the single candidate the resolver returns, and the upgraded row goes
   * back down. A second boot changes nothing.
   */
  it("migrates stored definitions onto the durable contract on hydration", async () => {
    await writeAgentTeamDefinitions({
      teams: [
        team("legacy", {
          config: { runtimeVersion: "legacy", workingDir: "/repo", maxTeammates: 3 } as never,
        }),
      ],
      teammates: [],
      tasks: [],
    })
    setAgentTeamBindingCandidateResolver(async () => ({
      environment: { environmentId: "env-1", versionId: "env-1:v1" },
    }))
    stop = startAgentTeamDexieBridge()
    await whenAgentTeamDexieBridgeHydrated()
    const migrated = useAgentTeamStore.getState().teams.legacy!
    expect(migrated.config).not.toHaveProperty("runtimeVersion")
    expect(migrated.config.repositories).toEqual([
      { id: "primary", role: "primary", path: "/repo", writable: true },
    ])
    expect(migrated.config.environmentRef).toEqual({
      environmentId: "env-1",
      versionId: "env-1:v1",
    })
    expect(migrated.config.contractVersion).toBe(2)
    await settle()
    const stored = await loadAgentTeamDefinitions()
    expect(stored.teams[0]?.config).not.toHaveProperty("runtimeVersion")
    expect(stored.teams[0]?.config.environmentRef).toEqual({
      environmentId: "env-1",
      versionId: "env-1:v1",
    })
  })

  it("is idempotent, so a second boot does not start a second mirror", async () => {
    stop = startAgentTeamDexieBridge()
    const second = startAgentTeamDexieBridge()
    await settle()
    second()
    useAgentTeamStore.setState({ teams: { a: team("a") } })
    await settle()

    expect((await loadAgentTeamDefinitions()).teams).toHaveLength(1)
  })

  it("discards an in-flight hydrate after stop() so disposed bridges cannot resurrect state", async () => {
    await writeAgentTeamDefinitions({ teams: [team("stale")], teammates: [], tasks: [] })
    const cancel = startAgentTeamDexieBridge()
    // Dispose immediately before hydrate resolves.
    cancel()
    await settle()
    expect(useAgentTeamStore.getState().teams.stale).toBeUndefined()
  })
})
