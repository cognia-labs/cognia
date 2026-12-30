jest.mock("@/lib/plugin/api/extension-api", () => ({ getPluginExtensions: jest.fn(() => []) }))
import { getPluginExtensions } from "@/lib/plugin/api/extension-api"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
jest.mock("@/lib/db/mcp-servers", () => ({
  getMcpServer: jest.fn(async () => ({ id: "s", name: "service", transport: "stdio" })),
}))
jest.mock("@/lib/mcp/invoke", () => ({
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
  recordSkillUsage: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/twin-sources", () => ({
  createTwinSource: jest.fn(async () => ({ id: "ts_1" })),
  deleteTwinSource: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/twin-jobs", () => ({
  createTwinJob: jest.fn(async () => ({ id: "tj_1" })),
}))
const mockFindWorkspace = jest.fn(
  async (_id: string): Promise<{ folder?: string } | undefined> => ({ folder: "/ws" })
)
jest.mock("../files/root", () => ({
  ...jest.requireActual("../files/root"),
  findWorkspace: (id: string) => mockFindWorkspace(id),
}))
import "."
import { listSkillsByIds } from "@/lib/db/skills"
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
    expect.objectContaining({ executionRunId: "execution:workflow:wf" })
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

it("binds workflow.task callbacks to the exact Host workflow execution", async () => {
  const handler = jest.fn(async () => {
    await Promise.resolve()
    expect(pluginExecutionContext("integration")?.executionRunId).toBe("execution:workflow:wf")
    return "bound"
  })
  jest
    .mocked(getPluginExtensions)
    .mockReturnValue([{ point: "workflow.task", registration: { task: "read", handler } }] as never)
  await expect(
    getExecutor("action.plugin.invoke", 1)!.execute({
      runId: "wf",
      params: {
        pluginId: "integration",
        taskId: "read",
        mode: "task",
        args: { executionRunId: "forged" },
      },
      signal: new AbortController().signal,
    } as never)
  ).resolves.toMatchObject({ output: { data: "bound" } })
  expect(pluginExecutionContext("integration")).toBeUndefined()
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
        skills: [{ id: "review", name: "Review" }],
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

  it("keeps the stored and plugin skills in one body and skips unknown ids", async () => {
    jest
      .mocked(listSkillsByIds)
      .mockResolvedValue([{ id: "a", name: "A", content: "first" }] as never)
    registerSkill(
      "b",
      {
        id: "b",
        name: "B",
        description: "",
        source: { kind: "inline", markdown: "second" },
      } as never,
      { pluginId: "p" }
    )

    const result = await invoke("a, b, missing")
    expect(result.output).toEqual({
      skills: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
      markdown: "### A\n\nfirst\n\n### B\n\nsecond",
    })
  })

  it("returns an empty body when no ids are given", async () => {
    await expect(invoke(" , ")).resolves.toEqual({ output: { skills: [], markdown: "" } })
    expect(listSkillsByIds).not.toHaveBeenCalled()
  })
})

describe("action.twin.ingest cancellation (ADV-05)", () => {
  beforeEach(async () => {
    const { createTwinSource, deleteTwinSource } = await import("@/lib/db/twin-sources")
    const { createTwinJob } = await import("@/lib/db/twin-jobs")
    jest
      .mocked(createTwinSource)
      .mockReset()
      .mockResolvedValue({ id: "ts_1" } as never)
    jest.mocked(deleteTwinSource).mockReset().mockResolvedValue(undefined)
    jest
      .mocked(createTwinJob)
      .mockReset()
      .mockResolvedValue({ id: "tj_1" } as never)
  })

  it("refuses to create source or job when already aborted in paste mode", async () => {
    const { createTwinSource } = await import("@/lib/db/twin-sources")
    const { createTwinJob } = await import("@/lib/db/twin-jobs")
    const ac = new AbortController()
    ac.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }))

    await expect(
      getExecutor("action.twin.ingest", 1)!.execute({
        runId: "run_1",
        stepId: "ingest",
        params: { twinId: "twin_1", sourceMode: "paste", content: "secret draft" },
        signal: ac.signal,
      } as never)
    ).rejects.toThrow(/cancelled|aborted/i)

    expect(createTwinSource).not.toHaveBeenCalled()
    expect(createTwinJob).not.toHaveBeenCalled()
  })

  it("cleans up the created source and skips job creation when aborted mid-write", async () => {
    const { createTwinSource, deleteTwinSource } = await import("@/lib/db/twin-sources")
    const { createTwinJob } = await import("@/lib/db/twin-jobs")
    const ac = new AbortController()
    jest.mocked(createTwinSource).mockImplementation(async () => {
      ac.abort(Object.assign(new Error("cancelled mid-write"), { name: "AbortError" }))
      return { id: "ts_orphan" } as never
    })

    await expect(
      getExecutor("action.twin.ingest", 1)!.execute({
        runId: "run_2",
        stepId: "ingest",
        params: { twinId: "twin_1", sourceMode: "paste", content: "payload" },
        signal: ac.signal,
      } as never)
    ).rejects.toThrow(/cancelled/i)

    expect(deleteTwinSource).toHaveBeenCalledWith("ts_orphan")
    expect(createTwinJob).not.toHaveBeenCalled()
  })
})
