/**
 * What a live voice model may use by itself: plugin tools that only read,
 * within the limits of the conversation's agent. Everything that changes
 * something is a delegated task.
 *
 * A voice call is no agent turn, so nothing has bound a runtime for it. The
 * tools run directly on this machine, and only for a conversation that works
 * here itself. The same rules decide what is offered and, at each call, what
 * still runs: the agent, its limits or its place may change during the call.
 */

import { MINIMAL_PRESET_ID } from "@/lib/agent/composition/preset-catalog"
import { sessionComposition } from "@/lib/agent/session-runtime-choice"
import { toolOwnerBeforePlugin } from "@/lib/ai/agent/execution/contributions/tool-contributions"
import {
  finalizeToolSurface,
  surfaceAdmitsPluginTool,
} from "@/lib/ai/agent/execution/tool-surface-finalizer"
import { allowsOcrToolCall } from "@/lib/claude/ocr-tool-gate"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession } from "@/lib/db/sessions"
import { getSettings } from "@/lib/db/settings"
import { findDeclaredModuleTool } from "@/lib/modules/tool-declarations"
import { handlePluginToolExec } from "@/lib/plugin/bridge/agent-tool-dispatch"
import { buildPluginToolsManifest } from "@/lib/plugin/bridge/sidecar-tools-bridge"
import { sessionRunsHere } from "@/lib/plugin/persistent-processes/place"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"

import type { RealtimeToolExecutionRequest, RealtimeToolExecutionResult } from "./tool-runtime"
import type { PluginToolEntry } from "./tools"

/**
 * Whether a tool is a mere lookup. One that asks a person each time is not,
 * even when it calls itself reading: uploading a file only reads it. Nor is one
 * that reads secrets. And a provider may take a call back at any time, so a
 * tool that cannot stop is left out.
 */
function onlyReads(tool: PluginToolEntry): boolean {
  if (tool.requiresApproval) return false
  const declared = findDeclaredModuleTool(tool.name)?.declaration
  if (!declared) return tool.access === "read" && toolOwnerBeforePlugin(tool.name) === undefined
  const { effect, consent, secrets, cancellable } = declared
  return effect === "read" && consent !== "per-call" && !secrets && cancellable !== false
}

export async function listLiveVoiceReadTools(sessionId: string): Promise<PluginToolEntry[]> {
  if (isRemoteHostActive() || !(await sessionRunsHere(sessionId))) return []
  const [session, settings] = await Promise.all([getSession(sessionId), getSettings()])
  // A workflow conversation and a minimal agent have a fixed list of tools, and
  // no plugin's lookup is on it.
  if (!session || session.kind === "workflow-editor") return []
  if (sessionComposition(session).presetId === MINIMAL_PRESET_ID) return []
  const character = session.characterId
    ? await resolveCharacterById(session.characterId)
    : undefined
  if (character?.disablePluginTools) return []
  const surface = finalizeToolSurface(
    {
      ...(character?.allowedTools?.length ? { allowedTools: character.allowedTools } : {}),
      disallowedTools: character?.disallowedTools,
    },
    session.toolFilter ?? character?.toolFilter ?? settings.toolFilter
  )
  return buildPluginToolsManifest().filter(
    (tool) => onlyReads(tool) && surfaceAdmitsPluginTool(surface, tool.name)
  )
}

export async function runLiveVoiceReadTool({
  sessionId,
  callId,
  name,
  args,
  signal,
}: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult> {
  const tool = (await listLiveVoiceReadTools(sessionId)).find((entry) => entry.name === name)
  if (!tool || !(await allowsOcrToolCall(tool.pluginId, name, args, sessionId))) {
    return { error: `tool "${name}" is no longer available in this conversation` }
  }
  const { result, error } = await handlePluginToolExec({
    type: "plugin_tool_exec",
    sessionId,
    toolUseId: callId,
    name,
    args,
    abortSignal: signal,
    outsideTurn: true,
  })
  return { result, error }
}
