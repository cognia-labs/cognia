/**
 * @jest-environment jsdom
 */

const mockRoot = jest.fn(async (_id: string): Promise<unknown> => ({ status: "running" }))
jest.mock("@/lib/db/execution-runs", () => ({ getExecutionRun: (id: string) => mockRoot(id) }))
const mockDecisions = jest.fn(async (_id: string): Promise<unknown[]> => [])
jest.mock("@/lib/execution/delivery-decision", () => ({
  listDeliveryDecisions: (id: string) => mockDecisions(id),
}))
const mockMatches = jest.fn(async (_input: unknown) => true)
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async () => ({ matchesRevision: mockMatches }),
}))

import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject } from "@/lib/db/issue-projects"
import {
  acceptIssueCompletionHold,
  addIssueComment,
  createIssue,
  getIssue,
  holdIssueCompletion,
} from "@/lib/db/issues"
import {
  acceptIssueDeliverable,
  claimIssueRun,
  linkIssueRunArtifact,
  settleIssueRun,
} from "@/lib/db/issue-runs"
import { applyIssueBulkAction } from "./bulk-actions"
import { completionDenial } from "./completion-verdict"
import { createDeliveryReceipt } from "./deliverables"
import { applyIssueAction, moveIssueRecord } from "./service"
import { toUnifiedIssue } from "./sources/local-source"
import { applyRemoteField } from "./sync/apply"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }
const SYNC: IssueActor = { kind: "agent", id: "sync:github", label: "GitHub" }

const approval = (over: Record<string, unknown> = {}) => ({
  id: "dd-1",
  runId: "root-1",
  type: "delivery_decision",
  status: "approved",
  createdAt: 1,
  deliveryDecision: {
    kind: "acceptance",
    subject: { kind: "changeset", id: "cs-1" },
    subjectRevision: "head-1",
    outcome: { outcome: "approve", at: 10 },
  },
  ...over,
})

let issueId: string

beforeEach(async () => {
  mockRoot.mockReset().mockResolvedValue({ status: "running" })
  mockDecisions.mockReset().mockResolvedValue([approval()])
  mockMatches.mockReset().mockResolvedValue(true)
  const project = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
  const issue = await createIssue({
    projectId: "w1",
    issueProjectId: project.id,
    title: "x",
    createdBy: HUMAN,
    status: "in_review",
  })
  issueId = issue.id
  await holdIssueCompletion(issueId, { rootRunId: "root-1", profile: "pr-reviewed" })
  await acceptIssueCompletionHold(issueId, {
    rootRunId: "root-1",
    decisionId: "dd-1",
    digest: "head-1",
    label: "Changes",
    by: HUMAN,
  })
  expect((await getIssue(issueId))?.completionHold?.accepted).toBeDefined()
})

/** Every door that is not a person, each on the same stale acceptance. */
const DOORS: Array<[string, () => Promise<unknown>]> = [
  [
    "a tracker sync",
    async () => applyRemoteField((await getIssue(issueId))!, "status", "done", SYNC),
  ],
  [
    "a plugin or workflow action",
    async () =>
      (await applyIssueAction((await getIssue(issueId))!, { kind: "status", to: "done" }, SYNC))
        .reason ?? null,
  ],
  [
    "an agent's bulk action",
    async () =>
      (
        await applyIssueBulkAction(
          [toUnifiedIssue((await getIssue(issueId))!)],
          { kind: "status", to: "done" },
          SYNC
        )
      ).reason ?? null,
  ],
  ["a board move", async () => moveIssueRecord({ id: issueId, to: "done", by: SYNC })],
]

const STALE: Array<[string, () => void]> = [
  ["the root is gone", () => mockRoot.mockResolvedValue(undefined)],
  ["the root ended", () => mockRoot.mockResolvedValue({ status: "cancelled" })],
  [
    "the root closed its obligation",
    () => mockRoot.mockResolvedValue({ status: "running", completionObligation: { closed: {} } }),
  ],
  ["the accepted head moved", () => mockMatches.mockResolvedValue(false)],
  [
    "the decision was withdrawn",
    () => mockDecisions.mockResolvedValue([approval({ status: "expired" })]),
  ],
  [
    "the person was asked again since",
    () =>
      mockDecisions.mockResolvedValue([
        approval(),
        approval({ id: "dd-2", status: "pending", createdAt: 2 }),
      ]),
  ],
]

describe.each(DOORS)("%s", (_door, complete) => {
  it("completes an issue whose acceptance stands", async () => {
    await expect(complete()).resolves.toBeNull()
    expect((await getIssue(issueId))?.status).toBe("done")
    expect(mockMatches).toHaveBeenCalledWith({
      changesetId: "cs-1",
      rootId: "root-1",
      expectedRevision: "head-1",
    })
  })

  it.each(STALE)("is refused when %s", async (_why, stale) => {
    stale()
    await expect(complete()).resolves.toBe("acceptance-required")
    const issue = await getIssue(issueId)
    expect(issue?.status).toBe("in_review")
    expect(issue?.completionHold?.rootRunId).toBe("root-1")
  })
})

it("asks for a new acceptance once the accepted head moved on", async () => {
  mockMatches.mockResolvedValue(false)
  await completionDenial(issueId, "done", SYNC)
  expect((await getIssue(issueId))?.completionHold?.accepted).toBeUndefined()
})

it.each(DOORS)(
  "%s is refused once a person comments on the accepted work",
  async (_d, complete) => {
    await addIssueComment(issueId, "This also has to work offline", HUMAN)
    await expect(complete()).resolves.toBe("acceptance-required")
    expect((await getIssue(issueId))?.status).toBe("in_review")
  }
)

it("keeps a deliverable a person accepted, for as long as the run still shows it", async () => {
  const href = "https://example.com/report"
  const project = (await getIssue(issueId))!.issueProjectId
  const other = await createIssue({
    projectId: "w1",
    issueProjectId: project,
    title: "y",
    createdBy: HUMAN,
    status: "in_review",
  })
  await holdIssueCompletion(other.id, { rootRunId: "root-2", profile: "p" }, 1)
  const run = await claimIssueRun({
    issueId: other.id,
    projectId: "w1",
    adapterId: "fake",
    kind: "agent-task",
    by: HUMAN,
    now: 2,
  })
  const receipt = createDeliveryReceipt(href, { externalVersion: "v1" })
  await linkIssueRunArtifact(run.id, {
    href,
    label: "Report",
    deliverable: true,
    delivery: receipt,
  })
  await acceptIssueDeliverable(run.id, receipt.id, receipt.digest, 3)
  await settleIssueRun(run.id, { status: "succeeded" })

  await expect(completionDenial(other.id, "done", SYNC)).resolves.toBeNull()
  expect(mockDecisions).not.toHaveBeenCalled()
})

it("never questions a person, nor any other column", async () => {
  mockRoot.mockResolvedValue(undefined)
  await expect(completionDenial(issueId, "done", HUMAN)).resolves.toBeNull()
  await expect(completionDenial(issueId, "todo", SYNC)).resolves.toBeNull()
  expect(mockRoot).not.toHaveBeenCalled()
  await expect(
    applyRemoteField((await getIssue(issueId))!, "status", "done", HUMAN)
  ).resolves.toBeNull()
})
