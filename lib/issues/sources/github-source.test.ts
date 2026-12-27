/**
 * @jest-environment jsdom
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { upsertGithubIssues } from "@/lib/db/github-issue-mirror"
import {
  addIssueProjectResource,
  createIssueProject,
  removeIssueProjectResource,
} from "@/lib/db/issue-projects"
import type { GithubIssueMirrorRow } from "@/lib/db/github-issue-mirror-types"
import type { IssueSourceAdapter, IssueSourceQuery } from "@/types/issues/unified"
import { createIssueSourceRegistry } from "./registry"
import {
  githubIssueSource,
  githubStateToStatus,
  registerGithubIssueSource,
  toUnifiedGithubIssue,
} from "./github-source"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function mirrorRow(over: Partial<GithubIssueMirrorRow> = {}): GithubIssueMirrorRow {
  const number = over.number ?? 7
  const repoFullName = over.repoFullName ?? "o/r"
  return {
    id: `${repoFullName}#${number}`,
    repoFullName,
    number,
    title: "Something broke",
    state: "open",
    assigneeLogins: [],
    labels: [],
    htmlUrl: `https://github.test/${repoFullName}/issues/${number}`,
    commentCount: 0,
    createdAt: 1,
    updatedAt: 2,
    syncedAt: 3,
    ...over,
  }
}

describe("githubStateToStatus", () => {
  it("maps an open issue to todo", () => {
    expect(githubStateToStatus("open")).toBe("todo")
  })

  it("maps a normal closure to done", () => {
    expect(githubStateToStatus("closed")).toBe("done")
    expect(githubStateToStatus("closed", "completed")).toBe("done")
  })

  it("keeps `not_planned` as canceled, so it never inflates progress", () => {
    // A cancelled issue leaves the progress denominator; collapsing it into
    // "done" would make every project look further along than it is.
    expect(githubStateToStatus("closed", "not_planned")).toBe("canceled")
  })
})

describe("toUnifiedGithubIssue", () => {
  it("prints owner/repo#n rather than a local KEY-n identifier", () => {
    // Two numbering schemes on one board makes MERC-7 and #7 ambiguous.
    expect(toUnifiedGithubIssue(mirrorRow()).identifier).toBe("o/r#7")
  })

  it("is read-only apart from commenting", () => {
    expect(toUnifiedGithubIssue(mirrorRow()).capabilities).toEqual({
      canEdit: false,
      canMove: false,
      canAssign: false,
      canRun: false,
      canComment: true,
      canDelete: false,
      canManageLabels: false,
      canMoveProject: false,
    })
  })

  it("deep-links to GitHub, not into the app", () => {
    const unified = toUnifiedGithubIssue(mirrorRow())
    expect(unified.origin.deepLinkHref).toBe("https://github.test/o/r/issues/7")
    expect(unified.origin.sourceLabel).toBe("GitHub")
  })

  it("derives its status category through the shared anchor", () => {
    expect(toUnifiedGithubIssue(mirrorRow({ state: "closed" }))).toMatchObject({
      status: "done",
      statusCategory: "completed",
    })
  })

  it("reports no priority rather than fabricating one GitHub does not have", () => {
    expect(toUnifiedGithubIssue(mirrorRow()).priority).toBe("none")
  })

  it("maps the first assignee and the author to human actors", () => {
    const unified = toUnifiedGithubIssue(
      mirrorRow({ assigneeLogins: ["bob", "carol"], authorLogin: "alice" })
    )
    expect(unified.assignee).toEqual({ kind: "human", id: "github:bob", label: "bob" })
    expect(unified.createdBy).toEqual({ kind: "human", id: "github:alice", label: "alice" })
  })

  it("omits the assignee when GitHub has none", () => {
    expect(toUnifiedGithubIssue(mirrorRow())).not.toHaveProperty("assignee")
  })

  it("namespaces label ids so they cannot collide with the local catalogue", () => {
    expect(toUnifiedGithubIssue(mirrorRow({ labels: [{ name: "bug" }] })).labelIds).toEqual([
      "github:bug",
    ])
  })
})

describe("githubIssueSource.list", () => {
  const REPO = { kind: "github-repo", repoFullName: "o/r", addedAt: 1 } as const
  const list = async (query: IssueSourceQuery) =>
    (await githubIssueSource.list(query)).map((item) => item.identifier)

  it("returns the rows bound to one delivery container", async () => {
    const mine = await createIssueProject({ projectId: "w1", name: "Mine", resources: [REPO] })
    await upsertGithubIssues([mirrorRow({ issueProjectId: mine.id })])
    expect(await list({ projectId: "w1", issueProjectId: mine.id })).toEqual(["o/r#7"])
  })

  it("follows the binding: unbound and imported repositories leave, a rebind returns", async () => {
    const mine = await createIssueProject({ projectId: "w1", name: "Mine", resources: [REPO] })
    await upsertGithubIssues([mirrorRow({ issueProjectId: mine.id })])
    for (const query of [{ projectId: "w1" }, { projectId: "w1", issueProjectId: mine.id }]) {
      expect(await list(query)).toEqual(["o/r#7"])
      await removeIssueProjectResource(mine.id, REPO)
      expect(await list(query)).toEqual([])
      await addIssueProjectResource(mine.id, { ...REPO, sync: { mode: "import" } })
      expect(await list(query)).toEqual([])
      await removeIssueProjectResource(mine.id, REPO)
      await addIssueProjectResource(mine.id, REPO)
    }
    // Handed to another project: the old container's rows are not its own.
    await removeIssueProjectResource(mine.id, REPO)
    await createIssueProject({ projectId: "w1", name: "Next", resources: [REPO] })
    expect(await list({ projectId: "w1" })).toEqual([])
  })

  it("returns nothing for a container with no bound repo", async () => {
    await upsertGithubIssues([mirrorRow({ issueProjectId: "p1" })])
    expect(await githubIssueSource.list({ projectId: "w1", issueProjectId: "p2" })).toEqual([])
  })

  it("never leaks another workspace's issues into a workspace-wide read", async () => {
    // The mirror is keyed by repo + container, NOT by workspace, so the
    // workspace-wide read has to resolve this workspace's containers first.
    const mine = await createIssueProject({ projectId: "w1", name: "Mine", resources: [REPO] })
    const theirs = await createIssueProject({
      projectId: "w2",
      name: "Theirs",
      resources: [{ ...REPO, repoFullName: "o/theirs" }],
    })
    await upsertGithubIssues([
      mirrorRow({ number: 1, issueProjectId: mine.id }),
      mirrorRow({ number: 2, repoFullName: "o/theirs", issueProjectId: theirs.id }),
    ])

    const items = await githubIssueSource.list({ projectId: "w1" })
    expect(items.map((item) => item.identifier)).toEqual(["o/r#1"])
  })

  it("ignores unbound rows, which belong to no board", async () => {
    await createIssueProject({ projectId: "w1", name: "Mine" })
    await upsertGithubIssues([mirrorRow({ number: 3 })])
    expect(await githubIssueSource.list({ projectId: "w1" })).toEqual([])
  })

  it("returns nothing when the workspace has no containers at all", async () => {
    await upsertGithubIssues([mirrorRow({ issueProjectId: "p-elsewhere" })])
    expect(await githubIssueSource.list({ projectId: "w-empty" })).toEqual([])
  })
})

/** Subscribe and collect each delivery's source ids. */
function follow(source: { subscribe: IssueSourceAdapter["subscribe"] }, query: IssueSourceQuery) {
  const batches: string[][] = []
  const errors: unknown[] = []
  const stop = source.subscribe(query, {
    next: (items) => batches.push(items.map((item) => item.sourceId)),
    error: (error) => errors.push(error),
  })
  return { batches, errors, stop }
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe("githubIssueSource.subscribe", () => {
  it("follows a refresh that writes the mirror", async () => {
    const container = await createIssueProject({
      projectId: "w1",
      name: "Mine",
      resources: [{ kind: "github-repo", repoFullName: "o/r", addedAt: 1 }],
    })
    const seen = follow(githubIssueSource, { projectId: "w1" })
    await settle()
    expect(seen.batches).toEqual([[]])
    await upsertGithubIssues([mirrorRow({ number: 9, issueProjectId: container.id })])
    await settle()
    expect(seen.batches.at(-1)).toEqual(["o/r#9"])
    seen.stop()
  })
})

describe("registerGithubIssueSource", () => {
  it("registers under the github kind", () => {
    const registry = createIssueSourceRegistry()
    registerGithubIssueSource(registry)
    expect(registry.getSource("github")).toBe(githubIssueSource)
  })
})
