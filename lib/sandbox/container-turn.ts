/**
 * The tools of a turn whose work runs in a container (ADR-0224).
 *
 * `resolveSendOptions` applies this rule to every turn the Host builds itself.
 * A paired device builds its own options, and there it cannot know that the
 * Host is an always-on one, so the Host applies the rule again when it admits
 * the turn (`lib/work-submission/paired-turn-adapter.ts`):
 *
 *   - no tool that changes files or runs commands in the Host's process;
 *   - the sandboxed tools of this Host in their place, which run in the
 *     conversation's runtime environment.
 *
 * A replacement follows the tool it replaces. A turn that was denied `Bash`
 * gets no `sandbox_bash`, and one that was allowed only `Bash` is allowed it.
 */

import type { SendOptions } from "@cognia/agent-config-types"

import { resolveAiSdkMinimalSurface } from "@/lib/claude/ai-sdk-engine-mode"
import { namespaced } from "@/lib/settings/builtin-tools"
import { RESTRICTED_MODE_DENIED_TOOLS } from "@/lib/workspace/restricted-tools"

/** The built-in plugin whose tools run in the conversation's sandbox. */
export const SANDBOXED_TOOLS_PLUGIN_ID = "cognia-sandboxed-tools"

const PLUGIN_TOOL_PREFIX = "mcp__cognia-plugin-tools__"

/** `sandbox_bash` as the network fence reads it. */
export const SANDBOX_BASH_READ_TOOL = `${PLUGIN_TOOL_PREFIX}sandbox_bash`

/** Each sandboxed tool, and the built-in it stands in for. */
const REPLACES: Readonly<Record<string, string>> = {
  sandbox_bash: "Bash",
  sandbox_edit: "Edit",
  sandbox_write: "Write",
  sandbox_text_editor: "Edit",
}

/** Tells the model which names to use, so it does not ask where `Bash` went. */
export const SANDBOX_TOOLS_HINT =
  "Filesystem-mutating and shell tools are sandboxed in this session. Use " +
  "`sandbox_bash` / `sandbox_edit` / `sandbox_write` / `sandbox_text_editor` " +
  "(from cognia-sandboxed-tools) instead of the SDK builtins; they accept the " +
  "same shape plus an explicit writable/readable scope. The unsandboxed Bash / " +
  "Edit / Write are not available in this session."

/** Every spelling a built-in arrives under: the SDK's, the bare and the MCP one. */
function spellings(tool: string): string[] {
  const bare = tool.toLowerCase()
  return [tool, bare, namespaced(bare)]
}

/** The names of the sandboxed tools that `options` leaves room for. */
export function containerReplacements(options: SendOptions): ReadonlySet<string> {
  if (options.toolSurface === "none") return new Set()
  // Where the device turned a sandbox on, the built-ins are denied for the
  // sandboxed tools' sake, not because the turn may not run commands.
  const denied = new Set(options.sandboxRuntimeRef === undefined ? options.disallowedTools : [])
  return new Set(
    Object.entries(REPLACES)
      .filter(([, tool]) => !spellings(tool).some((name) => denied.has(name)))
      .map(([name]) => name)
  )
}

/**
 * `options` with the rule applied. The sandboxed tools are already among
 * `pluginTools` (`admitHostTools`). `options` itself is not changed.
 */
export function withContainerRule(options: SendOptions): SendOptions {
  // An OS wrapper around the built-in shell is still a process of this Host.
  const { builtinProcessSandbox: _wrapper, ...rest } = options
  const next: SendOptions = {
    ...rest,
    aiSdkSandboxTier: "container",
    disallowedTools: [
      ...new Set([...(options.disallowedTools ?? []), ...RESTRICTED_MODE_DENIED_TOOLS]),
    ],
  }
  if (options.anthropicTools) {
    next.anthropicTools = options.anthropicTools.filter(
      (tool) => tool.name !== "text_editor" && tool.name !== "str_replace_based_edit_tool"
    )
  }
  const replacements = (options.pluginTools ?? [])
    .filter((tool) => tool.pluginId === SANDBOXED_TOOLS_PLUGIN_ID && tool.runsOnHost)
    .map((tool) => tool.name)
  if (options.allowedTools) {
    const allowed = new Set(options.allowedTools)
    for (const name of replacements) {
      if (!spellings(REPLACES[name] ?? name).some((tool) => allowed.has(tool))) continue
      allowed.add(name)
      allowed.add(`${PLUGIN_TOOL_PREFIX}${name}`)
    }
    next.allowedTools = [...allowed]
  }
  if (replacements.length > 0 && !options.appendSystemPrompt?.includes(SANDBOX_TOOLS_HINT)) {
    next.appendSystemPrompt = [options.appendSystemPrompt?.trim(), SANDBOX_TOOLS_HINT]
      .filter(Boolean)
      .join("\n\n")
  }
  if (options.engineMode === "minimal") {
    // The device chose the tools that stay loaded for a turn with no sandbox.
    const pinned = new Set(options.alwaysLoadTools)
    next.alwaysLoadTools = resolveAiSdkMinimalSurface(next, {
      interactive: pinned.has("ask_user"),
      readOnly: pinned.has("grep"),
      scratch: false,
      sandboxed: true,
    })
  }
  return next
}
