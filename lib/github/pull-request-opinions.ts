/**
 * What people said on a pull request since a moment.
 *
 * A merge authorized by an acceptance reads this right before it lands: a
 * review or comment written after the person accepted is an opinion that
 * acceptance never saw, even though the head is unchanged (ADR-0264 §4).
 *
 * Counts only the repository's own people. Bots, approving reviews, a review
 * that merely carries inline comments (those are read themselves) and
 * comments Cognia signed are not opinions. An edited comment counts from its
 * edit. A pull request already merged has nothing left to hold back.
 *
 * Throws when GitHub cannot be read in full: an unread opinion must stop the
 * merge, not pass as none.
 */

import { isBotUser, isRepositoryComment } from "@cognia/github-bot-kit"

import { hasNextPage } from "@/lib/github/issues"
import { parseRepoFullName, type OctokitLike } from "@/lib/github/pr-observe/types"

const MAX_PAGES = 10
const COGNIA_SIGNATURE = "<!-- cognia"

export interface PullRequestOpinion {
  /** Epoch ms on GitHub's clock. */
  at: number
  login: string
  url?: string
}

export interface ReadPullRequestOpinionsInput {
  /** `owner/name`. */
  repoFullName: string
  number: number
  /** Epoch ms on this device's clock. */
  since: number
  now?: number
}

interface OpinionRow {
  id?: number
  body?: string | null
  state?: string
  html_url?: string
  created_at?: string
  updated_at?: string
  submitted_at?: string | null
  user?: { login?: string; type?: string } | null
  author_association?: string
}

function isOpinion(row: OpinionRow): boolean {
  if (isBotUser(row.user)) return false
  if (!isRepositoryComment({ association: row.author_association })) return false
  if (row.body?.includes(COGNIA_SIGNATURE)) return false
  if (row.state === undefined) return true
  if (row.state === "CHANGES_REQUESTED") return true
  return row.state === "COMMENTED" && Boolean(row.body?.trim())
}

/** Opinions newer than `since`, oldest first. */
export async function readPullRequestOpinions(
  octokit: OctokitLike,
  input: ReadPullRequestOpinionsInput
): Promise<PullRequestOpinion[]> {
  const repo = parseRepoFullName(input.repoFullName)
  const target = { owner: repo.owner, repo: repo.name }
  const get = async (route: string, params: Record<string, unknown>) => {
    const response = await octokit.request(route, { ...target, ...params })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`GitHub read of pull request opinions failed with ${response.status}`)
    }
    return response
  }

  const pull = await get("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    pull_number: input.number,
  })
  if ((pull.data as { merged?: boolean } | null)?.merged === true) return []
  // GitHub stamps opinions with its own clock and the acceptance carries this
  // device's, so move the acceptance onto GitHub's before comparing.
  const served = Date.parse(String(pull.headers?.date ?? ""))
  const skew = Number.isFinite(served) ? (input.now ?? Date.now()) - served : 0
  const since = input.since - skew

  const readAll = async (route: string, params: Record<string, unknown>) => {
    const rows: OpinionRow[] = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await get(route, { ...params, per_page: 100, page })
      if (Array.isArray(response.data)) rows.push(...(response.data as OpinionRow[]))
      if (!hasNextPage(response.headers?.link)) return rows
    }
    throw new Error("The pull request has more comments than can be checked before a merge")
  }
  // GitHub's `since` has whole-second precision, so ask from the second it is in.
  const updatedSince = new Date(Math.floor(since / 1_000) * 1_000).toISOString()
  const lists = await Promise.all([
    readAll("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      issue_number: input.number,
      since: updatedSince,
    }),
    readAll("GET /repos/{owner}/{repo}/pulls/{pull_number}/comments", {
      pull_number: input.number,
      since: updatedSince,
    }),
    readAll("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
      pull_number: input.number,
    }),
  ])

  return lists
    .flat()
    .filter(isOpinion)
    .map((row) => ({
      at: Date.parse(row.submitted_at ?? row.updated_at ?? row.created_at ?? ""),
      login: row.user?.login ?? "",
      ...(row.html_url ? { url: row.html_url } : {}),
    }))
    .filter((opinion) => opinion.at > since)
    .sort((left, right) => left.at - right.at)
}
