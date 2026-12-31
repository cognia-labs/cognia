import type { ChatSession } from "@cognia/agent-config-types"

import { desktopWindowOf, type SessionDesktopWindow } from "@/lib/automation/desktop-window"
import {
  remoteWorkspaceExecutionContext,
  remoteWorkspaceOf,
} from "@/lib/workspace/remote-workspace-inheritance"

/** Configuration only: provider history and conversation identity stay local. */
export function inheritableSessionConfig(
  parent: ChatSession,
  purpose: "branch" | "aside" = "branch"
): Partial<ChatSession> {
  const config: Partial<ChatSession> & SessionDesktopWindow = {
    characterId: parent.characterId,
    teamId: parent.teamId,
    // Inherited alongside the other two identity columns: a branch continues
    // the same conversation, so it continues to run on the same executor.
    squadId: parent.squadId,
    disabledSkillIds: parent.disabledSkillIds,
    messageDisplayOverride: parent.messageDisplayOverride,
    model: parent.model,
    providerOverride: parent.providerOverride,
    accountId: parent.accountId,
    // Which models each external agent runs on is configuration, so a branch
    // keeps it. The engine pointer and its retained gateway task links
    // (`engineSession`) are NOT copied: a task's native history
    // belongs to one conversation, and two rows resuming it would interleave
    // two threads in one memory, and deleting either would delete the other's.
    externalAgentModels: parent.externalAgentModels,
    // The engine and the mode the conversation runs on (ADR-0268 §9).
    runtimeRef: parent.runtimeRef,
    composition: inheritableComposition(parent.composition),
    engineMode: parent.engineMode,
    sandboxEnabled: parent.sandboxEnabled,
    computerUseTarget: parent.computerUseTarget,
    // The third sandbox column, and the one that kept being missed. Without it
    // a branch re-resolves its tier from whatever `AppSettings.sandboxTier` says
    // *now* (`lib/sandbox/binding.ts`), so a child of a `microvm` conversation
    // can silently run on `os`. Isolation must never decrease unannounced.
    sandboxTier: parent.sandboxTier,
    // And the release that goes with it: a child of a conversation told to
    // follow the default must not be pinned on its first send.
    sandboxTierFollowsDefault: parent.sandboxTierFollowsDefault,
    systemPrompt: parent.systemPrompt,
    activePresetId: parent.activePresetId,
    workingDir: parent.workingDir,
    // A branch continues on the same Host and workspace (ADR-0244 I8); its
    // working directory above is only meaningful there.
    hostBinding: parent.hostBinding,
    permissionMode: parent.permissionMode,
    bareMode: parent.bareMode,
    debugMode: parent.debugMode,
    briefMode: parent.briefMode,
    outputStyle: parent.outputStyle,
    customOutputStyle: parent.customOutputStyle,
    maxThinkingTokens: parent.maxThinkingTokens,
    toolFilter: parent.toolFilter,
  }
  const executionContext = inheritableExecutionContext(parent)
  if (executionContext) config.executionContext = executionContext
  // The limit to one window of the desktop (ADR-0290 §7) must not fall away. A
  // side question leaves the desktop to the work the window was given to.
  const window = desktopWindowOf(parent)
  if (window !== undefined) config.desktopWindow = purpose === "aside" ? null : window
  // A side question uses one executor, never the parent's whole team or squad.
  // Ordinary branches still inherit both executor identities unchanged.
  if (purpose === "aside") {
    delete config.teamId
    delete config.squadId
  }
  return config
}

/**
 * The execution context a branch, fork or side question of `parent` starts
 * with, or `undefined` to leave the child's own placement alone.
 *
 * A conversation in a lightweight SSH workspace (ADR-0082 D1.2) works in a
 * folder on another machine, and so does every child of it: the child is bound
 * to the same folder, with a task workspace of its own, so it gets no local
 * file or shell tools and the `ssh_workspace_*` tools instead. Without the
 * binding it would run here, in the workspace the parent is merely listed
 * under.
 */
export function inheritableExecutionContext(
  parent: Pick<ChatSession, "executionContext">
): ChatSession["executionContext"] {
  const remote = remoteWorkspaceOf(parent)
  return remote ? remoteWorkspaceExecutionContext(remote) : undefined
}

/**
 * A composition a new conversation may start from: the parent's, without the
 * verified native resume, which names the parent's own engine conversation and
 * would send the child to resume it.
 */
export function inheritableComposition(
  composition: ChatSession["composition"]
): ChatSession["composition"] {
  if (!composition) return undefined
  const {
    verifiedNativeResume: _verified,
    verifiedNativeResumeAgentId: _agentId,
    ...rest
  } = composition
  return rest
}

/** Fill legacy aside gaps without replacing explicit per-aside choices. */
export function missingInheritedSessionConfig(
  existing: ChatSession,
  parent: ChatSession
): Partial<ChatSession> {
  return Object.fromEntries(
    Object.entries(inheritableSessionConfig(parent, "aside")).filter(
      ([key, value]) => value !== undefined && existing[key as keyof ChatSession] === undefined
    )
  ) as Partial<ChatSession>
}
