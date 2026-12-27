/**
 * GitHub as a sync provider (spec 2026-09-06, D11), for `github-repo`
 * resources in `import` mode.
 *
 * Pull keyset pages in update order with an overlapped incremental `since` cursor.
 * Legacy pull retains `fetchRepoIssues`. Both add milestones (REST), Projects v2
 * iterations (GraphQL, only when the binding names a project number) and the
 * most recently updated pull requests, whose titles, bodies and head branches
 * are scanned for `KEY-n` identifiers and `#n` issue numbers so the PR
 * becomes a `github-pr` ref on the issues it names.
 *
 * Push goes through the `github-delivery` plugin's `updateIssue` action, so
 * it lands in the integrations approval queue like every other GitHub write.
 * A job still on its way is `queued` and the engine repeats under the same
 * idempotency key until the remote reflects the change; a job that ended
 * without landing is an `IssueSyncPushError` (`githubPushOutcome`).
 */

import {
  admitPersonalCredential,
  LOCAL_PERSON,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { HOST_BACKGROUND } from "@/lib/plugin/core/invocation-identity"
import {
  fetchRepoIssues,
  hasNextPage,
  toMirrorRow,
  fetchGithubIssuePage,
  rateAwareOctokit,
  type OctokitLike,
} from "@/lib/github/issues"
import {
  ExternalSyncRateLimited,
  type ExternalSyncTarget,
} from "@/lib/external-services/sync/types"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import { githubStateToStatus } from "@/lib/issues/sources/github-source"
import {
  GITHUB_DELIVERY_PLUGIN_ID,
  GITHUB_INTEGRATION_ID,
  resolveGithubWritebackAccount,
} from "@/lib/issues/github-writeback"
import { MissingGithubCredentialError } from "@/lib/issues/sync-runner"
import { executeIntegrationAction } from "@/lib/integrations/action-runner"
import { OUTBOUND_FENCED_ERROR } from "@/lib/policy/action-review/plan-integration"
import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createResolveOctokit } from "@/lib/github/repository-access"
import type {
  Issue,
  IssueExternalRef,
  IssueProject,
  IssueProjectResource,
  IssueStatus,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import { isGithubImportBinding } from "../bindings"
import { assertIssueSyncSource, readIssueSyncSource } from "../kept-copy-source"
import { KeptCopySourceError } from "@/lib/docs-providers/kept-copy-source"
import {
  PULL_REQUEST_REF_PROVIDER,
  fetchPullRequestCi,
  pullRequestExternalId,
  pullRequestStateOf,
} from "@/lib/issues/pull-requests"
import {
  IssueSyncPushError,
  type IssueSyncBinding,
  type IssueSyncProvider,
  type PullOptions,
  type PullResult,
  type PullPage,
  type PullPageOptions,
  type PushOutcome,
  type RemoteCycle,
  type RemoteIssue,
  type RemoteLink,
  type RemotePatch,
} from "../types"

export const GITHUB_SYNC_PROVIDER_ID = "github"
export const GITHUB_PR_PROVIDER_ID = PULL_REQUEST_REF_PROVIDER

export const GITHUB_PULL_FIELDS: readonly IssueSyncField[] = [
  "title",
  "description",
  "status",
  "assignee",
  "labels",
  "cycle",
]
export const GITHUB_PUSH_FIELDS: readonly IssueSyncField[] = [
  "title",
  "description",
  "status",
  "assignee",
  "labels",
  "cycle",
]

/** GitHub's login grammar: 1–39 alphanumerics or single hyphens, no leading hyphen. */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/

/**
 * The full assignee list to send for a local single-assignee change.
 *
 * The board mirrors only the FIRST GitHub assignee, so the push replaces that
 * one and keeps the rest — sending just `[login]` would silently unassign
 * everyone else. `null` (nobody locally) clears the issue.
 */
export function nextGithubAssignees(current: readonly string[], login: string | null): string[] {
  if (login === null) return []
  const rest = current
    .slice(1)
    .filter((candidate) => candidate.toLowerCase() !== login.toLowerCase())
  return [login, ...rest]
}

export function milestoneExternalId(
  number: number,
  repoFullName: string,
  host = "github.com"
): string {
  return `milestone/${host.toLowerCase()}/${repoFullName.toLowerCase()}/${number}`
}

export function iterationExternalId(id: string): string {
  return `iteration/${id}`
}

export interface GithubSyncProviderDeps {
  resolveReadClient?: (
    repoFullName: string,
    connectionRef?: AuthConnectionRef,
    credentialContext?: PersonalCredentialContext
  ) => Promise<{
    octokit: OctokitLike
    connectionRef?: ExternalSyncTarget["connectionRef"]
    consumerPluginId?: string
  }>
  /** Returns null when no credential is available. */
  resolveOctokitOrNull?: (repoFullName: string) => Promise<OctokitLike | null>
  execute?: typeof executeIntegrationAction
  resolveAccount?: typeof resolveGithubWritebackAccount
  /** How many recently updated pull requests to scan for links. */
  pullRequestPageSize?: number
  /**
   * How many open linked pull requests get their CI read per pass. Two
   * requests each, so the sweep's cost stays bounded however busy the repo.
   */
  pullRequestCiLimit?: number
}

/** Resolve the client and its exact source together; failed accounts may fall through to gh. */
export async function resolveGithubSyncReadClient(
  repoFullName: string,
  connectionRef?: AuthConnectionRef,
  credentialContext: PersonalCredentialContext = HOST_BACKGROUND
): Promise<{
  octokit: OctokitLike
  connectionRef?: ExternalSyncTarget["connectionRef"]
  consumerPluginId?: string
}> {
  const { githubReadAccountsFor, resolveGithubAccountGitAccess } =
    await import("@/lib/integrations/github-read-credential")
  const { getOctokitForRepo } = await import("@/lib/github/octokit-factory")
  for (const account of await githubReadAccountsFor(
    repoFullName,
    undefined,
    undefined,
    credentialContext
  )) {
    if (connectionRef && account.connectionId !== connectionRef) continue
    if (
      account.providerId === "github-pat" &&
      !(
        await admitPersonalCredential(credentialContext, {
          source: "github-user",
          person: LOCAL_PERSON,
        })
      ).ok
    )
      continue
    const access = await resolveGithubAccountGitAccess(account).catch(() => null)
    if (!access || access.host.id !== "github.com") continue
    const octokit = await getOctokitForRepo({
      repoFullName,
      mode: "pat",
      pat: { token: access.token },
      host: access.host,
    })
    return {
      octokit: octokit as unknown as OctokitLike,
      ...(account.connectionId ? { connectionRef: account.connectionId as AuthConnectionRef } : {}),
      consumerPluginId: account.pluginId,
    }
  }
  if (connectionRef) throw new MissingGithubCredentialError(repoFullName)
  const { ghCliToken } = await import("@/lib/github/repository-access")
  const token = await ghCliToken(undefined, credentialContext)
  if (!token) throw new MissingGithubCredentialError(repoFullName)
  return {
    octokit: (await getOctokitForRepo({
      repoFullName,
      mode: "pat",
      pat: { token },
    })) as unknown as OctokitLike,
  }
}

interface RawMilestone {
  number: number
  title: string
  state?: string
  due_on?: string | null
  html_url?: string
}

interface RawPull {
  number: number
  title?: string
  body?: string | null
  html_url?: string
  head?: { ref?: string; sha?: string } | null
  state?: string
  merged_at?: string | null
}

interface ProjectV2Response {
  errors?: Array<{ message?: string }>
  data?: {
    repository?: {
      projectV2?: {
        fields?: {
          pageInfo?: { hasNextPage?: boolean }
          nodes?: Array<{
            __typename?: string
            name?: string
            configuration?: {
              iterations?: Array<{ id: string; title: string; startDate: string; duration: number }>
              completedIterations?: Array<{
                id: string
                title: string
                startDate: string
                duration: number
              }>
            }
          }>
        }
        items?: {
          nodes?: Array<{
            content?: {
              __typename?: string
              number?: number
              repository?: { nameWithOwner?: string }
            } | null
            fieldValues?: {
              nodes?: Array<{ iterationId?: string; title?: string }>
              pageInfo?: { hasNextPage?: boolean }
            }
          }>
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
        }
      } | null
    }
  }
}

const PROJECT_V2_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    projectV2(number: $number) {
      fields(first: 50) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on ProjectV2IterationField {
            name
            configuration {
              iterations { id title startDate duration }
              completedIterations { id title startDate duration }
            }
          }
        }
      }
      items(first: 100, after: $after) {
        nodes {
          content { __typename ... on Issue { number repository { nameWithOwner } } }
          fieldValues(first: 20) {
            pageInfo { hasNextPage }
            nodes { ... on ProjectV2ItemFieldIterationValue { iterationId title } }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`

const DAY_MS = 24 * 60 * 60 * 1000

function toEpoch(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/** `KEY-12` mentions of this container plus `#12` issue numbers, from any text. */
export function extractIssueMentions(
  text: string,
  projectKey: string,
  repoFullName: string
): { identifiers: string[]; externalIds: string[] } {
  const identifiers = new Set<string>()
  const externalIds = new Set<string>()
  const literalKey = projectKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const keyPattern = new RegExp(`\\b(${literalKey})-(\\d+)\\b`, "gi")
  for (const match of text.matchAll(keyPattern)) {
    identifiers.add(`${match[1].toUpperCase()}-${match[2]}`)
  }
  for (const match of text.matchAll(/(?:^|[^\w/])#(\d+)\b/g)) {
    externalIds.add(`${repoFullName}#${match[1]}`)
  }
  return { identifiers: [...identifiers], externalIds: [...externalIds] }
}

export function toRemoteIssue(
  row: {
    number: number
    title: string
    body?: string
    state: "open" | "closed"
    stateReason?: string
    assigneeLogins: string[]
    labels: Array<{ name: string }>
    htmlUrl: string
    updatedAt: number
    milestoneNumber?: number
    etag?: string
  },
  repoFullName: string,
  iterationByIssue: ReadonlyMap<number, string>
): RemoteIssue {
  const iteration = iterationByIssue.get(row.number)
  return {
    externalId: `${repoFullName}#${row.number}`,
    url: row.htmlUrl,
    label: `${repoFullName}#${row.number}`,
    title: row.title,
    description: row.body ?? "",
    status: githubStateToStatus(row.state, row.stateReason),
    coarseStatus: true,
    assigneeLabel: row.assigneeLogins[0] ?? null,
    labels: row.labels.map((label) => label.name),
    cycleExternalId: iteration
      ? iterationExternalId(iteration)
      : row.milestoneNumber !== undefined
        ? milestoneExternalId(row.milestoneNumber, repoFullName)
        : null,
    remoteUpdatedAt: row.updatedAt,
    meta: {
      ...(row.etag ? { etag: row.etag } : {}),
      cycleKind: iteration ? "iteration" : "milestone",
    },
  }
}

/** Board status to the two GitHub states, via the category anchor. */
export function statusToGithubState(status: IssueStatus): {
  state: "open" | "closed"
  state_reason?: "completed" | "not_planned"
} {
  const category = statusCategoryOf(status)
  if (category === "completed") return { state: "closed", state_reason: "completed" }
  if (category === "canceled") return { state: "closed", state_reason: "not_planned" }
  return { state: "open" }
}

/**
 * The `updateIssue` action input for a patch. Milestones only, never
 * iterations. `assignees` is the complete list to set, computed by the caller
 * from the remote's current assignees (see {@link nextGithubAssignees}); the
 * patch's own `assignee` label is not sent directly.
 */
export function toUpdateIssueInput(
  repoFullName: string,
  issueNumber: number,
  patch: RemotePatch,
  assignees?: readonly string[]
): Record<string, unknown> {
  const input: Record<string, unknown> = { repoFullName, issueNumber }
  if (assignees !== undefined) input.assignees = [...assignees]
  if (patch.title !== undefined) input.title = patch.title
  if (patch.description !== undefined) input.body = patch.description ?? ""
  if (patch.status !== undefined) {
    const mapped = statusToGithubState(patch.status)
    input.state = mapped.state
    if (mapped.state_reason) input.stateReason = mapped.state_reason
  }
  if (patch.labels !== undefined) input.labels = [...patch.labels]
  if (patch.cycleExternalId !== undefined) {
    if (patch.cycleExternalId === null) input.milestone = null
    else {
      const prefix = `milestone/github.com/${repoFullName.toLowerCase()}/`
      const number = patch.cycleExternalId.startsWith(prefix)
        ? patch.cycleExternalId.slice(prefix.length)
        : undefined
      if (!number || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
        throw new Error(
          "GitHub cycle write requires a milestone from this repository; iteration writes are unsupported"
        )
      }
      input.milestone = Number(number)
    }
  }
  return input
}

/** 10 × 100 milestones. An issue in one past that keeps its cycle as it is. */
const MAX_MILESTONE_PAGES = 10

async function fetchMilestones(
  octokit: OctokitLike,
  owner: string,
  repo: string
): Promise<RemoteCycle[]> {
  const rows: RawMilestone[] = []
  for (let page = 1; page <= MAX_MILESTONE_PAGES; page += 1) {
    const response = await octokit.request("GET /repos/{owner}/{repo}/milestones", {
      owner,
      repo,
      state: "all",
      per_page: 100,
      ...(page > 1 ? { page } : {}),
    })
    if (Array.isArray(response.data)) rows.push(...(response.data as RawMilestone[]))
    if (!hasNextPage(response.headers?.link)) break
  }
  return rows.map((row) => ({
    externalId: milestoneExternalId(row.number, `${owner}/${repo}`),
    legacyExternalIds: [`milestone/${row.number}`],
    kind: "milestone" as const,
    name: row.title,
    status: row.state === "closed" ? ("completed" as const) : ("active" as const),
    ...(toEpoch(row.due_on) !== undefined ? { endsAt: toEpoch(row.due_on) } : {}),
    ...(row.html_url ? { url: row.html_url } : {}),
  }))
}

async function fetchProjectV2(
  octokit: OctokitLike,
  owner: string,
  repo: string,
  number: number,
  requireComplete = false
): Promise<{ cycles: RemoteCycle[]; iterationByIssue: Map<number, string> }> {
  const cycles = new Map<string, RemoteCycle>()
  const iterationByIssue = new Map<number, string>()
  let after: string | null = null
  for (let page = 0; page < 20; page += 1) {
    // Octokit hands back the GraphQL envelope as `data`, so the payload the
    // query returned sits one level down at `data.data`.
    const response = (await octokit.request("POST /graphql", {
      query: PROJECT_V2_QUERY,
      variables: { owner, repo, number, after },
    })) as { data: ProjectV2Response }
    if (response.data?.errors?.length) {
      throw new Error("GitHub Projects iteration read failed")
    }
    const project = response.data?.data?.repository?.projectV2
    if (!project) {
      if (requireComplete)
        throw new Error("Cannot verify GitHub Projects iteration before cycle write")
      break
    }
    if (requireComplete && project.fields?.pageInfo?.hasNextPage) {
      throw new Error("Incomplete GitHub Projects iteration fields; cycle write refused")
    }
    for (const field of project.fields?.nodes ?? []) {
      const configuration = field?.configuration
      if (!configuration) continue
      for (const [list, status] of [
        [configuration.iterations ?? [], "planned"],
        [configuration.completedIterations ?? [], "completed"],
      ] as const) {
        for (const iteration of list) {
          const startsAt = toEpoch(iteration.startDate)
          cycles.set(iteration.id, {
            externalId: iterationExternalId(iteration.id),
            kind: "cycle",
            name: iteration.title,
            status,
            ...(startsAt !== undefined
              ? { startsAt, endsAt: startsAt + iteration.duration * DAY_MS }
              : {}),
          })
        }
      }
    }
    for (const item of project.items?.nodes ?? []) {
      if (requireComplete && item?.fieldValues?.pageInfo?.hasNextPage) {
        throw new Error("Incomplete GitHub Projects iteration values; cycle write refused")
      }
      const issueNumber = item?.content?.number
      const iteration = item?.fieldValues?.nodes?.find((value) => value?.iterationId)
      if (
        item?.content?.__typename === "Issue" &&
        item.content.repository?.nameWithOwner?.toLowerCase() ===
          `${owner}/${repo}`.toLowerCase() &&
        typeof issueNumber === "number" &&
        iteration?.iterationId
      ) {
        iterationByIssue.set(issueNumber, iteration.iterationId)
      }
    }
    const pageInfo = project.items?.pageInfo
    if (requireComplete && pageInfo?.hasNextPage && (!pageInfo.endCursor || page === 19)) {
      throw new Error("Incomplete GitHub Projects iteration items; cycle write refused")
    }
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break
    after = pageInfo.endCursor
  }
  // The active iteration is the one whose window holds today.
  const now = Date.now()
  for (const cycle of cycles.values()) {
    if (cycle.status === "planned" && cycle.startsAt !== undefined && cycle.endsAt !== undefined) {
      if (cycle.startsAt <= now && now < cycle.endsAt) cycle.status = "active"
    }
  }
  return { cycles: [...cycles.values()], iterationByIssue }
}

interface Planning {
  cycles: RemoteCycle[]
  iterationByIssue: ReadonlyMap<number, string>
}

async function fetchPullLinks(
  octokit: OctokitLike,
  owner: string,
  repo: string,
  binding: IssueSyncBinding,
  perPage: number,
  ciLimit: number
): Promise<RemoteLink[]> {
  const repoFullName = `${owner}/${repo}`
  const response = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
    owner,
    repo,
    state: "all",
    sort: "updated",
    direction: "desc",
    per_page: perPage,
  })
  const rows = Array.isArray(response.data) ? (response.data as RawPull[]) : []
  const links: RemoteLink[] = []
  let ciReads = 0
  for (const pull of rows) {
    const text = [pull.title ?? "", pull.body ?? "", pull.head?.ref ?? ""].join("\n")
    const mentions = extractIssueMentions(text, binding.projectKey, repoFullName)
    if (mentions.identifiers.length === 0 && mentions.externalIds.length === 0) continue
    // The newest-updated come first, so the budget goes where a wakeup is most
    // likely waiting.
    const readChecks = ciReads < ciLimit && pullRequestStateOf(pull) === "open"
    if (readChecks) ciReads += 1
    links.push({
      ...(await toRemoteLink(octokit, owner, repo, pull, readChecks)),
      mentionsIdentifiers: mentions.identifiers,
      mentionsExternalIds: mentions.externalIds,
    })
  }
  return links
}

/** One pull request as a link: its state, its head, and that head's CI when asked for. */
async function toRemoteLink(
  octokit: OctokitLike,
  owner: string,
  repo: string,
  pull: RawPull,
  readChecks: boolean
): Promise<RemoteLink> {
  const prState = pullRequestStateOf(pull)
  const headSha = pull.head?.sha
  let ciState: RemoteLink["ciState"]
  let checksRead = false
  if (readChecks && headSha) {
    try {
      ciState = await fetchPullRequestCi(octokit, owner, repo, headSha)
      checksRead = true
    } catch (error) {
      if (error instanceof ExternalSyncRateLimited) throw error
      // A token without checks access, or a transient error, leaves this
      // head's CI unknown this pass; the link and its state still land.
    }
  }
  return {
    provider: GITHUB_PR_PROVIDER_ID,
    externalId: pullRequestExternalId(`${owner}/${repo}`, pull.number),
    ...(pull.html_url ? { url: pull.html_url } : {}),
    label: `PR #${pull.number}${pull.title ? `: ${pull.title}` : ""}`,
    mentionsIdentifiers: [],
    mentionsExternalIds: [],
    ...(prState ? { prState } : {}),
    ...(headSha ? { headSha } : {}),
    ...(ciState ? { ciState } : {}),
    ...(checksRead ? { checksRead } : {}),
  }
}

/** The number in an `owner/repo#12` id of this repository, else `undefined`. */
function numberInRepo(externalId: string, repoFullName: string): number | undefined {
  const match = /^(.*)#([1-9]\d*)$/.exec(externalId)
  if (!match || match[1].toLowerCase() !== repoFullName.toLowerCase()) return undefined
  const number = Number(match[2])
  return Number.isSafeInteger(number) ? number : undefined
}

/**
 * Whether a failed read of ONE item may be passed over. The rest of the pass
 * stands on its own; a rate limit does not, and neither does a cancel.
 */
function skipsItem(error: unknown, signal?: AbortSignal): boolean {
  signal?.throwIfAborted()
  return !(error instanceof ExternalSyncRateLimited)
}

/**
 * What the engine should make of the `updateIssue` job a push enqueued (or
 * replayed under its idempotency key). Only a job still on its way is
 * `queued`; a terminal one never lands, so it is an `IssueSyncPushError`:
 * `refused` when a person said no (cancelled the held write, or the outbound
 * policy fenced the recipient after such a refusal, which a new job for the
 * same request would only repeat), `failed` for any other end.
 */
export function githubPushOutcome(
  job: Pick<IntegrationActionJob, "id" | "status" | "error">
): PushOutcome {
  const detail = { id: job.id, status: job.status, ...(job.error ? { error: job.error } : {}) }
  switch (job.status) {
    case "succeeded":
      return { status: "applied" }
    case "queued":
    case "awaiting_approval":
    case "running":
    case "retry_wait":
      return { status: "queued", jobId: job.id }
    case "cancelled":
      throw new IssueSyncPushError("refused", detail)
    case "failed":
      throw new IssueSyncPushError(
        job.error === OUTBOUND_FENCED_ERROR ? "refused" : "failed",
        detail
      )
    case "deadlettered":
      throw new IssueSyncPushError("failed", detail)
    default: {
      const unknown: never = job.status
      throw new IssueSyncPushError("failed", { ...detail, status: String(unknown) })
    }
  }
}

export function createGithubSyncProvider(deps: GithubSyncProviderDeps = {}): IssueSyncProvider {
  const execute = deps.execute ?? executeIntegrationAction
  const resolveAccount = deps.resolveAccount ?? resolveGithubWritebackAccount
  const pullPageSize = deps.pullRequestPageSize ?? 50
  const pullCiLimit = deps.pullRequestCiLimit ?? 10

  /**
   * Milestones and iterations, read once per scan rather than once per page.
   * Keyed by the first page: a scan always starts without a page token.
   */
  const planning = new Map<string, Planning>()
  async function planningFor(
    octokit: OctokitLike,
    binding: IssueSyncBinding,
    resource: Extract<IssueProjectResource, { kind: "github-repo" }>,
    refresh: boolean
  ): Promise<Planning> {
    const key = `${binding.issueProjectId}:${resource.repoFullName}`
    const known = refresh ? undefined : planning.get(key)
    if (known) return known
    const [owner, repo] = resource.repoFullName.split("/")
    const milestones = await fetchMilestones(octokit, owner, repo)
    const project = resource.sync?.projectV2Number
      ? await fetchProjectV2(octokit, owner, repo, resource.sync.projectV2Number)
      : { cycles: [], iterationByIssue: new Map<number, string>() }
    const read: Planning = {
      cycles: [...milestones, ...project.cycles],
      iterationByIssue: project.iterationByIssue,
    }
    planning.set(key, read)
    return read
  }

  async function octokitFor(
    repoFullName: string,
    credentialContext: PersonalCredentialContext = HOST_BACKGROUND
  ): Promise<OctokitLike> {
    const octokit = await (deps.resolveOctokitOrNull
      ? deps.resolveOctokitOrNull(repoFullName)
      : (createResolveOctokit(
          undefined,
          credentialContext
        )(repoFullName) as unknown as Promise<OctokitLike | null>))
    if (!octokit) throw new MissingGithubCredentialError(repoFullName)
    return rateAwareOctokit(octokit)
  }

  return {
    id: GITHUB_SYNC_PROVIDER_ID,
    completeFullScan: true,
    ...(!deps.resolveOctokitOrNull
      ? {
          prepare: async (
            binding: IssueSyncBinding,
            credentialContext?: PersonalCredentialContext
          ) => {
            const resource = binding.resource
            if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
            const client = await (deps.resolveReadClient ?? resolveGithubSyncReadClient)(
              resource.repoFullName,
              binding.connectionRef,
              credentialContext
            )
            return {
              provider: createGithubSyncProvider({
                ...deps,
                resolveOctokitOrNull: async () => client.octokit,
              }),
              connectionRef: client.connectionRef,
              consumerPluginId: client.consumerPluginId,
              consumerKind: "integration" as const,
            }
          },
        }
      : {}),
    label: "GitHub",
    resource: {
      label: "GitHub",
      kind: "github-repo",
      schemaVersion: 1,
      schema: { type: "object", properties: {} },
      describe: (config) => ({
        key: String(config.repoFullName),
        label: String(config.repoFullName),
      }),
    },
    pullFields: GITHUB_PULL_FIELDS,
    pushFields: GITHUB_PUSH_FIELDS,

    resolveBindings(containers: readonly IssueProject[]): IssueSyncBinding[] {
      const seen = new Set<string>()
      const bindings: IssueSyncBinding[] = []
      for (const container of [...containers].sort((a, b) => a.id.localeCompare(b.id))) {
        for (const resource of container.resources) {
          if (!isGithubImportBinding(resource) || resource.kind !== "github-repo") continue
          if (seen.has(`${container.id}:${resource.repoFullName}`)) continue
          seen.add(`${container.id}:${resource.repoFullName}`)
          bindings.push({
            providerId: GITHUB_SYNC_PROVIDER_ID,
            projectId: container.projectId,
            issueProjectId: container.id,
            projectKey: container.key,
            resource,
            key: resource.repoFullName,
          })
        }
      }
      return bindings
    },

    async pullPage(binding: IssueSyncBinding, options: PullPageOptions): Promise<PullPage> {
      const resource = binding.resource
      if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
      const [owner, repo] = resource.repoFullName.split("/")
      const octokit = await octokitFor(resource.repoFullName, options.credentialContext)
      const page = await readIssueSyncSource(binding, () =>
        fetchGithubIssuePage(octokit, {
          ...options,
          repoFullName: resource.repoFullName,
        })
      )
      const raw = page.raw
      const rows = raw.filter((row) => !row.pull_request)
      const toItems = (plan: Planning) =>
        rows.map((row) => {
          if (!Number.isFinite(Date.parse(row.updated_at)))
            throw new Error("GitHub issue update time missing")
          return toRemoteIssue(
            toMirrorRow(row, { repoFullName: resource.repoFullName, syncedAt: Date.now() }),
            resource.repoFullName,
            plan.iterationByIssue
          )
        })
      const firstPage = options.page === undefined
      let plan = await planningFor(octokit, binding, resource, firstPage)
      let items = toItems(plan)
      // A milestone made while the scan was running is not in what page one read.
      const known = new Set(plan.cycles.map((cycle) => cycle.externalId))
      if (
        !firstPage &&
        items.some((item) => item.cycleExternalId && !known.has(item.cycleExternalId))
      ) {
        plan = await planningFor(octokit, binding, resource, true)
        items = toItems(plan)
      }
      options.signal?.throwIfAborted()
      const links = page.nextPage
        ? []
        : await fetchPullLinks(octokit, owner, repo, binding, pullPageSize, pullCiLimit)
      return {
        items,
        cycles: plan.cycles,
        links,
        ...(page.nextPage ? { nextPage: page.nextPage } : { cursor: page.cursor }),
      }
    },

    async readItems(binding, externalIds, options): Promise<RemoteIssue[]> {
      const resource = binding.resource
      if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
      const [owner, repo] = resource.repoFullName.split("/")
      const octokit = await octokitFor(resource.repoFullName, options.credentialContext)
      const plan = await planningFor(octokit, binding, resource, false)
      const items: RemoteIssue[] = []
      for (const id of externalIds) {
        options.signal?.throwIfAborted()
        const number = numberInRepo(id, resource.repoFullName)
        if (number === undefined) continue
        try {
          const response = await octokit.request(
            "GET /repos/{owner}/{repo}/issues/{issue_number}",
            { owner, repo, issue_number: number, request: { signal: options.signal } }
          )
          const row = response.data as Parameters<typeof toMirrorRow>[0]
          // A transferred issue answers from its new repository; departures
          // are the full scan's and the webhook's to record.
          const here = new URL(row.html_url).pathname
            .toLowerCase()
            .startsWith(`/${resource.repoFullName.toLowerCase()}/`)
          if (!here || row.number !== number || !Number.isFinite(Date.parse(row.updated_at)))
            continue
          items.push(
            toRemoteIssue(
              toMirrorRow(row, { repoFullName: resource.repoFullName, syncedAt: Date.now() }),
              resource.repoFullName,
              plan.iterationByIssue
            )
          )
        } catch (error) {
          if (!skipsItem(error, options.signal)) throw error
        }
      }
      return items
    },

    observeLinks: {
      provider: GITHUB_PR_PROVIDER_ID,
      async read(binding, externalIds, options): Promise<RemoteLink[]> {
        const resource = binding.resource
        if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
        const [owner, repo] = resource.repoFullName.split("/")
        const pulls = externalIds.flatMap((externalId) => {
          const number = numberInRepo(externalId, resource.repoFullName)
          return number === undefined ? [] : [{ externalId, number }]
        })
        if (pulls.length === 0) return []
        const octokit = await octokitFor(resource.repoFullName, options.credentialContext)
        const links: RemoteLink[] = []
        let ciReads = 0
        for (const { externalId, number } of pulls) {
          options.signal?.throwIfAborted()
          try {
            const response = await octokit.request(
              "GET /repos/{owner}/{repo}/pulls/{pull_number}",
              {
                owner,
                repo,
                pull_number: number,
                request: { signal: options.signal },
              }
            )
            const pull = response.data as RawPull | undefined
            if (pull?.number !== number) continue
            const readChecks = ciReads < pullCiLimit && pullRequestStateOf(pull) === "open"
            if (readChecks) ciReads += 1
            // The id it was asked by: a run records the URL's own casing.
            links.push({
              ...(await toRemoteLink(octokit, owner, repo, pull, readChecks)),
              externalId,
            })
          } catch (error) {
            if (!skipsItem(error, options.signal)) throw error
          }
        }
        return links
      },
    },

    async confirmDeparted(binding, ids, options) {
      const resource = binding.resource
      if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
      const [owner, repo] = resource.repoFullName.split("/")
      const octokit = await octokitFor(resource.repoFullName, options.credentialContext)
      const departed: string[] = []
      for (const id of [...new Set(ids)].slice(0, 50)) {
        options.signal?.throwIfAborted()
        const match = /^(.*)#([1-9]\d*)$/.exec(id)
        if (
          !match ||
          match[1].toLowerCase() !== resource.repoFullName.toLowerCase() ||
          !Number.isSafeInteger(Number(match[2]))
        )
          continue
        try {
          const response = await octokit.request(
            "GET /repos/{owner}/{repo}/issues/{issue_number}",
            {
              owner,
              repo,
              issue_number: Number(match[2]),
              request: { signal: options.signal },
            }
          )
          options.signal?.throwIfAborted()
          const row = response.data as {
            number?: number
            repository?: { full_name?: string }
            repository_url?: string
            html_url?: string
          }
          const repository =
            row.repository?.full_name ??
            (row.repository_url
              ? new URL(row.repository_url).pathname.match(/^\/repos\/([^/]+\/[^/]+)\/?$/)?.[1]
              : undefined) ??
            (row.html_url
              ? new URL(row.html_url).pathname.match(/^\/([^/]+\/[^/]+)\/issues\/\d+\/?$/)?.[1]
              : undefined)
          // An unreadable answer proves nothing; stop and leave the rest linked.
          if (!Number.isSafeInteger(row.number) || Number(row.number) <= 0 || !repository) break
          if (repository.toLowerCase() !== resource.repoFullName.toLowerCase()) departed.push(id)
          // Live items stay linked. The pinned cursor lets the next scan apply
          // their normal field-clock/conflict reconciliation without a second path.
        } catch (error) {
          options.signal?.throwIfAborted()
          if (error instanceof ExternalSyncRateLimited) throw error
          const status =
            error && typeof error === "object" && "status" in error ? error.status : undefined
          if (status === 404 || status === 410) departed.push(id)
          // Any other failure (403 on one issue, a transient 5xx) must not fail
          // the whole sync run every pass: stop verifying and keep what is proven.
          else break
        }
      }
      return departed
    },

    async pull(binding: IssueSyncBinding, options: PullOptions): Promise<PullResult> {
      const resource = binding.resource
      if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
      const [owner, repo] = resource.repoFullName.split("/")
      if (!owner || !repo) throw new Error(`Invalid repository: ${resource.repoFullName}`)
      const octokit = await octokitFor(
        resource.repoFullName,
        options.credentialContext as
          import("@/lib/execution/personal-credential").PersonalCredentialContext | undefined
      )

      const [issues, milestones, project] = await Promise.all([
        readIssueSyncSource(binding, () =>
          fetchRepoIssues(octokit, {
            repoFullName: resource.repoFullName,
            ...(options.since !== undefined && !options.full
              ? { since: new Date(options.since).toISOString() }
              : {}),
          })
        ),
        fetchMilestones(octokit, owner, repo),
        resource.sync?.projectV2Number
          ? fetchProjectV2(octokit, owner, repo, resource.sync.projectV2Number)
          : Promise.resolve({
              cycles: [] as RemoteCycle[],
              iterationByIssue: new Map<number, string>(),
            }),
      ])
      const links = await fetchPullLinks(octokit, owner, repo, binding, pullPageSize, pullCiLimit)

      return {
        items: issues.rows.map((row) =>
          toRemoteIssue(row, resource.repoFullName, project.iterationByIssue)
        ),
        cycles: [...milestones, ...project.cycles],
        links,
        notModified: issues.notModified,
        truncated: issues.truncated,
      }
    },

    async push(
      binding: IssueSyncBinding,
      ref: IssueExternalRef,
      patch: RemotePatch,
      issue: Issue,
      context: {
        credentialContext?: PersonalCredentialContext
        idempotencyKey: string
        editedBy?: "person" | "automation"
      }
    ): Promise<PushOutcome> {
      const resource = binding.resource
      if (resource.kind !== "github-repo") throw new Error("not a github-repo binding")
      const hash = ref.externalId.lastIndexOf("#")
      const source = await assertIssueSyncSource(binding)
      let capturedClient: OctokitLike | undefined
      const readClient = async () => {
        if (!source) return octokitFor(resource.repoFullName, context.credentialContext)
        if (!capturedClient) {
          const client = await (deps.resolveReadClient ?? resolveGithubSyncReadClient)(
            resource.repoFullName,
            source.id,
            context.credentialContext
          )
          if (client.connectionRef !== source.id)
            throw new KeptCopySourceError("source-disconnected")
          capturedClient = client.octokit
        }
        await assertIssueSyncSource(binding, source.id)
        return capturedClient
      }
      const issueNumber = Number(ref.externalId.slice(hash + 1))
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        throw new Error(`Not a GitHub issue ref: ${ref.externalId}`)
      }

      // Reject unsupported planning edits before any part of this patch is queued.
      toUpdateIssueInput(resource.repoFullName, issueNumber, patch)
      if (patch.cycleExternalId !== undefined) {
        if (ref.meta?.cycleKind === "iteration" && !resource.sync?.projectV2Number) {
          throw new Error("GitHub Projects iteration writes are unsupported")
        }
        if (resource.sync?.projectV2Number) {
          const [owner, repo] = resource.repoFullName.split("/")
          const project = await fetchProjectV2(
            await readClient(),
            owner,
            repo,
            resource.sync.projectV2Number,
            true
          )
          if (project.iterationByIssue.has(issueNumber)) {
            throw new Error("GitHub Projects iteration writes are unsupported")
          }
        }
      }

      // The engine names only people it learned from GitHub, or nobody.
      let assignees: string[] | undefined
      if (patch.assignee !== undefined) {
        const login = patch.assignee
        if (login === null || GITHUB_LOGIN_RE.test(login)) {
          const [owner, repo] = resource.repoFullName.split("/")
          const current = await (
            await readClient()
          ).request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
            owner,
            repo,
            issue_number: issueNumber,
          })
          const logins = (
            (current.data as { assignees?: Array<{ login?: string }> } | undefined)?.assignees ?? []
          )
            .map((assignee) => assignee.login)
            .filter((value): value is string => typeof value === "string")
          assignees = nextGithubAssignees(logins, login)
        }
      }
      const input = toUpdateIssueInput(resource.repoFullName, issueNumber, patch, assignees)
      // Nothing left to send (the patch was only an assignee GitHub cannot name).
      if (Object.keys(input).length <= 2) return { status: "applied" }

      const account = source
        ? await resolveAccount(
            resource.repoFullName,
            undefined,
            context.credentialContext,
            source.id
          )
        : await resolveAccount(resource.repoFullName, undefined, context.credentialContext)
      if (!account) throw new MissingGithubCredentialError(resource.repoFullName)
      if (source && account.connectionId !== source.id)
        throw new KeptCopySourceError("source-disconnected")
      await assertIssueSyncSource(binding, source?.id)
      const request = {
        integrationId: GITHUB_INTEGRATION_ID,
        accountId: account.id,
        actionId: "updateIssue",
        input,
        source: "workflow" as const,
        idempotencyKey: context.idempotencyKey,
      }
      // A person's own board edit is that person's write to the bound
      // repository; an agent's is planned by the outbound policy (ADR-0239).
      const credentialContext = context.credentialContext as
        import("@/lib/execution/personal-credential").PersonalCredentialContext | undefined
      const job = await execute(
        GITHUB_DELIVERY_PLUGIN_ID,
        request,
        context.editedBy === "person"
          ? {
              kind: "person",
              surface: "issue-sync",
              localAuthorization: credentialContext?.localAuthorization,
            }
          : undefined,
        credentialContext
      )

      return githubPushOutcome(job)
    },
  }
}
