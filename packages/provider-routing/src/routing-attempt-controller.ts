import type {
  RouteCandidate,
  RoutingPlan,
  RoutingReasonCode,
} from "@cognia/provider-types/auto-router"
import { deploymentKeyOfEntry } from "@cognia/provider-types/deployment"
import {
  TRANSIENT_ERROR_CLASSES,
  type ProviderErrorClass,
} from "@cognia/provider-types/error-class"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMappingEntry,
  type ModelMappingRetryPolicy,
  type ModelMappingSpecialFallbacks,
} from "@cognia/provider-types/model-mapping"

/** The rules one turn's attempts follow, the same on every surface. */
export interface RoutingAttemptPolicy {
  /** The user's switch. Off, the first attempt is the only one. */
  fallbackEnabled?: boolean
  /** Attempts that may be SENT after the first one. */
  maxFallbackAttempts?: number
  retryPolicy?: ModelMappingRetryPolicy
  specialFallbacks?: ModelMappingSpecialFallbacks
  /**
   * Whether this turn may move from `current` to `candidate` at all: data
   * policy, engine, sign-in kind, billing. A candidate it rejects is passed over
   * and costs no attempt. The first candidate is the plan's own choice and is
   * not asked about.
   */
  allows?: (candidate: ModelMappingEntry, current: ModelMappingEntry) => boolean
  /** Whether an allowed move ends on a metered key what a plan was paying for. */
  startsBilling?: (candidate: ModelMappingEntry, current: ModelMappingEntry) => boolean
  /** Whether `allows` left a candidate out for one reason: a key would pay instead of a plan. */
  keptOnPlan?: () => boolean
}

type FallbackChain = "main" | keyof ModelMappingSpecialFallbacks

/** Where a turn stands in its lists of candidates. Plain data, so a turn can resume from it. */
export interface RoutingAttemptCursor {
  /** The plan's own order, or the list its mapping keeps for one kind of failure. */
  chain: FallbackChain
  positions: Partial<Record<FallbackChain, number>>
  retriesByClass: Partial<Record<ProviderErrorClass, number>>
}

export interface RoutingAttemptResume {
  /** Attempts already sent after the first one. */
  fallbacksSent: number
  cursor?: RoutingAttemptCursor
  /** Output or a tool call of the current attempt reached the user. */
  committed?: boolean
}

/** Failures that go to their own list: a model like the first fails them the same way. */
const SPECIAL_CHAINS: Partial<Record<ProviderErrorClass, keyof ModelMappingSpecialFallbacks>> = {
  "context-window-exceeded": "contextWindowExceeded",
  "content-policy": "contentPolicy",
}

/**
 * Whether, and to which candidate, a turn may move on. Every routed surface
 * asks this one owner, so the switch, the kinds of failure, the retry budgets
 * and the rule against repeating visible work hold everywhere.
 */
export class RoutingAttemptController {
  private phase: "planned" | "inFlight" | "committed" | "ended" = "planned"
  /** Attempts handed to a provider, counting the current one. */
  private sent = 0
  private cursor: RoutingAttemptCursor = { chain: "main", positions: {}, retriesByClass: {} }
  /** The candidate the next one is compared with. */
  private last: RouteCandidate | null = null
  private lastSent: RouteCandidate | null = null

  constructor(
    private readonly plan: Pick<RoutingPlan, "orderedCandidates">,
    private readonly policy: RoutingAttemptPolicy = {},
    resume?: RoutingAttemptResume
  ) {
    if (!resume) return
    this.sent = resume.fallbacksSent + 1
    this.phase = resume.committed ? "committed" : "inFlight"
    this.cursor = resume.cursor
      ? copyCursor(resume.cursor)
      : { chain: "main", positions: { main: 0 }, retriesByClass: {} }
    this.last = this.at(this.cursor.chain)
  }

  /** Attempts sent after the first one. */
  get fallbacksSent(): number {
    return Math.max(0, this.sent - 1)
  }

  /** The state a resumed turn is built from. */
  snapshot(): RoutingAttemptCursor {
    return copyCursor(this.cursor)
  }

  current(): RouteCandidate | null {
    return this.phase === "ended" ? null : this.at(this.cursor.chain)
  }

  begin(): RouteCandidate | null {
    this.cursor.positions.main = 0
    return this.enter(this.at("main"))
  }

  /** Output or a tool call reached the user: the turn can never be replayed. */
  commit(): void {
    if (this.phase === "inFlight") this.phase = "committed"
  }

  get isCommitted(): boolean {
    return this.phase === "committed"
  }

  /** The turn is over, whatever ended it. */
  end(): null {
    this.phase = "ended"
    return null
  }

  /** The current candidate could not be sent. Costs no attempt. */
  skip(): RouteCandidate | null {
    if (this.phase !== "inFlight") return this.end()
    this.sent -= 1
    // Nothing was paid with it, so what the turn did pay with stays the measure.
    this.last = this.lastSent ?? this.last
    return this.fallbackAllowed() ? this.advance() : this.end()
  }

  /** The current attempt was sent and its provider failed. */
  fail(errorClass: ProviderErrorClass): RouteCandidate | null {
    if (this.phase !== "inFlight" || !this.fallbackAllowed()) return this.end()
    this.lastSent = this.last
    const special = SPECIAL_CHAINS[errorClass]
    if (special) {
      if (!this.policy.specialFallbacks?.[special]?.length) return this.end()
      this.cursor.chain = special
      return this.advance()
    }
    if (!TRANSIENT_ERROR_CLASSES.has(errorClass)) return this.end()
    const used = this.cursor.retriesByClass[errorClass] ?? 0
    const budget = this.policy.retryPolicy?.[errorClass]?.maxRetries
    if (budget !== undefined && used >= budget) return this.end()
    this.cursor.retriesByClass[errorClass] = used + 1
    return this.advance()
  }

  private fallbackAllowed(): boolean {
    const max = this.policy.maxFallbackAttempts ?? DEFAULT_ROUTING_CONFIG.maxFallbackAttempts
    return this.policy.fallbackEnabled !== false && max > 0 && this.sent <= max
  }

  private advance(): RouteCandidate | null {
    const current = this.last
    const { chain, positions } = this.cursor
    for (let next = (positions[chain] ?? -1) + 1; ; next += 1) {
      positions[chain] = next
      const candidate = this.at(chain)
      if (!candidate) return this.end()
      if (!current || (this.policy.allows?.(candidate, current) ?? true)) {
        return this.enter(candidate)
      }
    }
  }

  private enter(candidate: RouteCandidate | null): RouteCandidate | null {
    if (!candidate) return this.end()
    this.last = candidate
    this.sent += 1
    this.phase = "inFlight"
    return candidate
  }

  private at(chain: FallbackChain): RouteCandidate | null {
    const index = this.cursor.positions[chain] ?? 0
    if (chain === "main") return this.plan.orderedCandidates[index] ?? null
    const entry = this.policy.specialFallbacks?.[chain]?.[index]
    return entry
      ? {
          ...entry,
          deploymentId: deploymentKeyOfEntry(entry) ?? `${entry.providerId}::${entry.modelId}`,
          reasonCodes: [],
        }
      : null
  }
}

function copyCursor(cursor: RoutingAttemptCursor): RoutingAttemptCursor {
  return {
    chain: cursor.chain,
    positions: { ...cursor.positions },
    retriesByClass: { ...cursor.retriesByClass },
  }
}

/** Why a turn left its previous candidate, in the words the routing record uses. */
export function fallbackReasonOf(
  errorClass: ProviderErrorClass
): RoutingReasonCode | `fallback-transient:${ProviderErrorClass}` {
  if (errorClass === "context-window-exceeded") return "fallback-context"
  if (errorClass === "content-policy") return "fallback-content-policy"
  return `fallback-transient:${errorClass}`
}
