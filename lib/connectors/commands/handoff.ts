/**
 * `/handoff` — park the open delegation on a person, and hand it back.
 *
 * The reachable half of `lib/execution/delegation-handoff.ts`. It lives beside
 * `goal.ts` and `schedule.ts` rather than inside `dispatch.ts` for the same
 * reason those do: a subcommand grammar plus a durable side effect is more
 * than a `case` should carry.
 *
 * Scoped to the conversation's own delegations, found through the run
 * BINDING: the binding is what makes a run belong to this thread, and it is the
 * same lookup `callback-authorization` uses, so `/handoff` can never reach a
 * run the caller could not already control from here. Of those, a quoted card
 * or `run:<id>` names the one that is meant. Without either, the only one it
 * can be is taken, and with several the person is asked.
 *
 * Bilingual literals, like every other command reply: the bus runs headless in
 * the webview with no next-intl context (see `render.ts`).
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { isTerminalRunStatus, type ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { readRunAncestors } from "@/lib/execution/run-tree"

import {
  cachedRunReader,
  defaultGetRun,
  listAllBindings,
  loadBoundRuns,
  matchesRunRef,
  mayActOnRun,
  runChoiceLines,
  runsOfCard,
  runsOfMessage,
  splitRunReference,
  uniqueRuns,
  type BoundRunBinding,
  type GetRun,
} from "./bound-runs"

export interface ResolvedHandoffAssignee {
  id: string
  label: string
}

export interface HandoffCommandDeps {
  listBindings?: (conversationKey: string) => Promise<BoundRunBinding[]>
  getRun?: (runId: string) => Promise<ExecutionRun | undefined>
  listPendingInterrupts?: (
    runId: string
  ) => Promise<Array<{ id: string; type: string; subject?: Record<string, unknown> }>>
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

async function defaultListPendingInterrupts(runId: string) {
  const { getDb } = await import("@/lib/db/schema")
  return getDb().executionRunInterrupts.where("[runId+status]").equals([runId, "pending"]).toArray()
}

/** The delegation a run is part of, itself included. */
async function delegationOf(run: ExecutionRun, getRun: GetRun): Promise<ExecutionRun | undefined> {
  if (run.kind === "delegation") return run
  const ancestors = await readRunAncestors(run.id, { getRun, listChildren: async () => [] })
  return ancestors.find((ancestor) => ancestor.kind === "delegation")
}

interface DelegationChoice {
  run: ExecutionRun
  /** The person it is with now, when it is with one. */
  handoff?: { id: string; heldBySender: boolean }
}

/**
 * The delegation the command is about, or `undefined` after saying why there
 * is none. A reference that names a delegation is never swapped for another
 * one, and a guess between several is never made.
 */
async function chooseDelegation(
  input: HandoffCommandInput,
  runRef: string | undefined,
  isReturn: boolean
): Promise<DelegationChoice | undefined> {
  const { event, reply } = input
  const deps = input.deps ?? {}
  const operatorIds = deps.operatorIds ?? []
  const getRun = cachedRunReader(deps.getRun ?? defaultGetRun)
  const listPending = deps.listPendingInterrupts ?? defaultListPendingInterrupts
  const bound = await loadBoundRuns(
    await (deps.listBindings ?? listAllBindings)(event.conversationKey),
    getRun
  )
  const command = (run: ExecutionRun) => `/handoff run:${run.id}${isReturn ? " back" : ""}`
  const delegationsOf = async (runs: readonly ExecutionRun[]) =>
    uniqueRuns(
      (await Promise.all(runs.map((run) => delegationOf(run, getRun)))).filter(
        (run): run is ExecutionRun => run !== undefined
      )
    )
  const choice = async (run: ExecutionRun): Promise<DelegationChoice> => {
    const handoff = (await listPending(run.id)).find((row) => row.type === "human_handoff")
    return {
      run,
      ...(handoff
        ? {
            handoff: {
              id: handoff.id,
              heldBySender: handoff.subject?.assigneeId === event.sender.remoteUserId,
            },
          }
        : {}),
    }
  }
  const mayChoose = ({ run, handoff }: DelegationChoice) =>
    mayActOnRun(run, event.sender, operatorIds) || (isReturn && handoff?.heldBySender === true)

  const boundRuns = uniqueRuns(bound.map(({ run }) => run))
  const isOpen = (run: ExecutionRun) => !isTerminalRunStatus(run.status)
  const quoted = event.replyTo?.messageId?.trim()
  let named: ExecutionRun[] = []
  if (runRef) {
    named = boundRuns.filter((run) => matchesRunRef(run, runRef))
  } else if (quoted) {
    named = runsOfCard(bound, quoted)
    if (named.length === 0) {
      // On several platforms every message of a thread quotes its first one.
      // That message points at the work it asked for, and says nothing any
      // more once that work has ended.
      const asked = runsOfMessage(bound, quoted)
      if ((await delegationsOf(asked)).some(isOpen)) named = asked
    }
  }
  if (runRef && named.length === 0) {
    await reply(
      `未在此会话找到任务 ${runRef} / No task matching ${runRef} in this chat`,
      "unknown",
      { reason: "run_not_found" }
    )
    return undefined
  }
  const candidates = await delegationsOf(named.length > 0 ? named : boundRuns)
  const open = candidates.filter(isOpen)
  if (named.length > 0 && open.length === 0) {
    await reply(
      candidates.length > 0
        ? "所引用的委派任务已经结束 / The delegated task you referred to has ended"
        : "所引用的任务不是委派任务，请先用 /delegate 转为委派 / That is not a delegated task — turn it into one with /delegate first",
      "unknown",
      { reason: candidates.length > 0 ? "delegation_ended" : "not_a_delegation" }
    )
    return undefined
  }
  if (open.length === 0) {
    await reply("此会话没有进行中的委派任务 / No delegated task is running in this chat", "unknown")
    return undefined
  }

  const choices = await Promise.all(open.map(choice))
  const fitting = choices.filter((entry) => (entry.handoff !== undefined) === isReturn)
  if (fitting.length === 0) {
    await reply(
      isReturn
        ? "该任务没有交给任何人 / That task is not handed off"
        : "该任务已经交给别人了 / That task is already handed off",
      "unknown"
    )
    return undefined
  }
  const allowed = fitting.filter(mayChoose)
  if (allowed.length === 0) {
    await reply(
      isReturn
        ? "只有接手人、任务发起人或管理员可以交还 / Only the person holding it, its initiator or an operator can hand it back"
        : "只有该任务的发起人或管理员可以转交 / Only the task's initiator or an operator can hand it over",
      "denied",
      { reason: "forbidden" }
    )
    return undefined
  }
  // Handing back what one holds oneself is the plain reading of `back`.
  const own = isReturn ? allowed.filter((entry) => entry.handoff?.heldBySender) : []
  const picked = own.length === 1 ? own : allowed
  if (picked.length === 1) return picked[0]
  const runs = picked.map(({ run }) => run)
  await reply(
    `有多项委派任务，请回复对应卡片或指定任务 / Several delegated tasks fit — reply to a card or name one:\n${runChoiceLines(runs, command)}`,
    "unknown",
    { reason: "ambiguous_candidate", candidateRunIds: runs.map((run) => run.id) }
  )
  return undefined
}

export async function handleHandoffCommand(input: HandoffCommandInput): Promise<void> {
  const deps = input.deps ?? {}
  // `run:<id>` may stand before the verb or after it.
  const leading = splitRunReference(input.arg)
  const [head, ...tail] = leading.rest.split(/\s+/)
  const isReturn = head?.toLowerCase() === "back" || head === "交还"

  const trailing = isReturn ? splitRunReference(tail.join(" ")) : { rest: leading.rest }
  const chosen = await chooseDelegation(input, leading.runRef ?? trailing.runRef, isReturn)
  if (!chosen) return
  const { run, handoff } = chosen
  const arg = trailing.rest

  if (isReturn) {
    const execute =
      deps.execute ??
      (async (
        ...args: Parameters<typeof import("@/lib/execution/run-control").executeRunControlCommand>
      ) => (await import("@/lib/execution/run-control")).executeRunControlCommand(...args))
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
        ...(handoff ? { interruptId: handoff.id } : {}),
        ...(arg ? { steerMessage: arg } : {}),
      },
      { operatorIds: [...(deps.operatorIds ?? [])] }
    )
    if (!result.accepted) {
      await input.reply("交还未被接受 / The handback was not accepted", "denied", {
        reason: result.reason,
      })
      return
    }
    const halted = result.haltedRunIds ?? []
    await input.reply(
      halted.length === 0
        ? "已交还，任务继续 / Handed back, the task continues"
        : `已交还，但有 ${halted.length} 个子任务没有继续，请在任务卡片上恢复或重试 / Handed back, but ${halted.length} subtask(s) did not go on — resume or retry them on the task card`,
      "applied",
      halted.length === 0 ? undefined : { haltedRunIds: halted }
    )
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
    deliverBrief: await defaultBriefDeliverer(input.event),
  })

  if (outcome.handedOff) {
    const back = '回复「/handoff back」交还 / reply "/handoff back" to take it back'
    // Who holds the task and whether they were told are two facts.
    await input.reply(
      outcome.briefDelivered === false
        ? `已交给 ${label} / Handed to ${label}。任务说明没能发到会话，请在应用里查看 / The brief could not be sent here, see it in the app。${back}`
        : `已交给 ${label} / Handed to ${label}。${back}`,
      "applied",
      outcome.briefDelivered === false ? { briefDelivered: false } : undefined
    )
    return
  }
  const standing = outcome.haltedRunIds?.length ?? 0
  await input.reply(
    outcome.reason === "child_stop_failed"
      ? "子任务尚未停止，无法完成人工接管，请先停止子任务后重试 / Could not stop active child tasks yet — handoff was held so execution does not continue unattended" +
          (standing > 0
            ? `。另有 ${standing} 个子任务已停下且未能恢复 / ${standing} other subtask(s) had stopped and did not go on`
            : "")
      : outcome.reason === "stopped"
        ? "该任务已被停止，没有转交 / That task was stopped, so it was not handed over"
        : "无法交接该任务 / That task cannot be handed off",
    outcome.reason === "child_stop_failed" ? "denied" : "unknown",
    {
      reason: outcome.reason,
      ...(outcome.blockedChildIds?.length ? { blockedChildIds: outcome.blockedChildIds } : {}),
      ...(standing > 0 ? { haltedRunIds: outcome.haltedRunIds } : {}),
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
async function defaultBriefDeliverer(event: NormalizedInboundEvent) {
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
  }): Promise<boolean> => {
    const binding = (
      await getDb()
        .executionRunBindings.where("conversationKey")
        .equals(input.conversationKey)
        .toArray()
    ).find((row) => row.runId === input.brief.runId)
    // A binding without an address is still answered where the command came from.
    const conversationRef =
      binding?.deliveryTarget?.conversationRef ??
      (input.conversationKey === event.conversationKey ? event.conversationRef : undefined)
    if (!conversationRef) return false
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
      authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
    })
    return true
  }
}
