/**
 * No IM channel or bot reaches a conversation in a lightweight SSH workspace
 * (ADR-0082 D1.2, amended by ADR-0235).
 *
 * Such a conversation works in a folder on another machine over a connection
 * this desktop holds only while someone is here; a bot or channel turn would
 * run whenever a message arrives. The workspace badge says bots need Cognia
 * Host on that machine, and this is where the connectors keep that promise:
 * every write that links an existing conversation to an IM conversation asks
 * {@link assertChannelMayLink} first (`rebindConversationToSession`, the
 * owner's cross-channel `/resume`). Sessions a connector creates for its own
 * conversations are never bound to a remote folder, and bot runs only use
 * sessions they own, so neither has a door to one.
 */

import type { ChatSession } from "@cognia/agent-config-types"

/** Why a conversation in a lightweight SSH workspace is never linked to an IM channel. */
export const SSH_WORKSPACE_CHANNEL_REFUSAL =
  "This conversation works in a folder on another machine over SSH, which only runs while this desktop is connected. Bots and IM channels need Cognia Host installed on that machine."

/** A link to an IM channel was refused because the conversation is in a lightweight SSH workspace. */
export class SshWorkspaceChannelRefusal extends Error {
  readonly code = "ssh_workspace_needs_host"
  /** The Host-only capability it names (`HostInstallOnlyCapability`). */
  readonly capability = "bots"
  readonly sessionId: string
  readonly profileId: string
  readonly remoteRoot: string
  constructor(sessionId: string, binding: { profileId: string; remoteRoot: string }) {
    super(SSH_WORKSPACE_CHANNEL_REFUSAL)
    this.name = "SshWorkspaceChannelRefusal"
    this.sessionId = sessionId
    this.profileId = binding.profileId
    this.remoteRoot = binding.remoteRoot
  }
}

/** Throw {@link SshWorkspaceChannelRefusal} when `session` works in a lightweight SSH workspace. */
export function assertChannelMayLink(session: Pick<ChatSession, "id" | "executionContext">): void {
  const binding = session.executionContext?.workspaceBinding
  if (binding?.kind === "ssh") throw new SshWorkspaceChannelRefusal(session.id, binding)
}
