/**
 * Per-message usage + cost rows. Captured each time the SDK delivers a
 * `result` event by `lib/chat/sdk-message-adapter.ts:applyResultMessage`. The row's
 * primary key is `messageId` (the Anthropic assistant message id), which
 * is unique across all sessions, so the writer is naturally idempotent —
 * re-applying the same result event overwrites in place.
 *
 * See docs/content/docs/adr/0010-…
 * for the subscription-quota collector that lives at a different layer
 * (the rate-limit headers emitted by the fetch interceptor); this table
 * captures per-turn data the SDK itself reports.
 */

import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { SDKResultMessage } from "@cognia/agent-config-types"
import { getDb } from "./schema"
import { commitUsageRow } from "@/lib/usage/usage-ledger"
import { isUnpricedUsageRow } from "@/lib/usage/session-analytics"
import { externalTokenUsageToUsageInfo, extractUsage } from "@/lib/usage/usage-info"
import type { ExternalAgentTokenUsage } from "@cognia/plugin-contract/types/agent/external-agent"
import type {
  SessionUsageRow as ContractSessionUsageRow,
  UsageBasis,
  UsageCostSource,
  UsagePriceSnapshot,
  UsageSurface,
  UsageUnitBreakdown,
} from "@cognia/plugin-contract/lib/db/session-usage"
export type {
  UsageBasis,
  UsageCostSource,
  UsagePriceSnapshot,
  UsageSurface,
  UsageUnitBreakdown,
} from "@cognia/plugin-contract/lib/db/session-usage"

/**
 * Persisted per-turn usage row. Extends the plugin contract with non-indexed
 * context-window fields (`contextTokens`, `contextWindow`, `autoCompactThreshold`)
 * so historical growth charts and Companion/cold-load context fallbacks read
 * true single-step occupancy instead of cumulative billed sums. Non-indexed: no
 * Dexie version bump, and automatically carried over Companion sync.
 */
export interface SessionUsageRow extends ContractSessionUsageRow {
  /** Active context-window occupancy after this turn (input incl. cache + output). */
  contextTokens?: number
  /** Authoritative context-window size reported by the model/runtime for this turn. */
  contextWindow?: number
  /** Auto-compaction threshold fraction (0..1] active on this turn, when reported. */
  autoCompactThreshold?: number
}

/** Every metered surface, for exhaustive UI filters. */
export const USAGE_SURFACES: readonly UsageSurface[] = [
  "chat",
  "workflow",
  "agent-team",
  "connector",
  "goal",
  "embedding",
  "twin",
  "memory",
  "eval",
  "subagent",
  "plugin",
  "ocr",
  "tts",
  "web-search",
  "gateway",
  "imported",
  "harness-evolution",
]

/**
 * Insert or replace a single row. Idempotent on `messageId`: the same id
 * always overwrites the same row, so re-emitting a result event during
 * streaming retries doesn't double-count.
 *
 * Every one of the `record*Usage` helpers below funnels through here, and here
 * funnels through `commitUsageRow` (ADR-0165), which freezes the cost and
 * commits the `providerCostDaily` DELTA in the same transaction. That is the
 * only reason the ledger and the budget projection can be asserted equal:
 * there is exactly one writer, and an overwrite retracts what it replaces.
 */
export async function upsertSessionUsage(row: SessionUsageRow): Promise<void> {
  await commitUsageRow(row)
}

/**
 * Who paid for an external agent's turn, which decides what is booked:
 *
 * - `cognia`: the agent ran on a Cognia model through the gateway, which
 *   books every request it served (`surface: "gateway"`, priced, filed under
 *   the conversation and its workspace). The turn books no row of its own, or
 *   its tokens would count twice; the message keeps the agent's accounting.
 * - `agent`: the agent ran on its own account or subscription. Cognia paid
 *   nothing, so the row is external spend (`imported`), like a scanned
 *   transcript: shown with external tools, never in a Cognia budget.
 */
export type ExternalAgentUsagePayer = "cognia" | "agent"

/** The usage row an external assistant turn's reported accounting makes. */
export function externalAgentUsageRow(args: {
  sessionId: string
  messageId: string
  usage: ExternalAgentTokenUsage
  model?: string
  /** The provider the agent's model calls went to, when the caller knows it. */
  providerId?: string
  /** Owning workspace, for per-workspace spend (ADR-0204). */
  projectId?: string
  /**
   * Spend the agent's own account paid (an `agent` payer): external, never in
   * a Cognia budget. Absent for a turn Cognia paid and the caller prices
   * itself (the Host's member runs, at the deployment's rate).
   */
  paidElsewhere?: boolean
  durationMs?: number
  at?: number
}): SessionUsageRow {
  const usage = externalTokenUsageToUsageInfo(args.usage)
  const costKnown = usage.totalCostUsd !== undefined
  return {
    sessionId: args.sessionId,
    messageId: args.messageId,
    model: args.model,
    ...(args.providerId ? { providerId: args.providerId } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    at: args.at ?? Date.now(),
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.cacheReadInputTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationInputTokens ?? 0,
    reasoningTokens: usage.reasoningTokens,
    ...(typeof usage.contextInputTokens === "number" && usage.contextInputTokens > 0
      ? { contextInputTokens: usage.contextInputTokens }
      : {}),
    ...(typeof usage.contextTokens === "number" && usage.contextTokens >= 0
      ? { contextTokens: usage.contextTokens }
      : {}),
    ...(typeof usage.contextWindow === "number" && usage.contextWindow > 0
      ? { contextWindow: usage.contextWindow }
      : {}),
    costUsd: usage.totalCostUsd ?? 0,
    costKnown,
    costSource: costKnown ? "sdk" : "unknown",
    durationMs: args.durationMs ?? 0,
    surface: "chat",
    usageBasis: "provider-reported",
    ...(args.paidElsewhere ? { imported: true } : {}),
  }
}

/**
 * Book an interactive external agent turn by who paid it. A turn on a
 * Cognia model books nothing here: the gateway's rows are its spend.
 */
export async function recordExternalAgentUsage(
  args: Omit<Parameters<typeof externalAgentUsageRow>[0], "paidElsewhere"> & {
    payer: ExternalAgentUsagePayer
  }
): Promise<void> {
  if (args.payer === "cognia") return
  const { payer: _payer, ...row } = args
  await upsertSessionUsage(externalAgentUsageRow({ ...row, paidElsewhere: true }))
}

/**
 * High-level recorder called from the chat hooks (`use-agent-chat`,
 * `use-team-chat`) when a SDK `result` event lands. Pulls usage out of the
 * SDKResultMessage, builds a row, and upserts. No-ops cleanly when there's
 * nothing useful to record (e.g. error results without usage payloads) so
 * the caller doesn't have to defend.
 *
 * Returns the row that was written (or `null` when nothing was recorded) —
 * mostly so tests can assert against the persisted shape without a second
 * Dexie read.
 */
export async function recordResultUsage(args: ResultUsageInput): Promise<SessionUsageRow | null> {
  const row = resultUsageRow(args)
  if (row) await upsertSessionUsage(row)
  return row
}

/** What {@link recordResultUsage} books for one SDK `result`. */
export interface ResultUsageInput {
  sessionId: string
  messageId: string | undefined
  characterId?: string
  model?: string
  providerId?: string
  result: SDKResultMessage
  /** ADR-0090 execution identity, when the caller has it. */
  projectId?: string
  runId?: string
  turnId?: string
  attemptId?: string
  /** Pricing modifiers in effect for this turn. */
  speed?: "fast" | "normal"
  inferenceGeo?: "us" | "global"
  batch?: boolean
  /**
   * True when the runtime that produced `result` computes the turn's cost
   * itself (the Claude Agent SDK), so a reported zero is a figure. The AI SDK
   * result adapters write zero when the provider reported no cost, and that
   * row is priced by the ledger instead of being frozen as unknown.
   */
  costAuthority?: boolean
  /**
   * Router + Fusion (ADR-0188): the ledger's booking for this turn. The ledger
   * is the one writer of a ledgered turn's money, so its figure replaces the
   * SDK's. Absent for every other turn.
   */
  ledger?: { runId: string; costUsd: number }
}

/** The row {@link recordResultUsage} writes, or `null` when there is nothing to book. */
export function resultUsageRow(args: ResultUsageInput): SessionUsageRow | null {
  const { sessionId, messageId, characterId, model, providerId, result, ledger } = args
  if (!sessionId || !messageId) return null
  // A ledgered turn keeps its booked spend even when the result carried no
  // usage (it ended on a refusal before the model answered).
  const usage = extractUsage(result, "accounting") ?? (ledger ? {} : null)
  if (!usage) return null
  // Window occupancy belongs to the main loop (`main`), never subagent/auxiliary
  // `accounting_usage` sums.
  const windowUsage = extractUsage(result, "main") ?? usage
  const contextInputTokens =
    typeof windowUsage.contextInputTokens === "number" && windowUsage.contextInputTokens > 0
      ? windowUsage.contextInputTokens
      : typeof usage.contextInputTokens === "number" && usage.contextInputTokens > 0
        ? usage.contextInputTokens
        : undefined
  const contextTokens =
    typeof windowUsage.contextTokens === "number" && windowUsage.contextTokens >= 0
      ? windowUsage.contextTokens
      : typeof usage.contextTokens === "number" && usage.contextTokens >= 0
        ? usage.contextTokens
        : undefined
  const contextWindow =
    typeof windowUsage.contextWindow === "number" && windowUsage.contextWindow > 0
      ? windowUsage.contextWindow
      : typeof usage.contextWindow === "number" && usage.contextWindow > 0
        ? usage.contextWindow
        : undefined
  const autoCompactThreshold =
    typeof windowUsage.autoCompactThreshold === "number" &&
    windowUsage.autoCompactThreshold > 0 &&
    windowUsage.autoCompactThreshold <= 1
      ? windowUsage.autoCompactThreshold
      : undefined
  const reported = args.costAuthority === false ? undefined : usage.totalCostUsd
  const costUsd = ledger
    ? Math.max(0, ledger.costUsd)
    : typeof reported === "number" && Number.isFinite(reported) && reported > 0
      ? reported
      : 0
  // Who the figure is: the ledger's booking, the provider's positive amount,
  // or the cost-computing runtime's own zero. Anything else is left unfrozen
  // so the ledger prices the tokens (`freezeUsageCost`); freezing it as
  // `unknown` here kept a priceable turn at $0 in every budget.
  const frozen: Pick<SessionUsageRow, "costSource" | "costKnown"> | null = ledger
    ? { costSource: "ledger", costKnown: true }
    : costUsd > 0 || (args.costAuthority === true && reported === 0)
      ? { costSource: "sdk", costKnown: true }
      : null
  const row: SessionUsageRow = {
    messageId,
    sessionId,
    characterId,
    at: Date.now(),
    model,
    providerId,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationInputTokens ?? 0,
    cacheReadTokens: usage.cacheReadInputTokens ?? 0,
    costUsd,
    durationMs: usage.durationMs ?? 0,
    reasoningTokens:
      typeof usage.reasoningTokens === "number" && usage.reasoningTokens > 0
        ? usage.reasoningTokens
        : undefined,
    contextInputTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
    surface: "chat",
    // Frozen at write time, here or by the ledger, and never recomputed
    // against a later price table. A ledger figure is known by construction,
    // including a booked zero (a subscription or free call).
    ...(frozen ?? {}),
    ...carryFrozenFields({
      cacheCreation5mTokens: usage.cacheCreation5mInputTokens,
      cacheCreation1hTokens: usage.cacheCreation1hInputTokens,
      unitBreakdown: usage.serverToolUse ? { requests: usage.serverToolUse } : undefined,
      projectId: args.projectId,
      runId: args.runId ?? ledger?.runId,
      turnId: args.turnId,
      attemptId: args.attemptId,
      speed: args.speed,
      inferenceGeo: args.inferenceGeo,
      batch: args.batch,
    }),
  }
  return row
}

/**
 * Fire-and-forget a shadow usage write, swallowing storage errors. Centralizes
 * the "never let the billing mirror fail the caller" rule so producers don't
 * each carry an inline empty `.catch`.
 */
export function swallowUsageWrite(p: Promise<unknown>): void {
  void p.catch(() => {})
}

/** Token shape shared by the workflow + agent-team shadow recorders. */
export interface SurfaceUsageInput {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  costUsd?: number
  durationMs?: number
  reasoningTokens?: number
  contextInputTokens?: number
  model?: string
  providerId?: string

  /* ── v172 frozen-cost + identity passthrough ───────────────────────────── */
  cacheCreation5mTokens?: number
  cacheCreation1hTokens?: number
  costSource?: UsageCostSource
  costKnown?: boolean
  priceSnapshot?: UsagePriceSnapshot
  speed?: "fast" | "normal"
  inferenceGeo?: "us" | "global"
  batch?: boolean
  unitBreakdown?: UsageUnitBreakdown
  projectId?: string
  runId?: string
  turnId?: string
  attemptId?: string
  /** Marks spend that was paid elsewhere and must not blend into local totals. */
  imported?: boolean

  /* ── v218 external usage index passthrough ─────────────────────────────── */
  sourceId?: string
  sourceSessionId?: string
  sourceRevision?: string
  usageBasis?: UsageBasis
  analysisVersion?: number
}

/**
 * Copy the frozen-cost and identity fields onto a row, omitting absent ones so
 * a legacy caller does not write a wall of `undefined` keys into Dexie.
 */
function carryFrozenFields(usage: SurfaceUsageInput): Partial<SessionUsageRow> {
  const out: Partial<SessionUsageRow> = {}
  if (usage.imported !== undefined) out.imported = usage.imported
  if (usage.costSource !== undefined) out.costSource = usage.costSource
  if (usage.costKnown !== undefined) out.costKnown = usage.costKnown
  if (usage.priceSnapshot !== undefined) out.priceSnapshot = usage.priceSnapshot
  if (usage.speed !== undefined) out.speed = usage.speed
  if (usage.inferenceGeo !== undefined) out.inferenceGeo = usage.inferenceGeo
  if (usage.batch !== undefined) out.batch = usage.batch
  if (usage.unitBreakdown !== undefined) out.unitBreakdown = usage.unitBreakdown
  if (usage.projectId !== undefined) out.projectId = usage.projectId
  if (usage.runId !== undefined) out.runId = usage.runId
  if (usage.turnId !== undefined) out.turnId = usage.turnId
  if (usage.attemptId !== undefined) out.attemptId = usage.attemptId
  if (usage.sourceId !== undefined) out.sourceId = usage.sourceId
  if (usage.sourceSessionId !== undefined) out.sourceSessionId = usage.sourceSessionId
  if (usage.sourceRevision !== undefined) out.sourceRevision = usage.sourceRevision
  if (usage.usageBasis !== undefined) out.usageBasis = usage.usageBasis
  if (usage.analysisVersion !== undefined) out.analysisVersion = usage.analysisVersion
  const c5 = num(usage.cacheCreation5mTokens)
  const c1h = num(usage.cacheCreation1hTokens)
  if (c5 > 0) out.cacheCreation5mTokens = c5
  if (c1h > 0) out.cacheCreation1hTokens = c1h
  return out
}

const num = (v: number | undefined): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)

/**
 * A turn's {@link UsageInfo} in the shadow-row token shape, every tier kept:
 * the TTL-split cache writes and server-tool requests are billed separately,
 * so dropping them would under-price the row once it is frozen.
 *
 * `costAuthority` says whose figure the cost is (`turnCostAuthority`). A
 * positive cost is the provider's and is kept, unless the Claude Agent SDK
 * priced another provider's model as its own (`false`). A zero is a real figure
 * only from an authority: the AI-SDK result adapter emits zero when the provider
 * reported none, and that row is left for the ledger to price.
 */
export function surfaceUsageFromUsageInfo(
  usage: UsageInfo,
  opts: { costAuthority?: boolean } = {}
): SurfaceUsageInput {
  return {
    ...(opts.costAuthority && usage.totalCostUsd === 0
      ? { costSource: "sdk" as const, costKnown: true }
      : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadInputTokens,
    cacheCreationTokens: usage.cacheCreationInputTokens,
    cacheCreation5mTokens: usage.cacheCreation5mInputTokens,
    cacheCreation1hTokens: usage.cacheCreation1hInputTokens,
    ...(opts.costAuthority !== false ? { costUsd: usage.totalCostUsd } : {}),
    durationMs: usage.durationMs,
    reasoningTokens: usage.reasoningTokens,
    contextInputTokens: usage.contextInputTokens,
    ...(usage.serverToolUse ? { unitBreakdown: { requests: usage.serverToolUse } } : {}),
  }
}

/**
 * The same, for a turn an external agent ran. Cognia never prices an external
 * turn itself (its CLI may bill a subscription rather than the API), so only
 * the agent's own USD figure is a cost and an unreported one is frozen as
 * `unknown`, never a catalog guess: the posture of {@link recordExternalAgentUsage}.
 */
export function externalAgentSurfaceUsage(usage: UsageInfo): SurfaceUsageInput {
  const costKnown = usage.totalCostUsd !== undefined
  return {
    ...surfaceUsageFromUsageInfo(usage),
    costKnown,
    costSource: costKnown ? "sdk" : "unknown",
    usageBasis: "provider-reported",
  }
}

/** Build a shadow row, or `null` when there's nothing worth recording. */
function buildSurfaceRow(args: {
  messageId: string
  sessionId: string
  surface: UsageSurface
  usage: SurfaceUsageInput
  at: number
  allowEmpty?: boolean
}): SessionUsageRow | null {
  const { usage } = args
  const inputTokens = num(usage.inputTokens)
  const outputTokens = num(usage.outputTokens)
  const cacheCreationTokens = num(usage.cacheCreationTokens)
  const cacheReadTokens = num(usage.cacheReadTokens)
  const costUsd = num(usage.costUsd)
  // Stub / no-op steps (e.g. the ai.prompt echo) report nothing at all — don't
  // pollute the billing table with empty turns. A fully cache-served turn bills
  // real money while reporting `inputTokens === 0 && outputTokens === 0`, so the
  // emptiness test must consider the cache tiers and the cost as well; testing
  // only input/output silently dropped those rows, which also made this writer
  // disagree with `recordResultUsage` (the chat path applies no such filter).
  const splitCacheCreation = num(usage.cacheCreation5mTokens) + num(usage.cacheCreation1hTokens)
  const unitCount = Object.values(usage.unitBreakdown?.requests ?? {}).reduce(
    (n, v) => n + (typeof v === "number" && Number.isFinite(v) ? v : 0),
    num(usage.unitBreakdown?.pages) +
      num(usage.unitBreakdown?.characters) +
      num(usage.unitBreakdown?.containerHours)
  )
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheCreationTokens === 0 &&
    cacheReadTokens === 0 &&
    splitCacheCreation === 0 &&
    unitCount === 0 &&
    costUsd === 0 &&
    !args.allowEmpty
  ) {
    return null
  }
  return {
    messageId: args.messageId,
    sessionId: args.sessionId,
    at: args.at,
    model: usage.model,
    providerId: usage.providerId,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    costUsd,
    durationMs: num(usage.durationMs),
    reasoningTokens: num(usage.reasoningTokens) > 0 ? num(usage.reasoningTokens) : undefined,
    contextInputTokens:
      num(usage.contextInputTokens) > 0 ? num(usage.contextInputTokens) : undefined,
    surface: args.surface,
    ...carryFrozenFields(usage),
  }
}

/**
 * Who served a turn and what it belongs to, for a surface row: without a
 * provider and model a row has no place in the `[day, provider, model]`
 * rollup the global and provider budgets read, and without a workspace no
 * workspace limit counts it.
 */
export interface SurfaceTurnAttribution {
  providerId?: string
  model?: string
  projectId?: string
  runId?: string
  /** See `turnCostAuthority`. */
  costAuthority?: boolean
}

function attributedSurfaceUsage(
  usage: UsageInfo,
  attribution: SurfaceTurnAttribution
): SurfaceUsageInput {
  return {
    ...surfaceUsageFromUsageInfo(usage, { costAuthority: attribution.costAuthority }),
    ...(attribution.providerId ? { providerId: attribution.providerId } : {}),
    ...(attribution.model ? { model: attribution.model } : {}),
    ...(attribution.projectId ? { projectId: attribution.projectId } : {}),
    ...(attribution.runId ? { runId: attribution.runId } : {}),
  }
}

/**
 * Shadow-write connector auto-mode usage. Idempotency is scoped to the
 * adapter/conversation/timestamp tuple because connector retries can produce
 * multiple distinct auto replies for the same platform thread.
 */
export async function recordConnectorUsage(
  args: {
    adapterId: string
    conversationKey: string
    usage: UsageInfo
    at?: number
  } & SurfaceTurnAttribution
): Promise<SessionUsageRow | null> {
  if (!args.adapterId || !args.conversationKey) return null
  const at = args.at ?? Date.now()
  const row = buildSurfaceRow({
    messageId: `conn:${args.adapterId}:${args.conversationKey}:${at}`,
    sessionId: `conn:${args.adapterId}`,
    surface: "connector",
    usage: attributedSurfaceUsage(args.usage, args),
    at,
  })
  if (!row) return null
  await upsertSessionUsage(row)
  return row
}

/**
 * Shadow-write a goal turn's usage when nothing else booked it: the headless
 * goal runner's turns. An interactive goal turn is the conversation's own
 * turn and its chat row already holds it. The turn driver owns the
 * monotonically increasing turn number, so callers pass the resolved turn id
 * after the goal row has accepted the turn.
 */
export async function recordGoalUsage(
  args: {
    goalId: string
    turnId: string | number
    usage: UsageInfo
    at?: number
  } & SurfaceTurnAttribution
): Promise<SessionUsageRow | null> {
  if (!args.goalId || args.turnId === "") return null
  const turnId = String(args.turnId)
  const row = buildSurfaceRow({
    messageId: `goal:${args.goalId}:${turnId}`,
    sessionId: `goal:${args.goalId}`,
    surface: "goal",
    usage: attributedSurfaceUsage(args.usage, args),
    at: args.at ?? Date.now(),
  })
  if (!row) return null
  await upsertSessionUsage(row)
  return row
}

/**
 * Shadow-write a workflow step's usage into the unified billing table so the
 * Subscription → Usage tab counts workflow spend. Idempotent on
 * `wf:<runId>:<stepId>` — a retried step overwrites its earlier attempt.
 * Fire-and-forget friendly; returns the written row (or `null` when skipped).
 */
export async function recordWorkflowStepUsage(args: {
  runId: string
  stepId: string
  stepExecutionId?: string
  usage: SurfaceUsageInput
  at?: number
}): Promise<SessionUsageRow | null> {
  if (!args.runId || !args.stepId) return null
  const row = buildSurfaceRow({
    messageId: args.stepExecutionId
      ? `wf-execution:${JSON.stringify([args.runId, args.stepId, args.stepExecutionId])}`
      : `wf:${args.runId}:${args.stepId}`,
    sessionId: `wf:${args.runId}`,
    surface: "workflow",
    // A cost is frozen only under the source its caller names; a bare figure
    // is no provider's bill, so the usage ledger prices the tokens instead.
    usage:
      args.usage.costSource === undefined
        ? { ...args.usage, costUsd: undefined }
        : {
            ...args.usage,
            ...(typeof args.usage.costUsd === "number" &&
            Number.isFinite(args.usage.costUsd) &&
            args.usage.costUsd >= 0 &&
            args.usage.costKnown !== false
              ? { costKnown: true }
              : {}),
          },
    at: args.at ?? Date.now(),
    allowEmpty: Boolean(args.stepExecutionId),
  })
  if (!row) return null
  row.runId = args.runId
  if (args.stepExecutionId) row.attemptId = args.stepExecutionId
  await upsertSessionUsage(row)
  return row
}

/**
 * Shadow-write one agent-team teammate turn's usage. Standalone team runs
 * would otherwise never reach the unified usage tab (they only emit
 * agent-trace spans).
 *
 * Idempotent on `team:<runId>:<teammateId>:<taskId>[:<attemptId>]`. The
 * attempt is the dispatch's durable child: a lead-review revision dispatches
 * the same task to the same teammate again, and keying it by task alone
 * overwrote the first attempt's spend with the second's. A retried write of
 * one attempt still lands on its own row.
 */
export async function recordTeamUsage(args: {
  runId: string
  teammateId: string
  taskId: string
  /** The dispatch attempt (its durable child run id), when there is one. */
  attemptId?: string
  usage: SurfaceUsageInput
  at?: number
}): Promise<SessionUsageRow | null> {
  if (!args.runId || !args.teammateId || !args.taskId) return null
  const row = buildSurfaceRow({
    messageId: `team:${args.runId}:${args.teammateId}:${args.taskId}${
      args.attemptId ? `:${args.attemptId}` : ""
    }`,
    sessionId: `team:${args.runId}`,
    surface: "agent-team",
    usage: args.attemptId ? { ...args.usage, attemptId: args.attemptId } : args.usage,
    at: args.at ?? Date.now(),
  })
  if (!row) return null
  await upsertSessionUsage(row)
  return row
}

/**
 * Shadow-write usage for any of the non-conversational metered surfaces
 * (embeddings, twin distillation, memory, eval, subagents, plugins, OCR, TTS,
 * web search, imported transcripts).
 *
 * The caller owns idempotency by supplying a deterministic `operationId`; the
 * row key is `<surface>:<operationId>` so a retried operation overwrites its
 * earlier attempt exactly like the chat path overwrites on message id.
 * Grouping key is `<surface>:<scopeId>` — a project, a session, a job — so the
 * Usage tab can roll these up without inventing a fake chat session.
 */
export async function recordSurfaceUsage(args: {
  surface: UsageSurface
  /** Deterministic per-operation id. Retries MUST reuse it. */
  operationId: string
  /** Grouping key (project id, session id, job id). Defaults to the surface. */
  scopeId?: string
  /**
   * Exact grouping key, used verbatim instead of `<surface>:<scopeId>`. For
   * spend that belongs to an existing conversation or run (`bot:<runId>`), so
   * it rolls up with that id rather than under a synthetic one.
   */
  sessionId?: string
  usage: SurfaceUsageInput
  at?: number
  /**
   * Keep a row that reports no quantity this ledger can carry: a call that was
   * billed by a unit it has no field for (a transcription, per audio minute)
   * is booked at an unknown price rather than left out.
   */
  allowEmpty?: boolean
}): Promise<SessionUsageRow | null> {
  if (!args.surface || !args.operationId) return null
  const row = buildSurfaceRow({
    messageId: `${args.surface}:${args.operationId}`,
    sessionId: args.sessionId || `${args.surface}:${args.scopeId ?? args.surface}`,
    surface: args.surface,
    usage: args.usage,
    at: args.at ?? Date.now(),
    ...(args.allowEmpty ? { allowEmpty: true } : {}),
  })
  if (!row) return null
  await upsertSessionUsage(row)
  return row
}

/**
 * Record usage reconstructed from an imported transcript.
 *
 * Always written with `imported: true` and never with `surface` set to the
 * originating surface: this spend was paid on another machine and must be
 * separable from local spend at read time by a single predicate.
 */
export async function recordImportedUsage(args: {
  /** Deterministic id from the source transcript (message/entry id). */
  operationId: string
  sessionId: string
  usage: SurfaceUsageInput
  at?: number
}): Promise<SessionUsageRow | null> {
  if (!args.operationId || !args.sessionId) return null
  const row = buildSurfaceRow({
    messageId: `imported:${args.operationId}`,
    sessionId: args.sessionId,
    surface: "imported",
    usage: { ...args.usage, imported: true },
    at: args.at ?? Date.now(),
  })
  if (!row) return null
  await upsertSessionUsage(row)
  return row
}

/** True when the row records spend this install actually paid for. */
export function isLocalSpend(row: Pick<SessionUsageRow, "imported">): boolean {
  return row.imported !== true
}

/**
 * What the account has booked for each of `runIds`: the summed cost of the
 * usage rows that name the run. A run with no row yet is absent.
 */
export async function bookedUsdByRun(runIds: readonly string[]): Promise<Map<string, number>> {
  const booked = new Map<string, number>()
  if (runIds.length === 0) return booked
  const rows = await getDb()
    .sessionUsage.where("runId")
    .anyOf([...runIds])
    .toArray()
  for (const row of rows) {
    if (!row.runId) continue
    const cost = Number.isFinite(row.costUsd) && row.costUsd > 0 ? row.costUsd : 0
    booked.set(row.runId, (booked.get(row.runId) ?? 0) + cost)
  }
  return booked
}

/** Read all rows for one session, oldest-first (matches the message order). */
export async function listUsageForSession(sessionId: string): Promise<SessionUsageRow[]> {
  return getDb().sessionUsage.where("sessionId").equals(sessionId).sortBy("at")
}

/**
 * Rows a project (workspace) paid for locally since `since` (inclusive),
 * oldest-first. One `[projectId+at]` range scan; imported rows are dropped
 * because they were paid elsewhere and must not count against this install's
 * per-project budget (ADR-0204).
 */
export async function listLocalUsageForProjectSince(
  projectId: string,
  since: number
): Promise<SessionUsageRow[]> {
  const rows = await getDb()
    .sessionUsage.where("[projectId+at]")
    .between([projectId, since], [projectId, Number.MAX_SAFE_INTEGER], true, true)
    .toArray()
  return rows.filter(isLocalSpend)
}

/** Aggregated totals helper. Returns 0 across the board when no rows exist. */
export interface SessionUsageTotals {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  costUsd: number
  durationMs: number
  /** Number of turns aggregated. */
  turns: number
  /**
   * Turns whose stored cost is not a known price (ADR-0253 §10). They add 0
   * to `costUsd`, which is then a lower bound; with every turn unpriced it is
   * no figure at all. Render through `formatBucketCost`.
   */
  unpricedTurns: number
  /** Per-model breakdown for the same window. */
  byModel: Record<string, { tokens: number; costUsd: number; turns: number; unpricedTurns: number }>
}

const EMPTY_TOTALS: SessionUsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUsd: 0,
  durationMs: 0,
  turns: 0,
  unpricedTurns: 0,
  byModel: {},
}

/** Sum the rows for a single session. Cheap — single index range scan. */
export async function totalsBySession(sessionId: string): Promise<SessionUsageTotals> {
  const rows = await listUsageForSession(sessionId)
  return aggregate(rows)
}

/**
 * Sum every row in the table grouped by `sessionId`. Fine on the typical
 * cardinality (≤ low thousands of turns). Used by the Subscription Usage
 * tab's "Top sessions by cost" widget.
 */
export async function totalsByAllSessions(
  options: { includeImported?: boolean } = {}
): Promise<Map<string, SessionUsageTotals>> {
  const rows = await getDb().sessionUsage.toArray()
  const grouped = new Map<string, SessionUsageRow[]>()
  for (const r of rows) {
    // Imported spend was paid on another machine, often by another account.
    // Counting it here would inflate "what this install cost me".
    if (!options.includeImported && !isLocalSpend(r)) continue
    const list = grouped.get(r.sessionId)
    if (list) list.push(r)
    else grouped.set(r.sessionId, [r])
  }
  const out = new Map<string, SessionUsageTotals>()
  for (const [sid, list] of grouped) out.set(sid, aggregate(list))
  return out
}

/** Billable token volume for a session — the cost-independent ranking signal. */
function totalTokens(t: SessionUsageTotals): number {
  return t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens
}

/**
 * Top N sessions by cumulative cost. Sessions with no recorded activity at all
 * are skipped; ties are broken by token volume, then turn count, then sessionId
 * so the order is deterministic in tests.
 *
 * Zero-cost sessions are deliberately NOT excluded: free and locally-hosted
 * models legitimately cost $0 while dominating token volume, and filtering on
 * `costUsd <= 0` made them invisible here. It also hid every row whose price
 * was merely unknown, which reads identically to $0 in storage.
 */
export async function topByCost(
  limit = 10
): Promise<Array<{ sessionId: string; totals: SessionUsageTotals }>> {
  const map = await totalsByAllSessions()
  const entries: Array<{ sessionId: string; totals: SessionUsageTotals }> = []
  for (const [sessionId, totals] of map) {
    if (totals.costUsd <= 0 && totalTokens(totals) === 0) continue
    entries.push({ sessionId, totals })
  }
  entries.sort((a, b) => {
    if (b.totals.costUsd !== a.totals.costUsd) return b.totals.costUsd - a.totals.costUsd
    const at = totalTokens(a.totals)
    const bt = totalTokens(b.totals)
    if (bt !== at) return bt - at
    if (b.totals.turns !== a.totals.turns) return b.totals.turns - a.totals.turns
    return a.sessionId.localeCompare(b.sessionId)
  })
  return entries.slice(0, Math.max(0, Math.floor(limit)))
}

/**
 * Drop usage rows older than the retention window. Defaults to 90 days so the
 * unified usage table does not grow without bound across chat, workflow,
 * connector, goal, and agent-team surfaces. `days <= 0` disables pruning.
 */
export async function pruneSessionUsageOlderThan(
  days = 90,
  now: number = Date.now()
): Promise<number> {
  if (!Number.isFinite(days) || days <= 0) return 0
  const cutoff = now - days * 86_400_000
  const db = getDb()
  const stale = await db.sessionUsage.where("at").below(cutoff).primaryKeys()
  if (stale.length === 0) return 0
  await db.sessionUsage.bulkDelete(stale)
  return stale.length
}

function aggregate(rows: SessionUsageRow[]): SessionUsageTotals {
  if (rows.length === 0) return { ...EMPTY_TOTALS, byModel: {} }
  const totals: SessionUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    durationMs: 0,
    turns: 0,
    unpricedTurns: 0,
    byModel: {},
  }
  for (const r of rows) {
    const unpriced = isUnpricedUsageRow(r) ? 1 : 0
    totals.inputTokens += r.inputTokens
    totals.outputTokens += r.outputTokens
    totals.cacheCreationTokens += r.cacheCreationTokens
    totals.cacheReadTokens += r.cacheReadTokens
    totals.costUsd += r.costUsd
    totals.durationMs += r.durationMs
    totals.turns += 1
    totals.unpricedTurns += unpriced
    const model = r.model ?? "(unknown)"
    const slot = totals.byModel[model] ?? { tokens: 0, costUsd: 0, turns: 0, unpricedTurns: 0 }
    slot.tokens += r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens
    slot.costUsd += r.costUsd
    slot.turns += 1
    slot.unpricedTurns += unpriced
    totals.byModel[model] = slot
  }
  return totals
}
