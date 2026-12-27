/**
 * Provider endpoint candidate collection, free probe comparison, and compare-and-swap updates.
 *
 * Normalizes allowlisted endpoints from settings, catalogs, and CCSwitch, ranks
 * reachability via free probes, and records reversible endpoint changes in Dexie.
 * A CCSwitch endpoint is only an address here: its own key stays in CCSwitch, and
 * the provider's key is not sent to it.
 */

import type {
  ProviderEndpointCandidate,
  ProviderEndpointCandidateSource,
  ProviderEndpointChange,
} from "@cognia/provider-types"
import type { CcswitchProvider } from "@/types/ccswitch"

import { getDb } from "@/lib/db/schema"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { FeatureCallCredentials } from "@cognia/agent-config-types"
import type { ProviderProbeResult } from "@cognia/provider-types"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import { configuredAddress, mayReceiveCredential } from "./connection"
import { ProviderDiagnosticError } from "./error"
import { runProviderProbe } from "./probe"

interface EndpointSourceInput {
  providerId: string
  current?: string
  catalog?: string[]
  user?: string[]
  ccswitch?: string[]
}

export function normalizeEndpoint(value: string): string | null {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    url.pathname = url.pathname.replace(/\/+$/, "") || "/"
    return url.toString().replace(/\/$/, url.pathname === "/" ? "/" : "")
  } catch {
    return null
  }
}

function candidateId(providerId: string, endpoint: string): string {
  return `${providerId}:${encodeURIComponent(endpoint)}`
}

/** Build the allowlisted endpoint set. No network/community discovery occurs here. */
export function collectProviderEndpointCandidates(
  input: EndpointSourceInput
): ProviderEndpointCandidate[] {
  const ordered: Array<[ProviderEndpointCandidateSource, string | undefined]> = [
    ["current", input.current],
    ...(input.catalog ?? []).map((url): [ProviderEndpointCandidateSource, string] => [
      "catalog",
      url,
    ]),
    ...(input.user ?? []).map((url): [ProviderEndpointCandidateSource, string] => ["user", url]),
    ...(input.ccswitch ?? []).map((url): [ProviderEndpointCandidateSource, string] => [
      "ccswitch",
      url,
    ]),
  ]
  const seen = new Set<string>()
  const candidates: ProviderEndpointCandidate[] = []
  for (const [source, raw] of ordered) {
    if (!raw) continue
    const url = normalizeEndpoint(raw)
    if (!url || seen.has(url)) continue
    seen.add(url)
    candidates.push({
      id: candidateId(input.providerId, url),
      providerId: input.providerId,
      url,
      source,
    })
  }
  return candidates
}

/** Extract sanitized HTTP(S) base URLs from CCSwitch provider entries matching `providerId`. */
export function extractCcswitchProviderEndpoints(
  providerId: string,
  providers: CcswitchProvider[]
): string[] {
  const aliases: Record<string, string[]> = {
    anthropic: ["anthropic", "claude"],
    openai: ["openai", "codex"],
    google: ["google", "gemini"],
  }
  const matchers = aliases[providerId] ?? [providerId]
  return providers.flatMap((provider) => {
    const identity = `${provider.id} ${provider.name} ${provider.kind ?? ""}`.toLowerCase()
    if (!matchers.some((matcher) => identity.includes(matcher.toLowerCase()))) return []
    const endpoint = provider.baseUrl?.trim()
    if (!endpoint) return []
    try {
      const url = new URL(endpoint)
      if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return []
      url.search = ""
      url.hash = ""
      return [url.toString().replace(/\/$/, "")]
    } catch {
      return []
    }
  })
}

interface EndpointDependencies {
  now: () => number
  randomUUID: () => string
}

const DEFAULT_DEPENDENCIES: EndpointDependencies = {
  now: Date.now,
  randomUUID: () => crypto.randomUUID(),
}

/**
 * Move a provider to another address if it is still at `expected`. Decided on
 * the row as it is when the write runs, and written like any other edit of the
 * row, so the models listed by the old address go with it.
 */
async function swapEndpoint(providerId: string, expected: string, next: string): Promise<void> {
  const { settings, setProviderConfig, updateCustomProvider } = useSettingsStore.getState()
  const isCustom = Boolean(settings?.customProviders?.some(({ id }) => id === providerId))
  const swap = (
    row: UserProviderSettings | CustomProviderSettings | undefined
  ): { baseURL: string | undefined } => {
    if (normalizeEndpoint(configuredAddress(providerId, row) ?? "") !== expected) {
      throw new ProviderDiagnosticError(
        "address-changed",
        "The provider endpoint changed after this diagnostic action."
      )
    }
    const customProviders = isCustom ? [row as CustomProviderSettings] : []
    const providerSettings = row && !isCustom ? { [providerId]: row } : {}
    if (!mayReceiveCredential(providerId, { providerSettings, customProviders }, next)) {
      throw new ProviderDiagnosticError(
        "key-for-other-address",
        `The key of provider ${providerId} was not entered for ${next}`,
        { address: expected }
      )
    }
    // The provider's own address is written as no address, as it was before.
    const shipped = normalizeEndpoint(configuredAddress(providerId, undefined) ?? "")
    return { baseURL: next === shipped ? undefined : next }
  }
  await (isCustom ? updateCustomProvider(providerId, swap) : setProviderConfig(providerId, swap))
}

/** Swap a provider's endpoint if it is still `expectedCurrentEndpoint`, and log the change. */
export async function applyProviderEndpoint(
  input: {
    providerId: string
    endpoint: string
    expectedCurrentEndpoint: string
  },
  dependencies: Partial<EndpointDependencies> = {}
): Promise<ProviderEndpointChange> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies }
  const endpoint = normalizeEndpoint(input.endpoint)
  const previous = normalizeEndpoint(input.expectedCurrentEndpoint)
  if (!endpoint || !previous) {
    throw new ProviderDiagnosticError(
      "invalid-address",
      "A valid HTTP(S) provider endpoint is required."
    )
  }
  await swapEndpoint(input.providerId, previous, endpoint)
  const change: ProviderEndpointChange = {
    id: deps.randomUUID(),
    providerId: input.providerId,
    previousEndpoint: previous,
    appliedEndpoint: endpoint,
    appliedAt: deps.now(),
  }
  await getDb().providerEndpointChanges.put(change)
  return change
}

/** Revert a previously recorded endpoint change if the provider still points at the applied URL. */
export async function rollbackProviderEndpoint(
  changeId: string,
  dependencies: Partial<EndpointDependencies> = {}
): Promise<ProviderEndpointChange> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies }
  const change = await getDb().providerEndpointChanges.get(changeId)
  if (!change) throw new Error(`Provider endpoint change ${changeId} was not found.`)
  if (change.rolledBackAt !== undefined) return change
  await swapEndpoint(change.providerId, change.appliedEndpoint, change.previousEndpoint)
  const rolledBack = { ...change, rolledBackAt: deps.now() }
  await getDb().providerEndpointChanges.put(rolledBack)
  return rolledBack
}

interface FreeEndpointTarget {
  id: string
  providerId: string
  endpoint: string
  modelId?: string
  credentialFingerprint: string
  capability: "probe"
  credentials: FeatureCallCredentials
  withoutKey?: boolean
}

/** Probe result and recommendation flag for one candidate endpoint in a free comparison. */
export interface ProviderEndpointProbeComparison {
  targetId: string
  endpoint: string
  probe: ProviderProbeResult
  /** Asked without the provider's key, so the result only says whether it answers. */
  withoutKey: boolean
  recommended: boolean
}

/**
 * Free comparison ranks network reachability/duration; recommendation adds
 * auth/capability gates, and never names an address the key was not entered for.
 */
export async function compareProviderEndpointsFree(
  targets: FreeEndpointTarget[],
  dependencies: {
    probe?: (target: FreeEndpointTarget) => Promise<ProviderProbeResult>
  } = {}
): Promise<ProviderEndpointProbeComparison[]> {
  const probe =
    dependencies.probe ??
    ((target: FreeEndpointTarget) =>
      runProviderProbe({
        providerId: target.providerId,
        protocol: target.credentials.protocol ?? "openai",
        baseURL: target.endpoint,
        apiKey: target.credentials.apiKey,
        headers: target.credentials.headers,
        model: target.modelId,
      }))
  const rows = await Promise.all(
    targets.map(async (target) => {
      const withoutKey = target.withoutKey === true
      const { reachable, durationMs, httpStatus, ...checks } = await probe(target)
      return {
        targetId: target.id,
        endpoint: target.endpoint,
        probe: withoutKey
          ? { reachable, durationMs, httpStatus, capabilityVerified: false }
          : { reachable, durationMs, httpStatus, ...checks },
        withoutKey,
        recommended: false,
      }
    })
  )
  rows.sort(
    (left, right) =>
      Number(right.probe.reachable) - Number(left.probe.reachable) ||
      left.probe.durationMs - right.probe.durationMs
  )
  const recommended = rows.find(
    (row) =>
      !row.withoutKey &&
      row.probe.reachable &&
      row.probe.authenticated !== false &&
      row.probe.capabilityVerified
  )
  if (recommended) recommended.recommended = true
  return rows
}
