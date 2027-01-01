import { memo } from "react"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { CONTEXT_PANEL_WEBVIEW_CHANNEL } from "@/lib/plugin/bridge/context-panel-webview-protocol"
import {
  attachWebviewPoster,
  dispatchWebviewMessage,
} from "@/lib/plugin/registries/webview-registry"
import { clearProcessUses, noteProcessUse } from "@/lib/plugin/persistent-processes/conversations"
import { noteProcessRecord } from "@/lib/plugin/persistent-processes/store"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import {
  registerContextPanelsForPlugin,
  unregisterContextPanelsForPlugin,
} from "./context-panels-bridge"

const manifest = {
  id: "review-plugin",
  name: "Review Plugin",
  description: "Registers review panels in the Context Workbench.",
  version: "1.0.0",
  type: "frontend",
  permissions: ["extension:ui", "canvas:read"],
  capabilities: ["context-panel"],
  contextPanels: [
    {
      id: "outline",
      entry: "dist/panels.js",
      export: "OutlinePanel",
      resourceKinds: ["canvas-document"],
      activity: "inspect",
      labelKey: "panels.outline",
      label: "Outline",
      icon: "FileText",
      requiredCapabilities: ["inspect"],
      retention: "stateful",
    },
  ],
} satisfies PluginManifest

afterEach(() => unregisterContextPanelsForPlugin(manifest.id))

it("keeps renderer modules unloaded for ordinary React panel registration", async () => {
  const renderers = [
    "@/components/plugins/plugin-declarative-context-panel",
    "@/components/plugins/plugin-context-panel-webview",
  ]
  for (const renderer of renderers)
    expect(require.cache[require.resolve(renderer)] !== undefined).toBe(false)
  await registerContextPanelsForPlugin(manifest, "/plugins/review", {
    importer: async () => ({ OutlinePanel: () => null }),
    hasPermission: () => true,
  })
  for (const renderer of renderers)
    expect(require.cache[require.resolve(renderer)] !== undefined).toBe(false)
})

it("loads and registers declarative panels through the namespaced registry", async () => {
  const Renderer = () => null
  const result = await registerContextPanelsForPlugin(manifest, "/plugins/review", {
    importer: async (entry) => {
      expect(entry).toBe("/plugins/review/dist/panels.js")
      return { OutlinePanel: Renderer }
    },
    hasPermission: () => true,
  })

  expect(result).toEqual({ registered: 1, errors: [] })
  expect(
    contextPanelRegistry.resolve({
      kind: "canvas-document",
      documentId: "doc-1",
      revision: "1",
      capabilities: ["inspect"],
    })
  ).toEqual([
    expect.objectContaining({
      id: "review-plugin:outline",
      label: "Outline",
      pluginId: "review-plugin",
      renderer: expect.any(Function),
    }),
  ])
})

it("takes a memo panel and refuses a value that is not a component", async () => {
  const register = (OutlinePanel: unknown) =>
    registerContextPanelsForPlugin(manifest, "/plugins/review", {
      importer: async () => ({ OutlinePanel }),
      hasPermission: () => true,
    })
  const Panel = () => null
  expect(await register(memo(Panel))).toEqual({ registered: 1, errors: [] })
  const refused = await register({})
  expect(refused.registered).toBe(0)
  expect(refused.errors[0]?.message).toMatch(
    /^entry "dist\/panels\.js" export "OutlinePanel" is not a React component/
  )
})

it("fails closed when a resource permission is missing", async () => {
  const result = await registerContextPanelsForPlugin(manifest, "/plugins/review", {
    importer: async () => ({ OutlinePanel: () => null }),
    hasPermission: (permission) => permission === "extension:ui",
  })

  expect(result.registered).toBe(0)
  expect(result.errors[0]?.message).toMatch(/canvas:read/)
})

it("isolates missing exports without leaving a partial panel", async () => {
  const result = await registerContextPanelsForPlugin(manifest, "/plugins/review", {
    importer: async () => ({}),
    hasPermission: () => true,
  })

  expect(result.registered).toBe(0)
  expect(result.errors[0]?.message).toMatch(/OutlinePanel/)
  expect(contextPanelRegistry.get("review-plugin:outline")).toBeUndefined()
})

it("rejects a React panel that bypasses validation without entry/export", async () => {
  const invalidManifest = {
    ...manifest,
    contextPanels: [
      {
        ...manifest.contextPanels[0],
        entry: undefined,
        export: undefined,
      },
    ],
  } as unknown as PluginManifest
  const importer = jest.fn(async () => ({ OutlinePanel: () => null }))

  const result = await registerContextPanelsForPlugin(invalidManifest, "/plugins/review", {
    importer,
    hasPermission: () => true,
  })

  expect(result.registered).toBe(0)
  expect(result.errors[0]?.message).toMatch(/require both entry and export/)
  expect(importer).not.toHaveBeenCalled()
})

it("resolves the behaviour hooks from the same entry module as the renderer", async () => {
  // These reach parity with the imperative path, which had lifecycle callbacks
  // from the start while manifest panels had none.
  const onFirstActivate = jest.fn()
  const onRestore = jest.fn()
  const getBadge = jest.fn(() => 3)
  const hooked = {
    ...manifest,
    contextPanels: [
      {
        ...manifest.contextPanels[0],
        onFirstActivateExport: "panelActivated",
        onRestoreExport: "panelRestored",
        getBadgeExport: "panelBadge",
        requiresChatScope: true,
      },
    ],
  } satisfies PluginManifest

  const result = await registerContextPanelsForPlugin(hooked, "/plugins/review", {
    importer: async () => ({
      OutlinePanel: () => null,
      panelActivated: onFirstActivate,
      panelRestored: onRestore,
      panelBadge: getBadge,
    }),
    hasPermission: () => true,
  })

  expect(result).toEqual({ registered: 1, errors: [] })
  const registered = contextPanelRegistry.get("review-plugin:outline")
  expect(registered?.requiresChatScope).toBe(true)
  const resource = {
    kind: "canvas-document" as const,
    documentId: "doc-1",
    revision: "1",
    capabilities: ["inspect" as const],
  }
  registered?.onFirstActivate?.(resource)
  registered?.onRestore?.(resource)
  expect(onFirstActivate).toHaveBeenCalledWith(resource)
  expect(onRestore).toHaveBeenCalledWith(resource)
  expect(registered?.getBadge?.(resource)).toBe(3)
})

it("reports a declared hook whose export is missing rather than registering it half-wired", async () => {
  const hooked = {
    ...manifest,
    contextPanels: [{ ...manifest.contextPanels[0], getBadgeExport: "panelBadge" }],
  } satisfies PluginManifest

  const result = await registerContextPanelsForPlugin(hooked, "/plugins/review", {
    importer: async () => ({ OutlinePanel: () => null }),
    hasPermission: () => true,
  })

  expect(result.registered).toBe(0)
  expect(result.errors[0]?.message).toMatch(/getBadge.*panelBadge/)
  expect(contextPanelRegistry.get("review-plugin:outline")).toBeUndefined()
})

it("registers a webview-backed panel without touching the module importer", async () => {
  const importer = jest.fn(async () => ({}))
  const webviewManifest = {
    ...manifest,
    permissions: ["extension:ui", "session:read"],
    webviews: [{ id: "inspector", html: "<main></main>" }],
    contextPanels: [
      {
        id: "inspector",
        webview: "inspector",
        resourceKinds: ["session"],
        activity: "inspect",
        labelKey: "panels.inspector",
        label: "Inspector",
      },
    ],
  } satisfies PluginManifest

  const result = await registerContextPanelsForPlugin(webviewManifest, "/plugins/review", {
    importer,
    hasPermission: () => true,
  })

  expect(result).toEqual({ registered: 1, errors: [] })
  expect(importer).not.toHaveBeenCalled()
  const registered = contextPanelRegistry.get("review-plugin:inspector")
  expect(registered?.renderer).toBeDefined()
  expect(registered?.retention).toBe("stateful")
})

it("tears the webview RPC server down on unregister", async () => {
  const webviewManifest = {
    ...manifest,
    permissions: ["extension:ui", "session:read"],
    webviews: [{ id: "inspector", html: "<main></main>" }],
    contextPanels: [
      {
        id: "inspector",
        webview: "inspector",
        resourceKinds: ["session"],
        activity: "inspect",
        labelKey: "panels.inspector",
        label: "Inspector",
      },
    ],
  } satisfies PluginManifest
  await registerContextPanelsForPlugin(webviewManifest, "/plugins/review", {
    hasPermission: () => true,
  })

  const outbound: unknown[] = []
  const detach = attachWebviewPoster("review-plugin:inspector", (data) => {
    outbound.push(data)
    return true
  })
  const sendRequest = (id: number) =>
    dispatchWebviewMessage("review-plugin:inspector", {
      data: {
        channel: CONTEXT_PANEL_WEBVIEW_CHANNEL,
        kind: "request",
        id,
        method: "getActiveContext",
      },
    })

  sendRequest(1)
  expect(outbound).toHaveLength(1)

  unregisterContextPanelsForPlugin(webviewManifest.id)
  sendRequest(2)
  expect(outbound).toHaveLength(1)
  detach()
})

it("rejects an unsafe entry even when runtime registration bypasses manifest validation", async () => {
  const unsafeManifest = {
    ...manifest,
    contextPanels: [{ ...manifest.contextPanels[0], entry: "../../outside.js" }],
  } satisfies PluginManifest
  const importer = jest.fn(async () => ({ OutlinePanel: () => null }))

  const result = await registerContextPanelsForPlugin(unsafeManifest, "/plugins/review", {
    importer,
    hasPermission: () => true,
  })

  expect(result.registered).toBe(0)
  expect(result.errors[0]?.message).toMatch(/unsafe plugin-relative path/i)
  expect(importer).not.toHaveBeenCalled()
})

// -- declarative kinds (ADR-0145) -------------------------------------------

const pythonManifest = {
  id: "wiki-plugin",
  name: "Wiki Plugin",
  description: "A Python plugin that contributes panels without a JS module.",
  version: "1.0.0",
  type: "python",
  permissions: ["extension:ui", "canvas:read"],
  capabilities: ["context-panel"],
  contextPanels: [
    {
      id: "reader",
      kind: "a2ui",
      surface: "wiki:{resourceKey}",
      activateTool: "build_wiki_surface",
      resourceKinds: ["canvas-document"],
      activity: "inspect",
      labelKey: "panels.reader",
      label: "Wiki",
    },
    {
      id: "sidechat",
      kind: "chat",
      contextTool: "wiki_context",
      resourceKinds: ["canvas-document"],
      activity: "inspect",
      labelKey: "panels.sidechat",
      label: "Ask the wiki",
    },
  ],
} satisfies PluginManifest

const canvasResource = {
  kind: "canvas-document" as const,
  documentId: "doc-1",
  revision: "1",
  capabilities: [],
}

afterEach(() => unregisterContextPanelsForPlugin(pythonManifest.id))

it("registers a2ui and chat panels without importing anything", async () => {
  const importer = jest.fn(async () => ({}))

  const result = await registerContextPanelsForPlugin(pythonManifest, "/plugins/wiki", {
    importer,
    hasPermission: () => true,
  })

  expect(result).toEqual({ registered: 2, errors: [] })
  // The whole point: a Python plugin has no module to import, and the bridge
  // must not go looking for one.
  expect(importer).not.toHaveBeenCalled()
  expect(contextPanelRegistry.resolve(canvasResource).map((panel) => panel.id)).toEqual(
    expect.arrayContaining(["wiki-plugin:reader", "wiki-plugin:sidechat"])
  )
})

it("gives an a2ui panel an onFirstActivate only when it declares a build tool", async () => {
  await registerContextPanelsForPlugin(pythonManifest, "/plugins/wiki", {
    hasPermission: () => true,
  })
  const reader = contextPanelRegistry
    .resolve(canvasResource)
    .find((panel) => panel.id === "wiki-plugin:reader")
  expect(typeof reader?.onFirstActivate).toBe("function")

  unregisterContextPanelsForPlugin(pythonManifest.id)
  await registerContextPanelsForPlugin(
    {
      ...pythonManifest,
      contextPanels: [
        { ...pythonManifest.contextPanels[0], activateTool: undefined },
        pythonManifest.contextPanels[1],
      ],
    } as PluginManifest,
    "/plugins/wiki",
    { hasPermission: () => true }
  )
  expect(
    contextPanelRegistry.resolve(canvasResource).find((panel) => panel.id === "wiki-plugin:reader")
      ?.onFirstActivate
  ).toBeUndefined()
})

it("forces chat scope on a chat panel even when the manifest declines it", async () => {
  // A conversation with no provisioned session renders an empty pane, so this
  // is not the author's call to make.
  await registerContextPanelsForPlugin(
    {
      ...pythonManifest,
      contextPanels: [{ ...pythonManifest.contextPanels[1], requiresChatScope: false }],
    } as PluginManifest,
    "/plugins/wiki",
    { hasPermission: () => true }
  )
  expect(
    contextPanelRegistry
      .resolve(canvasResource)
      .find((panel) => panel.id === "wiki-plugin:sidechat")?.requiresChatScope
  ).toBe(true)
})

it("still gates a declarative panel on the resource permission", async () => {
  const result = await registerContextPanelsForPlugin(pythonManifest, "/plugins/wiki", {
    hasPermission: (permission) => permission !== "canvas:read",
  })
  expect(result.registered).toBe(0)
  expect(result.errors).toHaveLength(2)
  expect(result.errors[0]?.message).toMatch(/canvas:read/)
})

it("R11 declared panel badge preserves synchronous cold refusal", async () => {
  const { bindPluginCallbacks } = await import("@/lib/plugin/core/invocation-identity")
  const { configurePersonalDispatchFence } = await import("@/lib/execution/personal-operation")
  const restore = configurePersonalDispatchFence(() => undefined)
  const badge = jest.fn(() => 2)
  try {
    const result = await registerContextPanelsForPlugin(
      { ...manifest, contextPanels: [{ ...manifest.contextPanels[0], getBadgeExport: "badge" }] },
      "/plugins/review",
      { importer: async () => ({ OutlinePanel: () => null, badge }), hasPermission: () => true }
    )
    expect(result.errors).toEqual([])
    expect(
      bindPluginCallbacks(manifest.id, badge, () => ({ executionRunId: "r11-cold" }))()
    ).toBeUndefined()
    expect(badge).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

describe("a process panel", () => {
  const manifest = {
    ...pythonManifest,
    id: "server-plugin",
    permissions: ["extension:ui", "session:read", "artifact:read", "process:persistent"],
    contextPanels: [
      {
        id: "server",
        kind: "process",
        process: "api",
        resourceKinds: ["session", "artifact"],
        activity: "preview-run",
        labelKey: "panel.server",
        label: "Server",
      },
    ],
  } as unknown as PluginManifest
  const session = { kind: "session" as const, sessionId: "s1", capabilities: [] }
  const panel = () =>
    contextPanelRegistry.resolve(session).find(({ id }) => id === "server-plugin:server")
  const record = processRecord({ ownerId: "server-plugin" })

  afterEach(() => {
    unregisterContextPanelsForPlugin("server-plugin")
    clearProcessUses()
  })

  it("belongs to the conversation, and marks its tab when an agent starts the process", async () => {
    const importer = jest.fn()
    const result = await registerContextPanelsForPlugin(manifest, "/plugins/server", {
      importer,
      hasPermission: () => true,
    })
    expect(result).toEqual({ registered: 1, errors: [] })
    expect(importer).not.toHaveBeenCalled()
    expect(panel()?.scope).toBe("session")
    expect(panel()?.getBadge?.(session)).toBe(0)

    const drawn = jest.fn()
    const unsubscribe = contextPanelRegistry.subscribe(drawn)
    noteProcessRecord(record)
    noteProcessUse("s1", record)
    expect(drawn).toHaveBeenCalled()
    expect(panel()?.getBadge?.(session)).toBe(1)

    unregisterContextPanelsForPlugin("server-plugin")
    drawn.mockClear()
    noteProcessUse("s2", record)
    expect(drawn).not.toHaveBeenCalled()
    unsubscribe()
  })
})
