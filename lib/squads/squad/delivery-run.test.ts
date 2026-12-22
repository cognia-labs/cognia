import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import {
  checkSquadDelivery,
  deliveryRunTeamConfig,
  layerReworkTeamConfig,
  squadDeliveryConfigRefusal,
} from "./delivery-run"
import type { CheckoutState } from "@/lib/scm/runtime"

type FrozenTeamConfig = NonNullable<AgentTeamExecutionConstraints["teamConfig"]>

const DELIVERY = { workingDir: "/managed/b1/app" }

const repository = (id: string, writable: boolean, role: "primary" | "dependency" = "primary") => ({
  id,
  role,
  path: `/repos/${id}`,
  writable,
  baseBranch: "main",
})

describe("squadDeliveryConfigRefusal", () => {
  it("accepts a Squad that works in a directory or writes to one repository", () => {
    expect(squadDeliveryConfigRefusal({ workingDir: "/repos/app" })).toBeNull()
    expect(squadDeliveryConfigRefusal({ repositories: [] })).toBeNull()
    expect(
      squadDeliveryConfigRefusal({
        repositories: [repository("app", true), repository("docs", false, "dependency")],
      })
    ).toBeNull()
  })

  it("refuses a Squad that writes to several repositories, or to none", () => {
    expect(
      squadDeliveryConfigRefusal({
        repositories: [repository("app", true), repository("sdk", true, "dependency")],
      })
    ).toBe("multiple_writable_repositories")
    expect(squadDeliveryConfigRefusal({ repositories: [repository("app", false)] })).toBe(
      "no_writable_repository"
    )
  })
})

describe("deliveryRunTeamConfig", () => {
  const own: FrozenTeamConfig = {
    workingDir: "/repos/app",
    writeMode: "isolated-parallel",
    workspaceIsolation: {
      enabled: false,
      reconcile: "select",
      selectStrategy: "judge",
      baseRef: "release",
      integration: {
        target: "branch",
        strategy: "rebase",
        onConflict: "stop",
        requiredChecks: ["ci"],
      },
    },
    githubDeliveryPolicy: {
      enabled: true,
      stackedPullRequests: true,
      minLayers: 1,
      maxLayers: 3,
      mergeMode: "approved-bottom-up",
    },
  }

  it("works from the delivery worktree and lands every teammate on its branch", () => {
    const result = deliveryRunTeamConfig(own, DELIVERY)
    expect(result).toEqual({
      ok: true,
      teamConfig: {
        workingDir: "/managed/b1/app",
        writeMode: "isolated-parallel",
        workspaceIsolation: {
          enabled: true,
          reconcile: "merge-all",
          selectStrategy: "judge",
          baseRef: "HEAD",
          integration: {
            target: "base",
            strategy: "rebase",
            onConflict: "stop",
            requiredChecks: ["ci"],
          },
        },
      },
    })
  })

  it("turns the Squad's stacked GitHub delivery off", () => {
    const result = deliveryRunTeamConfig(own, DELIVERY)
    expect(result.ok && result.teamConfig).not.toHaveProperty("githubDeliveryPolicy")
  })

  it("moves the one writable repository to the worktree and keeps read-only ones", () => {
    const result = deliveryRunTeamConfig(
      { repositories: [repository("app", true), repository("docs", false, "dependency")] },
      DELIVERY
    )
    expect(result.ok && result.teamConfig.repositories).toEqual([
      { ...repository("app", true), path: "/managed/b1/app" },
      repository("docs", false, "dependency"),
    ])
  })

  it("isolates a Squad that had no isolation configured at all", () => {
    const result = deliveryRunTeamConfig({}, DELIVERY)
    expect(result.ok && result.teamConfig.workspaceIsolation).toEqual({
      enabled: true,
      reconcile: "merge-all",
      baseRef: "HEAD",
      integration: { target: "base" },
    })
  })

  it("refuses a Squad that cannot serve one repository, and a blank worktree", () => {
    expect(
      deliveryRunTeamConfig(
        { repositories: [repository("app", true), repository("sdk", true)] },
        DELIVERY
      )
    ).toEqual({ ok: false, reason: "multiple_writable_repositories" })
    expect(() => deliveryRunTeamConfig({}, { workingDir: " " })).toThrow(/delivery worktree/)
  })
})

describe("layerReworkTeamConfig (R08)", () => {
  const layer = { repositoryId: "app", branch: "agent/run-1/stack/001-a" }

  it("starts at the layer's branch and lands on it, in that repository alone", () => {
    const own: FrozenTeamConfig = {
      repositories: [repository("app", true), repository("sdk", true, "dependency")],
      githubDeliveryPolicy: {
        enabled: true,
        stackedPullRequests: true,
        minLayers: 2,
        maxLayers: 10,
        mergeMode: "approved-bottom-up",
      },
      workspaceIsolation: {
        reconcile: "select",
        integration: { target: "base", requiredChecks: ["ci"] },
      },
    }
    const result = layerReworkTeamConfig(own, layer)
    expect(result).toEqual({
      ok: true,
      teamConfig: {
        repositories: [repository("app", true), repository("sdk", false, "dependency")],
        workspaceIsolation: {
          enabled: true,
          reconcile: "merge-all",
          baseRef: layer.branch,
          integration: { target: "branch", branch: layer.branch, requiredChecks: ["ci"] },
        },
      },
    })
  })

  it("refuses a layer in a repository the Squad cannot write to any more", () => {
    const refused = { ok: false, reason: "no_writable_repository" }
    expect(layerReworkTeamConfig({ repositories: [repository("app", false)] }, layer)).toEqual(
      refused
    )
    expect(layerReworkTeamConfig({ repositories: [repository("sdk", true)] }, layer)).toEqual(
      refused
    )
    expect(layerReworkTeamConfig({ workingDir: "/repos/app" }, layer).ok).toBe(true)
  })
})

describe("checkSquadDelivery", () => {
  const reading =
    (state: CheckoutState) =>
    async (workingDir: string): Promise<CheckoutState> => {
      expect(workingDir).toBe(DELIVERY.workingDir)
      return state
    }

  it("accepts a clean worktree on a branch", async () => {
    await expect(
      checkSquadDelivery({}, DELIVERY, {
        readWorktree: reading({ branch: "cognia/delivery/1", clean: true }),
      })
    ).resolves.toBeNull()
  })

  it("refuses a detached or dirty worktree", async () => {
    await expect(
      checkSquadDelivery({}, DELIVERY, { readWorktree: reading({ branch: null, clean: true }) })
    ).resolves.toBe("workspace_detached")
    await expect(
      checkSquadDelivery({}, DELIVERY, { readWorktree: reading({ branch: "b", clean: false }) })
    ).resolves.toBe("workspace_not_clean")
  })

  it("refuses the Squad's own configuration before reading the worktree", async () => {
    const readWorktree = jest.fn(async () => ({ branch: "b", clean: true }))
    await expect(
      checkSquadDelivery({ repositories: [repository("app", false)] }, DELIVERY, { readWorktree })
    ).resolves.toBe("no_writable_repository")
    expect(readWorktree).not.toHaveBeenCalled()
  })

  it("reads the worktree through source control by default", async () => {
    jest.resetModules()
    const checkoutState = jest.fn(async () => ({ branch: "cognia/delivery/1", clean: false }))
    jest.doMock("@/lib/scm/runtime", () => ({
      scmGitPortsFor: () => ({ checkoutState }),
    }))
    const { checkSquadDelivery: check } = await import("./delivery-run")
    await expect(check({}, DELIVERY)).resolves.toBe("workspace_not_clean")
    expect(checkoutState).toHaveBeenCalledWith(DELIVERY.workingDir)
    jest.dontMock("@/lib/scm/runtime")
  })
})
