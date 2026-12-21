import { workspaceReview, type WorkspaceReviewRequest } from "./workflow-review"
import { createRemoteWorkflowEditor } from "@/lib/plugin/api/workflow-author-api"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"
import { workflowEditorRevision } from "@/lib/workflow/editor/editor-revision"
import { sha256Hex } from "@/lib/perf/digest"

jest.mock("@/lib/workflow/editor/proposal-history", () => ({
  appendProposalHistory: async () => {},
}))
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => ({ check: () => true }),
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ getPlugin: () => undefined }),
}))
const original =
  JSON.stringify({
    id: "a",
    name: "Approval",
    createdAt: 1,
    updatedAt: 2,
    nodes: [
      {
        id: "n",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Before", params: {}, disabled: false },
      },
    ],
    edges: [],
  }) + "\n"
const scope = {
  spaceId: "s",
  runId: "r",
  sessionId: "chat",
  root: "/root",
  path: "a.json",
  workflowId: "a",
  headOid: "a".repeat(40),
}
async function prepare(
  checkpoint?: Parameters<typeof workspaceReview>[3],
  authorized = () => true
) {
  const state = useProposalStore.getState()
  const editor = await createRemoteWorkflowEditor("a", original)
  const proposal = state.openProposal("private", {
    workflowId: "a",
    proposalId: "one",
    baseRevision: workflowEditorRevision(editor.getState()),
    summary: "Rename",
    ops: [{ type: "configure_node", nodeId: "n", patch: { label: "After" } }],
  })
  let content = original
  const replace = jest.fn(async (before: string, after: string, check: () => boolean) => {
    if (content !== before || !check()) throw new Error("stale")
    content = after
    return { sha256: await sha256Hex(content), reconciled: false }
  })
  const reviewer = jest.fn(async (input: WorkspaceReviewRequest) => ({
    reviewId: input.reviewId,
    approved: true,
  }))
  const recover = jest.fn(async () => ({ sha256: await sha256Hex(content), reconciled: true }))
  const controller = workspaceReview(
    { proposalKey: "private", snapshot: async () => content, replace, recover },
    reviewer,
    scope,
    checkpoint,
    authorized
  )
  return { proposal, controller, reviewer, replace, content: () => content, recover }
}
afterEach(() => useProposalStore.getState().clearProposalsFor("private"))
it("refuses a provider revoked during approval without any bundled editor", async () => {
  let trusted = true
  const { controller, reviewer, replace } = await prepare(undefined, () => trusted)
  reviewer.mockImplementationOnce(async (r) => {
    trusted = false
    return { reviewId: r.reviewId, approved: true }
  })
  await expect(controller.apply("one")).rejects.toThrow()
  expect(replace).not.toHaveBeenCalled()
})
it("requires an exact review and a separate approval for byte-exact rollback", async () => {
  const { controller, reviewer, replace, content } = await prepare()
  reviewer.mockResolvedValueOnce({ approved: true, reviewId: "other" })
  await expect(controller.apply("one")).rejects.toThrow()
  expect(replace).not.toHaveBeenCalled()
  const result = await controller.apply("one")
  expect(JSON.parse(content()).nodes[0].data.label).toBe("After")
  expect(useProposalStore.getState().entries.private.lastApplied?.proposalId).toBe("one")
  await expect(controller.apply("one")).rejects.toThrow()
  await expect(controller.rollback("wrong")).rejects.toThrow()
  reviewer.mockImplementationOnce(async (r) => ({ reviewId: r.reviewId, approved: false }))
  await expect(controller.rollback(result.id)).rejects.toThrow()
  expect(replace).toHaveBeenCalledTimes(1)
  await controller.rollback(result.id)
  expect(content()).toBe(original)
  await expect(controller.rollback(result.id)).rejects.toThrow()
  expect(replace).toHaveBeenCalledTimes(2)
})
it("rejects a changed proposal while approval is pending", async () => {
  const { controller, reviewer, replace, proposal } = await prepare()
  reviewer.mockImplementationOnce(async (r) => {
    useProposalStore.getState().discardProposal("private")
    return { approved: true, reviewId: r.reviewId }
  })
  await expect(controller.apply(proposal.proposalId)).rejects.toThrow()
  expect(replace).not.toHaveBeenCalled()
})
it("rejects stale graph revisions before asking for approval", async () => {
  const { controller, reviewer } = await prepare()
  useProposalStore.getState().rebaseProposal("private", "stale")
  await expect(controller.apply("one")).rejects.toThrow()
  expect(reviewer).not.toHaveBeenCalled()
})

it("preserves a new proposal opened while rollback approval is pending", async () => {
  const { proposal, controller, reviewer } = await prepare()
  const applied = await controller.apply("one")
  reviewer.mockImplementationOnce(async (r) => {
    useProposalStore.getState().openProposal("private", { ...proposal, proposalId: "two" })
    return { reviewId: r.reviewId, approved: true }
  })
  await controller.rollback(applied.id)
  expect(useProposalStore.getState().entries.private.open?.proposalId).toBe("two")
  expect(useProposalStore.getState().entries.private.lastApplied).toBeUndefined()
})
it("resolves a previous readback outage without repeating an approved write", async () => {
  const { controller, replace, content } = await prepare()
  const perform = replace.getMockImplementation()!
  replace.mockImplementationOnce(async (...args) => {
    await perform(...args)
    throw Error("offline")
  })
  await expect(controller.apply("one")).rejects.toThrow("offline")
  await expect(controller.apply("one")).rejects.toThrow()
  const result = await controller.recover()
  expect(result.reconciled).toBe(true)
  expect(replace).toHaveBeenCalledTimes(1)
  await controller.rollback(result.id)
  expect(content()).toBe(original)
  await expect(controller.recover()).rejects.toThrow()
})

it("finishes an interrupted metadata confirmation without reissuing the graph write", async () => {
  const confirm = jest.fn(async () => {}).mockRejectedValueOnce(new Error("checkpoint offline"))
  const cp = {
    prepare: jest.fn(),
    issue: jest.fn(),
    confirm,
    cancelReservation: jest.fn(),
  } as unknown as Parameters<typeof workspaceReview>[3]
  const { controller, replace, recover } = await prepare(cp)
  await expect(controller.apply("one")).rejects.toThrow("checkpoint offline")
  await expect(controller.recover()).resolves.toMatchObject({ action: "apply", reconciled: true })
  expect(recover).not.toHaveBeenCalled()
  expect(replace).toHaveBeenCalledTimes(1)
  expect(confirm).toHaveBeenCalledTimes(2)
})
it("binds a guarded write to the exact approved request", async () => {
  const guarded = jest.fn(() => ({ resolve: jest.fn(), cancel: jest.fn() }))
  const checkpoint = {
    guarded,
    prepare: jest.fn(),
    issue: jest.fn(),
    confirm: jest.fn(),
    cancelReservation: jest.fn(),
    inspect: jest.fn(),
    applied: undefined,
  }
  const { controller, reviewer, replace } = await prepare(checkpoint)
  await controller.apply("one")
  expect(guarded).toHaveBeenCalledWith(reviewer.mock.calls[0][0], expect.any(Function))
  expect(replace).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(String),
    expect.any(Function),
    guarded.mock.results[0].value
  )
})
