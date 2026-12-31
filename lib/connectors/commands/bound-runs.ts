/**
 * Which run a chat command means.
 *
 * `/delegate` and `/handoff` act on one run of the conversation. Which runs a
 * conversation has, which of them a quoted card or an explicit `run:<id>`
 * names, and who may act on one is the same question for both, so it is
 * answered here once.
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  ExecutionRun,
  ExecutionRunInitiator,
} from "@cognia/plugin-contract/types/execution/run"

import { sanitizeActivityLabel } from "@/lib/execution/run-activity"

/** A run this conversation shows, with the messages that stand for it. */
export interface BoundRunBinding {
  runId: string
  platformMessageId?: string
  sourceMessageId?: string
}

export interface BoundRun {
  binding: BoundRunBinding
  run: ExecutionRun
}

export type GetRun = (runId: string) => Promise<ExecutionRun | undefined>

/** The conversation's live bindings, most recently updated first. */
export async function listLiveBindings(conversationKey: string): Promise<BoundRunBinding[]> {
  return (await readBindings(conversationKey)).filter((row) => row.live)
}

/** Every binding, finished ones too: an old card still names the run it was for. */
export async function listAllBindings(conversationKey: string): Promise<BoundRunBinding[]> {
  return readBindings(conversationKey)
}

async function readBindings(
  conversationKey: string
): Promise<Array<BoundRunBinding & { live: boolean }>> {
  const { getDb } = await import("@/lib/db/schema")
  const rows = await getDb()
    .executionRunBindings.where("conversationKey")
    .equals(conversationKey)
    .toArray()
  return rows
    .filter((row) => row.status !== "disabled")
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map((row) => ({
      runId: row.runId,
      live: row.status === "active" || row.status === "degraded",
      ...(row.platformMessageId ? { platformMessageId: row.platformMessageId } : {}),
      ...(row.sourceMessageId ? { sourceMessageId: row.sourceMessageId } : {}),
    }))
}

export async function defaultGetRun(runId: string): Promise<ExecutionRun | undefined> {
  const { getExecutionRun } = await import("@/lib/db/execution-runs")
  return getExecutionRun(runId)
}

/** A run read once per command, however many bindings name it. */
export function cachedRunReader(getRun: GetRun): GetRun {
  const seen = new Map<string, Promise<ExecutionRun | undefined>>()
  return (runId) => {
    const read = seen.get(runId) ?? getRun(runId)
    seen.set(runId, read)
    return read
  }
}

/** The runs behind `bindings`, one entry per binding. A run whose row is gone is left out. */
export async function loadBoundRuns(
  bindings: readonly BoundRunBinding[],
  getRun: GetRun
): Promise<BoundRun[]> {
  const entries = await Promise.all(
    bindings.map(async (binding) => ({ binding, run: await getRun(binding.runId) }))
  )
  return entries.filter((entry): entry is BoundRun => entry.run !== undefined)
}

export function uniqueRuns(runs: readonly ExecutionRun[]): ExecutionRun[] {
  return [...new Map(runs.map((run) => [run.id, run])).values()]
}

const EXPLICIT_RUN_REF_RE = /^(?:\[run:([^\]]+)\]|run:(\S+))(?:\s+([\s\S]*))?$/i

/** Split `run:<id> …` or `[run:<id>] …` off a command's argument. */
export function splitRunReference(arg: string): { runRef?: string; rest: string } {
  const trimmed = arg.trim()
  const match = EXPLICIT_RUN_REF_RE.exec(trimmed)
  const runRef = (match?.[1] ?? match?.[2])?.trim()
  return runRef ? { runRef, rest: (match?.[3] ?? "").trim() } : { rest: trimmed }
}

export function matchesRunRef(run: ExecutionRun, runRef: string): boolean {
  return run.id === runRef || run.id.endsWith(`:${runRef}`)
}

/** The runs whose card this message is. */
export function runsOfCard(entries: readonly BoundRun[], messageId: string): ExecutionRun[] {
  return uniqueRuns(
    entries.filter(({ binding }) => binding.platformMessageId === messageId).map(({ run }) => run)
  )
}

/** The runs a quoted message stands for: their card, or the message that asked for them. */
export function runsOfMessage(entries: readonly BoundRun[], messageId: string): ExecutionRun[] {
  return uniqueRuns([
    ...runsOfCard(entries, messageId),
    ...entries.filter(({ binding }) => binding.sourceMessageId === messageId).map(({ run }) => run),
  ])
}

/**
 * Whether the sender may act on a run: the person who asked for it, or an
 * operator of the adapter. A run that records nobody is left to the command's
 * own permission.
 */
export function mayActOnRun(
  run: ExecutionRun,
  sender: NormalizedInboundEvent["sender"],
  operatorIds: readonly string[]
): boolean {
  if (!run.initiator) return true
  if (operatorIds.includes(sender.remoteUserId) || operatorIds.includes(sender.id)) return true
  return isSamePerson(run.initiator, sender)
}

function isSamePerson(
  person: ExecutionRunInitiator,
  sender: NormalizedInboundEvent["sender"]
): boolean {
  const theirs = person.remoteUserId ?? person.platformIdentityId
  return Boolean(
    (person.remoteUserId && person.remoteUserId === sender.remoteUserId) ||
    (person.platformIdentityId && person.platformIdentityId === sender.id) ||
    (theirs && theirs === (sender.remoteUserId ?? sender.id))
  )
}

/** One line per run, with the command that picks it. */
export function runChoiceLines(
  runs: readonly ExecutionRun[],
  command: (run: ExecutionRun) => string
): string {
  return runs
    .slice(0, 5)
    .map((run) => `• ${sanitizeActivityLabel(run.title, "Task")} → ${command(run)}`)
    .join("\n")
}
