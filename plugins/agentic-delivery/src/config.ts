/**
 * The installation's settings. Pinned at run start by the host and validated
 * against `configSchema` there; `parseConfig` applies the defaults and the
 * same bounds again, because a handler must not trust a shape it did not check.
 */

export type DeliveryProfile = "pr-reviewed" | "merged"

export const DELIVERY_PROFILES: readonly DeliveryProfile[] = ["pr-reviewed", "merged"]

export interface DeliveryConfig {
  /** What closes a delivery: a person accepting the pull request, or its merge. */
  profile: DeliveryProfile
  /** Where a delivery's branch starts; empty means the remote's default branch. */
  baseRef: string
  /** Prefix of every delivery branch. */
  branchPrefix: string
  /** Engine attempts a delivery may start on its own before a person decides. */
  maxAttempts: number
  /** Check profiles every changeset head must pass, on top of the target's policy. */
  requiredChecks: string[]
  /** Hours until an unanswered decision is marked overdue (never answered for a person). */
  decisionDueHours: number
  /** How often waiting deliveries are looked at. */
  watchIntervalMs: number
}

export const DEFAULT_CONFIG: DeliveryConfig = {
  profile: "pr-reviewed",
  baseRef: "",
  branchPrefix: "cognia/delivery/",
  maxAttempts: 3,
  requiredChecks: [],
  decisionDueHours: 48,
  watchIntervalMs: 60_000,
}

const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const BRANCH_PREFIX = /^(?:[A-Za-z0-9._-]+\/)*$/

export const configSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    profile: {
      type: "string",
      title: "Completion",
      enum: [...DELIVERY_PROFILES],
      default: DEFAULT_CONFIG.profile,
      description:
        "pr-reviewed: a person accepting the pull request completes the delivery. merged: a person also merges it.",
    },
    baseRef: {
      type: "string",
      title: "Base branch",
      default: "",
      description: "The branch or ref a delivery starts from. Empty: the remote's default branch.",
    },
    branchPrefix: {
      type: "string",
      title: "Branch prefix",
      default: DEFAULT_CONFIG.branchPrefix,
      pattern: "^([A-Za-z0-9._-]+/)*$",
    },
    maxAttempts: {
      type: "integer",
      title: "Attempts before asking",
      description: "Engine attempts a delivery starts on its own; past this a person decides.",
      minimum: 1,
      maximum: 10,
      default: DEFAULT_CONFIG.maxAttempts,
    },
    requiredChecks: {
      type: "array",
      title: "Required checks",
      description: "Check profiles every head must pass before it is published.",
      items: { type: "string", pattern: CHECK_ID.source },
      maxItems: 20,
      default: [],
    },
    decisionDueHours: {
      type: "integer",
      title: "Decision due (hours)",
      description: "After this a pending decision is marked overdue. It is never answered for you.",
      minimum: 1,
      maximum: 720,
      default: DEFAULT_CONFIG.decisionDueHours,
    },
    watchIntervalMs: {
      type: "integer",
      title: "Watch interval (ms)",
      minimum: 30_000,
      maximum: 3_600_000,
      default: DEFAULT_CONFIG.watchIntervalMs,
    },
  },
} as const

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Expected an integer from ${min} to ${max}`)
  }
  return value
}

/** Defaults filled in; anything out of bounds throws, naming the field. */
export function parseConfig(raw: Record<string, unknown> | undefined): DeliveryConfig {
  const value = raw ?? {}
  const field = <T>(name: string, read: () => T): T => {
    try {
      return read()
    } catch (error) {
      throw new Error(`Invalid ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const profile = field("profile", () => {
    const candidate = value.profile ?? DEFAULT_CONFIG.profile
    if (!DELIVERY_PROFILES.includes(candidate as DeliveryProfile)) {
      throw new Error(`expected one of ${DELIVERY_PROFILES.join(", ")}`)
    }
    return candidate as DeliveryProfile
  })
  const baseRef = field("baseRef", () => {
    const candidate = value.baseRef ?? ""
    const ref = typeof candidate === "string" ? candidate.trim() : null
    if (ref === null || ref.length > 200 || /\s|\.\.|^-/.test(ref)) {
      throw new Error("expected a git ref")
    }
    return ref
  })
  const branchPrefix = field("branchPrefix", () => {
    const candidate = value.branchPrefix ?? DEFAULT_CONFIG.branchPrefix
    if (typeof candidate !== "string" || candidate.length > 80 || !BRANCH_PREFIX.test(candidate)) {
      throw new Error("expected path segments ending in '/'")
    }
    return candidate
  })
  const requiredChecks = field("requiredChecks", () => {
    const candidate = value.requiredChecks ?? []
    if (
      !Array.isArray(candidate) ||
      candidate.length > 20 ||
      !candidate.every((id) => typeof id === "string" && CHECK_ID.test(id))
    ) {
      throw new Error("expected check profile ids")
    }
    return [...new Set(candidate as string[])]
  })
  return {
    profile,
    baseRef,
    branchPrefix,
    maxAttempts: field("maxAttempts", () =>
      integer(value.maxAttempts, DEFAULT_CONFIG.maxAttempts, 1, 10)
    ),
    requiredChecks,
    decisionDueHours: field("decisionDueHours", () =>
      integer(value.decisionDueHours, DEFAULT_CONFIG.decisionDueHours, 1, 720)
    ),
    watchIntervalMs: field("watchIntervalMs", () =>
      integer(value.watchIntervalMs, DEFAULT_CONFIG.watchIntervalMs, 30_000, 3_600_000)
    ),
  }
}
