/**
 * Open a pull request exactly once for a (branch, base) pair.
 *
 * `POST /pulls` is not idempotent. When GitHub created the pull request but
 * the response was lost, or the caller crashed and runs again, a second POST
 * for the same head is refused with 422 while the pull request already
 * exists. So the open pull request for the branch is looked up first, and
 * looked up again when the create fails: the branch/base identity survives an
 * ambiguous response and a restart, the POST's answer does not.
 *
 * One implementation for every caller that opens a pull request from a branch
 * it pushed: the Agent Team delivery adapter (over Octokit) and the GitHub
 * Issue Loop (over the integration's authenticated request).
 */

import { parseRepoFullName, type OctokitLike } from "@/lib/github/pr-observe/types"

export interface PullRequestTransportResponse {
  status: number
  data: unknown
}

/** The two calls opening a pull request takes, bound to one repository. */
export interface PullRequestTransport {
  /** `GET /repos/{owner}/{repo}/pulls?state=open&head=…&base=…&per_page=100`. */
  listOpen(query: { head: string; base: string }): Promise<PullRequestTransportResponse>
  /** `POST /repos/{owner}/{repo}/pulls`. */
  create(body: PullRequestCreateBody): Promise<PullRequestTransportResponse>
}

export interface PullRequestCreateBody {
  title: string
  head: string
  base: string
  body: string
  draft?: boolean
}

export interface OpenPullRequestInput {
  /** `owner/name`; the branch lives in this repository. */
  repoFullName: string
  branch: string
  baseBranch: string
  title: string
  body: string
  draft?: boolean
}

export interface OpenedPullRequest {
  number: number
  url: string
  headSha: string
}

interface PullRow {
  number?: number
  html_url?: string
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } }
  base?: { ref?: string }
}

function ensureSuccess(status: number, operation: string): void {
  if (status < 200 || status >= 300) throw new Error(`GitHub ${operation} failed with ${status}`)
}

function opened(row: PullRow): OpenedPullRequest {
  if (!row.number || !row.html_url || !row.head?.sha) {
    throw new Error("GitHub create pull request returned an incomplete response")
  }
  return { number: row.number, url: row.html_url, headSha: row.head.sha }
}

/**
 * The open pull request from `input.branch` into `input.baseBranch` in the
 * repository, or `undefined`. More than one match is an error rather than a
 * guess: the caller would otherwise publish onto the wrong one.
 */
export async function findOpenPullRequest(
  transport: PullRequestTransport,
  input: Pick<OpenPullRequestInput, "repoFullName" | "branch" | "baseBranch">
): Promise<OpenedPullRequest | undefined> {
  const repo = parseRepoFullName(input.repoFullName)
  const found = await transport.listOpen({
    head: `${repo.owner}:${input.branch}`,
    base: input.baseBranch,
  })
  ensureSuccess(found.status, "find pull request")
  if (!Array.isArray(found.data)) {
    throw new Error("GitHub pull request lookup returned an invalid response")
  }
  const matches = (found.data as PullRow[]).filter(
    (pull) =>
      pull.head?.ref === input.branch &&
      pull.base?.ref === input.baseBranch &&
      pull.head.repo?.full_name?.toLowerCase() === repo.fullName.toLowerCase()
  )
  if (matches.length > 1) throw new Error("Multiple pull requests match this delivery branch")
  return matches[0] ? opened(matches[0]) : undefined
}

/**
 * Return the branch's open pull request, creating it only when none exists.
 * A create that throws or is refused is followed by one more lookup: a
 * pull request found then is the one the ambiguous create made (or another
 * door opened meanwhile), and is returned instead of the error.
 */
export async function openPullRequestOnce(
  transport: PullRequestTransport,
  input: OpenPullRequestInput
): Promise<OpenedPullRequest> {
  const prior = await findOpenPullRequest(transport, input)
  if (prior) return prior
  try {
    const response = await transport.create({
      title: input.title,
      head: input.branch,
      base: input.baseBranch,
      body: input.body,
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    })
    ensureSuccess(response.status, "create pull request")
    return opened(response.data as PullRow)
  } catch (error) {
    const recovered = await findOpenPullRequest(transport, input).catch(() => undefined)
    if (recovered) return recovered
    throw error
  }
}

/** The transport over an Octokit client for `repoFullName`. */
export function octokitPullRequestTransport(
  octokit: OctokitLike,
  repoFullName: string
): PullRequestTransport {
  const repo = parseRepoFullName(repoFullName)
  return {
    listOpen: (query) =>
      octokit.request("GET /repos/{owner}/{repo}/pulls", {
        owner: repo.owner,
        repo: repo.name,
        state: "open",
        head: query.head,
        base: query.base,
        per_page: 100,
      }),
    create: (body) =>
      octokit.request("POST /repos/{owner}/{repo}/pulls", {
        owner: repo.owner,
        repo: repo.name,
        ...body,
      }),
  }
}
