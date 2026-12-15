/**
 * Claude Code's engine mode as the send resolver applies it (ADR-0268 §2).
 *
 * The resolver decides which turns run in a mode, asks the sidecar for the
 * settings layers the mode loads and marks the turn. The sidecar admits the
 * layers (a trusted cwd, skills inside trusted roots), leaves those layers'
 * hooks to the CLI, puts the prompt on the `claude_code` preset and shapes
 * the tool surface (`sidecar/src/runtimes/claude-agent-sdk/`).
 */

import {
  resolveEngineModeForLane,
  type OfficialEngineMode,
} from "@cognia/agent-contracts/engine-mode"
import type {
  AgentSettingSource,
  AppSettings,
  ChatSession,
  SendOptions,
} from "@cognia/agent-config-types"
import { isDescendant } from "@/lib/agents/instructions/paths"

/** The instruction file Claude Code reads itself from a project it loads. */
export const CLAUDE_CODE_INSTRUCTION_FILE = "CLAUDE.md"

/**
 * The mode a Claude Code turn runs in, or `undefined` for a turn that keeps
 * Cognia's own prompt: one off the Agent SDK rail, and every surface that is
 * not a person's main thread (support, side chats, a Host's scratch
 * workspace, team and workflow-editor sessions, embedded and subagent
 * sessions, dispatched children).
 */
export function claudeCodeEngineMode(input: {
  runtime: string
  session: Pick<ChatSession, "kind" | "engineMode"> | null | undefined
  settings: Pick<AppSettings, "claudeCodeRuntime"> | null | undefined
  /** The turn runs on a surface other than the thread itself (see above). */
  otherSurface: boolean
}): OfficialEngineMode | undefined {
  if (input.runtime !== "claude-agent-sdk" || input.otherSurface) return undefined
  if ((input.session?.kind ?? "direct") !== "direct") return undefined
  return resolveEngineModeForLane(
    "claude-agent-sdk",
    input.session?.engineMode,
    input.settings?.claudeCodeRuntime?.engineMode
  )
}

/** Whether `cwd` sits inside one of the workspace's trusted roots. */
export function cwdIsTrusted(cwd: string | undefined, trustedRoots: readonly string[] | undefined) {
  return Boolean(cwd && trustedRoots?.some((root) => root && isDescendant(root, cwd)))
}

/**
 * The settings layers a mode asks the CLI to load: enhanced the project's
 * (`project`, `local`), pure the person's own (`user`) as well. The project's
 * layers only for a trusted cwd: an untrusted folder's settings carry its
 * hooks and permission rules.
 */
export function claudeCodeSettingSources(
  mode: OfficialEngineMode,
  cwdTrusted: boolean
): AgentSettingSource[] {
  const project: AgentSettingSource[] = cwdTrusted ? ["project", "local"] : []
  return mode === "pure" ? ["user", ...project] : project
}

/**
 * Mark a Claude Code turn with its mode once every section is in. The sidecar
 * runs an enhanced turn on the `claude_code` preset with this prompt appended
 * and a pure one on the preset alone (`sendSystemPrompt`), so pure sends none
 * of Cognia's prompt, subagents, servers or plugin tools.
 */
export function applyClaudeCodeEngineMode(opts: SendOptions, mode: OfficialEngineMode): void {
  opts.engineMode = mode
  if (mode !== "pure") return
  delete opts.systemPrompt
  delete opts.appendSystemPrompt
  delete opts.dynamicSystemPrompt
  delete opts.agents
  delete opts.agent
  delete opts.pluginTools
  opts.mcpServers = {}
}

/**
 * The SDK prompt a turn runs on, for its prompt identity: the caller's own,
 * else the `claude_code` preset an engine mode runs on.
 */
export function sdkPromptIdentity(opts: SendOptions): unknown {
  if (opts.claudeAgentSdk?.systemPrompt !== undefined) return opts.claudeAgentSdk.systemPrompt
  return opts.engineMode === "pure" || opts.engineMode === "enhanced"
    ? { type: "preset", preset: "claude_code", engineMode: opts.engineMode }
    : undefined
}
