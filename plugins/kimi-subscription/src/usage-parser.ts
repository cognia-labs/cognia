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
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim()
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed
    const parsed = Date.parse(normalized)
    if (Number.isFinite(parsed)) return parsed
  }
  const num = toNum(value)
  if (num === undefined) return null
  return num < 1e12 ? num * 1000 : num
}

function buildCountMeter(
  id: string,
  labelKey: string,
  node: Record<string, unknown>
): SubscriptionUsageParsedMeter | null {
  const total = toNum(node.limit ?? node.total)
  const used = toNum(node.used)
  const remaining = toNum(node.remaining)
  let usedPct = toNum(node.used_percent ?? node.usedPct ?? node.percentage)
  if (usedPct === undefined && total !== undefined && total > 0) {
    if (used !== undefined) usedPct = Math.round((used / total) * 100)
    else if (remaining !== undefined) usedPct = Math.round((1 - remaining / total) * 100)
  }
  if (usedPct === undefined) return null
  return {
    id,
    kind: "window",
    labelKey,
    usedPct,
    ...(used !== undefined ? { used } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    resetAt: parseResetMs(node.resetTime ?? node.reset_time ?? node.resetAt),
  }
}

function classifyLimitWindow(windowObj: unknown): { id: string; labelKey: string } | null {
  if (!windowObj || typeof windowObj !== "object") return null
  const w = windowObj as Record<string, unknown>
  const duration = toNum(w.duration)
  const unit = String(w.timeUnit ?? w.unit ?? "").toUpperCase()
  if (duration === undefined) return null
  const minutes =
    unit.includes("DAY")
      ? duration * 24 * 60
      : unit.includes("HOUR")
        ? duration * 60
        : unit.includes("SECOND")
          ? duration / 60
          : duration
  if (minutes >= 240 && minutes <= 360) {
    return { id: "session", labelKey: "subscription.limits.meter.session" }
  }
  if (minutes >= 6 * 24 * 60 && minutes <= 8 * 24 * 60) {
    return { id: "weekly", labelKey: "subscription.limits.meter.weekly" }
  }
  if (minutes >= 27 * 24 * 60 && minutes <= 32 * 24 * 60) {
    return { id: "monthly", labelKey: "subscription.limits.meter.monthly" }
  }
  return null
}

/**
 * Pure credential-free parser for Kimi Code `/coding/v1/usages` responses.
 * Captures rolling short/weekly windows from `limits[]` and `usages.limit_*`
 * alongside the top-level `usage` aggregate.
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
  const meters: SubscriptionUsageParsedMeter[] = []
  const seen = new Set<string>()

  const push = (meter: SubscriptionUsageParsedMeter | null) => {
    if (!meter || seen.has(meter.id)) return
    seen.add(meter.id)
    meters.push(meter)
  }

  if (Array.isArray(root.limits)) {
    for (const entry of root.limits) {
      if (!entry || typeof entry !== "object") continue
      const row = entry as Record<string, unknown>
      const detail =
        row.detail && typeof row.detail === "object"
          ? (row.detail as Record<string, unknown>)
          : row
      const slot = classifyLimitWindow(row.window)
      if (!slot) continue
      push(buildCountMeter(slot.id, slot.labelKey, detail))
    }
  }

  if (root.usages && typeof root.usages === "object") {
    const usages = root.usages as Record<string, unknown>
    if (usages.limit_5h && typeof usages.limit_5h === "object") {
      push(
        buildCountMeter(
          "session",
          "subscription.limits.meter.session",
          usages.limit_5h as Record<string, unknown>
        )
      )
    }
    if (usages.limit_7d && typeof usages.limit_7d === "object") {
      push(
        buildCountMeter(
          "weekly",
          "subscription.limits.meter.weekly",
          usages.limit_7d as Record<string, unknown>
        )
      )
    }
  }

  if (root.usage && typeof root.usage === "object") {
    push(
      buildCountMeter(
        "plan",
        "subscription.limits.meter.plan",
        root.usage as Record<string, unknown>
      )
    )
  }

  return meters.length > 0 ? { meters } : null
}

export default parseUsage
