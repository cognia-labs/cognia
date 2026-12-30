/**
 * Reads the state of the pull requests accepted issues wait for (ADR-0288 §6).
 *
 * An issue bound to a synced repository learns it from the sync. A pull
 * request opened by a run on any other issue is observed by nothing else, so
 * without this read its issue would wait for a merge nobody reports.
 */

import type { Issue, IssueExternalRef } from "@cognia/plugin-contract/types/issues/index"
import { syncActorFor } from "@cognia/plugin-contract/types/issues/index"
import type { GithubHost } from "@/lib/github/host"
import type { OctokitLike } from "@/lib/github/pr-observe/types"
import { recordIssuePullRequestState } from "@/lib/db/issues"
import { PULL_REQUEST_REF_PROVIDER, parsePullRequestUrl, pullRequestStateOf } from "./pull-requests"
import { listAcceptedIssues } from "./verdict"

/** How often the background pass asks about one pull request. */
export const ACCEPTED_PULL_REQUEST_READ_MS = 15 * 60_000
/** How often opening the issue asks. */
export const ACCEPTED_PULL_REQUEST_OPEN_READ_MS = 60_000

export interface AcceptedPullRequestDeps {
  listIssues: () => Promise<Issue[]>
  resolveHost: (url: string) => Promise<GithubHost | undefined>
  /** `null` when no usable account reaches the repository. */
  resolveOctokit: (repoFullName: string, host: GithubHost) => Promise<OctokitLike | null>
  record: typeof recordIssuePullRequestState
}

function defaultDeps(): AcceptedPullRequestDeps {
  return {
    listIssues: listAcceptedIssues,
    resolveHost: async (url) => {
      const [{ resolveGithubHostForRemote }, { configuredGithubHosts }] = await Promise.all([
        import("@/lib/github/host"),
        import("@/lib/integrations/github-auth"),
      ])
      return resolveGithubHostForRemote(url, await configuredGithubHosts())
    },
    resolveOctokit: async (repoFullName, host) =>
      (await import("@/lib/github/repository-access")).createResolveOctokit()(repoFullName, host),
    record: recordIssuePullRequestState,
  }
}

const lastRead = new Map<string, number>()

export interface RefreshAcceptedPullRequestsOptions {
  /** Only this issue's pull requests: the person just opened it. */
  issueId?: string
  minIntervalMs?: number
  now?: number
  deps?: Partial<AcceptedPullRequestDeps>
}

/**
 * Ask GitHub about each open pull request an accepted issue waits for and
 * record what it says. A repository nothing can read keeps its last known
 * state. Returns how many were read.
 */
export async function refreshAcceptedPullRequests(
  options: RefreshAcceptedPullRequestsOptions = {}
): Promise<number> {
  const deps = { ...defaultDeps(), ...options.deps }
  const now = options.now ?? Date.now()
  const minInterval = options.minIntervalMs ?? ACCEPTED_PULL_REQUEST_READ_MS
  let read = 0
  for (const issue of await deps.listIssues()) {
    if (options.issueId !== undefined && issue.id !== options.issueId) continue
    for (const ref of issue.externalRefs ?? []) {
      if (!isUnsettledPullRequest(ref)) continue
      // The repository's own sync reports this one.
      if (options.issueId === undefined && ref.meta?.binding !== undefined) continue
      const key = `${issue.id}\n${ref.externalId}`
      if (now - (lastRead.get(key) ?? Number.NEGATIVE_INFINITY) < minInterval) continue
      lastRead.set(key, now)
      if (await readPullRequest(issue.id, ref, deps)) read += 1
    }
  }
  return read
}

function isUnsettledPullRequest(ref: IssueExternalRef): boolean {
  return (
    ref.provider === PULL_REQUEST_REF_PROVIDER &&
    ref.meta?.prState !== "merged" &&
    ref.meta?.prState !== "closed"
  )
}

async function readPullRequest(
  issueId: string,
  ref: IssueExternalRef,
  deps: AcceptedPullRequestDeps
): Promise<boolean> {
  const pull = ref.url ? parsePullRequestUrl(ref.url) : undefined
  if (!pull) return false
  const host = await deps.resolveHost(pull.url)
  const octokit = host && (await deps.resolveOctokit(pull.repoFullName, host))
  if (!octokit) return false
  const [owner, repo] = pull.repoFullName.split("/")
  let state: ReturnType<typeof pullRequestStateOf>
  try {
    const answer = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo,
      pull_number: pull.number,
    })
    state = pullRequestStateOf((answer.data ?? {}) as Parameters<typeof pullRequestStateOf>[0])
  } catch {
    // Offline, refused or gone: the issue keeps waiting and a person can move it.
    return false
  }
  if (!state) return false
  await deps.record(issueId, ref.externalId, state, syncActorFor("github"))
  return true
}

/** Test-only. */
export function __resetAcceptedPullRequestReadsForTesting(): void {
  lastRead.clear()
}
