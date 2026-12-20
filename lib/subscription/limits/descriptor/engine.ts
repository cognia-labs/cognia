// Declarative descriptor engine. Turns a `SourceDescriptor` (data) into an
// ordinary `LimitsSource` (behavior) so a new coding-plan / credit provider can
// be added as config. Pure except for the injected `authedGet`/`now`, exactly
// like the hand-written sources — tests stay offline.
//
// Flow: substitute `{{token}}`/`{{baseUrl}}`/`{{accountId}}` into the request →
// authed GET → JSON-parse → extract by dot-path → build meters via the shared
// `windowMeter`/`balanceMeter`. A thrown GET (transport/HTTP error) surfaces as
// an `errorLimits` snapshot; a parseable-but-unrecognized body yields `null`
// (the runner then falls through to the next candidate).

import { trimBase } from "@/lib/subscription/balance/adapters/_shared"

import { balanceMeter, errorLimits, windowMeter } from "../meters"
import { runUsageParser } from "../usage-parser-registry"
import { coerceNum, getAtPath, numAtPath } from "./path"

import type {
  BalanceExtract,
  BalanceSnapshot,
  DescriptorExtract,
  LimitsMeter,
  LimitsSource,
  LimitsSourceContext,
  ProviderLimits,
  ResetUnit,
  SourceDescriptor,
  WindowSelect,
  WindowSpec,
} from "@cognia/plugin-contract/types/subscription/index"
import type { SubscriptionUsageResponseParser } from "@cognia/plugin-contract/types/subscription/provider-definition"

export type RunnableDescriptor = Omit<SourceDescriptor, "extract"> & {
  extract?: DescriptorExtract
}

export interface DescriptorRunOptions {
  pluginId?: string
  parser?: SubscriptionUsageResponseParser
  locale?: string
}

/** Substitution variables a descriptor request can reference. */
export interface DescriptorVars {
  token: string
  baseUrl: string
  /** Fills the descriptor template's account token. */
  providerAccountId: string
}

/** Replace `{{token}}`/`{{baseUrl}}`/`{{accountId}}` occurrences in a template. */
export function substitute(template: string, vars: DescriptorVars): string {
  return template.replace(/\{\{\s*(token|baseUrl|accountId)\s*\}\}/g, (_m, key: string) => {
    if (key === "token") return vars.token
    if (key === "baseUrl") return vars.baseUrl
    return vars.providerAccountId
  })
}

/** Resolve a reset wall-clock (epoch ms) from a raw value per its unit. */
export function resolveReset(
  root: unknown,
  path: string | undefined,
  unit: ResetUnit | undefined,
  now: number
): number | null {
  if (!path) return null
  const raw = getAtPath(root, path)
  if (unit === "iso") {
    if (typeof raw !== "string") return null
    const trimmed = raw.trim()
    // Normalize space-separated UTC timestamps ("YYYY-MM-DD HH:mm:ss", used by
    // Xiaomi MiMo Token Plan) to strict RFC 3339 so WebKit parses them reliably.
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed
    const ms = Date.parse(normalized)
    return Number.isFinite(ms) ? ms : null
  }
  const num = coerceNum(raw)
  if (num == null) return null
  switch (unit) {
    case "ms":
      return num
    case "relativeSeconds":
      return now + num * 1000
    case "unix":
    default:
      // Seconds → ms heuristic (a sub-1e12 value can't be epoch-ms).
      return num < 1e12 ? num * 1000 : num
  }
}

/** Clamp a derived percent to a rounded non-negative value (non-finite → 0). The
 * upper bound is intentionally NOT capped so an overage (e.g. 150%) still maps
 * to the `exceeded` meter status, matching the balance/Anthropic classifiers. */
function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.round(n))
}

/**
 * Resolve a `WindowSpec.select` to its target array element. Returns `null`
 * when the path isn't an array or no element's discriminator matches — the
 * caller then skips the window (graceful fall-through, like a missing path).
 */
function selectElement(root: unknown, sel: WindowSelect): unknown {
  const arr = getAtPath(root, sel.arrayPath)
  if (!Array.isArray(arr)) return null
  return arr.find((el) => getAtPath(el, sel.by) === sel.equals) ?? null
}

/**
 * Derive a utilization percent for one window. Prefers a pre-computed
 * `usedPctPath` (with optional `usedPctScale`/`invert`); falls back to count
 * arithmetic — `usedPath / totalPath`, or `1 - remainingPath / totalPath` when
 * `usedPath` is absent. Returns `null` when none of that resolves, so the
 * window is skipped (and the runner falls through to the next candidate source).
 */
function resolveUtilization(node: unknown, spec: WindowSpec): number | null {
  if (spec.usedPctPath) {
    const raw = numAtPath(node, spec.usedPctPath)
    if (raw == null) return null
    const scale =
      typeof spec.usedPctScale === "number" && Number.isFinite(spec.usedPctScale)
        ? spec.usedPctScale
        : 1
    const scaled = raw * scale
    return clampPct(spec.invert ? 100 - scaled : scaled)
  }
  const total = numAtPath(node, spec.totalPath)
  if (total == null || total <= 0) return null
  const used = spec.usedPath ? numAtPath(node, spec.usedPath) : null
  if (used != null) return clampPct((used / total) * 100)
  const remaining = spec.remainingPath ? numAtPath(node, spec.remainingPath) : null
  if (remaining != null) return clampPct((1 - remaining / total) * 100)
  return null
}

function resolveWindowLabelKey(
  labelKey: string | undefined,
  pluginId: string | undefined
): string | undefined {
  if (!labelKey) return undefined
  if (pluginId && !labelKey.startsWith("subscription.") && !labelKey.startsWith("plugin.")) {
    return `plugin.${pluginId}.${labelKey}`
  }
  return labelKey
}

function buildWindows(
  root: unknown,
  specs: WindowSpec[],
  now: number,
  pluginId?: string
): LimitsMeter[] {
  const meters: LimitsMeter[] = []
  for (const spec of specs) {
    // Select a discriminated array element first, so each window can pull from
    // a different tier (e.g. Zhipu's data.limits[] tagged per window).
    const node = spec.select ? selectElement(root, spec.select) : root
    if (node == null) continue
    const utilization = resolveUtilization(node, spec)
    if (utilization == null) continue
    meters.push(
      windowMeter(
        spec.id,
        resolveWindowLabelKey(spec.labelKey, pluginId),
        {
          utilization,
          resetAt: resolveReset(node, spec.resetAtPath, spec.resetUnit, now),
        },
        undefined,
        spec.label
      )
    )
  }
  return meters
}

function buildBalance(
  root: unknown,
  spec: BalanceExtract,
  ctx: { providerKey: string; providerAccountId: string; now: number }
): LimitsMeter | null {
  const scale = typeof spec.scale === "number" && Number.isFinite(spec.scale) ? spec.scale : 1
  const scaled = (n: number | null): number | undefined => (n == null ? undefined : n * scale)
  const total = scaled(numAtPath(root, spec.totalPath))
  const used = scaled(numAtPath(root, spec.usedPath))
  const remaining = scaled(numAtPath(root, spec.remainingPath))
  if (total === undefined && used === undefined && remaining === undefined) return null

  const snap: BalanceSnapshot = {
    fetchedAt: ctx.now,
    providerKey: ctx.providerKey,
    accountId: ctx.providerAccountId,
    kind: "credit",
    currency: spec.currency,
    unit: spec.unit ?? spec.currency,
    total,
    used,
    remaining,
    raw: (root && typeof root === "object" ? (root as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >,
  }
  return balanceMeter(snap)
}

function extractMeters(
  root: unknown,
  extract: DescriptorExtract,
  ctx: { providerKey: string; providerAccountId: string; now: number; pluginId?: string }
): LimitsMeter[] {
  if (extract.kind === "window") return buildWindows(root, extract.windows, ctx.now, ctx.pluginId)
  const meter = buildBalance(root, extract, ctx)
  return meter ? [meter] : []
}

/**
 * Run one descriptor against a resolved context. Returns a `ProviderLimits`
 * snapshot (meters or an `error`), or `null` when the source doesn't apply
 * (no token, no baseUrl, or an unrecognized response shape).
 */
/**
 * Resolve the request base for a descriptor. With `useBaseUrlOrigin` we take the
 * preset URL's scheme+host origin (so an `.../api/anthropic` relay preset still
 * hits a root-anchored quota path); otherwise the full trimmed baseUrl. Falls
 * back to `trimBase` if the URL can't be parsed.
 */
function requestBase(base: string, useOrigin: boolean | undefined): string {
  if (!useOrigin) return trimBase(base)
  try {
    return new URL(base).origin
  } catch {
    return trimBase(base)
  }
}

export async function runDescriptor(
  descriptor: RunnableDescriptor,
  ctx: LimitsSourceContext,
  options?: DescriptorRunOptions
): Promise<ProviderLimits | null> {
  if (!ctx.token) return null
  const base = ctx.baseUrl
  if (!base) return null

  const requestOrigin = requestBase(base, descriptor.request.useBaseUrlOrigin)
  const vars: DescriptorVars = {
    token: ctx.token,
    baseUrl: requestOrigin,
    providerAccountId: ctx.accountId,
  }
  const url = `${requestOrigin}${substitute(descriptor.request.path, vars)}`
  const extra = descriptor.request.headers ?? {}
  const hasAuthOverride = Object.keys(extra).some((k) => k.toLowerCase() === "authorization")
  const headers: Record<string, string> = { Accept: "application/json" }
  // Default to a bearer token unless the descriptor supplies its own Authorization.
  if (!hasAuthOverride) headers.Authorization = `Bearer ${ctx.token}`
  for (const [k, v] of Object.entries(extra)) {
    headers[k] = substitute(v, vars)
  }

  let body: string
  let status = 200
  try {
    if (options?.parser && ctx.authedRequest) {
      const response = await ctx.authedRequest({ url, method: "GET", headers })
      status = response.status
      body = response.body
      if (status < 200 || status >= 300) {
        const parsedError = runUsageParser(
          options.parser,
          {
            status,
            body,
            now: ctx.now,
            locale: options.locale ?? "en",
            providerId: descriptor.id,
          },
          {
            provider: descriptor.id,
            providerAccountId: ctx.accountId,
            accountLabel: ctx.accountLabel,
            pluginId: options.pluginId,
          }
        )
        if (parsedError) return parsedError
        return errorLimits(ctx, descriptor.id, `${status}: ${body}`)
      }
    } else {
      body = await ctx.authedGet(url, headers)
    }
  } catch (err) {
    return errorLimits(ctx, descriptor.id, err instanceof Error ? err.message : String(err))
  }

  if (options?.parser) {
    const parserResult = runUsageParser(
      options.parser,
      {
        status,
        body,
        now: ctx.now,
        locale: options.locale ?? "en",
        providerId: descriptor.id,
      },
      {
        provider: descriptor.id,
        providerAccountId: ctx.accountId,
        accountLabel: ctx.accountLabel,
        pluginId: options.pluginId,
      }
    )
    if (parserResult) return parserResult
  }

  if (!descriptor.extract) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }

  const meters = extractMeters(parsed, descriptor.extract, {
    providerKey: descriptor.id,
    providerAccountId: ctx.accountId,
    now: ctx.now,
    pluginId: options?.pluginId,
  })
  if (meters.length === 0) return null

  return {
    provider: descriptor.id,
    accountId: ctx.accountId,
    accountLabel: ctx.accountLabel,
    fetchedAt: ctx.now,
    meters,
  }
}

/** Project a declarative descriptor into a runnable `LimitsSource`. */
export function descriptorToSource(
  descriptor: RunnableDescriptor,
  options?: DescriptorRunOptions
): LimitsSource {
  return {
    key: descriptor.id,
    matches(q) {
      const { providerKey, baseUrlIncludes } = descriptor.match
      if (providerKey && q.providerKey) {
        const keys = Array.isArray(providerKey) ? providerKey : [providerKey]
        if (keys.includes(q.providerKey)) return true
      }
      if (baseUrlIncludes && q.baseUrl) {
        const needles = Array.isArray(baseUrlIncludes) ? baseUrlIncludes : [baseUrlIncludes]
        if (needles.some((n) => q.baseUrl!.includes(n))) return true
      }
      return false
    },
    fetch(ctx) {
      return runDescriptor(descriptor, ctx, options)
    },
  }
}
