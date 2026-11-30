import { createRunPrReview } from "./resolvers"
import { REVIEWER_SYSTEM_PROMPT, REVIEWER_TASK_PROMPT } from "./reviewer"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import type { TeammatePrBinding } from "./binding"
import type { PrObservation } from "@/lib/github/pr-observe/types"

const binding: TeammatePrBinding = {
  runId: "run-1",
  teamId: "team-a",
  memberId: "m1",
  taskId: "t1",
  repo: "acme/app",
  branch: "b",
}

function obs(): PrObservation {
  return {
    fetched: true,
    observedAt: 1,
    repo: "acme/app",
    pr: {
      url: "u",
      number: 5,
      state: "open",
      draft: false,
      merged: false,
      closed: false,
      sourceBranch: "b",
      targetBranch: "main",
      headSha: "s",
      title: "t",
      additions: 0,
      deletions: 0,
      author: "d",
    },
    ci: { summary: "passing", headSha: "s", failedChecks: [] },
    review: { decision: "none", threads: [] },
    mergeability: { state: "mergeable", mergeable: true, conflict: false, behindBase: false },
    changed: { metadata: true, ci: true, review: true },
  }
}

describe("createRunPrReview", () => {
  it("returns null when the run context is gone", async () => {
    const run = createRunPrReview({ getCtx: () => undefined, dispatch: jest.fn() as never })
    expect(await run(binding, obs())).toBeNull()
  })

  it("dispatches a structured review and returns the verdict", async () => {
    const dispatch = jest.fn(async () => ({
      value: { verdict: "changes_requested", body: "fix" },
      teammateId: "x",
      raw: "{}",
      schemaOverridden: false,
    }))
    const run = createRunPrReview({
      getCtx: () => ({ team: {} }) as never,
      dispatch: dispatch as never,
    })
    expect(await run(binding, obs())).toEqual({ verdict: "changes_requested", body: "fix" })
    expect(dispatch).toHaveBeenCalled()
  })

  it("returns null when dispatch throws", async () => {
    const dispatch = jest.fn(async () => {
      throw new Error("dispatch failed")
    })
    const run = createRunPrReview({
      getCtx: () => ({ team: {} }) as never,
      dispatch: dispatch as never,
    })
    expect(await run(binding, obs())).toBeNull()
  })

  it("PII-gates the reviewer prompt (user-derived PR title) before dispatch", async () => {
    const dispatch = jest.fn(async (_ctx: unknown, _opts: { prompt: string }) => ({
      value: { verdict: "approved", body: "ok" },
      teammateId: "x",
      raw: "{}",
      schemaOverridden: false,
    }))
    const run = createRunPrReview({
      getCtx: () => ({ team: {} }) as never,
      dispatch: dispatch as never,
    })
    const leaky = obs()
    leaky.pr = { ...leaky.pr, title: "fix login for alice@example.com" }
    await run(binding, leaky)
    const sentPrompt = (dispatch.mock.calls[0]![1] as { prompt: string }).prompt
    // The raw email must not leak to the model; the prompt structure survives.
    expect(sentPrompt).not.toContain("alice@example.com")
    expect(sentPrompt).toContain("Review pull request #5")
  })
})

describe("createRunPrReview — Prompt Center (ADR-0236)", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  it("reviews with the team project's customized reviewer prompts", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob-system",
          promptId: REVIEWER_SYSTEM_PROMPT.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por-resolvers-system",
          body: "Review for security only.",
          contractVersion: REVIEWER_SYSTEM_PROMPT.contractVersion,
        },
        {
          bindingId: "pob-task",
          promptId: REVIEWER_TASK_PROMPT.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por-resolvers-task",
          body: 'Check PR #{{number}} in {{repo}} ({{headBranch}} → {{baseBranch}}): "approved" or "changes_requested" + "body".',
          contractVersion: REVIEWER_TASK_PROMPT.contractVersion,
        },
      ])
    )
    const dispatch = jest.fn(async (_ctx: unknown, _opts: { prompt: string }) => ({
      value: { verdict: "approved", body: "ok" },
      teammateId: "x",
      raw: "{}",
      schemaOverridden: false,
    }))
    const run = createRunPrReview({
      getCtx: () => ({ team: { projectId: "ws-1" } }) as never,
      dispatch: dispatch as never,
    })
    await run(binding, obs())
    const opts = dispatch.mock.calls[0]![1] as { prompt: string; systemPrompt: string }
    expect(opts.systemPrompt).toBe("Review for security only.")
    expect(opts.prompt).toBe(
      'Check PR #5 in acme/app (b → main): "approved" or "changes_requested" + "body".'
    )
  })
})
