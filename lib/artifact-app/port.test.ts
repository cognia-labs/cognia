import type { ArtifactAppInstall } from "@/types/artifact-app/install"

jest.mock("./installs", () => ({
  currentInstallForArtifact: jest.fn(),
  getInstallForArtifact: jest.fn(),
  inStandaloneTarget: jest.fn(() => true),
  installedArtifactIds: jest.fn(() => new Set(["a1"])),
  listInstalls: jest.fn(),
  startInstallTracking: jest.fn(),
  subscribeInstalls: jest.fn(() => () => undefined),
}))
jest.mock("./operations", () => ({
  publishToApp: jest.fn(async () => undefined),
  uninstallApp: jest.fn(async () => undefined),
}))
jest.mock("./flag", () => ({ currentArtifactAppsUnavailableReason: jest.fn(() => null) }))
jest.mock("@/lib/artifacts/publications", () => ({ readPublication: jest.fn() }))
jest.mock("./native", () => ({ hostArtifactAppNative: jest.fn(() => ({ kind: "native" })) }))
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: { getState: jest.fn(() => ({ artifacts: {} })) },
}))
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { readPublication } from "@/lib/artifacts/publications"
import { currentArtifactAppsUnavailableReason } from "./flag"
import {
  currentInstallForArtifact,
  getInstallForArtifact,
  inStandaloneTarget,
  listInstalls,
  startInstallTracking,
} from "./installs"
import { publishToApp, uninstallApp } from "./operations"
import { installMatches, port } from "./port"
import {
  answerAgentDeletion,
  mountArtifactAppRequestHost,
  readAgentDeletionRequests,
  readPublishRequest,
  resetArtifactAppRequestsForTests,
} from "./requests"

const install = (overrides: Partial<ArtifactAppInstall> = {}) =>
  ({
    installId: "i1",
    artifactId: "a1",
    sessionId: "s1",
    projectId: "p1",
    displayName: "Todos",
    ...overrides,
  }) as ArtifactAppInstall

const startedOnLoad = (startInstallTracking as jest.Mock).mock.calls.length

beforeEach(() => {
  resetArtifactAppRequestsForTests()
  ;(uninstallApp as jest.Mock).mockClear()
  ;(useArtifactStore.getState as jest.Mock).mockReturnValue({ artifacts: {} })
})

describe("installMatches", () => {
  it("matches by artifact, conversation or project as recorded", () => {
    expect(installMatches(install(), { artifactIds: ["a1"] })).toBe(true)
    expect(installMatches(install(), { sessionIds: ["s1"] })).toBe(true)
    expect(installMatches(install(), { projectId: "p1" })).toBe(true)
    expect(
      installMatches(install(), { artifactIds: ["a2"], sessionIds: ["s2"], projectId: "p2" })
    ).toBe(false)
  })

  it("follows the source when it moved since install", () => {
    ;(useArtifactStore.getState as jest.Mock).mockReturnValue({
      artifacts: { a1: { sessionId: "s9", projectId: undefined } },
    })
    expect(installMatches(install(), { sessionIds: ["s1"] })).toBe(false)
    expect(installMatches(install(), { sessionIds: ["s9"] })).toBe(true)
    // Detached from its project: a project deletion no longer reaches it.
    expect(installMatches(install(), { projectId: "p1" })).toBe(false)
  })
})

jest.mock("@/lib/db/project-scope", () => ({ workspaceAppInstalls: jest.fn() }))

describe("the artifact-installs port", () => {
  it("uses cascade ownership for a workspace preview even if a stale label matches", async () => {
    const { workspaceAppInstalls } = jest.requireMock("@/lib/db/project-scope")
    workspaceAppInstalls.mockResolvedValue([])
    jest.mocked(listInstalls).mockResolvedValue([install()])
    expect(await port.findInstalls({ projectId: "p1", sessionIds: [] })).toEqual([])
    expect(workspaceAppInstalls).toHaveBeenCalledWith("p1", [])
  })
  it("starts following the database when it loads", () => {
    expect(startedOnLoad).toBe(1)
    expect(port.protectedArtifactIds()).toEqual(new Set(["a1"]))
  })

  it("finds the installs a deletion would reach", async () => {
    ;(listInstalls as jest.Mock).mockResolvedValue([
      install(),
      install({ installId: "i2", artifactId: "a2", sessionId: "s2", projectId: undefined }),
    ])
    await expect(port.findInstalls({ sessionIds: ["s2"] })).resolves.toEqual([
      {
        installId: "i2",
        artifactId: "a2",
        displayName: "Todos",
        sessionId: "s2",
        projectId: undefined,
      },
    ])
  })

  it("uninstalls each install a confirmed deletion names", async () => {
    await port.uninstallForDeletion(["i1", "i2"])
    expect((uninstallApp as jest.Mock).mock.calls.map((call) => call[0])).toEqual(["i1", "i2"])
  })

  it("lets the agent delete a source that is not installed", async () => {
    ;(getInstallForArtifact as jest.Mock).mockResolvedValue(undefined)
    await expect(port.confirmAgentDeletion("a1")).resolves.toBe("uninstalled")
    expect(uninstallApp).not.toHaveBeenCalled()
  })

  it("keeps an installed app unless the person agrees", async () => {
    ;(getInstallForArtifact as jest.Mock).mockResolvedValue(install())
    // Nobody to ask.
    await expect(port.confirmAgentDeletion("a1")).resolves.toBe("kept")
    mountArtifactAppRequestHost()
    const kept = port.confirmAgentDeletion("a1")
    await Promise.resolve()
    answerAgentDeletion(readAgentDeletionRequests()[0].requestId, "keep")
    await expect(kept).resolves.toBe("kept")
    const agreed = port.confirmAgentDeletion("a1")
    await Promise.resolve()
    answerAgentDeletion(readAgentDeletionRequests()[0].requestId, "uninstall")
    await expect(agreed).resolves.toBe("uninstalled")
    expect(uninstallApp).toHaveBeenCalledWith("i1", { native: { kind: "native" } })
  })

  it("raises the publish dialog", () => {
    port.requestPublish("a1")
    expect(readPublishRequest()?.artifactId).toBe("a1")
  })

  describe("canPublish", () => {
    it("is true for a settled install where apps are offered", () => {
      ;(currentInstallForArtifact as jest.Mock).mockReturnValue(install({ state: "installed" }))
      expect(port.canPublish("a1")).toBe(true)
      ;(currentInstallForArtifact as jest.Mock).mockReturnValue(install({ state: "disabled" }))
      expect(port.canPublish("a1")).toBe(true)
    })

    it("is false while installing or removing, when not installed, or where apps are off", () => {
      for (const state of ["installing", "removing"] as const) {
        ;(currentInstallForArtifact as jest.Mock).mockReturnValue(install({ state }))
        expect(port.canPublish("a1")).toBe(false)
      }
      ;(currentInstallForArtifact as jest.Mock).mockReturnValue(undefined)
      expect(port.canPublish("a1")).toBe(false)
      ;(currentInstallForArtifact as jest.Mock).mockReturnValue(install({ state: "installed" }))
      ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValueOnce("build")
      expect(port.canPublish("a1")).toBe(false)
      ;(inStandaloneTarget as jest.Mock).mockReturnValueOnce(false)
      expect(port.canPublish("a1")).toBe(false)
    })
  })

  describe("publishReviewed", () => {
    beforeEach(() => {
      ;(getInstallForArtifact as jest.Mock).mockResolvedValue(install({ publicationId: "pub1" }))
      ;(publishToApp as jest.Mock).mockReset().mockResolvedValue(undefined)
    })

    it("publishes at once when the app ran exactly the reviewed baseline", async () => {
      ;(readPublication as jest.Mock).mockResolvedValue({ sourceVersion: 4 })
      await expect(port.publishReviewed("a1", 4, 5)).resolves.toBe("published")
      expect(publishToApp).toHaveBeenCalledWith({ artifactId: "a1", expectedSourceVersion: 5 }, {})
      expect(readPublishRequest()).toBeNull()
    })

    it("opens the confirmation when other edits were never published", async () => {
      ;(readPublication as jest.Mock).mockResolvedValue({ sourceVersion: 2 })
      await expect(port.publishReviewed("a1", 4, 5)).resolves.toBe("dialog")
      expect(publishToApp).not.toHaveBeenCalled()
      expect(readPublishRequest()?.artifactId).toBe("a1")
    })

    it("opens the confirmation when the publish is refused", async () => {
      ;(readPublication as jest.Mock).mockResolvedValue({ sourceVersion: 4 })
      ;(publishToApp as jest.Mock).mockRejectedValue(new Error("source_changed"))
      await expect(port.publishReviewed("a1", 4, 5)).resolves.toBe("dialog")
      expect(readPublishRequest()?.artifactId).toBe("a1")
    })
  })
})
