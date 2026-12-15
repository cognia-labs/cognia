import type {
  SubscriptionUsageParsedMeter,
  SubscriptionUsageParserInput,
  SubscriptionUsageParserOutput,
} from "@cognia/plugin-sdk"

function toNum(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function parseResetMs(value: unknown): number | null {
  const num = toNum(value)
  if (num !== undefined && num > 0) {
    return num < 1e12 ? num * 1000 : num
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function deriveUsedPct(
  remainingPct: number | undefined,
  usedCount: number | undefined,
  totalCount: number | undefined
): number | null {
  if (remainingPct !== undefined) {
    return Math.max(0, Math.round(100 - remainingPct))
  }
  if (totalCount !== undefined && totalCount > 0 && usedCount !== undefined) {
    return Math.max(0, Math.round((usedCount / totalCount) * 100))
  }
  return null
}

/**
 * Pure credential-free parser for MiniMax M Plan / Token Plan
 * `/v1/token_plan/remains` responses. Supports percent inversion, count-based
 * fallbacks when remaining percents are omitted, and weekly boost notices.
 */
export function parseUsage(
  input: SubscriptionUsageParserInput
): SubscriptionUsageParserOutput | null {
  if (input.status < 200 || input.status >= 300) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(input.body)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const root = parsed as Record<string, unknown>
  const remains = Array.isArray(root.model_remains) ? root.model_remains : []
  const general =
    remains.find(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (entry as Record<string, unknown>).model_name === "general"
    ) ?? remains[0]
  if (!general || typeof general !== "object") return null
  const row = general as Record<string, unknown>

  const meters: SubscriptionUsageParsedMeter[] = []

  const intervalTotal = toNum(row.current_interval_total_count)
  const intervalUsage = toNum(row.current_interval_usage_count)
  const intervalRemainingPct = toNum(row.current_interval_remaining_percent)
  const sessionPct = deriveUsedPct(intervalRemainingPct, intervalUsage, intervalTotal)
  if (sessionPct !== null) {
    meters.push({
      id: "session",
      kind: "window",
      labelKey: "subscription.limits.meter.session",
      usedPct: sessionPct,
      ...(intervalUsage !== undefined ? { used: intervalUsage } : {}),
      ...(intervalTotal !== undefined ? { total: intervalTotal } : {}),
      resetAt: parseResetMs(row.end_time),
    })
  }

  const weeklyTotal = toNum(row.current_weekly_total_count)
  const weeklyUsage = toNum(row.current_weekly_usage_count)
  const weeklyRemainingPct = toNum(row.current_weekly_remaining_percent)
  const weeklyPct = deriveUsedPct(weeklyRemainingPct, weeklyUsage, weeklyTotal)
  if (weeklyPct !== null) {
    meters.push({
      id: "weekly",
      kind: "window",
      labelKey: "subscription.limits.meter.weekly",
      usedPct: weeklyPct,
      ...(weeklyUsage !== undefined ? { used: weeklyUsage } : {}),
      ...(weeklyTotal !== undefined ? { total: weeklyTotal } : {}),
      resetAt: parseResetMs(row.weekly_end_time),
    })
  }

  const boostPermille = toNum(row.weekly_boost_permille)
  const notices: string[] = []
  if (boostPermille !== undefined && boostPermille > 0) {
    const boostPct = Math.round(boostPermille / 10)
    notices.push(
      input.locale.startsWith("zh") ? `周额度加成 +${boostPct}%` : `Weekly boost +${boostPct}%`
    )
  }
  const statusTag = typeof row.status === "string" ? row.status.trim() : ""
  if (statusTag && statusTag.toLowerCase() !== "active" && statusTag.toLowerCase() !== "normal") {
    notices.push(statusTag)
  }

  const notice = notices.length > 0 ? notices.join(" · ") : undefined
  if (meters.length === 0 && !notice) return null
  return { meters, ...(notice ? { notice } : {}) }
}

export default parseUsage
