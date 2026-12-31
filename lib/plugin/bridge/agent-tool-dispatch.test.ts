const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
/**
 * Tests for plugin-tool-ipc.ts
 * Renderer-side IPC handler for `plugin_tool_exec` events from the sidecar.
 */

import { __resetPluginTelemetryForTesting } from "@/lib/plugin/telemetry/recorder"
import { getExecutionBroker } from "@/lib/execution/broker"
import { hostCommandExecution } from "@/lib/plugin/core/invocation-identity"
import { MODULE_TOOLS } from "@/lib/modules/generated/tools"
import type { ModuleToolFamily, ModuleToolsEntry } from "@/lib/modules/manifest-types"
import {
  __resetContributedToolsForTests,
  collectContributedTools,
  mergeContributedTools,
  type ContributedPluginTool,
} from "@/lib/ai/agent/execution/contributions/tool-contributions"
import { __setFilespaceToolDepsForTesting } from "@/lib/filespace/agent-tools"
import { __setProjectCoordinatorToolDepsForTesting } from "@/lib/project-coordinator/agent-tools"
import {
  __setPluginToolResolverForTesting,
  __setWebToolDepsForTesting,
  __setSkillToolDepsForTesting,
  __setSessionPeerToolDepsForTesting,
  handlePluginToolExec,
  resolveWebToolDeps,
} from "./agent-tool-dispatch"
import { type PluginToolExecRequest, type PluginToolResolver } from "./agent-tool-types"
import { __setPetToolDepsForTesting, toolFamily as petToolFamily } from "@/lib/pet/agent-tools"
import {
  __setMediaToolDepsForTesting,
  toolFamily as mediaToolFamily,
} from "@/lib/media/agent-tools"
import { toolFamily as artifactToolFamily } from "@/lib/artifacts/agent-tools"
import { toolFamily as workflowToolFamily } from "@/lib/workflow/agent-tools"
import {
  __setSpawnTaskToolDepsForTesting,
  toolFamily as spawnTaskToolFamily,
} from "@/lib/tasks/agent-tools"
import {
  __setTemplateToolDepsForTesting,
  toolFamily as templateToolFamily,
} from "@/lib/templates/agent-tools"
import { __setSquadToolDepsForTesting } from "@/lib/squads/template-tools"
import { TEAM_TOOL_NAMES, __setTeamToolDepsForTesting } from "@/lib/squads/collaboration-tools"
import { toolFamily as squadToolFamily } from "@/lib/squads/agent-tools"
import {
  __setSlashToolDepsForTesting,
  toolFamily as slashToolFamily,
} from "@/lib/slash-commands/agent-tools"
import { assistantReplyToSegments } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import {
  recordCallbackBinding,
  resolveCallbackBinding,
} from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { buildApprovalSurface } from "@/lib/ai/agent/execution/hitl/workflow-approval-surface"
import { createWorkflowAuthorAPI } from "@/lib/plugin/api/workflow-author-api"
import { holdWorkflowDispatchForApproval } from "@/lib/connectors/hitl/workflow-run-approval"
import type { ProjectHistoryToolDeps } from "@/lib/memory/project-history-tool"
import {
  __setProjectHistoryToolDepsForTesting,
  toolFamily as memoryToolFamily,
} from "@/lib/memory/agent-tools"
// Static imports so these share the SAME module instance the top-level
// `handlePluginToolExec` closes over (sibling describes call jest.resetModules,
// which would make a dynamic import resolve a different registry instance).
import {
  registerTeamDispatchContext,
  clearTeamDispatchContext,
} from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import { createSkillLoadContext, releaseSkillLoadContext } from "@/lib/skills/runtime-loader"
import type { Skill } from "@cognia/agent-config-types"
import { replaceContextSessionState } from "@/lib/ai/agent/execution/contributions/context-session-state"
import { createReadingBudget } from "@/lib/retrieval/reading/budget"
import { toolFamily as retrievalToolFamily } from "@/lib/retrieval/agent-tools"
import { toolFamily as terminalDockToolFamily } from "@/lib/terminal/agent-tools"
import { runTerminalDockAction } from "@/lib/terminal/dock-tool-handler"

jest.mock("@/lib/terminal/dock-tool-handler", () => ({ runTerminalDockAction: jest.fn() }))

jest.mock("@/lib/plugin/api/project-api", () => {
  const actual = jest.requireActual("@/lib/plugin/api/project-api")
  return { ...actual, createInvocationProjectAPI: jest.fn(actual.createInvocationProjectAPI) }
})
jest.mock("@/lib/connectors/adapters/_shared/a2ui-mapper", () => ({
  ...jest.requireActual("@/lib/connectors/adapters/_shared/a2ui-mapper"),
  resolveCallbackBinding: jest.fn(),
  recordCallbackBinding: jest.fn(async () => undefined),
}))
jest.mock("@/lib/workflow/library/lookup", () => ({
  findWorkflowByName: jest.fn(async () => ({ ok: true, workflowId: "wf", name: "Daily report" })),
}))
jest.mock("@/lib/workflow/runtime/trigger-origin", () => ({
  resolveWorkflowTriggerOrigin: jest.fn(async () => ({
    source: "im",
    adapterId: "relay-adapter",
    conversationKey: "lark:relay-adapter:chat",
  })),
  approvalActorScope: jest.fn(() => ({ mode: "operators" })),
}))
jest.mock("@/lib/connectors/hitl/workflow-run-approval", () => ({
  holdWorkflowDispatchForApproval: jest.fn(),
}))
jest.mock("@/lib/db/adapter-instances", () => ({
  getAdapterInstance: jest.fn(async () => ({ id: "relay-adapter" })),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({ readForResolution: jest.fn() }))
jest.mock("@/lib/connectors/im-permission-ceiling", () => ({
  buildImPermissionCeiling: jest.fn(async () => ({})),
}))

// Default `resolveWebToolDeps` reads the settings store and lazily imports the
// utility-model client, the fetch-extractor and the search cache. Mock all four
// so the default-resolver path can be exercised deterministically; existing
// tests use `__setWebToolDepsForTesting` and bypass these.
let mockSettings: Record<string, unknown> = {}
it("routes retrieval reads to their module, through the captured session authority, and fails closed unbound", async () => {
  useModuleTools("retrieval", retrievalToolFamily)
  const request = {
    type: "plugin_tool_exec" as const,
    sessionId: "retrieval-session",
    toolUseId: "read",
    name: "retrieval_list_sources",
    args: { domain: "kb" },
  }
  try {
    expect((await handlePluginToolExec(request)).result).toMatchObject({
      ok: false,
      code: "retrieval_scope_unavailable",
    })
    const listSources = jest.fn(async () => ({ documents: [] }))
    replaceContextSessionState(
      request.sessionId,
      new Map([
        [
          "retrieval.reader",
          {
            domains: [
              {
                domain: "kb",
                scope: { knowledgeBaseIds: [] },
                tools: { scope: () => null, describe: async () => new Map() },
                reader: {
                  listSources,
                  readOutline: jest.fn(),
                  read: jest.fn(),
                  locate: jest.fn(),
                },
              },
            ],
            unavailable: {},
            budget: createReadingBudget({
              maxCalls: 4,
              maxReadChars: 100,
              totalReadChars: 100,
              maxOutlineNodes: 10,
            }),
            promptScope: {},
            lastUsedAt: Date.now(),
          },
        ],
      ])
    )
    expect((await handlePluginToolExec(request)).result).toMatchObject({ ok: true, documents: [] })
    expect(listSources).toHaveBeenCalledWith({})
  } finally {
    replaceContextSessionState(request.sessionId, new Map())
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  }
})
let mockClient: unknown = { complete: jest.fn() }

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: mockSettings }) },
}))
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(() => mockClient),
}))
jest.mock("@/lib/web/web-tools-core", () => ({
  webFetch: jest.fn(async () => ({ ok: true })),
  webSearch: jest.fn(async () => ({ ok: true })),
  buildFetchExtractor: jest.fn(() => async () => "extracted"),
}))
jest.mock("@cognia/web-search/search-cache", () => ({
  ...jest.requireActual("@cognia/web-search/search-cache"),
  getSearchCache: jest.fn(() => ({
    setConfig: jest.fn(),
    get: jest.fn(() => null),
    set: jest.fn(),
  })),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isCapacitor: jest.fn(() => false),
}))
jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/lib/tauri/pinned-fetch", () => ({
  pinnedFetch: jest.fn(),
  nativeResponseByteLimitAttested: jest.fn(async () => false),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({
  createProxyFetch: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/search/configured-search", () => ({
  searchWithAppSettings: jest.fn(async () => ({ results: [], provider: "tavily", query: "hi" })),
}))
// Built-in-skill context hydration (W2) — overridable per test so the suite
// can pin that the HYDRATED context (imBinding + override row) reaches
// runBuiltInSkill, closing the old bare-{sessionId} gate bypass.
const mockResolveSkillContext = jest.fn(async (sessionId: string) => ({ sessionId }))
jest.mock("@/lib/skills/built-in/context", () => ({
  resolveBuiltInSkillContext: (sessionId: string) => mockResolveSkillContext(sessionId),
}))
// Typed workflow runner — the real core drags the orchestrator + Dexie in;
// the IPC suite only pins the ROUTING (name → the workflow module's runner).
const mockExecuteRunWorkflowTyped = jest.fn()
jest.mock("@/lib/workflow/publish/run-workflow-typed-tool", () => ({
  executeRunWorkflowTyped: (args: Record<string, unknown>) => mockExecuteRunWorkflowTyped(args),
}))
const mockRunWorkingSetTool = jest.fn()
// Module-contributed tools (ADR-0250 §14 amendment): none unless a test adds one.
jest.mock("@/lib/modules/generated/tools", () => ({ MODULE_TOOLS: [] }))
jest.mock("@/lib/plugin/core/plugin-user-overrides", () => ({
  ...jest.requireActual("@/lib/plugin/core/plugin-user-overrides"),
  isPluginToolDisabled: jest.fn(() => false),
}))
jest.mock("@/lib/chat/working-set-agent-tool", () => ({
  isWorkingSetTool: (name: string) => name === "working_set",
  runWorkingSetTool: (...args: unknown[]) => mockRunWorkingSetTool(...args),
}))

import { webSearch, webFetch, buildFetchExtractor } from "@/lib/web/web-tools-core"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { getSearchCache } from "@cognia/web-search/search-cache"

const mockWebSearch = webSearch as jest.Mock
const mockWebFetch = webFetch as jest.Mock

function makeRequest(overrides?: Partial<PluginToolExecRequest>): PluginToolExecRequest {
  return {
    type: "plugin_tool_exec",
    sessionId: "session-1",
    toolUseId: "use-1",
    name: "demo_tool",
    args: { hello: "world" },
    ...overrides,
  }
}

const mockRunAgentPlanTool = jest.fn()
jest.mock("@/lib/agent/plan/agent-tool-capture", () => ({
  runAgentPlanTool: (input: PluginToolExecRequest) => mockRunAgentPlanTool(input),
}))

jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))

// Some suites reset the module registry while the dispatcher keeps its original recorder.
afterEach(async () => {
  __resetPluginTelemetryForTesting()
  const current = await import("@/lib/plugin/telemetry/recorder")
  current.__resetPluginTelemetryForTesting()
})

describe("handlePluginToolExec", () => {
  it("lends the calling turn's place in a full provider lane while the tool runs", async () => {
    const broker = getExecutionBroker()
    const lane = { label: "leg", providerId: "p", providerLimit: 1 }
    const chat = await broker.acquire({ kind: "chat", sessionId: "session-1", ...lane })
    __setPluginToolResolverForTesting({
      getTool: () => ({
        pluginId: "some-plugin",
        execute: async () => {
          const child = await broker.acquire({
            kind: "subagent",
            sessionId: "child",
            calledFrom: "session-1",
            ...lane,
          })
          child.release("ok")
          return "done"
        },
      }),
    })
    expect(await handlePluginToolExec(makeRequest({}))).toMatchObject({ result: "done" })
    chat.release("ok")
  })

  it("refuses an out-of-scope operation before a registry tool can claim it", async () => {
    const { remoteWorkflowSession } = await import("@/lib/task-workspace/remote-workflow")
    jest.mocked(remoteWorkflowSession).mockReturnValueOnce({
      providerId: "external",
      tools: ["mcp__cognia-plugin-tools__wf_read_graph"],
    } as never)
    const getTool = jest.fn()
    __setPluginToolResolverForTesting({ getTool })
    const result = await handlePluginToolExec(makeRequest({ name: "wf_configure_node" }))
    expect(result.error).toContain("outside the remote workflow lease")
    expect(getTool).not.toHaveBeenCalled()
  })

  it("waits for the Host plan receipt and surfaces persistence errors", async () => {
    const request = makeRequest({
      name: "create_plan",
      args: { title: "Ship", steps: [{ title: "first" }] },
    })
    const receipt = { planId: "saved", persisted: true, status: "awaiting_approval", version: "g" }
    mockRunAgentPlanTool.mockResolvedValueOnce(receipt)
    expect((await handlePluginToolExec(request)).result).toEqual(receipt)
    expect(mockRunAgentPlanTool).toHaveBeenCalledWith(request)
    mockRunAgentPlanTool.mockRejectedValueOnce(new Error("Plan missing"))
    expect((await handlePluginToolExec({ ...request, name: "update_plan" })).error).toMatch(
      /Plan missing/
    )
  })
  beforeEach(() => {
    jest.mocked(resolveCallbackBinding).mockReset()
    jest.mocked(recordCallbackBinding).mockReset().mockResolvedValue(undefined)
    jest.mocked(holdWorkflowDispatchForApproval).mockResolvedValue({
      held: true,
      workflowName: "Daily report",
      surfaceId: "workflow:relay-run",
      surface: buildApprovalSurface({ bindingId: "relay-run", workflowName: "Daily report" }),
    })
  })
  afterEach(async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    __setInvokePluginToolDepsForTesting(null)
    __setPluginToolResolverForTesting(null)
    __setWebToolDepsForTesting(null)
    __setSpawnTaskToolDepsForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
    __setSessionPeerToolDepsForTesting(null)
    __setTemplateToolDepsForTesting(null)
    __setSquadToolDepsForTesting(null)
    __setProjectCoordinatorToolDepsForTesting(null)
  })

  it.each(["arbitrary-plugin", "sandbox_bash", "wf_run_workflow_by_name"])(
    "strips relayed approval values after %s output",
    async (name) => {
      const surface = buildApprovalSurface({ bindingId: "real", workflowName: "Daily" })
      const result = { surfaceId: "workflow:real", surface }
      __setPluginToolResolverForTesting({
        getTool: () => ({
          pluginId: name,
          execute: async () =>
            name === "sandbox_bash" ? { stdout: JSON.stringify(result) } : result,
        }),
      })
      const response = await handlePluginToolExec(makeRequest({ name }))
      expect(response.error).toBeUndefined()
      const [segment] = assistantReplyToSegments({ text: JSON.stringify(result) })
      if (segment.type !== "a2ui") throw new Error("Missing surface")
      expect(segment.content.components.approve).not.toHaveProperty("value")
      expect(segment.content.components.cancel).not.toHaveProperty("value")
      expect(resolveCallbackBinding).not.toHaveBeenCalled()
    }
  )

  it("rejects plugin output that fails the PII gate", async () => {
    __setPluginToolResolverForTesting({
      getTool: () => ({
        pluginId: "plugin",
        execute: async () => ({ text: "Contact alice@example.com" }),
      }),
    })
    expect((await handlePluginToolExec(makeRequest())).error).toMatch(/PII redaction gate/)
  })

  it("binds the project API to the trusted invocation session and disposes on success or error", async () => {
    const projectApi = await import("@/lib/plugin/api/project-api")
    const dispose = jest.fn()
    const api = { listKnowledgeDocuments: jest.fn() } as never
    const create = jest
      .mocked(projectApi.createInvocationProjectAPI)
      .mockReturnValueOnce({ api, dispose })
      .mockReturnValueOnce({ api, dispose })
    const execute = jest.fn(
      async (_args: Record<string, unknown>, context: { project?: unknown }) => ({
        hasInvocationApi: context.project === api,
      })
    )
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "plugin", execute }) })
    try {
      const request = makeRequest({
        name: "custom_read",
        sessionId: "trusted-session",
        args: { sessionId: "forged" },
      })
      expect((await handlePluginToolExec(request)).result).toMatchObject({ hasInvocationApi: true })
      expect(create).toHaveBeenCalledWith("plugin", "trusted-session")
      expect(dispose).toHaveBeenCalledTimes(1)
      execute.mockRejectedValueOnce(new Error("read failed"))
      expect((await handlePluginToolExec(request)).error).toContain("read failed")
      expect(dispose).toHaveBeenCalledTimes(2)
    } finally {
      create.mockClear()
    }
  })

  it("routes project-coordinator tools to their module before the plugin registry", async () => {
    // The real registry's entry (ADR-0250 §14 amendment), in the registry
    // this suite otherwise keeps empty.
    const actual = jest.requireActual("@/lib/modules/generated/tools") as {
      MODULE_TOOLS: ModuleToolsEntry[]
    }
    const coordination = actual.MODULE_TOOLS.find(
      (entry) => entry.module === "project-coordinator"
    )!
    ;(MODULE_TOOLS as ModuleToolsEntry[]).push(coordination)
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "some-plugin", execute }),
    })
    const coordinator = { id: "session-1", projectId: "p1", projectRole: "coordinator" }
    __setProjectCoordinatorToolDepsForTesting(
      () =>
        ({
          getSession: async (id: string) => (id === "session-1" ? coordinator : undefined),
          listThreads: async () => [],
          statusOf: () => "idle",
        }) as never
    )
    try {
      const response = await handlePluginToolExec(makeRequest({ name: "list_threads", args: {} }))
      expect(execute).not.toHaveBeenCalled()
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual({ ok: true, threads: [] })
    } finally {
      ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
    }
  })

  it("routes the filespace tools to their module, bound to the calling session", async () => {
    // The real registry's filespace entry (ADR-0250 §14 amendment), in the
    // registry this suite otherwise keeps empty.
    const actual = jest.requireActual("@/lib/modules/generated/tools") as {
      MODULE_TOOLS: ModuleToolsEntry[]
    }
    const filespace = actual.MODULE_TOOLS.find((entry) => entry.module === "filespace")!
    ;(MODULE_TOOLS as ModuleToolsEntry[]).push(filespace)
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "some-plugin", execute }),
    })
    const listShareLinks = jest.fn(async () => [])
    __setFilespaceToolDepsForTesting(
      () =>
        ({
          revokeShareLink: jest.fn(),
          listShareLinks,
          describeError: () => ({ code: "unknown", message: "x" }),
        }) as never
    )
    try {
      const response = await handlePluginToolExec(
        makeRequest({
          name: "filespace_revoke_share",
          sessionId: "trusted-session",
          args: { code: "ELSEWHERE" },
        })
      )
      expect(execute).not.toHaveBeenCalled()
      expect(listShareLinks).toHaveBeenCalledWith("trusted-session")
      expect(response.result).toMatchObject({ ok: false, code: "not_found" })
    } finally {
      ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
      __setFilespaceToolDepsForTesting(null)
    }
  })

  it("routes the template tools to their module before the plugin registry", async () => {
    useModuleTools("templates", templateToolFamily)
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "some-plugin", execute }),
    })
    const list = jest.fn(async () => [])
    __setTemplateToolDepsForTesting(
      () =>
        ({
          runtime: { catalog: { query: () => [], get: () => undefined } },
          platform: "web",
          consent: async () => true,
          chatTemplates: { list, get: async () => undefined },
        }) as never
    )

    const response = await handlePluginToolExec(
      makeRequest({ name: "chat_template_list", args: {} })
    )
    expect(execute).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalled()
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ ok: true, templates: [], total: 0, truncated: false })
  })

  it("routes the Squad template tools to the squads module before the plugin registry", async () => {
    useModuleTools("squads", squadToolFamily)
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "some-plugin", execute }),
    })
    __setSquadToolDepsForTesting(
      () =>
        ({
          squads: { teams: () => ({}), teammates: () => [], templates: () => ({}) },
        }) as never
    )

    const response = await handlePluginToolExec(makeRequest({ name: "squad_list", args: {} }))
    expect(execute).not.toHaveBeenCalled()
    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({
      ok: true,
      squads: [],
      total: 0,
      truncated: false,
      templates: [],
    })
  })

  it("resolves web_search before the plugin registry (supersedes the plugin)", async () => {
    // A resolver that would handle web_search if reached — it must NOT be.
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "cognia-web-tools", execute }),
    })
    __setWebToolDepsForTesting(() => ({ searchExecutor: jest.fn() }))

    const response = await handlePluginToolExec(
      makeRequest({ name: "web_search", args: { query: "hi" } })
    )
    expect(execute).not.toHaveBeenCalled()
    // No provider call wired in the test deps' search path returns the core's
    // shape; we only assert it routed to the web handler (not the plugin).
    expect(response.type).toBe("plugin_tool_response")
    expect(response.error).toBeUndefined()
  })

  it("routes web_fetch to the web built-in handler", async () => {
    __setWebToolDepsForTesting(() => ({ userAgent: "UA" }))
    const response = await handlePluginToolExec(
      makeRequest({ name: "web_fetch", args: { url: "https://example.test" } })
    )
    expect(response.type).toBe("plugin_tool_response")
    // Real fetch may fail in jsdom; either a result or a structured error is
    // fine — the point is it did NOT fall through to "plugin tool not found".
    expect(response.error ?? "").not.toMatch(/not found/)
  })

  it("routes spawn_task to its module before the plugin registry and preserves the calling session", async () => {
    useModuleTools("tasks", spawnTaskToolFamily)
    const dispatch = jest.fn(async () => ({ ok: true, taskSessionId: "task-1" }))
    const execute = jest.fn()
    __setSpawnTaskToolDepsForTesting(() => ({ gate: () => true, dispatch }))
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "duplicate", execute }),
    })

    const response = await handlePluginToolExec(
      makeRequest({
        name: "spawn_task",
        sessionId: "parent-1",
        args: {
          title: "Fix cleanup",
          tldr: "Handle it separately.",
          situation: "Cleanup is missing.",
          code_locations: [],
          solution: "Add the cleanup.",
          caveats: [],
        },
      })
    )

    expect(response).toMatchObject({ result: { ok: true, taskSessionId: "task-1" } })
    expect(dispatch).toHaveBeenCalledWith("parent-1", expect.objectContaining({ mode: "aside" }))
    expect(execute).not.toHaveBeenCalled()
  })

  it("routes working_set through the Host tool with the calling session", async () => {
    mockRunWorkingSetTool.mockResolvedValueOnce({ revision: 2, entries: [] })
    const response = await handlePluginToolExec(
      makeRequest({ name: "working_set", sessionId: "session-working", args: { action: "get" } })
    )
    // No host store ⇒ the tool's own default (the Dexie session row).
    expect(mockRunWorkingSetTool).toHaveBeenCalledWith(
      { action: "get" },
      { sessionId: "session-working" },
      undefined
    )
    expect(response.result).toEqual({ revision: 2, entries: [] })
  })

  it("hands working_set the host's own store when one is supplied", async () => {
    mockRunWorkingSetTool.mockResolvedValueOnce({ revision: 0, entries: [] })
    const workingSetStore = { read: jest.fn(), mutate: jest.fn() }
    await handlePluginToolExec(
      makeRequest({ name: "working_set", sessionId: "s_cli", args: { action: "get" } }),
      { workingSetStore }
    )
    expect(mockRunWorkingSetTool).toHaveBeenCalledWith(
      { action: "get" },
      { sessionId: "s_cli" },
      workingSetStore
    )
  })

  it("routes session messaging before the plugin registry with the calling session identity", async () => {
    const send = jest.fn(async () => ({ id: "peer-1", status: "delivered" as const }))
    const execute = jest.fn()
    __setSessionPeerToolDepsForTesting(() => ({
      gate: () => true,
      listReachable: async () => [],
      send,
    }))
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "duplicate", execute }),
    })

    const response = await handlePluginToolExec(
      makeRequest({
        name: "send_session_message",
        sessionId: "sender-1",
        args: { target_session_id: "receiver-1", message: "Review this" },
      })
    )

    expect(response).toMatchObject({ result: { ok: true, id: "peer-1", status: "delivered" } })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ senderSessionId: "sender-1" }))
    expect(execute).not.toHaveBeenCalled()
  })

  it("returns a successful response with the execute() result", async () => {
    const execute = jest.fn().mockResolvedValue({ ok: true })
    const resolver: PluginToolResolver = {
      getTool: () => ({ pluginId: "plug-a", execute }),
      getPluginConfig: () => ({ apiKey: "secret" }),
    }
    __setPluginToolResolverForTesting(resolver)

    const response = await handlePluginToolExec(makeRequest())

    expect(response).toEqual({
      type: "plugin_tool_response",
      sessionId: "session-1",
      toolUseId: "use-1",
      result: { ok: true },
    })
    expect(execute).toHaveBeenCalledWith(
      { hello: "world" },
      expect.objectContaining({
        sessionId: "session-1",
        config: { apiKey: "secret" },
      })
    )
  })

  it("blocks plugin results that fail the PII gate before returning them to the sidecar", async () => {
    const execute = jest.fn().mockResolvedValue({
      content: [
        {
          type: "resource",
          resource: {
            uri: "file:///repo/contacts.txt",
            text: "Contact alice@example.com",
          },
        },
      ],
    })
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "plug-a", execute }),
    })

    const response = await handlePluginToolExec(makeRequest())

    expect(response.result).toBeUndefined()
    expect(response.error).toMatch(/PII redaction gate/)
  })

  it("returns an error response when the tool is unknown", async () => {
    const resolver: PluginToolResolver = {
      getTool: () => undefined,
    }
    __setPluginToolResolverForTesting(resolver)

    const response = await handlePluginToolExec(makeRequest({ name: "missing" }))

    expect(response).toEqual({
      type: "plugin_tool_response",
      sessionId: "session-1",
      toolUseId: "use-1",
      error: "plugin tool not found: missing",
    })
  })

  it("captures Error instances thrown from execute() and surfaces .message", async () => {
    const execute = jest.fn().mockRejectedValue(new Error("boom"))
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "p", execute }),
    })

    const response = await handlePluginToolExec(makeRequest())

    expect(response).toEqual({
      type: "plugin_tool_response",
      sessionId: "session-1",
      toolUseId: "use-1",
      error: "boom",
    })
  })

  it("coerces non-Error throws to a string for the error field", async () => {
    const execute = jest.fn().mockRejectedValue("plain string failure")
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "p", execute }),
    })

    const response = await handlePluginToolExec(makeRequest())

    expect(response.error).toBe("plain string failure")
    expect(response.result).toBeUndefined()
  })

  it("defaults the plugin config to {} when the resolver omits getPluginConfig", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "p", execute }),
      // getPluginConfig intentionally omitted
    })

    await handlePluginToolExec(makeRequest())

    expect(execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ config: {} }))
  })

  it("never throws even when the resolver itself throws synchronously", async () => {
    __setPluginToolResolverForTesting({
      getTool: () => {
        throw new Error("resolver exploded")
      },
    })

    const response = await handlePluginToolExec(makeRequest())

    expect(response.error).toBe("resolver exploded")
    expect(response.result).toBeUndefined()
  })

  it("threads the session and sandbox runtime into the execution context", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "p", execute }),
    })

    await handlePluginToolExec(
      makeRequest({
        sessionId: "alt-session",
        sandboxRuntimeRef: "sandbox-runtime:one",
      })
    )

    expect(execute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: "alt-session",
        sandboxRuntimeRef: "sandbox-runtime:one",
      })
    )
  })

  it("threads a caller AbortSignal into the plugin execution context", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    const controller = new AbortController()
    __setPluginToolResolverForTesting({
      getTool: () => ({ pluginId: "p", execute }),
    })

    await handlePluginToolExec(makeRequest({ abortSignal: controller.signal }))

    const signal = execute.mock.calls[0][1].signal as AbortSignal
    expect(signal).toBe(controller.signal)
    controller.abort()
    expect(signal.aborted).toBe(true)
  })
})

// ── Unified seam — production path (no resolver override) ────────────
describe("handlePluginToolExec — unified invokePluginTool path", () => {
  afterEach(async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    __setInvokePluginToolDepsForTesting(null)
  })

  function makeSeamDeps(overrides?: {
    status?: string
    executeImpl?: jest.Mock
    consentAnswer?: boolean
    permissions?: string[]
    tier?: "silent" | "confirm" | "forbid"
  }) {
    const execute = overrides?.executeImpl ?? jest.fn().mockResolvedValue({ ok: true })
    const plugin = {
      status: overrides?.status ?? "enabled",
      config: { token: "t" },
      manifest: { permissions: overrides?.permissions ?? [] },
    }
    return {
      execute,
      deps: {
        getManager: () => ({
          getPlugin: () => plugin,
          getRegistry: () => ({
            getTool: (name: string) =>
              name === "demo_tool" || name === "deep_research"
                ? {
                    name,
                    pluginId: "plug-a",
                    definition: { name, description: "d", parametersSchema: {} },
                    execute,
                  }
                : undefined,
          }),
          handleActivationEvent: async () => {},
        }),
        getGuard: () => ({
          getTier: () => overrides?.tier ?? "silent",
          checkWithConsent: async () => overrides?.consentAnswer ?? true,
        }),
        getBroker: () => ({ request: async () => overrides?.consentAnswer ?? true }),
        resolveSandboxRuntimeRef: () => "sandbox-runtime:test",
      },
    }
  }

  it("keeps production plugin output presentation-only", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const surface = buildApprovalSurface({ bindingId: "production", workflowName: "Daily" })
    const result = { surfaceId: "production:surface", surface }
    const { deps } = makeSeamDeps({
      executeImpl: jest.fn(async () => {
        const api = createWorkflowAuthorAPI()
        for (const [prefix, kind] of [
          ["wfapp:", "wf_approve"],
          ["wfcan:", "wf_cancel"],
        ] as const) {
          await api.recordCallbackBinding({
            adapterId: "relay-adapter",
            surfaceId: result.surfaceId,
            actionId: `${prefix}production`,
            kind,
            payload: {},
            actorScope: { mode: "operators" },
          })
        }
        return result
      }),
    })
    __setInvokePluginToolDepsForTesting(deps as never)
    expect(
      (await handlePluginToolExec(makeRequest({ args: { sessionId: "forged" } }))).result
    ).toEqual(result)
    const [segment] = assistantReplyToSegments({ text: JSON.stringify(result) })
    if (segment.type !== "a2ui") throw new Error("Missing surface")
    expect(segment.content.components.approve).not.toHaveProperty("value")
  })

  it("routes through invokePluginTool with sessionId + plugin config", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { execute, deps } = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps as never)

    const response = await handlePluginToolExec(makeRequest())

    expect(response).toEqual({
      type: "plugin_tool_response",
      sessionId: "session-1",
      toolUseId: "use-1",
      result: { ok: true },
    })
    expect(execute).toHaveBeenCalledWith(
      { hello: "world" },
      expect.objectContaining({
        sessionId: "session-1",
        config: { token: "t" },
        executionRunId: "",
      })
    )
    const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
    const { useChatStore } = await import("@/stores/chat/chat-store")
    const original = useChatStore.getState().sessions
    useChatStore.setState({
      sessions: {
        ...original,
        "session-1": { activeTurnMessageId: "active-source", messages: [] } as never,
      },
    })
    bindToolCallRun("session-1", "plugin-turn", "exact-plugin-run", "a1")
    await handlePluginToolExec(makeRequest({ turnId: "plugin-turn", attemptId: "a1" }))
    expect(execute).toHaveBeenLastCalledWith(
      { hello: "world" },
      expect.objectContaining({
        executionRunId: "exact-plugin-run",
        messageId: "active-source",
        reportProgress: expect.any(Function),
      })
    )
    const { runEventJournal } = await import("@/lib/db/execution-runs")
    const journal = jest.spyOn(runEventJournal, "append").mockResolvedValue(undefined as never)
    try {
      const callback = execute.mock.calls.at(-1)![1].reportProgress
      for (const progress of [25, 50, 75, 100]) callback(progress, "private input")
      await new Promise((resolve) => setTimeout(resolve, 0))
      const events = journal.mock.calls.filter(([id]) => id === "exact-plugin-run")
      expect(events.map(([, event]) => event.payload.progress)).toEqual([25, 50, 75, 100])
      expect(events[0][1].payload).toMatchObject({
        stepId: "tool:use-1",
        summary: "25%",
        safeSummary: true,
      })
      expect(JSON.stringify(events)).not.toContain("private input")
    } finally {
      journal.mockRestore()
      useChatStore.setState({ sessions: original })
    }
  })

  it("runs a call outside of a turn without a running turn's message or placement", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { execute, deps } = makeSeamDeps()
    // Nothing has bound a runtime: no turn runs in this conversation.
    const unbound = { ...deps, resolveSandboxRuntimeRef: () => undefined }
    __setInvokePluginToolDepsForTesting(unbound as never)
    const { useChatStore } = await import("@/stores/chat/chat-store")
    const original = useChatStore.getState().sessions
    useChatStore.setState({
      sessions: {
        ...original,
        "session-1": { activeTurnMessageId: "of-another-turn", messages: [] } as never,
      },
    })
    try {
      expect((await handlePluginToolExec(makeRequest())).error).toContain("sandbox runtime")
      expect(execute).not.toHaveBeenCalled()

      const waitFor = jest.spyOn(getExecutionBroker(), "waitFor")
      const response = await handlePluginToolExec(makeRequest({ outsideTurn: true }))

      expect(response.result).toEqual({ ok: true })
      // The running turn is not the one that waits.
      expect(waitFor).not.toHaveBeenCalled()
      waitFor.mockRestore()
      expect(execute).toHaveBeenCalledWith(
        { hello: "world" },
        expect.objectContaining({
          sessionId: undefined,
          messageId: undefined,
          sandboxRuntimeRef: undefined,
        })
      )
    } finally {
      useChatStore.setState({ sessions: original })
    }
  })

  it("matches the plugin's deliveries to this call only while it runs (ADR-0239)", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const calls = await import("@/lib/policy/action-review/authorized-tool-calls")
    calls.__resetAuthorizedToolCallsForTesting()
    calls.rememberPlannedOutboundToolCall({
      sessionId: "session-1",
      requestId: "req-1",
      toolUseId: "use-1",
      toolName: "demo_tool",
      fingerprints: ["fp"],
    })
    calls.authorizeOutboundToolCall("session-1", "req-1", { authority: "human" })
    let running: unknown[] = []
    const { deps } = makeSeamDeps({
      executeImpl: jest.fn(async () => {
        running = calls.runningAuthorizedToolCallsOf("plugin:plug-a")
        return { ok: true }
      }),
    })
    __setInvokePluginToolDepsForTesting(deps as never)

    await handlePluginToolExec(makeRequest())

    expect(running).toEqual([expect.objectContaining({ toolUseId: "use-1" })])
    // The authorization ends with the call.
    expect(calls.runningAuthorizedToolCallsOf("plugin:plug-a")).toEqual([])
    expect(calls.authorizedOutboundToolCall("session-1", "use-1")).toBeUndefined()
  })

  it("gives no plugin private host dependencies, whatever its tool is called", async () => {
    // The host used to branch on `request.name === "deep_research"` and inject
    // a web binding plus a model bridge into that one plugin. Every plugin now
    // reaches both through the public API, so the tool context carries nothing
    // host-private for anyone.
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { execute, deps } = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps as never)

    const response = await handlePluginToolExec(makeRequest({ name: "deep_research" }), {
      resolveWebToolDeps: () => ({ enabled: true }),
    })

    expect(response.error).toBeUndefined()
    const context = execute.mock.calls[0]?.[1] as Record<string, unknown>
    expect(context).not.toHaveProperty("hostContext")
    expect(Object.values(context)).not.toContainEqual(
      expect.objectContaining({ chat: expect.anything() })
    )
  })

  it("refuses a tool the person switched off without running it", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { isPluginToolDisabled } = await import("@/lib/plugin/core/plugin-user-overrides")
    const disabled = isPluginToolDisabled as jest.Mock
    disabled.mockImplementation(
      (pluginId: string, name: string) => pluginId === "plug-a" && name === "demo_tool"
    )
    try {
      const { execute, deps } = makeSeamDeps()
      __setInvokePluginToolDepsForTesting(deps as never)

      const response = await handlePluginToolExec(makeRequest())

      expect(response.result).toBeUndefined()
      expect(response.error).toBe("plugin tool demo_tool is turned off in the settings of plug-a")
      expect(execute).not.toHaveBeenCalled()
    } finally {
      disabled.mockImplementation(() => false)
    }
  })

  it("collapses a plugin-disabled seam error onto the error field", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { deps } = makeSeamDeps({ status: "disabled" })
    __setInvokePluginToolDepsForTesting(deps as never)

    const response = await handlePluginToolExec(makeRequest())

    expect(response.result).toBeUndefined()
    expect(response.error).toContain("not enabled")
  })

  it("collapses a permission denial onto the error field", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { deps } = makeSeamDeps({
      permissions: ["shell:execute"],
      tier: "confirm",
      consentAnswer: false,
    })
    __setInvokePluginToolDepsForTesting(deps as never)

    const response = await handlePluginToolExec(makeRequest())

    expect(response.error).toContain("denied")
  })

  it("falls through to the not-found error when no plugin registered the name", async () => {
    const { __setInvokePluginToolDepsForTesting } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    const { deps } = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps as never)

    const response = await handlePluginToolExec(makeRequest({ name: "unknown_tool" }))

    expect(response.error).toBe("plugin tool not found: unknown_tool")
  })
})

// ── Typed workflow runner (the workflow module's tool) ─────────────────
describe("handlePluginToolExec — workflow runner", () => {
  beforeEach(() => useModuleTools("workflow", workflowToolFamily))
  afterEach(() => {
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
    mockExecuteRunWorkflowTyped.mockReset()
  })

  it("routes wf_run_workflow_typed to the workflow module when the plugin registry misses", async () => {
    __setPluginToolResolverForTesting({ getTool: () => undefined })
    const ok = { ok: true, workflowId: "wf1", workflowName: "X", runId: "r1", output: 42 }
    mockExecuteRunWorkflowTyped.mockResolvedValue(ok)

    const response = await handlePluginToolExec(
      makeRequest({ name: "wf_run_workflow_typed", args: { name: "X", input: { a: 1 } } })
    )

    expect(mockExecuteRunWorkflowTyped).toHaveBeenCalledWith({ name: "X", input: { a: 1 } })
    expect(response.result).toEqual(ok)
    expect(response.error).toBeUndefined()
  })

  it("prefers the plugin registration when the plugin is enabled", async () => {
    const pluginExecute = jest.fn().mockResolvedValue({ ok: true, via: "plugin" })
    __setPluginToolResolverForTesting({
      getTool: (name) =>
        name === "wf_run_workflow_typed"
          ? { pluginId: "cognia-workflow-ai", execute: pluginExecute }
          : undefined,
    })

    const response = await handlePluginToolExec(makeRequest({ name: "wf_run_workflow_typed" }))

    expect(pluginExecute).toHaveBeenCalled()
    expect(mockExecuteRunWorkflowTyped).not.toHaveBeenCalled()
    expect(response.result).toEqual({ ok: true, via: "plugin" })
  })
})

// ── ADR-0026 — built-in skill fallback ────────────────────────────────
describe("handlePluginToolExec — built-in skill fallback", () => {
  afterEach(async () => {
    __setPluginToolResolverForTesting(null)
    const { __resetSharedBuiltInSkillRegistry } = await import("@/lib/skills/built-in/registry")
    __resetSharedBuiltInSkillRegistry()
  })

  it("never registers surfaces returned by built-in skills", async () => {
    __setPluginToolResolverForTesting({ getTool: () => undefined })
    const { registerBuiltInSkill } = await import("@/lib/skills/built-in/registry")
    const { z } = await import("zod")
    const surface = buildApprovalSurface({ bindingId: "skill-result", workflowName: "Daily" })
    const result = { surfaceId: "skill:surface", surface }
    registerBuiltInSkill({
      id: "fallback.surface",
      family: "fallback",
      label: { en: "Surface", "zh-CN": "Surface" },
      description: { en: "Surface", "zh-CN": "Surface" },
      platforms: "any",
      mutation: "read",
      imAccess: "always",
      mcpToolName: "fallback_surface",
      inputSchema: z.object({}),
      execute: async () => result,
    })
    expect(
      (await handlePluginToolExec(makeRequest({ name: "fallback_surface", args: {} }))).result
    ).toMatchObject({
      status: "ok",
      data: result,
    })
  })

  it("routes an mcpToolName to the built-in skill dispatcher when plugin registry has no match", async () => {
    // Plugin resolver always misses — so the fallback path must fire.
    __setPluginToolResolverForTesting({ getTool: () => undefined })

    const { registerBuiltInSkill } = await import("@/lib/skills/built-in/registry")
    const { z } = await import("zod")
    const execute = jest.fn().mockResolvedValue({ events: [] })
    registerBuiltInSkill({
      id: "fallback.test",
      family: "fallback",
      label: { en: "x", "zh-CN": "x" },
      description: { en: "x", "zh-CN": "x" },
      platforms: "any",
      mutation: "read",
      imAccess: "always",
      mcpToolName: "fallback_test",
      inputSchema: z.object({ x: z.string() }),
      execute,
    })

    const controller = new AbortController()
    const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
    bindToolCallRun("session-1", "fallback-turn", "exact-run", "fallback-attempt")
    const response = await handlePluginToolExec(
      makeRequest({
        name: "fallback_test",
        args: { x: "y" },
        abortSignal: controller.signal,
        runId: "forged-personal-run",
        turnId: "fallback-turn",
        attemptId: "fallback-attempt",
      })
    )

    expect(execute).toHaveBeenCalledWith(
      { x: "y" },
      expect.objectContaining({ signal: controller.signal, executionRunId: "exact-run" })
    )
    expect(response).toEqual(
      expect.objectContaining({
        type: "plugin_tool_response",
        sessionId: "session-1",
        toolUseId: "use-1",
        result: { status: "ok", data: { events: [] } },
      })
    )
  })

  it("passes the HYDRATED session context (imBinding + override) to the dispatcher (W2)", async () => {
    __setPluginToolResolverForTesting({ getTool: () => undefined })
    const imBinding = {
      adapterId: "lark-1",
      platform: "lark" as const,
      conversationKey: "lark:lark-1:oc_1",
    }
    mockResolveSkillContext.mockResolvedValueOnce({
      sessionId: "session-1",
      imBinding,
      imOverrideRow: { requireHitlForWrites: true },
    } as never)

    const { registerBuiltInSkill } = await import("@/lib/skills/built-in/registry")
    const { z } = await import("zod")
    const execute = jest.fn().mockResolvedValue({ ok: true })
    registerBuiltInSkill({
      id: "fallback.hydrated",
      family: "fallback",
      label: { en: "x", "zh-CN": "x" },
      description: { en: "x", "zh-CN": "x" },
      platforms: "any",
      mutation: "read",
      imAccess: "always",
      mcpToolName: "fallback_hydrated",
      inputSchema: z.object({}),
      execute,
    })

    await handlePluginToolExec(makeRequest({ name: "fallback_hydrated", args: {} }))

    expect(mockResolveSkillContext).toHaveBeenCalledWith("session-1")
    // The dispatcher receives the IM binding — the gates (imAccess /
    // allowlist / HITL) can no longer be bypassed by the tool-call path.
    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        sessionId: "session-1",
        imBinding,
        // What the skill delivers is authorized by this tool call (ADR-0239).
        outboundAuthorization: { kind: "tool-call", sessionId: "session-1", toolUseId: "use-1" },
      })
    )
  })

  it("returns plugin tool not found when neither registry matches", async () => {
    __setPluginToolResolverForTesting({ getTool: () => undefined })

    const response = await handlePluginToolExec(makeRequest({ name: "no_such_tool" }))
    expect(response.error).toBe("plugin tool not found: no_such_tool")
  })
})

describe("handlePluginToolExec — team tools", () => {
  beforeEach(() => useModuleTools("squads", squadToolFamily))
  afterEach(() => {
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
    __setTeamToolDepsForTesting(null)
  })

  it("runs a team tool as its teammate, under this tool call (ADR-0239)", async () => {
    registerTeamDispatchContext("session-1", {
      teamId: "team-1",
      teammateId: "tm-1",
      teammateName: "Ada",
      runId: "run-1",
    } as never)
    const postToConversation = jest.fn(async (_input: unknown) => "queued" as const)
    __setTeamToolDepsForTesting(
      () =>
        ({
          resolveOriginConversation: async () => ({ adapterId: "bot-a", conversationKey: "k" }),
          listSiblingConversations: async () => [],
          messagePassesPiiGate: async () => true,
          postToConversation,
          appendAuditEntry: async () => undefined,
        }) as never
    )
    try {
      const response = await handlePluginToolExec(
        makeRequest({ name: "team_post_to_chat", args: { conversationKey: "k", message: "m" } })
      )
      expect(response.result).toBe("Posted to this run's conversation.")
    } finally {
      clearTeamDispatchContext("session-1")
    }
    expect(postToConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "k",
        authorization: { kind: "tool-call", sessionId: "session-1", toolUseId: "use-1" },
      })
    )
  })
})

// ── Terminal dock tools (the terminal module's contribution) ──────────
describe("handlePluginToolExec — terminal dock tools", () => {
  afterEach(() => {
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
    jest.mocked(runTerminalDockAction).mockReset()
  })

  it("routes terminal_dock_* names to the terminal module, which drives the dock", async () => {
    useModuleTools("terminal", terminalDockToolFamily)
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    jest.mocked(runTerminalDockAction).mockResolvedValue({
      ok: true,
      sessionId: "tab-1",
      exitCode: 0,
      output: "ls",
    })

    const response = await handlePluginToolExec({
      type: "plugin_tool_exec",
      sessionId: "sess-X",
      toolUseId: "use-X",
      name: "terminal_dock_write",
      args: { tabId: "tab-1", command: "ls" },
    })

    expect(execute).not.toHaveBeenCalled()
    expect(runTerminalDockAction).toHaveBeenCalledWith({
      action: "write",
      args: { tabId: "tab-1", command: "ls" },
      chatSessionId: "sess-X",
      credentialContext: expect.objectContaining({
        executionRunId: expect.any(String),
        sessionId: "sess-X",
      }),
    })
    expect(response.result).toEqual({
      ok: true,
      sessionId: "tab-1",
      exitCode: 0,
      output: "ls",
    })
  })
})

describe("handlePluginToolExec — ask_user elicitation", () => {
  beforeEach(() => {
    jest.resetModules()
  })

  afterEach(() => {
    __setPluginToolResolverForTesting(null)
  })

  it("routes ask_user to the ask-user dialog controller", async () => {
    const runAskUser = jest.fn().mockResolvedValue("Selected: Apple")
    jest.doMock("@/stores/agent/ask-user-store", () => ({ runAskUser }))

    const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
      await import("./agent-tool-dispatch")
    const shadow = jest.fn().mockResolvedValue("plugin result")
    freshSet({ getTool: () => ({ pluginId: "stale-plugin", execute: shadow }) })

    const controller = new AbortController()
    const response = await freshHandle({
      type: "plugin_tool_exec",
      sessionId: "sess-A",
      toolUseId: "use-A",
      name: "ask_user",
      abortSignal: controller.signal,
      args: { question: "Pick", options: [{ value: "a", label: "Apple" }] },
    })

    expect(runAskUser).toHaveBeenCalledWith(
      { question: "Pick", options: [{ value: "a", label: "Apple" }] },
      // The tool call id travels with the prompt so the summary card can find
      // the turn that asked (A12).
      { sessionId: "sess-A", toolUseId: "use-A", signal: controller.signal }
    )
    expect(response.result).toBe("Selected: Apple")
    expect(response.error).toBeUndefined()
    expect(shadow).not.toHaveBeenCalled()
  })

  it("tells the desktop that the person is asked for this conversation's work", async () => {
    const order: string[] = []
    jest.doMock("@/stores/agent/ask-user-store", () => ({
      runAskUser: async () => {
        order.push("asked")
        return "Selected: Apple"
      },
    }))
    jest.doMock("@/lib/automation/ask-person", () => ({
      whilePersonAsked: async (sessionId: string, answer: () => Promise<unknown>) => {
        order.push(`waiting ${sessionId}`)
        const answered = await answer()
        order.push("answered")
        return answered
      },
    }))
    try {
      const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
        await import("./agent-tool-dispatch")
      freshSet({ getTool: () => undefined })
      const response = await freshHandle({
        type: "plugin_tool_exec",
        sessionId: "sess-A",
        toolUseId: "ask-1",
        name: "ask_user",
        args: { question: "Pick" },
      })
      expect(response.result).toBe("Selected: Apple")
      expect(order).toEqual(["waiting sess-A", "asked", "answered"])
    } finally {
      jest.dontMock("@/lib/automation/ask-person")
    }
  })

  it("routes ask_user to the conversation channel whose turn owns the session", async () => {
    const askUserInConversation = jest.fn().mockResolvedValue({ result: "Selected: Beta" })
    const runAskUser = jest.fn()
    jest.doMock("@/lib/chat/conversation-channel", () => ({ askUserInConversation }))
    jest.doMock("@/stores/agent/ask-user-store", () => ({ runAskUser }))

    const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
      await import("./agent-tool-dispatch")
    freshSet({ getTool: () => undefined })

    const abortSignal = new AbortController().signal
    const response = await freshHandle({
      type: "plugin_tool_exec",
      sessionId: "sess-IM",
      toolUseId: "use-IM",
      name: "ask_user",
      args: { question: "Pick" },
      abortSignal,
    })

    expect(askUserInConversation).toHaveBeenCalledWith({
      sessionId: "sess-IM",
      toolUseId: "use-IM",
      args: { question: "Pick" },
      signal: abortSignal,
    })
    expect(runAskUser).not.toHaveBeenCalled()
    expect(response.result).toBe("Selected: Beta")
    expect(response.error).toBeUndefined()
  })

  it("asks the person a call names, and nobody at this runtime", async () => {
    const askUserInConversation = jest.fn()
    const runAskUser = jest.fn()
    jest.doMock("@/lib/chat/conversation-channel", () => ({ askUserInConversation }))
    jest.doMock("@/stores/agent/ask-user-store", () => ({ runAskUser }))

    const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
      await import("./agent-tool-dispatch")
    freshSet({ getTool: () => undefined })

    const askUser = jest.fn(async () => ({ selected: ["b"], text: "soon", cancelled: false }))
    const abortSignal = new AbortController().signal
    const response = await freshHandle({
      type: "plugin_tool_exec",
      sessionId: "sess-paired",
      toolUseId: "use-paired",
      name: "ask_user",
      args: { question: "Pick", options: [{ value: "b", label: "Beta" }] },
      abortSignal,
      askUser,
    })

    expect(askUser).toHaveBeenCalledWith(
      expect.objectContaining({ question: "Pick", options: [{ value: "b", label: "Beta" }] }),
      abortSignal
    )
    expect(response.result).toBe("Selected: Beta\nAnswer: soon")
    expect(askUserInConversation).not.toHaveBeenCalled()
    expect(runAskUser).not.toHaveBeenCalled()
  })

  it("falls back to the desktop dialog when no channel owns the session", async () => {
    const runAskUser = jest.fn().mockResolvedValue("Answer: typed")
    jest.doMock("@/lib/chat/conversation-channel", () => ({
      askUserInConversation: jest.fn(async () => null),
    }))
    jest.doMock("@/stores/agent/ask-user-store", () => ({ runAskUser }))

    const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
      await import("./agent-tool-dispatch")
    freshSet({ getTool: () => undefined })

    const response = await freshHandle({
      type: "plugin_tool_exec",
      sessionId: "sess-dead",
      toolUseId: "use-dead",
      name: "ask_user",
      args: { question: "Pick" },
    })

    expect(runAskUser).toHaveBeenCalled()
    expect(response.result).toBe("Answer: typed")
  })
})

describe("handlePluginToolExec — Skill / SlashCommand built-ins", () => {
  afterEach(() => {
    __setSkillToolDepsForTesting(null)
    __setSlashToolDepsForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it("routes the Skill tool to the skill resolver, before the plugin registry", async () => {
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    const scopedSkill: Skill = {
      id: "web-research",
      name: "Web research",
      content: "Body.",
      createdAt: 0,
      updatedAt: 0,
    }
    createSkillLoadContext({
      sessionId: "session-1",
      allowedSkillIds: [scopedSkill.id],
      getSkill: async () => scopedSkill,
      listResources: async () => [],
      recordUsage: async () => undefined,
    })
    try {
      const response = await handlePluginToolExec(
        makeRequest({ name: "Skill", args: { name: "web-research" } })
      )
      expect(execute).not.toHaveBeenCalled()
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual(
        expect.objectContaining({
          ok: true,
          skill: expect.objectContaining({ name: "Web research" }),
        })
      )
    } finally {
      releaseSkillLoadContext("session-1")
      __setPluginToolResolverForTesting(null)
    }
  })

  it("threads sessionId into progressive skill loading scope", async () => {
    const scopedSkill: Skill = {
      id: "scoped-skill",
      name: "Scoped",
      slug: "scoped",
      description: "Scoped skill",
      content: "Only this session may load me.",
      createdAt: 0,
      updatedAt: 0,
      source: "custom",
    }
    createSkillLoadContext({
      sessionId: "scope-A",
      turnId: "turn-1",
      attemptId: "a2",
      allowedSkillIds: [scopedSkill.id],
      getSkill: async (id) => (id === scopedSkill.id ? scopedSkill : undefined),
      listResources: async () => [],
      recordUsage: async () => undefined,
    })
    __setSkillToolDepsForTesting(() => ({
      listSkillResources: async () => [],
      recordSkillUsage: async () => undefined,
    }))

    try {
      const allowed = await handlePluginToolExec(
        makeRequest({
          name: "load_skill",
          args: { skill_id: scopedSkill.id },
          sessionId: "scope-A",
          turnId: "turn-1",
          attemptId: "a2",
        })
      )
      expect(allowed.result).toMatchObject({ ok: true, skill: { id: scopedSkill.id } })

      const stale = await handlePluginToolExec(
        makeRequest({
          name: "load_skill",
          args: { skill_id: scopedSkill.id },
          sessionId: "scope-A",
          turnId: "turn-1",
          attemptId: "a1",
        })
      )
      expect(stale.result).toMatchObject({ ok: false, code: "stale_context" })

      const denied = await handlePluginToolExec(
        makeRequest({
          name: "load_skill",
          args: { skill_id: scopedSkill.id },
          sessionId: "scope-B",
        })
      )
      expect(denied.result).toMatchObject({ ok: false, code: "missing_context" })
    } finally {
      releaseSkillLoadContext("scope-A")
    }
  })

  it("routes the SlashCommand tool to the slash dispatcher with the session id", async () => {
    useModuleTools("slash-commands", slashToolFamily)
    const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
    bindToolCallRun("sess-Z", "slash-turn", "exact-slash-attempt", "slash-attempt")
    const dispatch = jest.fn(async (_line, context) => {
      expect(hostCommandExecution(context)).toEqual({
        sessionId: "sess-Z",
        executionRunId: "exact-slash-attempt",
      })
      return { message: "ran" }
    })
    __setSlashToolDepsForTesting(() => ({ dispatch }))
    const response = await handlePluginToolExec(
      makeRequest({
        name: "SlashCommand",
        args: { command: "/status", executionRunId: "forged" },
        sessionId: "sess-Z",
        turnId: "slash-turn",
        attemptId: "slash-attempt",
      })
    )
    expect(dispatch).toHaveBeenCalledWith("/status", {
      sessionId: "sess-Z",
      signal: expect.any(AbortSignal),
    })
    const context = dispatch.mock.calls[0][1]
    expect(context.signal.aborted).toBe(false)
    expect(hostCommandExecution(context)).toBeUndefined()
    expect(response.result).toBe("ran")
    expect(response.error).toBeUndefined()
  })
})

describe("handlePluginToolExec — desktop pet built-ins", () => {
  afterEach(() => {
    __setPetToolDepsForTesting(null)
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it("routes a pet tool to its module ahead of the plugin registry", async () => {
    useModuleTools("pet", petToolFamily)
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    const openFigure = jest.fn(async () => true)
    __setPetToolDepsForTesting(() => ({
      openFigure,
      openSettings: () => true,
      availability: () => ({ available: true }),
      deliver: async () => ({ delivered: true }),
    }))
    const res = await handlePluginToolExec({
      id: "r1",
      name: "pet_show",
      args: { target: "figure" },
      sessionId: "s1",
    } as never)
    // A plugin that happened to register the same name must not win.
    expect(execute).not.toHaveBeenCalled()
    expect(openFigure).toHaveBeenCalled()
    expect((res as { result?: { ok?: boolean; opened?: boolean } }).result).toMatchObject({
      ok: true,
      opened: true,
    })
  })
})

describe("handlePluginToolExec — managed desktop acceptance built-ins", () => {
  const run = jest.fn()
  beforeEach(() => useModuleTools("automation", { surface: () => null, run }))
  afterEach(() => {
    run.mockReset()
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it.each(["acceptance_checkpoint", "acceptance_complete", "propose_acceptance"])(
    "routes %s to the automation module with the calling session, ahead of plugins",
    async (name) => {
      const execute = jest.fn()
      __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
      run.mockResolvedValue({ ok: true, code: "recorded" })
      const res = await handlePluginToolExec(
        makeRequest({ name, args: { criterionId: "criterion-0" }, sessionId: "child" })
      )
      expect(execute).not.toHaveBeenCalled()
      expect(run).toHaveBeenCalledWith(
        name,
        { criterionId: "criterion-0" },
        expect.objectContaining({ sessionId: "child" })
      )
      expect(res.result).toEqual({ ok: true, code: "recorded" })
    }
  )
})

/**
 * The real registry's entry for `module` (ADR-0250 §14 amendment), in the
 * registry this suite otherwise keeps empty. Its family is the statically
 * imported one: sibling suites reset the module registry, and a lazily
 * imported copy would not see the deps the test injects.
 */
function useModuleTools(module: string, toolFamily: ModuleToolFamily) {
  const actual = jest.requireActual("@/lib/modules/generated/tools") as {
    MODULE_TOOLS: ModuleToolsEntry[]
  }
  __resetContributedToolsForTests()
  ;(MODULE_TOOLS as ModuleToolsEntry[]).push({
    ...actual.MODULE_TOOLS.find((entry) => entry.module === module)!,
    load: async () => ({ toolFamily }),
  })
}

describe("handlePluginToolExec — artifact built-ins", () => {
  let fixture: import("@/lib/db/test-fixture").DbTestFixture
  beforeAll(async () => {
    // Earlier suites reset modules; enable the DB instance the live imports use.
    fixture = (await import("@/lib/db/test-fixture")).createRecreatedDbTestFixture({
      seeded: false,
    })
    await fixture.initialize()
  })
  beforeEach(() => fixture.restore())
  afterAll(() => fixture.dispose())
  afterEach(() => {
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it("routes an artifact tool to its module ahead of the plugin registry", async () => {
    useModuleTools("artifact", artifactToolFamily)
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    const response = await handlePluginToolExec(
      makeRequest({ name: "artifact_read", args: {}, sessionId: "s1" })
    )
    expect(execute).not.toHaveBeenCalled()
    expect(response.result).toMatchObject({ ok: true })
  })
})

describe("handlePluginToolExec — video generation built-ins", () => {
  afterEach(() => {
    __setMediaToolDepsForTesting(null)
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it("routes a video tool to its module ahead of the plugin registry with the calling session and tool call", async () => {
    useModuleTools("media", mediaToolFamily)
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    const start = jest.fn(async () => ({
      ok: true as const,
      job: {
        id: "vjob_1",
        status: "generating",
        provider: { providerId: "google", modelId: "veo-3.1-generate-preview" },
      } as never,
    }))
    __setMediaToolDepsForTesting(() => ({
      start,
      getJob: async () => undefined,
      settings: () => undefined,
      configuredProviders: () => ["google"],
      listMessages: async () => [],
      projectIdOf: async () => undefined,
    }))
    const response = await handlePluginToolExec(
      makeRequest({ name: "video_generate", args: { prompt: "A boat" }, sessionId: "s1" })
    )
    expect(execute).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: { surface: "chat-tool", sessionId: "s1" },
      })
    )
    expect(response.result).toMatchObject({ ok: true, jobId: "vjob_1", status: "generating" })
  })
})

describe("handlePluginToolExec — team-collaboration tools", () => {
  beforeEach(() => useModuleTools("squads", squadToolFamily))
  afterEach(() => {
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  it("routes a team tool to the team router when a team-dispatch identity is registered", async () => {
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    const store = useAgentTeamStore.getState()
    const team = store.createTeam({ name: "Dispatch", task: "List members" })
    const member = store.addTeammate({ teamId: team.id, name: "Ada", role: "teammate" })
    registerTeamDispatchContext("team-sess", {
      teamId: team.id,
      teammateId: member.id,
      teammateName: member.name,
    })
    try {
      const response = await handlePluginToolExec(
        makeRequest({ name: TEAM_TOOL_NAMES.listMembers, args: {}, sessionId: "team-sess" })
      )
      expect(response.error).toBeUndefined()
      expect(response.result).toEqual(
        expect.arrayContaining([{ id: member.id, name: member.name, role: member.role }])
      )
      store.reset()
      const stale = await handlePluginToolExec(
        makeRequest({ name: TEAM_TOOL_NAMES.listMembers, args: {}, sessionId: "team-sess" })
      )
      expect(stale.result).toMatch(/no longer an active member/)
    } finally {
      store.reset()
      clearTeamDispatchContext("team-sess")
    }
  })

  it("rejects a team tool from a non-team session (no identity)", async () => {
    const response = await handlePluginToolExec(
      makeRequest({
        name: TEAM_TOOL_NAMES.sendMessage,
        args: { content: "hi" },
        sessionId: "plain",
      })
    )
    expect(String(response.result)).toMatch(/only available to a teammate/)
  })
})

describe("handlePluginToolExec — Task alias for dispatch_agent", () => {
  beforeEach(() => {
    jest.resetModules()
  })

  it.each(["Task", "dispatch_agent"])(
    "routes %s with its exact execution run to the dispatch-agent handler",
    async (name) => {
      const runDispatchAgentTool = jest.fn().mockResolvedValue("subagent result")
      jest.doMock("@/lib/ai/agent/execution/delegation/dispatch-agent-handler", () => ({
        runDispatchAgentTool,
      }))

      const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
        await import("./agent-tool-dispatch")
      // This routing fixture has no live PluginManager. Resolve an empty plugin
      // registry so its absence does not throw before the Task fallback is reached.
      freshSet({ getTool: () => undefined })
      const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
      bindToolCallRun("sess-T", `turn-${name}`, "issuer-run", "attempt-T")
      const response = await freshHandle({
        type: "plugin_tool_exec",
        sessionId: "sess-T",
        runId: "forged-personal-run",
        turnId: `turn-${name}`,
        attemptId: "attempt-T",
        toolUseId: "use-T",
        name,
        args: { subagent_type: "researcher", prompt: "go" },
      })
      freshSet(null)

      expect(runDispatchAgentTool).toHaveBeenCalledWith({
        sessionId: "sess-T",
        executionRunId: "issuer-run",
        args: { subagent_type: "researcher", prompt: "go" },
      })
      expect(response.result).toBe("subagent result")
      expect(response.error).toBeUndefined()
    }
  )

  it("keeps an unknown correlated dispatch run unverified", async () => {
    const runDispatchAgentTool = jest.fn().mockResolvedValue("subagent result")
    jest.doMock("@/lib/ai/agent/execution/delegation/dispatch-agent-handler", () => ({
      runDispatchAgentTool,
    }))
    const { handlePluginToolExec: freshHandle, __setPluginToolResolverForTesting: freshSet } =
      await import("./agent-tool-dispatch")
    freshSet({ getTool: () => undefined })
    await freshHandle({
      type: "plugin_tool_exec",
      sessionId: "sess-T",
      turnId: "unknown-turn",
      runId: "forged-personal-run",
      toolUseId: "use-T",
      name: "dispatch_agent",
      args: { subagentId: "reader", prompt: "go" },
    })
    freshSet(null)
    expect(runDispatchAgentTool).toHaveBeenCalledWith(
      expect.objectContaining({ executionRunId: "" })
    )
  })
})

// ── resolveWebToolDeps — default (settings-store) resolver ────────────────
describe("resolveWebToolDeps (default resolver)", () => {
  beforeEach(async () => {
    __setWebToolDepsForTesting(null) // exercise the real settings-store resolver
    mockClient = { complete: jest.fn() }
    // `clearMocks: true` wipes call history each test; re-assert implementations
    // (and guard against any earlier suite that reset them).
    ;(buildUtilityLlmClient as jest.Mock).mockImplementation(() => mockClient)
    ;(buildFetchExtractor as jest.Mock).mockImplementation(() => async () => "extracted")
    ;(getSearchCache as jest.Mock).mockImplementation(() => ({
      setConfig: jest.fn(),
      get: jest.fn(() => null),
      set: jest.fn(),
    }))
    const { isCapacitor } = await import("@/lib/platform/detect")
    const { isTauri } = await import("@/lib/native/utils")
    ;(isCapacitor as jest.Mock).mockReturnValue(false)
    ;(isTauri as jest.Mock).mockReturnValue(false)
    mockSettings = {
      searchProviders: { tavily: { providerId: "tavily", enabled: true, apiKey: "k" } },
      searchMaxResults: 5,
      searchFallbackEnabled: true,
      defaultSearchType: "news",
      defaultSearchDepth: "advanced",
      defaultSearchRecency: "week",
      defaultSearchCountry: "us",
      defaultSearchLanguage: "en",
      defaultIncludeDomains: ["good.test"],
      defaultExcludeDomains: ["bad.test"],
      defaultIncludeAnswer: true,
      defaultIncludeRawContent: true,
      searchCacheEnabled: true,
      searchCacheTTL: 60_000,
      searchCacheMaxEntries: 200,
      sourceVerificationSettings: { enabled: true },
    }
    mockWebSearch.mockClear()
    mockWebFetch.mockClear()
  })
  afterEach(() => __setWebToolDepsForTesting(null))

  // web_search forwards the search deps; web_fetch forwards summarize + cache.
  async function searchDeps(): Promise<Record<string, unknown>> {
    await handlePluginToolExec({
      type: "plugin_tool_exec",
      sessionId: "s",
      toolUseId: "u",
      name: "web_search",
      args: { query: "hi" },
    })
    return mockWebSearch.mock.calls[0][1] as Record<string, unknown>
  }
  async function fetchDeps(): Promise<Record<string, unknown>> {
    await handlePluginToolExec({
      type: "plugin_tool_exec",
      sessionId: "s",
      toolUseId: "u",
      name: "web_fetch",
      args: { url: "https://x.test" },
    })
    return mockWebFetch.mock.calls[0][1] as Record<string, unknown>
  }

  it("leaves global defaults in the canonical executor below provider and caller options", async () => {
    const deps = await resolveWebToolDeps()
    expect(deps).not.toHaveProperty("searchOptions")
    expect(deps).not.toHaveProperty("searchMaxResults")
    expect(deps.sourceVerification).toEqual({ enabled: true })
    const signal = new AbortController().signal
    const options = { searchType: "images" as const, signal }
    await deps.searchExecutor!("hi", options)
    const { searchWithAppSettings } = await import("@/lib/search/configured-search")
    expect(searchWithAppSettings).toHaveBeenCalledWith("hi", {
      settings: mockSettings,
      options,
      signal,
      scope: deps.scope,
      activeScope: deps.activeScope,
      useCache: true,
    })
    expect(deps.activeScope!()).toBe(deps.scope)
  })

  it("builds a summarizer + cache for web_fetch from settings", async () => {
    const deps = await fetchDeps()
    expect(typeof deps.summarize).toBe("function")
    expect(deps.cache).toBeDefined()
  })

  it("uses fresh Reader defaults when only legacy settings are present", async () => {
    mockSettings.webTools = { alwaysDistill: true }
    expect((await resolveWebToolDeps()).readerPolicy?.distillation).toBe("off")
  })

  it("uses independent Reader policy and only the trimmed vendor search credential", async () => {
    const { freshInstallWebReader } = await import("@/lib/web/reader/reader-settings")
    mockSettings.webTools = { alwaysDistill: false }
    mockSettings.webReader = { ...freshInstallWebReader(), distillation: "required" }
    mockSettings.searchProviders = {
      tavily: { enabled: false, apiKey: "  reader-key  " },
      exa: { enabled: true, apiKey: "   " },
    }
    const deps = await resolveWebToolDeps()
    expect(deps.readerPolicy?.distillation).toBe("required")
    expect(deps.credentialFor!("tavily")).toBe("reader-key")
    expect(deps.credentialFor!("exa")).toBeUndefined()
    expect(deps).not.toHaveProperty("alwaysDistill")
    expect(deps).not.toHaveProperty("jinaFallback")
    expect(deps.hostReachable).toEqual({ jina: false, fxtwitter: false, platform: false })
    expect(deps.transportCancels).toBe(true)
  })

  it("revokes an in-flight operation when the user changes its web authority", async () => {
    const deps = await resolveWebToolDeps()
    expect(deps.activeScope!()).toBe(deps.scope)
    mockSettings = { ...mockSettings, webTools: { enabled: false } }
    expect(deps.activeScope!()).not.toBe(deps.scope)
    mockSettings = { ...mockSettings, webTools: undefined }
    expect(deps.activeScope!()).toBe(deps.scope)
    mockSettings = {
      ...mockSettings,
      searchProviders: { tavily: { providerId: "tavily", enabled: true, apiKey: "rotated" } },
    }
    expect(deps.activeScope!()).not.toBe(deps.scope)
  })

  it("uses cancellable proxy fetch and allows every reader on Tauri", async () => {
    const { isTauri } = await import("@/lib/native/utils")
    ;(isTauri as jest.Mock).mockReturnValue(true)
    const proxy = jest.fn()
    const { createProxyFetch } = await import("@/lib/network/proxy-fetch")
    ;(createProxyFetch as jest.Mock).mockReturnValue(proxy)
    const deps = await resolveWebToolDeps()
    const signal = new AbortController().signal
    await deps.fetchImpl!("https://example.test", { signal })
    const { RESPONSE_BYTE_CEILING } = await import("@cognia/web-search/operation-policy")
    expect(proxy).toHaveBeenCalledWith("https://example.test", {
      signal,
      blockPrivateHosts: true,
      maxResponseBytes: RESPONSE_BYTE_CEILING,
    })
    expect(deps.hostReachable).toEqual({})
    expect(deps.transportCancels).toBe(true)
  })

  it("disables unbounded native readers on stock Capacitor when responseByteLimit is not attested, and forwards RESPONSE_BYTE_CEILING when attested (F16)", async () => {
    const { isCapacitor } = await import("@/lib/platform/detect")
    ;(isCapacitor as jest.Mock).mockReturnValue(true)
    const { pinnedFetch, nativeResponseByteLimitAttested } =
      await import("@/lib/tauri/pinned-fetch")
    const { RESPONSE_BYTE_CEILING } = await import("@cognia/web-search/operation-policy")

    // Default stock CapacitorHttp: no native response byte cap -> disable unbounded readers.
    ;(nativeResponseByteLimitAttested as jest.Mock).mockResolvedValueOnce(false)
    const stockDeps = await resolveWebToolDeps()
    expect(stockDeps.fetchImpl).toBeUndefined()
    expect(stockDeps.hostReachable).toEqual({
      direct: false,
      jina: false,
      fxtwitter: false,
      platform: false,
    })
    expect(stockDeps.transportCancels).toBe(false)
    expect(stockDeps.transportManualRedirects).toBe(false)

    // Attested custom native bridge: forward binaryResponse + RESPONSE_BYTE_CEILING.
    ;(nativeResponseByteLimitAttested as jest.Mock).mockResolvedValueOnce(true)
    const deps = await resolveWebToolDeps()
    const signal = new AbortController().signal
    await deps.fetchImpl!("https://example.test", { signal, redirect: "manual" })
    expect(pinnedFetch).toHaveBeenCalledWith(
      "https://example.test",
      expect.objectContaining({
        signal,
        redirect: "manual",
        binaryResponse: true,
        maxResponseBytes: RESPONSE_BYTE_CEILING,
      })
    )
    await deps.fetchImpl!(
      new Request("https://example.test/from-request", { method: "HEAD", redirect: "manual" }),
      { signal }
    )
    expect(pinnedFetch).toHaveBeenCalledWith(
      "https://example.test/from-request",
      expect.objectContaining({
        method: "HEAD",
        redirect: "manual",
        signal,
        binaryResponse: true,
        maxResponseBytes: RESPONSE_BYTE_CEILING,
      })
    )
    expect(deps.hostReachable).toEqual({})
    expect(deps.transportCancels).toBe(false)
    expect(deps.transportManualRedirects).toBe(true)
  })

  it("tells the executor to bypass the cache when the user disabled it", async () => {
    mockSettings.searchCacheEnabled = false
    const deps = await searchDeps()
    const executor = deps.searchExecutor as (q: string, o: unknown) => Promise<unknown>
    await executor("hi", {})
    // Resolved here, not from a top-level binding: sibling describes call
    // `jest.resetModules()`, so the instance the source's dynamic import got is
    // the CURRENT registry's, not the one this file imported at load time.
    const { searchWithAppSettings } = await import("@/lib/search/configured-search")
    expect(searchWithAppSettings).toHaveBeenCalledWith(
      "hi",
      expect.objectContaining({ useCache: false })
    )
  })

  it("omits summarize when no utility model resolves", async () => {
    mockClient = null
    const deps = await fetchDeps()
    expect(deps.summarize).toBeUndefined()
  })

  it("does not project defaults when none are configured", async () => {
    // Minimal settings — exercises the absent-field branches of every default.
    mockSettings = {
      searchProviders: { tavily: { providerId: "tavily", enabled: true, apiKey: "k" } },
    }
    const deps = await searchDeps()
    expect(deps).not.toHaveProperty("searchOptions")
    expect(deps.sourceVerification).toBeUndefined()
    // The cache is owned by the canonical executor, not re-wired onto the deps.
    expect(deps.searchExecutor).toEqual(expect.any(Function))
  })

  it("captures settings and scope together after lazy imports yield to an account switch", async () => {
    jest.resetModules()
    mockSettings = { searchProviders: { tavily: { apiKey: "departing-key" } } }
    jest.doMock("@/lib/web/web-scope", () => {
      // Simulate the new account loading while the scope module is imported.
      mockSettings = { searchProviders: { tavily: { apiKey: "arriving-key" } } }
      return {
        currentWebScope: () => "arriving-account",
        webAuthorityRevision: jest.requireActual("@/lib/web/web-scope").webAuthorityRevision,
      }
    })
    try {
      const deps = await resolveWebToolDeps()
      expect(deps.scope).toBe("arriving-account")
      expect(deps.credentialFor?.("tavily")).toBe("arriving-key")
    } finally {
      jest.dontMock("@/lib/web/web-scope")
      jest.resetModules()
    }
  })
})

describe("handlePluginToolExec — host web dependency injection", () => {
  it.each(["web_search", "web_fetch"])("passes caller cancellation into %s", async (name) => {
    const caller = new AbortController()
    const host = new AbortController()
    await handlePluginToolExec(makeRequest({ name, abortSignal: caller.signal }), {
      resolveWebToolDeps: () => ({ signal: host.signal }),
    })
    const mockTool = name === "web_search" ? mockWebSearch : mockWebFetch
    const deps = mockTool.mock.calls.at(-1)![1]
    expect(deps.signal.aborted).toBe(false)
    host.abort()
    expect(deps.signal.aborted).toBe(true)
  })

  it("lets a non-renderer host supply search config without Zustand", async () => {
    const searchExecutor = jest.fn()
    const response = await handlePluginToolExec(
      {
        type: "plugin_tool_exec",
        sessionId: "cli",
        toolUseId: "u",
        name: "web_search",
        args: { query: "hi" },
      },
      { resolveWebToolDeps: () => ({ searchExecutor }) }
    )

    expect(response.error).toBeUndefined()
    expect(mockWebSearch).toHaveBeenCalledWith(
      { query: "hi" },
      expect.objectContaining({ searchExecutor })
    )
  })
})

describe("project_history_search routing", () => {
  beforeEach(() => useModuleTools("memory", memoryToolFamily))
  afterEach(() => {
    __setProjectHistoryToolDepsForTesting(null)
    __setPluginToolResolverForTesting(null)
    ;(MODULE_TOOLS as ModuleToolsEntry[]).length = 0
  })

  function makeDeps(overrides: Partial<ProjectHistoryToolDeps> = {}): ProjectHistoryToolDeps {
    return {
      isAllowed: async () => true,
      resolveProjectId: async () => "proj-1",
      drainIndex: async () => {},
      searchMessages: async () => ({
        results: [],
        moreOlderHistory: false,
        indexIncomplete: false,
      }),
      searchResults: async () => ({ rows: [] }),
      getSessions: async () => [],
      locateMessage: async () => null,
      buildWindow: async () => null,
      canReadMessage: async () => true,
      readSessionTitle: async () => "Conversation",
      now: () => 0,
      ...overrides,
    }
  }

  it("routes ahead of the plugin registry and carries the calling session", async () => {
    const execute = jest.fn()
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "x", execute }) })
    const resolveProjectId = jest.fn(async () => "proj-1")
    __setProjectHistoryToolDepsForTesting(() => makeDeps({ resolveProjectId }))
    const response = await handlePluginToolExec(
      makeRequest({ name: "project_history_search", args: { queries: ["pnpm"] } })
    )
    expect(execute).not.toHaveBeenCalled()
    expect(resolveProjectId).toHaveBeenCalledWith("session-1")
    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ ok: true, coverage: "complete" })
  })

  it("binds history visibility to the Host-correlated tool run", async () => {
    const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
    bindToolCallRun("session-1", "history-turn", "history-host-run", "history-attempt")
    const canReadMessage = jest.fn(async () => false)
    __setProjectHistoryToolDepsForTesting(() =>
      makeDeps({
        canReadMessage,
        searchMessages: async () => ({
          results: [
            {
              messageId: "private-message",
              sessionId: "source-session",
              sessionTitle: "private title",
              snippet: { text: "private source", positions: [] },
              role: "assistant",
              createdAt: 1,
            },
          ] as never,
          moreOlderHistory: false,
          indexIncomplete: false,
        }),
      })
    )
    const response = await handlePluginToolExec(
      makeRequest({
        name: "project_history_search",
        args: { queries: ["private"] },
        turnId: "history-turn",
        attemptId: "history-attempt",
      })
    )
    expect(canReadMessage).toHaveBeenCalledWith("private-message", {
      sessionId: "session-1",
      executionRunId: "history-host-run",
    })
    expect(response.result).toMatchObject({ ok: true, hits: [], withheldCount: 1 })
    expect(JSON.stringify(response)).not.toContain("private source")
  })

  it("relays a structured refusal as a RESULT, not a transport error", async () => {
    __setProjectHistoryToolDepsForTesting(() => makeDeps({ resolveProjectId: async () => null }))
    const response = await handlePluginToolExec(
      makeRequest({ name: "project_history_search", args: { queries: ["pnpm"] } })
    )
    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ ok: false, code: "no_workspace" })
  })
})

describe("attachment built-in relay", () => {
  it("uses host storage and the trusted relay session", async () => {
    const list = jest.fn(async () => [])
    const response = await handlePluginToolExec(
      makeRequest({ name: "attachment_list", args: {} }),
      {
        resolveAttachmentToolDeps: () => ({ list, getMetadata: jest.fn(), search: jest.fn() }),
      }
    )
    expect(response.result).toMatchObject({ ok: true, assets: [] })
    expect(list).toHaveBeenCalledWith("session-1")
  })
  it("rejects PII metadata at the shared output gate", async () => {
    const list = jest.fn(async () => [
      { assetId: "a", filename: "person@example.com", revision: 1 },
    ])
    const response = await handlePluginToolExec(
      makeRequest({ name: "attachment_list", args: {} }),
      {
        resolveAttachmentToolDeps: () => ({
          list: list as never,
          getMetadata: jest.fn(),
          search: jest.fn(),
        }),
      }
    )
    expect(response.error).toBe("Plugin tool result blocked by the PII redaction gate")
    expect(response.result).toBeUndefined()
  })
})

describe("module-contributed tools (ADR-0250 §14 amendment)", () => {
  // The instances the dispatcher imported: other suites here reset the module registry.
  const registry = () => MODULE_TOOLS as ModuleToolsEntry[]
  const run = jest.fn()

  beforeEach(() => {
    __resetContributedToolsForTests()
    run.mockReset().mockResolvedValue({ ok: true, from: "module" })
    registry().push({
      module: "crate",
      stage: "stable",
      declare: {
        crate_list: { consent: "allow", effect: "read" },
        crate_stand_in: { consent: "allow", effect: "read", precedence: "fallback" },
      },
      load: async () => ({ toolFamily: { surface: () => null, run } }),
    })
  })
  afterEach(() => {
    registry().length = 0
    __setPluginToolResolverForTesting(null)
  })

  it("runs a declared tool through its module ahead of the plugin registry", async () => {
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "shadow", execute }) })
    const response = await handlePluginToolExec(
      makeRequest({ name: "crate_list", args: { limit: 2 }, turnId: "turn-1" })
    )
    expect(response.result).toEqual({ ok: true, from: "module" })
    expect(execute).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledWith(
      "crate_list",
      { limit: 2 },
      expect.objectContaining({
        sessionId: "session-1",
        toolUseId: "use-1",
        turnId: "turn-1",
        executionRunId: expect.any(String),
        outboundAuthorization: { kind: "tool-call", sessionId: "session-1", toolUseId: "use-1" },
      })
    )
  })

  it("lets the plugin registry answer a fallback tool first", async () => {
    const execute = jest.fn().mockResolvedValue({ from: "plugin" })
    __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: "workflow", execute }) })
    const served = await handlePluginToolExec(makeRequest({ name: "crate_stand_in" }))
    expect(served.result).toEqual({ from: "plugin" })
    expect(run).not.toHaveBeenCalled()

    __setPluginToolResolverForTesting({ getTool: () => undefined })
    const fallback = await handlePluginToolExec(makeRequest({ name: "crate_stand_in" }))
    expect(fallback.result).toEqual({ ok: true, from: "module" })
  })

  it.each(["crate_list", "crate_stand_in"])(
    "executes the owner advertised for %s",
    async (name) => {
      const moduleEntry = registry().find((entry) => entry.module === "crate")!
      moduleEntry.load = async () => ({
        toolFamily: {
          surface: () => ({
            tools: [{ name, description: "Module", jsonSchema: { type: "object" }, timeoutMs: 0 }],
          }),
          run,
        },
      })
      const contributed = await collectContributedTools(
        {
          session: null,
          agent: null,
          settings: null,
          activeGoal: null,
          prompts: { snapshot: null, context: {} },
          host: "web",
          activeProject: null,
        },
        [moduleEntry]
      )
      const plugin: ContributedPluginTool = {
        name,
        description: "Plugin",
        jsonSchema: { type: "object" },
        pluginId: "fixture-plugin",
        timeoutMs: 100,
      }
      const advertised = mergeContributedTools([plugin], contributed.tools)
      run.mockResolvedValue({ from: "cognia-crate-builtin" })
      const execute = jest.fn().mockResolvedValue({ from: plugin.pluginId })
      __setPluginToolResolverForTesting({ getTool: () => ({ pluginId: plugin.pluginId, execute }) })
      const response = await handlePluginToolExec(makeRequest({ name }))
      expect(response.result).toEqual({ from: advertised[0].pluginId })
      expect(advertised).toHaveLength(1)
      expect(advertised[0]).toMatchObject(
        name === "crate_list"
          ? { description: "Module", timeoutMs: 0 }
          : { description: "Plugin", timeoutMs: 100 }
      )
    }
  )

  it("holds a module's result to the PII gate and reports a thrown run as an error", async () => {
    run.mockResolvedValueOnce({ text: "Contact alice@example.com" })
    expect((await handlePluginToolExec(makeRequest({ name: "crate_list" }))).error).toMatch(
      /PII redaction gate/
    )
    run.mockRejectedValueOnce(new Error("crate host unavailable"))
    expect((await handlePluginToolExec(makeRequest({ name: "crate_list" }))).error).toContain(
      "crate host unavailable"
    )
  })
})

it("denies Host web_fetch from a marked run before fetching", async () => {
  mockEgressTaint.mockResolvedValueOnce({
    verified: true,
    marks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
  })
  const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
  bindToolCallRun("private", "fetch-turn", "marked", "fetch-attempt")
  const result = await handlePluginToolExec({
    turnId: "fetch-turn",
    attemptId: "fetch-attempt",
    type: "plugin_tool_exec",
    sessionId: "private",
    toolUseId: "fetch",
    name: "web_fetch",
    args: { url: "https://example.com" },
  })
  expect(result.error).toContain("private content")
})

describe("F10 verified tool declaration pin", () => {
  it.each(["scheduler_create_task", "send_session_message"])(
    "F10 marked %s is denied and clean dispatch is unchanged",
    async (name) => {
      const fixture = (await import("@/lib/db/test-fixture")).createRecreatedDbTestFixture({
        seeded: false,
      })
      await fixture.initialize()
      const actual = jest.requireActual<typeof import("@/lib/execution/personal-sink")>(
        "@/lib/execution/personal-sink"
      )
      mockEgressTaint.mockImplementation(actual.readRunPersonalTaint as never)
      const { startToolExecutionRun, bindToolCallRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const { getDb } = await import("@/lib/db/schema")
      const execute = jest.fn(async () => "unchanged clean result")
      const send = jest.fn(async () => ({ id: "f10-peer-receipt" }))
      __setSessionPeerToolDepsForTesting(async () => ({
        gate: () => true,
        listReachable: async () => [],
        send,
      }))
      __setPluginToolResolverForTesting({
        getTool: () => ({ pluginId: "fixture-f10", execute }),
      } as unknown as PluginToolResolver)
      try {
        for (const marked of [false, true]) {
          const run = await startToolExecutionRun("f10-session-" + name, {
            localAuthorization:
              LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
          })
          if (marked)
            await getDb().executionRuns.update(run.id, {
              personalMarks: [{ person: { kind: "local-person" }, source: "F10", markedAt: 1 }],
            })
          bindToolCallRun("f10-session-" + name, run.id, run.id)
          const response = await handlePluginToolExec({
            type: "plugin_tool_exec",
            sessionId: "f10-session-" + name,
            turnId: run.id,
            toolUseId: run.id,
            name,
            args:
              name === "send_session_message"
                ? { target_session_id: "target", message: "hello" }
                : {},
          })
          if (marked) expect(response.error).toContain("private content")
          else expect(response.error).toBeUndefined()
        }
        expect(execute).toHaveBeenCalledTimes(name === "scheduler_create_task" ? 1 : 0)
        expect(send).toHaveBeenCalledTimes(name === "send_session_message" ? 1 : 0)
      } finally {
        __setSessionPeerToolDepsForTesting(null)
        __setPluginToolResolverForTesting(null)
        mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
        await fixture.dispose()
      }
    }
  )
})
