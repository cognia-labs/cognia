/**
 * The pull request of the branch a person has checked out: finding it, reading
 * it again and again, and everything they do to it from the Source Control
 * page.
 *
 * A session belongs to one checkout. It keeps the repository and the client it
 * resolved, because resolving credentials may run `gh`, and drops both when
 * GitHub refuses something, so a new sign-in is picked up by the next read.
 *
 * Every write is a button a person pressed, so each proceeds with a human
 * receipt written before it (ADR-0239), and is about the pull request as it was
 * shown: a review and a place in the merge queue name the head they are for.
 */

import {
  dequeuePullRequest,
  enqueuePullRequest,
  markReadyForReview,
  readBranchPullRequest,
  replyToThread,
  requestReview,
  searchReviewers,
  setThreadResolved,
  submitReview,
  type BranchPullRequest,
  type GithubClient,
  type PullRequestReviewer,
  type PullRequestVerdict,
} from "@/lib/github/branch-pull-request"
import type {
  GitPushResult,
  GitPushTarget,
  GitRemote,
} from "@cognia/plugin-contract/types/git/index"

import {
  branchOfRef,
  openBranchPullRequest,
  repositoryTargetOf,
  withBranchDefaults,
  type BranchPullRequestDeps,
  type BranchRepository,
  type OpenBranchPullRequestResult,
} from "./pull-request"

/** What opening a (new) pull request would do. */
export interface BranchProposal {
  repository: string
  baseBranch: string
  /** What a push would send, and where. */
  target: GitPushTarget
}

export type BranchPullRequestView =
  /** HEAD is on a commit, not on a branch. */
  | { kind: "no_branch" }
  | { kind: "no_remote" }
  /** The branch is not pushed to a GitHub this app knows. */
  | { kind: "no_repository"; remote: string }
  | { kind: "no_credentials"; repository: string }
  /** The branch others are proposed into. */
  | { kind: "default_branch"; repository: string; branch: string }
  | ({ kind: "none" } & BranchProposal)
  | ({ kind: "found"; pullRequest: BranchPullRequest } & BranchProposal)

export type PullRequestWrite =
  | { kind: "reply"; threadId: string; body: string }
  | { kind: "resolve"; threadId: string; resolved: boolean }
  | { kind: "review"; verdict: PullRequestVerdict; body: string }
  | { kind: "request_review"; reviewer: Pick<PullRequestReviewer, "name" | "kind"> }
  | { kind: "ready" }
  | { kind: "enqueue" }
  | { kind: "dequeue" }

/** The receipt's name for each write. */
const OPERATION: Record<PullRequestWrite["kind"], string> = {
  reply: "github.commentPr",
  resolve: "github.resolveReviewThread",
  review: "github.reviewPr",
  request_review: "github.requestReview",
  ready: "github.markPrReady",
  enqueue: "github.enqueuePr",
  dequeue: "github.dequeuePr",
}

const SURFACE = "source-control-pull-request"

export interface BranchPullRequestSessionDeps extends BranchPullRequestDeps {
  remotes(repoPath: string): Promise<GitRemote[]>
  /** Where a push of the checked-out branch goes, publishing it if it must. */
  pushTarget(repoPath: string): Promise<GitPushTarget>
  push(
    repoPath: string,
    target: GitPushTarget,
    options: { setUpstream: boolean }
  ): Promise<GitPushResult>
}

export interface BranchPullRequestSession {
  /** `branch` is the one on screen; `null` while none is checked out. */
  read(branch: string | null): Promise<BranchPullRequestView>
  write(pull: BranchPullRequest, write: PullRequestWrite): Promise<void>
  searchReviewers(pull: BranchPullRequest, query: string): Promise<string[]>
  /** Push the commit that was shown, then propose it. */
  open(input: {
    target: GitPushTarget
    title: string
    body: string
    draft: boolean
  }): Promise<OpenBranchPullRequestResult>
}

interface Access {
  /** The push target it is for; another remote is another repository. */
  remoteId: string
  repository: BranchRepository
  client: GithubClient
}

export function createBranchPullRequestSession(
  repoPath: string,
  overrides: Partial<BranchPullRequestSessionDeps> = {}
): BranchPullRequestSession {
  const deps = withSessionDefaults(overrides)
  let access: Access | null = null

  /** Runs a request, and forgets the client when GitHub turned it down. */
  async function using<T>(run: (access: Access) => Promise<T>): Promise<T> {
    if (!access) throw new Error("The pull request was not read yet")
    try {
      return await run(access)
    } catch (error) {
      const status = (error as { status?: number } | null)?.status
      if (status === 401 || status === 403) access = null
      throw error
    }
  }

  return {
    async read(branch) {
      if (branch === null) return { kind: "no_branch" }
      if ((await deps.remotes(repoPath)).length === 0) return { kind: "no_remote" }
      const target = await deps.pushTarget(repoPath)
      if (access?.remoteId !== target.remoteId) {
        access = null
        const repository = await deps.resolveRepository(repoPath, target.remote)
        if (!repository || repository.pushMismatch) {
          return { kind: "no_repository", remote: target.remote }
        }
        const octokit = await deps.octokitFor(repository.fullName, repository.host)
        if (!octokit) return { kind: "no_credentials", repository: repository.fullName }
        access = {
          remoteId: target.remoteId,
          repository,
          client: { octokit, host: repository.host },
        }
      }
      return using(async ({ repository, client }) => {
        const proposed = branchOfRef(target.targetRef)
        const proposal: BranchProposal = {
          repository: repository.fullName,
          baseBranch: repository.defaultBranch,
          target,
        }
        const pullRequest = await readBranchPullRequest(client, {
          repository: repository.fullName,
          branch: proposed,
        })
        // What was merged from the trunk of a fork says nothing about a trunk.
        const trunk = proposed === repository.defaultBranch
        if (pullRequest && (!trunk || pullRequest.state === "open")) {
          return { kind: "found", pullRequest, ...proposal }
        }
        if (trunk) {
          return { kind: "default_branch", repository: repository.fullName, branch: proposed }
        }
        return { kind: "none", ...proposal }
      })
    },

    write: (pull, write) =>
      using(async ({ client }) => {
        await deps.recordHumanWrite({
          targets: [await repositoryTargetOf(pull.repository, client.host)],
          operation: OPERATION[write.kind],
          surface: SURFACE,
        })
        switch (write.kind) {
          case "reply":
            return replyToThread(client, write.threadId, write.body)
          case "resolve":
            return setThreadResolved(client, write.threadId, write.resolved)
          case "review":
            return submitReview(client, pull, write)
          case "request_review":
            return requestReview(client, pull, write.reviewer)
          case "ready":
            return markReadyForReview(client, pull.id)
          case "enqueue":
            return enqueuePullRequest(client, pull)
          case "dequeue":
            return dequeuePullRequest(client, pull.id)
        }
      }),

    searchReviewers: (pull, query) =>
      using(({ client }) => searchReviewers(client, pull.repository, query)),

    async open({ target, title, body, draft }) {
      const { target: pushed } = await deps.push(repoPath, target, {
        setUpstream: target.remoteOid === null,
      })
      return openBranchPullRequest(
        { repoPath, pushed, title, body, draft, surface: SURFACE },
        overrides
      )
    },
  }
}

function withSessionDefaults(
  overrides: Partial<BranchPullRequestSessionDeps>
): BranchPullRequestSessionDeps {
  return {
    ...withBranchDefaults(overrides),
    remotes:
      overrides.remotes ??
      (async (repoPath) => (await import("@/lib/git/commands")).gitRemotes(repoPath)),
    pushTarget:
      overrides.pushTarget ??
      (async (repoPath) =>
        (await import("@/lib/git/commands")).gitPushTarget(repoPath, { setUpstream: true })),
    push:
      overrides.push ??
      (async (repoPath, target, options) =>
        (await import("@/lib/git/push-commit")).pushCommit(repoPath, { ...options, target })),
  }
}
