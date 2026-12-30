/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/modules/ports", () => ({ loadPort: async () => null }))
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  readForResolution: jest.fn(async () => undefined),
}))

import { standingAcceptance } from "@/lib/execution/acceptance-scope"
import { installExecutionRunControlHandlers } from "@/lib/execution/control-handlers"
import { acceptDelegation } from "@/lib/execution/delegation"
import { listDeliveryDecisions, requestDeliveryDecision } from "@/lib/execution/delivery-decision"
import { executeRunControlCommand } from "@/lib/execution/run-control"
import { createDeliveryReceipt } from "@/lib/issues/deliverables"
import { listWorkspaceSyncConflicts, resolveSyncConflict } from "@/lib/issues/sync/conflicts"
import type { DeliveryDecisionAnswer } from "@cognia/plugin-contract/types/execution/run"
import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"

import {
  claimExecutionRunInterrupt,
  finishExecutionRunInterrupt,
  getExecutionRun,
} from "./execution-runs"
import { bindAcceptanceScope, findIssueOfRoot, voidAcceptance } from "./issue-acceptance-scope"
import { appendIssueEvent, listIssueEvents } from "./issue-events"
import { createIssueProject } from "./issue-projects"
import {
  acceptIssueDeliverable,
  claimIssueRun,
  linkIssueRunArtifact,
  listIssueRuns,
} from "./issue-runs"
import {
  acceptIssueCompletionHold,
  addIssueComment,
  createIssue,
  getIssue,
  holdIssueCompletion,
  moveIssue,
  updateIssue,
} from "./issues"
import { getDb } from "./schema"

const HUMAN: IssueActor = { kind: "human" }
const AGENT: IssueActor = { kind: "agent", id: "claude" }
const SYNC: IssueActor = { kind: "agent", id: "sync:github", label: "GitHub" }

let rootId = ""
let issueId = ""

const ask = async (over: Partial<Parameters<typeof requestDeliveryDecision>[0]> = {}) => {
  const asked = await requestDeliveryDecision({
    runId: rootId,
    requestKey: "acceptance:1",
    kind: "acceptance",
    subject: { kind: "changeset", id: "cs-1" },
    subjectRevision: "head-1",
    title: "Accept MERC-1",
    ...over,
  })
  if (asked.outcome === "refused") throw new Error(asked.reason)
  return asked.interrupt
}

/** A person answers through the run control gate, as every surface does. */
async function answer(
  interruptId: string,
  deliveryAnswer: DeliveryDecisionAnswer = { outcome: "approve" },
  expectedRevision?: number
) {
  const installed = installExecutionRunControlHandlers()
  try {
    return await executeRunControlCommand({
      runId: rootId,
      action: deliveryAnswer.outcome === "approve" ? "approve" : "deny",
      interruptId,
      idempotencyKey: `${interruptId}:${deliveryAnswer.outcome}:${expectedRevision ?? ""}`,
      expectedRevision: expectedRevision ?? (await getExecutionRun(rootId))!.currentRevision,
      actor: { remoteUserId: "dana" },
      deliveryAnswer,
    })
  } finally {
    installed.dispose()
  }
}

const standing = async (decisionId?: string) =>
  standingAcceptance(await listDeliveryDecisions(rootId), {
    ...(decisionId ? { decisionId } : {}),
    subjectKinds: ["changeset"],
    subjectId: "cs-1",
    subjectRevision: "head-1",
  })

const pendingRows = async () =>
  (await listDeliveryDecisions(rootId)).filter((row) => row.status === "pending")

const trail = async () =>
  (await listIssueEvents({ issueId })).filter((event) => event.kind === "acceptance_scope_changed")

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  rootId = (
    await acceptDelegation({
      delegationId: "deliver-1",
      title: "Deliver",
      projectId: "w1",
      initiator: { remoteUserId: "dana" },
      completionObligation: { profile: "merged" },
    })
  ).runId
  const project = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
  issueId = (
    await createIssue({
      projectId: "w1",
      issueProjectId: project.id,
      title: "Export",
      createdBy: HUMAN,
      status: "in_review",
    })
  ).id
  await holdIssueCompletion(issueId, { rootRunId: rootId, profile: "merged" })
})

describe("a new opinion on approved work", () => {
  it("voids the approval at the same code and asks the person again", async () => {
    const first = await ask()
    expect(first.deliveryDecision?.scope).toEqual({ issueId, revision: 0 })
    expect(await answer(first.id)).toMatchObject({ accepted: true })
    await acceptIssueCompletionHold(issueId, {
      rootRunId: rootId,
      decisionId: first.id,
      digest: "head-1",
      label: "Changes",
      by: HUMAN,
    })
    expect((await standing())?.id).toBe(first.id)

    await addIssueComment(issueId, "This also has to work offline", HUMAN)

    expect(await standing()).toBeUndefined()
    expect(await standing(first.id)).toBeUndefined()
    const issue = await getIssue(issueId)
    expect(issue?.acceptanceScope).toMatchObject({ revision: 1, source: "comment" })
    expect(issue?.completionHold).toBeDefined()
    expect(issue?.completionHold?.accepted).toBeUndefined()
    expect(await trail()).toHaveLength(1)
    // The approval stays on record as it was given.
    expect((await getDb().executionRunInterrupts.get(first.id))?.status).toBe("approved")

    const [renewed] = await pendingRows()
    expect(renewed).toMatchObject({
      title: first.title,
      deliveryDecision: {
        subject: first.deliveryDecision!.subject,
        subjectRevision: "head-1",
        scope: { issueId, revision: 1, opinions: 1, renews: first.id },
      },
    })
    expect(renewed.deliveryDecision?.outcome).toBeUndefined()
    expect((await getExecutionRun(rootId))?.status).toBe("waiting")

    expect(await answer(renewed.id)).toMatchObject({ accepted: true })
    // A requester still holding the first decision's id is answered by the new one.
    expect((await standing(first.id))?.id).toBe(renewed.id)
    expect((await standing())?.id).toBe(renewed.id)
  })

  it("voids the approval when a person answers a sync conflict with another title", async () => {
    const first = await ask()
    await answer(first.id)
    await appendIssueEvent({
      issueId,
      payload: {
        kind: "sync_conflict",
        provider: "github",
        field: "title",
        winner: "local",
        localValue: "Export",
        remoteValue: "Export, also offline",
        by: SYNC,
      },
    })
    const [conflict] = await listWorkspaceSyncConflicts("w1")
    expect(await resolveSyncConflict(conflict!, "remote", HUMAN)).toEqual({ status: "resolved" })

    expect(await standing()).toBeUndefined()
    expect((await getIssue(issueId))?.acceptanceScope).toMatchObject({
      revision: 1,
      source: "requirement",
    })
    expect(await pendingRows()).toHaveLength(1)
  })

  it("asks once however many opinions follow, and refuses the card shown before each", async () => {
    const first = await ask()
    await answer(first.id)
    await addIssueComment(issueId, "one", HUMAN)
    const shownAt = (await getExecutionRun(rootId))!.currentRevision
    await addIssueComment(issueId, "two", HUMAN)

    const rows = await pendingRows()
    expect(rows).toHaveLength(1)
    expect(rows[0].deliveryDecision?.scope).toMatchObject({ revision: 2, opinions: 2 })
    // Only the first one took an acceptance away.
    expect(await trail()).toHaveLength(1)

    expect(await answer(rows[0].id, { outcome: "approve" }, shownAt)).toMatchObject({
      accepted: false,
      reason: "revision_conflict",
    })
    expect(await standing()).toBeUndefined()
    await answer(rows[0].id)
    expect((await standing())?.id).toBe(rows[0].id)
  })

  it("voids a renewed approval again, and a revise on it leaves nothing standing", async () => {
    const first = await ask()
    await answer(first.id)
    await addIssueComment(issueId, "one", HUMAN)
    await answer((await pendingRows())[0].id)
    await addIssueComment(issueId, "two", HUMAN)
    const [third] = await pendingRows()
    expect(third.id).toBe(`${first.id}:scope-2`)
    await answer(third.id, { outcome: "revise", text: "Offline first" })
    expect(await standing(first.id)).toBeUndefined()

    // Answered with changes: later remarks have no approval to void.
    await addIssueComment(issueId, "three", HUMAN)
    expect(await pendingRows()).toEqual([])
    expect((await getIssue(issueId))?.acceptanceScope?.revision).toBe(2)
  })

  it("gives way to the requester's own question about the same subject", async () => {
    const first = await ask()
    await answer(first.id)
    await addIssueComment(issueId, "one", HUMAN)
    const own = await ask({ requestKey: "acceptance:2" })
    expect((await pendingRows()).map((row) => row.id)).toEqual([own.id])
    expect(own.deliveryDecision?.scope).toEqual({ issueId, revision: 1 })
    await answer(own.id)
    expect((await standing())?.id).toBe(own.id)
    expect(await standing(first.id)).toBeUndefined()
  })
})

describe("an opinion while the question waits", () => {
  it("moves the question, and drops an answer being recorded meanwhile", async () => {
    const asked = await ask()
    await claimExecutionRunInterrupt(rootId, asked.id, {
      token: "t-1",
      action: "approve",
      actorId: "dana",
      at: Date.now(),
    })
    await addIssueComment(issueId, "wait", HUMAN)
    expect(
      await finishExecutionRunInterrupt(rootId, asked.id, "approve", Date.now(), { token: "t-1" })
    ).toBe(false)
    const [row] = await pendingRows()
    expect(row.id).toBe(asked.id)
    expect(row.deliveryDecision?.scope).toEqual({ issueId, revision: 1, opinions: 1 })
    expect(await trail()).toHaveLength(0)
    await answer(asked.id)
    expect((await standing())?.id).toBe(asked.id)
  })
})

describe("what counts as an opinion", () => {
  beforeEach(async () => {
    await answer((await ask()).id)
  })

  it.each<[string, () => Promise<unknown>]>([
    ["a rewritten description", () => updateIssue(issueId, { description: "And CSV" }, HUMAN)],
    ["a new title", () => updateIssue(issueId, { title: "Export, offline" }, HUMAN)],
    ["a tracker's new text", () => updateIssue(issueId, { description: "Synced" }, SYNC)],
  ])("%s does", async (_label, act) => {
    await act()
    expect(await standing()).toBeUndefined()
    expect((await getIssue(issueId))?.acceptanceScope?.source).toBe("requirement")
  })

  it.each<[string, () => Promise<unknown>]>([
    ["an agent's comment", () => addIssueComment(issueId, "Done", AGENT)],
    ["a tracker's comment", () => addIssueComment(issueId, "Synced", SYNC)],
    ["an agent's edit", () => updateIssue(issueId, { description: "Plan" }, AGENT)],
    ["a new priority", () => updateIssue(issueId, { priority: "high" }, HUMAN)],
    ["the same title", () => updateIssue(issueId, { title: "Export" }, HUMAN)],
    ["an empty comment", () => addIssueComment(issueId, "  ", HUMAN)],
  ])("%s does not", async (_label, act) => {
    await act()
    expect(await standing()).toBeDefined()
    expect((await getIssue(issueId))?.acceptanceScope).toBeUndefined()
  })

  it("does not reopen work already completed, or a root already closed", async () => {
    await moveIssue({ id: issueId, to: "done", by: HUMAN })
    await addIssueComment(issueId, "Nice", HUMAN)
    expect((await getIssue(issueId))?.acceptanceScope).toBeUndefined()
    expect(await pendingRows()).toEqual([])
  })
})

it("moves nothing when no acceptance was asked or given", async () => {
  await addIssueComment(issueId, "Some context", HUMAN)
  expect((await getIssue(issueId))?.acceptanceScope).toBeUndefined()
  expect(await trail()).toEqual([])
})

it("treats an approval from before scopes existed as given at revision 0", async () => {
  const first = await ask()
  await answer(first.id)
  const row = (await getDb().executionRunInterrupts.get(first.id))!
  const { scope: _scope, ...unscoped } = row.deliveryDecision!
  await getDb().executionRunInterrupts.update(first.id, { deliveryDecision: unscoped })
  expect((await standing())?.id).toBe(first.id)
  await addIssueComment(issueId, "one", HUMAN)
  expect(await standing()).toBeUndefined()
})

it("opens an accepted deliverable again, and lets the person accept it again", async () => {
  const run = await claimIssueRun({
    issueId,
    projectId: "w1",
    adapterId: "fake",
    kind: "agent-task",
    by: HUMAN,
  })
  const href = "https://example.com/report"
  const receipt = createDeliveryReceipt(href, { externalVersion: "v1" })
  await linkIssueRunArtifact(run.id, {
    href,
    label: "Report",
    deliverable: true,
    delivery: receipt,
  })
  await acceptIssueDeliverable(run.id, receipt.id, receipt.digest)
  expect((await getIssue(issueId))?.completionHold?.accepted).toBeDefined()

  await addIssueComment(issueId, "One more section, please", HUMAN)
  const delivery = async () => (await listIssueRuns({ issueId }))[0].artifacts[0].delivery
  expect((await delivery())?.acceptedAt).toBeUndefined()
  expect((await delivery())?.acceptanceVoidedAt).toEqual(expect.any(Number))
  expect((await getIssue(issueId))?.completionHold?.accepted).toBeUndefined()

  await acceptIssueDeliverable(run.id, receipt.id, receipt.digest)
  expect((await delivery())?.acceptedAt).toEqual(expect.any(Number))
  expect((await delivery())?.acceptanceVoidedAt).toBeUndefined()
  expect((await getIssue(issueId))?.completionHold?.accepted).toBeDefined()
})

describe("an opinion read on the pull request", () => {
  const OPINION = {
    source: "pull-request" as const,
    by: { kind: "human" as const, label: "lee" },
    url: "https://github.com/acme/repo/pull/7#c1",
  }

  it("voids the approval once, on the issue's own scope", async () => {
    const first = await ask()
    await answer(first.id)
    expect(await voidAcceptance(first.id, OPINION)).toBe(true)
    expect(await voidAcceptance(first.id, OPINION)).toBe(false)
    expect(await pendingRows()).toHaveLength(1)
    expect((await getIssue(issueId))?.acceptanceScope).toMatchObject({ revision: 1 })
    expect((await trail())[0].payload).toMatchObject({ url: OPINION.url, source: "pull-request" })
    expect(await standing()).toBeUndefined()
  })

  it("asks again on a root that works on no issue", async () => {
    await getDb().issues.delete(issueId)
    const first = await ask()
    expect(first.deliveryDecision?.scope).toEqual({ revision: 0 })
    await answer(first.id)
    expect((await standing())?.id).toBe(first.id)
    await voidAcceptance(first.id, OPINION)
    expect(await standing()).toBeUndefined()
    const [renewed] = await pendingRows()
    // Withdrawn, the renewed question still leaves the voided approval void.
    await finishExecutionRunInterrupt(rootId, renewed.id, "expired", Date.now())
    expect(await standing()).toBeUndefined()
  })

  it("still asks again when a person had completed the issue before the merge", async () => {
    const first = await ask()
    await answer(first.id)
    await moveIssue({ id: issueId, to: "done", by: HUMAN })
    await voidAcceptance(first.id, OPINION)
    expect(await standing()).toBeUndefined()
    await answer((await pendingRows())[0].id)
    expect(await standing(first.id)).toBeDefined()
  })
})

it("finds the issue of a root through its hold, then through its runs", async () => {
  expect((await findIssueOfRoot(rootId))?.id).toBe(issueId)
  await getDb().issues.update(issueId, { completionHold: undefined })
  expect(await findIssueOfRoot(rootId)).toBeUndefined()
  await claimIssueRun({
    issueId,
    projectId: "w1",
    adapterId: "fake",
    kind: "agent-task",
    by: HUMAN,
    parentRunId: rootId,
  })
  expect((await findIssueOfRoot(rootId))?.id).toBe(issueId)
  await expect(bindAcceptanceScope("missing")).resolves.toBeUndefined()
})
