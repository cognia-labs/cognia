/**
 * Opening a lightweight SSH workspace (ADR-0082 D1.2, amended by ADR-0235):
 * the request every entry point sends, and the steps that bind a new
 * conversation to the folder once it is chosen and its trust decided.
 *
 * Three entry points open one flow: the "Open as workspace…" button on a
 * saved host's card on `/devices`, the terminal dock's new-terminal menu, and
 * the command palette. None of them can mount the dialog itself (the palette
 * closes before its action runs, the dock menu closes on select), so they
 * dispatch a DOM event the always-mounted dialog host
 * (`components/terminal/ssh-workspace/ssh-workspace-open-host.tsx`, a module
 * effect) answers: the remote-folder picker, then the trust prompt on first
 * open, then the bind. The same seam `lib/workspace/workspace-dialog-request.ts`
 * uses.
 *
 * Recent remote workspaces are not a store of their own. Every bind writes a
 * conversation whose execution context names the folder, and the sessions
 * table already keeps those conversations with their update times, so the
 * recents are read back from the conversations ({@link recentSshWorkspaces}).
 * Deleting every conversation in a folder forgets it, which is what deleting
 * them means.
 */

import { fallbackBuiltinRuntimeRef } from "@/lib/agent/session-runtime-choice"
import type { BuiltinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import type { ChatSession } from "@cognia/agent-config-types"

import {
  createSshWorkspaceExecutionContext,
  sshWorkspaceBinding,
  sshWorkspaceBindingOf,
  sshWorkspaceKey,
  type SessionSshWorkspaceBinding,
} from "./ssh-workspace-binding"

export const SSH_WORKSPACE_OPEN_EVENT = "cognia:ssh-workspace:open"

export interface SshWorkspaceOpenRequest {
  /** The saved host to open a folder on; the dialog asks for one when absent. */
  profileId?: string
  /**
   * A folder already chosen (a recent workspace): the picker is skipped and
   * the flow goes straight to the trust check and the bind.
   */
  remoteRoot?: string
}

/** Ask the dialog host to open the flow. A no-op outside a browser. */
export function requestSshWorkspaceOpen(request: SshWorkspaceOpenRequest = {}): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(
    new CustomEvent<SshWorkspaceOpenRequest>(SSH_WORKSPACE_OPEN_EVENT, {
      detail: {
        ...(request.profileId ? { profileId: request.profileId } : {}),
        ...(request.remoteRoot ? { remoteRoot: request.remoteRoot } : {}),
      },
    })
  )
}

let listeningHosts = 0
const hostPresenceListeners = new Set<() => void>()

function setListeningHosts(next: number): void {
  listeningHosts = next
  for (const listener of [...hostPresenceListeners]) listener()
}

/** Whether a request would reach a dialog host right now (the main window mounts one). */
export function hasSshWorkspaceOpenHost(): boolean {
  return listeningHosts > 0
}

/** `useSyncExternalStore` subscription for {@link hasSshWorkspaceOpenHost}. */
export function subscribeSshWorkspaceOpenHost(listener: () => void): () => void {
  hostPresenceListeners.add(listener)
  return () => {
    hostPresenceListeners.delete(listener)
  }
}

/** Subscribe the dialog host. Returns the unsubscribe. */
export function onSshWorkspaceOpenRequest(
  handler: (request: SshWorkspaceOpenRequest) => void
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<SshWorkspaceOpenRequest>).detail
    handler(detail && typeof detail === "object" ? detail : {})
  }
  window.addEventListener(SSH_WORKSPACE_OPEN_EVENT, listener)
  setListeningHosts(listeningHosts + 1)
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    window.removeEventListener(SSH_WORKSPACE_OPEN_EVENT, listener)
    setListeningHosts(listeningHosts - 1)
  }
}

/** One remote folder opened before, newest first in {@link recentSshWorkspaces}. */
export interface RecentSshWorkspace {
  binding: SessionSshWorkspaceBinding
  /** When a conversation in it was last updated. */
  lastUsedAt: number
  /** That conversation. */
  sessionId: string
}

/** The remote folders the conversations were bound to, one row each, newest first. */
export function recentSshWorkspaces(
  sessions: readonly Pick<ChatSession, "id" | "executionContext" | "updatedAt" | "createdAt">[],
  limit = 8
): RecentSshWorkspace[] {
  const byKey = new Map<string, RecentSshWorkspace>()
  for (const session of sessions) {
    const binding = sshWorkspaceBindingOf(session)
    if (!binding) continue
    const at = session.updatedAt || session.createdAt || 0
    const key = sshWorkspaceKey(binding)
    const known = byKey.get(key)
    if (!known || at > known.lastUsedAt) {
      byKey.set(key, { binding, lastUsedAt: at, sessionId: session.id })
    }
  }
  return [...byKey.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, limit)
}

/** A POSIX shell word that is exactly `value`. */
export function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** What the workspace's terminal tab types once it is connected. */
export function sshWorkspaceCdCommand(remoteRoot: string): string {
  return `cd ${posixShellQuote(remoteRoot)}\r`
}

export interface BindSshWorkspaceDeps {
  startNewSession: (input: {
    title: string
    executionContext: ReturnType<typeof createSshWorkspaceExecutionContext>
    runtimeRef: BuiltinRuntimeRef
    rememberChoice: false
  }) => Promise<Pick<ChatSession, "id">>
  /** The built-in engine the conversation runs on. */
  builtinRuntime: () => BuiltinRuntimeRef
}

const DEFAULT_BIND_DEPS: BindSshWorkspaceDeps = {
  startNewSession: async (input) => {
    const { startNewSession } = await import("@/lib/chat/start-session")
    return startNewSession(input)
  },
  builtinRuntime: () => fallbackBuiltinRuntimeRef(),
}

/**
 * Start a NEW conversation bound to the folder, and move the UI to it. The
 * execution context is part of the row it creates, so the conversation never
 * exists unbound. `rememberChoice: false`: a remote folder is not a choice the
 * workspace it is listed under should remember for its next local chat.
 *
 * It starts on the built-in engine, never the workspace's next lane: the
 * `ssh_workspace_*` tools and the grant that takes the local tools away are
 * the built-in runtime's, and an external agent CLI would run on this desktop
 * (the runtime picker refuses one for the conversation, and repairs a lane a
 * character's default moved it to).
 */
export async function bindNewConversationToSshWorkspace(
  input: { profileId: string; remoteRoot: string; title: string },
  deps: BindSshWorkspaceDeps = DEFAULT_BIND_DEPS
): Promise<{ sessionId: string; binding: SessionSshWorkspaceBinding }> {
  const binding = sshWorkspaceBinding(input.profileId, input.remoteRoot)
  const session = await deps.startNewSession({
    title: input.title,
    executionContext: createSshWorkspaceExecutionContext(binding),
    runtimeRef: deps.builtinRuntime(),
    rememberChoice: false,
  })
  return { sessionId: session.id, binding }
}
