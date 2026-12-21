/**
 * Pull-request actions available for project coordinator worker threads.
 *
 * Determines applicable PR actions from observed PR status and executes
 * GitHub merge and PR-creation operations with human write-receipt recording.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { OctokitLike, PrDerivedStatus } from "@/lib/github/pr-observe/types"
import { createGithubStackAdapter } from "@/lib/stack/forge/github"
import { publishTeammatePr, type PublishedPr } from "@/lib/squads/pr-feedback/publish"
import { gitPush } from "@/lib/git/commands"
import { getThreadPrWatch, type ThreadPrWatch } from "./pr-watch"
import { createResolveTeamRepo } from "@/lib/github/repository-access"
import { recordHumanGithubWrite } from "@/lib/policy/action-review/human-github-write"
import { repositoryOnHost } from "@/lib/policy/action-review/outbound-targets"

/** Instruction action routed back to a thread as a follow-up user message. */
export type ThreadPrInstruction = "fix-ci" | "address-comments" | "resolve-conflicts"
/** All pull-request actions that can be offered for a project thread. */
export type ThreadPrAction = ThreadPrInstruction | "merge" | "review" | "create"

/** Which actions apply to a thread in a given PR state. */
export function availablePrActions(
  thread: Pick<ChatSession, "executionContext" | "pullRequest">,
  status: PrDerivedStatus | undefined
): ThreadPrAction[] {
  const hasPr = Boolean(thread.pullRequest?.url)
  if (!hasPr || !status || status === "none") {
    return thread.executionContext?.branch && thread.executionContext.worktreePath ? ["create"] : []
  }
  switch (status) {
    case "ci_failed":
      return ["fix-ci", "review"]
    case "changes_requested":
      return ["address-comments", "review"]
    case "merge_conflict":
      return ["resolve-conflicts", "review"]
    case "approved":
    case "mergeable":
      return ["merge", "review"]
    case "merged":
    case "closed":
      return []
    default:
      return ["review"]
  }
}

function requireOctokit(
  watch: ThreadPrWatch,
  repo: string,
  host: { id: string } | undefined
): OctokitLike {
  const octokit = watch.octokitFor(repo, host)
  if (!octokit) throw new Error(`No GitHub access for ${repo}`)
  return octokit
}

/**
 * Squash-merge the thread's pull request. A person's confirmed button, so it
 * records a human receipt for the repository first (ADR-0239).
 */
export async function mergeThreadPr(
  thread: Pick<ChatSession, "pullRequest"> & { id?: string },
  watch: ThreadPrWatch = getThreadPrWatch(),
  record: typeof recordHumanGithubWrite = recordHumanGithubWrite
): Promise<void> {
  const pr = thread.pullRequest
  if (!pr?.number) throw new Error("This thread has no pull request to merge")
  // The watcher resolved this thread's client on the repository's own
  // deployment; the stored PR reference names the repository only.
  const watchedHost = thread.id ? watch.hostOf(thread.id) : undefined
  const resolvedHost = watchedHost ?? (pr.hostId ? { id: pr.hostId } : undefined)
  const octokit = requireOctokit(watch, pr.repo, resolvedHost)
  await record({
    targets: [repositoryOnHost(pr.repo, resolvedHost?.id)],
    operation: "github.mergePr",
    surface: "thread-pr",
    ...(thread.id ? { sessionId: thread.id } : {}),
  })
  await createGithubStackAdapter({ octokit }).merge(pr.repo, pr.number, "squash")
}

/**
 * Push the thread's branch and open a pull request for it (idempotent). A
 * person's button, so it records a human receipt first (ADR-0239).
 */
export async function createThreadPr(
  thread: Pick<ChatSession, "id" | "title" | "executionContext">,
  deps: {
    watch: ThreadPrWatch
    push: (worktreePath: string, branch: string) => Promise<void>
    resolveBase: (
      workingDir: string
    ) => Promise<{ fullName: string; defaultBranch: string; host?: { id: string } } | null>
    record?: typeof recordHumanGithubWrite
  } = {
    watch: getThreadPrWatch(),
    push: pushThreadBranch,
    resolveBase: createResolveTeamRepo(),
  }
): Promise<PublishedPr | null> {
  const branch = thread.executionContext?.branch
  const worktreePath = thread.executionContext?.worktreePath
  if (!branch || !worktreePath) throw new Error("This thread has no branch to publish")
  const repo = await deps.resolveBase(worktreePath)
  if (!repo) throw new Error("The thread's repository is not on github.com")
  const octokit = requireOctokit(deps.watch, repo.fullName, repo.host)
  await (deps.record ?? recordHumanGithubWrite)({
    targets: [repositoryOnHost(repo.fullName, repo.host?.id)],
    operation: "github.openPr",
    surface: "thread-pr",
    sessionId: thread.id,
  })
  return publishTeammatePr(
    octokit,
    { push: deps.push },
    {
      repo: repo.fullName,
      branch,
      baseBranch: repo.defaultBranch,
      worktreePath,
      title: thread.title,
      draft: true,
    }
  )
}

/** Production push seam, matching the team publisher's. */
export function pushThreadBranch(worktreePath: string, branch: string): Promise<void> {
  return gitPush(worktreePath, { remote: "origin", branch, setUpstream: true })
}
