import type { SendOptions } from "../../shared/wire/inbound.ts"

// The SDK restores cumulative counters with the transcript. Cognia books one
// row per logical turn. Keep only counters, never a result's text or content.
type Counters = Record<string, Record<string, unknown>>
type Baseline = { total: number; models: Counters; uuid?: string; cost?: number; delta?: Counters }
const recent = new Map<string, Baseline>()
const counters = [
  "inputTokens",
  "outputTokens",
  "thinkingTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "cacheCreationEphemeral5mInputTokens",
  "cacheCreationEphemeral1hInputTokens",
  "webSearchRequests",
  "costUSD",
]

function modelDifference(current: Counters, previous?: Counters): Counters {
  const byModel: Counters = {}
  for (const [id, model] of Object.entries(current)) {
    const row = { ...model }
    const prior = previous?.[id]
    let changed = !prior
    for (const field of counters) {
      const value = row[field]
      if (typeof value !== "number") continue
      const before = prior?.[field]
      row[field] = typeof before === "number" && before <= value ? value - before : value
      if (row[field] !== 0) changed = true
    }
    if (changed) byModel[id] = row
  }
  return byModel
}

// Preserve SDK usage for the main reply/context meter. Only accounting
// consumers should include auxiliary calls and subagents.
function accountingUsage(models?: Counters) {
  if (!models || !Object.keys(models).length) return undefined
  const usage: Record<string, number> = {}
  for (const row of Object.values(models)) {
    for (const [field, wire] of [
      ["inputTokens", "input_tokens"],
      ["outputTokens", "output_tokens"],
      ["thinkingTokens", "reasoning_tokens"],
      ["cacheCreationInputTokens", "cache_creation_input_tokens"],
      ["cacheReadInputTokens", "cache_read_input_tokens"],
    ] as const) {
      const amount = row[field]
      if (typeof amount === "number") usage[wire] = (usage[wire] ?? 0) + amount
    }
  }
  return usage
}

export function normalizeClaudeResultUsage(
  record: Record<string, unknown>,
  options: SendOptions
): Record<string, unknown> {
  const { session_id: id, total_cost_usd: total, uuid } = record
  if (typeof id !== "string" || typeof total !== "number") return record
  const key = (session: string) =>
    JSON.stringify([
      options.execution?.tenantId ?? options.execution?.hostRef,
      options.claudeAgentSdk?.sessionStore?.backend,
      options.claudeAgentSdk?.sessionStore?.workspace ?? options.cwd,
      session,
    ])
  const session = key(id)
  const current = recent.get(session)
  if (typeof uuid === "string" && current?.uuid === uuid)
    return {
      ...record,
      total_cost_usd: current.cost,
      modelUsage: current.delta,
      accounting_usage: accountingUsage(current.delta),
    }
  const source = options.forkFromSessionId ?? options.resumeSessionId
  const prior = current ?? (source ? recent.get(key(source)) : undefined)
  const models = (record.modelUsage ?? {}) as Counters
  // A missing baseline after process restart or import cannot be reconstructed
  // from a cumulative amount. Leave it unpriced for the token-based estimator.
  const unknown = !prior && (source || options.claudeAgentSdk?.continue)
  const prev = prior && prior.total <= total ? prior : undefined
  const cost =
    unknown || options.execution?.route?.kind === "gateway" ? undefined : total - (prev?.total ?? 0)
  const delta = unknown ? undefined : modelDifference(models, prev?.models)
  if (!record.__cogniaIntermediateSteerResult && !(record.is_error && total === 0)) {
    recent.delete(session)
    recent.set(session, {
      total,
      models,
      cost,
      delta,
      uuid: typeof uuid === "string" ? uuid : undefined,
    })
    if (recent.size > 512) recent.delete(recent.keys().next().value!)
  }
  return {
    ...record,
    total_cost_usd: cost,
    modelUsage: delta,
    accounting_usage: accountingUsage(delta),
  }
}
