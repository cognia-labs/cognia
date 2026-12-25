import { invoke } from "@tauri-apps/api/core"
import type { GithubMarketplaceEntry } from "./github-marketplace"
import type { GithubPluginRef } from "./github-source"
import { lookupGithubReleases, stageGithubUpdate, type GithubInstallOrigin } from "./github-updates"

const listMarketplaceSources = jest.fn()
jest.mock("@/lib/db/plugin-marketplace-sources", () => ({
  listMarketplaceSources: () => listMarketplaceSources(),
}))
const loadSourceCatalogs = jest.fn()
jest.mock("@/stores/plugin-runtime/plugin-catalog-store", () => ({
  loadSourceCatalogs: (rows: unknown) => loadSourceCatalogs(rows),
}))
const fetchGithubPluginPreview = jest.fn()
jest.mock("./github-source", () => ({
  ...jest.requireActual("./github-source"),
  fetchGithubPluginPreview: (ref: unknown) => fetchGithubPluginPreview(ref),
}))
const discardStagedPluginUpdate = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./marketplace", () => ({
  getPluginMarketplace: () => ({
    discardStagedPluginUpdate: (staged: unknown) => discardStagedPluginUpdate(staged),
  }),
}))
const isTauri = jest.fn(() => true)
jest.mock("@/lib/native/utils", () => ({ isTauri: () => isTauri() }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))

const COMMIT = "a".repeat(40)
const NEXT_COMMIT = "b".repeat(40)
const TRANSACTION = "123e4567-e89b-42d3-a456-426614174000"

const source = (repoRef: string) => ({ id: repoRef, repoRef, name: repoRef, addedAt: 1 })
const origin = (over: Partial<GithubInstallOrigin> = {}): GithubInstallOrigin => ({
  kind: "github",
  owner: "acme",
  repo: "store",
  subdir: "plugins/tool",
  commit: COMMIT,
  ...over,
})
function entry(
  over: Partial<GithubMarketplaceEntry>,
  github: Partial<GithubPluginRef> = {}
): GithubMarketplaceEntry {
  return {
    id: "tool",
    name: "Tool",
    version: "2.0.0",
    type: "plugin",
    source: "git",
    github: { owner: "acme", repo: "store", ref: "stable", subdir: "plugins/tool", ...github },
    ...over,
  } as GithubMarketplaceEntry
}
const listed = (repoRef: string, ...entries: GithubMarketplaceEntry[]) => ({
  repoRef,
  ok: true,
  catalog: { entries },
})

beforeEach(() => {
  jest.clearAllMocks()
  isTauri.mockReturnValue(true)
})

describe("lookupGithubReleases", () => {
  it("reads only the catalogs of the repositories plugins came from", async () => {
    const own = source("Acme/Store@stable")
    listMarketplaceSources.mockResolvedValue([source("other/store"), own, source("not a ref")])
    loadSourceCatalogs.mockResolvedValue([listed(own.repoRef, entry({}))])

    const answers = await lookupGithubReleases([{ id: "tool", origin: origin() }])

    expect(loadSourceCatalogs).toHaveBeenCalledWith([own])
    expect(answers.get("tool")).toEqual({
      releases: [{ version: "2.0.0", ref: entry({}).github }],
      failures: [],
    })
  })

  it("never offers another repository's plugin of the same id", async () => {
    listMarketplaceSources.mockResolvedValue([source("other/store")])
    const answers = await lookupGithubReleases([{ id: "tool", origin: origin() }])
    expect(loadSourceCatalogs).not.toHaveBeenCalled()
    expect(answers.get("tool")).toEqual({ releases: [], failures: [] })
  })

  it("follows a declared id to a new directory, and an undeclared one by its directory", async () => {
    listMarketplaceSources.mockResolvedValue([source("acme/store")])
    loadSourceCatalogs.mockResolvedValue([
      listed(
        "acme/store",
        entry({}, { subdir: "moved/tool" }),
        entry({ id: "acme/store:Plain", name: "Plain" }, { subdir: "plugins/plain" }),
        // Declares another plugin's id in the directory this one came from.
        entry({ id: "taken", version: "9.0.0" }, { subdir: "plugins/replaced" })
      ),
    ])
    const answers = await lookupGithubReleases([
      { id: "tool", origin: origin() },
      { id: "plain", origin: origin({ subdir: "plugins/plain" }) },
      { id: "replaced", origin: origin({ subdir: "plugins/replaced" }) },
    ])
    expect(answers.get("tool")!.releases[0].ref.subdir).toBe("moved/tool")
    expect(answers.get("plain")!.releases).toHaveLength(1)
    expect(answers.get("replaced")!.releases).toEqual([])
  })

  it("ignores an entry whose version cannot be compared", async () => {
    listMarketplaceSources.mockResolvedValue([source("acme/store")])
    loadSourceCatalogs.mockResolvedValue([listed("acme/store", entry({ version: "" }))])
    const answers = await lookupGithubReleases([{ id: "tool", origin: origin() }])
    expect(answers.get("tool")).toEqual({ releases: [], failures: [] })
  })

  it("keeps the release of one catalog when another of the repository fails", async () => {
    listMarketplaceSources.mockResolvedValue([
      source("acme/store@stable"),
      source("acme/store@next"),
    ])
    loadSourceCatalogs.mockResolvedValue([
      listed("acme/store@stable", entry({})),
      { repoRef: "acme/store@next", ok: false, message: "GitHub API rate limit reached" },
    ])
    const answers = await lookupGithubReleases([{ id: "tool", origin: origin() }])
    expect(answers.get("tool")).toMatchObject({
      releases: [{ version: "2.0.0" }],
      failures: ["GitHub API rate limit reached"],
    })
  })
})

describe("stageGithubUpdate", () => {
  const release = { version: "2.0.0", ref: entry({}).github }
  const manifest = {
    id: "tool",
    name: "Tool",
    version: "2.0.0",
    description: "A tool",
    type: "frontend",
    capabilities: [],
    main: "index.js",
  }
  const native = (over: Record<string, unknown> = {}) => ({
    transactionId: TRANSACTION,
    manifest,
    path: "/plugins/tool",
    readme: "# Tool",
    licenseText: null,
    repo: "acme/store",
    gitRef: NEXT_COMMIT,
    ...over,
  })

  beforeEach(() => {
    fetchGithubPluginPreview.mockResolvedValue({
      manifest,
      generatedFiles: { "plugin.json": "{}" },
      ref: { ...release.ref, ref: NEXT_COMMIT },
    })
    jest.mocked(invoke).mockResolvedValue(native())
  })

  it("stages the previewed commit without committing it", async () => {
    const result = await stageGithubUpdate("tool", release)
    expect(fetchGithubPluginPreview).toHaveBeenCalledWith(release.ref)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("plugin_install_from_github", {
      repo: "acme/store",
      gitRef: NEXT_COMMIT,
      subdir: "plugins/tool",
      generatedFiles: { "plugin.json": "{}" },
      deferCommit: true,
    })
    expect(result).toEqual({
      staged: { transactionId: TRANSACTION, pluginId: "tool", version: "2.0.0", manifest },
      origin: origin({ commit: NEXT_COMMIT }),
      details: {
        readme: "# Tool",
        licenseText: undefined,
        sourceUrl: `https://github.com/acme/store/tree/${NEXT_COMMIT}/plugins/tool`,
      },
    })
    expect(discardStagedPluginUpdate).not.toHaveBeenCalled()
  })

  it("downloads nothing when the repository holds another version than the catalog lists", async () => {
    fetchGithubPluginPreview.mockResolvedValue({
      manifest: { ...manifest, version: "1.9.0" },
      generatedFiles: {},
      ref: release.ref,
    })
    await expect(stageGithubUpdate("tool", release)).rejects.toThrow(
      "lists tool@2.0.0, but its repository holds tool@1.9.0"
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it.each([
    ["another plugin", { manifest: { ...manifest, id: "other" } }, "holds other@2.0.0"],
    ["an invalid manifest", { manifest: { ...manifest, name: "" } }, "Invalid plugin manifest"],
    ["an unpinned revision", { gitRef: "stable" }, "did not report the commit"],
  ])("discards a staged package that is %s", async (_label, over, message) => {
    jest.mocked(invoke).mockResolvedValue(native(over))
    await expect(stageGithubUpdate("tool", release)).rejects.toThrow(message)
    expect(discardStagedPluginUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: TRANSACTION })
    )
  })

  it("refuses an install the host did not stage", async () => {
    jest.mocked(invoke).mockResolvedValue(native({ transactionId: null }))
    await expect(stageGithubUpdate("tool", release)).rejects.toThrow("staged install transaction")
  })

  it("needs the desktop app", async () => {
    isTauri.mockReturnValue(false)
    await expect(stageGithubUpdate("tool", release)).rejects.toThrow("desktop app")
    expect(fetchGithubPluginPreview).not.toHaveBeenCalled()
  })
})
