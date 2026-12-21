import {
  workflowCommand,
  type WorkflowPort,
  type WorkflowTarget,
  type WorkflowView,
} from "@/lib/task-workspace/workflow-channel"
import {
  assertWorkflowChoice,
  selectWorkflowWorkspace,
  workflowChoices,
  workflowSelection,
  subscribeWorkflowChoices,
} from "@/lib/task-workspace/workflow-selection"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"
import { getSession } from "@/lib/db/sessions"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { recoveryChoices, registerWorkflowReviewer, workspaceLease } from "./workflow-catalog"
import type { WorkspaceReviewRequest } from "./workflow-review"
import { WorkspaceRecoveryError } from "./workflow-journal"
import { createWorkflowStream } from "./workflow-stream"

export interface WorkflowChannel extends WorkflowTarget {
  /** Only from the local shell's dedicated IPC pair, after authenticating the person. */
  port: WorkflowPort
  localAuthorization: typeof LOCAL_PERSON_RUN
  stopChat?: () => Promise<void>
  tools?: Awaited<ReturnType<typeof import("./workflow-chat").createWorkflowChat>>["tools"]
  chat: Parameters<typeof import("@/hooks/chat/agent-chat-send").runChatSend>[0]
}

export async function bindWorkflowChannel(input: WorkflowChannel, signal: AbortSignal) {
  signal.throwIfAborted()
  const { port, sessionId, squadId, chat } = input
  const target = { sessionId, squadId }
  const session = await getSession(sessionId)
  if (
    input.localAuthorization !== LOCAL_PERSON_RUN ||
    !session ||
    !sessionId ||
    session.hostBinding ||
    session.collaboration ||
    session.projectThread ||
    (session.squadId ?? undefined) !== squadId ||
    squadId === ""
  )
    throw new Error("Workflow channel not authorized")
  signal.throwIfAborted()
  const pins = recoveryChoices(sessionId, squadId)
  const pinValue =
    "workflowSelectionRequired" in session ? session.workflowSelectionRequired : undefined
  const provisional = typeof pinValue === "string" && pinValue.startsWith("pending:")
  const choices = workflowChoices()
    .filter((c) => pins.has(c.id) && (!provisional || "pending:" + pins.get(c.id) === pinValue))
    .map((c) => ({ ...c, propose: c.propose && !squadId }))
  let permission: WorkflowView["permission"]
  let detachTools: (() => void) | undefined
  let result: WorkflowView["result"]
  let review: WorkflowView["review"]
  let settle: ((allow: boolean) => void) | undefined
  let busy = false,
    closed = false,
    listening = false
  let restoring = true
  let failed = false
  let controlling = false
  let stream: ReturnType<typeof createWorkflowStream> | undefined
  let last: WorkflowView | undefined
  let stop = () => {}
  const detach = registerWorkflowReviewer(sessionId, async (request) => {
    if (closed || !busy || settle || squadId || request.sessionId !== sessionId)
      throw new Error("Review unavailable")
    return await ask(request)
  })
  function ask(request: WorkspaceReviewRequest) {
    const {
      action,
      reviewId,
      proposalId,
      path,
      workflowId,
      spaceId,
      runId,
      headOid,
      before,
      after,
      beforeSha256,
      afterSha256,
    } = request
    review = {
      action,
      reviewId,
      proposalId,
      path,
      workflowId,
      spaceId,
      runId,
      headOid,
      before,
      after,
      beforeSha256,
      afterSha256,
    }
    return new Promise<{ reviewId: string; approved: boolean }>((resolve) => {
      const timer = setTimeout(() => settle?.(false), 120000)
      settle = (approved) => {
        clearTimeout(timer)
        settle = undefined
        review = undefined
        if (!approved) result = "denied"
        resolve({ reviewId, approved: approved && !closed })
        publish()
      }
      publish()
    })
  }
  function send(frame: object) {
    if (!closed)
      try {
        port.send(frame)
      } catch {
        close()
      }
  }
  const unsubChoice = subscribeWorkflowChoices(() => {
    if (!busy || workflowSelection(sessionId)?.state === "unavailable") publish()
  })
  const unsubProposal = useProposalStore.subscribe((next, previous) => {
    const key = workspaceLease(sessionId)?.proposalKey
    if (key && !busy && next.entries[key] !== previous.entries[key]) publish()
  })
  function release() {
    stream?.close()
    detachTools?.()
    unsubChoice()
    unsubProposal()
    settle?.(false)
    detach()
  }
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    stop()
    if (!failed) release()
  }
  function publish() {
    if (!listening || closed || restoring) return
    const selected = workflowSelection(sessionId)
    const lease = workspaceLease(sessionId)
    let state: WorkflowView["state"] = selected?.state ?? "available"
    if (state === "ready") {
      try {
        if (!lease || !assertWorkflowChoice(target)) state = "unavailable"
      } catch {
        state = "unavailable"
      }
    }
    if (
      result === "invalid" ||
      result === "occupied" ||
      result === "conflict" ||
      result === "unconfirmed"
    )
      state = "unavailable"
    const reviewer = lease?.review
    const open = lease && useProposalStore.getState().entries[lease.proposalKey]?.open
    const next =
      !busy && reviewer && state === "ready"
        ? reviewer.unresolved
          ? "recover"
          : reviewer.appliedId
            ? "rollback"
            : open
              ? "apply"
              : undefined
        : undefined
    last = {
      ...target,
      kind: "state",
      ticket: crypto.randomUUID(),
      state,
      choices,
      selected: selected?.id,
      result,
      review: state === "ready" ? review : undefined,
      permission: state === "ready" ? permission : undefined,
      next,
    }
    send(last)
    if (state === "unavailable") close()
    if (!closed && state === "ready" && lease && !stream) {
      detachTools = input.tools?.attach(target, (prompt) => {
        if (!closed) {
          permission = prompt
          publish()
        }
      })
      stream = createWorkflowStream({
        ...target,
        store: chat.store,
        leaseKey: lease.proposalKey,
        send,
      })
      if (closed) stream.close()
    }
  }
  async function open(id: string) {
    if (!choices.some((c) => c.id === id)) throw new Error("Unavailable workspace")
    await selectWorkflowWorkspace(id, target)
    const recovery = workspaceLease(sessionId)?.recovery
    if (recovery)
      result =
        recovery.action === "rollback"
          ? "rolledBack"
          : recovery.action === "apply"
            ? "applied"
            : "restored"
  }
  async function handle(raw: unknown) {
    const frame = workflowCommand.safeParse(raw)
    if (!frame.success || closed) return
    const m = frame.data
    if (m.sessionId !== sessionId || m.squadId !== squadId) return
    if (failed) {
      if (m.kind === "listen") {
        send({
          ...target,
          kind: "state",
          ticket: crypto.randomUUID(),
          state: "unavailable",
          choices: [],
          result,
        })
        close()
      }
      return
    }
    if (m.kind === "listen") {
      listening = true
      if (last) send(last)
      else publish()
      return
    }
    if (!last || last.ticket !== m.ticket) {
      if ("requestId" in m)
        send({
          ...target,
          kind: "accepted",
          requestId: m.requestId,
          accepted: false,
          reason: "stale_ticket",
        })
      return
    }
    if (m.kind === "control" || m.kind === "stop-chat") {
      const reply = (accepted: boolean, reason?: string) =>
        send({
          ...target,
          kind: "accepted",
          requestId: m.requestId,
          accepted,
          ...(reason ? { reason } : {}),
        })
      if (controlling || !stream || last.state !== "ready") return reply(false)
      controlling = true
      try {
        if (!assertWorkflowChoice(target)) return reply(false)
        if (m.kind === "control") {
          if (!squadId) return reply(false, "not_controllable")
          const outcome = await stream.control(m.runId, m.action)
          return reply(outcome.accepted, outcome.reason)
        }
        if (squadId || !input.stopChat || m.turnId !== stream.turnId) return reply(false)
        await input.stopChat()
        return reply(true)
      } catch {
        return reply(false)
      } finally {
        controlling = false
      }
    }
    if (m.kind === "permit") {
      if (last.state === "ready" && permission?.id === m.id) input.tools?.permit(m.id, m.approved)
      return
    }
    if (m.kind === "decision") {
      if (review?.reviewId === m.reviewId) settle?.(m.approved)
      return
    }
    if (busy || permission) {
      if (m.kind === "turn")
        send({ ...target, kind: "accepted", requestId: m.requestId, accepted: false })
      return
    }
    busy = true
    result = undefined
    let accepted = false
    try {
      if (m.kind === "select") {
        if (last.state !== "available") throw new Error("Already selected")
        await open(m.id)
      } else {
        if (last.state !== "ready" || !assertWorkflowChoice(target)) throw new Error("Not ready")
        if (m.kind === "turn") {
          const { runChatSend } = await import("@/hooks/chat/agent-chat-send")
          if (closed || !assertWorkflowChoice(target)) return
          accepted = await runChatSend(chat, m.text, undefined, {
            sessionId,
            localAuthorization: LOCAL_PERSON_RUN,
          })
        } else {
          const lease = workspaceLease(sessionId)
          const reviewer = lease?.review
          if (!lease || !reviewer || squadId || last.next !== m.action)
            throw new Error("Review unavailable")
          const proposal = useProposalStore.getState().entries[lease.proposalKey]?.open
          const receipt =
            m.action === "recover"
              ? await reviewer.recover()
              : m.action === "apply" && proposal
                ? await reviewer.apply(proposal.proposalId)
                : m.action === "rollback" && reviewer.appliedId
                  ? await reviewer.rollback(reviewer.appliedId)
                  : undefined
          if (!receipt) throw new Error("Missing review")
          result = receipt.action === "apply" ? "applied" : "rolledBack"
        }
      }
    } catch (error) {
      result = result ?? (error instanceof WorkspaceRecoveryError ? error.reason : "failed")
    } finally {
      busy = false
      // The ACK can trigger the next control immediately on the paired peer.
      // Deliver the rotated state ticket first so that control is current.
      publish()
      if (m.kind === "turn") send({ ...target, kind: "accepted", requestId: m.requestId, accepted })
    }
  }
  signal.addEventListener("abort", close, { once: true })
  try {
    stop = port.listen((frame) => {
      void handle(frame).catch(close)
    }, close)
    send({ ...target, kind: "hello" })
    if (provisional) {
      if (choices.length !== 1) throw new WorkspaceRecoveryError("invalid")
    } else if ("workflowSelectionRequired" in session) {
      const found = [...pins].find(([, pin]) => pin === session.workflowSelectionRequired)
      if (!found) throw new WorkspaceRecoveryError("invalid")
      await open(found[0])
    }
    signal.throwIfAborted()
    if (closed) throw new Error("Channel closed")
    restoring = false
    publish()
    return close
  } catch (error) {
    result = error instanceof WorkspaceRecoveryError ? error.reason : "invalid"
    restoring = false
    if (listening) publish()
    else if (!closed) {
      // A cold renderer may subscribe late. Keep only the terminal reply until
      // the paired peer listens, disconnects, or the runtime is disposed.
      failed = true
      release()
    }
    throw error
  }
}
