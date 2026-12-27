import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  isMissingGithubCredential,
  MissingGithubCredentialError,
  resolveWorkspaceGithubBindings,
  runWorkspaceGithubSync,
  type WorkspaceGithubBinding,
} from "./sync-runner"
import type { IssueProject, IssueProjectResource } from "@cognia/plugin-contract/types/issues/index"
import { reconcileIssueSyncRegistrations } from "./sync/runtime"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  hasExternalSyncRegistration,
  installExternalSyncRuntime,
} from "@/lib/external-services/sync/runtime"
import type { OctokitLike } from "@/lib/github/issues"
const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
let dispose: () => void
beforeEach(() => {
  dispose = installExternalSyncRuntime()
})
afterEach(() => dispose())

const mockListIssueProjects = jest.fn()
jest.mock("@/lib/db/issue-projects", () => ({
  listIssueProjects: (...args: unknown[]) => mockListIssueProjects(...args),
}))

jest.mock("./sync/providers/github", () => ({
  ...jest.requireActual("./sync/providers/github"),
  resolveGithubSyncReadClient: jest.fn(),
}))

const mockCreateResolveOctokit = jest.fn()
jest.mock("@/lib/github/repository-access", () => ({
  createResolveOctokit: (...args: unknown[]) => mockCreateResolveOctokit(...args),
}))

function project(id: string, resources: IssueProjectResource[]): IssueProject {
  return {
    id,
    projectId: "ws-1",
    key: id.toUpperCase().slice(0, 4),
    name: id,
    status: "planned",
    priority: "none",
    resources,
    createdAt: 1,
    updatedAt: 1,
  }
}

const repo = (repoFullName: string): IssueProjectResource => ({
  kind: "github-repo",
  repoFullName,
  addedAt: 1,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockCreateResolveOctokit.mockReturnValue(async () => null)
})

describe("resolveWorkspaceGithubBindings", () => {
  it("projects every github-repo resource into a (repo, container) pair", async () => {
    mockListIssueProjects.mockResolvedValue([
      project("a", [repo("acme/one")]),
      project("b", [repo("acme/two")]),
    ])

    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([
      { repoFullName: "acme/one", issueProjectId: "a" },
      { repoFullName: "acme/two", issueProjectId: "b" },
    ])
    expect(mockListIssueProjects).toHaveBeenCalledWith({})
  })

  it("leaves import-mode repos to the sync engine", async () => {
    mockListIssueProjects.mockResolvedValue([
      project("p1", [
        {
          kind: "github-repo",
          repoFullName: "acme/imported",
          addedAt: 1,
          sync: { mode: "import" },
        },
        {
          kind: "github-repo",
          repoFullName: "acme/mirrored",
          addedAt: 1,
          sync: { mode: "mirror" },
        },
      ]),
    ])
    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([
      { repoFullName: "acme/mirrored", issueProjectId: "p1" },
    ])
  })

  it("ignores workspace-root resources — only GitHub repos are syncable", async () => {
    mockListIssueProjects.mockResolvedValue([
      project("a", [{ kind: "workspace-root", rootId: "root-1", addedAt: 1 }, repo("acme/one")]),
    ])

    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([
      { repoFullName: "acme/one", issueProjectId: "a" },
    ])
  })

  it("keeps ONE binding per repo — a mirror row can only belong to one container", async () => {
    mockListIssueProjects.mockResolvedValue([
      project("b", [repo("acme/one")]),
      project("a", [repo("acme/one")]),
    ])

    // Sorted by container id, so the winner is stable across runs rather than
    // whatever order Dexie happened to hand back.
    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([
      { repoFullName: "acme/one", issueProjectId: "a" },
    ])
  })

  it("leaves a repo to the workspace that bound it first, in either mode", async () => {
    const owner = { ...project("z", [repo("Acme/One")]), projectId: "ws-2" }
    const later = project("a", [{ ...repo("acme/one"), addedAt: 2 } as IssueProjectResource])
    mockListIssueProjects.mockResolvedValue([later, owner])
    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([])
    await expect(resolveWorkspaceGithubBindings("ws-2")).resolves.toEqual([
      { repoFullName: "Acme/One", issueProjectId: "z" },
    ])
    // An import owns the repository's issues just as a mirror does.
    const imported: IssueProjectResource = {
      kind: "github-repo",
      repoFullName: "acme/one",
      addedAt: 1,
      sync: { mode: "import" },
    }
    mockListIssueProjects.mockResolvedValue([later, { ...owner, resources: [imported] }])
    await expect(resolveWorkspaceGithubBindings()).resolves.toEqual([])
  })

  it("returns nothing for a workspace with no containers", async () => {
    mockListIssueProjects.mockResolvedValue([])
    await expect(resolveWorkspaceGithubBindings("ws-1")).resolves.toEqual([])
  })
})

describe("runWorkspaceGithubSync", () => {
  const bindings: WorkspaceGithubBinding[] = [{ repoFullName: "acme/one", issueProjectId: "a" }]

  it("does not touch the network when nothing is bound", async () => {
    const sync = jest.fn()
    const result = await runWorkspaceGithubSync(
      { projectId: "ws-1" },
      { resolveBindings: async () => [], sync }
    )

    expect(result).toEqual({ repoCount: 0, results: [], failures: [] })
    expect(sync).not.toHaveBeenCalled()
    // An unbound workspace is the normal state for most of the schedule's
    // life — it must not register as a failed execution.
    expect(result.failures).toHaveLength(0)
  })

  it("passes the resolved bindings through to the sync", async () => {
    const sync = jest.fn().mockResolvedValue({ results: [], failures: [] })
    const result = await runWorkspaceGithubSync(
      { projectId: "ws-1" },
      {
        resolveBindings: async () => bindings,
        resolveOctokitOrNull: async () => ({}) as never,
        sync,
      }
    )

    expect(sync).toHaveBeenCalledWith({ bindings }, expect.anything())
    expect(result.repoCount).toBe(1)
  })

  it("forwards `full` so Sync-now can bypass the watermark", async () => {
    const sync = jest.fn().mockResolvedValue({ results: [], failures: [] })
    await runWorkspaceGithubSync(
      { projectId: "ws-1", full: true },
      {
        resolveBindings: async () => bindings,
        resolveOctokitOrNull: async () => ({}) as never,
        sync,
      }
    )

    expect(sync).toHaveBeenCalledWith({ bindings, full: true }, expect.anything())
  })

  it("surfaces a missing credential as a per-repo failure, not a thrown run", async () => {
    const { syncWorkspaceRepos } =
      jest.requireActual<typeof import("./github-sync")>("./github-sync")

    // `full` skips the watermark/ETag reads, so the credential resolver is the
    // first thing the real sync touches — otherwise Dexie would throw first and
    // the assertion below would pass for the wrong reason.
    const result = await runWorkspaceGithubSync(
      { projectId: "ws-1", full: true },
      {
        resolveBindings: async () => bindings,
        resolveOctokitOrNull: async () => null,
        sync: syncWorkspaceRepos,
      }
    )

    expect(result.results).toHaveLength(0)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0].repoFullName).toBe("acme/one")
    expect(result.failures[0].error).toBeInstanceOf(MissingGithubCredentialError)
    expect(isMissingGithubCredential(result.failures[0].error)).toBe(true)
  })

  it("does not mistake an ordinary failure for a missing credential", () => {
    expect(isMissingGithubCredential(new Error("network down"))).toBe(false)
    expect(isMissingGithubCredential("not an error")).toBe(false)
  })

  it("registers a fresh credential-aware mirror factory by default", async () => {
    const sync = jest.fn().mockResolvedValue({ results: [], failures: [] })
    await runWorkspaceGithubSync(
      { projectId: "ws-1" },
      { resolveBindings: async () => bindings, sync }
    )

    expect(hasExternalSyncRegistration("github-mirror:a:acme/one")).toBe(true)
  })

  it("reconciles with the sweep's import side when one is passed", async () => {
    const importBindings = jest.fn(async () => [])
    await runWorkspaceGithubSync(
      { projectId: "ws-1" },
      { resolveBindings: async () => [], runtime: { importBindings } }
    )
    expect(importBindings).toHaveBeenCalledTimes(1)
  })

  it.each(["earlier target", "credential preparation"])(
    "does not restart B unbound during %s",
    async (window) => {
      const a = { repoFullName: "acme/a", issueProjectId: "a" }
      const b = { repoFullName: "acme/b", issueProjectId: "b" }
      let live = [a, b]
      let entered!: () => void
      let release!: () => void
      const blocked = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const request = jest.fn(async (_route: string, params?: Record<string, unknown>) => {
        if (window === "earlier target" && params?.repo === "a") {
          entered()
          await gate
        }
        return {
          status: 200,
          headers: {},
          data: [
            {
              number: 7,
              title: "Issue",
              state: "open",
              html_url: "url",
              created_at: "2026-01-01",
              updated_at: "2026-01-02",
            },
          ],
        }
      })
      const resolve = jest.fn(async (repo: string): Promise<OctokitLike> => {
        if (window === "credential preparation" && repo === "acme/b") {
          entered()
          await gate
        }
        return { request }
      })
      const running = runWorkspaceGithubSync(
        {},
        { resolveBindings: async () => live, resolveOctokitOrNull: resolve }
      )
      await blocked
      try {
        live = [a]
        await reconcileIssueSyncRegistrations({
          mirrorBindings: async () => live,
          importBindings: async () => [],
        })
        expect(hasExternalSyncRegistration("github-mirror:b:acme/b")).toBe(false)
      } finally {
        release()
      }
      const result = await running
      expect(result.failures).toEqual([])
      expect(result.results.map((row) => row.repoFullName)).toEqual(["acme/a"])
      expect(request.mock.calls.some(([, params]) => params?.repo === "b")).toBe(false)
      expect(await getDb().externalSyncCursors.get("github-mirror:b:acme/b")).toBeUndefined()
      expect(await getDb().githubIssueMirror.where("repoFullName").equals("acme/b").count()).toBe(0)
    }
  )
})

it("keeps manual mirror admission per operation and backgrounds the next run", async () => {
  const { HOST_BACKGROUND } = await import("@/lib/plugin/core/invocation-identity")
  const provider = await import("./sync/providers/github")
  const read = jest.mocked(provider.resolveGithubSyncReadClient).mockResolvedValue({
    octokit: { request: async () => ({ status: 200, headers: {}, data: [] }) },
  })
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  const deps = { resolveBindings: async () => [{ repoFullName: "o/r", issueProjectId: "c" }] }
  try {
    await runWorkspaceGithubSync({ credentialContext }, deps)
    expect(read).toHaveBeenLastCalledWith("o/r", undefined, credentialContext)
    await runWorkspaceGithubSync({}, deps)
    expect(read).toHaveBeenLastCalledWith("o/r", undefined, HOST_BACKGROUND)
  } finally {
    read.mockReset()
  }
})
