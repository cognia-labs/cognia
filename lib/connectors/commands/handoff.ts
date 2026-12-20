/**
 * `/handoff` — park the open delegation on a person, and hand it back.
 *
 * The reachable half of `lib/execution/delegation-handoff.ts`. It lives beside
 * `goal.ts` and `schedule.ts` rather than inside `dispatch.ts` for the same
 * reason those do: a subcommand grammar plus a durable side effect is more
 * than a `case` should carry.
 *
 * Scoped to the conversation's own open delegation, found through the run
 * BINDING. That is deliberate: the binding is what makes a run belong to this
 * thread, and it is the same lookup `callback-authorization` uses — so
 * `/handoff` can never reach a run the caller could not already control from
 * here.
 *
 * Bilingual literals, like every other command reply: the bus runs headless in
 * the webview with no next-intl context (see `render.ts`).
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

export interface ResolvedHandoffAssignee {
  id: string
  label: string
}

export interface HandoffCommandDeps {
  listBindings?: (conversationKey: string) => Promise<Array<{ runId: string; adapterId: string }>>
  getRun?: (runId: string) => Promise<ExecutionRun | undefined>
  listPendingInterrupts?: (
    runId: string
  ) => Promise<Array<{ id: string; type: string; createdAt: number }>>
  handOff?: typeof import("@/lib/execution/delegation-handoff").handOffDelegationToHuman
  execute?: typeof import("@/lib/execution/run-control").executeRunControlCommand
  resolveAssignee?: (
    query: string,
    event: NormalizedInboundEvent
  ) => Promise<
    | { ok: true; assignee: ResolvedHandoffAssignee }
    | { ok: false; reason: "not_found" | "ambiguous"; candidates?: ResolvedHandoffAssignee[] }
  >
  operatorIds?: readonly string[]
}

export interface HandoffCommandInput {
  event: NormalizedInboundEvent
  arg: string
  reply: (
    text: string,
    outcome: "applied" | "denied" | "unknown",
    extra?: Record<string, unknown>
  ) => Promise<void>
  deps?: HandoffCommandDeps
}

const OPEN = new Set(["queued", "running", "waiting", "paused", "recovery_required"])

async function defaultListBindings(conversationKey: string) {
  const { getDb } = await import("@/lib/db/schema")
  const rows = await getDb()
    .executionRunBindings.where("conversationKey")
    .equals(conversationKey)
    .toArray()
  return rows
    .filter((row) => row.status === "active" || row.status === "degraded")
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map((row) => ({ runId: row.runId, adapterId: row.adapterId }))
}

async function defaultListPendingInterrupts(runId: string) {
  const { getDb } = await import("@/lib/db/schema")
  return getDb().executionRunInterrupts.where("[runId+status]").equals([runId, "pending"]).toArray()
}

/** The newest open delegation this thread can see, if any. */
async function findOpenDelegation(
  conversationKey: string,
  deps: HandoffCommandDeps
): Promise<ExecutionRun | undefined> {
  const listBindings = deps.listBindings ?? defaultListBindings
  const getRun =
    deps.getRun ??
    (async (runId: string) => (await import("@/lib/db/execution-runs")).getExecutionRun(runId))
  for (const binding of await listBindings(conversationKey)) {
    const run = await getRun(binding.runId)
    if (run?.kind === "delegation" && OPEN.has(run.status)) return run
  }
  return undefined
}

export async function handleHandoffCommand(input: HandoffCommandInput): Promise<void> {
  const deps = input.deps ?? {}
  const arg = input.arg.trim()
  const run = await findOpenDelegation(input.event.conversationKey, deps)
  if (!run) {
    await input.reply(
      "此会话没有进行中的委派任务 / No delegated task is running in this chat",
      "unknown"
    )
    return
  }

  const listPending = deps.listPendingInterrupts ?? defaultListPendingInterrupts
  const pending = await listPending(run.id)
  const handoff = pending.find((interrupt) => interrupt.type === "human_handoff")

  const [head, ...rest] = arg.split(/\s+/)
  const isReturn = head?.toLowerCase() === "back" || head === "交还"

  if (isReturn) {
    if (!handoff) {
      await input.reply("该任务没有交给任何人 / That task is not handed off", "unknown")
      return
    }
    const execute =
      deps.execute ??
      (async (
        ...args: Parameters<typeof import("@/lib/execution/run-control").executeRunControlCommand>
      ) => (await import("@/lib/execution/run-control")).executeRunControlCommand(...args))
    const note = rest.join(" ").trim()
    const result = await execute(
      {
        runId: run.id,
        action: "resume",
        idempotencyKey: `handoff-back:${input.event.messageId}`,
        expectedRevision: run.currentRevision,
        actor: {
          platformIdentityId: input.event.sender.id,
          remoteUserId: input.event.sender.remoteUserId,
          displayName: input.event.sender.displayName,
        },
        interruptId: handoff.id,
        ...(note ? { steerMessage: note } : {}),
      },
      { operatorIds: [...(deps.operatorIds ?? [])] }
    )
    await input.reply(
      result.accepted
        ? "已交还，任务继续 / Handed back, the task continues"
        : "交还未被接受 / The handback was not accepted",
      result.accepted ? "applied" : "denied",
      result.accepted ? undefined : { reason: result.reason }
    )
    return
  }

  if (handoff) {
    await input.reply("该任务已经交给别人了 / That task is already handed off", "unknown")
    return
  }

  // Bind the assignee to a verified platform user identity.
  // Empty arg means self-handoff (sender is already verified on the event);
  // naming another person must resolve to an unambiguous verified identity
  // (from mentions, persisted platformIdentities, or adapter contact lookup)
  // rather than storing arbitrary unverified free text.
  let resolvedAssignee: ResolvedHandoffAssignee
  if (!arg) {
    const selfId = input.event.sender.remoteUserId
    if (!selfId) {
      await input.reply(
        "无法识别当前用户身份，无法接管 / Cannot identify your user account for handoff",
        "denied",
        { reason: "assignee_not_resolved" }
      )
      return
    }
    resolvedAssignee = {
      id: selfId,
      label: input.event.sender.displayName || selfId,
    }
  } else {
    const resolveAssignee = deps.resolveAssignee ?? defaultResolveHandoffAssignee
    const resolution = await resolveAssignee(arg, input.event)
    if (!resolution.ok) {
      const msg =
        resolution.reason === "ambiguous"
          ? `匹配到多位用户，请 @提及或使用准确用户 ID / Multiple contacts matched "${arg}" — @mention the person or pass an exact user ID`
          : `无法识别接手人「${arg}」，请 @提及对方或使用已绑定用户 ID / Could not resolve assignee "${arg}" — @mention the person or pass a bound user ID`
      await input.reply(msg, "denied", {
        reason: resolution.reason === "ambiguous" ? "ambiguous_assignee" : "assignee_not_resolved",
      })
      return
    }
    resolvedAssignee = resolution.assignee
  }

  const label = resolvedAssignee.label
  const handOff =
    deps.handOff ??
    (async (
      ...args: Parameters<
        typeof import("@/lib/execution/delegation-handoff").handOffDelegationToHuman
      >
    ) => (await import("@/lib/execution/delegation-handoff")).handOffDelegationToHuman(...args))
  const outcome = await handOff({
    runId: run.id,
    assignee: {
      kind: "human",
      id: resolvedAssignee.id,
      label,
    },
    actor: {
      platformIdentityId: input.event.sender.id,
      remoteUserId: input.event.sender.remoteUserId,
      displayName: input.event.sender.displayName,
    },
    deliverBrief: await defaultBriefDeliverer(input.event.conversationKey),
  })

  await input.reply(
    outcome.handedOff
      ? `已交给 ${label} / Handed to ${label}。回复「/handoff back」交还 / reply "/handoff back" to take it back`
      : outcome.reason === "child_stop_failed"
        ? "子任务尚未停止，无法完成人工接管，请先停止子任务后重试 / Could not stop active child tasks yet — handoff was held so execution does not continue unattended"
        : "无法交接该任务 / That task cannot be handed off",
    outcome.handedOff ? "applied" : outcome.reason === "child_stop_failed" ? "denied" : "unknown",
    outcome.handedOff
      ? undefined
      : {
          reason: outcome.reason,
          ...(outcome.blockedChildIds?.length ? { blockedChildIds: outcome.blockedChildIds } : {}),
        }
  )
}

async function defaultResolveHandoffAssignee(
  rawQuery: string,
  event: NormalizedInboundEvent
): Promise<
  | { ok: true; assignee: ResolvedHandoffAssignee }
  | { ok: false; reason: "not_found" | "ambiguous"; candidates?: ResolvedHandoffAssignee[] }
> {
  const query = rawQuery.replace(/^@+/, "").trim()
  if (!query) return { ok: false, reason: "not_found" }
  const lower = query.toLowerCase()

  // 1. Explicit mentions on the inbound message (platform remoteUserIds, excluding the bot itself).
  const mentionedUserIds = (event.mentions?.users ?? []).filter(
    (uid) => typeof uid === "string" && uid.length > 0 && uid !== event.selfId
  )
  if (mentionedUserIds.length > 0) {
    const exact = mentionedUserIds.filter((uid) => uid === query)
    const picks = exact.length > 0 ? exact : mentionedUserIds.length === 1 ? mentionedUserIds : []
    if (picks.length === 1) {
      const pickedId = picks[0]
      let label = query || pickedId
      try {
        const { getDb } = await import("@/lib/db/schema")
        const row = await getDb()
          .platformIdentities.where("platform")
          .equals(event.platform)
          .filter(
            (r) => r.remoteUserId === pickedId && (!r.adapterId || r.adapterId === event.adapterId)
          )
          .first()
        if (row?.displayName) label = row.displayName
      } catch {
        /* use query/id label when DB is unavailable */
      }
      return {
        ok: true,
        assignee: {
          id: pickedId,
          label,
        },
      }
    }
    if (picks.length > 1) {
      return {
        ok: false,
        reason: "ambiguous",
        candidates: picks.map((uid) => ({ id: uid, label: uid })),
      }
    }
  }

  // 2. Persisted platform identities scoped to this platform + adapter.
  try {
    const { getDb } = await import("@/lib/db/schema")
    const rows = await getDb()
      .platformIdentities.where("platform")
      .equals(event.platform)
      .filter((row) => !row.adapterId || row.adapterId === event.adapterId)
      .toArray()
    const matched = rows.filter(
      (row) => row.remoteUserId === query || row.displayName?.trim().toLowerCase() === lower
    )
    const uniqueByRemote = new Map<string, ResolvedHandoffAssignee>()
    for (const row of matched) {
      if (!row.remoteUserId) continue
      uniqueByRemote.set(row.remoteUserId, {
        id: row.remoteUserId,
        label: row.displayName || row.remoteUserId,
      })
    }
    if (uniqueByRemote.size === 1) {
      return { ok: true, assignee: [...uniqueByRemote.values()][0] }
    }
    if (uniqueByRemote.size > 1) {
      return { ok: false, reason: "ambiguous", candidates: [...uniqueByRemote.values()] }
    }
  } catch {
    /* ignore DB lookup errors and try adapter contact lookup */
  }

  // 3. Adapter contact lookup (when the connected adapter supports it).
  try {
    const { getBus } = await import("@/lib/connectors/bus")
    const adapter = getBus().getAdapter(event.adapterId) as
      | {
          resolveContacts?: (input: {
            query: string
          }) => Promise<
            Array<{ remoteUserId?: string; id?: string; displayName?: string; name?: string }>
          >
        }
      | undefined
    if (adapter?.resolveContacts) {
      const contacts = await adapter.resolveContacts({ query })
      const unique = new Map<string, ResolvedHandoffAssignee>()
      for (const contact of contacts ?? []) {
        const id = contact.remoteUserId ?? contact.id
        if (!id) continue
        unique.set(id, { id, label: contact.displayName ?? contact.name ?? id })
      }
      if (unique.size === 1) {
        return { ok: true, assignee: [...unique.values()][0] }
      }
      if (unique.size > 1) {
        return { ok: false, reason: "ambiguous", candidates: [...unique.values()] }
      }
    }
  } catch {
    /* fail closed when contact lookup is unavailable */
  }

  return { ok: false, reason: "not_found" }
}

/**
 * Deliver the brief into the same thread the run reports to.
 *
 * IM rendering, so the brief drops `blockedOn.error` — that field is the last
 * failure message and can carry a stack, which is exactly why the stopped-run
 * note every platform receives does not print it either.
 */
async function defaultBriefDeliverer(commandConversationKey: string) {
  const [{ renderHandoffBrief }, { enqueueGoverned }, { getDb }] = await Promise.all([
    import("@/lib/execution/delegation-handoff"),
    import("@/lib/connectors/delivery-gateway"),
    import("@/lib/db/schema"),
  ])
  return async (input: {
    conversationKey: string
    adapterId: string
    brief: import("@/lib/execution/delegation-handoff").DelegationHandoffBrief
    idempotencyKey: string
  }): Promise<void> => {
    const binding = (
      await getDb()
        .executionRunBindings.where("conversationKey")
        .equals(input.conversationKey)
        .toArray()
    ).find((row) => row.runId === input.brief.runId)
    const conversationRef = binding?.deliveryTarget?.conversationRef
    if (!conversationRef) return
    await enqueueGoverned({
      personalContext: { executionRunId: input.brief.runId },
      adapterId: input.adapterId,
      conversationKey: input.conversationKey,
      request: {
        conversationRef,
        ...(binding?.deliveryTarget ? { deliveryTarget: binding.deliveryTarget } : {}),
        segments: [
          {
            type: "text",
            text: renderHandoffBrief(input.brief, {
              imSafe: true,
              zh: binding?.locale?.toLowerCase().startsWith("zh") === true,
            }),
          },
        ],
        metadata: { idempotencyKey: input.idempotencyKey },
      },
      source: "ai-run",
      // The brief answers the `/handoff` command, in the chat it came from.
      authorization: { kind: "system-notice", inboundConversationKey: commandConversationKey },
    })
  }
}
