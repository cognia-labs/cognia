/**
 * Addressing and param helpers shared by every Source Control workflow node
 * (`action.git.*` and `action.stack.*`).
 *
 * Extracted so the stack nodes resolve their repository the same way the git
 * nodes do — one ladder, one error message, one place to change it.
 */

import { hasGitBridge } from "@/lib/git/commands"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { noFolderMessage, runFolder, workspaceFolder } from "../files/root"
import { nonRetryable } from "../shared/executor-support"

export function strParam(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key]
  return typeof v === "string" && v.length > 0 ? v : undefined
}

export function boolParam(params: Record<string, unknown>, key: string): boolean | undefined {
  const v = params[key]
  return typeof v === "boolean" ? v : undefined
}

export function pathsParam(params: Record<string, unknown>): string[] {
  const v = params.paths
  if (!Array.isArray(v)) return ["."]
  const paths = v.filter((x): x is string => typeof x === "string" && x.length > 0)
  return paths.length > 0 ? paths : ["."]
}

/**
 * Resolve the target repository for a git node: an explicit `repoPath`, the
 * workspace named on the node, or the directory the run works in.
 *
 * The folder open in the Source Control panel is not among them. It says what
 * someone is looking at, it can change while the run works, and a commit or a
 * push must not follow it.
 *
 * A Host without git answers every git command with "nothing happened" so that
 * its panel can stay inert. For a step that would be a success it never had.
 */
export async function resolveRepo(ctx: StepExecutionContext): Promise<string> {
  if (!hasGitBridge()) {
    throw nonRetryable("action.git: git is not available here. Run this on a desktop or a server.")
  }
  const explicit = strParam(ctx.params, "repoPath")
  if (explicit) return explicit

  const named = strParam(ctx.params, "projectId")
  const folder = named
    ? await workspaceFolder(named, "action.git")
    : await runFolder(ctx, "action.git")
  if (folder) return folder
  const projectId = named ?? ctx.projectId
  throw nonRetryable(
    projectId
      ? noFolderMessage("action.git", projectId)
      : "action.git: no repository. Set repoPath, or run in a workspace."
  )
}
