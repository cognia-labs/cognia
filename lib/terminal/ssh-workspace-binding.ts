/**
 * A conversation bound to a lightweight SSH workspace (ADR-0082 D1.2, amended
 * by ADR-0235): the `{ kind: "ssh", profileId, remoteRoot }` arm of the
 * session's `workspaceBinding`, and the execution context that carries it.
 *
 * The binding is the only record of where such a conversation works. It has
 * no local directory, so the context's local mirrors stay empty and every
 * local-root resolver (`lib/workspace/session-root.ts`,
 * `lib/workspace/session-workspace.ts`) answers none for it.
 */

import type {
  SessionExecutionContext,
  SessionSshWorkspaceBinding,
} from "@cognia/plugin-contract/types/execution-context"

import {
  remoteWorkspaceExecutionContext,
  remoteWorkspaceKey,
} from "@/lib/workspace/remote-workspace-inheritance"
import { normalizeRemoteRoot } from "@/lib/workspace/remote-trust"

import type { SshHostProfile } from "./ssh-profiles"

export type { SessionSshWorkspaceBinding }

/** The binding a conversation or its context carries, or `null` for any other kind. */
export function sshWorkspaceBindingOf(
  subject:
    | { executionContext?: Pick<SessionExecutionContext, "workspaceBinding"> | null }
    | null
    | undefined
): SessionSshWorkspaceBinding | null {
  const binding = subject?.executionContext?.workspaceBinding
  return binding?.kind === "ssh" ? binding : null
}

/** The same, from a context alone. */
export function sshWorkspaceBindingOfContext(
  context: Pick<SessionExecutionContext, "workspaceBinding"> | null | undefined
): SessionSshWorkspaceBinding | null {
  return sshWorkspaceBindingOf({ executionContext: context })
}

/** Whether the conversation works in a lightweight SSH workspace. */
export function isSshWorkspaceSession(
  subject:
    | { executionContext?: Pick<SessionExecutionContext, "workspaceBinding"> | null }
    | null
    | undefined
): boolean {
  return sshWorkspaceBindingOf(subject) !== null
}

/** A stable identity for one remote folder: what recents and tab titles group by. */
export function sshWorkspaceKey(
  binding: Pick<SessionSshWorkspaceBinding, "profileId" | "remoteRoot">
): string {
  return remoteWorkspaceKey(binding)
}

/** `name:/srv/app`, the label a chip or a recent row shows. */
export function sshWorkspaceLabel(
  binding: Pick<SessionSshWorkspaceBinding, "remoteRoot">,
  profile: Pick<SshHostProfile, "name" | "host"> | null | undefined
): string {
  const host = profile?.name.trim() || profile?.host.trim() || "?"
  return `${host}:${binding.remoteRoot}`
}

/** Why a binding cannot be made. */
export class SshWorkspaceBindingError extends Error {
  readonly code = "ssh_workspace_binding_invalid"
  constructor(message: string) {
    super(message)
    this.name = "SshWorkspaceBindingError"
  }
}

/** A validated binding, its root normalized. Throws {@link SshWorkspaceBindingError}. */
export function sshWorkspaceBinding(
  profileId: string,
  remoteRoot: string
): SessionSshWorkspaceBinding {
  const id = profileId.trim()
  if (!id) throw new SshWorkspaceBindingError("no SSH profile")
  const root = normalizeRemoteRoot(remoteRoot)
  if (!root) throw new SshWorkspaceBindingError(`not an absolute remote path: ${remoteRoot}`)
  return { kind: "ssh", profileId: id, remoteRoot: root }
}

/**
 * The execution context of a new conversation bound to `binding`: the one
 * shape every session working in a remote folder carries, a child run's
 * included (`lib/workspace/remote-workspace-inheritance.ts`). `taskId` is
 * minted before the row exists (the context is part of the row it creates),
 * so it is unique per conversation rather than derived from its id.
 */
export function createSshWorkspaceExecutionContext(
  binding: SessionSshWorkspaceBinding,
  taskId?: string
): SessionExecutionContext {
  return remoteWorkspaceExecutionContext(binding, taskId)
}
