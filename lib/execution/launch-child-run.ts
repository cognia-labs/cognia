/**
 * `launchChildRun`: the one way to start a child run (ADR-0252 §3).
 *
 * Every asynchronous child of a run is one `executionRuns` row linked to its
 * parent by `parentRunId`. The launcher writes that row, links it, starts the
 * engine, settles the row from the engine's outcome and records how long the
 * dispatch took. Callers keep only their own policy (a Squad delegation's
 * approval, depth and cycle checks run as guards before this).
 *
 * Four targets, two kinds of engine:
 *
 *   agent      `executeAgent` (kernel), or an engine the caller drives
 *              itself (`dispatch_agent`'s retrying dispatch), a `job` row
 *              written here either way.
 *   external   `ExternalAgentManager.execute` (kernel), placed on an always-on
 *              Host first (ADR-0224), a `job` row written here.
 *   twin       the `twin-answer` port, a `job` row written here.
 *   squad      the `squad-launch` port. A Squad run writes its own `team` row
 *              in the transaction that writes its durable record, so the
 *              launcher hands it the parent instead of writing a row first.
 *
 * Stop: while its engine runs, a `job` child's stop is registered under its
 * run id (`run-stops.ts`), which the `job` run-control handler and the tree
 * stop (`stopRunTree`) reach. A Squad child is a `team` run, stopped by the
 * `team` handler like any Squad run.
 *
 * Order: the row is written, and only then is the engine started or the run
 * registered with the background-agent manager (its `backgroundTasks` entry
 * carries the result to deliver, never the run's identity or parent). The
 * launcher is the only writer of these rows: no bridge projects them back.
 * A run whose host stopped before it settled is settled `cancelled` by the
 * renderer's recovery: through its outbox entry when it has one
 * (`interruptRendererBackgroundTasksOnBoot`), otherwise through the ownership
 * claim held while it runs (`child-run-ownership.ts`).
 *
 * Capability grants (ADR-0198) customise the run. Each engine says which grant
 * fields it applies. A grant that sets a field the engine would ignore is
 * refused before anything is written: a grant that quietly does nothing is a
 * widening the caller did not see.
 *
 * Nothing here carries the prompt or the answer into the journal or the span.
 * The text and the error are handed back to the caller in the outcome.
 */

import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import { emitFinishedSpan } from "@cognia/agent-trace/emitter"
import {
  foldCapabilityGrants,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentEffortLevel } from "@cognia/plugin-contract/types/agent-config/agent-modes"
import type { SpanSurface } from "@cognia/plugin-contract/types/agent-trace/span"
import type {
  ChildRunOutcome,
  ChildRunWaitingState,
  StartedChildEngine,
} from "@/types/execution/child-run"
import {
  meetRunAuthority,
  type ExecutionRun,
  type RunAuthorityV1,
  type ActingIdentityV1,
} from "@cognia/plugin-contract/types/execution/run"
import { getDb } from "@/lib/db/schema"
import type { BackgroundAgentKind } from "@/lib/ai/agent/background-agent-manager"
import { getExecutionRun, appendRunObservation } from "@/lib/db/execution-runs"
import { loadPort } from "@/lib/modules/ports"
import {
  finishToolExecutionRun,
  startToolExecutionRun,
  type LocalPersonRun,
} from "./acting-authority"
import { registerRunStop, type RunStop } from "./run-stops"
import { readCallerSession } from "./run-tree"
import { CHILD_RUN_LAUNCHER_MARK, holdChildRunOwnership } from "./child-run-ownership"
import { resolveRunAuthority, RunAuthorityError, type RunAuthorityRefusal } from "./run-authority"

/** Registers the child in the Job Center, where a person can see and cancel it. */
export interface ChildRunBackgroundRegistration {
  /** The Job Center's label for the run. An id or a fixed phrase, never free text. */
  label: string
  kind: BackgroundAgentKind
}

/**
 * An agent run the caller drives itself, because how it runs is the caller's
 * own policy: `dispatch_agent`'s retries, subtree budget, deadline, approval
 * route and Job Center journal (`lib/ai/agent/execution/delegation/dispatch-run.ts`). The
 * launcher still writes the row, links the parent, settles the row from the
 * returned outcome and records the dispatch; a stop aborts `signal`. It
 * applies no grant: the caller resolved the run's configuration itself.
 */
export interface ChildRunCallerEngine {
  run(
    signal: AbortSignal,
    executionIdentity: { runId: string; sessionId?: string }
  ): Promise<ChildRunOutcome>
}

export type ChildRunTarget =
  | {
      kind: "agent"
      prompt: string
      systemPrompt?: string
      /** Run as this agent profile (ADR-0199 variants apply). */
      characterId?: string
      /** `false` runs the tool-less channel. */
      toolsEnabled?: boolean
      /** The directory the agent works in. */
      cwd?: string
      background?: ChildRunBackgroundRegistration
    }
  | {
      kind: "agent"
      engine: ChildRunCallerEngine
      /** The agent's id for the dispatch span (a subagent id). Never free text. */
      label: string
    }
  | {
      kind: "external"
      /** The external agent's id (`claude-code`, `codex`, …). */
      agentId: string
      prompt: string
      systemPrompt?: string
      workingDirectory?: string
      /** The engine's own deadline. Defaults to ten minutes. */
      timeoutMs?: number
    }
  | {
      kind: "twin"
      twinId: string
      question: string
      systemPrompt?: string
      background?: ChildRunBackgroundRegistration
    }
  | {
      kind: "squad"
      squadId: string
      /** The Squad the caller brings, saved under `squadId` only when the run starts. */
      definition?: AgentTeam
      brief: string
      /** Gate-policy origin (`"delegation"`, `"room"`, …). */
      origin: string
      ultracode?: boolean
    }

export type ChildRunTargetKind = ChildRunTarget["kind"]

export interface LaunchChildRunInput {
  /** A requested restriction, met with Host-held parent authority. */
  authority?: RunAuthorityV1
  actingIdentity?: ActingIdentityV1
  /** The run this one is a child of. */
  parentRunId?: string
  /**
   * The delegation the child does work for (`execution:delegation:<id>`).
   * When set it is the parent: a delegation's attempts are its children.
   */
  delegationRunId?: string
  /**
   * Host journal recovery only: a pruned parent becomes an observed root.
   * New launches omit this flag and still refuse a missing claimed parent.
   */
  missingParent?: "refuse" | "unparented"
  /** Host journal id of the previous attempt; its persisted caps survive recovery. */
  recoveryRunId?: string
  target: ChildRunTarget
  grants?: readonly AgentCapabilityGrantV1[]
  /** The conversation the child belongs to. Defaults to the parent's. */
  sessionId?: string
  /** The row's title. An id or a fixed phrase, never the prompt. */
  title: string
  /** The child's own id. Defaults to a fresh one; a Squad run mints its own. */
  childId?: string
  /**
   * The child is a conversation of its own, such as an attempt at a board task
   * (ADR-0288 §1). Its row is an `agent-turn`, which a person can steer as well
   * as stop, written under the id its owner recorded first. The conversation is
   * named by `bindToolExecutionRunSession` once it exists. Default: a `job` row.
   */
  turn?: {
    runId: string
    /** What the row projects, so a list shows the two once. Defaults to the run. */
    sourceId?: string
    projectId?: string
    /** A schedule admitted it. Without a parent only: a child keeps its parent's admission. */
    schedule?: { authorization?: LocalPersonRun }
  }
  /** Where the dispatch span is reported. */
  surface?: SpanSurface
  /** Stops the child. Before the engine starts, nothing starts. */
  signal?: AbortSignal
  /**
   * Whether the launcher waits for the outcome, so that the turn it works for
   * may lend the child its place in a provider's limit. Defaults to true, and to
   * false for a child registered as background work.
   */
  awaited?: boolean
  /**
   * How a run-control stop of this child stops it, when that is more than
   * aborting `signal` (`dispatch_agent` records the cancellation in its
   * background outbox first). Registered under the child's run id for as long
   * as its engine runs (`run-stops.ts`). Defaults to the engine's own stop, or
   * the background-agent manager's cancel for a child registered there.
   */
  stop?: RunStop
}

export type LaunchChildRunRefusal =
  | RunAuthorityRefusal
  /** The named parent has no row. A child is never linked to nothing. */
  | "parent_not_found"
  /** A grant sets a field this target's engine does not apply. */
  | "grant_not_honoured"
  /** No module provides the target's engine on this host. */
  | "engine_unavailable"
  /** The engine refused to start. See `detail`. */
  | "engine_refused"
  /** The child's row could not be written. Nothing was started. */
  | "journal_failed"
  /** The signal was aborted before anything was written. */
  | "cancelled"

export type LaunchChildRunResult =
  | {
      started: true
      childId: string
      executionRunId: string
      /** Settles once the engine is done and the row is settled. Never rejects. */
      outcome: Promise<ChildRunOutcome>
    }
  | { started: false; reason: LaunchChildRunRefusal; detail?: string }

const DEFAULT_EXTERNAL_TIMEOUT_MS = 600_000

/** The row id of a child the launcher writes itself. */
export function childJobExecutionRunId(childId: string): string {
  return `execution:job:${childId}`
}

type GrantField = Exclude<keyof AgentCapabilityGrantV1, "schemaVersion" | "source">

/** The grant fields a grant actually sets. */
export function grantFieldsSet(grant: AgentCapabilityGrantV1): GrantField[] {
  return (Object.keys(grant) as (keyof AgentCapabilityGrantV1)[]).filter(
    (key): key is GrantField =>
      key !== "schemaVersion" && key !== "source" && grant[key] !== undefined
  )
}

interface ResolvedChildGrantPlan {
  authority?: RunAuthorityV1
  instructions?: string[]
  model?: string
  effort?: AgentEffortLevel
  maxBudgetUsd?: number
}

function intersectLists(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): string[] | undefined {
  if (!a) return b ? [...b] : undefined
  if (!b) return [...a]
  const keep = new Set(b)
  return a.filter((id) => keep.has(id))
}

function hasAuthorityCaps(authority: RunAuthorityV1 | undefined): boolean {
  return Boolean(
    authority && Object.keys(authority).some((key) => !["schemaVersion", "caps"].includes(key))
  )
}

/**
 * Compile ADR-0198 capability grants for `target`.
 *
 *   - `agent` / `twin`: passed straight to `executeAgent` → `resolveSendOptions`
 *     which honours every field.
 *   - Caller-driven `engine`: applies no grant; any non-empty grant refuses.
 *   - `external` / `squad`: narrowing sub-fields compile into `RunAuthorityV1`
 *     (for protocol-level fail-closed validation against the target engine),
 *     additive/selection fields that the engine can honour (`instructions`,
 *     `effort`, `maxBudgetUsd`, plus `model` on `external`) are extracted, and
 *     any unhonourable field or sub-field (`provider`, `tools.add`,
 *     `mcpServers.add`, unanchored `remove`, `knowledgeBases.add`, `model` on
 *     `squad`) fails closed before anything is written.
 */
function resolveChildGrants(
  target: ChildRunTarget,
  grants: readonly AgentCapabilityGrantV1[]
): { ok: true; plan: ResolvedChildGrantPlan } | { ok: false; unhonoured: string[] } {
  if ("engine" in target) {
    const set = [...new Set(grants.flatMap(grantFieldsSet))]
    return set.length > 0 ? { ok: false, unhonoured: set } : { ok: true, plan: {} }
  }
  if (target.kind === "agent" || target.kind === "twin") {
    return { ok: true, plan: {} }
  }
  const folded = foldCapabilityGrants(grants)
  if (!folded) return { ok: true, plan: {} }

  const unhonoured: string[] = []
  if (folded.provider !== undefined) unhonoured.push("provider")
  if (target.kind === "squad" && folded.model !== undefined) unhonoured.push("model")
  if (
    folded.knowledgeBases !== undefined &&
    Object.values(folded.knowledgeBases).some((v) => v !== undefined)
  ) {
    unhonoured.push("knowledgeBases")
  }
  if (folded.tools?.add?.length) unhonoured.push("tools.add")
  for (const key of Object.keys(folded.tools ?? {})) {
    if (key !== "add" && key !== "deny" && key !== "restrictTo") unhonoured.push(`tools.${key}`)
  }
  if (folded.mcpServers?.add?.length) unhonoured.push("mcpServers.add")
  if (folded.mcpServers?.remove?.length && folded.mcpServers.only === undefined) {
    unhonoured.push("mcpServers.remove")
  }
  for (const key of Object.keys(folded.mcpServers ?? {})) {
    if (key !== "add" && key !== "remove" && key !== "only") unhonoured.push(`mcpServers.${key}`)
  }
  const skillOnlyBase = intersectLists(folded.skills?.only, folded.skills?.restrictTo)
  if (folded.skills?.add?.length) unhonoured.push("skills.add")
  if (folded.skills?.remove?.length && skillOnlyBase === undefined) {
    unhonoured.push("skills.remove")
  }
  for (const key of Object.keys(folded.skills ?? {})) {
    if (key !== "add" && key !== "remove" && key !== "only" && key !== "restrictTo") {
      unhonoured.push(`skills.${key}`)
    }
  }
  for (const key of Object.keys(folded.subagents ?? {})) {
    if (key !== "only") unhonoured.push(`subagents.${key}`)
  }
  if (unhonoured.length > 0) return { ok: false, unhonoured }

  const mcpRemoved = new Set(folded.mcpServers?.remove ?? [])
  const mcpOnly =
    folded.mcpServers?.only !== undefined
      ? folded.mcpServers.only.filter((id) => !mcpRemoved.has(id))
      : undefined
  const skillRemoved = new Set(folded.skills?.remove ?? [])
  const skillOnly =
    skillOnlyBase !== undefined ? skillOnlyBase.filter((id) => !skillRemoved.has(id)) : undefined
  const toolsNarrow =
    folded.tools && (folded.tools.restrictTo !== undefined || (folded.tools.deny?.length ?? 0) > 0)
      ? {
          ...(folded.tools.restrictTo !== undefined ? { allow: [...folded.tools.restrictTo] } : {}),
          ...(folded.tools.deny?.length ? { deny: [...folded.tools.deny] } : {}),
        }
      : undefined

  const authorityCandidate: RunAuthorityV1 = {
    schemaVersion: 1,
    ...(folded.permissionMode ? { permissionMode: folded.permissionMode } : {}),
    ...(folded.permissionProfile ? { permissionProfile: folded.permissionProfile } : {}),
    ...(toolsNarrow ? { tools: toolsNarrow } : {}),
    ...(mcpOnly !== undefined ? { mcpServers: { only: mcpOnly } } : {}),
    ...(skillOnly !== undefined ? { skills: { only: skillOnly } } : {}),
    ...(folded.subagents?.only !== undefined
      ? { subagents: { only: [...folded.subagents.only] } }
      : {}),
    ...(folded.maxTurns !== undefined ? { maxTurns: folded.maxTurns } : {}),
  }
  const plan: ResolvedChildGrantPlan = {
    ...(hasAuthorityCaps(authorityCandidate) ? { authority: authorityCandidate } : {}),
    ...(folded.instructions?.length ? { instructions: [...folded.instructions] } : {}),
    ...(target.kind === "external" && folded.model ? { model: folded.model } : {}),
    ...(folded.effort ? { effort: folded.effort } : {}),
    ...(folded.maxBudgetUsd !== undefined ? { maxBudgetUsd: folded.maxBudgetUsd } : {}),
  }
  return { ok: true, plan }
}

/** Express a `RunAuthorityV1` narrowing request as a narrowing capability grant for `resolveSendOptions`. */
function authorityToNarrowingGrant(
  authority: RunAuthorityV1 | undefined
): AgentCapabilityGrantV1 | undefined {
  if (!hasAuthorityCaps(authority) || !authority) return undefined
  const grant: AgentCapabilityGrantV1 = {
    schemaVersion: 1,
    source: { kind: "subagent", id: "launch-authority" },
    ...(authority.permissionMode ? { permissionMode: authority.permissionMode } : {}),
    ...(authority.permissionProfile ? { permissionProfile: authority.permissionProfile } : {}),
    ...(authority.maxTurns !== undefined ? { maxTurns: authority.maxTurns } : {}),
    ...(authority.mcpServers?.only !== undefined
      ? { mcpServers: { only: [...authority.mcpServers.only] } }
      : {}),
    ...(authority.skills?.only !== undefined
      ? { skills: { only: [...authority.skills.only] } }
      : {}),
    ...(authority.subagents?.only !== undefined
      ? { subagents: { only: [...authority.subagents.only] } }
      : {}),
    ...(authority.tools &&
    (authority.tools.allow !== undefined || (authority.tools.deny?.length ?? 0) > 0)
      ? {
          tools: {
            ...(authority.tools.allow !== undefined
              ? { restrictTo: [...authority.tools.allow] }
              : {}),
            ...(authority.tools.deny?.length ? { deny: [...authority.tools.deny] } : {}),
          },
        }
      : {}),
  }
  return grantFieldsSet(grant).length > 0 ? grant : undefined
}

const SPAN_PROVIDER: Record<ChildRunTargetKind, string> = {
  agent: "cognia.subagent",
  external: "cognia.external",
  twin: "cognia.twin",
  squad: "cognia.team",
}

function targetRef(target: ChildRunTarget): string {
  switch (target.kind) {
    case "agent":
      return "engine" in target
        ? target.label
        : (target.background?.label ?? target.characterId ?? "agent")
    case "external":
      return target.agentId
    case "twin":
      return target.twinId
    case "squad":
      return target.squadId
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The `agent` engine: one `executeAgent` run. A stop aborts it; whatever the
 * run returns or throws after a stop settles as `cancelled`. The twin port
 * answers through this engine too.
 */
export function startAgentEngine(input: {
  executionIdentity?: { runId: string; sessionId?: string }
  prompt: string
  systemPrompt?: string
  characterId?: string
  toolsEnabled?: boolean
  cwd?: string
  grants?: readonly AgentCapabilityGrantV1[]
  /** The session that waits for the run; `null` when nobody does. */
  calledFrom?: string | null
}): StartedChildEngine {
  const controller = new AbortController()
  const outcome = (async (): Promise<ChildRunOutcome> => {
    try {
      const { executeAgent } = await import("@/lib/ai/agent/agent-executor")
      if (controller.signal.aborted) return { status: "cancelled", error: "Cancelled." }
      const result = await executeAgent(input.prompt, {
        ...(input.executionIdentity ? { executionIdentity: input.executionIdentity } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        ...(input.characterId ? { characterId: input.characterId } : {}),
        ...(input.toolsEnabled !== undefined ? { toolsEnabled: input.toolsEnabled } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        abortSignal: controller.signal,
        ...(input.grants && input.grants.length > 0 ? { capabilityGrants: input.grants } : {}),
        ...(input.calledFrom !== undefined ? { calledFrom: input.calledFrom } : {}),
      })
      return controller.signal.aborted
        ? { status: "cancelled", text: result.text }
        : { status: "completed", text: result.text }
    } catch (error) {
      return controller.signal.aborted
        ? { status: "cancelled", error: errorText(error) }
        : { status: "failed", error: errorText(error) }
    }
  })()
  return { outcome, stop: (reason) => controller.abort(new Error(reason ?? "stopped")) }
}

/**
 * The `external` engine: place the agent, then one `execute` behind the
 * engine's deadline. The same signal carries a stop and the deadline, because
 * that signal is what makes the manager cancel the agent's session.
 */
function startExternalEngine(
  target: Extract<ChildRunTarget, { kind: "external" }>,
  personalContext: { sessionId?: string; executionRunId: string },
  grantPlan: ResolvedChildGrantPlan = {},
  effectiveAuthority?: RunAuthorityV1
): StartedChildEngine {
  const controller = new AbortController()
  let timedOut = false
  const deadline = setTimeout(() => {
    timedOut = true
    controller.abort(new Error("external agent timed out"))
  }, target.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS)
  const stopped = () => controller.signal.aborted && !timedOut
  const outcome = (async (): Promise<ChildRunOutcome> => {
    let releaseBudget: (() => Promise<unknown>) | undefined
    try {
      const [{ getExternalAgentManager }, { placeDispatchedAgent }] = await Promise.all([
        import("@/lib/ai/agent/external/manager"),
        import("@/lib/sandbox/host-agent-placement"),
      ])
      const manager = getExternalAgentManager()
      if (grantPlan.maxBudgetUsd !== undefined) {
        const { declareRunBudget } = await import("@/lib/execution/run-ledger")
        releaseBudget = await declareRunBudget(
          personalContext.executionRunId,
          { costUsd: grantPlan.maxBudgetUsd },
          { signal: controller.signal }
        )
      }
      // Place the external agent in its project's runtime environment on both
      // headless and Desktop hosts (F16 / ADR-0224).
      await placeDispatchedAgent(target.agentId, target.workingDirectory, manager, {
        ...(target.workingDirectory ? { projectPath: target.workingDirectory } : {}),
      })
      if (stopped()) return { status: "cancelled", error: "Cancelled." }
      const combinedSystemPrompt = [target.systemPrompt, ...(grantPlan.instructions ?? [])]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join("\n\n")
      let execOptions: import("@/lib/ai/agent/external/policy/permission-ceiling").PermissionBoundExternalExecutionOptions =
        {
          ...(combinedSystemPrompt ? { systemPrompt: combinedSystemPrompt } : {}),
          ...(target.workingDirectory ? { workingDirectory: target.workingDirectory } : {}),
          ...(grantPlan.model ? { model: grantPlan.model } : {}),
          ...(grantPlan.effort ? { reasoningEffort: grantPlan.effort } : {}),
          signal: controller.signal,
        }
      if (hasAuthorityCaps(effectiveAuthority) && effectiveAuthority) {
        const { externalAuthorityOptions, resolveExternalAuthorityMcpNames } =
          await import("@/lib/ai/agent/external/policy/run-authority")
        const instanceConfig =
          typeof (manager as { getAgent?: (id: string) => { config?: unknown } | undefined })
            .getAgent === "function"
            ? (
                manager as {
                  getAgent: (id: string) =>
                    | {
                        config?: Pick<
                          import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentConfig,
                          "protocol" | "autoApprovePatterns"
                        >
                      }
                    | undefined
                }
              ).getAgent(target.agentId)?.config
            : undefined
        if (typeof (manager as { getAgent?: unknown }).getAgent === "function" && !instanceConfig) {
          throw new RunAuthorityError(
            "unsupported_authority",
            `external agent "${target.agentId}" is not registered`
          )
        }
        const namesById = await resolveExternalAuthorityMcpNames(effectiveAuthority)
        execOptions = externalAuthorityOptions(
          effectiveAuthority,
          execOptions,
          instanceConfig ?? { protocol: "custom" },
          namesById
        )
      }
      const result = await manager.execute(
        target.agentId,
        target.prompt,
        bindPersonalEgressOptions(execOptions, personalContext)
      )
      if (stopped()) return { status: "cancelled", error: "Cancelled." }
      if (!result.success) {
        return {
          status: "failed",
          error: result.error || `external agent ${target.agentId} returned a failure`,
          ...(timedOut ? { timedOut: true } : {}),
        }
      }
      if (result.taskPause) {
        return {
          status: "waiting",
          text: result.finalResponse ?? "",
          waiting: {
            ...result.taskPause,
            agentId: target.agentId,
            ...(result.sessionId ? { externalSessionId: result.sessionId } : {}),
          },
        }
      }
      return { status: "completed", text: result.finalResponse ?? "" }
    } catch (error) {
      if (stopped()) return { status: "cancelled", error: errorText(error) }
      return { status: "failed", error: errorText(error), ...(timedOut ? { timedOut: true } : {}) }
    } finally {
      clearTimeout(deadline)
      await releaseBudget?.().catch(() => undefined)
    }
  })()
  return { outcome, stop: (reason) => controller.abort(new Error(reason ?? "stopped")) }
}

async function startJobEngine(
  target: Exclude<ChildRunTarget, { kind: "squad" }>,
  grants: readonly AgentCapabilityGrantV1[],
  personalContext: { sessionId?: string; executionRunId: string },
  extras: {
    grantPlan?: ResolvedChildGrantPlan
    authority?: RunAuthorityV1
    calledFrom?: string | null
  } = {}
): Promise<StartedChildEngine | { refused: LaunchChildRunRefusal; detail?: string }> {
  switch (target.kind) {
    case "agent":
      if ("engine" in target)
        return startCallerEngine(target.engine, {
          runId: personalContext.executionRunId,
          ...(personalContext.sessionId ? { sessionId: personalContext.sessionId } : {}),
        })
      return startAgentEngine({
        executionIdentity: {
          runId: personalContext.executionRunId,
          ...(personalContext.sessionId ? { sessionId: personalContext.sessionId } : {}),
        },
        prompt: target.prompt,
        ...(target.systemPrompt ? { systemPrompt: target.systemPrompt } : {}),
        ...(target.characterId ? { characterId: target.characterId } : {}),
        ...(target.toolsEnabled !== undefined ? { toolsEnabled: target.toolsEnabled } : {}),
        ...(target.cwd ? { cwd: target.cwd } : {}),
        grants,
        calledFrom: extras.calledFrom,
      })
    case "external":
      return startExternalEngine(target, personalContext, extras.grantPlan, extras.authority)
    case "twin": {
      const port = await loadPort("twin-answer")
      if (!port) return { refused: "engine_unavailable", detail: "twin-answer" }
      return port.start({
        twinId: target.twinId,
        question: target.question,
        ...(target.systemPrompt ? { systemPrompt: target.systemPrompt } : {}),
        grants,
        personalContext,
        calledFrom: extras.calledFrom,
      })
    }
  }
}

/** A caller's engine: its run gets the stop signal; a throw is a failed outcome. */
function startCallerEngine(
  engine: ChildRunCallerEngine,
  executionIdentity: { runId: string; sessionId?: string }
): StartedChildEngine {
  const controller = new AbortController()
  const outcome = (async (): Promise<ChildRunOutcome> => {
    try {
      return await engine.run(controller.signal, executionIdentity)
    } catch (error) {
      return controller.signal.aborted
        ? { status: "cancelled", error: errorText(error) }
        : { status: "failed", error: errorText(error) }
    }
  })()
  return { outcome, stop: (reason) => controller.abort(new Error(reason ?? "stopped")) }
}

function settledEngine(outcome: ChildRunOutcome): StartedChildEngine {
  return { outcome: Promise.resolve(outcome), stop: () => undefined }
}

/** Ties a stop signal to an engine that has started. */
function onAbort(signal: AbortSignal | undefined, stop: (reason: string) => void): () => void {
  if (!signal) return () => undefined
  const listener = () => stop(errorText(signal.reason ?? "stopped"))
  if (signal.aborted) {
    listener()
    return () => undefined
  }
  signal.addEventListener("abort", listener, { once: true })
  return () => signal.removeEventListener("abort", listener)
}

function emitDispatchSpan(input: {
  target: ChildRunTarget
  executionRunId: string
  parent: ExecutionRun | undefined
  delegationRunId?: string
  sessionId?: string
  surface: SpanSurface
  launchedAt: number
  startedAt: number
  settledAt: number
  outcome: ChildRunOutcome
}): void {
  const failed = input.outcome.status === "failed"
  emitFinishedSpan({
    // A child without a conversation still has a run to file the span under.
    sessionId: input.sessionId ?? input.executionRunId,
    runId: input.executionRunId,
    operationName: "invoke_agent",
    providerName: SPAN_PROVIDER[input.target.kind],
    surface: input.surface,
    agentId: targetRef(input.target),
    startTime: input.launchedAt,
    endTime: input.settledAt,
    status: failed ? "error" : "ok",
    // Codes only. The error text is the caller's, like the answer.
    ...(failed ? { errorType: input.outcome.timedOut ? "timeout" : "child_failed" } : {}),
    ...(input.parent
      ? { handoff: { fromAgent: input.parent.id, toAgent: input.executionRunId } }
      : {}),
    events: [
      {
        name: "child.dispatch",
        at: input.startedAt,
        attributes: {
          targetKind: input.target.kind,
          latencyMs: Math.max(0, input.startedAt - input.launchedAt),
        },
      },
    ],
    metadata: {
      role: "child-run",
      targetKind: input.target.kind,
      outcome: input.outcome.status,
      ...(input.parent ? { parentRunId: input.parent.id } : {}),
      ...(input.delegationRunId ? { delegationRunId: input.delegationRunId } : {}),
    },
  })
}

/**
 * Start a child run. Resolves once the child's row exists and its engine has
 * started, or with a refusal when nothing was started. The outcome settles
 * later and never rejects: an engine that throws is a `failed` outcome.
 */
export async function launchChildRun(input: LaunchChildRunInput): Promise<LaunchChildRunResult> {
  const launchedAt = Date.now()
  let grants = input.grants ?? []
  const grantResolution = resolveChildGrants(input.target, grants)
  if (!grantResolution.ok) {
    return {
      started: false,
      reason: "grant_not_honoured",
      detail: grantResolution.unhonoured.join(","),
    }
  }
  const grantPlan = grantResolution.plan
  if (input.signal?.aborted) return { started: false, reason: "cancelled" }

  const requestedAuthority =
    input.authority && grantPlan.authority
      ? meetRunAuthority(input.authority, grantPlan.authority)
      : (input.authority ?? grantPlan.authority)

  const parentId = input.delegationRunId ?? input.parentRunId
  let resolved: Awaited<ReturnType<typeof resolveRunAuthority>>
  let parent: ExecutionRun | undefined
  let recoveryAuthority: RunAuthorityV1 | undefined
  let missingRecoveryParent = false
  try {
    const existing = input.turn
      ? await getExecutionRun(input.turn.runId)
      : input.childId
        ? await getExecutionRun(childJobExecutionRunId(input.childId))
        : undefined
    parent = parentId ? await getExecutionRun(parentId) : undefined
    missingRecoveryParent = Boolean(
      parentId && !parent && !existing && input.missingParent === "unparented"
    )
    if (input.recoveryRunId) {
      const prior = await getExecutionRun(childJobExecutionRunId(input.recoveryRunId))
      recoveryAuthority = prior?.authority
    }
    resolved = await resolveRunAuthority({
      ...(existing
        ? { runId: existing.id }
        : { parentRunId: missingRecoveryParent ? undefined : parentId }),
      ...(!existing && requestedAuthority ? { requested: requestedAuthority } : {}),
      ...(!existing && recoveryAuthority ? { recoveryAuthority } : {}),
      actingIdentity: input.actingIdentity,
    })
  } catch (error) {
    return {
      started: false,
      reason: error instanceof RunAuthorityError ? error.reason : "authority_unavailable",
      ...(error instanceof RunAuthorityError && error.reason === "parent_not_found" && parentId
        ? { detail: parentId }
        : {}),
    }
  }
  // Pre-validate protocol-level external authority BEFORE writing any journal row
  // so unsupported caps fail closed without leaving an orphaned child run.
  if (input.target.kind === "external" && hasAuthorityCaps(resolved.authority)) {
    try {
      const [
        { getExternalAgentManager },
        { externalAuthorityOptions, resolveExternalAuthorityMcpNames },
      ] = await Promise.all([
        import("@/lib/ai/agent/external/manager"),
        import("@/lib/ai/agent/external/policy/run-authority"),
      ])
      const manager = getExternalAgentManager() as {
        getAgent?: (id: string) =>
          | {
              config?: Pick<
                import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentConfig,
                "protocol" | "autoApprovePatterns"
              >
            }
          | undefined
      }
      const engineConfig =
        typeof manager.getAgent === "function"
          ? manager.getAgent(input.target.agentId)?.config
          : { protocol: "custom" as const }
      if (!engineConfig) {
        return {
          started: false,
          reason: "unsupported_authority",
          detail: `external agent "${input.target.agentId}" is not registered`,
        }
      }
      const namesById = await resolveExternalAuthorityMcpNames(resolved.authority)
      externalAuthorityOptions(resolved.authority!, {}, engineConfig, namesById)
    } catch (error) {
      return {
        started: false,
        reason: error instanceof RunAuthorityError ? error.reason : "unsupported_authority",
        detail: errorText(error),
      }
    }
  }
  // A turn has a conversation of its own, never the one its parent runs in.
  const sessionId = input.sessionId ?? (input.turn ? undefined : parent?.sessionId)
  const surface = input.surface ?? "chat"

  if (input.target.kind === "squad") {
    const target = input.target
    const port = await loadPort("squad-launch")
    if (!port) return { started: false, reason: "engine_unavailable", detail: "squad-launch" }
    if (input.signal?.aborted) return { started: false, reason: "cancelled" }
    const launched = await port.start({
      squadId: target.squadId,
      ...(target.definition ? { definition: target.definition } : {}),
      brief: target.brief,
      origin: target.origin,
      ...(parent ? { launchedByRunId: parent.id } : {}),
      // Only a conversation the caller names: a Squad run bound to a session
      // projects its progress there, which the parent's thread did not ask for.
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(target.ultracode !== undefined ? { ultracode: target.ultracode } : {}),
      ...(hasAuthorityCaps(resolved.authority) ? { authority: resolved.authority } : {}),
      ...(grantPlan.instructions?.length ? { grantInstructions: grantPlan.instructions } : {}),
      ...(grantPlan.effort ? { grantEffort: grantPlan.effort } : {}),
      ...(grantPlan.maxBudgetUsd !== undefined ? { maxBudgetUsd: grantPlan.maxBudgetUsd } : {}),
    })
    if (!launched.started) {
      return { started: false, reason: "engine_refused", detail: launched.reason }
    }
    const startedAt = Date.now()
    const detach = onAbort(input.signal, launched.stop)
    const outcome = launched.outcome
      .catch((error: unknown): ChildRunOutcome => ({ status: "failed", error: errorText(error) }))
      .then((settled) => {
        detach()
        emitDispatchSpan({
          target,
          executionRunId: launched.executionRunId,
          parent,
          ...(input.delegationRunId ? { delegationRunId: input.delegationRunId } : {}),
          ...(sessionId ? { sessionId } : {}),
          surface,
          launchedAt,
          startedAt,
          settledAt: Date.now(),
          outcome: settled,
        })
        return settled
      })
    return {
      started: true,
      childId: launched.squadRunId,
      executionRunId: launched.executionRunId,
      outcome,
    }
  }

  const target = input.target
  const childId = input.childId ?? crypto.randomUUID()
  const executionRunId = input.turn?.runId ?? childJobExecutionRunId(childId)
  // Claimed before the row exists and released after it is settled, so a
  // reconciliation in any webview tells a live child from an orphan.
  const releaseOwnership = await holdChildRunOwnership(executionRunId)
  const pinnedAuthorityRaw =
    recoveryAuthority && requestedAuthority
      ? meetRunAuthority(recoveryAuthority, requestedAuthority)
      : (recoveryAuthority ?? requestedAuthority)
  const pinnedAuthority: RunAuthorityV1 | undefined = pinnedAuthorityRaw
    ? { ...pinnedAuthorityRaw, caps: "explicit-v1" as const }
    : undefined
  try {
    await startToolExecutionRun(sessionId, {
      runId: executionRunId,
      ...(parent ? { parentRunId: parent.id } : {}),
      ...(resolved.authority ? { authority: resolved.authority } : {}),
      ...(pinnedAuthority ? { recoveryAuthority: pinnedAuthority } : {}),
      ...(input.turn?.sourceId ? { sourceId: input.turn.sourceId } : {}),
      ...(input.turn?.projectId ? { projectId: input.turn.projectId } : {}),
      ...(input.turn?.schedule && !parent
        ? {
            automation: "schedule" as const,
            scheduleAuthorization: input.turn.schedule.authorization,
          }
        : {}),
      title: input.title,
      launchedBy: CHILD_RUN_LAUNCHER_MARK,
    })
    if (missingRecoveryParent)
      await appendRunObservation(executionRunId, {
        operation: "recovery_parent_unavailable",
        missingParentRunId: parentId,
        ...(input.recoveryRunId ? { recoveryRunId: input.recoveryRunId } : {}),
        retainedAuthority: Boolean(recoveryAuthority),
      })
  } catch (error) {
    releaseOwnership()
    return { started: false, reason: "journal_failed", detail: errorText(error) }
  }

  // Only an agent or twin the launcher runs itself is registered here; a
  // caller's engine keeps its own journal.
  const background =
    target.kind === "twin"
      ? target.background && { ...target.background, prompt: target.question }
      : target.kind === "agent" && !("engine" in target)
        ? target.background && { ...target.background, prompt: target.prompt }
        : undefined
  let engine: StartedChildEngine
  // Set once this launch holds the Job Center entry; a failed registration
  // (an id already registered) must not settle somebody else's entry.
  let backgroundSignal: AbortSignal | undefined
  if (input.signal?.aborted) {
    engine = settledEngine({ status: "cancelled", error: "Cancelled." })
  } else {
    try {
      if (background) {
        const { getBackgroundAgentManager } =
          await import("@/lib/ai/agent/background-agent-manager")
        backgroundSignal = getBackgroundAgentManager().registerAgent(childId, {
          label: background.label,
          kind: background.kind,
          prompt: background.prompt,
        })
      }
      const authorityGrant = authorityToNarrowingGrant(pinnedAuthority)
      if (authorityGrant) grants = [...grants, authorityGrant]
      const started = await startJobEngine(
        target,
        grants,
        {
          ...(sessionId ? { sessionId } : {}),
          executionRunId,
        },
        {
          grantPlan,
          authority: resolved.authority,
          calledFrom:
            (input.awaited ?? !background)
              ? ((await readCallerSession(executionRunId)) ?? null)
              : null,
        }
      )
      engine =
        "refused" in started
          ? settledEngine({
              status: "failed",
              error: started.detail ? `${started.refused}: ${started.detail}` : started.refused,
            })
          : started
    } catch (error) {
      engine = settledEngine({ status: "failed", error: errorText(error) })
    }
  }
  const startedAt = Date.now()
  // A stop from the caller, or a cancel from the Job Center.
  const detachCaller = onAbort(input.signal, engine.stop)
  const detachBackground = onAbort(backgroundSignal, engine.stop)
  // A run-control stop (the Job Center, a chat card, a tree stop). A child the
  // Job Center tracks is cancelled through the manager, which also settles its
  // entry at once; its abort reaches the engine through `backgroundSignal`.
  const unregisterStop = registerRunStop(
    executionRunId,
    input.stop ??
      (backgroundSignal
        ? async () => {
            const { getBackgroundAgentManager } =
              await import("@/lib/ai/agent/background-agent-manager")
            getBackgroundAgentManager().cancelAgent(childId)
          }
        : engine.stop)
  )

  const outcome = engine.outcome
    .catch((error: unknown): ChildRunOutcome => ({ status: "failed", error: errorText(error) }))
    .then(async (settled) => {
      unregisterStop()
      detachCaller()
      detachBackground()
      if (settled.status === "waiting") {
        // External agent paused awaiting user input or authorization (F10/O1):
        // persist a durable interrupt carrying the full remote task reference
        // AND register a parked stop handler so `stopRunTree` and generic job
        // controls can cancel or continue the exact remote task.
        const waitState: ChildRunWaitingState = settled.waiting ?? { reason: "input-required" }
        const interruptId = await persistExternalPauseInterrupt(executionRunId, childId, waitState)
        registerParkedExternalStop(executionRunId, waitState, interruptId)
      } else {
        if (backgroundSignal) {
          const { getBackgroundAgentManager } =
            await import("@/lib/ai/agent/background-agent-manager")
          getBackgroundAgentManager().finishAgent(childId, {
            text: settled.text ?? "",
            ...(settled.status === "completed" ? {} : { error: settled.error ?? settled.status }),
          })
        }
        await finishToolExecutionRun(
          executionRunId,
          settled.status === "completed"
            ? false
            : settled.status === "cancelled"
              ? "cancelled"
              : true
        ).catch(() => undefined)
      }
      releaseOwnership()
      emitDispatchSpan({
        target,
        executionRunId,
        parent,
        ...(input.delegationRunId ? { delegationRunId: input.delegationRunId } : {}),
        ...(sessionId ? { sessionId } : {}),
        surface,
        launchedAt,
        startedAt,
        settledAt: Date.now(),
        outcome: settled,
      })
      return settled
    })
  return { started: true, childId, executionRunId, outcome }
}

const parkedExternalStopDisposers = new Map<string, () => void>()

export interface ParkedExternalJobSettlementEvent {
  executionRunId: string
  childId: string
  outcome: Exclude<ChildRunOutcome, { status: "waiting" }>
}

const parkedExternalSettlementListeners = new Set<
  (event: ParkedExternalJobSettlementEvent) => void | Promise<void>
>()

/**
 * Subscribe to terminal settlements of parked external/A2A child jobs
 * (triggered when Run Control continues or cancels a `waiting` job).
 * Returns an unsubscribe callback.
 */
export function onParkedExternalJobSettled(
  listener: (event: ParkedExternalJobSettlementEvent) => void | Promise<void>
): () => void {
  parkedExternalSettlementListeners.add(listener)
  return () => {
    parkedExternalSettlementListeners.delete(listener)
  }
}

async function notifyParkedExternalJobSettled(
  event: ParkedExternalJobSettlementEvent
): Promise<void> {
  for (const listener of [...parkedExternalSettlementListeners]) {
    try {
      await listener(event)
    } catch {
      // A failing observer never prevents settlement of the parked run.
    }
  }
}

function childIdFromJobExecutionRunId(executionRunId: string): string {
  const prefix = "execution:job:"
  return executionRunId.startsWith(prefix) ? executionRunId.slice(prefix.length) : executionRunId
}

/** Extract durable external task pause metadata from an interrupt's `subject`. */
export function readExternalTaskPause(subject: unknown): ChildRunWaitingState | undefined {
  if (!subject || typeof subject !== "object") return undefined
  const raw = (subject as { externalTaskPause?: unknown }).externalTaskPause
  if (!raw || typeof raw !== "object") return undefined
  const record = raw as Record<string, unknown>
  if (record.reason !== "input-required" && record.reason !== "auth-required") return undefined
  return {
    reason: record.reason,
    ...(typeof record.taskId === "string" && record.taskId ? { taskId: record.taskId } : {}),
    ...(typeof record.contextId === "string" && record.contextId
      ? { contextId: record.contextId }
      : {}),
    ...(typeof record.message === "string" && record.message ? { message: record.message } : {}),
    ...(typeof record.agentId === "string" && record.agentId ? { agentId: record.agentId } : {}),
    ...(typeof record.externalSessionId === "string" && record.externalSessionId
      ? { externalSessionId: record.externalSessionId }
      : {}),
  }
}

function clearParkedExternalStop(executionRunId: string): void {
  const dispose = parkedExternalStopDisposers.get(executionRunId)
  if (dispose) {
    parkedExternalStopDisposers.delete(executionRunId)
    dispose()
  }
}

function registerParkedExternalStop(
  executionRunId: string,
  pause: ChildRunWaitingState,
  interruptId?: string
): void {
  clearParkedExternalStop(executionRunId)
  const dispose = registerRunStop(executionRunId, async () => {
    await cancelParkedExternalJob(executionRunId, pause, { interruptId })
  })
  parkedExternalStopDisposers.set(executionRunId, dispose)
}

async function persistExternalPauseInterrupt(
  executionRunId: string,
  childId: string,
  waiting: ChildRunWaitingState
): Promise<string | undefined> {
  const now = Date.now()
  const waitReason = waiting.reason ?? "input-required"
  const waitTaskKey = waiting.taskId ?? String(now)
  const baseId = `external-pause:${childId}:${waitTaskKey}`
  try {
    const existing = await getDb().executionRunInterrupts.get(baseId)
    const id = existing ? `${baseId}:${now}` : baseId
    const { createRunInterrupt } = await import("@/lib/execution/run-control")
    await createRunInterrupt({
      id,
      runId: executionRunId,
      type: waitReason === "auth-required" ? "tool_approval" : "ask_user",
      status: "pending",
      title:
        waiting.message ||
        (waitReason === "auth-required"
          ? "External agent requires authorization"
          : "External agent requires additional input"),
      subject: {
        externalTaskPause: waiting,
      },
      createdAt: now,
      expiresAt: now + 30 * 60_000,
    })
    return id
  } catch {
    // Best-effort interrupt projection when executionRuns isn't mounted.
    return undefined
  }
}

async function settleBackgroundTaskRowIfPresent(
  childId: string,
  patch: { status: "done" | "error"; resultText?: string; error?: string; interrupted?: boolean }
): Promise<void> {
  try {
    const row = await getDb().backgroundTasks.get(childId)
    if (row && row.settledAt === undefined) {
      const now = Date.now()
      await getDb().backgroundTasks.update(childId, {
        settledAt: now,
        ...(patch.resultText !== undefined ? { resultText: patch.resultText } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(row.host === "renderer" && row.kind === "subagent" && row.mode !== "foreground"
          ? { deliveryState: row.deliveryState ?? "pending" }
          : {}),
      })
    }
  } catch {
    // Outbox update is best-effort when the backgroundTasks table is unused.
  }
  try {
    // The run registry is the background-tasks module's, reached through its
    // port; with no provider there is no in-memory run to keep in step.
    const runs = await loadPort("background-runs")
    runs?.settleWaiting(childId, patch)
  } catch {
    // In-memory registry sync is best-effort outside renderer runtime.
  }
}

async function finishJobCenterEntryIfPresent(
  childId: string,
  outcome: { text: string; error?: string }
): Promise<void> {
  try {
    const { getBackgroundAgentManager } = await import("@/lib/ai/agent/background-agent-manager")
    getBackgroundAgentManager().finishAgent(childId, outcome)
  } catch {
    // Job Center cleanup is best-effort when the entry wasn't registered there.
  }
}

/**
 * Cancel a parked external/A2A child job (O1). Works both in-process (via the
 * parked `runStops` entry) and after a restart (via durable interrupt metadata).
 * Propagates real remote cancellation errors rather than falsely settling.
 */
export async function cancelParkedExternalJob(
  executionRunId: string,
  pause: ChildRunWaitingState,
  options: {
    interruptId?: string
    skipInterruptExpire?: boolean
    deferRunSettlement?: boolean
  } = {}
): Promise<{ finalize: () => Promise<void> }> {
  if (pause.agentId) {
    const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
    const manager = getExternalAgentManager() as {
      getAgent?: (
        id: string
      ) => { connectionStatus?: string; sessions?: Map<string, unknown> } | undefined
      connect?: (id: string) => Promise<void>
      resumeSession?: (agentId: string, sessionId: string) => Promise<unknown>
      cancel?: (agentId: string, sessionId: string) => Promise<void>
    }
    if (pause.externalSessionId) {
      const instance = manager.getAgent?.(pause.agentId)
      if (instance && !instance.sessions?.has(pause.externalSessionId)) {
        if (instance.connectionStatus !== "connected" && typeof manager.connect === "function") {
          await manager.connect(pause.agentId)
        }
        if (typeof manager.resumeSession === "function") {
          await manager.resumeSession(pause.agentId, pause.externalSessionId)
        }
      }
      if (typeof manager.cancel === "function") {
        await manager.cancel(pause.agentId, pause.externalSessionId)
      }
    } else if (typeof manager.cancel === "function" && pause.taskId && !manager.getAgent) {
      await manager.cancel(pause.agentId, pause.taskId)
    } else if ((pause.taskId || pause.contextId) && typeof manager.cancel === "function") {
      throw new Error("Waiting external task is missing externalSessionId to cancel remotely")
    }
  }

  const finalize = async (): Promise<void> => {
    clearParkedExternalStop(executionRunId)
    if (!options.skipInterruptExpire) {
      const { expireRunInterruptFromSource } = await import("@/lib/execution/run-control")
      if (options.interruptId) {
        await expireRunInterruptFromSource(executionRunId, options.interruptId).catch(
          () => undefined
        )
      } else {
        const pending = await getDb()
          .executionRunInterrupts.where("[runId+status]")
          .equals([executionRunId, "pending"])
          .toArray()
        for (const row of pending) {
          if (readExternalTaskPause(row.subject)) {
            await expireRunInterruptFromSource(executionRunId, row.id).catch(() => undefined)
          }
        }
      }
    }
    const childId = childIdFromJobExecutionRunId(executionRunId)
    await finishJobCenterEntryIfPresent(childId, { text: "", error: "cancelled" })
    await finishToolExecutionRun(executionRunId, "cancelled").catch(() => undefined)
    await settleBackgroundTaskRowIfPresent(childId, {
      status: "error",
      error: "Cancelled.",
      interrupted: true,
    })
    await notifyParkedExternalJobSettled({
      executionRunId,
      childId,
      outcome: { status: "cancelled", error: "Cancelled." },
    })
  }

  if (!options.deferRunSettlement) {
    await finalize()
  }
  return { finalize }
}

/**
 * Continue a parked external/A2A child job by sending supplementary input or
 * authorization back to the SAME remote task/session (O1).
 */
export async function continueParkedExternalJob(
  executionRunId: string,
  pause: ChildRunWaitingState,
  options: {
    input: string
    sessionId?: string
    signal?: AbortSignal
    deferRunSettlement?: boolean
  }
): Promise<{
  outcome: ChildRunOutcome
  finalize: () => Promise<void>
}> {
  if (!pause.agentId) {
    throw new Error("Waiting external task has no agentId reference to continue")
  }
  if ((pause.taskId || pause.contextId) && !pause.externalSessionId) {
    throw new Error("Waiting external task is missing externalSessionId to continue the same task")
  }
  const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
  const manager = getExternalAgentManager() as ReturnType<typeof getExternalAgentManager> & {
    getAgent?: (
      id: string
    ) => { connectionStatus?: string; sessions?: Map<string, unknown> } | undefined
    connect?: (id: string) => Promise<void>
    resumeSession?: (agentId: string, sessionId: string) => Promise<unknown>
  }
  if (pause.externalSessionId) {
    const instance = manager.getAgent?.(pause.agentId)
    if (instance && !instance.sessions?.has(pause.externalSessionId)) {
      if (instance.connectionStatus !== "connected" && typeof manager.connect === "function") {
        await manager.connect(pause.agentId)
      }
      if (typeof manager.resumeSession === "function") {
        await manager.resumeSession(pause.agentId, pause.externalSessionId)
      }
    }
  }
  let continueOptions: import("@/lib/ai/agent/external/policy/permission-ceiling").PermissionBoundExternalExecutionOptions =
    {
      ...(pause.externalSessionId ? { sessionId: pause.externalSessionId } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }
  try {
    const storedRun = await getExecutionRun(executionRunId)
    if (hasAuthorityCaps(storedRun?.authority) && storedRun?.authority) {
      const { externalAuthorityOptions, resolveExternalAuthorityMcpNames } =
        await import("@/lib/ai/agent/external/policy/run-authority")
      const instance = manager.getAgent?.(pause.agentId) as
        | {
            config?: Pick<
              import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentConfig,
              "protocol" | "autoApprovePatterns"
            >
          }
        | undefined
      const namesById = await resolveExternalAuthorityMcpNames(storedRun.authority)
      continueOptions = externalAuthorityOptions(
        storedRun.authority,
        continueOptions,
        instance?.config ?? { protocol: "custom" },
        namesById
      )
    }
  } catch (error) {
    if (error instanceof RunAuthorityError) throw error
  }
  const result = await manager.execute(
    pause.agentId,
    options.input,
    bindPersonalEgressOptions(continueOptions, {
      executionRunId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    })
  )

  const childId = childIdFromJobExecutionRunId(executionRunId)
  let outcome: ChildRunOutcome
  if (!result.success) {
    outcome = {
      status: "failed",
      error: result.error || `external agent ${pause.agentId} returned a failure`,
    }
  } else if (result.taskPause) {
    outcome = {
      status: "waiting",
      text: result.finalResponse ?? "",
      waiting: {
        ...result.taskPause,
        agentId: pause.agentId,
        ...((result.sessionId ?? pause.externalSessionId)
          ? { externalSessionId: result.sessionId ?? pause.externalSessionId }
          : {}),
      },
    }
  } else {
    outcome = {
      status: "completed",
      text: result.finalResponse ?? "",
    }
  }

  const finalize = async (): Promise<void> => {
    if (outcome.status === "waiting") {
      const nextWaiting = outcome.waiting ?? { reason: "input-required" }
      const nextInterruptId = await persistExternalPauseInterrupt(
        executionRunId,
        childId,
        nextWaiting
      )
      registerParkedExternalStop(executionRunId, nextWaiting, nextInterruptId)
      return
    }
    clearParkedExternalStop(executionRunId)
    await finishJobCenterEntryIfPresent(childId, {
      text: outcome.text ?? "",
      ...(outcome.status === "completed" ? {} : { error: outcome.error ?? outcome.status }),
    })
    await finishToolExecutionRun(
      executionRunId,
      outcome.status === "completed" ? false : true
    ).catch(() => undefined)
    await settleBackgroundTaskRowIfPresent(childId, {
      status: outcome.status === "completed" ? "done" : "error",
      ...(outcome.text !== undefined ? { resultText: outcome.text } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    })
    await notifyParkedExternalJobSettled({
      executionRunId,
      childId,
      outcome,
    })
  }

  if (!options.deferRunSettlement) {
    await finalize()
  }
  return { outcome, finalize }
}
