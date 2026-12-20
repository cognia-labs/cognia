/**
 * What a child run inherits from a conversation bound to a lightweight SSH
 * workspace (ADR-0082 D1.2, amended by ADR-0235).
 *
 * Such a conversation works in a folder on another machine. Every rule that
 * keeps it there keys off the run's session, `executionContext.workspaceBinding`:
 * the terminal module's capability contribution denies the local file and
 * shell tools, its tool family offers the `ssh_workspace_*` tools (whose calls
 * re-read the binding from the calling session), its context contribution
 * tells the model where it works and whether the folder is trusted, and the
 * cwd resolvers give it no local directory.
 *
 * A dispatched subagent, a plan step and an aside each run on a session of
 * their own. Created without the binding, such a child ran on this
 * desktop with the local tools, in whatever directory its launcher picked. So
 * a child's session is created with the parent's binding in its execution
 * context ({@link remoteWorkspaceExecutionContext}), and gets the denial, the
 * tools, the trust state and the context exactly as its parent does: trust is
 * keyed by the profile and the folder, so the same binding answers the same.
 *
 * The binding is read from the parent's row when the child is launched, and a
 * launcher that cannot read it refuses the child: a child whose workspace is
 * unknown must never start with the local tools. A launcher that resumes a
 * child on a session that already exists checks that the session still carries
 * the binding it was launched with ({@link assertSessionRemoteWorkspace}).
 * A Squad follows the conversation too: each member's session is bound to its
 * own Git worktree on the host, below the folder, which the folder's trust
 * covers (ADR-0082, 2026-12-17 amendment). Work that cannot follow it (an
 * external CLI agent, a Router + Fusion engine role) is refused by its
 * launcher instead.
 */

import type {
  SessionExecutionContext,
  SessionSshWorkspaceBinding,
} from "@cognia/plugin-contract/types/execution-context"

/** Anything that may carry an execution context: a session row, a frozen snapshot. */
export type RemoteWorkspaceSubject =
  { executionContext?: Pick<SessionExecutionContext, "workspaceBinding"> | null } | null | undefined

/** The SSH binding a session works in, or `null` for any other session. */
export function remoteWorkspaceOf(
  subject: RemoteWorkspaceSubject
): SessionSshWorkspaceBinding | null {
  const binding = subject?.executionContext?.workspaceBinding
  return binding?.kind === "ssh"
    ? { kind: "ssh", profileId: binding.profileId, remoteRoot: binding.remoteRoot }
    : null
}

/** Whether two answers name the same remote folder (two `null`s agree). */
export function sameRemoteWorkspace(
  a: SessionSshWorkspaceBinding | null | undefined,
  b: SessionSshWorkspaceBinding | null | undefined
): boolean {
  if (!a || !b) return !a && !b
  return a.profileId === b.profileId && a.remoteRoot === b.remoteRoot
}

/** A stable identity for one remote folder: what task workspaces and recents group by. */
export function remoteWorkspaceKey(
  binding: Pick<SessionSshWorkspaceBinding, "profileId" | "remoteRoot">
): string {
  return `ssh:${binding.profileId}:${binding.remoteRoot}`
}

/**
 * The execution context of a session that works in `binding`: a conversation
 * opened on a remote folder, or a child run of one.
 *
 * `location: "local"` because the turn runs on this desktop; there is no
 * `execution` lease, because there is no local root to lease. `projectId` and
 * `projectRoot` are the type's required compatibility mirrors and stay empty:
 * a remote folder belongs to no local workspace and has no local path.
 * `taskId` is unique per session; a caller that knows the session id passes
 * one derived from it.
 */
export function remoteWorkspaceExecutionContext(
  binding: SessionSshWorkspaceBinding,
  taskId: string = `task-workspace:${globalThis.crypto.randomUUID()}`
): SessionExecutionContext {
  return {
    location: "local",
    workspaceBinding: {
      kind: "ssh",
      profileId: binding.profileId,
      remoteRoot: binding.remoteRoot,
    },
    projectId: "",
    projectRoot: "",
    taskWorkspace: { taskId, workspaceKey: remoteWorkspaceKey(binding) },
  }
}

/** Why a child run of a remote-workspace conversation was refused. */
export class RemoteWorkspaceInheritanceError extends Error {
  readonly code = "remote_workspace_inheritance_failed"
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "RemoteWorkspaceInheritanceError"
  }
}

/**
 * The SSH binding a child of `sessionId` inherits, read from the session's row.
 *
 * `null` when the session is bound to anything else, or when no row exists: a
 * session that is not a conversation has no workspace to hand down. A read
 * that fails throws {@link RemoteWorkspaceInheritanceError}, because the child
 * would otherwise start as if its parent were local.
 */
export async function readInheritedRemoteWorkspace(
  sessionId: string,
  getSession: (id: string) => Promise<RemoteWorkspaceSubject>
): Promise<SessionSshWorkspaceBinding | null> {
  let row: RemoteWorkspaceSubject
  try {
    row = await getSession(sessionId)
  } catch (error) {
    throw new RemoteWorkspaceInheritanceError(
      `the workspace of session ${sessionId} could not be read, so its child run was refused: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error }
    )
  }
  return remoteWorkspaceOf(row)
}

/**
 * The SSH binding the conversation `sessionId` works in, read from its row the
 * way {@link readInheritedRemoteWorkspace} does. A room member's sub-session
 * (`<room>::char::<member>::<turn>`) has no row of its own: it works where its
 * room works. Throws when the row cannot be read.
 */
export async function readConversationRemoteWorkspace(
  sessionId: string
): Promise<SessionSshWorkspaceBinding | null> {
  const [{ decodeSubSession }, { getSession }] = await Promise.all([
    import("@/lib/ai/agent/team/session-id"),
    import("@/lib/db/sessions"),
  ])
  return readInheritedRemoteWorkspace(
    decodeSubSession(sessionId)?.teamSessionId ?? sessionId,
    getSession
  )
}

/**
 * Refuse to run a child on a session that does not work where its launcher
 * says it must: a resumed or reused session whose binding is missing or names
 * another folder. Fail-closed: such a session would otherwise run with the
 * local tools, or on the wrong machine.
 */
export function assertSessionRemoteWorkspace(
  session: RemoteWorkspaceSubject & { id?: string },
  expected: SessionSshWorkspaceBinding | null | undefined
): void {
  const actual = remoteWorkspaceOf(session)
  if (sameRemoteWorkspace(actual, expected)) return
  const where = (binding: SessionSshWorkspaceBinding | null | undefined) =>
    binding ? remoteWorkspaceKey(binding) : "this desktop"
  throw new RemoteWorkspaceInheritanceError(
    `session ${session?.id ?? "?"} works in ${where(actual)}, but its run was launched for ${where(expected)}`
  )
}
