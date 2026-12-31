/**
 * Shared vocabulary and the single write path for the `issue.*` family.
 *
 * Before this module the family was two tools: `issue.create` and
 * `issue.list_projects`. An agent could file an issue and then never touch it
 * again, which made the tracker write-only from a model's point of view.
 *
 * Two rules hold everything here together:
 *
 *   1. **Every write goes through `lib/issues/bulk-actions.ts`.** That module
 *      is the board's own gate: it asks each row's `capabilities` and the
 *      run-active guard before writing, and it is what stops an agent moving
 *      an issue the runtime currently owns or editing a federated row that
 *      only GitHub can change. Calling `lib/db/issues.ts` directly, the way
 *      `issue.create` used to, walks past all of it.
 *   2. **The actor is honest.** A skill invocation is the assistant acting,
 *      never the user typing, so writes are attributed to the session's
 *      character rather than to `{ kind: "human" }`. The activity trail is the
 *      only record of who changed an issue, and it was claiming a person did.
 */

import { z } from "zod"

import type { Issue, IssueActor, IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { IssueBulkAction, IssueBulkOutcome } from "@/lib/issues/bulk-actions"
import type { IssueRunOrigin } from "@/lib/issues/run/types"
import { githubRefOf } from "@/lib/issues/github-ref"
import type { AgentTaskDispatcher } from "@/types/agent/agent-task"
import { resolveBuiltInSkillRunScope } from "../context"
import type { BuiltInSkillContext } from "../types"

export const issueRefSchema = z
  .string()
  .min(1)
  .describe(
    "The issue, either its printed identifier (e.g. 'MERC-12') or its raw id. Identifiers are what the user says, so prefer them."
  )

export const projectRefSchema = z
  .string()
  .min(1)
  .describe("The delivery container, either its key (e.g. 'MERC') or its raw id.")

/**
 * Read one field off the calling session, or `undefined`.
 *
 * Swallows the lookup failure on purpose. A session id that no longer resolves
 * is a reason to fall back to the workspace default and to an unnamed agent,
 * not a reason for the whole tool call to fail, and skills also run in hosts
 * where the session table is not reachable at all.
 */
async function sessionField<T>(
  sessionId: string | undefined,
  pick: (session: import("@cognia/agent-config-types").ChatSession) => T | undefined
): Promise<T | undefined> {
  if (!sessionId) return undefined
  try {
    const { getSession } = await import("@/lib/db/sessions")
    const session = await getSession(sessionId)
    return session ? pick(session) : undefined
  } catch {
    return undefined
  }
}

/**
 * The workspace this invocation writes to.
 *
 * The session's own workspace wins over the UI's active one: a conversation
 * bound to a workspace must not file into whichever workspace the window
 * happens to be showing, and an IM or scheduled session has no window at all.
 */
export async function resolveWorkspaceId(
  ctx: Pick<BuiltInSkillContext, "sessionId" | "projectId">
) {
  if (ctx.projectId) return ctx.projectId
  const bound = await sessionField(ctx.sessionId, (session) => session.projectId)
  if (bound) return bound
  const { useProjectStore } = await import("@/stores/project/project-store")
  const active = useProjectStore.getState().activeProjectId
  if (active) return active
  const { ensureDefaultProject } = await import("@/lib/db/project-scope")
  return (await ensureDefaultProject()).id
}

/**
 * Who the trail should say did this.
 *
 * An agent step of a workflow has no character of its own and writes as that
 * workflow, like the workflow's issue nodes do; the issue trigger reads the
 * actor to not start the workflow on its own writes.
 *
 * Falls back to an id-less agent rather than to a human: a skill call is an
 * agent acting even when the character behind it cannot be resolved, and
 * naming the wrong kind is worse than naming no id.
 */
export async function resolveIssueActor(
  ctx: Pick<BuiltInSkillContext, "sessionId" | "characterId" | "executionRunId">
): Promise<IssueActor> {
  const characterId =
    ctx.characterId ?? (await sessionField(ctx.sessionId, (session) => session.characterId))
  if (!characterId) {
    try {
      const { workflowBehind, workflowIssueActorId } =
        await import("@/lib/workflow/runtime/event-cause")
      const cause = await workflowBehind(ctx)
      if (cause) {
        return { kind: "agent", id: workflowIssueActorId(cause.workflowId), label: "Workflow" }
      }
    } catch {
      // No run history on this host: the agent stays unnamed.
    }
    return { kind: "agent" }
  }
  try {
    const { resolveCharacterById } = await import("@/lib/db/characters")
    const character = await resolveCharacterById(characterId)
    return { kind: "agent", id: characterId, ...(character?.name ? { label: character.name } : {}) }
  } catch {
    return { kind: "agent", id: characterId }
  }
}

/**
 * Where a run this skill call starts was asked for. Only a confirmation of
 * THIS call names it: a remembered session grant approves the tool, not a start
 * on a paused project or an untriaged issue.
 */
export function issueRunOriginOf(
  ctx: Pick<BuiltInSkillContext, "imBinding" | "humanConfirmed">
): IssueRunOrigin {
  if (ctx.imBinding) return "im"
  return ctx.humanConfirmed === true ? "interactive" : "agent"
}

/**
 * The conversation behind this call, as the owner of the work it starts
 * (ADR-0288 §13): it may stop, steer, retry and rework that work without
 * asking. A plugin can call a skill in the name of any conversation, so its
 * calls own nothing.
 */
export function dispatcherOf(
  ctx: Pick<BuiltInSkillContext, "sessionId" | "executionRunId" | "outboundAuthorization">
): AgentTaskDispatcher | undefined {
  if (ctx.outboundAuthorization?.kind === "plugin") return undefined
  const { sessionId, runId } = resolveBuiltInSkillRunScope(ctx)
  return sessionId ? { sessionId, ...(runId ? { runId } : {}) } : undefined
}

/** An issue named by identifier or id, refused when it is outside `workspaceId`. */
export async function resolveIssue(ref: string, workspaceId: string): Promise<Issue> {
  const { getIssue, getIssueByIdentifier } = await import("@/lib/db/issues")
  const trimmed = ref.trim()
  const found =
    (await getIssueByIdentifier(trimmed.toUpperCase())) ?? (await getIssue(trimmed)) ?? undefined
  if (!found) throw new Error(`No issue matches ${JSON.stringify(ref)}`)
  // Scope check, not a formality: identifiers are unique across every
  // workspace, so a bare `MERC-12` can name a row this session may not touch.
  if (found.projectId !== workspaceId) {
    throw new Error(`Issue ${found.identifier} belongs to another workspace`)
  }
  return found
}

/** A container named by key or id, refused when it is outside `workspaceId`. */
export async function resolveIssueProject(ref: string, workspaceId: string): Promise<IssueProject> {
  const { getIssueProject, getIssueProjectByKey } = await import("@/lib/db/issue-projects")
  const trimmed = ref.trim()
  const found =
    (await getIssueProjectByKey(trimmed.toUpperCase())) ?? (await getIssueProject(trimmed))
  if (!found) throw new Error(`No issue project matches ${JSON.stringify(ref)}`)
  if (found.projectId !== workspaceId) {
    throw new Error(`Issue project ${found.key} belongs to another workspace`)
  }
  return found
}

/**
 * Apply one board action to one issue through the board's own gate.
 *
 * Returns the gate's verdict rather than throwing on refusal: "the runtime
 * owns this issue right now" is an answer the model should relay, not an
 * error it should retry.
 */
export async function applyIssueAction(
  issue: Issue,
  action: IssueBulkAction,
  by: IssueActor
): Promise<IssueBulkOutcome> {
  const { toUnifiedIssue } = await import("@/lib/issues/sources/local-source")
  const { hasActiveIssueRun } = await import("@/lib/db/issue-runs")
  const { applyIssueBulkAction } = await import("@/lib/issues/bulk-actions")

  const item = toUnifiedIssue(issue)
  const running = (await hasActiveIssueRun(issue.id))
    ? new Set([item.unifiedId])
    : new Set<string>()
  return applyIssueBulkAction([item], action, by, running)
}

/** Turn a gate outcome into the shape every write tool reports. */
export function describeOutcome(outcome: IssueBulkOutcome, field: string) {
  if (outcome.applied > 0) return { field, status: "applied" as const }
  if (outcome.failed > 0) return { field, status: "failed" as const }
  return { field, status: "refused" as const, reason: outcome.reason ?? "unknown" }
}

/** The one issue shape every tool in this family returns. */
export function summariseIssue(issue: Issue) {
  const github = githubRefOf(issue)
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    ...(issue.description ? { description: issue.description } : {}),
    status: issue.status,
    priority: issue.priority,
    issueProjectId: issue.issueProjectId,
    assignee: issue.assignee ?? null,
    labelIds: issue.labelIds,
    createdBy: issue.createdBy,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    ...(github ? { github } : {}),
    ...(issue.parentId ? { parentId: issue.parentId } : {}),
    ...(issue.blockedBy?.length ? { blockedBy: issue.blockedBy } : {}),
    ...(issue.dueDate !== undefined ? { dueDate: issue.dueDate } : {}),
    ...(issue.estimate !== undefined ? { estimate: issue.estimate } : {}),
    ...(issue.stage !== undefined ? { stage: issue.stage } : {}),
    ...(issue.cycleId ? { cycleId: issue.cycleId } : {}),
    ...(issue.externalRefs?.length ? { externalRefs: issue.externalRefs } : {}),
  }
}
