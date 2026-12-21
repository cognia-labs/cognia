import type { WorkspaceCheckpoint } from "./workflow-checkpoint"
import { sha256Hex } from "@/lib/perf/digest"
import type {
  openRemoteWorkflowWorkspace,
  RemoteWorkflowWorkspace,
} from "@/lib/task-workspace/remote-workflow"
import { createRemoteWorkflowEditor } from "@/lib/plugin/api/workflow-author-api"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"
import { parseWorkflowImport } from "@/lib/workflow/editor/workflow-json"

type Scope = Pick<
  RemoteWorkflowWorkspace,
  "spaceId" | "runId" | "sessionId" | "workflowId" | "path" | "root" | "headOid"
>
type Lease = Pick<
  Awaited<ReturnType<typeof openRemoteWorkflowWorkspace>>,
  "proposalKey" | "snapshot" | "replace" | "recover"
>
export type WorkspaceReviewRequest = Readonly<
  Scope & {
    reviewId: string
    proposalId: string
    action: "apply" | "rollback"
    before: string
    after: string
    beforeSha256: string
    afterSha256: string
  }
>
/** Trusted local Host decision. Never put this function or the review on the model tool surface. */
export type WorkspaceReviewer = (
  review: WorkspaceReviewRequest
) => Promise<{ reviewId: string; approved: boolean }>

export function workspaceReview(
  lease: Lease,
  review: WorkspaceReviewer,
  scope: Scope,
  checkpoint: WorkspaceCheckpoint | undefined,
  canReview: () => boolean
) {
  const { runId, spaceId, root, headOid, sessionId, workflowId, path } = scope
  const key = lease.proposalKey
  const current = () => useProposalStore.getState().entries[key]?.open
  let applied: WorkspaceReviewRequest | undefined = checkpoint?.applied
  let pending = false
  type Attempt = {
    request: WorkspaceReviewRequest
    proposal: ReturnType<typeof current>
    confirmed?: { sha256: string; reconciled: boolean }
  }
  let uncertain: Attempt | undefined
  async function complete(attempt: Attempt, receipt: { sha256: string; reconciled: boolean }) {
    const { request, proposal } = attempt
    if (receipt.sha256 !== request.afterSha256) throw new Error("Unexpected remote write digest")
    if (checkpoint) attempt.confirmed = receipt
    await checkpoint?.confirm()
    uncertain = undefined
    if (request.action === "apply") {
      applied = request
      if (proposal && current() === proposal) useProposalStore.getState().markApplied(key)
    } else {
      applied = undefined
      const store = useProposalStore.getState()
      const entry = store.entries[key]
      if (entry?.lastApplied?.proposalId === request.proposalId) {
        if (!entry.open && !entry.lastDiscarded) store.clearProposalsFor(key)
        else
          useProposalStore.setState({
            entries: { ...store.entries, [key]: { ...entry, lastApplied: undefined } },
          })
      }
    }
    return {
      ...receipt,
      id: request.reviewId,
      proposalId: request.proposalId,
      action: request.action,
    }
  }
  async function decide(
    action: "apply" | "rollback",
    proposalId: string,
    before: string,
    after: string,
    unchanged: () => boolean
  ) {
    const request = Object.freeze({
      runId,
      spaceId,
      root,
      headOid,
      sessionId,
      workflowId,
      path,
      proposalId,
      action,
      reviewId: crypto.randomUUID(),
      before,
      after,
      beforeSha256: await sha256Hex(before),
      afterSha256: await sha256Hex(after),
    })
    if (!unchanged()) throw new Error("Remote proposal changed")
    const decision = await review(request)
    if (decision?.approved !== true || decision.reviewId !== request.reviewId || !unchanged())
      throw new Error("Remote review not approved")
    const attempt = { request, proposal: current() }
    try {
      await checkpoint?.prepare(request)
      const receipt = await lease.replace(
        before,
        after,
        () => {
          if (!unchanged()) return false
          checkpoint?.issue(request)
          uncertain = attempt
          return true
        },
        checkpoint?.guarded?.(request, () => {
          if (uncertain === attempt) uncertain = undefined
        })
      )
      return await complete(attempt, receipt)
    } catch (error) {
      await checkpoint?.cancelReservation()
      throw error
    }
  }
  return Object.freeze({
    get appliedId() {
      return applied?.reviewId
    },
    get unresolved() {
      return !!uncertain
    },
    // A retry after an inconclusive post-write read is strictly read-only.
    async recover() {
      const attempt = uncertain
      if (pending || !attempt) throw new Error("No unresolved remote write")
      pending = true
      try {
        if (attempt.confirmed) {
          if ((await lease.snapshot()) !== attempt.request.after)
            throw new Error("Remote recovery content changed")
          return await complete(attempt, { ...attempt.confirmed, reconciled: true })
        }
        return await complete(attempt, await lease.recover())
      } finally {
        pending = false
      }
    },
    async apply(proposalId: string) {
      const proposal = current()
      if (
        pending ||
        uncertain ||
        applied ||
        !proposal ||
        proposal.proposalId !== proposalId ||
        proposal.workflowId !== key ||
        !proposal.ops.length ||
        !proposal.baseRevision ||
        proposal.baseRevision === "legacy" ||
        !canReview()
      )
        throw new Error("No applicable Remote proposal")
      pending = true
      try {
        const draft = structuredClone(proposal)
        const unchanged = () =>
          current() === proposal &&
          JSON.stringify(current()) === JSON.stringify(draft) &&
          canReview()
        const before = await lease.snapshot()
        const editor = await createRemoteWorkflowEditor(workflowId, before)
        const result = editor.getState().applyProposalOps(draft.ops, draft.baseRevision)
        if (result.stale || result.firstError || result.applied !== draft.ops.length)
          throw new Error("Invalid or stale Remote proposal")
        const graph = editor.getState().toWorkflow()
        // Preserve the original envelope, including provider-specific metadata.
        const after =
          JSON.stringify({ ...JSON.parse(before), nodes: graph.nodes, edges: graph.edges }) +
          (before.endsWith("\n") ? "\n" : "")
        if (parseWorkflowImport(after).id !== workflowId)
          throw new Error("Invalid remote proposal target")
        return await decide("apply", proposalId, before, after, unchanged)
      } finally {
        pending = false
      }
    },
    async rollback(id: string) {
      const prior = applied
      if (pending || uncertain || !canReview() || !prior || prior.reviewId !== id)
        throw new Error("No matching Remote rollback")
      pending = true
      try {
        const before = await lease.snapshot()
        if (before !== prior.after) throw new Error("Remote rollback target changed")
        return await decide(
          "rollback",
          prior.proposalId,
          before,
          prior.before,
          () => applied === prior && canReview()
        )
      } finally {
        pending = false
      }
    },
  })
}
