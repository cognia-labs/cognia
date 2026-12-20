/**
 * @jest-environment node
 *
 * Exercises the DEFAULT seams of the plugin controller (the lazy real-manager
 * wiring) by mocking the leaf modules they import, so the handler defaults run
 * end-to-end without a live PluginManager.
 */
import type { TuiAction } from "../state/types"

const managerCalls: string[] = []
const approved = new Set<string>()
jest.mock("@/lib/plugin/core/plugins-policy-storage", () => ({
  ...jest.requireActual("@/lib/plugin/core/plugins-policy-storage"),
  readPolicy: () => ({ trustedFrontendPlugins: [...approved] }),
}))
const fakeManager = {
  setFrontendTrust: async (id: string, next: boolean) => {
    if (next) approved.add(id)
    else approved.delete(id)
    managerCalls.push(`trust:${id}:${next}`)
  },
  reservePluginRuntimeGraph: () => ({}),
  releasePluginRuntimeGraph: () => true,
  withPluginPackageMutation: (_id: string, operation: () => Promise<void>) => operation(),
  setPluginIntent: jest.fn(
    async (id: string, intent: "enabled" | "disabled") =>
      void managerCalls.push(`intent:${intent}:${id}`)
  ),
  reloadPlugin: jest.fn(
    async (id: string, reason: string) => void managerCalls.push("reload:" + id + ":" + reason)
  ),
  enablePlugin: jest.fn(async (id: string) => void managerCalls.push(`enable:${id}`)),
  disablePlugin: jest.fn(async (id: string) => void managerCalls.push(`disable:${id}`)),
  loadPlugin: jest.fn(async (id: string) => void managerCalls.push(`load:${id}`)),
  unloadPlugin: jest.fn(async (id: string) => void managerCalls.push(`unload:${id}`)),
  registerDiskPlugin: jest.fn(
    async (m: { id: string }) => void managerCalls.push(`register:${m.id}`)
  ),
}

jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => fakeManager,
}))

jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({
      plugins: {
        demo: {
          manifest: { id: "demo", name: "Demo", version: "1.0.0", type: "frontend", tools: [] },
          path: path.join(base.home, "plugins", "demo"),
          status: "installed",
          source: "local",
        },
      },
    }),
  },
}))

jest.mock("@/lib/plugin/package/github-source", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-source"),
  fetchGithubPluginPreview: async () => ({
    ref: { owner: "o", repo: "r", ref: "a".repeat(40) },
    manifest: { id: "demo", name: "Demo", version: "1.0.0", type: "frontend", permissions: [] },
  }),
}))

jest.mock("@/lib/plugin/package/github-marketplace", () => ({
  fetchAllSourceEntries: async () => ({
    entries: [
      {
        name: "Demo",
        description: "a demo",
        github: { owner: "o", repo: "r", ref: "main", subdir: "plugins/demo" },
      },
    ],
    errors: [],
    results: ["main", "alt"].map((ref) => ({
      ok: true,
      catalog: {
        id: "o/r@" + ref,
        presets: [
          {
            id: "o/r:pair",
            name: "pair",
            members: [{ github: { owner: "o", repo: "r", ref, subdir: "plugins/demo" } }],
            missingPlugins: [],
          },
        ],
      },
    })),
  }),
}))

jest.mock("../../plugin/install", () => ({
  stageFromGithubRef: async () => ({
    commit: async () => void managerCalls.push("commit:demo"),
    discard: async () => {},
    fingerprint: "abc",
    id: "demo",
    dir: path.join(base.home, "plugins", "demo"),
    manifest: { id: "demo", name: "Demo", version: "1.0.0", type: "frontend" },
  }),
}))

import os from "node:os"
import nodeFs from "node:fs"
import path from "node:path"
import {
  pluginList,
  pluginFrontendTrust,
  pluginTrustAdd,
  pluginSetEnabled,
  pluginReload,
  pluginInstall,
  pluginUninstall,
  pluginMarketplace,
  pluginSourcesList,
  pluginSourcesAdd,
  pluginSourcesRemove,
  buildConsentSummary,
} from "./plugin-controller"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

function recorder() {
  const actions: TuiAction[] = []
  return { dispatch: (a: TuiAction) => actions.push(a), actions }
}

const base = {
  roots: ["/w"],
  home: "",
  getDisabled: () => new Set<string>(),
  recordOrigin: jest.fn(),
  removeOrigin: jest.fn(),
}

beforeEach(() => {
  managerCalls.length = 0
  approved.clear()
  base.home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-plugin-defaults-"))
})
afterEach(() => {
  nodeFs.rmSync(base.home, { recursive: true, force: true })
})

describe("controller default seams", () => {
  it("pluginList reads the manager store", async () => {
    const { dispatch, actions } = recorder()
    await pluginList({ ...base, dispatch })
    expect(actions[0]).toMatchObject({
      type: "OVERLAY_OPEN",
      overlay: { kind: "select", items: [{ id: "demo" }] },
    })
  })

  it("keeps publisher warnings separate from per-id frontend approval and revocation", async () => {
    const { dispatch, actions } = recorder()
    pluginTrustAdd("o", { ...base, dispatch })
    await pluginList({ ...base, dispatch })
    expect(actions.at(-1)).toMatchObject({
      overlay: { items: [{ hint: "frontend · awaiting approval" }] },
    })
    expect(approved.size).toBe(0)
    await pluginFrontendTrust("unknown", true, { ...base, dispatch })
    expect(approved.size).toBe(0)
    await pluginFrontendTrust("demo", true, { ...base, dispatch })
    expect(approved.has("demo")).toBe(true)
    expect(actions.at(-1)).toMatchObject({
      message: expect.stringContaining("/plugin enable demo"),
    })
    await pluginFrontendTrust("demo", false, { ...base, dispatch })
    expect(approved.has("demo")).toBe(false)
    expect(managerCalls).toEqual(["trust:demo:true", "trust:demo:false"])
  })

  it("pluginSetEnabled flips the real manager on", async () => {
    const { dispatch } = recorder()
    await pluginSetEnabled("demo", true, { ...base, dispatch, setEnabled: () => {} })
    expect(managerCalls).toContain("intent:enabled:demo")
  })

  it("pluginSetEnabled flips the real manager off", async () => {
    const { dispatch } = recorder()
    await pluginSetEnabled("demo", false, { ...base, dispatch, setEnabled: () => {} })
    expect(managerCalls).toContain("intent:disabled:demo")
  })

  it("pluginReload runs the manager lifecycle", async () => {
    const { dispatch } = recorder()
    await pluginReload("demo", { ...base, dispatch })
    expect(managerCalls).toEqual(["reload:demo:cli-reload"])
  })

  it("pluginInstall phase 1 previews via the github source", async () => {
    const { dispatch, actions } = recorder()
    await pluginInstall("o/r", { ...base, dispatch })
    expect(actions[0]).toMatchObject({
      overlay: {
        kind: "confirm",
        onConfirmCommand: "plugin install o/r --confirmed --pinned o/r@" + "a".repeat(40),
      },
    })
  })

  it("pluginInstall phase 2 downloads + registers via the manager", async () => {
    const { dispatch, actions } = recorder()
    await pluginInstall("o/r --confirmed --pinned o/r@" + "a".repeat(40), { ...base, dispatch })
    expect(managerCalls).toEqual(["commit:demo", "register:demo"])
    expect(actions.at(-1)).toMatchObject({
      message: expect.stringContaining("/plugin trust frontend demo"),
    })
    expect((actions[actions.length - 1] as { message: string }).message).toContain("Installed")
  })

  it("pluginUninstall resolves the dir from the store and unloads", async () => {
    const { dispatch, actions } = recorder()
    await pluginUninstall("demo", { ...base, dispatch })
    expect(managerCalls).toContain("unload:demo")
    expect((actions[actions.length - 1] as { message: string }).message).toContain("Uninstalled")
  })

  it("pluginUninstall errors when the plugin dir is unknown", async () => {
    const { dispatch, actions } = recorder()
    await pluginUninstall("ghost", { ...base, dispatch })
    expect((actions[0] as { message: string }).message).toMatch(/Uninstall failed.*unknown plugin/)
  })

  it("pluginMarketplace fetches catalog entries via the github marketplace", async () => {
    const { dispatch, actions } = recorder()
    await pluginMarketplace({ ...base, dispatch, getSources: () => ["o/r"] })
    expect(actions[actions.length - 1]).toMatchObject({
      overlay: {
        kind: "marketplace",
        entries: [{ name: "Demo", installRef: "o/r@main/plugins/demo" }],
        presets: [
          { id: "o/r@main:pair", members: ["o/r@main/plugins/demo"] },
          { id: "o/r@alt:pair", members: ["o/r@alt/plugins/demo"] },
        ],
      },
    })
  })

  it("source list/add/remove default to the real JSON store", () => {
    const home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-src-"))
    try {
      const a = recorder()
      pluginSourcesList({ roots: [], home, dispatch: a.dispatch })
      expect((a.actions[0] as { message: string }).message).toContain("No marketplace sources")

      const b = recorder()
      pluginSourcesAdd("owner/repo", { roots: [], home, dispatch: b.dispatch })
      const file = path.join(home, ".cognia", "plugin-marketplace-sources.json")
      expect(JSON.parse(nodeFs.readFileSync(file, "utf8")).sources).toEqual(["owner/repo"])

      const c = recorder()
      pluginSourcesList({ roots: [], home, dispatch: c.dispatch })
      expect((c.actions[0] as { message: string }).message).toContain("owner/repo")

      pluginSourcesRemove("owner/repo", { roots: [], home, dispatch: recorder().dispatch })
      expect(JSON.parse(nodeFs.readFileSync(file, "utf8")).sources).toEqual([])
    } finally {
      nodeFs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("buildConsentSummary falls back to id when name is absent and shows no network section", () => {
    const body = buildConsentSummary(
      { id: "x.y", version: "1.0.0", type: "frontend" } as unknown as PluginManifest,
      { ref: "o/r", alreadyInstalled: false }
    )
    expect(body).toContain("Install x.y?")
    expect(body).not.toContain("Network egress")
  })
})
