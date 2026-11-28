import { z } from "zod"

import {
  isStartupDecision,
  type PluginHold,
  type StartupDecision,
} from "@cognia/logging/startup-policy"
import type { Transport } from "@/lib/tauri/transport-types"

/**
 * What a paired client reads about its Host's start (ADR-0260 §8).
 *
 * A paired client mirrors the Host's `plugins` rows, but what the Host holds
 * back at start lives in its startup policy, which no sync table carries. The
 * Host answers `recovery_startup_status` from its recovery controller (the
 * desktop) or its Brain supervisor (the headless server, which still answers
 * while the Brain is parked), and publishes {@link HOST_STARTUP_CHANGED_EVENT}
 * after every change. The answer is read-only: a paired client shows holds and
 * leaves the changes to the Host's own entries.
 *
 * The wire shape is `HostStartupStatus` in
 * `crates/cognia-companion/src/host_startup.rs`, trimmed there to what the
 * plugin page shows.
 */

export const HOST_STARTUP_STATUS_COMMAND = "recovery_startup_status"
export const HOST_STARTUP_CHANGED_EVENT = "recovery://startup-changed"

/** One plugin's hold in the Host's policy. */
export type HostPluginHold = Omit<PluginHold, "packageDigest" | "claimedBy">

export type HostBrainParkReason = "refused" | "safeBootFailed"

/** The headless Host's Brain, as its supervisor sees it. */
export interface HostBrainStartup {
  /** The supervisor stopped respawning it; it waits for an operator. */
  parked: boolean
  parkedReason?: HostBrainParkReason
  heldPlugins: number
  heldReplays: number
}

export interface HostStartupStatus {
  revision: number
  /** The policy file cannot be trusted: every start holds every user plugin. */
  untrusted: boolean
  /** What this start holds; absent before the Host's plugin runtime began. */
  current?: StartupDecision
  /** What the next start would hold, as the policy stands now. */
  next: StartupDecision
  plugins: Record<string, HostPluginHold>
  /** Only on a headless Host. */
  brain?: HostBrainStartup
}

const decisionSchema = z.custom<StartupDecision>(isStartupDecision)

const policyEntrySchema = z.enum([
  "shell",
  "tray",
  "launchArg",
  "cli",
  "socket",
  "boot",
  "automatic",
])

const holdSchema = z.object({
  state: z.enum(["skipOnce", "pendingQuarantine", "quarantined"]),
  setAt: z.number(),
  entry: policyEntrySchema,
  reasonCode: z.string(),
  version: z.string().optional(),
})

const statusSchema = z.object({
  revision: z.number().int().nonnegative(),
  untrusted: z.boolean(),
  current: decisionSchema.optional(),
  next: decisionSchema,
  plugins: z.record(z.string(), holdSchema),
  brain: z
    .object({
      parked: z.boolean(),
      parkedReason: z.enum(["refused", "safeBootFailed"]).optional(),
      heldPlugins: z.number().int().nonnegative(),
      heldReplays: z.number().int().nonnegative(),
    })
    .optional(),
})

/** The Host's answer, or `null` when it is not one this build can read. */
export function parseHostStartupStatus(value: unknown): HostStartupStatus | null {
  const parsed = statusSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export type HostStartupUnavailableReason =
  /** The Host predates the command. */
  | "outdated"
  /** The Host keeps no startup policy it can report. */
  | "noPolicy"
  /** The Host answered something this build cannot read. */
  | "malformed"

/** The Host cannot report its start, and why. Not a transport failure. */
export class HostStartupUnavailableError extends Error {
  constructor(readonly reason: HostStartupUnavailableReason) {
    super(`host startup status unavailable: ${reason}`)
    this.name = "HostStartupUnavailableError"
  }
}

/**
 * Ask the Host. Rejects with {@link HostStartupUnavailableError} when the Host
 * cannot say, and with the transport's own error when it could not be reached.
 */
export async function readHostStartupStatus(
  transport: Pick<Transport, "call">
): Promise<HostStartupStatus> {
  let answer: unknown
  try {
    answer = await transport.call(HOST_STARTUP_STATUS_COMMAND, {})
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === "unknown_command") throw new HostStartupUnavailableError("outdated")
    if (code === "startup_policy_unavailable") throw new HostStartupUnavailableError("noPolicy")
    throw error
  }
  const status = parseHostStartupStatus(answer)
  if (!status) throw new HostStartupUnavailableError("malformed")
  return status
}

/** What the plugin page says about the Host as a whole, beyond single plugins. */
export type HostStartupCondition =
  /** The policy file is untrusted: user plugins and interrupted work are held. */
  | "untrusted"
  /** The Brain was unhealthy in safe boot too and waits for an operator. */
  | "brainParked"
  /** The Host is running in safe or minimal mode. */
  | "safeBoot"
  /** This start holds every user plugin for another reason (a one-shot skip). */
  | "userPluginsHeld"
  /** The next start enters safe boot, though this one did not. */
  | "safeBootNext"

/** The conditions to show, most serious first; empty when the start is normal. */
export function hostStartupConditions(status: HostStartupStatus): HostStartupCondition[] {
  const conditions: HostStartupCondition[] = []
  if (status.untrusted) conditions.push("untrusted")
  if (status.brain?.parked) conditions.push("brainParked")
  // An untrusted file is why the start is minimal; saying both repeats it.
  if (status.untrusted) return conditions
  // Before the Host's plugin runtime claims a decision, the next one is the
  // one this start gets.
  const current = status.current ?? status.next
  const inSafeBoot = current.mode !== "normal"
  if (inSafeBoot) conditions.push("safeBoot")
  else if (current.skipUserPlugins) conditions.push("userPluginsHeld")
  if (!inSafeBoot && status.next.mode === "safe") conditions.push("safeBootNext")
  return conditions
}
