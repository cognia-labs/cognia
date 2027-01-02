const mockUpdate = jest.fn(async (_id: string, _patch: unknown) => {})
jest.mock("@/lib/db/plugins", () => ({
  updatePlugin: (id: string, patch: unknown) => mockUpdate(id, patch),
}))
const mockRecord = jest.fn(async (_input: unknown) => {})
jest.mock("./install-origin", () => ({
  ...jest.requireActual("./install-origin"),
  recordInstallOrigin: (input: unknown) => mockRecord(input),
}))

import { recordGithubInstall } from "./github-install-record"

const COMMIT = "a".repeat(40)
const answer = {
  manifest: { id: "demo", version: "1.0.0" },
  readme: "# Demo",
  licenseText: null,
  repo: "acme/store",
  gitRef: COMMIT,
}

beforeEach(() => jest.clearAllMocks())

it("records the commit and folder, and shows the same place as the source", async () => {
  await recordGithubInstall(answer, { subdir: "plugins/demo" })
  expect(mockUpdate).toHaveBeenCalledWith("demo", {
    readme: "# Demo",
    licenseText: undefined,
    sourceUrl: `https://github.com/acme/store/tree/${COMMIT}/plugins/demo`,
  })
  expect(mockRecord).toHaveBeenCalledWith({
    pluginId: "demo",
    version: "1.0.0",
    origin: {
      kind: "github",
      owner: "acme",
      repo: "store",
      subdir: "plugins/demo",
      commit: COMMIT,
    },
    viaCogpack: undefined,
  })
})

it("writes the page details after the origin, whose record clears them for a branch (L08)", async () => {
  await recordGithubInstall({ ...answer, gitRef: "main" })
  expect(mockRecord.mock.invocationCallOrder[0]).toBeLessThan(
    mockUpdate.mock.invocationCallOrder[0]!
  )
  expect(mockUpdate).toHaveBeenCalledWith(
    "demo",
    expect.objectContaining({ readme: "# Demo", sourceUrl: expect.stringContaining("acme/store") })
  )
})

it("pins nothing for a branch, and still records when the page details fail", async () => {
  mockUpdate.mockRejectedValueOnce(new Error("database closed"))
  await recordGithubInstall({ ...answer, gitRef: "main" })
  expect(mockRecord).toHaveBeenCalledWith(
    expect.objectContaining({ origin: { kind: "local", via: "directory" } })
  )
})
