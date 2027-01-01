import "fake-indexeddb/auto"
jest.mock("@/lib/db/mcp-servers", () => ({
  getMcpServer: jest.fn(async () => ({ id: "s", name: "service", transport: "stdio" })),
}))
jest.mock("@/lib/mcp/invoke", () => ({
  ...jest.requireActual("@/lib/mcp/invoke"),
  invokeMcpTool: jest.fn(async () => ({ content: [], isError: false })),
}))
jest.mock("@/lib/db/plugins", () => ({
  getPlugin: jest.fn(async () => ({
    id: "integration",
    enabled: true,
    manifest: { permissions: [] },
  })),
}))
jest.mock("@/lib/workflow/runtime/plugin-dependency-lock", () => ({
  assertWorkflowPluginDependencyLock: jest.fn(),
}))
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => ({
  invokePluginTool: jest.fn(async () => ({ result: "ok" })),
}))
jest.mock("@/lib/plugin", () => ({
  getPluginEventHooks: () => ({
    dispatchMCPServerConnect: jest.fn(),
    dispatchMCPToolCall: jest.fn(),
    dispatchMCPToolResult: jest.fn(),
    dispatchMCPServerDisconnect: jest.fn(),
  }),
}))
jest.mock("@/lib/db/skills", () => ({
  ...jest.requireActual("@/lib/db/skills"),
  listSkillsByIds: jest.fn(async () => []),
}))
jest.mock("@/lib/skills/usage", () => ({ countDeliveredSkills: jest.fn(async () => undefined) }))
const mockAfterRegister = jest.fn()
jest.mock("@/lib/twin/ingest/source-registration", () => {
  const actual = jest.requireActual("@/lib/twin/ingest/source-registration")
  return {
    ...actual,
    registerTwinSource: async (draft: unknown) => {
      const registered = await actual.registerTwinSource(draft)
      mockAfterRegister()
      return registered
    },
  }
})
const mockFindWorkspace = jest.fn(
  async (_id: string): Promise<{ folder?: string } | undefined> => ({ folder: "/ws" })
)
jest.mock("../files/root", () => ({
  ...jest.requireActual("../files/root"),
  findWorkspace: (id: string) => mockFindWorkspace(id),
}))
import "."
import { getDb } from "@/lib/db/schema"
import { listSkillsByIds } from "@/lib/db/skills"
import { countDeliveredSkills } from "@/lib/skills/usage"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import { getExecutor } from "../registry"

describe("integration-nodes registration", () => {
  it.each([
    ["action.mcp.invokeTool", 1],
    ["action.memory.store", 1],
    ["action.plugin.invoke", 1],
    ["action.skill.invoke", 1],
    ["action.skill.upsert", 1],
    ["action.twin.ingest", 1],
  ])("registers %s@%s", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeDefined()
  })
})

it("anchors host MCP credentials to the exact workflow execution run", async () => {
  const { invokeMcpTool } = await import("@/lib/mcp/invoke")
  await getExecutor("action.mcp.invokeTool", 1)!.execute({
    runId: "wf",
    params: { serverId: "s", toolName: "read" },
    signal: new AbortController().signal,
  } as never)
  expect(invokeMcpTool).toHaveBeenCalledWith(
    expect.objectContaining({ credentialContext: { executionRunId: "execution:workflow:wf" } }),
    expect.anything()
  )
})

describe("action.mcp.invokeTool failures", () => {
  const call = async () =>
    getExecutor("action.mcp.invokeTool", 1)!.execute({
      runId: "wf",
      params: { serverId: "s", toolName: "write" },
      signal: new AbortController().signal,
    } as never)
  const answer = async (reply: () => Promise<unknown>) => {
    const { invokeMcpTool } = await import("@/lib/mcp/invoke")
    jest.mocked(invokeMcpTool).mockImplementationOnce(reply as never)
    return call().then(
      () => undefined,
      (err: Error & { retryable?: boolean; stepOutput?: unknown }) => err
    )
  }

  it("fails the step with what the tool said, and keeps the answer for its error branch", async () => {
    const content = [{ type: "text", text: "quota exceeded" }]
    const err = await answer(async () => ({ content, isError: true }))
    expect(err).toMatchObject({
      message: "MCP tool write failed: quota exceeded",
      stepOutput: { serverId: "s", toolName: "write", isError: true, content },
    })
    expect(err).not.toHaveProperty("retryable")
  })

  it("says another attempt is safe only for a call that never left", async () => {
    const lost = await answer(async () => Promise.reject(new Error("timed out")))
    expect(lost).not.toHaveProperty("retryable")
    const unsent = { notSent: true }
    const offline = await answer(async () =>
      Promise.reject(Object.assign(new Error("refused"), unsent))
    )
    expect(offline).toMatchObject({ retryable: true })
    const denied = await answer(async () =>
      Promise.reject(Object.assign(new Error("denied"), unsent, { retryable: false }))
    )
    expect(denied).toMatchObject({ retryable: false })
  })
})

it("carries the workflow run through generic plugin-tool invocation", async () => {
  const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
  await getExecutor("action.plugin.invoke", 1)!.execute({
    runId: "wf",
    params: { pluginId: "integration", toolName: "readIssue", args: {} },
    signal: new AbortController().signal,
  } as never)
  expect(invokePluginTool).toHaveBeenCalledWith(
    "integration",
    "readIssue",
    {},
    // The step's own policy is the one that repeats a call.
    expect.objectContaining({ executionRunId: "execution:workflow:wf", callerRetries: true })
  )
})

it.each([[], null, "literal", 42, undefined].map((args) => ({ args })))(
  "rejects non-object plugin arguments after substitution ($args)",
  async ({ args }) => {
    const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
    jest.mocked(invokePluginTool).mockClear()
    await expect(
      getExecutor("action.plugin.invoke", 1)!.execute({
        runId: "wf",
        params: { pluginId: "integration", toolName: "build", args },
        signal: new AbortController().signal,
      } as never)
    ).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("args") })
    expect(invokePluginTool).not.toHaveBeenCalled()
  }
)

it("runs a plugin tool in the run's workspace, never the one on screen", async () => {
  const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
  const run = async (projectId?: string) => {
    jest.mocked(invokePluginTool).mockClear()
    await getExecutor("action.plugin.invoke", 1)!.execute({
      runId: "wf",
      ...(projectId ? { projectId } : {}),
      params: { pluginId: "integration", toolName: "build", args: {} },
      signal: new AbortController().signal,
    } as never)
    return jest.mocked(invokePluginTool).mock.calls[0]![3]
  }

  await expect(run("project-1")).resolves.toMatchObject({ workspaceRoot: "/ws" })
  expect(mockFindWorkspace).toHaveBeenCalledWith("project-1")
  mockFindWorkspace.mockResolvedValueOnce({ folder: undefined })
  await expect(run("folderless")).resolves.toMatchObject({ workspaceRoot: null })
  mockFindWorkspace.mockResolvedValueOnce(undefined)
  await expect(run("gone")).resolves.toMatchObject({ workspaceRoot: null })
  await expect(run()).resolves.not.toHaveProperty("workspaceRoot")
})

it("runs a plugin tool in the run's own directory when it has one", async () => {
  const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
  const at = async (origin: object) => {
    jest.mocked(invokePluginTool).mockClear()
    await getExecutor("action.plugin.invoke", 1)!.execute({
      runId: "wf",
      projectId: "project-1",
      origin: { attended: true, ...origin },
      params: { pluginId: "integration", toolName: "build", args: {} },
      signal: new AbortController().signal,
    } as never)
    return jest.mocked(invokePluginTool).mock.calls[0]![3]
  }
  mockFindWorkspace.mockClear()
  await expect(at({ workspaceRoot: "/worktrees/task" })).resolves.toMatchObject({
    workspaceRoot: "/worktrees/task",
  })
  // Its conversation works elsewhere: the project's folder here is another checkout.
  const elsewhere = await at({ sessionId: "sandboxed" })
  expect(elsewhere).toMatchObject({ workspaceRoot: null, surfaceSessionId: "sandboxed" })
  // No turn of that conversation needs to run, which a `sessionId` would claim.
  expect(elsewhere).not.toHaveProperty("sessionId")
  expect(mockFindWorkspace).not.toHaveBeenCalled()
})

it("does not let generic plugin invocation bypass protected workflow OCR", async () => {
  const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
  jest.mocked(invokePluginTool).mockClear()
  await expect(
    getExecutor("action.plugin.invoke", 1)!.execute({
      runId: "wf",
      params: {
        pluginId: "cognia-ocr",
        toolName: "ocr.extract",
        args: { source: { kind: "screen" } },
      },
      securityContext: { piiEgressRequired: true, sourceTriggerKind: "trigger.manual" },
      signal: new AbortController().signal,
    } as never)
  ).rejects.toThrow(/on-device OCR node/)
  expect(invokePluginTool).not.toHaveBeenCalled()
})

describe("action.skill.invoke", () => {
  const invoke = (skillIds: string) =>
    getExecutor("action.skill.invoke", 1)!.execute({
      runId: "wf",
      params: { skillIds },
      signal: new AbortController().signal,
    } as never)

  beforeEach(() => {
    __resetSkillsForTesting()
    jest.mocked(listSkillsByIds).mockClear().mockResolvedValue([])
  })

  it("injects a stored skill's body", async () => {
    jest
      .mocked(listSkillsByIds)
      .mockResolvedValue([
        { id: "review", name: "Review", content: "Refute every finding." },
      ] as never)

    await expect(invoke("review")).resolves.toEqual({
      output: {
        skills: [{ id: "review", name: "Review", status: "ready" }],
        markdown: "### Review\n\nRefute every finding.",
      },
    })
  })

  it("injects a plugin skill's body with its plugin root bound", async () => {
    registerSkill(
      "plugin.lint",
      {
        id: "plugin.lint",
        name: "Lint",
        description: "",
        source: { kind: "inline", markdown: "Run ${COGNIA_PLUGIN_ROOT}/lint.sh" },
        runtimePluginRoot: "/plugins/lint",
      } as never,
      { pluginId: "lint" }
    )

    const result = await invoke("plugin.lint")
    expect(result.output).toMatchObject({ markdown: "### Lint\n\nRun /plugins/lint/lint.sh" })
  })

  const registerInline = (id: string, name: string, markdown: string) =>
    registerSkill(
      id,
      { id, name, description: "", source: { kind: "inline", markdown } } as never,
      { pluginId: "p" }
    )

  it("keeps stored and plugin skills in the order given, each once", async () => {
    jest
      .mocked(listSkillsByIds)
      .mockResolvedValue([{ id: "a", name: "A", content: "first" }] as never)
    registerInline("b", "B", "second")

    const result = await invoke("b, a, b")
    expect(result.output).toEqual({
      skills: [
        { id: "b", name: "B", status: "ready" },
        { id: "a", name: "A", status: "ready" },
      ],
      markdown: "### B\n\nsecond\n\n### A\n\nfirst",
    })
  })

  it("fails when a skill is missing or has no body, and hands on the ones it read", async () => {
    jest
      .mocked(listSkillsByIds)
      .mockResolvedValue([{ id: "a", name: "A", content: "first" }] as never)
    registerInline("empty", "Empty", " ")
    jest.mocked(countDeliveredSkills).mockClear()

    await expect(invoke("a, empty, gone")).rejects.toMatchObject({
      message: "action.skill.invoke: empty (unreadable), gone (missing)",
      retryable: false,
      stepOutput: {
        skills: [
          { id: "a", name: "A", status: "ready" },
          { id: "empty", name: "Empty", status: "unreadable" },
          { id: "gone", name: "gone", status: "missing" },
        ],
        markdown: "### A\n\nfirst",
      },
    })
    // A skill nobody received was not used.
    expect(countDeliveredSkills).toHaveBeenCalledWith(expect.anything(), ["a"])
  })

  it("returns an empty body when no ids are given", async () => {
    await expect(invoke(" , ")).resolves.toEqual({ output: { skills: [], markdown: "" } })
    expect(listSkillsByIds).not.toHaveBeenCalled()
  })
})

describe("action.twin.ingest", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    mockAfterRegister.mockReset()
  })
  afterAll(fixture.dispose)

  const ingest = (params: Record<string, unknown>, signal = new AbortController().signal) =>
    getExecutor("action.twin.ingest", 1)!.execute({
      runId: "run_1",
      stepId: "ingest",
      params: { twinId: "twin_1", sourceMode: "paste", ...params },
      signal,
    } as never) as Promise<{
      output: { sourceId: string; jobId?: string; status: string }
    }>
  const sources = () => getDb().twinSources.toArray()
  const jobs = () => getDb().twinJobs.toArray()

  it("ingests the text it was given, and only that", async () => {
    await ingest({ content: "OLD notes" })
    const { output } = await ingest({ content: "NEW notes", format: "text", title: "Notes" })
    const source = (await sources()).find((row) => row.id === output.sourceId)
    expect(source).toMatchObject({
      twinId: "twin_1",
      source: "NEW notes",
      kind: "document",
      format: "markdown",
      title: "Notes",
      status: "pending",
    })
    expect((await jobs()).find((job) => job.id === output.jobId)).toMatchObject({
      kind: "ingest",
      sourceIds: [output.sourceId],
    })
  })

  it("adds neither a second source nor a second job when the step runs again", async () => {
    const first = await ingest({ content: "notes" })
    const again = await ingest({ content: "notes" })
    expect(again.output).toEqual(first.output)
    await getDb().twinSources.update(first.output.sourceId, { status: "parsed" })
    await getDb().twinJobs.clear()
    await expect(ingest({ content: "notes" })).resolves.toMatchObject({
      output: { sourceId: first.output.sourceId, status: "unchanged" },
    })
    expect(await sources()).toHaveLength(1)
    expect(await jobs()).toHaveLength(0)
  })

  it("refuses text that is not there", async () => {
    await expect(ingest({ content: " " })).rejects.toMatchObject({ retryable: false })
    expect(await sources()).toHaveLength(0)
  })

  it("writes nothing once the run was stopped", async () => {
    const ac = new AbortController()
    ac.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }))
    await expect(ingest({ content: "secret draft" }, ac.signal)).rejects.toThrow(
      /cancelled|aborted/i
    )
    expect(await sources()).toHaveLength(0)
  })

  it("takes back the source it added, never one that was there, when stopped midway", async () => {
    const stopMidway = async (content: string) => {
      const ac = new AbortController()
      mockAfterRegister.mockImplementationOnce(() =>
        ac.abort(Object.assign(new Error("cancelled mid-write"), { name: "AbortError" }))
      )
      await expect(ingest({ content }, ac.signal)).rejects.toThrow(/cancelled/i)
    }
    await stopMidway("payload")
    expect(await sources()).toHaveLength(0)
    expect(await jobs()).toHaveLength(0)

    await ingest({ content: "payload" })
    await stopMidway("payload")
    expect(await sources()).toHaveLength(1)
  })
})
