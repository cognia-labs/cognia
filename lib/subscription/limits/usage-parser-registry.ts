/**
 * Registry and host-side sanitizer for plugin-contributed pure subscription
 * usage response parsers (`subscriptionProviders[].usage.parser`).
 *
 * Security boundary:
 *   - The host executes the statically declared GET request and strips all
 *     response headers and credentials before invoking the parser.
 *   - The parser receives only `{ status, body, now, locale, providerId }`.
 *   - Every returned meter, notice, and error is validated and clamped by the
 *     host; meter status is always derived by the host.
 */

import { createOverlayRegistry } from "@/lib/plugin/registries/createOverlayRegistry"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"
import {
  expandPluginSubscriptionProviders,
  isDescriptorUsageDefinition,
  type SubscriptionUsageParsedMeter,
  type SubscriptionUsageParserInput,
  type SubscriptionUsageResponseParser,
} from "@cognia/plugin-contract/types/subscription/provider-definition"
import type {
  LimitsMeter,
  LimitsMeterStatus,
  ProviderLimits,
} from "@cognia/plugin-contract/types/subscription/index"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { deriveWindowStatus, errorLimits } from "./meters"

const MAX_PARSED_METERS = 16
const METER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/
const LABEL_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const UNIT_PATTERN = /^[A-Za-z0-9_/%-]{1,32}$/

const registry = createOverlayRegistry<SubscriptionUsageResponseParser>({
  name: "subscription-usage-parser",
  conflictPolicy: "first-wins-cross-plugin",
})

export function registerSubscriptionUsageParser(
  providerId: string,
  parser: SubscriptionUsageResponseParser,
  pluginId: string
): void {
  if (typeof parser !== "function") {
    throw new Error("Subscription usage parser must be a function")
  }
  registry.register(providerId, parser, { pluginId })
}

export function getSubscriptionUsageParser(
  providerId: string
): SubscriptionUsageResponseParser | undefined {
  return registry.get(providerId)
}

export function unregisterSubscriptionUsageParsersByPlugin(pluginId: string): number {
  return registry.unregisterByPlugin(pluginId)
}

export function __resetSubscriptionUsageParsersForTesting(): void {
  registry.__resetForTesting()
}

export type PluginModuleImporter = (entry: string) => Promise<Record<string, unknown>>

/**
 * Load and register any `usage.parser` modules declared on a plugin's
 * `subscriptionProviders[]`. Deduplicates imports per entry path within one
 * plugin and isolates per-provider errors so one bad parser does not break
 * other providers.
 */
export async function registerSubscriptionUsageParsersForPlugin(
  manifest: Pick<PluginManifest, "id" | "subscriptionProviders">,
  importer: PluginModuleImporter,
  installRoot: string
): Promise<{ registered: number; errors: Array<{ providerId: string; message: string }> }> {
  const defs = manifest.subscriptionProviders ?? []
  if (defs.length === 0) return { registered: 0, errors: [] }

  const expanded = defs.flatMap((def) => expandPluginSubscriptionProviders(def))
  const moduleCache = new Map<string, Promise<Record<string, unknown>>>()
  const errors: Array<{ providerId: string; message: string }> = []
  let registered = 0

  for (const entry of expanded) {
    if (!isDescriptorUsageDefinition(entry.usage) || !entry.usage.parser) continue
    const providerId = `${manifest.id}:${entry.id}`
    const { entry: relEntry, export: exportName } = entry.usage.parser
    try {
      const resolvedEntry = resolvePluginPath(installRoot, relEntry)
      let modPromise = moduleCache.get(resolvedEntry)
      if (!modPromise) {
        modPromise = importer(resolvedEntry)
        moduleCache.set(resolvedEntry, modPromise)
      }
      const mod = await modPromise
      const candidate = exportName ? mod?.[exportName] : (mod?.parseUsage ?? mod?.default)
      if (typeof candidate !== "function") {
        throw new Error(
          `Usage parser export "${exportName ?? "parseUsage|default"}" is not a function`
        )
      }
      registerSubscriptionUsageParser(
        providerId,
        candidate as SubscriptionUsageResponseParser,
        manifest.id
      )
      registered += 1
    } catch (err) {
      errors.push({
        providerId,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return { registered, errors }
}

function sanitizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function normalizeLabelKey(raw: unknown, pluginId: string | undefined): string | undefined {
  if (typeof raw !== "string" || !LABEL_KEY_PATTERN.test(raw)) return undefined
  if (
    raw.split(".").some((s) => !s || s === "__proto__" || s === "constructor" || s === "prototype")
  ) {
    return undefined
  }
  if (pluginId && !raw.startsWith("subscription.") && !raw.startsWith("plugin.")) {
    return `plugin.${pluginId}.${raw}`
  }
  return raw
}

function deriveStatus(
  kind: "window" | "balance",
  usedPct: number | null,
  remaining: number | undefined
): LimitsMeterStatus {
  if (kind === "balance") {
    if (remaining !== undefined && remaining <= 0) return "exceeded"
    if (usedPct !== null) return deriveWindowStatus(usedPct)
    if (remaining !== undefined && remaining > 0) return "ok"
    return "unknown"
  }
  return usedPct === null ? "unknown" : deriveWindowStatus(usedPct)
}

function sanitizeMeter(
  raw: SubscriptionUsageParsedMeter,
  pluginId: string | undefined
): LimitsMeter | null {
  if (!raw || typeof raw !== "object") return null
  if (typeof raw.id !== "string" || !METER_ID_PATTERN.test(raw.id)) return null

  const kind: "window" | "balance" = raw.kind === "balance" ? "balance" : "window"
  const used = finiteNumber(raw.used)
  const total = finiteNumber(raw.total)
  const remaining = finiteNumber(raw.remaining)
  let usedPct = raw.usedPct === null ? null : (finiteNumber(raw.usedPct) ?? null)
  if (usedPct === null && total !== undefined && total > 0) {
    if (used !== undefined) {
      usedPct = Math.max(0, Math.round((used / total) * 100))
    } else if (remaining !== undefined) {
      usedPct = Math.max(0, Math.round((1 - remaining / total) * 100))
    }
  } else if (usedPct !== null) {
    usedPct = Math.max(0, Math.round(usedPct))
  }

  const resetAt = raw.resetAt === null ? null : (finiteNumber(raw.resetAt) ?? null)
  const labelKey = normalizeLabelKey(raw.labelKey, pluginId)
  const label = sanitizeText(raw.label, 120)
  const unit =
    typeof raw.unit === "string" && UNIT_PATTERN.test(raw.unit.trim()) ? raw.unit.trim() : undefined
  const currency =
    typeof raw.currency === "string" && UNIT_PATTERN.test(raw.currency.trim())
      ? raw.currency.trim()
      : undefined

  if (usedPct === null && remaining === undefined && used === undefined && total === undefined) {
    return null
  }

  return {
    id: raw.id,
    ...(labelKey ? { labelKey } : {}),
    ...(label ? { label } : {}),
    kind,
    usedPct,
    ...(kind === "window" ? { resetAt } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(unit ? { unit } : {}),
    ...(currency ? { currency } : {}),
    status: deriveStatus(kind, usedPct, remaining),
  }
}

/**
 * Execute a plugin's pure response parser with strictly credential-free,
 * header-stripped input and sanitize its output into a host `ProviderLimits`.
 */
export function runUsageParser(
  parser: SubscriptionUsageResponseParser,
  input: SubscriptionUsageParserInput,
  meta: {
    provider: string
    providerAccountId: string
    accountLabel?: string
    pluginId?: string
  }
): ProviderLimits | null {
  let output: ReturnType<SubscriptionUsageResponseParser>
  try {
    // Pass a fresh plain object with only the allowed credential-free fields.
    output = parser({
      status: input.status,
      body: input.body,
      now: input.now,
      locale: input.locale,
      providerId: input.providerId,
    })
  } catch {
    return null
  }

  if (!output || typeof output !== "object") return null

  const errorMessage = sanitizeText(output.error, 512)
  if (errorMessage) {
    return errorLimits(
      { accountId: meta.providerAccountId, accountLabel: meta.accountLabel, now: input.now },
      meta.provider,
      errorMessage
    )
  }

  if (!Array.isArray(output.meters)) return null
  const meters: LimitsMeter[] = []
  const seenIds = new Set<string>()
  for (const raw of output.meters) {
    if (meters.length >= MAX_PARSED_METERS) break
    const meter = sanitizeMeter(raw, meta.pluginId)
    if (!meter || seenIds.has(meter.id)) continue
    seenIds.add(meter.id)
    meters.push(meter)
  }

  const notice = sanitizeText(output.notice, 256)
  if (meters.length === 0 && !notice) return null

  return {
    provider: meta.provider,
    accountId: meta.providerAccountId,
    accountLabel: meta.accountLabel,
    fetchedAt: input.now,
    meters,
    ...(notice ? { notice } : {}),
  }
}
