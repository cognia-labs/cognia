// The connectors' workflow nodes (ADR-0250 §14 `workflowNodes`): send,
// draft, react to, delete and forward IM messages, and wait for a reply.
// Importing this file registers them; the workflow engine loads it through
// the connectors' manifest and never imports it itself.

import type { ModuleWorkflowNodesModule } from "@/lib/modules/manifest-types"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { guardWorkflowEgress, WorkflowPiiBlockedError } from "@/lib/workflow/runtime/egress-guard"
import {
  CONNECTOR_DELIVERY_DENIED_CODE,
  enqueueAuthorized as enqueueOutbound,
  forwardGoverned,
} from "@/lib/connectors/delivery-gateway"
import { createDraft } from "@/lib/db/connector-drafts"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"
import { assertPersonalSink } from "@/lib/execution/personal-sink"
import type { ParsedConversationKey } from "@cognia/plugin-contract/types/connectors/event"

type WorkflowOutboundRequest = Parameters<typeof enqueueOutbound>[0]["request"]

/** Where a workflow node's message goes: the request fields that address it. */
type WorkflowDeliveryAddress = Pick<
  WorkflowOutboundRequest,
  "conversationRef" | "deliveryTarget" | "threadId"
>

/**
 * Where a workflow node delivers in `conversationKey`.
 *
 * The target the host stored for the conversation wins: the one its inbound
 * messages keep fresh, or the bound session's. It is the adapter's own
 * reference, with whatever the platform needs beyond the chat id.
 *
 * A conversation this host has never seen falls back to the address-only
 * reference every key-derived send in core uses, `{ platform, adapterId,
 * channelId, threadTs? }`: the chat and topic exactly as the adapter wrote
 * them into the key. Adapters read it as their chat and topic (Slack, Lark
 * and Discord natively; Telegram and Matrix map it); never a guessed
 * platform-specific shape.
 *
 * The topic also travels as `request.threadId`, the contract field Telegram,
 * Slack, Discord and Matrix route a thread by, so a stored reference that
 * names only the chat still lands in the right topic.
 */
async function workflowDeliveryAddress(
  conversationKey: string,
  parsedKey: ParsedConversationKey,
  adapterId: string = parsedKey.adapterId
): Promise<WorkflowDeliveryAddress> {
  const [{ getConnectorConversationState }, { findSessionByConversationKey }] = await Promise.all([
    import("@/lib/db/connector-conversation-state"),
    import("@/lib/connectors/session-bindings"),
  ])
  const thread = parsedKey.threadId ? { threadId: parsedKey.threadId } : {}
  const owns = (target: { address: { conversationKey: string; adapterId: string } }) =>
    target.address.conversationKey === conversationKey && target.address.adapterId === adapterId
  const state = await getConnectorConversationState(conversationKey)
  if (state?.deliveryTarget && owns(state.deliveryTarget)) {
    return {
      conversationRef: state.deliveryTarget.conversationRef,
      deliveryTarget: state.deliveryTarget,
      ...thread,
    }
  }
  const binding = (await findSessionByConversationKey(conversationKey))?.platformBinding
  if (binding?.conversationKey === conversationKey && binding.adapterId === adapterId) {
    if (binding.deliveryTarget && owns(binding.deliveryTarget)) {
      return {
        conversationRef: binding.deliveryTarget.conversationRef,
        deliveryTarget: binding.deliveryTarget,
        ...thread,
      }
    }
    return { conversationRef: binding.conversationRef, ...thread }
  }
  return {
    conversationRef: {
      platform: parsedKey.platform,
      adapterId,
      channelId: parsedKey.remoteChatId,
      ...(parsedKey.threadId ? { threadTs: parsedKey.threadId } : {}),
    },
    ...thread,
  }
}

// ── action.connector.send ─────────────────────────────────────────────────
// Enqueue an outbound message via the existing `outboundQueue`. The queue
// runner (lib/connectors/outbound-runner.ts) picks rows up FIFO per
// conversation lane and handles retries / circuit breakers / rate limits.
registerNodeExecutor({
  kind: "action.connector.send",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      adapterId?: string
      conversationKey?: string
      content?: string
      cardJson?: string
      idempotencyKey?: string
      replyToMessageId?: string
      threadId?: string
      editTargetMessageId?: string
      waitForDelivery?: boolean
      waitTimeoutMs?: number
      piiGate?: "block" | "redact"
    }
    const adapterId = params.adapterId?.trim()
    const rawConversationKey = params.conversationKey?.trim()
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: "connector",
      requestedMode: params.piiGate,
      value: { content: params.content ?? "", cardJson: params.cardJson },
    })
    const content = guarded.value.content
    if (!adapterId) throw nonRetryable("action.connector.send requires 'adapterId'")
    if (!rawConversationKey) throw nonRetryable("action.connector.send requires 'conversationKey'")
    if (!content) throw nonRetryable("action.connector.send requires non-empty 'content'")
    // An explicit `threadId` param targets a thread inside the conversation
    // and extends the FIFO lane key; the address is then resolved for that
    // thread's own key (`workflowDeliveryAddress`).
    const { parseConversationKey, buildConversationKey } =
      await import("@cognia/plugin-contract/types/connectors/event")
    let parsedKey: ReturnType<typeof parseConversationKey>
    try {
      parsedKey = parseConversationKey(rawConversationKey)
    } catch (err) {
      throw nonRetryable(
        `action.connector.send: malformed conversationKey '${rawConversationKey}' — ` +
          (err instanceof Error ? err.message : String(err))
      )
    }
    if (parsedKey.adapterId !== adapterId || !parsedKey.remoteChatId) {
      throw nonRetryable(
        `action.connector.send: conversationKey '${rawConversationKey}' does not match adapter '${adapterId}'`
      )
    }
    const threadId = params.threadId?.trim() || parsedKey.threadId
    const conversationKey = threadId
      ? buildConversationKey(
          parsedKey.platform,
          parsedKey.adapterId,
          parsedKey.remoteChatId,
          threadId
        )
      : rawConversationKey
    const { chosenIdempotencyKey } = await import("@/lib/db/outbound-jobs")
    const chosenKey = params.idempotencyKey?.trim()
    const idempotencyKey = chosenKey
      ? chosenIdempotencyKey(chosenKey, conversationKey)
      : `${ctx.runId}:${ctx.stepKey ?? ctx.stepId}`
    const address = await workflowDeliveryAddress(
      conversationKey,
      { ...parsedKey, threadId },
      adapterId
    )
    const replyToMessageId = params.replyToMessageId?.trim() || undefined
    const editTargetMessageId = params.editTargetMessageId?.trim() || undefined

    // Anchor placement (ADR-0239 / A01): reply and edit endpoints on Lark (and
    // composite-id edits on Telegram/Slack/Discord/Matrix) address a message by
    // id independently of `conversationKey`. Verify every anchor belongs to the
    // authorized target conversation before queueing, or defer verification to
    // the outbound runner via `metadata.pendingPlacement` when unavailable now.
    const pendingPlacement: Array<{ use: "reply" | "edit"; messageId: string }> = []
    if (replyToMessageId || editTargetMessageId) {
      const { messagePointers, placeMessage } = await import("@/lib/connectors/message-placement")
      const pointers = messagePointers({
        replyTo: replyToMessageId ? { messageId: replyToMessageId } : undefined,
        editTargetMessageId,
      })
      for (const pointer of pointers) {
        const placement = await placeMessage(
          {
            ...pointer,
            adapterId,
            conversationKey,
            conversationRef: address.conversationRef,
          },
          {
            getAdapter: async (id) => {
              const { getBus } = await import("@/lib/connectors/bus")
              return getBus().getAdapter(id)
            },
          }
        )
        if (placement === "within") continue
        if (placement === "elsewhere") {
          throw nonRetryable(
            `action.connector.send: ${pointer.use} target '${pointer.messageId}' belongs to another conversation than '${conversationKey}'`
          )
        }
        if (placement === "unavailable") {
          pendingPlacement.push(pointer)
          continue
        }
        throw nonRetryable(
          `action.connector.send: cannot place ${pointer.use} target '${pointer.messageId}' in '${conversationKey}'`
        )
      }
    }
    // Optional A2UI interactive card: `cardJson` carries the surface
    // (`{components, dataModel, rootId, …}`); `content` doubles as the
    // plain-text mirror so capability-fallback platforms still get text.
    type Segments = Parameters<typeof enqueueOutbound>[0]["request"]["segments"]
    let segments: Segments = [{ type: "text", text: content }]
    const rawCardJson = guarded.value.cardJson?.trim()
    if (rawCardJson) {
      let surface: { components?: unknown; rootId?: unknown }
      try {
        surface = JSON.parse(rawCardJson) as { components?: unknown; rootId?: unknown }
      } catch (err) {
        throw nonRetryable(
          `action.connector.send: cardJson is not valid JSON — ${err instanceof Error ? err.message : String(err)}`
        )
      }
      if (
        typeof surface !== "object" ||
        surface === null ||
        typeof surface.components !== "object" ||
        surface.components === null ||
        typeof surface.rootId !== "string"
      ) {
        throw nonRetryable(
          "action.connector.send: cardJson must be an A2UI surface object with 'components' and 'rootId'"
        )
      }
      segments = [
        {
          type: "a2ui",
          surfaceId: `wf:${ctx.runId}:${ctx.stepKey ?? ctx.stepId}`,
          content: surface,
          plainTextMirror: content,
        },
      ] as unknown as Segments
    }
    // Nobody watches a workflow step. The run's own origin decides: its IM
    // trigger conversation, if it had one, takes the send; anything else is
    // held as a draft until a person grants the recipient (ADR-0239).
    const [{ getDb }, { workflowRunPlanOrigin }] = await Promise.all([
      import("@/lib/db/schema"),
      import("@/lib/policy/action-review/plan-context"),
    ])
    const run = await getDb().workflowRuns.get(ctx.runId)
    const delivered = await enqueueOutbound(
      {
        personalContext: { executionRunId: `execution:workflow:${ctx.runId}` },
        adapterId,
        conversationKey,
        request: {
          ...address,
          segments,
          replyTo: replyToMessageId ? { messageId: replyToMessageId } : undefined,
          // Edit-in-place: the outbound runner routes jobs carrying an
          // editTargetMessageId to `adapter.edit()` (falling back to send()
          // with an `edit_unsupported` audit on platforms without edit).
          ...(editTargetMessageId ? { editTargetMessageId } : {}),
          metadata: {
            idempotencyKey,
            ...(pendingPlacement.length > 0 ? { pendingPlacement } : {}),
          },
        },
        // Provenance per ADR-0009 v41 — the inbox UI uses this to render a
        // "from workflow" badge with click-to-jump on the conversation
        // timeline. `ctx.workflowId` carries the user-authored workflow id
        // (distinct from `ctx.runId` which is the per-execution token).
        source: "workflow",
        sourceWorkflow: {
          workflowId: ctx.workflowId,
          runId: ctx.runId,
          nodeId: ctx.stepId,
        },
        authorization: {
          kind: "unattended",
          ownerRef: `workflow:${ctx.workflowId}`,
          origin: workflowRunPlanOrigin({
            id: ctx.runId,
            ...(run?.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
          }),
        },
      },
      {
        // A cancel that comes before the queue write leaves nothing queued.
        signal: ctx.signal,
        executionContext: { executionRunId: `execution:workflow:${ctx.runId}` },
      }
    )
    if (delivered.kind === "drafted") {
      return {
        output: {
          draftId: delivered.draft.id,
          heldAsDraft: true,
          delivered: false,
          adapterId,
          conversationKey,
          idempotencyKey,
          ...(guarded.redacted ? { piiRedacted: true } : {}),
        },
      }
    }
    const job = delivered.job
    const baseOutput = {
      jobId: job.id,
      adapterId,
      conversationKey,
      idempotencyKey,
      ...(guarded.redacted ? { piiRedacted: true } : {}),
    }
    // Delivery feedback: optionally block until the job settles (or the
    // wait budget elapses) so downstream nodes can branch on the outcome.
    // `delivered` is the crisp boolean; `status` carries the raw job state
    // ("pending"/"sending"/"failed" when the budget ran out first).
    if (params.waitForDelivery === true) {
      const timeoutMs = Math.min(Math.max(params.waitTimeoutMs ?? 30_000, 100), 300_000)
      const { waitForOutboundTerminal } = await import("@/lib/db/outbound-jobs")
      const settled = (await waitForOutboundTerminal(job.id, timeoutMs)) ?? job
      return {
        output: {
          ...baseOutput,
          jobId: settled.id,
          adapterId: settled.adapterId,
          conversationKey: settled.conversationKey,
          idempotencyKey: settled.idempotencyKey,
          ...(settled.deliveredParts?.length ? { deliveredParts: settled.deliveredParts } : {}),
          delivered: settled.status === "sent",
          status: settled.status,
          ...(settled.platformMessageId ? { platformMessageId: settled.platformMessageId } : {}),
          ...(settled.lastErrorCode ? { errorCode: settled.lastErrorCode } : {}),
          ...(settled.lastError ? { errorMessage: settled.lastError } : {}),
        },
      }
    }
    return { output: baseOutput }
  },
})

// ── action.connector.draft ────────────────────────────────────────────────
// Stash the proposed reply in `connectorDrafts` for human approval in the
// Inbox UI. Distinct from connector.send — drafts never auto-send.
registerNodeExecutor({
  kind: "action.connector.draft",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      conversationKey?: string
      sessionId?: string
      content?: string
      sourceMessageId?: string
      ttlMs?: number
    }
    const rawConversationKey = params.conversationKey?.trim()
    const sessionId = params.sessionId?.trim()
    const content = params.content ?? ""
    if (!rawConversationKey) throw nonRetryable("action.connector.draft requires 'conversationKey'")
    if (!sessionId) throw nonRetryable("action.connector.draft requires 'sessionId'")
    if (!content) throw nonRetryable("action.connector.draft requires non-empty 'content'")
    const { parseConversationKey } = await import("@cognia/plugin-contract/types/connectors/event")
    let parsedKey: ReturnType<typeof parseConversationKey>
    try {
      parsedKey = parseConversationKey(rawConversationKey)
    } catch (err) {
      throw nonRetryable(
        `action.connector.draft: malformed conversationKey '${rawConversationKey}' — ` +
          (err instanceof Error ? err.message : String(err))
      )
    }
    if (!parsedKey.adapterId || !parsedKey.remoteChatId) {
      throw nonRetryable(
        `action.connector.draft: conversationKey '${rawConversationKey}' must name an adapter and target chat`
      )
    }
    const conversationKey = rawConversationKey
    // The delivery target is resolved from the conversation, independently of
    // whether `sessionId` is an ordinary unbound workflow chat. A session
    // bound to ANOTHER conversation is a wiring mistake, refused outright.
    const { getDb } = await import("@/lib/db/schema")
    const supplied = await getDb().sessions.get(sessionId)
    if (supplied?.platformBinding && supplied.platformBinding.conversationKey !== conversationKey) {
      throw nonRetryable(
        `action.connector.draft: session '${sessionId}' is bound to '${supplied.platformBinding.conversationKey}', not '${conversationKey}'`
      )
    }
    const address = await workflowDeliveryAddress(conversationKey, parsedKey)
    const expiresAt =
      typeof params.ttlMs === "number" && params.ttlMs > 0 ? Date.now() + params.ttlMs : undefined
    const segments = [{ type: "text" as const, text: content }]
    const idempotencyKey = `wf-draft:${ctx.runId}:${ctx.stepKey ?? ctx.stepId ?? "draft"}`
    await assertPersonalSink(
      { executionRunId: `execution:workflow:${ctx.runId}` },
      { kind: "host-local" },
      content,
      { kind: "connector-draft", conversationKey }
    )
    ctx.signal.throwIfAborted()
    const draft = await createDraft({
      personalExecutionRunId: `execution:workflow:${ctx.runId}`,
      conversationKey,
      sessionId,
      segments,
      sourceMessageId: params.sourceMessageId,
      expiresAt,
      outboundPreview: {
        ...address,
        segments,
        metadata: {
          idempotencyKey,
          ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
        },
      },
    })
    return { output: { draftId: draft.id, conversationKey, sessionId } }
  },
})

// ── action.connector.reaction ─────────────────────────────────────────────
// Add OR remove an emoji reaction on an existing platform message via the
// live adapter (bus.addReactionOutbound / removeReactionOutbound). Immediate
// op — no outbound queue. The add path surfaces the platform `reactionId` on
// the output so a later remove node can target exactly this reaction.
registerNodeExecutor({
  kind: "action.connector.reaction",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      adapterId?: string
      messageId?: string
      emoji?: string
      op?: "add" | "remove"
      reactionId?: string
    }
    const adapterId = params.adapterId?.trim()
    const messageId = params.messageId?.trim()
    const op = params.op ?? "add"
    if (!adapterId) throw nonRetryable("action.connector.reaction requires 'adapterId'")
    if (!messageId) throw nonRetryable("action.connector.reaction requires 'messageId'")
    const { getBus } = await import("@/lib/connectors/bus")
    if (op === "remove") {
      const reactionId = params.reactionId?.trim()
      if (!reactionId)
        throw nonRetryable("action.connector.reaction op='remove' requires 'reactionId'")
      ctx.signal.throwIfAborted()
      const result = await getBus().removeReactionOutbound(adapterId, messageId, reactionId)
      if (!result.ok) {
        const err = result.error
        if (err && (err.code === "adapter_not_found" || err.code === "unsupported")) {
          throw nonRetryable(`action.connector.reaction: ${err.code} — ${err.message}`)
        }
        throw new Error(err?.message ?? "reaction removal failed")
      }
      return { output: { adapterId, messageId, op, reactionId, reacted: false } }
    }
    const emoji = params.emoji?.trim()
    if (!emoji) throw nonRetryable("action.connector.reaction requires 'emoji'")
    ctx.signal.throwIfAborted()
    const result = await getBus().addReactionOutbound(adapterId, messageId, emoji)
    if (!result.ok) {
      const err = result.error
      // Unsupported platform / unknown adapter are configuration errors —
      // retrying can't fix them. Transient platform errors stay retryable.
      if (err && (err.code === "adapter_not_found" || err.code === "unsupported")) {
        throw nonRetryable(`action.connector.reaction: ${err.code} — ${err.message}`)
      }
      throw new Error(err?.message ?? "reaction failed")
    }
    return {
      output: {
        adapterId,
        messageId,
        op,
        emoji,
        reacted: true,
        ...(result.reactionId ? { reactionId: result.reactionId } : {}),
      },
    }
  },
})

// ── action.connector.delete ───────────────────────────────────────────────
// Recall / delete an already-sent platform message via the live adapter
// (bus.deleteOutbound). Immediate op — no outbound queue.
registerNodeExecutor({
  kind: "action.connector.delete",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { adapterId?: string; messageId?: string }
    const adapterId = params.adapterId?.trim()
    const messageId = params.messageId?.trim()
    if (!adapterId) throw nonRetryable("action.connector.delete requires 'adapterId'")
    if (!messageId) throw nonRetryable("action.connector.delete requires 'messageId'")
    const { getBus } = await import("@/lib/connectors/bus")
    ctx.signal.throwIfAborted()
    const result = await getBus().deleteOutbound(adapterId, messageId)
    if (!result.ok) {
      const err = result.error
      if (
        err &&
        (err.retryable === false || err.code === "adapter_not_found" || err.code === "unsupported")
      ) {
        throw nonRetryable(`action.connector.delete: ${err.code} — ${err.message}`)
      }
      throw new Error(err?.message ?? "delete failed")
    }
    return { output: { adapterId, messageId, deleted: true } }
  },
})

// ── action.connector.forward ──────────────────────────────────────────────
// Forward a single message, or merge-forward several as one combined card,
// to another conversation via the live adapter. Immediate op — no outbound
// queue — so the outbound policy plans it as a delivery that cannot wait
// (ADR-0239): a forward nothing authorized is refused, not drafted.
registerNodeExecutor({
  kind: "action.connector.forward",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      adapterId?: string
      messageId?: string
      messageIds?: string[]
      targetConversationKey?: string
      piiGate?: "block" | "redact"
    }
    const adapterId = params.adapterId?.trim()
    const target = params.targetConversationKey?.trim()
    const messageId = params.messageId?.trim()
    const messageIds = (params.messageIds ?? []).map((s) => s.trim()).filter(Boolean)
    if (!adapterId) throw nonRetryable("action.connector.forward requires 'adapterId'")
    if (!target) throw nonRetryable("action.connector.forward requires 'targetConversationKey'")
    if (!messageId && messageIds.length === 0) {
      throw nonRetryable("action.connector.forward requires 'messageId' or 'messageIds'")
    }
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: "connector",
      requestedMode: params.piiGate,
      value: {
        trigger: ctx.trigger.payload,
        upstream: ctx.upstream,
        messageId,
        messageIds,
        target,
      },
    })
    // Native forwarding references the original platform message by id. It
    // cannot replace that content with the redacted projection, so fail closed
    // instead of claiming redaction while the adapter sends the original.
    if (guarded.redacted) throw new WorkflowPiiBlockedError("connector")
    const [{ getDb }, { workflowRunPlanOrigin }] = await Promise.all([
      import("@/lib/db/schema"),
      import("@/lib/policy/action-review/plan-context"),
    ])
    const run = await getDb().workflowRuns.get(ctx.runId)
    const result = await forwardGoverned({
      signal: ctx.signal,
      personalContext: { executionRunId: `execution:workflow:${ctx.runId}` },
      adapterId,
      forward: {
        ...(messageId ? { messageId } : {}),
        ...(messageIds.length > 0 ? { messageIds } : {}),
        target,
      },
      source: "workflow",
      authorization: {
        kind: "unattended",
        ownerRef: `workflow:${ctx.workflowId}`,
        origin: workflowRunPlanOrigin({
          id: ctx.runId,
          ...(run?.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
        }),
      },
      auditFields: { workflowId: ctx.workflowId, runId: ctx.runId, nodeId: ctx.stepId },
    })
    if (!result.ok) {
      const err = result.error
      if (
        err &&
        (err.code === "adapter_not_found" ||
          err.code === "unsupported" ||
          err.code === CONNECTOR_DELIVERY_DENIED_CODE)
      ) {
        throw nonRetryable(`action.connector.forward: ${err.code} — ${err.message}`)
      }
      throw new Error(err?.message ?? "forward failed")
    }
    return {
      output: {
        adapterId,
        target,
        forwarded: true,
        ...(result.platformMessageId ? { platformMessageId: result.platformMessageId } : {}),
      },
    }
  },
})

// ── action.connector.waitReply ────────────────────────────────────────────
// Workflow-side feedback loop: block the run until a matching inbound
// message arrives in the conversation (bus.subscribeInbound), or the wait
// budget elapses. Timeout is NOT an error — the node resolves with
// `replied: false` so downstream branches can route on it. Not retryable:
// a retry would silently double the wait.
registerNodeExecutor({
  kind: "action.connector.waitReply",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx) => {
    const params = ctx.params as {
      conversationKey?: string
      senderIds?: string[]
      keywords?: string[]
      requireMention?: boolean
      timeoutMs?: number
    }
    const conversationKey = params.conversationKey?.trim()
    if (!conversationKey)
      throw nonRetryable("action.connector.waitReply requires 'conversationKey'")
    const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 120_000, 1_000), 3_600_000)
    const senderIds = (params.senderIds ?? []).map((s) => s.trim()).filter(Boolean)
    const keywords = (params.keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean)
    const makeAbortError = () => {
      const reason = ctx.signal?.reason
      if (reason instanceof Error) return reason
      const err = new Error(typeof reason === "string" ? reason : "Workflow waitReply aborted")
      err.name = "AbortError"
      return err
    }
    // L01: Fail fast before subscribing if the workflow run is already cancelled.
    if (ctx.signal?.aborted) {
      throw makeAbortError()
    }
    const { getBus } = await import("@/lib/connectors/bus")
    // Record when the wait started so historical backfills or stale
    // pre-wait redeliveries cannot advance a workflow waiting for a new reply.
    const waitStartedAt = Date.now()

    const reply = await new Promise<
      import("@cognia/plugin-contract/types/connectors/event").NormalizedInboundEvent | null
    >((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        ctx.signal?.removeEventListener("abort", onAbort)
        dispose()
      }
      const settle = (
        value:
          import("@cognia/plugin-contract/types/connectors/event").NormalizedInboundEvent | null
      ): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(makeAbortError())
      }
      const timer = setTimeout(() => settle(null), timeoutMs)
      const dispose = getBus().subscribeInbound((event) => {
        if (settled || ctx.signal?.aborted) return
        // Fresh messages only — edits/deletes/system events don't count as
        // a reply. `kind` is undefined on plain creates.
        if (event.kind !== undefined && event.kind !== "create") return
        // Never resolve waitReply from history recovery backfills or
        // messages created before the wait started (allowing 1s clock skew).
        if (event.channelData?.backfilled === true) return
        if (typeof event.timestamp === "number" && event.timestamp < waitStartedAt - 1_000) return
        // Match the conversation, tolerating a thread suffix on either side.
        if (
          event.conversationKey !== conversationKey &&
          !event.conversationKey.startsWith(`${conversationKey}:`)
        ) {
          return
        }
        if (
          senderIds.length > 0 &&
          !senderIds.includes(event.sender.remoteUserId) &&
          !senderIds.includes(event.sender.id)
        ) {
          return
        }
        if (params.requireMention === true && event.mentions?.selfMentioned !== true) return
        if (keywords.length > 0) {
          const text = (event.plainText ?? "").toLowerCase()
          if (!keywords.some((k) => text.includes(k))) return
        }
        settle(event)
      })
      ctx.signal?.addEventListener("abort", onAbort, { once: true })
      if (ctx.signal?.aborted) onAbort()
    })

    if (reply === null) {
      return { output: { replied: false, timedOut: true, conversationKey } }
    }
    return {
      output: {
        replied: true,
        timedOut: false,
        conversationKey: reply.conversationKey,
        messageId: reply.messageId,
        senderId: reply.sender.remoteUserId,
        text: reply.plainText ?? "",
      },
    }
  },
})

/** The kinds this file registers, checked by the engine's loader. */
export const workflowNodeKinds: ModuleWorkflowNodesModule["workflowNodeKinds"] = [
  "action.connector.send",
  "action.connector.draft",
  "action.connector.reaction",
  "action.connector.delete",
  "action.connector.forward",
  "action.connector.waitReply",
]
