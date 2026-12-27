/**
 * What will actually run the next turn, as one value.
 *
 * Before this module the answer lived in three persisted fields that could
 * disagree (`runtime`, `externalAgentId`, `externalHostConfig` on
 * `agent-runtime-store`), and the composer chip carried ~40 lines of repair
 * effects whose only job was to reconcile them. A single ref removes the
 * disagreement by construction: there is one field, and it names one lane.
 *
 * The three lanes are genuinely different in kind, which is why this is a union
 * and not an id plus a flag:
 *
 *   - `builtin`  runs inside the bundled Node sidecar, on the engine the
 *                thread chose: Claude Code (`claude-agent-sdk`) or Cognia's
 *                own loop (`ai-sdk`). The engine is chosen, never derived from
 *                the model's provider (ADR-0268 §9).
 *   - `external` runs a locally configured agent process (Codex, Claude Code,
 *                Gemini CLI, a plugin-contributed protocol) on this machine.
 *   - `host`     runs a configuration the PAIRED HOST owns. A local agent
 *                needs a shell that can spawn a process, and a browser tab is
 *                not one, so this is not interchangeable with `external`.
 */

import type {
  AgentRuntimeRef,
  BuiltinEngine,
  CharacterRuntimeBinding,
} from "@cognia/agent-config-types"

export type { AgentRuntimeRef, BuiltinEngine } from "@cognia/agent-config-types"

/** The builtin lane: Claude Code or the Cognia loop, in the bundled sidecar. */
export type BuiltinRuntimeRef = Extract<AgentRuntimeRef, { kind: "builtin" }>

/** The builtin lane on one engine. */
export function builtinRuntimeRef(engine: BuiltinEngine): BuiltinRuntimeRef {
  return { kind: "builtin", engine }
}

/** The sidecar engine an execution adapter id names, if it names one. */
export function builtinEngineOf(adapter: string | null | undefined): BuiltinEngine | undefined {
  return adapter === "claude-agent-sdk" || adapter === "ai-sdk" ? adapter : undefined
}

/**
 * Claude Code talks to this provider itself. Every other provider reaches it
 * through the local gateway, which speaks Anthropic to Claude Code and the
 * provider's own protocol upstream.
 */
export function claudeCodeServesNatively(providerId: string | undefined): boolean {
  return (providerId ?? "anthropic") === "anthropic"
}

/**
 * The engine a turn runs on when no thread chose one: a bot reply, a workflow
 * node, a scheduled task, the CLI's built-in backend. Claude Code takes the
 * providers it serves natively and the Cognia loop takes the rest. A chat
 * thread always names its engine (`AgentRuntimeRef.engine`) and never asks.
 */
export function defaultEngineForProvider(providerId: string | undefined): BuiltinEngine {
  return claudeCodeServesNatively(providerId) ? "claude-agent-sdk" : "ai-sdk"
}

/**
 * Which of the person's compaction settings reach a runtime (ADR-0268). An
 * agent's binding (`CharacterRuntimeBinding`) may leave the builtin engine to
 * the thread; a thread's `AgentRuntimeRef` always names it.
 *
 * - `all`: Cognia's own loop compacts with every setting. Also when the engine
 *   is not chosen: the thread picks it, and it may pick that one.
 * - `threshold`: Claude Code compacts its own conversation and takes only the
 *   switch and the trigger threshold.
 * - `none`: an external agent or a Host's configuration compacts by its own
 *   rules; none of the settings reach it.
 */
export type CompactionControls = "all" | "threshold" | "none"

export function compactionControlsFor(
  runtime: CharacterRuntimeBinding | undefined
): CompactionControls {
  if (!runtime) return "all"
  if (runtime.kind !== "builtin") return "none"
  return runtime.engine === "claude-agent-sdk" ? "threshold" : "all"
}

/**
 * Stable string form, used as the radio value, the test id suffix and the
 * telemetry label. Deliberately lossy for `host` (the revision and generation
 * are not in the key), so nothing may reconstruct a ref by parsing a key. Look
 * the descriptor up with {@link findRuntimeByKey} instead.
 */
export function runtimeRefKey(ref: AgentRuntimeRef): string {
  switch (ref.kind) {
    case "builtin":
      return `builtin:${ref.engine}`
    case "external":
      return `external:${ref.agentId}`
    case "host":
      return `host:${ref.configId}`
  }
}

/** Same lane AND same target. Revision changes do not make two refs different. */
export function isSameRuntimeRef(a: AgentRuntimeRef, b: AgentRuntimeRef): boolean {
  return runtimeRefKey(a) === runtimeRefKey(b)
}

/**
 * Where the agent behind one row is configured.
 *
 * `both` is the row that used to be two. A configuration copied to the paired
 * Host stayed in this shell's own store as well, and the catalog listed each
 * copy as an unrelated agent: same name, same protocol, same binary, one under
 * "External agents" and one under "Host-owned agents". On a browser paired to
 * a headless Host they even start the process on the SAME machine, so nothing
 * on the row told them apart. They are now one row that says where it runs.
 */
export type AgentRuntimePlacement = "local" | "host" | "both"

/** One selectable row in the runtime catalog. */
export interface AgentRuntimeDescriptor {
  ref: AgentRuntimeRef
  key: string
  group: "builtin" | "external" | "host"
  /**
   * Which stores hold this agent. Absent on the builtin lane, which is neither.
   */
  placement?: AgentRuntimePlacement
  /**
   * The other ref a `both` row could also run on, so a caller that wants the
   * lane this row did NOT pick can still reach it without re-deriving the
   * pairing. `ref` is the one a click selects.
   */
  alternateRef?: AgentRuntimeRef
  /** User-authored name. Absent for the builtin lane, which is translated. */
  name?: string
  /** i18n key for the row title. Present only where the name is ours to write. */
  nameKey?: string
  /** i18n key for the row's sub-label. */
  descriptionKey?: string
  /** Wire protocol shown as a badge (`ACP`, `CODEX-APP-SERVER`, …). */
  protocolLabel?: string
  /** Brand icon id for the row glyph. */
  brandId?: string
  /**
   * The external-agent preset this row was created from (`metadata.preset`), so
   * a caller asking "which configured agent is a Codex?" reads one field
   * instead of unwrapping each configuration again. Absent on the builtin lane
   * and on an agent configured by hand.
   */
  presetId?: string
  /**
   * Why this row cannot execute at all, derived from configuration alone, so it
   * is authoritative now and the row is not selectable.
   */
  blockedReason?: string
  /**
   * A block that may clear itself (a plugin adapter that has not registered
   * yet). The row still renders disabled, but a persisted selection pointing at
   * it must NOT be rewritten: doing that reset the user's plugin-backed agent
   * to the default on every restart.
   */
  blockTransient?: boolean
  /**
   * Unavailable on the current execution shell (for example, Claude Code in a
   * standalone browser or mobile webview without a paired Host). The row
   * renders disabled and cannot be newly picked, while a thread row that
   * already stored this engine preserves its intent across reconnect instead
   * of triggering a deleted-agent repair loop.
   */
  platformRestricted?: boolean
  /**
   * What the last real contact found (failed connect, pending sign-in, bad
   * health probe). History, not a verdict, so it warns and never blocks.
   */
  warning?: string
}

/** Look a descriptor up by its {@link runtimeRefKey}. */
export function findRuntimeByKey(
  descriptors: readonly AgentRuntimeDescriptor[],
  key: string
): AgentRuntimeDescriptor | undefined {
  return descriptors.find((descriptor) => descriptor.key === key)
}
