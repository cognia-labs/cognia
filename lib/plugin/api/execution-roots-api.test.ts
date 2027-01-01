/**
 * @jest-environment jsdom
 */

import type { WorkspaceBundle } from "@/lib/task-workspace/types"

const guarded = jest.fn()
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  createGuardedAPI: (_id: string, api: unknown, map: Record<string, string>) => {
    guarded(map)
    return api
  },
}))
const mockListBundles = jest.fn(async (): Promise<WorkspaceBundle[]> => [])
const mockAcquire = jest.fn(async (_input: unknown): Promise<WorkspaceBundle> => bundle())
const mockArchive = jest.fn(async (_workspaceId: string) => ({}))
jest.mock("@/lib/task-workspace/client", () => ({
  ...jest.requireActual("@/lib/task-workspace/client"),
  listWorkspaceBundles: () => mockListBundles(),
  getManagedWorkspace: (workspaceId: string) => mockManaged(workspaceId),
  acquireWorkspaceBundle: (input: unknown) => mockAcquire(input),
  archiveManagedWorkspace: (workspaceId: string) => mockArchive(workspaceId),
}))
const mockManaged = jest.fn(async (_workspaceId: string) => ({
  branch: "cognia/delivery/1" as string | null,
}))
jest.mock("@/lib/task-workspace/workspace-provisioning", () => ({
  bundleProvisioningForPath: async () => ({ provisioning: { sparsePaths: ["src"] } }),
}))
const mockStopTree = jest.fn(async (_runId: string, _options: unknown) => ({
  stopped: true,
  descendantsStopped: 2,
}))
jest.mock("@/lib/execution/run-control", () => ({
  stopRunTree: (runId: string, options: unknown) => mockStopTree(runId, options),
}))

const mockListDecisions = jest.fn(async (_runId: string): Promise<unknown[]> => [])
jest.mock("@/lib/execution/delivery-decision", () => ({
  listDeliveryDecisions: (runId: string) => mockListDecisions(runId),
}))
const mockMatchesRevision = jest.fn(
  async (_input: { changesetId: string; rootId: string; expectedRevision: string }) => true
)
const mockMatchesMergedReceipt = jest.fn(
  async (_input: {
    changesetId: string
    rootId: string
    receiptId: string
    expectedHeadSha?: string
  }) => true
)
jest.mock("@/lib/modules/ports", () => {
  const actual = jest.requireActual("@/lib/modules/ports")
  return {
    ...actual,
    loadPort: async (id: string) =>
      id === "changeset-acceptance"
        ? {
            matchesRevision: mockMatchesRevision,
            matchesMergedReceipt: mockMatchesMergedReceipt,
          }
        : actual.loadPort(id),
  }
})

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createExecutionRun, getExecutionRun } from "@/lib/db/execution-runs"
import { acceptDelegation } from "@/lib/execution/delegation"
import { getDb } from "@/lib/db/schema"
import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import {
  assertRootBranchName,
  createExecutionRootsAPI,
  getOwnedExecutionRoot,
  pluginRootSourcePrefix,
  resolveExecutionSourceRoot,
} from "./execution-roots-api"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.clearAllMocks()
  mockListBundles.mockImplementation(async () => [])
})
afterAll(dbFixture.dispose)

function bundle(over: Partial<WorkspaceBundle> = {}): WorkspaceBundle {
  return {
    bundleId: "b1",
    environmentKind: "managed",
    ownerType: "user",
    ownerRef: "execution:delegation:plugin:delivery:d1",
    state: "active",
    leases: [
      {
        bundleId: "b1",
        workspaceId: "ws-primary",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/managed/b1/app",
      },
    ],
    lastUsedAt: 1,
    pinned: false,
    createdAt: 1,
    layoutVersion: 2,
    flatLayout: null,
    ...over,
  }
}

const api = () => createExecutionRootsAPI("delivery")

async function root(key = "d1", over: { obligation?: boolean } = {}) {
  return (
    await api().create({
      key,
      title: "Deliver MERC-1",
      projectId: "w1",
      ...(over.obligation === false ? {} : { completionObligation: { profile: "merged" } }),
    })
  ).root
}

describe("ctx.executionRoots", () => {
  it("guards every method with agent:control", () => {
    api()
    expect(guarded).toHaveBeenCalledWith({
      create: "agent:control",
      get: "agent:control",
      list: "agent:control",
      closeObligation: "agent:control",
      stop: "agent:control",
      acquireWorkspace: "agent:control",
      releaseWorkspace: "agent:control",
    })
  })

  it("creates a root under the plugin's key once, with its obligation", async () => {
    const first = await api().create({
      key: "d1",
      title: " Deliver MERC-1 ",
      projectId: "w1",
      completionObligation: { profile: "merged" },
    })
    expect(first).toMatchObject({
      created: true,
      root: {
        id: "execution:delegation:plugin:delivery:d1",
        key: "d1",
        title: "Deliver MERC-1",
        status: "running",
        revision: expect.any(Number),
        projectId: "w1",
        completionObligation: { profile: "merged" },
      },
    })
    const again = await api().create({ key: "d1", title: "Other" })
    expect(again).toMatchObject({ created: false, root: { id: first.root.id } })
  })

  it("makes the root a child of the run the plugin was invoked under", async () => {
    await createExecutionRun({
      id: "execution:bot:run-1",
      kind: "workflow",
      sourceId: "run-1",
      title: "Bot run",
      status: "running",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 1,
    })
    const { root: created } = await withPluginExecutionContext(
      "delivery",
      { executionRunId: "execution:bot:run-1" },
      () => api().create({ key: "d2", title: "Deliver MERC-2" })
    )
    expect((await getExecutionRun(created.id))?.parentRunId).toBe("execution:bot:run-1")
  })

  it("refuses malformed input before writing", async () => {
    await expect(api().create({ key: " ", title: "t" })).rejects.toThrow(/key/)
    await expect(api().create({ key: "k", title: "" })).rejects.toThrow(/title/)
    await expect(
      api().create({ key: "k", title: "t", completionObligation: { profile: " " } })
    ).rejects.toThrow(/profile/)
    expect(await getDb().executionRuns.count()).toBe(0)
  })

  it("reads and lists only this plugin's roots", async () => {
    const mine = await root("d1")
    await acceptDelegation({ delegationId: "someone-else", title: "Not mine" })
    await createExecutionRootsAPI("other").create({ key: "d1", title: "Theirs" })
    expect(await api().get(mine.id)).toMatchObject({ id: mine.id, key: "d1" })
    expect(await api().get("execution:delegation:someone-else")).toBeNull()
    expect(await api().get("execution:delegation:plugin:other:d1")).toBeNull()
    expect((await api().list()).map((row) => row.id)).toEqual([mine.id])
    expect(await getOwnedExecutionRoot("delivery", "  ")).toBeUndefined()
    expect(pluginRootSourcePrefix("delivery")).toBe("plugin:delivery:")
  })

  it("lists active roots only when asked", async () => {
    const live = await root("d1")
    const ended = await root("d2")
    await getDb().executionRuns.update(ended.id, { status: "completed", endedAt: 5 })
    expect((await api().list({ activeOnly: true })).map((row) => row.id)).toEqual([live.id])
    expect(await api().list()).toHaveLength(2)
  })

  it("closes the obligation against the root's revision, and reports a stale view", async () => {
    const created = await root("d1")
    expect(
      await api().closeObligation({
        rootId: created.id,
        receipt: { kind: "pull-request-merge", ref: "cs/1" },
        expectedRevision: created.revision + 1,
      })
    ).toEqual({ outcome: "stale", currentRevision: created.revision })
    expect(
      await api().closeObligation({
        rootId: created.id,
        receipt: { kind: "pull-request-merge", ref: "cs/1" },
        expectedRevision: created.revision,
      })
    ).toEqual({ outcome: "closed", settled: true })
    expect(await api().get(created.id)).toMatchObject({
      status: "completed",
      completionObligation: { closed: { kind: "pull-request-merge", ref: "cs/1" } },
    })
  })

  it("refuses to close a root that is not this plugin's or without a revision", async () => {
    const created = await root("d1")
    await expect(
      createExecutionRootsAPI("other").closeObligation({
        rootId: created.id,
        receipt: { kind: "k", ref: "r" },
        expectedRevision: created.revision,
      })
    ).rejects.toThrow(/not one of this plugin's execution roots/)
    await expect(
      api().closeObligation({
        rootId: created.id,
        receipt: { kind: "k", ref: "r" },
        expectedRevision: Number.NaN,
      })
    ).rejects.toThrow(/expectedRevision/)
  })

  it("stops the root's tree as the plugin", async () => {
    const created = await root("d1")
    expect(await api().stop(created.id)).toEqual({ stopped: true, descendantsStopped: 2 })
    expect(mockStopTree).toHaveBeenCalledWith(created.id, {
      actor: { displayName: "plugin:delivery" },
      idempotencyKey: `plugin-stop:delivery:${created.id}`,
    })
    mockStopTree.mockResolvedValueOnce({
      stopped: false,
      reason: "unsupported_for_kind",
      descendantsStopped: 0,
    } as never)
    expect(await api().stop(created.id)).toEqual({
      stopped: false,
      reason: "unsupported",
      descendantsStopped: 0,
    })
    await expect(createExecutionRootsAPI("other").stop(created.id)).rejects.toThrow(/not one/)
  })

  describe("workspace", () => {
    async function withProject(roots = [{ id: "r1", path: "/repos/app", isPrimary: true }]) {
      await getDb().projects.put({ id: "w1", name: "Mercury", roots } as never)
    }

    it("acquires one worktree on the named branch from the Workspace's primary root", async () => {
      await withProject()
      const created = await root("d1")
      mockAcquire.mockResolvedValueOnce(bundle({ ownerRef: created.id }))
      const workspace = await api().acquireWorkspace({
        rootId: created.id,
        projectId: "w1",
        branch: "cognia/delivery/1",
      })
      expect(workspace).toEqual({
        bundleId: "b1",
        workspaceId: "ws-primary",
        branch: "cognia/delivery/1",
        state: "active",
        sourceRootId: "r1",
      })
      expect(mockAcquire).toHaveBeenCalledWith({
        ownerType: "user",
        ownerRef: created.id,
        projectId: "w1",
        environmentKind: "managed",
        base: { kind: "workingState" },
        roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/repos/app" }],
        requestedName: "cognia/delivery/1",
        provisioning: { sparsePaths: ["src"] },
      })
      expect(mockManaged).toHaveBeenCalledWith("ws-primary")
    })

    it("answers the workspace it already has, and refuses another branch for it", async () => {
      await withProject()
      const created = await root("d1")
      mockListBundles.mockResolvedValue([
        bundle({ ownerRef: created.id }),
        bundle({ bundleId: "gone", ownerRef: created.id, state: "removed", createdAt: 9 }),
      ])
      expect(
        await api().acquireWorkspace({
          rootId: created.id,
          projectId: "w1",
          branch: "cognia/delivery/1",
        })
      ).toMatchObject({ bundleId: "b1" })
      await expect(
        api().acquireWorkspace({ rootId: created.id, projectId: "w1", branch: "other" })
      ).rejects.toThrow(/already works on branch 'cognia\/delivery\/1'/)
      expect(mockAcquire).not.toHaveBeenCalled()
    })

    it("refuses an ended root, another Workspace, a rootless one and a bad branch", async () => {
      await withProject([])
      const created = await root("d1")
      await expect(
        api().acquireWorkspace({ rootId: created.id, projectId: "w2", branch: "b" })
      ).rejects.toThrow(/another Workspace/)
      await expect(
        api().acquireWorkspace({ rootId: created.id, projectId: "w1", branch: "b" })
      ).rejects.toThrow(/no root directory/)
      await expect(
        api().acquireWorkspace({ rootId: created.id, projectId: "w1", branch: "--force" })
      ).rejects.toThrow(/not a valid branch/)
      await getDb().executionRuns.update(created.id, { status: "failed", endedAt: 2 })
      await expect(
        api().acquireWorkspace({ rootId: created.id, projectId: "w1", branch: "b" })
      ).rejects.toThrow(/has ended/)
      expect(mockAcquire).not.toHaveBeenCalled()
    })

    it("archives every lease of the root's workspace on release", async () => {
      const created = await root("d1")
      expect(await api().releaseWorkspace(created.id)).toBe(false)
      mockListBundles.mockResolvedValue([bundle({ ownerRef: created.id })])
      expect(await api().releaseWorkspace(created.id)).toBe(true)
      expect(mockArchive).toHaveBeenCalledWith("ws-primary")
    })

    it("keeps the workspace while a run under the root is still live", async () => {
      const created = await root("d1")
      mockListBundles.mockResolvedValue([bundle({ ownerRef: created.id })])
      const base = (await getExecutionRun(created.id))!
      const child = {
        ...base,
        id: "execution:child-1",
        parentRunId: created.id,
        sourceId: "child-1",
        status: "running" as const,
      }
      delete (child as { completionObligation?: unknown }).completionObligation
      await getDb().executionRuns.put(child)
      await getDb().executionRuns.update(created.id, { status: "cancelled", endedAt: 2 })
      await expect(api().releaseWorkspace(created.id)).rejects.toThrow(/1 live run/)
      expect(mockArchive).not.toHaveBeenCalled()

      await getDb().executionRuns.update(child.id, { status: "cancelled", endedAt: 3 })
      await expect(api().releaseWorkspace(created.id)).resolves.toBe(true)
    })

    it("checks out Project-bound repository root B instead of Workspace primary root A (P1-08)", async () => {
      await withProject([
        { id: "rA", path: "/repos/repo-a", isPrimary: true },
        { id: "rB", path: "/repos/repo-b", isPrimary: false },
      ])
      await getDb().issueProjects.put({
        id: "ip-b",
        projectId: "w1",
        key: "BETA",
        name: "Beta",
        status: "in_progress",
        priority: "none",
        resources: [{ kind: "workspace-root", rootId: "rB", addedAt: 1 }],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const created = await root("d-repo-b")
      mockAcquire.mockResolvedValueOnce(bundle({ ownerRef: created.id }))

      const workspace = await api().acquireWorkspace({
        rootId: created.id,
        projectId: "w1",
        issueProjectId: "ip-b",
        branch: "cognia/delivery/beta-1",
      })

      expect(workspace.sourceRootId).toBe("rB")
      expect(mockAcquire).toHaveBeenCalledWith(
        expect.objectContaining({
          roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/repos/repo-b" }],
        })
      )
    })

    it("refuses when Project's bound workspace root is missing instead of falling back to primary root A (P1-08)", async () => {
      await withProject([{ id: "rA", path: "/repos/repo-a", isPrimary: true }])
      await getDb().issueProjects.put({
        id: "ip-missing",
        projectId: "w1",
        key: "MISS",
        name: "Missing",
        status: "in_progress",
        priority: "none",
        resources: [{ kind: "workspace-root", rootId: "rB-gone", addedAt: 1 }],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const created = await root("d-missing")
      await expect(
        api().acquireWorkspace({
          rootId: created.id,
          projectId: "w1",
          issueProjectId: "ip-missing",
          branch: "cognia/delivery/miss-1",
        })
      ).rejects.toThrow(/missing workspace root/)
      expect(mockAcquire).not.toHaveBeenCalled()
    })

    it("matches a Project's github-repo binding against multi-root checkouts and refuses mismatches (P1-08)", async () => {
      const roots = [
        { id: "rA", path: "/repos/repo-a", isPrimary: true },
        { id: "rB", path: "/repos/repo-b", isPrimary: false },
      ]
      const issueProject = {
        id: "ip-gh",
        projectId: "w1",
        key: "GH",
        name: "GH",
        status: "in_progress" as const,
        priority: "none" as const,
        resources: [{ kind: "github-repo" as const, repoFullName: "acme/repo-b", addedAt: 1 }],
        createdAt: 1,
        updatedAt: 1,
      }
      const resolved = await resolveExecutionSourceRoot({
        workspaceId: "w1",
        roots,
        issueProject,
        resolveRepoFullName: async (p) => (p === "/repos/repo-b" ? "acme/repo-b" : "acme/repo-a"),
      })
      expect(resolved.id).toBe("rB")

      await expect(
        resolveExecutionSourceRoot({
          workspaceId: "w1",
          roots,
          issueProject: {
            ...issueProject,
            resources: [{ kind: "github-repo", repoFullName: "acme/repo-c", addedAt: 1 }],
          },
          resolveRepoFullName: async (p) => (p === "/repos/repo-b" ? "acme/repo-b" : "acme/repo-a"),
        })
      ).rejects.toThrow(/does not match any mounted workspace root/)

      // R2-M5a: explicit workspaceRootId is also validated against Project github-repo bindings.
      await expect(
        resolveExecutionSourceRoot({
          workspaceId: "w1",
          roots,
          workspaceRootId: "rA",
          issueProject,
          resolveRepoFullName: async (p) => (p === "/repos/repo-b" ? "acme/repo-b" : "acme/repo-a"),
        })
      ).rejects.toThrow(/points to 'acme\/repo-a'/)

      // R2-M5b: partial missing workspace-root binding throws instead of silently picking surviving root.
      await expect(
        resolveExecutionSourceRoot({
          workspaceId: "w1",
          roots,
          issueProject: {
            ...issueProject,
            resources: [
              { kind: "workspace-root", rootId: "rA", addedAt: 1 },
              { kind: "workspace-root", rootId: "rGone", addedAt: 2 },
            ],
          },
        })
      ).rejects.toThrow(/missing workspace root\(s\): rGone/)

      // R2-M6: single-root workspace fails closed with clear message when repo resolution is unavailable.
      await expect(
        resolveExecutionSourceRoot({
          workspaceId: "w1",
          roots: [roots[0]!],
          issueProject,
          resolveRepoFullName: async () => null,
        })
      ).rejects.toThrow(/Could not verify GitHub repository binding/)
    })

    it("checks existing bundle sourceRoot with trailing-slash normalization and refuses mismatches (R2-M8)", async () => {
      await withProject([
        { id: "rA", path: "/repos/repo-a/", isPrimary: true },
        { id: "rB", path: "/repos/repo-b", isPrimary: false },
      ])
      const created = await root("d-reuse")
      mockListBundles.mockResolvedValue([bundle({ ownerRef: created.id })])
      mockManaged.mockResolvedValue({
        branch: "cognia/delivery/1",
        sourceRoot: "/repos/repo-a",
      } as never)

      // Trailing slash normalizes cleanly.
      const reused = await api().acquireWorkspace({
        rootId: created.id,
        projectId: "w1",
        workspaceRootId: "rA",
        branch: "cognia/delivery/1",
      })
      expect(reused.sourceRootId).toBe("rA")

      // Asking for repo-b against an existing repo-a bundle throws.
      await expect(
        api().acquireWorkspace({
          rootId: created.id,
          projectId: "w1",
          workspaceRootId: "rB",
          branch: "cognia/delivery/1",
        })
      ).rejects.toThrow(/already works in '\/repos\/repo-a', not '\/repos\/repo-b'/)
    })
  })

  it("refuses closeObligation for unmerged pull-request-merge receipts even when expectedHeadSha is omitted (R2-H3)", async () => {
    const created = await root("d-unmerged")
    mockMatchesMergedReceipt.mockResolvedValueOnce(false)
    const result = await api().closeObligation({
      rootId: created.id,
      receipt: { kind: "pull-request-merge", ref: "cs-1/forged" },
      expectedRevision: created.revision,
    })
    expect(result).toEqual({ outcome: "receipt-stale", reason: "not-merged" })
    expect(mockMatchesMergedReceipt).toHaveBeenCalledWith({
      changesetId: "cs-1",
      rootId: created.id,
      receiptId: "forged",
    })
    expect((await api().get(created.id))?.completionObligation?.closed).toBeUndefined()
  })

  it("refuses closeObligation as receipt-stale when changeset head moved past accepted decision (P1-01)", async () => {
    const created = await root("d-stale-head")
    mockListDecisions.mockResolvedValueOnce([
      {
        id: "dd-1",
        runId: created.id,
        type: "delivery_decision",
        createdAt: 1,
        status: "approved",
        deliveryDecision: {
          kind: "acceptance",
          subject: { kind: "changeset", id: "cs-1" },
          subjectRevision: "head-1",
          outcome: { outcome: "approve", at: 1 },
        },
      },
    ])
    mockMatchesRevision.mockResolvedValueOnce(false)

    const result = await api().closeObligation({
      rootId: created.id,
      receipt: { kind: "delivery-acceptance", ref: "dd-1" },
      expectedRevision: created.revision,
      expectedHeadSha: "head-1",
      changesetId: "cs-1",
    })
    expect(result).toEqual({ outcome: "receipt-stale", reason: "head-changed" })
    expect((await api().get(created.id))?.completionObligation?.closed).toBeUndefined()
  })

  it("does not take the permission to publish as the delivery's acceptance", async () => {
    const created = await root("d-publish-only")
    mockListDecisions.mockResolvedValueOnce([
      {
        id: "dd-1",
        runId: created.id,
        type: "delivery_decision",
        createdAt: 1,
        status: "approved",
        deliveryDecision: {
          kind: "acceptance",
          subject: { kind: "changeset-publish", id: "cs-1" },
          subjectRevision: "head-1",
          outcome: { outcome: "approve", at: 1 },
        },
      },
    ])
    mockMatchesRevision.mockClear()
    const result = await api().closeObligation({
      rootId: created.id,
      receipt: { kind: "delivery-acceptance", ref: "dd-1" },
      expectedRevision: created.revision,
      expectedHeadSha: "head-1",
      changesetId: "cs-1",
    })
    expect(result).toEqual({ outcome: "receipt-stale", reason: "invalid-decision" })
    expect(mockMatchesRevision).not.toHaveBeenCalled()
    expect((await api().get(created.id))?.completionObligation?.closed).toBeUndefined()
  })
})

describe("assertRootBranchName", () => {
  it("accepts ordinary branch names and refuses what git or a shell would misread", () => {
    expect(assertRootBranchName(" cognia/delivery/MERC-1 ")).toBe("cognia/delivery/MERC-1")
    for (const bad of [
      "",
      "-x",
      "/a",
      "a/",
      "a..b",
      "a//b",
      "a b",
      "a~1",
      "a^",
      "a:b",
      "a?",
      "a*",
      "a[b",
      "a\\b",
      "a.lock",
      "a.",
      "a@{1}",
    ]) {
      expect(() => assertRootBranchName(bad)).toThrow()
    }
  })
})
