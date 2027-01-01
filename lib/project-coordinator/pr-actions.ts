/**
 * Pull-request actions available for project coordinator worker threads.
 *
 * Determines applicable PR actions from observed PR status and executes
 * GitHub merge and PR-creation operations with human write-receipt recording.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { OctokitLike, PrDerivedStatus } from "@/lib/github/pr-observe/types"
import {
  getSessionPrObservation,
  type SessionPrObservationRow,
} from "@/lib/db/session-pr-observations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { gitPush, runGitUserAction } from "@/lib/git/commands"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { createResolveOctokit } from "@/lib/github/repository-access"
import { recordHumanGithubWrite } from "@/lib/policy/action-review/human-github-write"
import { repositoryOnHost } from "@/lib/policy/action-review/outbound-targets"
import { openBranchPullRequest, type OpenBranchPullRequestResult } from "@/lib/scm/pull-request"
import { createGithubStackAdapter } from "@/lib/stack/forge/github"
import type { GitPushResult } from "@cognia/plugin-contract/types/git/index"
import { getThreadPrWatch } from "./pr-watch"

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

export interface MergeThreadPrDeps {
  /** What the watch last read, which is what the person pressed Merge on. */
  observation(sessionId: string): Promise<SessionPrObservationRow | undefined>
  /** The deployment a tracked thread's repository lives on. */
  hostOf(sessionId: string): GithubHost | undefined
  /** A client with the local person's own access; null without any. */
  octokitFor(repo: string, host: GithubHost): Promise<OctokitLike | null>
  record: typeof recordHumanGithubWrite
}

const MERGE_DEPS: MergeThreadPrDeps = {
  observation: getSessionPrObservation,
  hostOf: (sessionId) => getThreadPrWatch().hostOf(sessionId),
  octokitFor: (repo, host) =>
    createResolveOctokit()(repo, host, { localAuthorization: LOCAL_PERSON_RUN }),
  record: recordHumanGithubWrite,
}

/**
 * Squash-merge the thread's pull request at the commit, and into the branch,
 * whose state offered the button. GitHub refuses when either has changed since.
 * A person's confirmed button, so it uses that person's access and records a
 * human receipt for the repository first (ADR-0239).
 */
export async function mergeThreadPr(
  thread: Pick<ChatSession, "id" | "pullRequest">,
  overrides: Partial<MergeThreadPrDeps> = {}
): Promise<void> {
  const deps = { ...MERGE_DEPS, ...overrides }
  const pr = thread.pullRequest
  if (!pr?.number) throw new Error("This thread has no pull request to merge")
  const seen = (await deps.observation(thread.id))?.facts
  if (!seen?.fetched || seen.pr.number !== pr.number) {
    throw new Error(`#${pr.number} has not been read yet`)
  }
  // The stored reference names the deployment only when it is not github.com.
  const host =
    deps.hostOf(thread.id) ?? (pr.hostId ? parseGithubHost(pr.hostId) : undefined) ?? GITHUB_DOT_COM
  const octokit = await deps.octokitFor(pr.repo, host)
  if (!octokit) throw new Error(`No GitHub access for ${pr.repo}`)
  await deps.record({
    targets: [repositoryOnHost(pr.repo, host.id)],
    operation: "github.mergePr",
    surface: "thread-pr",
    sessionId: thread.id,
  })
  await createGithubStackAdapter({ octokit }).merge(pr.repo, pr.number, {
    headSha: seen.pr.headSha,
    baseBranch: seen.pr.targetBranch,
    method: "squash",
  })
}

export interface CreateThreadPrDeps {
  push(worktreePath: string, branch: string): Promise<GitPushResult>
  open: typeof openBranchPullRequest
}

const CREATE_DEPS: CreateThreadPrDeps = {
  push: (worktreePath, branch) =>
    runGitUserAction("git_push", () => gitPush(worktreePath, { branch, setUpstream: true })),
  open: openBranchPullRequest,
}

/**
 * Push the thread's branch where it goes, and open a draft pull request for it
 * there. A person's button; pressing it again finds the pull request it opened.
 */
export async function createThreadPr(
  thread: Pick<ChatSession, "id" | "title" | "executionContext">,
  overrides: Partial<CreateThreadPrDeps> = {}
): Promise<OpenBranchPullRequestResult> {
  const deps = { ...CREATE_DEPS, ...overrides }
  const branch = thread.executionContext?.branch
  const worktreePath = thread.executionContext?.worktreePath
  if (!branch || !worktreePath) throw new Error("This thread has no branch to publish")
  const { target } = await deps.push(worktreePath, branch)
  return deps.open({
    repoPath: worktreePath,
    pushed: target,
    title: thread.title,
    body: "",
    draft: true,
    sessionId: thread.id,
    surface: "thread-pr",
  })
}
