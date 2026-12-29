/**
 * PostToolUse hook that tells the code index which file the agent just edited.
 *
 * The Claude Agent SDK's own editing tools run in its subprocess, so nothing in this
 * process sees them write. The file system reports the change as well, but later,
 * and not everywhere; the agent's next question about its edit should not depend on it.
 */

import path from "node:path"

import type { HookInput, HookOutput } from "./kernel/types.ts"
import { EDIT_TOOLS, extractEditedPath } from "./lsp-diagnostics.ts"
import { reportFileChanges } from "../services/code-graph/index-registry.ts"

/** `cwd` is what a relative path in a tool call is relative to. */
export function buildCodeIndexHooks(
  cwd: string | undefined,
  report: (paths: readonly string[]) => void = reportFileChanges
) {
  const afterEdit = async (input: HookInput): Promise<HookOutput> => {
    const name = input?.tool_name
    const file = name && EDIT_TOOLS.has(name) ? extractEditedPath(name, input.tool_input) : null
    if (file) report([path.resolve(cwd ?? "", file)])
    return {}
  }
  return { PostToolUse: [{ hooks: [afterEdit] }] }
}
