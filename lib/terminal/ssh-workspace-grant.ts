/**
 * What a run of a conversation bound to a lightweight SSH workspace must do
 * without (ADR-0082 D1.2, amended by ADR-0235; ADR-0198 capability grants).
 *
 * The agent runs on this desktop. Its local file and shell tools act on THIS
 * machine, while the conversation works in a folder on another one, so a
 * model that ran `ls` or `grep` locally would be answering about the wrong
 * computer while believing it was remote. Every run of such a conversation is
 * therefore granted a deny list: the Claude Agent SDK's native file and shell
 * tools, every Cognia built-in tool except the few that touch neither the
 * filesystem nor a shell, the first-party sandbox tools (which run here too),
 * and the terminal dock's tools. Its remote work goes through the
 * `ssh_workspace_*` tools instead (`./ssh-workspace-tools.ts`).
 *
 * Kept, because they do not act on this machine's files or shell: web fetch
 * and search, the task and todo bookkeeping tools, the clock, and every tool
 * that is not a local file or shell tool (skills, memory, MCP servers, other
 * modules' tools).
 *
 * The built-in list is derived, not hand-listed: a new built-in is denied
 * unless it is added to the keep list, which is the safe direction to drift.
 * A deny narrows the run, so the contribution refuses the turn when it fails
 * rather than letting the run go ahead with its local tools.
 */

import type { CapabilityContribution } from "@/lib/modules/manifest-types"
import { listBuiltinTools, namespaced } from "@/lib/settings/builtin-tools"

import { TERMINAL_DOCK_ACTIONS, TERMINAL_DOCK_TOOL_PREFIX } from "./dock-tool-schemas"
import { isSshWorkspaceSession } from "./ssh-workspace-binding"

/** The Claude Agent SDK's own file and shell tools. */
export const SDK_NATIVE_LOCAL_TOOLS: readonly string[] = [
  "Bash",
  "BashOutput",
  "KillShell",
  "KillBash",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "NotebookRead",
  "Glob",
  "Grep",
  "LS",
]

/** Built-ins that touch neither this machine's files nor a shell. */
export const KEPT_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "current_time",
])

/** The first-party sandboxed-tools plugin's shell and editors, which run on this machine. */
const SANDBOX_TOOLS: readonly string[] = [
  "sandbox_bash",
  "sandbox_edit",
  "sandbox_write",
  "sandbox_text_editor",
]

const PLUGIN_TOOLS_PREFIX = "mcp__cognia-plugin-tools__"

/** Every tool a run of an SSH-workspace conversation is denied, in every spelling it can arrive under. */
export function sshWorkspaceDeniedLocalTools(): string[] {
  const builtins = listBuiltinTools()
    .map((tool) => tool.name)
    .filter((name) => !KEPT_BUILTIN_TOOLS.has(name))
  const plugin = [
    ...SANDBOX_TOOLS,
    ...TERMINAL_DOCK_ACTIONS.map((action) => `${TERMINAL_DOCK_TOOL_PREFIX}${action}`),
  ]
  return [
    ...new Set([
      ...SDK_NATIVE_LOCAL_TOOLS,
      ...builtins,
      ...builtins.map(namespaced),
      ...plugin,
      ...plugin.map((name) => `${PLUGIN_TOOLS_PREFIX}${name}`),
    ]),
  ]
}

/** The terminal module's capability contribution. */
export const contributions: readonly CapabilityContribution[] = [
  {
    id: "ssh-workspace-local-tools",
    failure: "refuse-turn",
    produce: ({ session }) =>
      isSshWorkspaceSession(session) ? { tools: { deny: sshWorkspaceDeniedLocalTools() } } : null,
  },
]
