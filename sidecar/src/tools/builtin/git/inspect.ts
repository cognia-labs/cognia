// git_repo_inspect + git_changes — repo snapshot (read-only).

import { z } from "zod"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { gitRunner } from "../../../platform/process/git.ts"
import { assertRepo } from "./run.ts"

// ---- git_repo_inspect -----------------------------------------------------

const gitRepoInspectShape = {
  cwd: z.string().min(1).describe("Absolute path inside the git repo."),
}

async function execGitRepoInspect(
  args: ToolArgs<typeof gitRepoInspectShape>,
  extra?: ToolHandlerExtra
) {
  try {
    const git = gitRunner(extra?.signal)
    await assertRepo(args.cwd, git)
    const [topLevel, headRef, headHash, upstream] = await Promise.all([
      git(["rev-parse", "--show-toplevel"], args.cwd).then((r) => r.stdout.trim()),
      git(["symbolic-ref", "--short", "HEAD"], args.cwd)
        .then((r) => r.stdout.trim())
        .catch(() => null),
      git(["rev-parse", "HEAD"], args.cwd)
        .then((r) => r.stdout.trim())
        .catch(() => null),
      git(["rev-parse", "--abbrev-ref", "@{upstream}"], args.cwd)
        .then((r) => r.stdout.trim())
        .catch(() => null),
    ])
    return toolText({ topLevel, headRef, headHash, upstream })
  } catch (err) {
    return toolError(err, "git_repo_inspect")
  }
}

export const gitRepoInspectTool = tool(
  "git_repo_inspect",
  "Return repo top-level, current branch, HEAD hash, and upstream tracking info.",
  gitRepoInspectShape,
  execGitRepoInspect
)

// ---- git_changes ----------------------------------------------------------

const gitChangesShape = {
  cwd: z.string().min(1).describe("Absolute path inside the git repo."),
}

async function execGitChanges(args: ToolArgs<typeof gitChangesShape>, extra?: ToolHandlerExtra) {
  try {
    const git = gitRunner(extra?.signal)
    await assertRepo(args.cwd, git)
    const { stdout } = await git(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      args.cwd
    )
    const entries = []
    const fields = stdout.split("\0")
    for (let i = 0; i < fields.length - 1; i++) {
      const record = fields[i]!
      const status = record.slice(0, 2)
      // In porcelain -z the destination comes first, then a separate source.
      entries.push({
        status,
        file: record.slice(3),
        ...(/[RC]/.test(status) ? { originalFile: fields[++i] } : {}),
      })
    }
    return toolText({ count: entries.length, entries })
  } catch (err) {
    return toolError(err, "git_changes")
  }
}

export const gitChangesTool = tool(
  "git_changes",
  "List changed files in the working tree (porcelain v1, structured as JSON).",
  gitChangesShape,
  execGitChanges
)

export { execGitRepoInspect, execGitChanges }
