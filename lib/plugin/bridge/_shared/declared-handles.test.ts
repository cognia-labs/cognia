import { createDecisionRegistry } from "@/lib/decisions/registry"

const mockDecisions = createDecisionRegistry()
jest.mock("@/lib/decisions/host-registry", () => ({ getDecisionRegistry: () => mockDecisions }))

import { getSharedOcrRegistry } from "@cognia/ocr/registry"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  getCodeAdapterExecutor,
  listProtocolAdapters,
} from "@cognia/provider-core/providers/protocol-adapter-registry"

import {
  protocolAdapterRegistry,
  registerPluginProtocolAdapter,
} from "@/lib/ai/agent/external/protocol-adapter"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { hasWorkspaceBackend } from "@/lib/github/workspace-backend-registry"
import { createAIProviderAPI } from "@/lib/plugin/api/ai-provider-api"
import { registerPluginDecisionProvider } from "@/lib/plugin/api/decisions-api"
import { createContextPanelAPI } from "@/lib/plugin/api/context-panel-api"
import { createOcrAPI } from "@/lib/plugin/api/ocr-api"
import { createWorkspaceAPI } from "@/lib/plugin/api/workspace-api"
import {
  registerAiProvidersForPlugin,
  unregisterAiProvidersForPlugin,
} from "@/lib/plugin/bridge/ai-providers-bridge"
import {
  registerContextPanelsForPlugin,
  unregisterContextPanelsForPlugin,
} from "@/lib/plugin/bridge/context-panels-bridge"
import {
  registerContextProvidersForPlugin,
  unregisterContextProvidersForPlugin,
} from "@/lib/plugin/bridge/context-providers-bridge"
import {
  registerDecisionProvidersForPlugin,
  unregisterDecisionProvidersForPlugin,
} from "@/lib/plugin/bridge/decision-providers-bridge"
import {
  registerExternalAgentAdaptersForPlugin,
  unregisterExternalAgentAdaptersForPlugin,
} from "@/lib/plugin/bridge/external-agent-adapters-bridge"
import {
  registerOcrProvidersForPlugin,
  unregisterOcrProvidersForPlugin,
} from "@/lib/plugin/bridge/ocr-providers-bridge"
import {
  registerWebviewsForPlugin,
  unregisterWebviewsForPlugin,
} from "@/lib/plugin/bridge/plugin-webview-bridge"
import {
  registerProtocolAdaptersForPlugin,
  unregisterProtocolAdaptersForPlugin,
} from "@/lib/plugin/bridge/protocol-adapters-bridge"
import {
  registerSessionImportersForPlugin,
  unregisterSessionImportersForPlugin,
} from "@/lib/plugin/bridge/session-importers-bridge"
import {
  registerTerminalCompletionProvidersForPlugin,
  unregisterTerminalCompletionProvidersForPlugin,
  adaptPluginCompletionProvider,
  registerPluginCompletionProvider,
} from "@/lib/plugin/bridge/terminal-completion-bridge"
import {
  registerWorkspaceBackendsForPlugin,
  unregisterWorkspaceBackendsForPlugin,
} from "@/lib/plugin/bridge/workspace-backend-bridge"
import { loggers } from "@/lib/plugin/core/logger"
import {
  listContextProviderIds,
  registerContextProvider,
} from "@/lib/plugin/registries/context-provider-registry"
import { getWebviewSnapshot, registerWebview } from "@/lib/plugin/registries/webview-registry"
import { getSessionSources, registerSessionSource } from "@/lib/session-import"
import { listProviders } from "@/lib/terminal/completion/registry"
import { createDeclaredHandles } from "./declared-handles"

const PLUGIN = "both-halves"
const options = { hasPermission: () => true }
const ids = (entries: ReadonlyArray<{ id: string }>) => entries.map(({ id }) => id)

const decisions = { locality: "local" as const, calibrated: false, decide: jest.fn() }
const sessions = { listSessions: async () => [], parseSession: jest.fn() }
const backend = { clone: jest.fn(), commitAndPush: jest.fn(), remove: jest.fn() }
const llm = { complete: jest.fn(), chat: jest.fn() }

/** Each registry that a plugin reaches from its manifest and from `activate()`. */
const BRIDGES: Array<{
  field: keyof PluginManifest
  entry?: object
  made: unknown
  run(manifest: PluginManifest, root: string, options: never): Promise<unknown>
  unregister(pluginId: string): unknown
  atRuntime(): unknown
  held(): readonly string[]
}> = [
  {
    field: "contextProviders",
    made: { provide: () => "" },
    run: registerContextProvidersForPlugin,
    unregister: unregisterContextProvidersForPlugin,
    atRuntime: () =>
      registerContextProvider(
        `${PLUGIN}:runtime`,
        { id: "runtime", name: "R", provide: () => "" },
        { pluginId: PLUGIN }
      ),
    held: listContextProviderIds,
  },
  {
    field: "ocrProviders",
    made: { label: "O", extract: jest.fn() },
    run: registerOcrProvidersForPlugin,
    unregister: unregisterOcrProvidersForPlugin,
    atRuntime: () =>
      createOcrAPI(PLUGIN).registerProvider({ id: "runtime", extract: jest.fn() } as never),
    held: () => ids(getSharedOcrRegistry().list()),
  },
  {
    field: "decisionProviders",
    made: decisions,
    run: registerDecisionProvidersForPlugin,
    unregister: unregisterDecisionProvidersForPlugin,
    atRuntime: () =>
      registerPluginDecisionProvider(PLUGIN, { ...decisions, id: "runtime", label: "R" }),
    held: () => ids(mockDecisions.list()),
  },
  {
    field: "workspaceBackends",
    made: backend,
    run: registerWorkspaceBackendsForPlugin,
    unregister: unregisterWorkspaceBackendsForPlugin,
    atRuntime: () =>
      createWorkspaceAPI(PLUGIN).registerBackend({
        id: "runtime",
        label: "R",
        backend: backend as never,
      }),
    held: () => ["declared", "runtime"].map((id) => `${PLUGIN}:${id}`).filter(hasWorkspaceBackend),
  },
  {
    field: "sessionImporters",
    made: sessions,
    run: registerSessionImportersForPlugin,
    unregister: unregisterSessionImportersForPlugin,
    atRuntime: () =>
      registerSessionSource({ ...sessions, id: "runtime" } as never, { pluginId: PLUGIN }),
    held: () => ids(getSessionSources()).filter((id) => id.startsWith(`${PLUGIN}:`)),
  },
  {
    field: "contextPanels",
    entry: { activity: "agent", resourceKinds: ["session"] },
    made: () => null,
    run: registerContextPanelsForPlugin,
    unregister: unregisterContextPanelsForPlugin,
    atRuntime: () =>
      createContextPanelAPI(PLUGIN, () => true).register({
        id: "runtime",
        label: "R",
        activity: "agent",
        resourceKinds: ["session"],
        renderer: () => null,
      } as never),
    held: () =>
      ["declared", "runtime"]
        .map((id) => `${PLUGIN}:${id}`)
        .filter((id) => contextPanelRegistry.get(id) !== undefined),
  },
  {
    field: "webviews",
    entry: { entry: undefined, html: "<p></p>" },
    made: undefined,
    run: registerWebviewsForPlugin,
    unregister: unregisterWebviewsForPlugin,
    atRuntime: () =>
      registerWebview({ pluginId: PLUGIN, viewId: "runtime", surface: "panel", srcDoc: "" }),
    held: () => getWebviewSnapshot().map(({ pluginId, viewId }) => `${pluginId}:${viewId}`),
  },
  {
    field: "terminalCompletionProviders",
    made: { getCompletions: () => [] },
    run: registerTerminalCompletionProvidersForPlugin,
    unregister: unregisterTerminalCompletionProvidersForPlugin,
    atRuntime: () =>
      registerPluginCompletionProvider(
        PLUGIN,
        adaptPluginCompletionProvider(
          PLUGIN,
          { id: "runtime", label: "R" },
          { getCompletions: () => [] }
        )
      ),
    held: () => ids(listProviders()),
  },
  {
    field: "externalAgentAdapters",
    made: {},
    run: registerExternalAgentAdaptersForPlugin,
    unregister: unregisterExternalAgentAdaptersForPlugin,
    atRuntime: () =>
      registerPluginProtocolAdapter(`${PLUGIN}:runtime`, jest.fn(), { pluginId: PLUGIN }),
    held: () =>
      ["declared", "runtime"]
        .map((id) => `${PLUGIN}:${id}`)
        .filter((id) => protocolAdapterRegistry.has(id)),
  },
  {
    // `ctx.ai.registerProvider` puts the provider's chat in this registry too.
    field: "protocolAdapters",
    entry: { spec: { kind: "code" } },
    made: {},
    run: registerProtocolAdaptersForPlugin,
    unregister: unregisterProtocolAdaptersForPlugin,
    atRuntime: () =>
      createAIProviderAPI(PLUGIN).registerProvider({
        ...llm,
        id: "runtime",
        name: "R",
        description: "",
        models: [],
      }),
    held: () => ids(listProtocolAdapters()),
  },
]

function manifestOf(field: string, entries: object[]): PluginManifest {
  return { id: PLUGIN, name: "B", version: "1.0.0", type: "frontend", [field]: entries } as never
}

describe.each(BRIDGES)("$field", ({ field, entry, made, run, unregister, atRuntime, held }) => {
  const declared = { id: "declared", label: "D", entry: "c.js", export: "make", ...entry }
  const withImporter = { ...options, importer: async () => ({ make: () => made }) } as never
  const both = [`${PLUGIN}:declared`, `${PLUGIN}:runtime`]

  afterEach(() => unregister(PLUGIN))

  it("keeps what the plugin registered at runtime, until the plugin is disabled", async () => {
    atRuntime()
    for (let enable = 0; enable < 2; enable++) {
      const result = await run(manifestOf(field, [declared]), "/plugins/b", withImporter)
      expect(result).toEqual({ registered: 1, errors: [] })
      expect([...held()].sort()).toEqual(both)
    }
    await unregister(PLUGIN)
    expect(held()).toEqual([])
  })
})

it("keeps the chat of a manifest's AI provider when the same manifest has a protocol adapter", async () => {
  const importer = async () => ({ make: () => llm })
  const entry = { label: "L", entry: "c.js", export: "make" }
  await registerAiProvidersForPlugin(
    manifestOf("aiProviders", [{ ...entry, id: "model", kind: "llm" }]),
    "/plugins/b",
    { importer }
  )
  await registerProtocolAdaptersForPlugin(
    manifestOf("protocolAdapters", [{ ...entry, id: "wire", spec: { kind: "code" } }]),
    "/plugins/b",
    { importer }
  )
  expect(ids(listProtocolAdapters())).toEqual([`${PLUGIN}:model`, `${PLUGIN}:wire`])
  expect(getCodeAdapterExecutor(`${PLUGIN}:model`)).toBeDefined()
  unregisterAiProvidersForPlugin(PLUGIN)
  unregisterProtocolAdaptersForPlugin(PLUGIN)
})

describe("createDeclaredHandles", () => {
  it("ends each handle of one plugin once, and the rest after one that throws", () => {
    const warned = jest.spyOn(loggers.manager, "warn").mockImplementation(() => {})
    const ended: string[] = []
    const handles = createDeclaredHandles("test-bridge")
    handles.add("a", () => void ended.push("a1"))
    handles.add("a", () => {
      throw new Error("no")
    })
    handles.add("a", () => void ended.push("a2"))
    handles.add("b", () => void ended.push("b1"))

    handles.endAll("a")
    handles.endAll("a")
    expect(ended).toEqual(["a1", "a2"])
    expect(warned).toHaveBeenCalledTimes(1)
    handles.endAll("b")
    expect(ended).toEqual(["a1", "a2", "b1"])
    warned.mockRestore()
  })
})
