/**
 * Provider routing and response classification for external service capabilities.
 *
 * Selects the highest-priority eligible provider for an operation on a given
 * surface, enforces browser-fallback confirmation rules, classifies provider
 * response envelopes, and annotates reviewed read-only MCP tool alternatives.
 */

import type { McpCachedToolEntry, McpServer } from "@cognia/agent-config-types"
import { isToolPattern, matchesToolPattern } from "@/lib/mcp/tool-rules"
import { getExternalService, listExternalCapabilities } from "./catalog"

/** Parameters governing provider selection for an external service operation. */
export interface ResolveCapabilityRouteInput {
  pluginId: string
  serviceId: string
  operationId: string
  surface: "chat" | "workflow" | "inbox"
  preferredProviderId?: string
  unavailableProviderIds?: string[]
  /** Advisory order for eligible reads only. Explicit selection still wins. */
  reviewedReads?: ReadonlyMap<string, { quality: number; capabilityId: string }>
  browserFallbackConfirmed: boolean
}

/** Outcome of routing a capability request across a service's declared providers. */
export type CapabilityRouteResult =
  | { status: "resolved"; providerId: string; capabilityId: string }
  | {
      status: "confirmation-required"
      providerId: string
      capabilityId: string
      reason: "browser-fallback"
    }
  | {
      status: "unavailable"
      reason: "service-not-found" | "no-provider" | "fallback-disabled"
    }

/** Select the best available provider and capability for a service operation on a target surface. */
export function resolveCapabilityRoute(input: ResolveCapabilityRouteInput): CapabilityRouteResult {
  const registered = getExternalService(input.pluginId, input.serviceId)
  if (!registered) return { status: "unavailable", reason: "service-not-found" }

  const unavailable = new Set(input.unavailableProviderIds ?? [])
  const providers = registered.definition.providers
    .filter(
      (provider) =>
        provider.surfaces.includes(input.surface) &&
        provider.availability !== "vendor-pending" &&
        !unavailable.has(provider.id) &&
        (!input.reviewedReads || (provider.kind === "mcp" && input.reviewedReads.has(provider.id)))
    )
    .sort((left, right) => {
      if (left.id === input.preferredProviderId) return -1
      if (right.id === input.preferredProviderId) return 1
      const delta =
        (input.reviewedReads?.get(right.id)?.quality ?? 0) -
        (input.reviewedReads?.get(left.id)?.quality ?? 0)
      return delta || right.priority - left.priority
    })

  for (const provider of providers) {
    // Accepted cached candidates already carry the operation from a reviewed
    // rule. Live discovery may not have populated the capability catalog yet.
    const capability =
      input.reviewedReads?.get(provider.id) ??
      listExternalCapabilities({
        pluginId: input.pluginId,
        serviceId: input.serviceId,
        providerId: provider.id,
        operationId: input.operationId,
        surface: input.surface,
      })[0]
    if (!capability) continue

    if (provider.kind !== "browser" || input.preferredProviderId === provider.id) {
      return {
        status: "resolved",
        providerId: provider.id,
        capabilityId: capability.capabilityId,
      }
    }
    if (registered.definition.fallbackPolicy === "never") {
      return { status: "unavailable", reason: "fallback-disabled" }
    }
    if (!input.browserFallbackConfirmed) {
      return {
        status: "confirmation-required",
        providerId: provider.id,
        capabilityId: capability.capabilityId,
        reason: "browser-fallback",
      }
    }
    return {
      status: "resolved",
      providerId: provider.id,
      capabilityId: capability.capabilityId,
    }
  }

  return { status: "unavailable", reason: "no-provider" }
}

/** Classify the known envelope at the account boundary. Never reinterpret an
 * unknown provider's code field or turn a legitimate empty result into a retry. */
export function classifyIntegrationResponse(url: URL, status: number, body: unknown) {
  if (status === 202) return "pending"
  if (status === 204 || status === 205 || status === 304) return "empty"
  if (status === 429 || status >= 500) return "upstream_failed"
  if (status < 200 || status >= 300) return "rejected"
  if (body == null || body === "" || (Array.isArray(body) && !body.length)) return "empty"
  if (typeof body === "object") {
    const envelope = body as Record<string, unknown>
    if (
      (url.origin === "https://open.feishu.cn" || url.origin === "https://open.larksuite.com") &&
      url.pathname.startsWith("/open-apis/")
    ) {
      if (typeof envelope.code === "number" && envelope.code !== 0) return "upstream_failed"
      const data = envelope.data
      if (
        data &&
        typeof data === "object" &&
        "items" in data &&
        Array.isArray(data.items) &&
        !data.items.length
      )
        return "empty"
    }
    if (
      url.origin === "https://slack.com" &&
      url.pathname.startsWith("/api/") &&
      envelope.ok === false
    )
      return envelope.error === "invalid_arguments" ? "rejected" : "upstream_failed"
  }
  return "success"
}

/** Cached MCP tool entry annotated with reviewed read-route preference metadata. */
export interface ReviewedTool extends McpCachedToolEntry {
  reviewedRead?: { group: string; quality: number; preferred: boolean }
}

/** Derive hints only from Host-reviewed rules on the selected servers. The
 * model still chooses a real tool, which goes through the normal grant checks. */
export function withReviewedReadRoutes(
  servers: ReadonlyArray<Pick<McpServer, "name" | "managedBy" | "toolRiskRules">>,
  cached: Record<string, McpCachedToolEntry[]>,
  quality: (server: string, tool: string) => number
): Record<string, ReviewedTool[]> {
  const result: Record<string, ReviewedTool[]> = { ...cached }
  const groups = new Map<
    string,
    {
      pluginId: string
      serviceId: string
      operationId: string
      members: { providerId: string; tool: ReviewedTool; score: number }[]
    }
  >()
  for (const server of servers) {
    const owner = server.managedBy
    const name = server.name.trim()
    const list = cached[name]
    if (!owner || !Array.isArray(list) || !server.toolRiskRules?.length) continue
    const { pluginId, serviceId, providerId } = owner
    const provider = getExternalService(pluginId, serviceId)?.definition.providers.find(
      (p) => p.id === providerId
    )
    if (
      !provider ||
      provider.kind !== "mcp" ||
      provider.availability === "vendor-pending" ||
      !provider.surfaces.includes("chat")
    )
      continue
    result[name] = list.map((entry) => {
      const rule = server.toolRiskRules?.find((r) => matchesToolPattern(entry.name, r.pattern))
      if (
        rule?.risk !== "read" ||
        isToolPattern(rule.pattern) ||
        !rule.operationId?.trim() ||
        entry.annotations?.destructiveHint
      )
        return entry
      const operationId = rule.operationId
      const key = JSON.stringify([pluginId, serviceId, operationId])
      const group = groups.get(key) ?? { pluginId, serviceId, operationId, members: [] }
      const tool = { ...entry }
      group.members.push({ providerId, tool, score: quality(name, entry.name) })
      groups.set(key, group)
      return tool
    })
  }
  for (const [group, { pluginId, serviceId, operationId, members }] of groups) {
    if (members.length < 2 || new Set(members.map((m) => m.providerId)).size !== members.length)
      continue
    const route = resolveCapabilityRoute({
      pluginId,
      serviceId,
      operationId,
      surface: "chat",
      browserFallbackConfirmed: false,
      reviewedReads: new Map(
        members.map((m) => [m.providerId, { quality: m.score, capabilityId: m.tool.name }])
      ),
    })
    for (const { providerId, tool, score } of members) {
      tool.reviewedRead = {
        group,
        quality: score,
        preferred: route.status === "resolved" && route.providerId === providerId,
      }
    }
  }
  return result
}
