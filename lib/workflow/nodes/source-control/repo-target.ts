/**
 * Addressing and param helpers shared by every Source Control workflow node
 * (`action.git.*` and `action.stack.*`).
 *
 * Extracted so the stack nodes resolve their repository the same way the git
 * nodes do — one ladder, one error message, one place to change it.
 */

import { matchGlob } from "@cognia/plugin-contract/lib/claude/permissions/ruleset"

import { collectPaths } from "@/lib/git/change-paths"
import { gitStatus, hasGitBridge } from "@/lib/git/commands"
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

/**
 * The files a stage node names.
 *
 * No `paths` at all means every change. An empty list means none of them: it is
 * what an expression gives when an earlier step found no file, and staging the
 * whole tree for it would commit what nobody picked. An entry is a file or a
 * folder; with `*` or `?` it is matched against the changed files.
 *
 * The files are read from the status first, so the step can say what it staged
 * and the backend keeps refusing `.` and other paths that are not one file or
 * folder inside the repository.
 */
export async function stagePaths(params: Record<string, unknown>, repo: string): Promise<string[]> {
  const raw = typeof params.paths === "string" ? [params.paths] : params.paths
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
      throw nonRetryable("action.git.stage: paths must be a list of file paths.")
    }
    const named = (raw as string[]).map((entry) => entry.trim()).filter(Boolean)
    if (!named.some(isGlob)) return named
    const { changes } = await gitStatus(repo)
    return Array.from(
      new Set(
        named.flatMap((entry) =>
          isGlob(entry) && !changes.some((change) => change.path === entry)
            ? collectPaths(changes.filter((change) => matchGlob(entry, change.path)))
            : [entry]
        )
      )
    )
  }
  const { changes, merge } = await gitStatus(repo)
  if (merge.length > 0) {
    // `git add` is how a conflict is marked as resolved.
    throw nonRetryable(
      `action.git.stage: ${merge.length} file(s) still have conflicts (${merge[0].path}). ` +
        "Resolve them first, or name the files to stage."
    )
  }
  return collectPaths(changes)
}

function isGlob(path: string): boolean {
  return /[*?]/.test(path)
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
