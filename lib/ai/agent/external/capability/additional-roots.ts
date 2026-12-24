/**
 * Whether an external agent takes more than one workspace root (ADR-0147,
 * 2026-11-08 amendment; ADR-0090 external SSOT).
 *
 * A multi-repository run gives an agent the task copies of the workspace's
 * other repositories as extra roots beside its working directory. Only an
 * agent whose capability profile (`workspace.additional-roots`) says it takes
 * them is handed them; every other one works in the primary repository only,
 * as the capability matrix says. `native` means its own tools open them.
 * `equivalent` means only Cognia's file and shell tools do (DeepSeek Harness
 * confines its own to one root), so it counts where the run mounts those.
 *
 * The refusals cover the documented refusals (Codex's static
 * `writableRoots`, Aider's one workspace per session, A2A's remote agent, an
 * OpenCode V2 session's single location) and `unknown` alike: an ACP agent
 * that did not advertise `sessionCapabilities.additionalDirectories` at its
 * handshake would refuse the whole session if it were handed them.
 */

import {
  isCapabilityUsable,
  type ExternalAgentCapabilityProfileV1,
} from "@cognia/agent-config-types/external-agent-capability"

export function acceptsAdditionalRoots(
  profile: Pick<ExternalAgentCapabilityProfileV1, "effective"> | null | undefined,
  run: {
    /** Whether the run mounts Cognia's own file and shell tools for the agent. */
    cogniaFileTools: boolean
  }
): boolean {
  const level = profile?.effective["workspace.additional-roots"]?.level
  if (!level || !isCapabilityUsable(level)) return false
  return level === "native" || run.cogniaFileTools
}
