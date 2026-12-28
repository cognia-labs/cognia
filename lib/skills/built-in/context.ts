/**
 * Built-in-skill context hydration (W2 — closes an ADR-0026 trust-model gap).
 *
 * The sidecar tool-exec IPC path (`lib/plugin/bridge/agent-tool-dispatch.ts`) used to
 * call `runBuiltInSkill(id, args, { sessionId })` with a BARE context: no
 * `imBinding`, no `imOverrideRow`. Since every dispatcher gate keys off
 * `ctx.imBinding` (imAccess tier, per-chat allowlist, HITL), tool-call
 * invocations from IM-bound sessions silently bypassed the entire pipeline —
 * write skills executed without confirm cards.
 *
 * `resolveBuiltInSkillContext` loads the root session's delivery binding or
 * authority-only `imAuthorityBinding`, populating `imBinding` + its override row
 * (same lookup `enqueueOutbound` uses). Unbound sessions carry a separate
 * personal-lane proof; absence of IM gates never grants personal credentials.
 */

import type {
  BuiltInSkillActingSender,
  BuiltInSkillActingSenders,
  BuiltInSkillContext,
} from "./types"
import type { PlatformIdentity } from "@cognia/plugin-contract/types/connectors/event"
import type { SessionImAuthority } from "@cognia/plugin-contract/types/connectors/binding"
import { primaryRootOf } from "@/lib/workspace/roots"
import {
  getTeamDispatchContext,
  getDispatchContext,
} from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import { decodeSubSession } from "@/lib/ai/agent/team/session-id"
import { getSubagentApprovalRoute } from "@/lib/ai/agent/execution/delegation/subagent-approval-routes"

const MAX_SESSION_PARENT_DEPTH = 32

/** Correlate host-registered child execution ids to their recorded session. */
export function resolveBuiltInSkillRunScope(ctx: BuiltInSkillContext) {
  const route = getSubagentApprovalRoute(ctx.sessionId)
  const childId = getDispatchContext(ctx.sessionId)?.selfRunId ?? route?.runId
  const runId = ctx.executionRunId ?? (childId ? `execution:job:${childId}` : undefined)
  const executionSessionId =
    route && runId === `execution:job:${route.runId}` ? route.parentSessionId : ctx.sessionId
  return { sessionId: executionSessionId, runId }
}

/**
 * Resolve IM authority from the root, never a child's copied binding. A broken
 * lineage must throw: returning a bare context would grant desktop skill rules.
 * Row-less callers may still have host-registered parents. Session-less runs
 * retain non-personal skills, but cannot prove a local personal lane.
 */
export async function resolveBuiltInSkillSessionBinding(sessionId: string) {
  const { getDb } = await import("@/lib/db/schema")
  let db: ReturnType<typeof getDb>
  try {
    db = getDb()
  } catch (error) {
    // Non-renderer callers can have no session store at all. Only an
    // unlinked id retains the legacy non-personal lane in that runtime.
    if (
      typeof window === "undefined" &&
      typeof indexedDB === "undefined" &&
      !getSubagentApprovalRoute(sessionId) &&
      !getTeamDispatchContext(sessionId) &&
      !decodeSubSession(sessionId)
    )
      return {
        session: undefined,
        rootSessionId: sessionId,
        binding: undefined,
        personalLane: "unverified" as const,
        personalRunOnly: false,
      }
    throw error
  }
  const session = await db.sessions.get(sessionId)
  let current = session
  let currentId = sessionId
  let personalLineageVerified = true
  const seen = new Set<string>()
  const declaredRoots = new Set<string>()
  for (let depth = 0; depth <= MAX_SESSION_PARENT_DEPTH; depth += 1) {
    if (seen.has(currentId)) throw new Error("Built-in skill session parent cycle")
    seen.add(currentId)
    const route = getSubagentApprovalRoute(currentId)
    if (route?.rootSessionId !== undefined) declaredRoots.add(route.rootSessionId)
    if (declaredRoots.size > 1 || [...declaredRoots].some((id) => !id.trim()))
      throw new Error("Built-in skill session parent ambiguous")
    const parents = [
      current?.parentSessionId,
      current?.attachedChild?.parentSessionId,
      current?.surfaceBinding?.kind === "session" ? current.surfaceBinding.sessionId : undefined,
      decodeSubSession(currentId)?.teamSessionId,
      route?.parentSessionId,
    ].filter((id): id is string => id !== undefined)
    // Tool-enabled teammates have a durable row but register their lineage in
    // the host runtime. Squad runs themselves are ExecutionRuns, not sessions.
    const team = getTeamDispatchContext(currentId)
    let sessionlessTeam = false
    if (team) {
      const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
      const [execution, run] = await Promise.all([
        team.runId ? db.executionRuns.get(agentTeamExecutionRunId(team.runId)) : undefined,
        team.runId ? db.agentTeamRuns.get(team.runId) : undefined,
      ])
      // The team template's sessionId names its creator, not this run's chat.
      const runParents = [
        execution?.sessionId,
        run?.executionConstraints?.sessionId,
        run?.executionConstraints?.triggeredFrom?.sessionId,
      ].filter((id): id is string => id !== undefined)
      sessionlessTeam = !runParents.length
      if (sessionlessTeam) personalLineageVerified = false
      parents.push(...runParents)
    }
    const uniqueParents = [...new Set(parents)]
    if (uniqueParents.length > 1 || uniqueParents.some((id) => !id.trim()))
      throw new Error("Built-in skill session parent ambiguous")
    // A cleaned-up ephemeral middle can lose its own route. The surviving
    // descendant's Host route still names its durable root. Prefer any codec
    // or registered parent edge so conflicts and cycles cannot be skipped.
    const declaredRoot = [...declaredRoots][0]
    const parentId =
      uniqueParents[0] ?? (!current && declaredRoot !== currentId ? declaredRoot : undefined)
    if (!parentId) {
      if (!current && (seen.size > 1 || declaredRoot !== undefined))
        throw new Error("Built-in skill session parent missing")
      if (declaredRoot !== undefined && currentId !== declaredRoot)
        throw new Error("Built-in skill session parent ambiguous")
      const binding =
        (current as typeof current & SessionImAuthority)?.imAuthorityBinding ??
        current?.platformBinding
      return {
        session: session ?? current,
        rootSessionId: currentId,
        binding: sessionlessTeam ? undefined : binding,
        // A session-less Squad has a run root instead of a chat root. Its host
        // registry route permits a run lookup; it never proves personal authority.
        personalRunOnly: sessionlessTeam,
        personalLane:
          personalLineageVerified &&
          current &&
          !binding &&
          !current.agentTurnOwner &&
          current.programmaticCreator === undefined &&
          !current.origin &&
          !current.integrationBinding &&
          !current.collaboration &&
          !["Plugin Agent", "Plugin Agent Session"].includes(current.title) &&
          !current.attachedChild &&
          current.kind !== "subagent" &&
          current.projectRole !== "thread"
            ? ("local-session" as const)
            : ("unverified" as const),
      }
    }
    if (depth === MAX_SESSION_PARENT_DEPTH)
      throw new Error("Built-in skill session parent depth exceeded")
    current = await db.sessions.get(parentId)
    currentId = parentId
  }
  throw new Error("Built-in skill session parent depth exceeded")
}

export async function resolveBuiltInSkillContext(sessionId: string): Promise<BuiltInSkillContext> {
  const { session, rootSessionId, binding, personalLane } =
    await resolveBuiltInSkillSessionBinding(sessionId)
  const ctx: BuiltInSkillContext = { sessionId }
  // Keep generic row-less callers' bare shape; neither an omitted hint nor a
  // supplied one grants authority. Team callers explicitly expose the refusal.
  if (session || getTeamDispatchContext(sessionId)) ctx.personalLane = personalLane
  if (!session) return ctx
  const { getDb } = await import("@/lib/db/schema")
  const db = getDb()
  if (session.projectId) ctx.projectId = session.projectId
  if (session.characterId) ctx.characterId = session.characterId
  const sessionRoot = session?.workingDir?.trim()
  if (sessionRoot) {
    ctx.workspaceRoot = sessionRoot
  } else if (session?.projectId) {
    try {
      const project = await db.projects.get(session.projectId)
      const projectRoot = project ? primaryRootOf(project)?.path.trim() : undefined
      if (projectRoot) ctx.workspaceRoot = projectRoot
    } catch {
      // A missing project row leaves the skill unavailable; connector
      // binding hydration below must still proceed.
    }
  }
  if (!binding) return ctx
  if (!binding.conversationKey || !binding.adapterId || !binding.platform)
    throw new Error("Built-in skill IM binding incomplete")
  ctx.imBinding = {
    adapterId: binding.adapterId,
    platform: binding.platform,
    conversationKey: binding.conversationKey,
  }
  ctx.actingSenders = (
    await resolveBuiltInSkillTurnActors(binding.conversationKey, binding.adapterId, rootSessionId)
  ).actingSenders
  try {
    const { readForResolution } = await import("@/lib/db/conversation-overrides")
    ctx.imOverrideRow = (await readForResolution(binding.conversationKey)) ?? undefined
  } catch {
    // Missing override row is the common case; a failed read must not
    // block the invocation — the dispatcher treats undefined as
    // "no per-chat config" (default gates still apply).
  }
  try {
    const { getAdapterInstance } = await import("@/lib/db/adapter-instances")
    ctx.imAdapterRow = await getAdapterInstance(binding.adapterId)
  } catch {
    // The dispatcher keeps the legacy no-ceiling + secure HITL defaults.
  }
  return ctx
}

function builtInSkillActingSender(
  sender: PlatformIdentity,
  scope?: { tenantKey?: string; appId?: string; unionId?: string },
  principalId?: string
): BuiltInSkillActingSender | undefined {
  if (!sender.remoteUserId?.trim() || (sender.kind && sender.kind !== "human")) return undefined
  return {
    remoteUserId: sender.remoteUserId,
    ...(principalId ? { principalId } : {}),
    ...(typeof scope?.unionId === "string" && scope.unionId.trim()
      ? { unionId: scope.unionId }
      : {}),
  }
}

/** Shared with confirm-card actor scoping: never infer actors from chat history. */
export async function resolveBuiltInSkillTurnActors(
  conversationKey: string,
  adapterId?: string,
  sessionId?: string
): Promise<{ actingSenders: BuiltInSkillActingSenders; initiatorUserId?: string }> {
  try {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const inStatus = (status: "running" | "steering") =>
      db.connectorInboundJobs
        .where("[conversationKey+status+receivedAt]")
        .between([conversationKey, status, -Infinity], [conversationKey, status, Infinity])
    const running = (await inStatus("running").toArray())
      .filter((job) => !adapterId || job.adapterId === adapterId)
      .sort((a, b) => b.receivedAt - a.receivedAt)
    const current = running[0]
    const initiatorUserId = current?.event.sender.remoteUserId
    const unknown = { actingSenders: "unknown" as const, initiatorUserId }
    if (!current?.executionRunId || !sessionId) return unknown
    const run = await db.executionRuns.get(current.executionRunId)
    if (!run || run.sessionId !== sessionId) return unknown
    // Custom live-steer handlers may acknowledge input without returning a run
    // id. A completed steer without attribution cannot safely be left out.
    // Only a message that arrived after this run's own can have been steered
    // into it; an older one belongs to an earlier turn.
    const unattributed = await db.connectorInboundJobs
      .where("[status+updatedAt]")
      .between(["completed", current.createdAt], ["completed", Infinity])
      .filter(
        (job) =>
          job.conversationKey === conversationKey &&
          job.dispatchMode === "steer" &&
          !job.executionRunId &&
          job.createdAt >= current.createdAt
      )
      .first()
    if (unattributed) return unknown
    // Only a live handoff is uncertain. Queued input and a refused handoff
    // marked steer-replay wait for the next turn, so neither contributes here.
    const steering = await inStatus("steering")
      .filter((job) => job.event.channelData?.dispatchIntent !== "steer-replay")
      .first()
    if (steering) return unknown
    if (running.some((job) => job.executionRunId !== current.executionRunId)) return unknown
    const settled = await db.connectorInboundJobs
      .where("executionRunId")
      .equals(current.executionRunId)
      .filter((job) => job.conversationKey === conversationKey && job.status === "completed")
      .toArray()
    const contributors = [...running, ...settled]
    const senders = new Map<string, BuiltInSkillActingSender>()
    for (const job of contributors) {
      if (adapterId && job.adapterId !== adapterId) return unknown
      const scope = job.event.channelData?.identityScope as { unionId?: string } | undefined
      const sender = builtInSkillActingSender(job.event.sender, scope, job.principalId)
      if (!sender) return unknown
      // Retain conflicting union identities rather than hiding one with deduplication.
      senders.set(JSON.stringify(sender), sender)
    }
    return { actingSenders: [...senders.values()], initiatorUserId }
  } catch {
    return { actingSenders: "unknown" }
  }
}
