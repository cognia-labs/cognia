const mockListPlugins = jest.fn()
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: () => mockListPlugins(),
  getPlugin: async (id: string) =>
    (await mockListPlugins()).find((row: { id: string }) => row.id === id),
}))
const mockLookup = jest.fn()
jest.mock("@/lib/plugin/package/github-updates", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-updates"),
  lookupGithubReleases: (plugins: unknown) => mockLookup(plugins),
}))
const mockPreview = jest.fn()
jest.mock("@/lib/plugin/package/github-source", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-source"),
  fetchGithubPluginPreview: (ref: unknown) => mockPreview(ref),
}))
const mockInstall = jest.fn()
jest.mock("./paired-host-packages", () => ({
  installGithubPluginOnHost: (...args: unknown[]) => mockInstall(...args),
}))

import { PluginInstallCancelledError } from "./install-cancellation"
import { PairedHostUpdater } from "./paired-host-updater"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"

const COMMIT = "a".repeat(40)
const NEXT = { owner: "acme", repo: "store", subdir: "plugins/demo" }
const row = (over: object = {}) => ({
  id: "demo",
  version: "1.0.0",
  sourceUrl: `https://github.com/acme/store/tree/${COMMIT}/plugins/demo`,
  manifest: { id: "demo", version: "1.0.0", permissions: [] },
  ...over,
})
const preview = (over: object = {}) => ({
  manifest: { id: "demo", version: "2.0.0", permissions: [], ...over },
  ref: { ...NEXT, ref: "b".repeat(40) },
  generatedFiles: {},
})
const answers = (releases: unknown[], failures: string[] = []) =>
  new Map([["demo", { releases, failures }]])

let updater: PairedHostUpdater
beforeEach(() => {
  jest.clearAllMocks()
  updater = new PairedHostUpdater()
  mockListPlugins.mockResolvedValue([row()])
  mockLookup.mockResolvedValue(answers([{ version: "2.0.0", ref: NEXT }]))
  mockPreview.mockResolvedValue(preview())
  mockInstall.mockResolvedValue({ pluginId: "demo", version: "2.0.0" })
})

it.each([{ source: "builtin" }, { source: "marketplace", path: "builtin://demo" }])(
  "never replaces a bundled row from a GitHub metadata URL (%j)",
  async (installed) => {
    mockListPlugins.mockResolvedValue([row(installed)])
    const report = await updater.checkForUpdatesDetailed(["demo"])
    expect(report.updates).toEqual([])
    expect(report.uncheckableIds?.has("demo")).toBe(true)
    await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({ success: false })
    expect(mockInstall).not.toHaveBeenCalled()
  }
)

it("does not carry checked releases into a later activation of the same Host", async () => {
  await updater.checkForUpdates()
  await runRuntimeTargetTransition(async () => {})
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({ success: false })
  expect(mockInstall).not.toHaveBeenCalled()
})

it("drops a lookup completed after a route switch", async () => {
  mockLookup.mockImplementationOnce(async () => {
    await runRuntimeTargetTransition(async () => {})
    return answers([{ version: "2.0.0", ref: NEXT }])
  })
  await expect(updater.checkForUpdates()).rejects.toBeInstanceOf(PluginInstallCancelledError)
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({ success: false })
  expect(mockInstall).not.toHaveBeenCalled()
})

it("does not send a preview to a new Host after it downloads", async () => {
  await updater.checkForUpdates()
  mockPreview.mockImplementationOnce(async () => {
    await runRuntimeTargetTransition(async () => {})
    return preview()
  })
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({
    success: false,
    cancelled: true,
  })
  expect(mockInstall).not.toHaveBeenCalled()
})

it("does not use the prior source to update a reinstalled same-id row", async () => {
  await updater.checkForUpdates()
  mockListPlugins.mockResolvedValue([row({ sourceUrl: "https://github.com/vendor/replacement" })])
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({ success: false })
  expect(mockInstall).not.toHaveBeenCalled()
})

it("reads where the Host installed a plugin from its row, and offers the listed version", async () => {
  mockListPlugins.mockResolvedValue([row(), row({ id: "local", sourceUrl: undefined })])
  const report = await updater.checkForUpdatesDetailed()
  expect(mockLookup).toHaveBeenCalledWith([
    {
      id: "demo",
      version: "1.0.0",
      origin: {
        kind: "github",
        owner: "acme",
        repo: "store",
        subdir: "plugins/demo",
        commit: COMMIT,
      },
    },
  ])
  expect(report.updates).toEqual([
    expect.objectContaining({ pluginId: "demo", latestVersion: "2.0.0", breaking: true }),
  ])
  expect([...report.checkedIds].sort()).toEqual(["demo", "local"])
  expect([...report.uncheckableIds!]).toEqual(["local"])
})

it("tells a plugin that is up to date, unlisted, unread or gone apart", async () => {
  mockLookup.mockResolvedValue(answers([{ version: "1.0.0", ref: NEXT }]))
  let report = await updater.checkForUpdatesDetailed(["demo", "gone"])
  expect(report.updates).toEqual([])
  expect([...report.checkedIds]).toEqual(["demo"])
  expect([...report.failedIds]).toEqual(["gone"])
  mockLookup.mockResolvedValue(answers([]))
  report = await updater.checkForUpdatesDetailed(["demo"])
  expect([...report.uncheckableIds!]).toEqual(["demo"])
  mockLookup.mockResolvedValue(answers([], ["offline"]))
  report = await updater.checkForUpdatesDetailed(["demo"])
  expect([...report.failedIds]).toEqual(["demo"])
  expect(report.checkedIds.size).toBe(0)
})

it("has the Host install the reviewed commit", async () => {
  const stages: string[] = []
  updater.onProgress(({ stage }) => stages.push(stage))
  await updater.checkForUpdates()
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({
    success: true,
    previousVersion: "1.0.0",
    newVersion: "2.0.0",
  })
  expect(mockPreview).toHaveBeenCalledWith(NEXT)
  expect(mockInstall).toHaveBeenCalledWith(preview(), { signal: expect.any(AbortSignal) })
  expect(stages).toEqual(["downloading", "installing", "complete"])
  // Applied, so it is not offered again.
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({ success: false })
})

it("asks before an update that wants more than the user granted", async () => {
  mockPreview.mockResolvedValue(preview({ permissions: ["shell:execute"] }))
  await updater.checkForUpdates()
  const first = await updater.installUpdate("demo", "2.0.0")
  expect(first).toMatchObject({ success: false, reviewRequired: { pluginId: "demo" } })
  expect(mockInstall).not.toHaveBeenCalled()
  await expect(
    updater.installUpdate("demo", "2.0.0", {
      approvedScopeReview: { approvalKey: first.reviewRequired!.approvalKey },
    })
  ).resolves.toMatchObject({ success: true })
})

it("refuses a repository that holds another version than its catalog lists", async () => {
  mockPreview.mockResolvedValue(preview({ version: "3.0.0" }))
  await updater.checkForUpdates()
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({
    success: false,
    error: expect.stringContaining("demo@3.0.0"),
  })
  expect(mockInstall).not.toHaveBeenCalled()
})

it("cancels a running update, and tells a kept but stopped package from a failure", async () => {
  await updater.checkForUpdates()
  mockInstall.mockImplementationOnce(
    (_preview: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new PluginInstallCancelledError()))
      )
  )
  const running = updater.installUpdate("demo", "2.0.0")
  await new Promise((resolve) => setTimeout(resolve, 0))
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({
    error: expect.stringContaining("already in progress"),
  })
  updater.cancelUpdate("demo")
  await expect(running).resolves.toMatchObject({ success: false, cancelled: true })

  mockInstall.mockRejectedValueOnce(new Error("plugin_restart_required: demo: kept"))
  await expect(updater.installUpdate("demo", "2.0.0")).resolves.toMatchObject({
    success: false,
    requiresRestart: true,
  })
})
