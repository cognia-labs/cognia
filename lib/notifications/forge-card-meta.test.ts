import { buildPrStatusCardMeta, buildStackDeliveryCardMeta } from "./forge-card-meta"
import type { PrObservation } from "@/lib/github/pr-observe/types"

const sampleObs: PrObservation = {
  fetched: true,
  observedAt: 1_700_000_000_000,
  repo: "cognia-labs/cognia-next",
  pr: {
    url: "https://github.com/cognia-labs/cognia-next/pull/418",
    number: 418,
    state: "open",
    draft: false,
    merged: false,
    closed: false,
    sourceBranch: "feat/lark-table-cap",
    targetBranch: "dev",
    headSha: "9f4e2a1bcdef0123",
    title: "fix(lark): degrade excess markdown tables",
    additions: 248,
    deletions: 64,
    author: "cognia-bot",
  },
  ci: {
    summary: "failing",
    headSha: "9f4e2a1bcdef0123",
    failedChecks: [
      {
        name: "unit-tests",
        status: "completed",
        conclusion: "failure",
        commitHash: "9f4e2a1bcdef0123",
        logTail: "Expected 5 tables, received 6",
      },
    ],
  },
  review: {
    decision: "changes_requested",
    threads: [
      {
        id: "t1",
        resolved: false,
        isBot: false,
        path: "lib/connectors/adapters/lark/result-card.ts",
        line: 88,
        comments: [
          {
            id: "c1",
            author: "reviewer",
            body: "Keep header row on fallback",
            isBot: false,
          },
        ],
      },
      {
        id: "t2",
        resolved: true,
        isBot: false,
        path: "lib/connectors/adapters/lark/result-card.ts",
        line: 12,
        comments: [
          {
            id: "c2",
            author: "reviewer",
            body: "Already resolved",
            isBot: false,
          },
        ],
      },
    ],
  },
  mergeability: {
    state: "mergeable",
    mergeable: true,
    conflict: false,
    behindBase: false,
  },
  changed: { metadata: false, ci: true, review: true },
}

describe("forge-card-meta", () => {
  it("projects a GitHub PrObservation into compact provider-neutral pr_status metadata", () => {
    const meta = buildPrStatusCardMeta({
      observation: sampleObs,
      derivedStatus: "ci_failed",
      nudge: { actorName: "架构师", category: "ci_failure", generation: 1 },
    })
    expect(meta).toMatchObject({
      cardKind: "pr_status",
      forge: "github",
      derivedStatus: "ci_failed",
      repo: "cognia-labs/cognia-next",
      prNumber: 418,
      headSha: "9f4e2a1",
      ciSummary: "failing",
      reviewDecision: "changes_requested",
    })
    expect(meta.failedChecks).toHaveLength(1)
    expect(meta.unresolvedThreads).toHaveLength(1)
  })

  it("auto-detects GitLab forge from MR URL and normalizes pr_open status", () => {
    const meta = buildPrStatusCardMeta({
      observation: {
        ...sampleObs,
        pr: {
          ...sampleObs.pr,
          url: "https://gitlab.example.com/platform/im-gateway/-/merge_requests/109",
          number: 109,
        },
        ci: { summary: "passing", headSha: "c7a130b", failedChecks: [] },
        review: { decision: "approved", threads: [] },
      },
      derivedStatus: "pr_open",
    })
    expect(meta.forge).toBe("gitlab")
    expect(meta.derivedStatus).toBe("mergeable")
  })

  it("builds stack_delivery_approval metadata capped at 10 layers", () => {
    const meta = buildStackDeliveryCardMeta({
      forge: "github",
      state: "revision_changed",
      teamName: "Card Squad",
      approvedSha: "9f4e2a1",
      currentSha: "b2c7f01",
      layers: [
        {
          index: 1,
          repo: "cognia-next",
          sourceBranch: "stack/1",
          targetBranch: "dev",
          status: "pending",
        },
      ],
    })
    expect(meta.cardKind).toBe("stack_delivery_approval")
    expect(meta.state).toBe("revision_changed")
    expect(meta.layers).toHaveLength(1)
  })
})
