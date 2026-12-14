/**
 * What the model is told about a conversation bound to a lightweight SSH
 * workspace (ADR-0082 D1.2, amended by ADR-0235): where it works, which tools
 * reach that place, and whether the folder is trusted right now.
 *
 * A turn section (`cache: "turn"`): trust can change between two turns (the
 * person trusts the folder from the chip, or a changed host key withdraws it),
 * and the model must not plan a write the next call will refuse. The text
 * names the profile's display name and the remote path, never the account or
 * the address, so the PII gate has nothing to drop it for.
 */

import type { ContextContribution } from "@/lib/modules/manifest-types"

import { readSavedSshHosts } from "./saved-ssh-hosts"
import { sshWorkspaceBindingOf } from "./ssh-workspace-binding"
import type { SshHostProfile } from "./ssh-profiles"
import { SSH_WORKSPACE_TOOL_NAMES } from "./ssh-workspace-tools"
import {
  DEFAULT_SSH_WORKSPACE_TRUST_DEPS,
  resolveRemoteWorkspaceTrust,
  type RemoteWorkspaceTrustState,
  type SshWorkspaceTrustDeps,
} from "./ssh-workspace-trust"

export interface SshWorkspaceContextDeps {
  profiles: () => readonly SshHostProfile[]
  trust: SshWorkspaceTrustDeps
}

const DEFAULT_DEPS: SshWorkspaceContextDeps = {
  profiles: () => readSavedSshHosts(),
  trust: DEFAULT_SSH_WORKSPACE_TRUST_DEPS,
}

const TRUST_LINES: Record<RemoteWorkspaceTrustState, string> = {
  trusted:
    "The folder is trusted: writing files and running commands may proceed, subject to this conversation's permission mode.",
  restricted:
    "The folder is in restricted mode (not trusted): listing and reading work, and writing files or running commands is refused until the person trusts the folder from the workspace chip. Do not retry a refused write or command; tell the person instead.",
  unpinned:
    "The folder is in restricted mode: this desktop has not pinned the server's host key yet, so it cannot be trusted until the person connects to it once. Listing and reading work; writing files and running commands is refused.",
  unavailable:
    "The folder's trust could not be checked, so it is treated as restricted: listing and reading work, and writing files or running commands is refused.",
}

/** The section's text for one workspace. */
export function sshWorkspaceContextText(input: {
  hostName: string
  remoteRoot: string
  trust: RemoteWorkspaceTrustState
}): string {
  return [
    `This conversation works in a lightweight SSH workspace: the folder ${input.remoteRoot} on the SSH host "${input.hostName}", reached from this desktop over SSH with nothing installed on that machine.`,
    `Use ${SSH_WORKSPACE_TOOL_NAMES.join(", ")} for every file and command in it; paths are relative to ${input.remoteRoot} or absolute inside it, and anything outside it is refused.`,
    "This conversation has no local file or shell tools: they would act on this desktop, not on the remote machine, so they are switched off.",
    "There is no sandbox: a command runs with the SSH user's full rights on that machine, and stops if the connection drops.",
    TRUST_LINES[input.trust],
    "Offline runs, sandboxes, scheduled tasks, bots and external CLIs need Cognia Host installed on that machine; suggest installing it when the person asks for one of them.",
  ].join("\n")
}

export function createSshWorkspaceContextContribution(
  deps: SshWorkspaceContextDeps = DEFAULT_DEPS
): ContextContribution {
  return {
    id: "ssh-workspace",
    cache: "turn",
    produce: async ({ session, host }) => {
      const binding = sshWorkspaceBindingOf(session)
      // The tools exist only where SSH and SFTP run.
      if (!binding || host !== "desktop") return null
      const profile = deps.profiles().find((candidate) => candidate.id === binding.profileId)
      if (!profile) {
        return {
          text: `This conversation was bound to a remote SSH workspace (${binding.remoteRoot}) whose SSH host is no longer saved on this desktop. Its files and commands cannot be reached; tell the person to re-add the host or open the workspace again.`,
        }
      }
      const trust = await resolveRemoteWorkspaceTrust(profile, binding.remoteRoot, deps.trust)
      return {
        text: sshWorkspaceContextText({
          hostName: profile.name.trim() || profile.id,
          remoteRoot: binding.remoteRoot,
          trust: trust.state,
        }),
      }
    },
  }
}

/** The terminal module's context contribution. */
export const contributions: readonly ContextContribution[] = [
  createSshWorkspaceContextContribution(),
]
