import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamChildRun } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { AgentTeamIntegrationResult } from "../workspace/integrate-team-run"
import { recordStackLayers, stackStartPoint } from "./stack-layers"

describe("stackStartPoint", () => {
  const team = (config: Record<string, unknown> = {}) => ({ config }) as unknown as AgentTeam
  const deps = (
    branches: Array<{ name: string; isRemote: boolean }>,
    repo: { remote?: string; defaultBranch: string } | null = {
      remote: "upstream",
      defaultBranch: "main",
    }
  ) => ({ resolveRepo: async () => repo, branches: async () => branches })

  it("starts from the base the pull request opens against, as the remote has it", async () => {
    const known = [
      { name: "main", isRemote: false },
      { name: "upstream/main", isRemote: true },
      { name: "upstream/release", isRemote: true },
    ]
    await expect(stackStartPoint(team(), "primary", "/repo", deps(known))).resolves.toBe(
      "upstream/main"
    )
    const bound = team({
      repositories: [{ id: "app", role: "primary", path: "/repo", baseBranch: "release" }],
    })
    await expect(stackStartPoint(bound, "app", "/repo", deps(known))).resolves.toBe(
      "upstream/release"
    )
  })

  it("falls back to the local base, then to what is checked out", async () => {
    await expect(
      stackStartPoint(team(), "primary", "/repo", deps([{ name: "main", isRemote: false }]))
    ).resolves.toBe("main")
    await expect(stackStartPoint(team(), "primary", "/repo", deps([]))).resolves.toBe("HEAD")
    await expect(stackStartPoint(team(), "primary", "/repo", deps([], null))).resolves.toBe("HEAD")
  })
})

describe("recordStackLayers", () => {
  const child = (id: string, over: Partial<AgentTeamChildRun>) =>
    ({
      id,
      runId: "run-1",
      taskId: "a",
      repositoryId: "app",
      status: "completed",
      createdAt: 1,
      ...over,
    }) as AgentTeamChildRun
  const integration = (layers: Array<{ taskId: string; branch: string }>) =>
    ({
      roots: [{ logicalRootId: "app", layers }],
      changesets: {},
    }) as unknown as AgentTeamIntegrationResult

  it("names each layer on the latest completed child of its task and repository", async () => {
    const updates: Array<[string, unknown]> = []
    const unclaimed = await recordStackLayers(
      "run-1",
      integration([
        { taskId: "a", branch: "stack/001-a" },
        { taskId: "b", branch: "stack/002-b" },
      ]),
      {
        listChildren: async () => [
          child("late", { createdAt: 5 }),
          child("early", { createdAt: 2 }),
          child("failed", { createdAt: 9, status: "failed" }),
          child("elsewhere", { taskId: "b", repositoryId: "sdk" }),
        ],
        updateChild: async (id, patch) => updates.push([id, patch]),
        now: () => 7,
      }
    )
    expect(updates).toEqual([["late", { branch: "stack/001-a", updatedAt: 7 }]])
    // Nobody was dispatched to `b` in this repository, so no pull request carries it.
    expect(unclaimed).toEqual(["stack/002-b"])
  })

  it("leaves a child alone that already names its layer, and asks nothing without layers", async () => {
    const updateChild = jest.fn(async () => undefined)
    const listChildren = jest.fn(async () => [child("one", { branch: "stack/001-a" })])
    const deps = { listChildren, updateChild, now: () => 1 }
    await expect(recordStackLayers("run-1", integration([]), deps)).resolves.toEqual([])
    expect(listChildren).not.toHaveBeenCalled()
    await recordStackLayers("run-1", integration([{ taskId: "a", branch: "stack/001-a" }]), deps)
    expect(updateChild).not.toHaveBeenCalled()
  })
})
