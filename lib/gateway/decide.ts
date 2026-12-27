/**
 * Resolve a gateway live-routing decision: run the same routing engine the
 * chat send path uses (difficulty router, real-time strategy, health /
 * circuit / budget) and return the pre-ordered candidate chain the gateway
 * should walk. An empty list tells the gateway to fall back to its snapshot.
 *
 * Pure-with-injected-engine: the engine factory is passed in so this is unit-
 * testable without the live stores.
 */

import { RoutingNoCandidatesError } from "@cognia/provider-routing/provider-routing-engine"
import type { ProviderRoutingEngine } from "@cognia/provider-routing/provider-routing-engine"
import type {
  RoutingCapabilityRequirements,
  RoutingTaskHints,
} from "@cognia/provider-types/auto-router"
import { withinBilling } from "@/lib/ai/routing/attempt-policy"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import type { GatewayAccountScope, GatewaySnapshotEntry } from "@/types/gateway"

export const GATEWAY_ROUTING_DEADLINE_MS = 800

export interface GatewayDecideRequest extends GatewayAccountScope {
  requestId: string
  model: string
  promptText?: string | null
  estimatedInputTokens?: number | null
  /** What the request body needs of a model, such as tools or vision. */
  requirements?: RoutingCapabilityRequirements | null
  taskHints?: RoutingTaskHints | null
  /** The caller asked for this request to stay on the user's own network. */
  localOnly?: boolean | null
  /** Gateway-derived affinity key (W1.3) — lets the routing engine's
   * session-affinity filter stick this conversation to one deployment. */
  sessionId?: string | null
  /** Per-provider in-flight upstream attempts the GATEWAY is currently running
   * (W1.2b). The renderer's own counter only tracks chat-plane turns, so
   * without this the `least-busy` strategy scores every provider at 0 for
   * gateway traffic and piles a concurrent burst onto a single deployment. */
  inFlight?: Record<string, number> | null
}

/**
 * Compute the ordered candidate entries for a decide request, under the routing
 * settings a chat turn follows. Returns `[]` when the model is neither `auto` nor
 * an alias (the gateway's snapshot resolution handles `provider:model` and bare
 * ids) or when every candidate is unavailable.
 */
export async function resolveGatewayDecision(
  req: GatewayDecideRequest,
  engine: ProviderRoutingEngine,
  settings: Parameters<typeof routingPolicy>[0],
  deadlineMs = GATEWAY_ROUTING_DEADLINE_MS
): Promise<GatewaySnapshotEntry[]> {
  const policy = routingPolicy(settings)
  let plan
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    plan = await Promise.race([
      engine.planRoute({
        surface: "gateway",
        selection:
          req.model.toLowerCase() === "auto"
            ? { kind: "auto" }
            : { kind: "alias", alias: req.model },
        ...policy,
        ...(req.localOnly
          ? { dataPolicy: { ...policy.dataPolicy, locality: "local-only" as const } }
          : {}),
        ...(req.requirements ? { requirements: req.requirements } : {}),
        ...(req.taskHints ? { taskHints: req.taskHints } : {}),
        ...(req.promptText ? { promptText: req.promptText } : {}),
        ...(req.estimatedInputTokens != null
          ? { estimatedInputTokens: req.estimatedInputTokens }
          : {}),
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("gateway-routing-deadline")), deadlineMs)
      }),
    ])
  } catch (err) {
    // Alias matched but every deployment is unavailable → empty = let the
    // gateway try its snapshot (which may still surface something).
    if (
      err instanceof RoutingNoCandidatesError ||
      (err instanceof Error && err.message === "gateway-routing-deadline")
    ) {
      return []
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
  const candidates = plan.mayChangePayer
    ? plan.orderedCandidates
    : withinBilling(settings, plan.orderedCandidates)
  return candidates.map(({ providerId, modelId }) => ({ providerId, modelId }))
}
