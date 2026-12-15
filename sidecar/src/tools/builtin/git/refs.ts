// git_branch + git_remote + git_tag — ref listings (read-only).

import { z } from "zod"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { gitRunner } from "../../../platform/process/git.ts"
import { assertRepo } from "./run.ts"

// ---- git_branch -----------------------------------------------------------

const gitBranchShape = {
  cwd: z.string().min(1).describe("Absolute path inside the git repo."),
  remote: z.boolean().default(false).describe("Include remote-tracking branches."),
}

async function execGitBranch(args: ToolArgs<typeof gitBranchShape>, extra?: ToolHandlerExtra) {
  try {
    const git = gitRunner(extra?.signal)
    await assertRepo(args.cwd, git)
    const argv = ["branch", "-vv"]
    if (args.remote) argv.push("-a")
    const { stdout } = await git(argv, args.cwd)
    return toolText(stdout || "(no branches)")
  } catch (err) {
    return toolError(err, "git_branch")
  }
}

export const gitBranchTool = tool(
  "git_branch",
  "List local (and optionally remote) branches with their tracking info.",
  gitBranchShape,
  execGitBranch
)

// ---- git_remote -----------------------------------------------------------

const gitRemoteShape = {
  cwd: z.string().min(1).describe("Absolute path inside the git repo."),
}

async function execGitRemote(args: ToolArgs<typeof gitRemoteShape>, extra?: ToolHandlerExtra) {
  try {
    const git = gitRunner(extra?.signal)
    await assertRepo(args.cwd, git)
    const { stdout } = await git(["remote", "-v"], args.cwd)
    return toolText(stdout || "(no remotes)")
  } catch (err) {
    return toolError(err, "git_remote")
  }
}

export const gitRemoteTool = tool(
  "git_remote",
  "List remotes with their fetch/push URLs.",
  gitRemoteShape,
  execGitRemote
)

// ---- git_tag --------------------------------------------------------------

const gitTagShape = {
  cwd: z.string().min(1).describe("Absolute path inside the git repo."),
  pattern: z.string().optional().describe("Optional tag glob pattern (e.g. 'v*')."),
}

async function execGitTag(args: ToolArgs<typeof gitTagShape>, extra?: ToolHandlerExtra) {
  try {
    const git = gitRunner(extra?.signal)
    await assertRepo(args.cwd, git)
    const argv = ["tag", "--list"]
    if (args.pattern) argv.push(args.pattern)
    const { stdout } = await git(argv, args.cwd)
    return toolText(stdout || "(no tags)")
  } catch (err) {
    return toolError(err, "git_tag")
  }
}

export const gitTagTool = tool(
  "git_tag",
  "List tags, optionally filtered by glob pattern.",
  gitTagShape,
  execGitTag
)

export { execGitBranch, execGitRemote, execGitTag }
