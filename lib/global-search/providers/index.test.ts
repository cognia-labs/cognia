import { KIND_SCOPES, type GlobalSearchKind } from "../types"
import { __resetGlobalSearchRegistryForTesting, listGlobalSearchProviders } from "../registry"
import { activeHostModules } from "@/lib/modules/registry"
import { headlessBuiltinGlobalSearchProviders } from "./headless"
import { builtinGlobalSearchProviders, registerBuiltinGlobalSearchProviders } from "./index"

jest.mock("@/lib/db/characters", () => ({ listCharacters: jest.fn(async () => []) }))
jest.mock("@/lib/db/teams", () => ({ listTeams: jest.fn(async () => []) }))
jest.mock("@/lib/db/memories", () => ({ listMemories: jest.fn(async () => []) }))
jest.mock("@/lib/db/skills", () => ({ listSkills: jest.fn(async () => []) }))
jest.mock("@/lib/db/workflows", () => ({ listWorkflowsByUpdated: jest.fn(async () => []) }))
jest.mock("@/lib/db/mcp-servers", () => ({ listMcpServers: jest.fn(async () => []) }))
jest.mock("@/lib/db/plugins", () => ({ listPlugins: jest.fn(async () => []) }))
jest.mock("@/lib/db/platform-identities", () => ({
  listMergedGroups: jest.fn(async () => []),
}))
jest.mock("@/lib/db/issues", () => ({ listIssues: jest.fn(async () => []) }))
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  getSchedulerDataSource: () => ({ listTasks: jest.fn(async () => []) }),
}))
jest.mock("@/lib/templates/catalog", () => ({
  templateCatalog: { getSnapshot: () => ({ revision: 0, definitions: [] }) },
}))
jest.mock("@/lib/chat/search/engine", () => ({
  searchChatHistory: jest.fn(async () => ({
    results: [],
    moreOlderHistory: false,
    indexIncomplete: false,
  })),
}))

describe("built-in provider roster", () => {
  beforeEach(() => __resetGlobalSearchRegistryForTesting())

  it("covers every kind exactly once with unique ids, module providers included", async () => {
    // Squads contributes its provider from `lib/squads/module.ts` (ADR-0250 §14),
    // and the terminal module adds project actions and SSH folders to two kinds
    // the built-ins already cover.
    const EXTRA: GlobalSearchKind[] = ["action", "action", "workspace"]
    const contributed = await Promise.all(
      activeHostModules()
        .filter((manifest) => manifest.searchProviders)
        .map(async (manifest) => (await manifest.searchProviders!()).searchProviders)
    )
    const providers = [...builtinGlobalSearchProviders(), ...contributed.flat()]
    const kinds = providers.map((p) => p.kind).sort()
    const expected = [...(Object.keys(KIND_SCOPES) as GlobalSearchKind[]), ...EXTRA].sort()
    expect(kinds).toEqual(expected)
    expect(new Set(providers.map((p) => p.id)).size).toBe(providers.length)
    expect(providers.every((p) => p.id.startsWith("builtin."))).toBe(true)
  })

  it("registers idempotently and threads message deps through", () => {
    const pendingRows = jest.fn(() => [])
    const ids = registerBuiltinGlobalSearchProviders({ messages: { pendingRows } })
    expect(listGlobalSearchProviders().map((p) => p.id)).toEqual(ids)
    registerBuiltinGlobalSearchProviders()
    expect(listGlobalSearchProviders()).toHaveLength(ids.length)
  })

  it("composes the headless built-in roster and adds only documented shell/UI-only kinds", () => {
    const all = builtinGlobalSearchProviders()
    const headless = headlessBuiltinGlobalSearchProviders()
    const allIds = new Set(all.map((p) => p.id))
    for (const provider of headless) {
      expect(allIds.has(provider.id)).toBe(true)
    }
    const headlessKinds = new Set(headless.map((p) => p.kind))
    const uiOnlyKinds = all
      .filter((p) => !headlessKinds.has(p.kind))
      .map((p) => p.kind)
      .sort()
    expect(uiOnlyKinds).toEqual([
      "action",
      "artifact",
      "canvas-document",
      "library-file",
      "navigation",
      "plugin-action",
      "settings",
      "workbench-panel",
    ])
  })
})
