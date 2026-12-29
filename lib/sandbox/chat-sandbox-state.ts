/**
 * What a chat's sandbox indicators say (ADR-0028): the composer's shield and
 * the summary card.
 *
 * They report where the chat's commands and file changes run, not what this
 * device is able to isolate. On an always-on Host that is the Host's decision
 * (ADR-0224, `./host-task-placement.ts`): the session, character and app
 * settings apply there only to a project that opted out of containers.
 */

import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"
import type { SandboxShellTier } from "@cognia/plugin-contract/types/sandbox/index"

import {
  chooseEnvironment,
  type WorkspaceEnvironments,
} from "@/lib/project-environment/environment-choice"

import { resolveSandboxEnabled, resolveSandboxSessionBinding } from "./binding"
import { resolveHostTaskPlacement, type HostTaskSession } from "./host-task-placement"

export type ChatSandboxState =
  | SandboxShellTier
  | "off"
  /** The turns run on an external agent, which these settings do not govern. */
  | "external"
  | "ssh"
  /** The always-on Host follows a setting that this device does not have. */
  | "host"

/** What an always-on Host does with a chat's commands, as far as a device can tell. */
export type HostChatWork = "container" | "host-process" | "unknown"

/**
 * The Host's own rule, answered from the environments it has for the project,
 * as this device last read them. A choice that cannot be used is `unknown`, and
 * so is a Host process on a Host that does not say whether it is shared:
 * claiming a container for a project that runs as host processes would promise
 * isolation there is none of.
 *
 * `sharedHost` rejects when the Host did not answer. It is asked only when the
 * answer depends on it.
 */
export async function hostChatWork(
  session: HostTaskSession | null | undefined,
  environments: WorkspaceEnvironments,
  sharedHost: () => Promise<boolean>
): Promise<HostChatWork> {
  let unknown = false
  const placement = await resolveHostTaskPlacement(session, {
    isHost: () => true,
    host: async () => ({
      alwaysOn: true,
      multiTenant: await sharedHost().catch(() => {
        unknown = true
        return false
      }),
    }),
    selection: async (_projectId, choice) => {
      const chosen = chooseEnvironment(environments, choice)
      unknown = chosen.kind === "unavailable"
      return chosen.kind === "environment"
        ? { runtime: chosen.environment.runtime, policy: chosen.environment.policy }
        : { runtime: undefined, policy: undefined }
    },
  })
  if (unknown) return "unknown"
  return placement.kind === "host-process" ? "host-process" : "container"
}

export function resolveChatSandboxState(input: {
  session: ChatSession | null | undefined
  character?: Pick<Character, "sandboxEnabled" | "sandboxTier"> | null
  appSettings?: Pick<AppSettings, "sandboxDefaultEnabled" | "sandboxTier"> | null
  /**
   * The chat works in a lightweight SSH workspace (ADR-0082 D1.2): on another
   * machine through `ssh_workspace_*`, with the local and sandbox shells taken
   * away for the run. No switch here isolates anything there.
   */
  sshWorkspace?: boolean
  /**
   * The session's turns run on an external agent (Pi, Codex, an ACP agent) or
   * a host-owned configuration rather than the built-in SDK runtime.
   *
   * Checked before the settings because they do not govern that lane at all:
   * the external branch of the send path reads none of the sandbox options it
   * resolves. Reporting "Sandbox off — SDK builtin Bash / Edit / Write are
   * unrestricted" there described a switch that does nothing and tools that do
   * not exist.
   */
  externalRuntime?: boolean
  /** Set when the chat runs on an always-on Host. */
  hostWork?: HostChatWork
}): ChatSandboxState {
  if (input.sshWorkspace) return "ssh"
  if (input.externalRuntime) return "external"
  if (input.hostWork === "container") return "container"
  if (input.hostWork === "unknown") return "host"
  // The ladder the send path binds with, so an indicator and the actual
  // routing decision can never disagree.
  const layers = {
    session: input.session ?? undefined,
    character: input.character ?? undefined,
    appSettings: input.appSettings ?? undefined,
  }
  return resolveSandboxEnabled(layers) ? resolveSandboxSessionBinding(layers).shellTier : "off"
}
