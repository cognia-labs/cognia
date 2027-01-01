/**
 * A branch's pull request as a person works on it: what is still to do, the
 * checks, the reviewers, every discussion, and its place in the merge queue.
 *
 * `pr-observe/` reads pull requests for an agent loop (facts it stores and
 * reacts to, over REST). Discussions can only be resolved, and the merge queue
 * only be read, over GraphQL, and both need GitHub's node ids, so this has a
 * read of its own and shares the writes that exist: opening
 * (`pull-request-create.ts`) and publishing a review (`@cognia/github-bot-kit`).
 *
 * Nothing here decides who may write or records it. `lib/scm` does.
 */

import { publishGithubReview } from "@cognia/github-bot-kit"
import { GithubGraphqlError, githubMutation, githubQuery } from "./graphql"
import type { GithubHost } from "./host"
import { parseRepoFullName, type OctokitLike } from "./pr-observe/types"

/** How a repository's GitHub is reached. */
export interface GithubClient {
  octokit: OctokitLike
  host: GithubHost
}

export type PullRequestCheckState = "failed" | "running" | "passed" | "skipped"

export interface PullRequestCheck {
  name: string
  /** The workflow or app it belongs to. */
  group: string | null
  state: PullRequestCheckState
  /** The pull request cannot be merged without it. */
  required: boolean
  url: string | null
}

export type PullRequestReviewState =
  "requested" | "approved" | "changes_requested" | "commented" | "dismissed"

export interface PullRequestReviewer {
  name: string
  kind: "person" | "team"
  state: PullRequestReviewState
  /** The opinion was about an older commit than the one proposed now. */
  outdated: boolean
}

export interface PullRequestComment {
  id: string
  author: string
  body: string
  createdAt: string
  url: string
}

export interface PullRequestThread {
  id: string
  resolved: boolean
  /** The lines it is about have changed since. */
  outdated: boolean
  path: string
  /** `null` when it is about the whole file. */
  line: number | null
  diffHunk: string
  canReply: boolean
  canResolve: boolean
  canUnresolve: boolean
  comments: PullRequestComment[]
  /** Older comments than the ones here. */
  omittedComments: number
}

/** Something said about the pull request as a whole. */
export interface PullRequestRemark extends PullRequestComment {
  /** Set for a review; absent for a plain comment. */
  review?: Exclude<PullRequestReviewState, "requested">
}

export type MergeQueueState = "waiting" | "checking" | "mergeable" | "unmergeable" | "locked"

export interface PullRequestMergeQueue {
  entry: {
    id: string
    /** 1 is next. */
    position: number
    state: MergeQueueState
    /** Seconds until GitHub expects to merge it. */
    estimatedSeconds: number | null
  } | null
}

export interface BranchPullRequest {
  id: string
  number: number
  title: string
  url: string
  body: string
  /** `owner/name` it asks to be merged into. */
  repository: string
  state: "open" | "merged" | "closed"
  draft: boolean
  author: string
  viewerIsAuthor: boolean
  /** May edit it: mark it ready, ask for reviews. */
  viewerCanUpdate: boolean
  headSha: string
  headBranch: string
  baseBranch: string
  additions: number
  deletions: number
  changedFiles: number
  mergeable: "mergeable" | "conflicting" | "unknown"
  /** The base branch has commits it must take in first. */
  behind: boolean
  /** Merging is blocked by a rule of the base branch. */
  blocked: boolean
  decision: "approved" | "changes_requested" | "review_required" | null
  /** `null` when the credentials may not read them. */
  checks: PullRequestCheck[] | null
  reviewers: PullRequestReviewer[]
  suggestedReviewers: string[]
  threads: PullRequestThread[]
  remarks: PullRequestRemark[]
  /** Older discussion on GitHub that is not in here. */
  truncated: boolean
  /** `null` when the base branch has no merge queue. */
  queue: PullRequestMergeQueue | null
}

// ── Reading ──────────────────────────────────────────────────────────────────

const THREADS = `
fragment Threads on PullRequestReviewThreadConnection {
  pageInfo { hasNextPage endCursor }
  nodes {
    id isResolved isOutdated path line originalLine
    viewerCanReply viewerCanResolve viewerCanUnresolve
    first: comments(first: 1) { nodes { diffHunk } }
    comments(last: 50) { totalCount nodes { id body createdAt url author { login } } }
  }
}`

const QUEUE = `
      isMergeQueueEnabled
      mergeQueueEntry { id position state estimatedTimeToMerge }`

/** `queue` is {@link QUEUE}, or nothing for a server that has none. */
const detail = (queue: string) => `
query BranchPullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      id number title url body state isDraft
      mergeable mergeStateStatus reviewDecision
      headRefOid headRefName baseRefName
      additions deletions changedFiles
      viewerDidAuthor viewerCanUpdate
      author { login }
      latestReviews(first: 50) { nodes { state author { login } commit { oid } } }
      suggestedReviewers { reviewer { login } }
      reviews(last: 50) {
        totalCount
        nodes { id body state submittedAt createdAt url author { login } }
      }
      comments(last: 50) { totalCount nodes { id body createdAt url author { login } } }
      reviewThreads(first: 50) { ...Threads }${queue}
    }
  }
}
${THREADS}`

const MORE_THREADS = `
query MoreThreads($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequest { reviewThreads(first: 50, after: $after) { ...Threads } } }
}
${THREADS}`

/** Apart from the rest: a fine-grained token may read everything but the checks. */
const CHECKS = `
query PullRequestChecks($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion detailsUrl startedAt
                    isRequired(pullRequestNumber: $number)
                    checkSuite { app { name } workflowRun { workflow { name } } }
                  }
                  ... on StatusContext {
                    context state targetUrl
                    isRequired(pullRequestNumber: $number)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`

/** Pages of 50 discussions or 100 checks that are read before it is said there are more. */
const MAX_PAGES = 8

type Login = { login?: string } | null
interface Page<T> {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
  nodes?: (T | null)[] | null
}
interface RawComment {
  id: string
  body?: string
  createdAt?: string
  url?: string
  author?: Login
}
interface RawReview extends RawComment {
  state: string
  submittedAt?: string | null
}
interface RawThread {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  line: number | null
  originalLine: number | null
  viewerCanReply: boolean
  viewerCanResolve: boolean
  viewerCanUnresolve: boolean
  first: { nodes?: ({ diffHunk?: string } | null)[] | null }
  comments: { totalCount: number; nodes?: (RawComment | null)[] | null }
}
type RawContext =
  | {
      __typename: "CheckRun"
      name: string
      status: string
      conclusion: string | null
      detailsUrl: string | null
      startedAt: string | null
      isRequired?: boolean
      checkSuite?: {
        app?: { name?: string } | null
        workflowRun?: { workflow?: { name?: string } | null } | null
      } | null
    }
  | {
      __typename: "StatusContext"
      context: string
      state: string
      targetUrl: string | null
      isRequired?: boolean
    }
interface RawCommit {
  commit?: { statusCheckRollup?: { contexts: Page<RawContext> } | null }
}
interface RawChecks {
  repository: {
    pullRequest: { commits?: { nodes?: (RawCommit | null)[] | null } } | null
  } | null
}
interface RawPullRequest {
  id: string
  number: number
  title: string
  url: string
  body?: string
  state: "OPEN" | "MERGED" | "CLOSED"
  isDraft: boolean
  mergeable: string
  mergeStateStatus: string
  reviewDecision: string | null
  headRefOid: string
  headRefName: string
  baseRefName: string
  additions: number
  deletions: number
  changedFiles: number
  viewerDidAuthor: boolean
  viewerCanUpdate: boolean
  author: Login
  latestReviews?: {
    nodes?: ({ state: string; author: Login; commit?: { oid?: string } | null } | null)[] | null
  } | null
  suggestedReviewers?: ({ reviewer?: Login } | null)[] | null
  reviews?: { totalCount: number; nodes?: (RawReview | null)[] | null } | null
  comments?: { totalCount: number; nodes?: (RawComment | null)[] | null } | null
  reviewThreads?: Page<RawThread> | null
  isMergeQueueEnabled?: boolean
  mergeQueueEntry?: {
    id: string
    position: number
    state: string
    estimatedTimeToMerge: number | null
  } | null
}

/** GitHub's own name for the account of someone who deleted theirs. */
const GHOST = "ghost"

function present<T>(nodes: readonly (T | null | undefined)[] | null | undefined): T[] {
  return (nodes ?? []).filter((node): node is T => node != null)
}

function sameRepository(left: string | undefined, right: string): boolean {
  return left?.toLowerCase() === right.toLowerCase()
}

interface PullRow {
  number: number
  state: string
  head?: { repo?: { full_name?: string } | null }
}

/**
 * The pull request `branch` of `repository` is proposed in, into that
 * repository or the one it was forked from: an open one, or else the one that
 * was merged or closed last.
 */
async function locate(
  { octokit }: GithubClient,
  repository: string,
  branch: string
): Promise<{ repository: string; number: number } | null> {
  const { owner, name: repo } = parseRepoFullName(repository)
  const proposedInto = async (base: string) => {
    const into = parseRepoFullName(base)
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner: into.owner,
      repo: into.name,
      head: `${owner}:${branch}`,
      state: "all",
      sort: "updated",
      direction: "desc",
      per_page: 100,
    })
    // The filter goes by owner; another of their forks may have the same branch.
    return (data as PullRow[])
      .filter((pull) => sameRepository(pull.head?.repo?.full_name, repository))
      .map(({ number, state }) => ({ number, open: state === "open", repository: base }))
  }
  const own = await proposedInto(repository)
  const ownOpen = own.find(({ open }) => open)
  if (ownOpen) return ownOpen
  const { data } = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo })
  const origin = (data as { parent?: { full_name?: string } }).parent?.full_name
  const upstream = origin
    ? await proposedInto(origin).catch((error: { status?: number }) => {
        // A fork can outlive the access to what it was forked from.
        if (error.status === 403 || error.status === 404) return []
        throw error
      })
    : []
  return upstream.find(({ open }) => open) ?? own[0] ?? upstream[0] ?? null
}

const FAILED = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
])

function checkState(status: string | null, outcome: string | null): PullRequestCheckState {
  if (status !== null && status !== "COMPLETED") return "running"
  if (outcome === "SUCCESS") return "passed"
  if (outcome === "NEUTRAL" || outcome === "SKIPPED") return "skipped"
  return outcome !== null && FAILED.has(outcome) ? "failed" : "running"
}

const CHECK_ORDER: Record<PullRequestCheckState, number> = {
  failed: 0,
  running: 1,
  passed: 2,
  skipped: 3,
}

function toChecks(contexts: readonly RawContext[]): PullRequestCheck[] {
  // A check that ran again is there twice; the last run is the one that counts.
  const latest = new Map<string, { check: PullRequestCheck; startedAt: string }>()
  for (const context of contexts) {
    const run = context.__typename === "CheckRun"
    const group = run
      ? (context.checkSuite?.workflowRun?.workflow?.name ?? context.checkSuite?.app?.name ?? null)
      : null
    const check: PullRequestCheck = run
      ? {
          name: context.name,
          group,
          state: checkState(context.status, context.conclusion),
          required: context.isRequired === true,
          url: context.detailsUrl,
        }
      : {
          name: context.context,
          group,
          state: checkState(null, context.state),
          required: context.isRequired === true,
          url: context.targetUrl,
        }
    const key = JSON.stringify([check.group, check.name])
    const startedAt = run ? (context.startedAt ?? "") : ""
    const known = latest.get(key)
    if (!known || known.startedAt <= startedAt) latest.set(key, { check, startedAt })
  }
  return [...latest.values()]
    .map(({ check }) => check)
    .sort(
      (left, right) =>
        CHECK_ORDER[left.state] - CHECK_ORDER[right.state] ||
        Number(right.required) - Number(left.required) ||
        (left.group ?? "").localeCompare(right.group ?? "") ||
        left.name.localeCompare(right.name)
    )
}

const REVIEW_STATE: Record<string, Exclude<PullRequestReviewState, "requested">> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
}

interface RequestedReviewers {
  users?: { login?: string }[]
  teams?: { slug?: string }[]
}

function toReviewers(raw: RawPullRequest, requested: RequestedReviewers): PullRequestReviewer[] {
  const reviewers = new Map<string, PullRequestReviewer>()
  for (const { state, author, commit } of present(raw.latestReviews?.nodes)) {
    const known = REVIEW_STATE[state]
    if (!known) continue
    const name = author?.login ?? GHOST
    reviewers.set(name, {
      name,
      kind: "person",
      state: known,
      outdated: commit?.oid !== undefined && commit.oid !== raw.headRefOid,
    })
  }
  // Asked again after an opinion: the request is what stands.
  const ask = (name: string | undefined, kind: PullRequestReviewer["kind"]) => {
    if (name) reviewers.set(name, { name, kind, state: "requested", outdated: false })
  }
  for (const user of requested.users ?? []) ask(user.login, "person")
  for (const team of requested.teams ?? []) ask(team.slug, "team")
  return [...reviewers.values()]
}

function toComment(raw: RawComment): PullRequestComment {
  return {
    id: raw.id,
    author: raw.author?.login ?? GHOST,
    body: raw.body ?? "",
    createdAt: raw.createdAt ?? "",
    url: raw.url ?? "",
  }
}

function toThread(raw: RawThread): PullRequestThread {
  const comments = present(raw.comments.nodes).map(toComment)
  return {
    id: raw.id,
    resolved: raw.isResolved,
    outdated: raw.isOutdated,
    path: raw.path,
    line: raw.line ?? raw.originalLine,
    diffHunk: present(raw.first.nodes)[0]?.diffHunk ?? "",
    canReply: raw.viewerCanReply,
    canResolve: raw.viewerCanResolve,
    canUnresolve: raw.viewerCanUnresolve,
    comments,
    omittedComments: Math.max(0, raw.comments.totalCount - comments.length),
  }
}

/** Reviews with words in them, and comments, in the order they were written. */
function toRemarks(raw: RawPullRequest): PullRequestRemark[] {
  const reviews = present(raw.reviews?.nodes).flatMap((review) => {
    const state = REVIEW_STATE[review.state]
    // A review without text is in the reviewer list; its line comments are discussions.
    if (!state || !review.body?.trim()) return []
    return [
      {
        ...toComment({ ...review, createdAt: review.submittedAt ?? review.createdAt }),
        review: state,
      },
    ]
  })
  return [...reviews, ...present(raw.comments?.nodes).map(toComment)].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt)
  )
}

/** The rest of a list whose first page came with the pull request. */
async function rest<T>(
  first: Page<T> | null | undefined,
  next: (after: string) => Promise<Page<T> | null | undefined>
): Promise<{ items: T[]; truncated: boolean }> {
  const items = present(first?.nodes)
  let page = first
  for (let read = 1; page?.pageInfo?.hasNextPage && page.pageInfo.endCursor; read += 1) {
    if (read >= MAX_PAGES) return { items, truncated: true }
    page = await next(page.pageInfo.endCursor)
    items.push(...present(page?.nodes))
  }
  return { items, truncated: false }
}

interface Place {
  owner: string
  name: string
  number: number
}

/** `null` when the credentials may not read checks. */
async function readChecks(
  { octokit, host }: GithubClient,
  place: Place
): Promise<{ items: RawContext[]; truncated: boolean } | null> {
  const page = async (after: string | null) => {
    const answer = await githubQuery<RawChecks>(octokit, host, CHECKS, { ...place, after })
    const commits = answer.repository?.pullRequest?.commits?.nodes
    return present(commits)[0]?.commit?.statusCheckRollup?.contexts
  }
  try {
    return await rest(await page(null), page)
  } catch (error) {
    if (error instanceof GithubGraphqlError && error.forbidden) return null
    throw error
  }
}

const QUEUE_STATE: Record<string, MergeQueueState> = {
  QUEUED: "waiting",
  AWAITING_CHECKS: "checking",
  MERGEABLE: "mergeable",
  UNMERGEABLE: "unmergeable",
  LOCKED: "locked",
}

function toQueue(raw: RawPullRequest): PullRequestMergeQueue | null {
  const entry = raw.mergeQueueEntry
  if (!entry && !raw.isMergeQueueEnabled) return null
  return {
    entry: entry
      ? {
          id: entry.id,
          position: entry.position,
          state: QUEUE_STATE[entry.state] ?? "waiting",
          estimatedSeconds: entry.estimatedTimeToMerge,
        }
      : null,
  }
}

async function readDetail({ octokit, host }: GithubClient, place: Place) {
  const ask = (queue: string) =>
    githubQuery<{
      repository: { nameWithOwner: string; pullRequest: RawPullRequest | null } | null
    }>(octokit, host, detail(queue), { ...place })
  try {
    return await ask(QUEUE)
  } catch (error) {
    // A GitHub Enterprise Server from before merge queues.
    if (error instanceof GithubGraphqlError && error.unknownToServer) return ask("")
    throw error
  }
}

/** The branch's pull request as it is on GitHub now; `null` when it never had one. */
export async function readBranchPullRequest(
  client: GithubClient,
  { repository, branch }: { repository: string; branch: string }
): Promise<BranchPullRequest | null> {
  const found = await locate(client, repository, branch)
  if (!found) return null
  const { octokit, host } = client
  const { owner, name } = parseRepoFullName(found.repository)
  const place = { owner, name, number: found.number }
  const [answer, checks, requested] = await Promise.all([
    readDetail(client, place),
    readChecks(client, place),
    // Over REST: GraphQL only names a requested team to a token that may read
    // the whole organization.
    octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", {
      owner,
      repo: name,
      pull_number: found.number,
    }),
  ])
  const raw = answer.repository?.pullRequest
  if (!raw) return null
  const open = raw.state === "OPEN"
  const threads = await rest(raw.reviewThreads, async (after) => {
    const more = await githubQuery<{ node: Pick<RawPullRequest, "reviewThreads"> | null }>(
      octokit,
      host,
      MORE_THREADS,
      { id: raw.id, after }
    )
    return more.node?.reviewThreads
  })
  const shown = (list: { nodes?: unknown[] | null } | null | undefined) => list?.nodes?.length ?? 0
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    body: raw.body ?? "",
    repository: answer.repository?.nameWithOwner ?? found.repository,
    state: open ? "open" : raw.state === "MERGED" ? "merged" : "closed",
    draft: raw.isDraft,
    author: raw.author?.login ?? GHOST,
    viewerIsAuthor: raw.viewerDidAuthor,
    viewerCanUpdate: raw.viewerCanUpdate,
    headSha: raw.headRefOid,
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    additions: raw.additions,
    deletions: raw.deletions,
    changedFiles: raw.changedFiles,
    mergeable:
      raw.mergeable === "MERGEABLE"
        ? "mergeable"
        : raw.mergeable === "CONFLICTING"
          ? "conflicting"
          : "unknown",
    behind: raw.mergeStateStatus === "BEHIND",
    blocked: raw.mergeStateStatus === "BLOCKED",
    decision:
      raw.reviewDecision === "APPROVED"
        ? "approved"
        : raw.reviewDecision === "CHANGES_REQUESTED"
          ? "changes_requested"
          : raw.reviewDecision === "REVIEW_REQUIRED"
            ? "review_required"
            : null,
    checks: checks && toChecks(checks.items),
    reviewers: toReviewers(raw, (requested.data ?? {}) as RequestedReviewers),
    suggestedReviewers: present(raw.suggestedReviewers).flatMap(({ reviewer }) =>
      reviewer?.login ? [reviewer.login] : []
    ),
    threads: threads.items.map(toThread),
    remarks: toRemarks(raw),
    truncated:
      threads.truncated ||
      checks?.truncated === true ||
      (raw.reviews?.totalCount ?? 0) > shown(raw.reviews) ||
      (raw.comments?.totalCount ?? 0) > shown(raw.comments),
    queue: open ? toQueue(raw) : null,
  }
}

const REVIEWER_SEARCH = `
query ReviewerSearch($owner: String!, $name: String!, $query: String!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(query: $query, first: 10) { nodes { login } }
  }
}`

/** People of the repository whose name or login has `query` in it. */
export async function searchReviewers(
  { octokit, host }: GithubClient,
  repository: string,
  query: string
): Promise<string[]> {
  const repo = parseRepoFullName(repository)
  const answer = await githubQuery<{
    repository: { assignableUsers: { nodes?: Login[] | null } } | null
  }>(octokit, host, REVIEWER_SEARCH, { owner: repo.owner, name: repo.name, query })
  return present(answer.repository?.assignableUsers.nodes).flatMap(({ login }) =>
    login ? [login] : []
  )
}

// ── What is left to do ───────────────────────────────────────────────────────

export type PullRequestTodo =
  | { kind: "conflicts" }
  | { kind: "changes_requested"; by: string[] }
  | { kind: "threads"; count: number }
  | { kind: "checks_failed"; count: number; required: number }
  | { kind: "draft" }
  | { kind: "behind" }
  | { kind: "review_required" }
  | { kind: "checks_running"; count: number }
  /** A rule of the base branch none of the others explains. */
  | { kind: "blocked" }

/** What keeps an open pull request from being merged, first the things to act on. */
export function pullRequestTodos(pull: BranchPullRequest): PullRequestTodo[] {
  if (pull.state !== "open") return []
  const todos: PullRequestTodo[] = []
  const inState = (state: PullRequestCheckState) =>
    (pull.checks ?? []).filter((check) => check.state === state)
  if (pull.mergeable === "conflicting") todos.push({ kind: "conflicts" })
  if (pull.decision === "changes_requested") {
    todos.push({
      kind: "changes_requested",
      by: pull.reviewers
        .filter(({ state }) => state === "changes_requested")
        .map(({ name }) => name),
    })
  }
  const unresolved = pull.threads.filter((thread) => !thread.resolved).length
  if (unresolved > 0) todos.push({ kind: "threads", count: unresolved })
  const failed = inState("failed")
  if (failed.length > 0) {
    todos.push({
      kind: "checks_failed",
      count: failed.length,
      required: failed.filter((check) => check.required).length,
    })
  }
  if (pull.draft) todos.push({ kind: "draft" })
  if (pull.behind) todos.push({ kind: "behind" })
  if (pull.decision === "review_required") todos.push({ kind: "review_required" })
  const running = inState("running").length
  if (running > 0) todos.push({ kind: "checks_running", count: running })
  if (pull.blocked && todos.length === 0) todos.push({ kind: "blocked" })
  return todos
}

// ── Writing ──────────────────────────────────────────────────────────────────

const mutate = (client: GithubClient, query: string, variables: Record<string, unknown>) =>
  githubMutation(client.octokit, client.host, query, variables)

export async function replyToThread(
  client: GithubClient,
  threadId: string,
  body: string
): Promise<void> {
  await mutate(
    client,
    `mutation Reply($threadId: ID!, $body: String!) {
      addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
        comment { id }
      }
    }`,
    { threadId, body }
  )
}

export async function setThreadResolved(
  client: GithubClient,
  threadId: string,
  resolved: boolean
): Promise<void> {
  const field = resolved ? "resolveReviewThread" : "unresolveReviewThread"
  await mutate(
    client,
    `mutation Resolve($threadId: ID!) { ${field}(input: { threadId: $threadId }) { thread { id } } }`,
    { threadId }
  )
}

export async function markReadyForReview(
  client: GithubClient,
  pullRequestId: string
): Promise<void> {
  await mutate(
    client,
    `mutation Ready($id: ID!) {
      markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id } }
    }`,
    { id: pullRequestId }
  )
}

/** Queue the pull request as it was seen: GitHub refuses when the head moved on. */
export async function enqueuePullRequest(
  client: GithubClient,
  pull: Pick<BranchPullRequest, "id" | "headSha">
): Promise<void> {
  await mutate(
    client,
    `mutation Enqueue($id: ID!, $head: GitObjectID!) {
      enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
        mergeQueueEntry { id }
      }
    }`,
    { id: pull.id, head: pull.headSha }
  )
}

export async function dequeuePullRequest(
  client: GithubClient,
  pullRequestId: string
): Promise<void> {
  await mutate(
    client,
    `mutation Dequeue($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id } } }`,
    { id: pullRequestId }
  )
}

/** Ask for a review, again too of someone who already gave one. */
export async function requestReview(
  { octokit }: GithubClient,
  pull: Pick<BranchPullRequest, "repository" | "number">,
  reviewer: Pick<PullRequestReviewer, "name" | "kind">
): Promise<void> {
  const repo = parseRepoFullName(pull.repository)
  await octokit.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", {
    owner: repo.owner,
    repo: repo.name,
    pull_number: pull.number,
    ...(reviewer.kind === "team"
      ? { team_reviewers: [reviewer.name] }
      : { reviewers: [reviewer.name] }),
  })
}

export type PullRequestVerdict = "comment" | "approve" | "request_changes"

/** Publish a review of exactly `pull.headSha`; refused when the head moved on. */
export async function submitReview(
  { octokit }: GithubClient,
  pull: Pick<BranchPullRequest, "repository" | "number" | "headSha">,
  review: { verdict: PullRequestVerdict; body: string }
): Promise<void> {
  await publishGithubReview(
    {
      repoFullName: pull.repository,
      prNumber: pull.number,
      commitId: pull.headSha,
      event: review.verdict.toUpperCase(),
      body: review.body,
    },
    async <T>(path: string, method = "GET", body?: unknown) => {
      const response = await octokit.request(
        `${method} ${path}`,
        (body as Record<string, unknown> | undefined) ?? {}
      )
      return { data: response.data as T }
    },
    { allowDraftComment: true }
  )
}
