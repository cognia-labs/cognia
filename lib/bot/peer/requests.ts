/**
 * Carrying a request from "taken" to "answered" (ADR-0278).
 *
 * A request is a commitment of its own: a root `delegation` run, so the
 * receiver works under its own authority and shows up as one card, and the
 * sender's run ending does not end it. It waits there for a person when the
 * route asks for one, then starts the receiver under it: a Bot through its
 * delivery queue, a Squad through the one child launcher.
 *
 * One pass looks at every open request and moves each as far as it goes now.
 * The Bot runner makes a pass on every tick, so nothing here depends on a
 * promise this process still holds. Every step is either a compare-and-set or
 * safe to repeat, in this order: the receiver's end is read, the commitment
 * settled, the money returned, and the reply written last.
 */

import { loggers } from "@cognia/logging"
import { gateTextForModel } from "@cognia/redact"
import {
  isTerminalRunStatus,
  type ExecutionRun,
  type ExecutionRunInterrupt,
} from "@cognia/plugin-contract/types/execution/run"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { resolveInstalledBot } from "@/lib/bot/installed-bot"
import { getBotInstallation } from "@/lib/db/bot-installations"
import {
  BotIntakePausedError,
  enqueueBotDelivery,
  wakeParkedBotDelivery,
} from "@/lib/db/bot-event-deliveries"
import {
  approvePeerRequestAutomatically,
  getPeerMessage,
  getPeerRoute,
  isOpenPeerRequest,
  isPeerRouteOpen,
  listOpenPeerRequests,
  movePeerRequest,
  settlePeerRequest,
  type PeerMessageRow,
  type PeerRequestOutcome,
  type PeerSettlement,
} from "@/lib/db/peer-messages"
import { getDb } from "@/lib/db/schema"
import { formatErrorValue } from "@/lib/error/serialize-error"

import {
  PEER_AUTOMATIC_LIMIT,
  PEER_DELEGATION_PREFIX,
  PEER_REQUEST_EVENT_TYPE,
  PEER_TEXT_MAX_CHARS,
} from "./contract"
import { parsePeerPartyKey, peerRequestTriggerId } from "./parties"
import { readReceiverReport } from "./report"
import { peerRequestBrief } from "./prompt"
import { peerMaterials } from "./send"

/** A start this long without a receiver belonged to a process that stopped. */
const START_CLAIM_MS = 60_000
/** How long a pass waits for a receiver to start before it leaves that start to itself. */
const START_PATIENCE_MS = 5_000
/** Starts this process still works on, however long they take. */
const starting = new Set<string>()

const APPROVAL_TEXT_PREVIEW_CHARS = 2_000

export function peerDelegationId(messageId: string): string {
  return `${PEER_DELEGATION_PREFIX}${messageId}`
}

export function peerApprovalId(messageId: string): string {
  return `peer-approval:${messageId}`
}

let pass: Promise<void> | undefined
let again = false

/** Move every open request on. Calls made during a pass share one more pass after it. */
export function reconcilePeerRequests(now: () => number = Date.now): Promise<void> {
  if (pass) {
    again = true
    return pass
  }
  pass = (async () => {
    do {
      again = false
      const open = await listOpenPeerRequests()
      await Promise.all(open.map((row) => advance(row, now).catch(reportFailure(row))))
    } while (again)
  })().finally(() => {
    pass = undefined
  })
  return pass
}

/** One broken request must not hold up the rest; the next pass tries it again. */
function reportFailure(row: PeerMessageRow) {
  return (error: unknown) =>
    loggers.app.warn("peer request pass failed", {
      requestId: row.id,
      status: row.status,
      error: formatErrorValue(error),
    })
}

async function advance(row: PeerMessageRow, now: () => number): Promise<void> {
  let current: PeerMessageRow | undefined = row
  // Bounded by the number of states: each turn either moves on or stops.
  for (let step = 0; current && step < 8; step++) {
    const next: PeerMessageRow | undefined = await move(current, now)
    if (!next || !isOpenPeerRequest(next) || next.status === current.status) return
    current = next
  }
}

function move(row: PeerMessageRow, now: () => number): Promise<PeerMessageRow | undefined> {
  switch (row.status) {
    case "accepted":
      return place(row, now())
    case "awaiting_approval":
      return readDecision(row, now())
    case "approved":
      return start(row, now)
    case "starting":
      return resumeStart(row, now)
    default:
      return readEnd(row, now())
  }
}

/* ── Before it starts ──────────────────────────────────────────────────── */

async function place(row: PeerMessageRow, now: number): Promise<PeerMessageRow | undefined> {
  const route = await getPeerRoute(row.fromKey, row.toKey)
  if (!isPeerRouteOpen(route) || route!.accepts !== "requests")
    return settle(row, { outcome: "declined", error: "not_allowed" }, now)
  let askReason: PeerMessageRow["askReason"]
  if (route!.start === "automatic") {
    const taken = await approvePeerRequestAutomatically(row, PEER_AUTOMATIC_LIMIT, now)
    if ("row" in taken) return taken.row
    if (taken.refused === "moved") return undefined
    askReason = "rate_limited"
  }
  const delegationRunId = await commit(row, now)
  await askPerson(row, delegationRunId, now)
  return movePeerRequest(
    row,
    { status: "awaiting_approval", delegationRunId, ...(askReason ? { askReason } : {}) },
    now
  )
}

/** The commitment run. Repeating it finds the one already there. */
async function commit(row: PeerMessageRow, now: number): Promise<string> {
  const { acceptDelegation } = await import("@/lib/execution/delegation")
  const { runId } = await acceptDelegation({
    delegationId: peerDelegationId(row.id),
    title: row.subject,
    ...(row.workspaceId ? { projectId: row.workspaceId } : {}),
    initiator: { displayName: row.fromName },
    now,
  })
  return runId
}

async function askPerson(row: PeerMessageRow, runId: string, now: number): Promise<void> {
  const id = peerApprovalId(row.id)
  if (await getDb().executionRunInterrupts.get(id)) return
  const interrupt: ExecutionRunInterrupt = {
    id,
    runId,
    type: "delegation_approval",
    status: "pending",
    // Names and the sender's own words only, so it reads the same in any language.
    title: `${row.fromName} → ${row.toName}: ${row.subject}`,
    approvalMessage: row.text.slice(0, APPROVAL_TEXT_PREVIEW_CHARS),
    approvalDetail: {
      from: row.fromName,
      to: row.toName,
      ...(row.materials.length
        ? { materials: row.materials.map(({ name, bytes }) => ({ name, bytes })) }
        : {}),
    },
    expiresAt: row.expiresAt!,
    createdAt: now,
    ...(row.workspaceId ? { projectId: row.workspaceId } : {}),
  }
  const { createRunInterrupt } = await import("@/lib/execution/run-control")
  await createRunInterrupt(interrupt)
  const { announceRunApproval } = await import("@/lib/execution/run-approval-push")
  await announceRunApproval(interrupt, { origin: "peer" })
}

/** The sender was stopped, so nobody waits for the answer any more. */
async function senderStopped(row: PeerMessageRow): Promise<boolean> {
  const run = row.sourceRunId ? await getDb().executionRuns.get(row.sourceRunId) : undefined
  return run?.status === "cancelled"
}

async function readDecision(row: PeerMessageRow, now: number): Promise<PeerMessageRow | undefined> {
  const question = await getDb().executionRunInterrupts.get(peerApprovalId(row.id))
  if (question?.status === "approved")
    return movePeerRequest(row, { status: "approved", startedBy: "person", startedAt: now }, now)
  if (question?.status === "denied") return settle(row, { outcome: "declined" }, now)
  if (!question || question.status === "expired" || now >= row.expiresAt!)
    return settle(row, { outcome: "expired" }, now)
  return (await senderStopped(row))
    ? settle(row, { outcome: "cancelled", error: "sender_stopped" }, now)
    : undefined
}

/* ── Starting ──────────────────────────────────────────────────────────── */

async function start(row: PeerMessageRow, now: () => number): Promise<PeerMessageRow | undefined> {
  // Cleared to start but the receiver stayed busy, or the budget held, too long.
  if (now() >= row.expiresAt!) return settle(row, { outcome: "expired", error: "busy" }, now())
  if (await senderStopped(row))
    return settle(row, { outcome: "cancelled", error: "sender_stopped" }, now())
  const delegationRunId = row.delegationRunId ?? (await commit(row, now()))
  const claimed = await movePeerRequest(row, { status: "starting", delegationRunId }, now())
  return claimed && launchPatiently(claimed, now)
}

/**
 * Start the receiver without letting a slow one hold up every other request: a
 * Squad may check a remote machine first.
 */
async function launchPatiently(
  row: PeerMessageRow,
  now: () => number
): Promise<PeerMessageRow | undefined> {
  starting.add(row.id)
  const started = launch(row, now).finally(() => starting.delete(row.id))
  let timer: ReturnType<typeof setTimeout> | undefined
  const patience = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      started.catch(reportFailure(row))
      resolve(undefined)
    }, START_PATIENCE_MS)
  })
  try {
    return await Promise.race([started, patience])
  } finally {
    clearTimeout(timer)
  }
}

/** A start whose process stopped: use the receiver it made, or start again. */
async function resumeStart(
  row: PeerMessageRow,
  now: () => number
): Promise<PeerMessageRow | undefined> {
  if (starting.has(row.id) || now() - row.updatedAt < START_CLAIM_MS) return undefined
  const { listChildExecutionRuns } = await import("@/lib/db/execution-runs")
  const [child] = await listChildExecutionRuns(row.delegationRunId!)
  if (child) return movePeerRequest(row, { status: "running", targetRunId: child.id }, now())
  const claimed = await movePeerRequest(row, { status: "starting" }, now())
  return claimed && launchPatiently(claimed, now)
}

async function launch(row: PeerMessageRow, now: () => number): Promise<PeerMessageRow | undefined> {
  const party = parsePeerPartyKey(row.toKey)!
  const back = (error?: string) =>
    movePeerRequest(row, { status: "approved", ...(error ? { error } : {}) }, now())
  const bot = party.kind === "bot" ? await requestTarget(party.id) : undefined
  if (party.kind === "bot" && !bot)
    return settle(row, { outcome: "failed", error: "unavailable" }, now())

  if (row.callerRunId) {
    const { lendRunBudget } = await import("@/lib/execution/run-ledger")
    const lent = await lendRunBudget({
      fromRunId: row.callerRunId,
      toRunId: row.delegationRunId!,
      caps: { costUsd: bot?.maxRunCostUsd },
    })
    if (lent === "wait") return back("budget_held")
    if (lent !== "lent" && lent !== "unbounded")
      return settle(row, { outcome: "failed", error: lent }, now())
  }

  if (bot) {
    const envelope = peerRequestEnvelope(row, party.id, bot.triggerId, now())
    try {
      const delivery = await enqueueBotDelivery({
        envelope,
        parentRunId: row.delegationRunId!,
        now: now(),
      })
      return await movePeerRequest(
        row,
        { status: "running", deliveryId: delivery.id, error: undefined },
        now()
      )
    } catch (error) {
      if (!(error instanceof BotIntakePausedError)) throw error
      return settle(row, { outcome: "failed", error: "unavailable" }, now())
    }
  }

  const { launchChildRun } = await import("@/lib/execution/launch-child-run")
  const launched = await launchChildRun({
    delegationRunId: row.delegationRunId!,
    title: row.subject,
    surface: "agent-team",
    target: {
      kind: "squad",
      squadId: party.id,
      brief: peerRequestBrief(row),
      // A person who approved the request is there to answer the Squad's own gates.
      origin: row.startedBy === "person" ? "interactive" : "delegation",
    },
  })
  if (!launched.started) {
    const reason = launched.detail ?? launched.reason
    return reason === "already_running" || reason === "runtime_not_ready"
      ? back("busy")
      : settle(row, { outcome: "failed", error: reason }, now())
  }
  void launched.outcome.then(() => reconcilePeerRequests(now)).catch(() => undefined)
  return movePeerRequest(
    row,
    { status: "running", targetRunId: launched.executionRunId, error: undefined },
    now()
  )
}

async function requestTarget(
  installationId: string
): Promise<{ triggerId: string; maxRunCostUsd?: number } | undefined> {
  const installation = await getBotInstallation(installationId)
  if (!installation || installation.status !== "enabled") return undefined
  const resolved = await resolveInstalledBot(installation)
  const triggerId = resolved ? peerRequestTriggerId(resolved.definition) : undefined
  return triggerId
    ? {
        triggerId,
        ...(resolved!.policy.maxRunCostUsd
          ? { maxRunCostUsd: resolved!.policy.maxRunCostUsd }
          : {}),
      }
    : undefined
}

/** The request as the event a Bot's run receives. Materials are named, not carried. */
export function peerRequestEnvelope(
  row: PeerMessageRow,
  installationId: string,
  triggerId: string,
  now: number
): BotEventEnvelopeV1 {
  const sender = parsePeerPartyKey(row.fromKey)!
  return buildBotEventEnvelope({
    source: "bot",
    sourceRecordId: row.id,
    type: PEER_REQUEST_EVENT_TYPE,
    installationId,
    triggerId,
    occurredAt: row.createdAt,
    receivedAt: now,
    payload: {
      messageId: row.id,
      from: { key: row.fromKey, name: row.fromName },
      subject: row.subject,
      text: row.text,
      ...(row.data ? { data: row.data } : {}),
      materials: row.materials.map(({ name, mimeType, bytes }) => ({ name, mimeType, bytes })),
    },
    actor: { kind: "bot", id: row.fromKey, displayName: row.fromName },
    resource: { kind: "peer_message", id: row.id },
    provenance: {
      selfProduced: true,
      depth: row.depth,
      ...(row.sourceRunId ? { producedByRunId: row.sourceRunId } : {}),
      producedByInstallationId: sender.kind === "bot" ? sender.id : row.fromKey,
    },
  })
}

/* ── The end ───────────────────────────────────────────────────────────── */

async function readEnd(row: PeerMessageRow, now: number): Promise<PeerMessageRow | undefined> {
  const end = row.deliveryId ? await deliveryEnd(row) : await runEnd(row)
  if (!end) return undefined
  if ("runId" in end)
    // The run exists now: say so while it works.
    return row.targetRunId === end.runId
      ? undefined
      : movePeerRequest(row, { targetRunId: end.runId }, now)
  const report = end.run ? await readReceiverReport(end.run) : {}
  const text = await sendableReply(end.run, report.text)
  const materials =
    text !== undefined && text.length > PEER_TEXT_MAX_CHARS
      ? peerMaterials([{ name: "reply.md", mimeType: "text/markdown", content: text }])
      : []
  const withheld = report.text !== undefined && text === undefined
  return settle(
    row,
    {
      outcome: end.outcome,
      ...(end.run ? { targetRunId: end.run.id } : {}),
      ...((end.error ?? report.error)
        ? { error: gatedOr(end.error ?? report.error!, "failed") }
        : withheld || typeof materials === "string"
          ? { error: withheld ? "personal_data" : materials.toString() }
          : {}),
      ...(text === undefined
        ? {}
        : {
            text: text.slice(0, PEER_TEXT_MAX_CHARS),
            ...(Array.isArray(materials) ? { materials } : {}),
          }),
    },
    now
  )
}

type ReceiverEnd =
  { runId: string } | { outcome: PeerRequestOutcome; run?: ExecutionRun; error?: string }

async function deliveryEnd(row: PeerMessageRow): Promise<ReceiverEnd | undefined> {
  const db = getDb()
  const delivery = await db.botEventDeliveries.get(row.deliveryId!)
  if (!delivery) return { outcome: "failed", error: "unavailable" }
  const run = delivery.runId ? await db.executionRuns.get(delivery.runId) : undefined
  const ended = {
    ...(run ? { run } : {}),
    ...(delivery.lastError ? { error: delivery.lastError } : {}),
  }
  if (delivery.cancelledAt !== undefined || run?.status === "cancelled")
    return { outcome: "cancelled", ...(run ? { run } : {}) }
  if (delivery.status === "succeeded") return { outcome: "completed", ...(run ? { run } : {}) }
  if (delivery.status === "deadletter" || delivery.status === "dismissed")
    return { outcome: "failed", ...ended }
  return run ? { runId: run.id } : undefined
}

async function runEnd(row: PeerMessageRow): Promise<ReceiverEnd | undefined> {
  const run = row.targetRunId ? await getDb().executionRuns.get(row.targetRunId) : undefined
  if (!run) return { outcome: "failed", error: "unavailable" }
  if (!isTerminalRunStatus(run.status)) return undefined
  return { outcome: run.status as PeerRequestOutcome, run }
}

/** What the receiver wrote, fit for the sender's model, or `undefined` when it must stay. */
async function sendableReply(
  run: ExecutionRun | undefined,
  text: string | undefined
): Promise<string | undefined> {
  if (text === undefined || run?.personalMarks?.length) return undefined
  const gated = gateTextForModel(text)
  return gated.ok ? gated.text : undefined
}

function gatedOr(text: string, fallback: string): string {
  const gated = gateTextForModel(text)
  return gated.ok ? gated.text.slice(0, 500) : fallback
}

async function settle(
  row: PeerMessageRow,
  settlement: PeerSettlement,
  now: number
): Promise<PeerMessageRow | undefined> {
  if (row.delegationRunId) {
    const [{ settleDelegation }, { expireRunInterruptFromSource }, { returnRunBudget }] =
      await Promise.all([
        import("@/lib/execution/delegation"),
        import("@/lib/execution/run-control"),
        import("@/lib/execution/run-ledger"),
      ])
    // A question nobody needs answered any more leaves the approval lists.
    await expireRunInterruptFromSource(row.delegationRunId, peerApprovalId(row.id), now)
    await settleDelegation({
      runId: row.delegationRunId,
      status:
        settlement.outcome === "completed" || settlement.outcome === "failed"
          ? settlement.outcome
          : "cancelled",
      now,
    })
    if (row.callerRunId)
      await returnRunBudget({ fromRunId: row.callerRunId, toRunId: row.delegationRunId })
  }
  const settled = await settlePeerRequest(row.id, settlement, now)
  if (settled) await wakeSender(settled.request, now)
  return settled?.request
}

/** A handler Bot parked on this answer reads it now rather than at its next look. */
async function wakeSender(row: PeerMessageRow, now: number): Promise<void> {
  if (row.sourceRunId && parsePeerPartyKey(row.fromKey)?.kind === "bot")
    await wakeParkedBotDelivery(row.sourceRunId, now)
}

/* ── Calling it off ────────────────────────────────────────────────────── */

/**
 * Call a request off, for its sender or for a person. Work that started is
 * stopped, and the request ends when the receiver's run has.
 */
export async function cancelPeerRequest(
  id: string,
  error: "cancelled_by_sender" | "cancelled_by_person",
  now: () => number = Date.now
): Promise<boolean> {
  const row = await getPeerMessage(id)
  if (!row || !isOpenPeerRequest(row)) return false
  if (row.status !== "running" && row.status !== "starting")
    return Boolean(await settle(row, { outcome: "cancelled", error }, now()))
  const party = parsePeerPartyKey(row.toKey)!
  if (row.deliveryId && party.kind === "bot") {
    const { cancelAcceptedBotDeliveries } = await import("@/lib/bot/runtime/run")
    await cancelAcceptedBotDeliveries(party.id, row.deliveryId)
  } else {
    const { stopRunTree } = await import("@/lib/execution/run-control")
    await stopRunTree(row.targetRunId ?? row.delegationRunId!, {
      idempotencyKey: `peer-cancel:${row.id}`,
    })
  }
  await reconcilePeerRequests(now)
  return true
}
