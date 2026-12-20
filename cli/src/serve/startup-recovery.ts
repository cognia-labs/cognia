/**
 * The headless Node backend's side of the startup policy (ADR-0260 §4–§5).
 *
 * `cognia-server` owns the policy. Before it spawns a Brain it claims this
 * start's decision and hands it over in `COGNIA_STARTUP_DECISION`, with the
 * directory the activation log lives in as `COGNIA_RECOVERY_DIR`. The Brain:
 *
 * - admits plugins with that decision and appends an activation mark around
 *   each one, so a start that dies or hangs inside a plugin names it;
 * - publishes the boot replay gate (`recovery.boot`) before any runtime
 *   starts, and opens it when the server says the held work was released
 *   (`recovery://boot`);
 * - reports how many plugins and replays this start holds in its pongs, for
 *   `/readyz` and `cognia-server recovery status`.
 *
 * The server, not the Brain, spends the start's one-shot skips once the
 * required runtimes report up, so the port's `finish` does nothing here.
 * A Brain spawned without a decision (a person Brain, a server that keeps no
 * policy) admits everything and publishes no gate, so replays run.
 */

import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

import { z } from "zod"

import type { ActivationMark, StartupDecision } from "@cognia/logging/startup-policy"
import { admitPlugin, type StartupAdmissionPort } from "@/lib/plugin/core/startup-admission"
import { publishTopic, readTopic } from "@/lib/runtime/topics"
import type { PluginSource } from "@cognia/plugin-contract/types/plugin/index"
import type { BootReplayGateTopic } from "@/types/recovery/events"

/** The decision this start claimed, as JSON. Set only by the supervisor. */
export const STARTUP_DECISION_ENV = "COGNIA_STARTUP_DECISION"
/** Where this start appends its activation marks. */
export const RECOVERY_DIR_ENV = "COGNIA_RECOVERY_DIR"
/** The server's word that the held work was released. */
export const RECOVERY_BOOT_EVENT = "recovery://boot"
/** The activation log the server attributes a failed start from. */
export const ACTIVATION_LOG_FILE = "plugin-activations.ndjson"

const skippedPluginSchema = z.object({
  pluginId: z.string().min(1),
  state: z.enum(["skipOnce", "pendingQuarantine", "quarantined", "launchArg"]),
  reasonCode: z.string(),
  version: z.string().optional(),
  packageDigest: z.string().optional(),
})

// The fields admission and the gate read. Everything else the native
// decision carries passes through untouched.
const decisionSchema = z
  .object({
    bootId: z.string().min(1),
    revision: z.number().int().nonnegative(),
    mode: z.enum(["normal", "safe", "minimal"]),
    skipUserPlugins: z.boolean(),
    skipUserPluginsReason: z
      .enum(["safeBoot", "oneShot", "launchArg", "minimal", "keptOff"])
      .optional(),
    plugins: z.array(skippedPluginSchema),
    isolate: z.array(z.string()).optional(),
    replaysHeld: z.boolean(),
  })
  .passthrough()

/** What the server handed this start. */
export interface BrainStartup {
  decision: StartupDecision
  /** Where activation marks go; `null` when the server named no directory. */
  recoveryDir: string | null
  /**
   * The handed decision could not be read, so this start holds every user
   * plugin and all interrupted work, as an untrusted policy would.
   */
  unreadable?: string
}

/**
 * A start whose decision cannot be read holds what an untrusted policy holds
 * (ADR-0260 §3): every user plugin and every replay. It has no boot id, so no
 * activation is marked and the server attributes nothing to it.
 */
function untrustedDecision(): StartupDecision {
  return {
    bootId: "",
    revision: 0,
    mode: "minimal",
    skipUserPlugins: true,
    skipUserPluginsReason: "minimal",
    plugins: [],
    replaysHeld: true,
  }
}

/** Read this start's decision from the environment; `null` when it has none. */
export function readBrainStartup(
  env: Readonly<Record<string, string | undefined>>
): BrainStartup | null {
  const raw = env[STARTUP_DECISION_ENV]
  if (raw === undefined || raw === "") return null
  const recoveryDir = env[RECOVERY_DIR_ENV] || null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      decision: untrustedDecision(),
      recoveryDir,
      unreadable: `not JSON (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  const result = decisionSchema.safeParse(parsed)
  if (!result.success) {
    return {
      decision: untrustedDecision(),
      recoveryDir,
      unreadable: result.error.issues
        .map((issue) => `${issue.path.join(".") || "decision"}: ${issue.message}`)
        .join("; "),
    }
  }
  return { decision: result.data as StartupDecision, recoveryDir }
}

/** The appender the port writes marks through (tests inject one). */
export type MarkWriter = (file: string, line: string) => Promise<void>

const appendMark: MarkWriter = async (file, line) => {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  // One small append per mark, no sync: the line has to survive this process
  // dying, which the page cache already guarantees (same rule as the native
  // writer in `startup_policy_store.rs`).
  await appendFile(file, line, { mode: 0o600 })
}

/**
 * The plugin manager's admission port for this start. Marks are appended to
 * the activation log in the native writer's format; `finish` is the server's.
 */
export function brainStartupAdmission(
  startup: BrainStartup,
  write: MarkWriter = appendMark
): StartupAdmissionPort {
  const file = startup.recoveryDir ? path.join(startup.recoveryDir, ACTIVATION_LOG_FILE) : null
  return {
    decision: startup.decision,
    async mark(mark: ActivationMark) {
      if (!file) return
      await write(file, `${JSON.stringify(mark)}\n`)
    },
    // The server spends the one-shots when the required runtimes report up.
    async finish() {},
  }
}

/** The boot replay gate this start publishes before its runtimes start. */
export function bootGateFor(decision: StartupDecision): BootReplayGateTopic {
  if (!decision.replaysHeld) return { allowed: true }
  // No `resume` here: the Brain has no local person to ask. Held work is
  // released through `cognia-server recovery resume-tasks`.
  return { allowed: false, reason: decision.mode === "minimal" ? "minimal" : "safeBoot" }
}

/** The bridge's event seam, as `BridgeClient.listen` offers it. */
export interface BootGateBridge {
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>
}

/**
 * Publish this start's gate and open it when the server releases the held
 * work. Listen before the bridge connects: the server tells a Brain whose
 * work was released before its hello right after that hello.
 */
export async function installBrainBootGate(
  decision: StartupDecision,
  bridge: BootGateBridge
): Promise<() => void> {
  const gate = bootGateFor(decision)
  publishTopic("recovery.boot", gate)
  if (gate.allowed) return () => {}
  return bridge.listen<unknown>(RECOVERY_BOOT_EVENT, ({ payload }) => {
    const released =
      typeof payload === "object" &&
      payload !== null &&
      (payload as { replaysHeld?: unknown }).replaysHeld === false
    if (released && !readTopic("recovery.boot")?.allowed) {
      publishTopic("recovery.boot", { allowed: true })
    }
  })
}

/** One plugin the runtime knows, as admission reads it. */
export interface HeldPluginSubject {
  manifest: { id: string }
  source: PluginSource
}

/** What this start holds right now, for the pong. */
export interface StartupHoldCounts {
  plugins: number
  replays: number
}

/**
 * Count the known plugins this start's decision holds back and the items the
 * boot replay entries hold while the gate is shut.
 */
export function startupHoldCounts(
  decision: StartupDecision,
  plugins: Iterable<HeldPluginSubject>
): StartupHoldCounts {
  let heldPlugins = 0
  for (const plugin of plugins) {
    if (!admitPlugin(decision, { id: plugin.manifest.id, source: plugin.source }).admitted) {
      heldPlugins += 1
    }
  }
  let replays = 0
  for (const count of Object.values(readTopic("recovery.bootReplayHolds") ?? {})) {
    replays += count ?? 0
  }
  return { plugins: heldPlugins, replays }
}
