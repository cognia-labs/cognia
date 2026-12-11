import type { AgentChangeset } from "../types"
import { createChangesetAcceptancePort } from "./changeset-acceptance"

function changeset(over: Partial<AgentChangeset> = {}): AgentChangeset {
  return {
    changesetId: "cs-1",
    workspaceId: "ws-1",
    ownerRef: "root-1",
    targetRef: "refs/heads/main",
    baseSha: "base-0",
    headSha: "head-1",
    title: "Fix",
    state: "published",
    files: [],
    review: null,
    checks: [],
    requiredChecks: [],
    approval: null,
    pullRequest: {
      forge: "github",
      host: "github.com",
      repository: "acme/repo",
      number: 7,
      url: "https://github.com/acme/repo/pull/7",
      branch: "fix/1",
      baseBranch: "main",
      headSha: "head-1",
      publishedAt: 1,
      merge: null,
    },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as AgentChangeset
}

describe("createChangesetAcceptancePort", () => {
  it("accepts a changeset owned by the root whose head and PR head match the approved revision", async () => {
    const port = createChangesetAcceptancePort({
      getChangeset: async () => changeset(),
    })
    await expect(
      port.matchesRevision({
        changesetId: "cs-1",
        rootId: "root-1",
        expectedRevision: "head-1",
      })
    ).resolves.toBe(true)
  })

  it("refuses when the changeset head moved past the approved revision", async () => {
    const port = createChangesetAcceptancePort({
      getChangeset: async () => changeset({ headSha: "head-2" }),
    })
    await expect(
      port.matchesRevision({
        changesetId: "cs-1",
        rootId: "root-1",
        expectedRevision: "head-1",
      })
    ).resolves.toBe(false)
  })

  it("refuses when the published PR head differs from the approved revision", async () => {
    const port = createChangesetAcceptancePort({
      getChangeset: async () =>
        changeset({
          pullRequest: { ...changeset().pullRequest!, headSha: "head-2" },
        }),
    })
    await expect(
      port.matchesRevision({
        changesetId: "cs-1",
        rootId: "root-1",
        expectedRevision: "head-1",
      })
    ).resolves.toBe(false)
  })

  it("refuses when the changeset is missing or owned by a different root", async () => {
    const missing = createChangesetAcceptancePort({ getChangeset: async () => null })
    await expect(
      missing.matchesRevision({
        changesetId: "cs-1",
        rootId: "root-1",
        expectedRevision: "head-1",
      })
    ).resolves.toBe(false)

    const foreign = createChangesetAcceptancePort({
      getChangeset: async () => changeset({ ownerRef: "root-other" }),
    })
    await expect(
      foreign.matchesRevision({
        changesetId: "cs-1",
        rootId: "root-1",
        expectedRevision: "head-1",
      })
    ).resolves.toBe(false)
  })

  it("resolves repository fullName through the scm port for multi-repo root matching (P1-08)", async () => {
    const port = createChangesetAcceptancePort(
      { getChangeset: async () => changeset() },
      async (repoPath) => (repoPath === "/repos/b" ? { fullName: "acme/repo-b" } : null)
    )
    await expect(port.resolveRepositoryFullName!("/repos/b")).resolves.toBe("acme/repo-b")
    await expect(port.resolveRepositoryFullName!("/repos/other")).resolves.toBeNull()
  })

  it("verifies merged state, receiptId, and headSha for pull-request-merge receipts (R2-H3)", async () => {
    const merged = changeset({
      state: "merged",
      pullRequest: {
        ...changeset().pullRequest!,
        merge: {
          receiptId: "rcpt-1",
          headSha: "head-1",
          mergeSha: "merge-sha",
          mergedBy: "ada",
          mergedAt: 10,
        },
      },
    })
    const port = createChangesetAcceptancePort({ getChangeset: async () => merged })
    await expect(
      port.matchesMergedReceipt!({
        changesetId: "cs-1",
        rootId: "root-1",
        receiptId: "rcpt-1",
        expectedHeadSha: "head-1",
      })
    ).resolves.toBe(true)
    await expect(
      port.matchesMergedReceipt!({
        changesetId: "cs-1",
        rootId: "root-1",
        receiptId: "wrong-rcpt",
      })
    ).resolves.toBe(false)
    await expect(
      port.matchesMergedReceipt!({
        changesetId: "cs-1",
        rootId: "root-1",
        receiptId: "rcpt-1",
        expectedHeadSha: "head-2",
      })
    ).resolves.toBe(false)

    const unmerged = createChangesetAcceptancePort({ getChangeset: async () => changeset() })
    await expect(
      unmerged.matchesMergedReceipt!({
        changesetId: "cs-1",
        rootId: "root-1",
        receiptId: "rcpt-1",
      })
    ).resolves.toBe(false)
  })
})
