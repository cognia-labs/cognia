/** @jest-environment jsdom */

import {
  activateAccountStorageLifecycles,
  __resetAccountStorageRegistryForTesting,
} from "@/lib/accounts/account-storage-registry"
import {
  loadedArtifactSources,
  loadedCanvasSources,
  purgeProjectBuckets,
  registerArtifactSources,
  registerProjectBucketPurger,
  workspaceOwnsArtifact,
  workspaceOwnsCanvas,
} from "./project-bucket-purge"

beforeEach(() => {
  __resetAccountStorageRegistryForTesting()
  window.localStorage.clear()
})

it("reads the mounted artifact collection on demand, including before the first save", () => {
  let sources: Record<string, { sessionId: string }> = {}
  registerArtifactSources(
    () => sources,
    () => ({ doc: { sessionId: "canvas-session" } })
  )
  sources = { fresh: { sessionId: "s" } }
  expect(loadedArtifactSources().fresh?.sessionId).toBe("s")
  expect(loadedCanvasSources().doc?.sessionId).toBe("canvas-session")
  sources = {}
  expect(loadedArtifactSources().fresh).toBeUndefined()
})

it("purges loaded stores and the mounted account's legacy project data", () => {
  activateAccountStorageLifecycles("acct")
  const livePurge = jest.fn()
  registerProjectBucketPurger("test-live-store", livePurge)
  window.localStorage.setItem(
    "cognia-artifacts:acct",
    JSON.stringify({
      version: 5,
      state: {
        artifacts: {
          remove: { id: "remove", projectId: "A" },
          keep: { id: "keep", projectId: "B" },
        },
        canvasDocuments: {
          removeCanvas: { id: "removeCanvas", projectId: "A" },
          keepCanvas: { id: "keepCanvas", projectId: "B" },
        },
        pendingReviews: { remove: {}, keepCanvas: {} },
        openArtifactIdsBySession: { s1: ["remove", "keep"], s2: ["remove"] },
        activeArtifactIdBySession: { s1: "remove", s2: "keep" },
        activeCanvasId: "removeCanvas",
      },
    })
  )
  window.localStorage.setItem(
    "cognia-agent-teams:acct",
    JSON.stringify({
      version: 4,
      state: {
        teams: {
          removeTeam: { id: "removeTeam", projectId: "A" },
          keepTeam: { id: "keepTeam", projectId: "B" },
          // A pre-isolation row (no projectId): not this workspace's, so the
          // purge leaves it — persist v7 stamps it DEFAULT_PROJECT_ID on load.
          legacyTeam: { id: "legacyTeam" },
        },
        teammates: {
          removeMate: { id: "removeMate", teamId: "removeTeam" },
          keepMate: { id: "keepMate", teamId: "keepTeam" },
        },
        tasks: {
          removeTask: { id: "removeTask", teamId: "removeTeam" },
          keepTask: { id: "keepTask", teamId: "keepTeam" },
        },
        activeTeamId: "removeTeam",
      },
    })
  )

  purgeProjectBuckets("A")

  expect(livePurge).toHaveBeenCalledWith("A")
  const artifacts = JSON.parse(window.localStorage.getItem("cognia-artifacts:acct")!)
  expect(artifacts.state).toMatchObject({
    artifacts: { keep: expect.any(Object) },
    canvasDocuments: { keepCanvas: expect.any(Object) },
    pendingReviews: { keepCanvas: {} },
    openArtifactIdsBySession: { s1: ["keep"] },
    activeArtifactIdBySession: { s2: "keep" },
    activeCanvasId: null,
  })
  const teams = JSON.parse(window.localStorage.getItem("cognia-agent-teams:acct")!)
  expect(Object.keys(teams.state.teams).sort()).toEqual(["keepTeam", "legacyTeam"])
  expect(teams.state).toMatchObject({
    teams: { keepTeam: expect.any(Object) },
    teammates: { keepMate: expect.any(Object) },
    tasks: { keepTask: expect.any(Object) },
    activeTeamId: null,
  })
})

it("leaves malformed snapshots untouched", () => {
  window.localStorage.setItem("cognia-artifacts", "{not-json")
  purgeProjectBuckets("A")
  expect(window.localStorage.getItem("cognia-artifacts")).toBe("{not-json")
})

it("removes only deleted IDs from current preferences and never touches another account", () => {
  const state = {
    activeArtifactIdBySession: { first: "gone", second: "keep" },
    openArtifactIdsBySession: { first: ["gone", "keep"], second: ["keep"] },
    artifactWorkspace: { recentArtifactIds: ["gone", "keep"] },
  }
  const raw = JSON.stringify({ version: 7, state })
  localStorage.setItem("cognia-artifacts", raw)
  localStorage.setItem("cognia-artifacts:other", raw)
  const team = JSON.stringify({ version: 5, state: { teams: { t: { projectId: "A" } } } })
  localStorage.setItem("cognia-agent-teams:other", team)
  purgeProjectBuckets("A", localStorage, { artifactIds: new Set(["gone"]), sessionIds: new Set() })
  expect(localStorage.getItem("cognia-artifacts:other")).toBe(raw)
  expect(localStorage.getItem("cognia-agent-teams:other")).toBe(team)
  expect(JSON.parse(localStorage.getItem("cognia-artifacts")!).state).toEqual({
    activeArtifactIdBySession: { second: "keep" },
    openArtifactIdsBySession: { first: ["keep"], second: ["keep"] },
    artifactWorkspace: { recentArtifactIds: ["keep"] },
  })
})

describe("which documents a workspace's purge or move takes (W01)", () => {
  const selection = {
    artifactIds: new Set(["named"]),
    sessionIds: new Set(["here"]),
    canvasIds: new Set(["named"]),
  }
  const document = (sessionId: string | undefined, projectId?: string, id = "doc") =>
    ({ id, sessionId, projectId }) as { id: string; sessionId: string; projectId?: string }

  it.each([
    ["one its database rows name", document("elsewhere", "B", "named"), true],
    ["one a conversation of the workspace holds, whatever its label", document("here", "B"), true],
    ["one another conversation holds, whatever its label", document("elsewhere", "A"), false],
    ["one no conversation holds, by its label", document(undefined, "A"), true],
    ["one no conversation holds, labelled elsewhere", document(undefined, "B"), false],
  ])("%s", (_, row, taken) => {
    expect(workspaceOwnsArtifact(row, "A", selection)).toBe(taken)
    expect(workspaceOwnsCanvas(row, "A", selection)).toBe(taken)
  })

  it("goes by the label alone when nobody says what the workspace holds", () => {
    expect(workspaceOwnsCanvas(document("elsewhere", "A"), "A")).toBe(true)
    expect(workspaceOwnsCanvas(document("here", "B"), "A")).toBe(false)
  })
})
