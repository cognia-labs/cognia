/**
 * @jest-environment jsdom
 */

let mockCurrentOrgId: string | null = "org_acme00000000000000000"
jest.mock("@/lib/collab/current-org", () => ({
  readCurrentCollabOrgId: async () => mockCurrentOrgId,
}))

import { replaceCollabIssues } from "@/lib/db/collab-issue-mirror"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { CollabActorRefusedError } from "@/lib/issues/collab-actor"
import type { IssueSourceAdapter, IssueSourceQuery } from "@/types/issues/unified"
import { createIssueSourceRegistry } from "./registry"

import {
  collabIssueIdentifier,
  collabIssueSource,
  createCollabIssueSource,
  registerCollabIssueSource,
  toUnifiedCollabIssue,
} from "./collab-source"

const ORG = "org_acme00000000000000000"
const ADA = "usr_aaaaaaaaaaaaaaaaaaaaaaaa"

function row(overrides: Partial<CollabIssueMirrorRow> = {}): CollabIssueMirrorRow {
  return {
    id: "iss_0123456789abcdef",
    orgId: ORG,
    workspaceId: "proj-1",
    issueProjectId: "cont-1",
    title: "Ship it",
    status: "in_progress",
    priority: "high",
    boardOrder: 3,
    createdBy: { kind: "human", id: ADA, label: "Ada" },
    createdAt: 10,
    updatedAt: 20,
    fetchedAt: 30,
    ...overrides,
  }
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  mockCurrentOrgId = ORG
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

describe("collabIssueIdentifier", () => {
  it("trims a server uuid to something readable and still copy-pasteable", () => {
    expect(collabIssueIdentifier("iss_0123456789abcdef0123456789abcdef")).toBe("#01234567")
  })

  it("tolerates an id without the prefix rather than slicing into it", () => {
    expect(collabIssueIdentifier("abcdefghij")).toBe("#abcdefgh")
  })
})

describe("toUnifiedCollabIssue", () => {
  it("projects a row without inventing a local-looking identifier", () => {
    // Two numbering schemes on one board makes `MERC-7` and `#7`
    // indistinguishable in conversation.
    const item = toUnifiedCollabIssue(row())
    expect(item.unifiedId).toBe("collab:iss_0123456789abcdef")
    expect(item.kind).toBe("collab")
    expect(item.identifier).toBe("#01234567")
    expect(item.identifier).not.toMatch(/^[A-Z]+-\d+$/)
  })

  it("carries the status category through the shared anchor", () => {
    expect(toUnifiedCollabIssue(row({ status: "in_progress" })).statusCategory).toBe("started")
    expect(toUnifiedCollabIssue(row({ status: "canceled" })).statusCategory).toBe("canceled")
  })

  it("keeps the server's board order rather than flattening to recency", () => {
    // Unlike GitHub, this plane HAS a manual order, so discarding it would
    // scramble a board somebody deliberately arranged.
    expect(toUnifiedCollabIssue(row({ boardOrder: 7 })).order).toBe(7)
  })

  it("is read-only in every capability", () => {
    const item = toUnifiedCollabIssue(row())
    expect(item.capabilities).toEqual({
      canEdit: false,
      canMove: false,
      canAssign: false,
      canRun: false,
      canComment: false,
      canDelete: false,
      canManageLabels: false,
      canMoveProject: false,
    })
  })

  it("enables only server-supported writes when a revision is present", () => {
    expect(toUnifiedCollabIssue(row({ revision: 3 })).capabilities).toEqual({
      canEdit: true,
      canMove: true,
      canAssign: true,
      canRun: false,
      canComment: true,
      canDelete: false,
      canManageLabels: false,
      // The server's issue patch body carries no `issueProjectId`, so a move
      // would be accepted and silently dropped.
      canMoveProject: false,
    })
  })

  it("passes both actors through, ids included", () => {
    const item = toUnifiedCollabIssue(row({ assignee: { kind: "team", id: "team-alpha" } }))
    expect(item.createdBy).toEqual({ kind: "human", id: ADA, label: "Ada" })
    expect(item.assignee).toEqual({ kind: "team", id: "team-alpha" })
  })

  it("omits an absent assignee rather than emitting undefined", () => {
    expect("assignee" in toUnifiedCollabIssue(row())).toBe(false)
  })

  it("reports no labels rather than inventing ids that can never match", () => {
    expect(toUnifiedCollabIssue(row()).labelIds).toEqual([])
  })
})

describe("collabIssueSource.list", () => {
  it("scopes to the queried workspace", async () => {
    await replaceCollabIssues({ orgId: ORG }, [
      row({ id: "iss_here", workspaceId: "proj-1" }),
      row({ id: "iss_elsewhere", workspaceId: "proj-2" }),
    ])

    const items = await collabIssueSource.list({ projectId: "proj-1" })
    expect(items.map((item) => item.sourceId)).toEqual(["iss_here"])
  })

  it("shows the current org's rows only, for a workspace id another org also holds (F25)", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_ours" })])
    await replaceCollabIssues({ orgId: "org_other0000000000000000" }, [
      row({ id: "iss_theirs", orgId: "org_other0000000000000000" }),
    ])
    const items = await collabIssueSource.list({ projectId: "proj-1" })
    expect(items.map((item) => item.sourceId)).toEqual(["iss_ours"])

    // Without a collaboration org there is no shared row to show at all.
    mockCurrentOrgId = null
    expect(await collabIssueSource.list({ projectId: "proj-1" })).toEqual([])
  })

  it("narrows to a delivery container when asked", async () => {
    await replaceCollabIssues({ orgId: ORG }, [
      row({ id: "iss_a", issueProjectId: "cont-1" }),
      row({ id: "iss_b", issueProjectId: "cont-2" }),
    ])

    const items = await collabIssueSource.list({ projectId: "proj-1", issueProjectId: "cont-2" })
    expect(items.map((item) => item.sourceId)).toEqual(["iss_b"])
  })

  it("returns nothing when the mirror is empty, without throwing", async () => {
    expect(await collabIssueSource.list({ projectId: "proj-1" })).toEqual([])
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

describe("collabIssueSource.subscribe", () => {
  it("follows a pull that replaces the mirror", async () => {
    const seen = follow(collabIssueSource, { projectId: "proj-1" })
    await settle()
    expect(seen.batches).toEqual([[]])
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_pulled" })])
    await settle()
    expect(seen.batches.at(-1)).toEqual(["iss_pulled"])
    seen.stop()
  })

  it("follows an org switch to the new org's rows for the same workspace id (F25)", async () => {
    const OTHER = "org_other0000000000000000"
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_ours" })])
    await replaceCollabIssues({ orgId: OTHER }, [row({ id: "iss_theirs", orgId: OTHER })])
    let orgId = ORG
    const listeners = new Set<() => void>()
    const source = createCollabIssueSource({
      readSelf: async () => null,
      readOrgId: async () => orgId,
      subscribeScope: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    })

    const seen = follow(source, { projectId: "proj-1" })
    await settle()
    expect(seen.batches.at(-1)).toEqual(["iss_ours"])

    orgId = OTHER
    for (const listener of listeners) listener()
    await settle()
    expect(seen.batches.at(-1)).toEqual(["iss_theirs"])

    seen.stop()
    expect(listeners.size).toBe(0)
  })
})

describe("collabIssueSource.mutate", () => {
  it("refuses a project move instead of enqueuing a patch the server drops", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_move", revision: 2 })])

    await expect(
      collabIssueSource.mutate?.(
        "iss_move",
        { kind: "project", issueProjectId: "cont-9" },
        { kind: "human", id: ADA }
      )
    ).rejects.toThrow(/does not support project/)
  })

  it("enqueues an editable field against the mirrored base revision", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_edit", revision: 4 })])

    await collabIssueSource.mutate?.(
      "iss_edit",
      { kind: "title", to: "Renamed" },
      { kind: "human", id: ADA }
    )

    const { getDb } = await import("@/lib/db/schema")
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.command).toBe("collab_issue_patch")
    expect(queued[0]?.payload).toMatchObject({
      issueId: "iss_edit",
      baseRevision: 4,
      title: "Renamed",
    })
    expect(queued[0]?.payload).not.toHaveProperty("issueProjectId")
  })
})

describe("the revision an edit started from", () => {
  it("is what the patch is based on, not the row as it is when it is sent", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_open", revision: 6 })])
    await collabIssueSource.mutate?.(
      "iss_open",
      { kind: "description", to: "Mine" },
      { kind: "human", id: ADA },
      { baseRevision: 5 }
    )
    const { getDb } = await import("@/lib/db/schema")
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued.at(-1)?.payload).toMatchObject({ issueId: "iss_open", baseRevision: 5 })
  })

  it("comes from the row the editor showed", () => {
    expect(toUnifiedCollabIssue(row({ id: "iss_1", revision: 6 })).revision).toBe(6)
  })
})

describe("collabIssueSource.mutate assignee (ADR-0149 §10)", () => {
  async function queuedPatches() {
    const { getDb } = await import("@/lib/db/schema")
    return (await getDb().mobileOutboundQueue.toArray()).map((job) => job.payload)
  }

  it("resolves Me to the signed-in person before queuing, with their name", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_me", revision: 5 })])
    const readSelf = jest.fn(async () => ({ userId: ADA, label: "Ada" }))
    const source = createCollabIssueSource({ readSelf })

    await source.mutate?.(
      "iss_me",
      { kind: "assignee", to: { kind: "human", label: "Me" } },
      { kind: "human", id: ADA }
    )

    expect(await queuedPatches()).toEqual([
      expect.objectContaining({
        issueId: "iss_me",
        baseRevision: 5,
        assignee: { kind: "human", id: ADA, label: "Ada" },
      }),
    ])
    expect(readSelf).toHaveBeenCalledTimes(1)
  })

  it("refuses Me with nobody signed in and queues nothing", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_anon", revision: 1 })])
    const source = createCollabIssueSource({ readSelf: async () => null })

    const attempt = source.mutate?.(
      "iss_anon",
      { kind: "assignee", to: { kind: "human", label: "Me" } },
      { kind: "human" }
    )
    await expect(attempt).rejects.toBeInstanceOf(CollabActorRefusedError)
    await expect(attempt).rejects.toMatchObject({ reason: "anonymous-human" })
    expect(await queuedPatches()).toEqual([])
  })

  it("passes a named actor through without reading who is signed in", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_agent", revision: 2 })])
    const readSelf = jest.fn(async () => null)
    const source = createCollabIssueSource({ readSelf })

    await source.mutate?.(
      "iss_agent",
      { kind: "assignee", to: { kind: "agent", id: "char_7", label: "Scout" } },
      { kind: "human", id: ADA }
    )

    expect(await queuedPatches()).toEqual([
      expect.objectContaining({ assignee: { kind: "agent", id: "char_7", label: "Scout" } }),
    ])
    expect(readSelf).not.toHaveBeenCalled()
  })

  it("refuses a human that is not a member account", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_local", revision: 2 })])
    const source = createCollabIssueSource({ readSelf: async () => ({ userId: ADA }) })

    await expect(
      source.mutate?.(
        "iss_local",
        { kind: "assignee", to: { kind: "human", id: "local-person" } },
        { kind: "human", id: ADA }
      )
    ).rejects.toMatchObject({ reason: "not-a-user-id" })
    expect(await queuedPatches()).toEqual([])
  })

  it("unassigns with an explicit null", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_none", revision: 3 })])
    const source = createCollabIssueSource({ readSelf: async () => null })

    await source.mutate?.("iss_none", { kind: "assignee", to: null }, { kind: "human" })

    expect(await queuedPatches()).toEqual([expect.objectContaining({ assignee: null })])
  })
})

describe("collabIssueSource.mutate comment mentions", () => {
  const BOB = "usr_bbbbbbbbbbbbbbbbbbbbbbbb"
  const CAT = "usr_cccccccccccccccccccccccc"

  async function queuedComment() {
    const { getDb } = await import("@/lib/db/schema")
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.command).toBe("collab_issue_append_event")
    return queued[0]?.payload as { issueId: string; kind: string; payload: unknown }
  }

  it("puts declared mentions into the event payload, de-duplicated", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_c1", revision: 1 })])

    await collabIssueSource.mutate?.(
      "iss_c1",
      { kind: "comment", body: "@Bob @Cat look", mentions: [BOB, CAT, BOB] },
      { kind: "human", id: ADA }
    )

    const payload = await queuedComment()
    expect(payload).toMatchObject({ issueId: "iss_c1", kind: "commented" })
    expect(payload.payload).toEqual({ body: "@Bob @Cat look", mentions: [BOB, CAT] })
  })

  it("omits the field entirely when nobody was mentioned", async () => {
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_c2", revision: 1 })])

    await collabIssueSource.mutate?.(
      "iss_c2",
      { kind: "comment", body: "plain", mentions: [] },
      { kind: "human", id: ADA }
    )

    expect((await queuedComment()).payload).toEqual({ body: "plain" })
  })

  it("never derives mentions from @text in the body", async () => {
    // Display names are not unique (ADR-0207 §2), so only declared ids count.
    await replaceCollabIssues({ orgId: ORG }, [row({ id: "iss_c3", revision: 1 })])

    await collabIssueSource.mutate?.(
      "iss_c3",
      { kind: "comment", body: "@Bob please" },
      { kind: "human", id: ADA }
    )

    expect((await queuedComment()).payload).toEqual({ body: "@Bob please" })
  })
})

describe("registerCollabIssueSource", () => {
  it("registers under the collab kind", () => {
    const registry = createIssueSourceRegistry()
    expect(registry.has("collab")).toBe(false)
    registerCollabIssueSource(registry)
    expect(registry.getSource("collab")).toBe(collabIssueSource)
  })
})
