/**
 * @jest-environment jsdom
 */
// What a person arranged or chose has to survive a new store version (ADR-0284).
// Zustand drops a saved state as soon as its version differs, so every store
// listed here is saved under one version and read under the next.
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store/store"
import { useA2UIStore } from "@/stores/a2ui/a2ui-store"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useCanvasLayoutStore } from "@/stores/canvas/canvas-layout-store"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import { useFilesLibraryStore } from "@/stores/files-library/files-library-store"
import { useInboxLayoutStore } from "@/stores/inbox/inbox-layout-store"
import { useLogWorkspaceStore } from "@/stores/logging/log-workspace-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import { useUIStore } from "@/stores/ui/ui-store"
import { useVectorStore } from "@/stores/vector/vector-store"

import { flushPendingPersistWrites } from "./persist-storage"

interface PersistedStore {
  getState: () => unknown
  getInitialState: () => unknown
  setState: (state: never, replace: true) => void
  persist: {
    getOptions: () => {
      name?: string
      version?: number
      partialize?: (state: never) => unknown
    }
    setOptions: (options: { version: number }) => void
    rehydrate: () => Promise<void> | void
  }
}

interface Case {
  store: PersistedStore
  /** Something a person arranged or chose, as the store writes it. */
  saved: Record<string, unknown>
  /** What the store already holds from the database, when saving depends on it. */
  loaded?: Record<string, unknown>
  /** The first version that is still read; older ones start over on purpose. */
  startOverBefore?: number
}

const CASES: Record<string, Case> = {
  "a2ui surfaces": {
    store: useA2UIStore as unknown as PersistedStore,
    saved: {
      surfaces: {
        chart: {
          id: "chart",
          type: "panel",
          rootId: "root",
          ready: true,
          components: { root: { id: "root", component: "Text", text: "Hi" } },
          dataModel: { total: 3 },
        },
      },
      activeSurfaceId: "chart",
    },
  },
  "agent runtime": {
    store: useAgentRuntimeStore as unknown as PersistedStore,
    saved: {
      runtimeRef: { kind: "external", agentId: "codex" },
      runtimeRefChosen: true,
      projectRuntimeRefs: { p1: { kind: "builtin", engine: "ai-sdk" } },
      defaultComposition: { presetId: "minimal" },
    },
    startOverBefore: 4,
  },
  "artifact dock layout": {
    store: useArtifactDockLayoutStore as unknown as PersistedStore,
    saved: { dockSize: 45, dockCollapsed: false, layoutVersion: 2 },
    startOverBefore: 4,
  },
  "artifact workspace": {
    store: useArtifactStore as unknown as PersistedStore,
    saved: {
      artifactWorkspace: { scope: "recent", typeFilter: "svg", recentArtifactIds: ["a1"] },
      openArtifactIdsBySession: { s1: ["a1", "a2"] },
      activeArtifactIdBySession: { s1: "a2" },
    },
    loaded: { artifacts: { a1: { id: "a1" }, a2: { id: "a2" } } },
    startOverBefore: 6,
  },
  "canvas layout": {
    store: useCanvasLayoutStore as unknown as PersistedStore,
    saved: {
      leftSize: 20,
      centerSize: 50,
      rightSize: 30,
      activeRightTab: "outline",
      previewMode: "code",
      pinnedDocIds: ["d1"],
      openDocIds: ["d1", "d2"],
    },
    startOverBefore: 6,
  },
  "context workbench": {
    store: useContextWorkbenchStore as unknown as PersistedStore,
    saved: { navigationStyle: "rail", sessionOverrides: { "canvas:doc-1": "s1" } },
    startOverBefore: 3,
  },
  "dock tabs": {
    store: useDockTabsStore as unknown as PersistedStore,
    saved: {
      bySession: {
        s1: {
          pages: [{ id: "t1", url: "https://example.com/", title: "Example" }],
          activePageTabId: "t1",
        },
      },
    },
  },
  "external agents": {
    store: useExternalAgentStore as unknown as PersistedStore,
    saved: {
      agents: { codex: { id: "codex", name: "Codex" } },
      activeAgentId: "codex",
      defaultPermissionMode: "plan",
      chatFailurePolicy: "strict",
      railGroupBy: "runtime",
      autoConnectOnStartup: true,
    },
    startOverBefore: 7,
  },
  "files library": {
    store: useFilesLibraryStore as unknown as PersistedStore,
    saved: {
      viewMode: "list",
      sort: { key: "size", dir: "desc" },
      projectScope: "all",
      expandedFolderIds: ["f1"],
      templatesCollapsed: true,
    },
  },
  "inbox layout": {
    store: useInboxLayoutStore as unknown as PersistedStore,
    saved: { sidebarSize: 20, listSize: 30, detailSize: 50, grouping: "adapter" },
    startOverBefore: 2,
  },
  "log workspace": {
    store: useLogWorkspaceStore as unknown as PersistedStore,
    saved: { density: "spacious", activeSource: "mobile", receiptsOnly: true, crashLevel: "error" },
  },
  "plugin marketplace": {
    store: usePluginMarketplaceStore as unknown as PersistedStore,
    saved: {
      favorites: { "registry|a": { source: "registry", id: "a", name: "A", addedAt: 1 } },
      dismissedRecommendations: { "registry|b": true },
    },
  },
  plugins: {
    store: usePluginStore as unknown as PersistedStore,
    saved: {
      removedPlugins: { gone: true },
      plugins: {
        demo: {
          manifest: { id: "demo", name: "Demo", version: "1.0.0", capabilities: [] },
          status: "disabled",
          source: "local",
          path: "/plugins/demo",
          config: { depth: 3 },
        },
      },
      pluginDirectory: "/plugins",
      pluginSettings: { developerModeEnabled: true },
      rememberedPermissions: { demo: { "network:fetch": "allow" } },
      globalPermissionPolicy: "deny",
      groupPermissionPolicies: { network: "ask" },
      reviews: { demo: [{ id: "r1", rating: 5 }] },
    },
  },
  "terminal panel": {
    store: useTerminalStore as unknown as PersistedStore,
    saved: { panelHeightPct: 44, panelWidthPct: 40, panelPosition: "right" },
  },
  "ui shell": {
    store: useUIStore as unknown as PersistedStore,
    saved: {
      sidebarWidth: 320,
      guildRailCollapsed: true,
      channelListView: "archived",
      followUpPresentation: "cards",
      groupCollapseOverrides: { today: true },
      activeConversationView: { id: "unread", origin: {} },
    },
    startOverBefore: 3,
  },
  "vector settings": {
    store: useVectorStore as unknown as PersistedStore,
    saved: {
      settings: { provider: "qdrant", embeddingProvider: "openai", qdrantConfigId: "cfg-1" },
    },
    startOverBefore: 2,
  },
}

const written = (store: PersistedStore) =>
  store.persist.getOptions().partialize!(store.getState() as never)

/** Read what a build of `version` saved, with the store as it is now. */
async function readSaved(store: PersistedStore, state: unknown, version: number) {
  window.localStorage.setItem(store.persist.getOptions().name!, JSON.stringify({ state, version }))
  await store.persist.rehydrate()
  return written(store)
}

describe.each(Object.entries(CASES))("%s", (_name, { store, saved, loaded, startOverBefore }) => {
  const version = store.persist.getOptions().version!
  let defaults: unknown

  beforeEach(() => {
    store.setState({ ...(store.getInitialState() as object), ...loaded } as never, true)
    flushPendingPersistWrites()
    window.localStorage.clear()
    defaults = written(store)
  })

  afterEach(() => {
    store.persist.setOptions({ version })
  })

  it("keeps what was saved when the version goes up", async () => {
    store.persist.setOptions({ version: version + 1 })
    expect(await readSaved(store, saved, version)).toMatchObject(saved)
  })

  it("keeps what a newer build saved", async () => {
    expect(await readSaved(store, saved, version + 1)).toMatchObject(saved)
  })

  it("fills in every field that was not saved", async () => {
    expect(await readSaved(store, {}, version)).toEqual(defaults)
  })

  it("replaces every value of another type with its default", async () => {
    const damaged = Object.fromEntries(
      Object.entries(defaults as object).map(([key, value]) => [
        key,
        typeof value === "object" ? 7 : { not: "expected" },
      ])
    )
    expect(await readSaved(store, damaged, version)).toEqual(defaults)
  })

  it.each([["null"], ["[]"], ['"text"'], ["not json"]])(
    "starts with the defaults when the saved state is %s",
    async (content) => {
      window.localStorage.setItem(
        store.persist.getOptions().name!,
        content === "not json" ? content : `{"state":${content},"version":${version}}`
      )
      await store.persist.rehydrate()
      expect(written(store)).toEqual(defaults)
    }
  )

  const startsOver = startOverBefore === undefined ? it.skip : it
  startsOver("starts over from a version whose fields meant something else", async () => {
    expect(await readSaved(store, saved, startOverBefore! - 1)).toEqual(defaults)
  })
  startsOver("reads the first version whose fields mean the same", async () => {
    expect(await readSaved(store, saved, startOverBefore!)).toMatchObject(saved)
  })
})
