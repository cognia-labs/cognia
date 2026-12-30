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
