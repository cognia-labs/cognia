/**
 * `/delegate` — promote the turn that is already running into a delegated task.
 *
 * The mint path for `kind: "delegation"`. It deliberately does NOT start
 * anything: it takes the run this conversation already has in flight and says
 * "this one is going to take a while, treat it as a commitment". That is the
 * manual form of the promotion rule — a turn earns a delegation when there is
 * evidence it is long, not because someone guessed up front — and it is why
 * `adoptIntoDelegation` exists rather than the delegation having to be minted
 * before the work begins.
 *
 * What the person gets by promoting: a milestone list instead of a scrolling
 * tool log, a card that survives a reload, `steer:` to redirect it, and
 * `/handoff` to give it to someone. What they give up: nothing — the run keeps
 * executing, unchanged, under the same session.
 *
 * Bilingual literals, like every other command reply (see `render.ts`).
 */

import type { NormalizedInboundEvent } from "@/types/connectors/event"
import type { ExecutionRun } from "@/types/execution/run"

export interface DelegateBindingCandidate {
  runId: string
  platformMessageId?: string
  sourceMessageId?: string
}

export interface DelegateCommandDeps {
  listBindings?: (conversationKey: string) => Promise<DelegateBindingCandidate[]>
  getRun?: (runId: string) => Promise<ExecutionRun | undefined>
  promote?: typeof import("@/lib/execution/delegation").promoteRunToDelegation
  accept?: typeof import("@/lib/execution/delegation").acceptDelegation
  adopt?: typeof import("@/lib/execution/delegation").adoptIntoDelegation
  loadSession?: (conversationKey: string) => Promise<unknown>
}

export interface DelegateCommandInput {
  event: NormalizedInboundEvent
  arg: string
  reply: (
    text: string,
    outcome: "applied" | "denied" | "unknown",
    extra?: Record<string, unknown>
  ) => Promise<void>
  deps?: DelegateCommandDeps
}

/** Statuses in which a run can still be promoted — a settled run cannot. */
const PROMOTABLE = new Set(["queued", "running", "waiting", "paused", "recovery_required"])

/** Kinds worth promoting. A plan or a goal already has its own long-form surface. */
const PROMOTABLE_KINDS = new Set(["agent-turn", "team", "workflow"])

const EXPLICIT_RUN_REF_RE = /^(?:\[run:([^\]]+)\]|run:(\S+))(?:\s+([\s\S]*))?$/i

async function defaultListBindings(conversationKey: string): Promise<DelegateBindingCandidate[]> {
  const { getDb } = await import("@/lib/db/schema")
  const rows = await getDb()
    .executionRunBindings.where("conversationKey")
    .equals(conversationKey)
    .toArray()
  return rows
    .filter((row) => row.status === "active" || row.status === "degraded")
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map((row) => ({
      runId: row.runId,
      ...(row.platformMessageId ? { platformMessageId: row.platformMessageId } : {}),
      ...(row.sourceMessageId ? { sourceMessageId: row.sourceMessageId } : {}),
    }))
}

export async function handleDelegateCommand(input: DelegateCommandInput): Promise<void> {
  const deps = input.deps ?? {}
  const listBindings = deps.listBindings ?? defaultListBindings
  const getRun =
    deps.getRun ??
    (async (runId: string) => (await import("@/lib/db/execution-runs")).getExecutionRun(runId))

  const trimmedArg = input.arg.trim()
  const refMatch = EXPLICIT_RUN_REF_RE.exec(trimmedArg)
  const explicitRunRef = (refMatch?.[1] ?? refMatch?.[2])?.trim()
  const titleOverride = (refMatch ? (refMatch[3] ?? "") : trimmedArg).trim()
  const replyMessageId = input.event.replyTo?.messageId?.trim()

  const bindings = await listBindings(input.event.conversationKey)
  const seenRunIds = new Set<string>()
  const boundEntries: Array<{ binding: DelegateBindingCandidate; run: ExecutionRun }> = []
  for (const binding of bindings) {
    if (seenRunIds.has(binding.runId)) continue
    seenRunIds.add(binding.runId)
    const run = await getRun(binding.runId)
    if (run) boundEntries.push({ binding, run })
  }

  let candidate: ExecutionRun | undefined
  let alreadyDelegated = false

  if (explicitRunRef || replyMessageId) {
    // D12-01: Honour explicit `run:<id>` / `[run:<id>]` or quoted card replyTo
    // so `/delegate` binds deterministically to the referenced run.
    const matched = explicitRunRef
      ? boundEntries.filter(
          ({ run }) => run.id === explicitRunRef || run.id.endsWith(`:${explicitRunRef}`)
        )
      : boundEntries.filter(
          ({ binding }) =>
            binding.platformMessageId === replyMessageId ||
            binding.sourceMessageId === replyMessageId
        )
    if (matched.length === 1) {
      const target = matched[0].run
      if (!PROMOTABLE.has(target.status)) {
        await input.reply(
          "所引用的任务已结束，无法转为委派 / The referenced run is no longer active and cannot be delegated",
          "unknown"
        )
        return
      }
      if (target.kind === "delegation" || target.parentRunId) {
        alreadyDelegated = true
      } else if (PROMOTABLE_KINDS.has(target.kind)) {
        candidate = target
      }
    } else if (explicitRunRef) {
      await input.reply(
        `未在此会话找到可委派的运行 ${explicitRunRef} / No active promotable run matching ${explicitRunRef} in this chat`,
        "unknown"
      )
      return
    }
  }

  if (!candidate && !alreadyDelegated) {
    const promotableCandidates: ExecutionRun[] = []
    let hasExistingDelegation = false
    for (const { run } of boundEntries) {
      if (!PROMOTABLE.has(run.status)) continue
      if (run.kind === "delegation") {
        hasExistingDelegation = true
        continue
      }
      if (!PROMOTABLE_KINDS.has(run.kind)) continue
      if (run.parentRunId) {
        hasExistingDelegation = true
        continue
      }
      promotableCandidates.push(run)
    }

    if (promotableCandidates.length > 1) {
      const hints = promotableCandidates
        .slice(0, 5)
        .map((run) => `• ${run.title} → /delegate run:${run.id}`)
        .join("\n")
      await input.reply(
        `此会话有多个正在运行的任务，请回复对应卡片或指定 run ID / Multiple runs are active — reply to a card or specify the run ID:\n${hints}`,
        "unknown",
        { reason: "ambiguous_candidate", candidateRunIds: promotableCandidates.map((r) => r.id) }
      )
      return
    }
    if (promotableCandidates.length === 1) {
      candidate = promotableCandidates[0]
    } else if (hasExistingDelegation) {
      alreadyDelegated = true
    }
  }

  if (alreadyDelegated) {
    await input.reply("这项工作已经是委派任务了 / That work is already a delegated task", "unknown")
    return
  }
  if (!candidate) {
    await input.reply(
      "此会话没有正在运行的任务可以委派 / Nothing is running in this chat to delegate",
      "unknown"
    )
    return
  }

  const [
    { acceptDelegation, adoptIntoDelegation, promoteRunToDelegation },
    { findSessionByConversationKey },
  ] = await Promise.all([
    import("@/lib/execution/delegation"),
    import("@/lib/connectors/session-bindings"),
  ])
  const loadSession = deps.loadSession ?? findSessionByConversationKey
  const session = (await loadSession(input.event.conversationKey)) as
    Parameters<typeof acceptDelegation>[0]["session"] | undefined

  const title = titleOverride || candidate.title
  const initiator = {
    platformIdentityId: input.event.sender.id,
    remoteUserId: input.event.sender.remoteUserId,
    displayName: input.event.sender.displayName,
  }
  if (deps.accept || deps.adopt) {
    const accept = deps.accept ?? acceptDelegation
    const adopt = deps.adopt ?? adoptIntoDelegation
    const { runId } = await accept({
      delegationId: candidate.id,
      title,
      ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
      ...(candidate.sessionId ? { sessionId: candidate.sessionId } : {}),
      initiator,
      ...(session ? { session } : {}),
    })
    await adopt(candidate.id, runId)
  } else {
    const promote = deps.promote ?? promoteRunToDelegation
    await promote({
      candidateRunId: candidate.id,
      title,
      ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
      ...(candidate.sessionId ? { sessionId: candidate.sessionId } : {}),
      initiator,
      ...(session ? { session } : {}),
    })
  }

  await input.reply(
    "已转为委派任务：会持续汇报，可回复「steer: …」调整、「/handoff」转交 / " +
      'Now a delegated task: it will report back — reply "steer: …" to redirect, "/handoff" to give it away',
    "applied"
  )
}
