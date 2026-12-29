/**
 * The directory one plugin tool invocation works in.
 *
 * A tool call outlives the moment it was made: lazy activation, a consent
 * prompt and retries all sit between the call and the process it starts, and
 * the person can switch projects during any of them. Reading "the folder that
 * is open" at spawn time therefore ran a call from one conversation in another
 * conversation's checkout. The invocation seam captures the directory once per
 * logical call instead, and every attempt reads that same answer by the call's
 * `invocationId`.
 *
 * Precedence, most exact first:
 *
 *   1. `workspaceRoot`: the caller already resolved it (a workflow run is bound
 *      to a workspace, not to the screen). `null` says the caller's workspace
 *      has no folder, which never falls through to another one.
 *   2. The conversation: the directory its current turn was placed in, else
 *      the one its next turn would run in (`resolveSessionCwd`), so a managed
 *      worktree or a monorepo subproject is the answer, not the project's
 *      primary root. A conversation without a local directory has none.
 *   3. The call already open in the same run, when a plugin tool that a
 *      workflow step started calls another tool.
 *   4. The open workspace, read when the call was made. Only calls with no
 *      conversation and no run of their own get here.
 */

import { getActiveWorkspaceRoot } from "@/lib/plugin/api/workspace-root"

export type InvocationRoot = () => Promise<string | undefined>

export interface InvocationRootOrigin {
  /** Directory the Host caller resolved; `null` when its workspace has none. */
  workspaceRoot?: string | null
  sessionId?: string
  /** The conversation whose panel made the call. No turn of it needs to run. */
  surfaceSessionId?: string
  executionRunId?: string
}

interface OpenInvocation {
  root: InvocationRoot
  executionRunId?: string
  sessionId?: string
}

const openRoots = new Map<string, OpenInvocation>()

/** The directory that a conversation works in now. Undefined when it has none here. */
export async function resolveSessionRoot(sessionId: string): Promise<string | undefined> {
  const [{ sandboxSessionRuntime }, { resolveSessionCwd }] = await Promise.all([
    import("@/lib/sandbox/session-runtime"),
    import("@/lib/workspace/session-cwd"),
  ])
  const ref = sandboxSessionRuntime.activeRefForSession(sessionId)
  // A delegated child has a placement but no session row of its own.
  const placed = ref ? sandboxSessionRuntime.localPreviewRoot(sessionId, ref) : undefined
  return placed ?? (await resolveSessionCwd(sessionId))
}

/**
 * Capture where a call works, at the moment it is made. The returned resolver
 * answers the same directory every time it is asked.
 */
export function captureInvocationRoot(origin: InvocationRootOrigin): InvocationRoot {
  if (origin.workspaceRoot !== undefined) {
    const root = origin.workspaceRoot ?? undefined
    return async () => root
  }
  const sessionId = origin.sessionId ?? origin.surfaceSessionId
  if (sessionId) {
    let resolved: Promise<string | undefined> | undefined
    return () => (resolved ??= resolveSessionRoot(sessionId))
  }
  // A run works in one workspace. A call with no run has nothing to match: two
  // such calls may belong to different people's clicks.
  if (origin.executionRunId) {
    for (const open of openRoots.values())
      if (open.executionRunId === origin.executionRunId) return open.root
  }
  const root = getActiveWorkspaceRoot()
  return async () => root
}

/** Publish a captured root under its invocation id until the call settles. */
export function openInvocationRoot(
  invocationId: string,
  root: InvocationRoot,
  origin: Pick<InvocationRootOrigin, "executionRunId" | "sessionId" | "surfaceSessionId"> = {}
): () => void {
  const { executionRunId, sessionId = origin.surfaceSessionId } = origin
  openRoots.set(invocationId, { root, executionRunId, sessionId })
  return () => {
    openRoots.delete(invocationId)
  }
}

/**
 * The directory of a running invocation. An id the Host did not open, or one
 * whose call already settled, has none: the caller must refuse rather than
 * pick a directory of its own.
 */
export async function resolveInvocationRoot(
  invocationId: string | undefined
): Promise<string | undefined> {
  return invocationId ? openRoots.get(invocationId)?.root() : undefined
}

/** The run that a running invocation belongs to, if any. */
export function invocationExecutionRunId(invocationId: string | undefined): string | undefined {
  return (invocationId && openRoots.get(invocationId)?.executionRunId) || undefined
}

/** The conversation that a running invocation belongs to, if any. */
export function invocationSessionId(invocationId: string | undefined): string | undefined {
  return invocationId ? openRoots.get(invocationId)?.sessionId : undefined
}
