/**
 * Where a workflow run came from, worked out once when it is admitted.
 *
 * A step used to know only its project, so a run started from a conversation in
 * a managed worktree wrote into the project's main checkout, and nothing told a
 * run that a person started apart from one that a timer did once it had been
 * handed to a child run, a failure handler or the next process. The run row
 * keeps the answer, and every later executor of the run reads it from there.
 */

import type { WorkflowEntrypoint } from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  WorkflowRunOrigin,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import { resolveScopeProjectId } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { getWorkflowRun } from "@/lib/db/workflows"

import { isInteractiveRun } from "./risk-gate"

/** Entrypoints that nobody at this machine is behind. */
const UNATTENDED_ENTRYPOINTS: ReadonlySet<WorkflowEntrypoint> = new Set([
  "trigger",
  "schedule",
  "http",
  "bot",
])

/** Whether somebody is there to answer a run that starts this way. */
export function isAttendedStart(
  triggeredBy: WorkflowTriggeredFrom | undefined,
  entrypoint: WorkflowEntrypoint | undefined
): boolean {
  if (triggeredBy) return isInteractiveRun(triggeredBy)
  return entrypoint === undefined || !UNATTENDED_ENTRYPOINTS.has(entrypoint)
}

export interface RunOriginInput {
  /** What the caller knows; whatever it leaves out is worked out here. */
  origin?: Partial<WorkflowRunOrigin>
  /** The project of the run this one belongs to (a parent, a retried run). */
  projectId?: string
  triggeredBy?: WorkflowTriggeredFrom
  entrypoint?: WorkflowEntrypoint
  /** The published version that runs; absent for a draft. */
  versionId?: string
  payload: unknown
}

export interface ResolvedRunOrigin {
  origin: WorkflowRunOrigin
  projectId?: string
}

/** What a run takes over from the execution that starts it. */
export interface CallerOrigin {
  origin: Partial<WorkflowRunOrigin>
  projectId?: string
}

/** How a workflow run is named among execution runs. */
const WORKFLOW_RUN_PREFIX = "execution:workflow:"
const MAX_CALLER_DEPTH = 32

/**
 * What a run takes over when something that is running starts it: a step of a
 * workflow run, or a call that such a step made, however deep. It then works
 * where that run does, and has nobody to ask if that run has nobody. The version
 * is left out, because the new run has its own. `undefined` when no workflow run
 * and no schedule stands behind the caller.
 */
export async function originOfCaller(
  executionRunId: string | undefined
): Promise<CallerOrigin | undefined> {
  const seen = new Set<string>()
  let id = executionRunId
  while (id && !seen.has(id) && seen.size < MAX_CALLER_DEPTH) {
    seen.add(id)
    const run = id.startsWith(WORKFLOW_RUN_PREFIX)
      ? await getWorkflowRun(id.slice(WORKFLOW_RUN_PREFIX.length))
      : undefined
    if (run) {
      const { versionId: _own, ...origin } = run.origin ?? {
        attended: isAttendedStart(run.triggeredBy, run.executionBinding?.entrypoint),
      }
      return { origin, ...(run.projectId ? { projectId: run.projectId } : {}) }
    }
    const row = await getDb().executionRuns.get(id)
    if (row && !row.parentRunId && row.actingIdentity?.trigger === "schedule")
      return { origin: { attended: false } }
    id = row?.parentRunId
  }
  return undefined
}

function projectNamedIn(payload: unknown): string | undefined {
  const named = (payload as { projectId?: unknown } | null | undefined)?.projectId
  return typeof named === "string" && named.trim() ? named.trim() : undefined
}

interface Conversation {
  projectId?: string
  /** Its directory on this machine; absent when it works elsewhere. */
  root?: string
}

/** The conversation as it is now, or `undefined` when there is none by that id. */
async function readConversation(sessionId: string): Promise<Conversation | undefined> {
  const { getSession } = await import("@/lib/db/sessions")
  const session = await getSession(sessionId)
  if (!session) return undefined
  const projectId = session.projectId ? { projectId: session.projectId } : {}
  try {
    const { conversationDirectory } = await import("@/lib/plugin/persistent-processes/place")
    const root = await conversationDirectory(sessionId)
    return { ...projectId, ...(root ? { root } : {}) }
  } catch (error) {
    // The run still has its project. Steps that need a directory say so.
    console.warn("workflow run origin: the conversation's directory is unknown", error)
    return projectId
  }
}

async function projectFolder(projectId: string): Promise<string | undefined> {
  try {
    const { findWorkspace } = await import("@/lib/workflow/nodes/files/root")
    return (await findWorkspace(projectId))?.folder
  } catch (error) {
    console.warn("workflow run origin: the project's folder is unknown", error)
    return undefined
  }
}

/**
 * Work out a run's origin and project.
 *
 * The project is, most exact first: the one of the run this one belongs to, the
 * one its payload names, the conversation's, the open one. A payload that names
 * another project than the conversation's means that project's own folder, not
 * the conversation's directory.
 */
export async function resolveRunOrigin(input: RunOriginInput): Promise<ResolvedRunOrigin> {
  const { origin = {}, triggeredBy } = input
  const requestedSession = origin.sessionId ?? triggeredBy?.sessionId
  const conversation = requestedSession ? await readConversation(requestedSession) : undefined

  const projectId =
    input.projectId ??
    projectNamedIn(input.payload) ??
    conversation?.projectId ??
    (await resolveScopeProjectId().catch(() => undefined))

  // Also when the conversation works elsewhere: its project's folder here is a
  // different checkout from the one it means.
  const worksWhereTheConversationDoes =
    conversation && (!conversation.projectId || conversation.projectId === projectId)
  const workspaceRoot =
    origin.workspaceRoot ??
    (worksWhereTheConversationDoes
      ? conversation.root
      : projectId
        ? await projectFolder(projectId)
        : undefined)
  const versionId = input.versionId ?? origin.versionId

  return {
    origin: {
      ...(conversation && requestedSession ? { sessionId: requestedSession } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(versionId ? { versionId } : {}),
      attended: origin.attended ?? isAttendedStart(triggeredBy, input.entrypoint),
    },
    ...(projectId ? { projectId } : {}),
  }
}
