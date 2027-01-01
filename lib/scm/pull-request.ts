/**
 * Publish an AgentChangeset head as a pull request, and merge it once a
 * person accepted that head (ADR-0264 §6).
 *
 * The changeset is the unit of verification: checks and review are bound to
 * its head. So the pull request is too. Publishing needs the head to be
 * eligible there; it pushes exactly that commit, opens the pull request
 * through the one lookup-before-create door (`openPullRequestOnce`), and
 * writes the receipt onto the changeset only after the pull request's head
 * was confirmed to be the changeset's. Merging needs an approved acceptance
 * decision bound to the same head and still standing (`standingAcceptance`),
 * re-reads the pull request, and refuses it when its head or base moved
 * (`mergePullRequestAtHead`) or when someone commented on it since: that voids
 * the acceptance, and the Host asks the person again.
 *
 * Both are planned or recorded through the outbound policy (ADR-0239): the
 * publish as whoever asked for it, the merge as the person who accepted.
 *
 * Every step is safe to repeat. A publish retried after a lost answer finds
 * its pushed branch, its open pull request and its receipt; a merge retried
 * finds the merge on GitHub and the receipt on the changeset.
 */

import type {
  IntegrationAuthorization,
  IntegrationReceipt,
  IntegrationWriteDecision,
  IntegrationWritePlanInput,
} from "@/lib/policy/action-review/plan-integration"
import type { HumanGithubWrite } from "@/lib/policy/action-review/human-github-write"
import type { PendingOutboundReview, ThreadPullRequestRef } from "@cognia/agent-config-types"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { parseRepoFullName, type OctokitLike } from "@/lib/github/pr-observe/types"
import type { HeldIntegrationJobPush } from "@/lib/integrations/outbound-hold"
import {
  findOpenPullRequest,
  octokitPullRequestTransport,
  openPullRequestOnce,
  type OpenedPullRequest,
} from "@/lib/github/pull-request-create"
import {
  mergePullRequestAtHead,
  PullRequestMergeRefusedError,
  type PullRequestMergeMethod,
  type PullRequestMergeRefusal,
} from "@/lib/github/pull-request-merge"
import {
  readPullRequestOpinions,
  type PullRequestOpinion,
} from "@/lib/github/pull-request-opinions"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  CHANGESET_DECISION_SUBJECT,
  CHANGESET_PUBLISH_SUBJECT,
} from "@/lib/execution/decision-subjects"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type { GitPushTarget } from "@cognia/plugin-contract/types/git/index"

import { createScmHost, scmErrorCode, type ScmHost } from "./host"
import {
  TERMINAL_CHANGESET_STATES,
  type AgentChangeset,
  type ChangesetPullRequest,
  type ChangesetPullRequestMerge,
  type ChangesetState,
  type EligibilityGap,
} from "./types"

/** The completion receipt kind a merge discharges an obligation with (ADR-0264 §3). */
export const PULL_REQUEST_MERGE_RECEIPT_KIND = "pull-request-merge"

/** The branch a changeset's head is published to: one per changeset, reused by every publish. */
export function changesetBranch(changesetId: string): string {
  return `cognia/changesets/${changesetId}`
}

/** `refs/heads/main` → `main`; a short name is kept. */
export function branchOfRef(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref
}

/** The repository a changeset's source checkout publishes to. */
export interface ChangesetRepository {
  remote: string
  /** `owner/name`. */
  fullName: string
  host: GithubHost
  /** True when the remote's configured push URL points at a different repo or host than fetchUrl. */
  pushMismatch?: boolean
}

export interface ChangesetPullRequestDeps {
  host: ScmHost
  /** The GitHub repository the changeset's source checkout pushes to; null when it has none. */
  resolveRepository(changeset: AgentChangeset): Promise<ChangesetRepository | null>
  /**
   * A request-ready client for the repository, with the credentials whoever
   * acts in `context` may use; null without any.
   */
  octokitFor(
    fullName: string,
    host: GithubHost,
    context: PersonalCredentialContext
  ): Promise<OctokitLike | null>
  /** Push exactly `headSha` to `branch` on `remote`, refusing to overwrite someone else's push. */
  pushHead(input: {
    repoPath: string
    remote: string
    headSha: string
    branch: string
    /** Expected remote tip OID when updating a previously published PR branch. */
    expectedRemoteOid?: string
  }): Promise<void>
  /** The outbound planner (ADR-0239). */
  planWrite(input: IntegrationWritePlanInput): Promise<IntegrationWriteDecision>
  /** Surface an actionable approval request when outbound policy holds a publish. */
  pushHold(hold: HeldIntegrationJobPush): Promise<void>
  /** Record the planner's receipt; never throws. */
  recordReceipt(receipt: IntegrationReceipt): Promise<void>
  /** Record a person's own GitHub write; never throws. */
  recordHumanWrite(write: HumanGithubWrite): Promise<void>
  /** The delivery decisions on a run, newest first. */
  listDecisions(runId: string): Promise<ExecutionRunInterrupt[]>
  /** The acceptance scope revision an answer has to cover now; undefined when nothing scopes it. */
  scopeRevisionOf(decision: ExecutionRunInterrupt): Promise<number | undefined>
  /** Record that an opinion on the pull request voided an acceptance, and ask again. */
  voidAcceptance(interruptId: string, opinion: PullRequestOpinion): Promise<void>
}

// ── Publish ──────────────────────────────────────────────────────────────────

export interface PublishChangesetInput {
  changesetId: string
  /** Who asks for the pull request: the plugin's code, a person's button. */
  authorization: IntegrationAuthorization
  /** The person or run whose GitHub access is used. */
  credentialContext: PersonalCredentialContext
  /** Default: the changeset's title. */
  title?: string
  body?: string
  draft?: boolean
}

export type PublishChangesetRefusal =
  | "not_found"
  | "terminal"
  | "not_approved"
  | "not_eligible"
  | "stale_head"
  | "no_repository"
  | "push_repository_mismatch"
  | "no_credentials"
  | "denied"
  /** GitHub's pull request is at another head; nothing was recorded. Publish again. */
  | "head_mismatch"
  /** Somebody else's commit is on the published branch, and is not overwritten. */
  | "head_moved"
  /** Somebody gave the published pull request another base. */
  | "base_moved"

export type PublishChangesetResult =
  | { outcome: "published"; changeset: AgentChangeset; pullRequest: ChangesetPullRequest }
  /** The outbound policy holds the write for a person; nothing was pushed. */
  | { outcome: "held"; review: PendingOutboundReview }
  | {
      outcome: "refused"
      reason: PublishChangesetRefusal
      state?: ChangesetState
      gaps?: EligibilityGap[]
      /** For `head_mismatch`: what GitHub reported. */
      opened?: OpenedPullRequest
    }

function currentPullRequest(changeset: AgentChangeset): ChangesetPullRequest | null {
  const pull = changeset.pullRequest
  return pull && pull.headSha === changeset.headSha ? pull : null
}

/**
 * What a person answered about a held publish, until the publish that takes it
 * up. The id names everything the question was about, so an answer never
 * covers another head, repository or target. Kept in memory: after a restart
 * the person is asked again.
 */
const publishAnswers = new Map<string, "approved" | "denied">()

function publishHoldId(changeset: AgentChangeset, repository: ChangesetRepository): string {
  return [
    "changeset-publish",
    changeset.changesetId,
    changeset.headSha,
    repository.host.id,
    repository.fullName.toLowerCase(),
    changeset.targetRef,
  ].join(":")
}

/**
 * Publish the changeset's head as a pull request (ADR-0264 §6). Returns the
 * recorded pull request while GitHub still has it as recorded, `held` when the
 * outbound policy waits for a person, or why it was refused. A pull request
 * that was closed is replaced by a new one.
 */
export async function publishChangesetPullRequest(
  input: PublishChangesetInput,
  overrides: Partial<ChangesetPullRequestDeps> = {}
): Promise<PublishChangesetResult> {
  const deps = withDefaults(overrides)
  const changeset = await deps.host.getChangeset(input.changesetId)
  if (!changeset) return { outcome: "refused", reason: "not_found" }
  if (TERMINAL_CHANGESET_STATES.has(changeset.state)) {
    return { outcome: "refused", reason: "terminal", state: changeset.state }
  }
  const recorded = currentPullRequest(changeset)
  if (recorded && !recorded.merge) {
    const host = parseGithubHost(recorded.host) ?? GITHUB_DOT_COM
    const octokit = await deps.octokitFor(recorded.repository, host, input.credentialContext)
    if (!octokit) return { outcome: "refused", reason: "no_credentials" }
    const standing = await pullRequestStanding(octokit, recorded)
    if (standing.outcome === "valid") {
      return { outcome: "published", changeset, pullRequest: recorded }
    }
    if (standing.reason !== "closed") return { outcome: "refused", reason: standing.reason }
  }
  if (changeset.state !== "approved") {
    return { outcome: "refused", reason: "not_approved", state: changeset.state }
  }
  const eligibility = await deps.host.changesetEligibility(changeset.changesetId)
  if (!eligibility.eligible) {
    return { outcome: "refused", reason: "not_eligible", gaps: eligibility.gaps }
  }
  const repository = await deps.resolveRepository(changeset)
  if (!repository) return { outcome: "refused", reason: "no_repository" }
  if (repository.pushMismatch) {
    return { outcome: "refused", reason: "push_repository_mismatch" }
  }

  const write = {
    targets: [await repositoryTargetOf(repository.fullName, repository.host)],
    operation: "github.openPr",
    host: repository.host.id,
  }
  const holdId = publishHoldId(changeset, repository)
  let plan = await deps.planWrite({ ...write, authorization: input.authorization })
  if (plan.action === "park" && publishAnswers.get(holdId) === "approved") {
    plan = await deps.planWrite({
      ...write,
      authorization: { kind: "person", surface: "outbound-hold" },
    })
  }
  if (plan.receipt) await deps.recordReceipt(plan.receipt)
  if (plan.action === "deny") return { outcome: "refused", reason: "denied" }
  if (plan.action === "park") {
    // Said once. Publishing again after that is a new request, and asks again.
    if (publishAnswers.get(holdId) === "denied") {
      publishAnswers.delete(holdId)
      return { outcome: "refused", reason: "denied" }
    }
    const origin =
      input.authorization.kind === "plugin"
        ? "plugin"
        : input.authorization.kind === "bot"
          ? "bot"
          : "agent-team"
    void deps
      .pushHold({
        jobId: holdId,
        toolName: "scm__publish_changeset_pr",
        label: `Publish pull request for ${repository.fullName}`,
        origin,
        review: plan.review,
        // The answer waits for the next publish too: this one may fail after
        // the person approved, or not run because what they approved is gone.
        onAnswer: async (answer) => {
          publishAnswers.set(holdId, answer.kind)
          if (answer.kind === "approved") await publishChangesetPullRequest(input, overrides)
        },
      })
      // Nobody was asked. The publish stays held, and asking again retries it.
      .catch((error) => console.warn("[scm] asking about a held publish failed", error))
    return { outcome: "held", review: plan.review }
  }

  const octokit = await deps.octokitFor(
    repository.fullName,
    repository.host,
    input.credentialContext
  )
  if (!octokit) return { outcome: "refused", reason: "no_credentials" }

  const branch = changesetBranch(changeset.changesetId)
  const baseBranch = branchOfRef(changeset.targetRef)
  const publishedHead = await branchHeadOnGithub(octokit, repository.fullName, branch)
  if (publishedHead !== changeset.headSha) {
    // Only what this changeset published there before may be replaced. Git
    // refuses to overwrite anything else, which is then somebody else's.
    const replaces =
      publishedHead !== null && publishedHead === changeset.pullRequest?.headSha
        ? { expectedRemoteOid: publishedHead }
        : {}
    try {
      await deps.pushHead({
        repoPath: changeset.sourceRoot,
        remote: repository.remote,
        headSha: changeset.headSha,
        branch,
        ...replaces,
      })
    } catch (error) {
      const now = await branchHeadOnGithub(octokit, repository.fullName, branch).catch(() => null)
      if (now === null || now === changeset.pullRequest?.headSha) throw error
      if (now !== changeset.headSha) return { outcome: "refused", reason: "head_moved" }
    }
  }
  const opened = await openPullRequestOnce(
    octokitPullRequestTransport(octokit, repository.fullName),
    {
      repoFullName: repository.fullName,
      branch,
      baseBranch,
      title: input.title?.trim() || changeset.title,
      body: input.body ?? "",
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    }
  )
  // GitHub updates a pull request's head shortly after a push; until it
  // reports this head, the receipt would vouch for something unconfirmed.
  if (opened.headSha !== changeset.headSha) {
    return { outcome: "refused", reason: "head_mismatch", opened }
  }
  try {
    const updated = await deps.host.recordChangesetPullRequest(changeset.changesetId, {
      forge: "github",
      host: repository.host.id,
      repository: repository.fullName,
      number: opened.number,
      url: opened.url,
      branch,
      baseBranch,
      headSha: changeset.headSha,
    })
    const pullRequest = currentPullRequest(updated)
    if (!pullRequest) throw new Error("The Host recorded no pull request for the published head")
    publishAnswers.delete(holdId)
    return { outcome: "published", changeset: updated, pullRequest }
  } catch (error) {
    // The changeset moved while the pull request was opened: the next publish
    // pushes the new head to the same branch and pull request.
    const code = scmErrorCode(error)
    if (code === "stale_head") return { outcome: "refused", reason: "stale_head" }
    if (code === "not_eligible") return { outcome: "refused", reason: "not_eligible" }
    if (code === "changeset_state") return { outcome: "refused", reason: "not_approved" }
    throw error
  }
}

// ── A person's branch ────────────────────────────────────────────────────────

/** The repository a checkout pushes to, with its trunk. */
export interface BranchRepository extends ChangesetRepository {
  defaultBranch: string
}

export interface BranchPullRequestDeps {
  /** The GitHub repository `remote` of `repoPath` is; null when it is none. */
  resolveRepository(repoPath: string, remote: string): Promise<BranchRepository | null>
  /** A client with the local person's own credentials; null without any. */
  octokitFor(fullName: string, host: GithubHost): Promise<OctokitLike | null>
  sleep(ms: number): Promise<void>
  /** Record a person's own GitHub write; never throws. */
  recordHumanWrite(write: HumanGithubWrite): Promise<void>
  /** Point the conversation at its pull request, which its PR watch then follows. */
  recordOnSession(sessionId: string, pullRequest: ThreadPullRequestRef): Promise<void>
}

export interface OpenBranchPullRequestInput {
  /** The checkout that was just pushed from. */
  repoPath: string
  /** What the push says it wrote, and where. */
  pushed: GitPushTarget
  title: string
  body: string
  draft?: boolean
  /** The conversation the pull request belongs to, when there is one. */
  sessionId?: string
  /** Where the person clicked; the receipt's sender. */
  surface: string
}

export type OpenBranchPullRequestRefusal =
  | "no_repository"
  | "push_repository_mismatch"
  /** The branch is the repository's trunk: there is nothing to propose it into. */
  | "default_branch"
  | "no_credentials"
  /** The pull request is open, but not at the commit that was pushed. */
  | "head_mismatch"

export type OpenBranchPullRequestResult =
  | {
      outcome: "opened"
      pullRequest: OpenedPullRequest & { repository: string; branch: string; baseBranch: string }
    }
  | {
      outcome: "refused"
      reason: OpenBranchPullRequestRefusal
      /** For `head_mismatch`: what GitHub reported last. */
      opened?: OpenedPullRequest
    }

/** How often, and how far apart, GitHub is asked again about a fresh push. */
const HEAD_ATTEMPTS = 5
const HEAD_DELAY_MS = 1_000

/**
 * Open (or find) the pull request for a branch a person just pushed, into the
 * trunk of the repository it was pushed to (ADR-0268: the source-control commit
 * box's "commit and open pull request"). The remote, the branch and the commit
 * are the push's own answer: what is checked out may be another branch by now,
 * and `origin` may be another repository. A person's labelled button, so it proceeds with a human
 * receipt (ADR-0239), and it is safe to repeat: the one
 * lookup-before-create door returns the open pull request a retry finds. With
 * a conversation, the pull request is recorded on it, so its CI and review
 * feedback comes back to that conversation.
 */
export async function openBranchPullRequest(
  input: OpenBranchPullRequestInput,
  overrides: Partial<BranchPullRequestDeps> = {}
): Promise<OpenBranchPullRequestResult> {
  const deps = withBranchDefaults(overrides)
  const branch = branchOfRef(input.pushed.targetRef)
  const repository = await deps.resolveRepository(input.repoPath, input.pushed.remote)
  if (!repository) return { outcome: "refused", reason: "no_repository" }
  if (repository.pushMismatch) return { outcome: "refused", reason: "push_repository_mismatch" }
  if (branch === repository.defaultBranch) return { outcome: "refused", reason: "default_branch" }
  const octokit = await deps.octokitFor(repository.fullName, repository.host)
  if (!octokit) return { outcome: "refused", reason: "no_credentials" }

  await deps.recordHumanWrite({
    targets: [await repositoryTargetOf(repository.fullName, repository.host)],
    operation: "github.openPr",
    surface: input.surface,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  })
  const transport = octokitPullRequestTransport(octokit, repository.fullName)
  const request = {
    repoFullName: repository.fullName,
    branch,
    baseBranch: repository.defaultBranch,
    title: input.title.trim() || branch,
    body: input.body,
    ...(input.draft !== undefined ? { draft: input.draft } : {}),
  }
  let opened = await openPullRequestOnce(transport, request)
  // GitHub moves a pull request's head shortly after a push.
  for (
    let attempt = 1;
    opened.headSha !== input.pushed.sourceOid && attempt < HEAD_ATTEMPTS;
    attempt += 1
  ) {
    await deps.sleep(HEAD_DELAY_MS)
    opened = (await findOpenPullRequest(transport, request)) ?? opened
  }
  if (opened.headSha !== input.pushed.sourceOid) {
    return { outcome: "refused", reason: "head_mismatch", opened }
  }
  if (input.sessionId) {
    await deps.recordOnSession(input.sessionId, {
      repo: repository.fullName,
      branch,
      ...(repository.host.id !== GITHUB_DOT_COM.id ? { hostId: repository.host.id } : {}),
      number: opened.number,
      url: opened.url,
    })
  }
  return {
    outcome: "opened",
    pullRequest: {
      ...opened,
      repository: repository.fullName,
      branch,
      baseBranch: repository.defaultBranch,
    },
  }
}

/** A commit message as a pull request: its subject line, and the rest as the body. */
export function pullRequestTextOf(message: string): { title: string; body: string } {
  const trimmed = message.trim()
  const end = trimmed.indexOf("\n")
  if (end < 0) return { title: trimmed, body: "" }
  return { title: trimmed.slice(0, end).trim(), body: trimmed.slice(end + 1).trim() }
}

// ── Merge ────────────────────────────────────────────────────────────────────

export interface MergeChangesetInput {
  changesetId: string
  /** The delivery root the acceptance decision was asked on. */
  rootRunId: string
  /** A specific acceptance decision; default: the newest that matches. */
  decisionInterruptId?: string
  mergeMethod?: PullRequestMergeMethod
  /** The run whose GitHub access is used when somebody else than the local person accepted. */
  credentialContext: PersonalCredentialContext
}

export type MergeChangesetRefusal =
  | "not_found"
  | "not_published"
  /** The pull request's receipt is for an older head: publish the current one first. */
  | "stale_publication"
  /** No approved acceptance decision binds this changeset at this head. */
  | "not_accepted"
  | "not_approved"
  | "not_eligible"
  | "no_credentials"
  | PullRequestMergeRefusal

export interface ChangesetCompletionReceipt {
  kind: typeof PULL_REQUEST_MERGE_RECEIPT_KIND
  /** `<changesetId>/<merge receiptId>`: the receipt's id in the SCM owner's records. */
  ref: string
}

export type MergeChangesetResult =
  | {
      outcome: "merged"
      changeset: AgentChangeset
      merge: ChangesetPullRequestMerge
      /** What closes a `merged` completion obligation (ADR-0264 §3). */
      receipt: ChangesetCompletionReceipt
    }
  | {
      /** GitHub merged the PR, but writing the local receipt failed; retry to reconcile. */
      outcome: "merged_receipt_pending"
      changeset: AgentChangeset
      number: number
      headSha: string
      mergeSha: string
      error: string
    }
  | { outcome: "refused"; reason: MergeChangesetRefusal; state?: ChangesetState }

export type VerifyChangesetPullRequestResult =
  | { outcome: "valid"; state: "open" | "merged"; mergeSha?: string }
  | { outcome: "invalid"; reason: "closed" | "head_moved" | "base_moved" }
  | {
      outcome: "refused"
      reason: "not_found" | "not_published" | "stale_publication" | "no_credentials"
    }

/**
 * Re-read the recorded pull request on GitHub and confirm it is still open or
 * merged at the changeset's exact head and target base branch.
 */
export async function verifyChangesetPullRequest(
  changesetId: string,
  credentialContext: PersonalCredentialContext,
  overrides: Partial<ChangesetPullRequestDeps> = {}
): Promise<VerifyChangesetPullRequestResult> {
  const deps = withDefaults(overrides)
  const changeset = await deps.host.getChangeset(changesetId)
  if (!changeset) return { outcome: "refused", reason: "not_found" }
  const pull = changeset.pullRequest
  if (!pull) return { outcome: "refused", reason: "not_published" }
  if (pull.headSha !== changeset.headSha) {
    return { outcome: "refused", reason: "stale_publication" }
  }
  if (pull.baseBranch !== branchOfRef(changeset.targetRef)) {
    return { outcome: "invalid", reason: "base_moved" }
  }
  const host = parseGithubHost(pull.host) ?? GITHUB_DOT_COM
  const octokit = await deps.octokitFor(pull.repository, host, credentialContext)
  if (!octokit) return { outcome: "refused", reason: "no_credentials" }
  return pullRequestStanding(octokit, pull)
}

type PullRequestStanding = Extract<
  VerifyChangesetPullRequestResult,
  { outcome: "valid" | "invalid" }
>

/** Whether GitHub still has `pull` as it was recorded: its base, its head, and not closed. */
async function pullRequestStanding(
  octokit: OctokitLike,
  pull: ChangesetPullRequest
): Promise<PullRequestStanding> {
  const repo = parseRepoFullName(pull.repository)
  const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner: repo.owner,
    repo: repo.name,
    pull_number: pull.number,
  })
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`GitHub verify pull request failed with ${response.status}`)
  }
  const data = (response.data ?? {}) as {
    state?: string
    merged?: boolean
    merge_commit_sha?: string | null
    head?: { sha?: string }
    base?: { ref?: string }
  }
  if (data.base?.ref !== pull.baseBranch) return { outcome: "invalid", reason: "base_moved" }
  if (data.head?.sha !== pull.headSha) return { outcome: "invalid", reason: "head_moved" }
  if (data.merged === true) {
    return {
      outcome: "valid",
      state: "merged",
      ...(data.merge_commit_sha ? { mergeSha: data.merge_commit_sha } : {}),
    }
  }
  if (data.state === "closed") return { outcome: "invalid", reason: "closed" }
  return { outcome: "valid", state: "open" }
}

/** The commit `branch` is at on GitHub, or null when it is not there. */
async function branchHeadOnGithub(
  octokit: OctokitLike,
  repository: string,
  branch: string
): Promise<string | null> {
  const repo = parseRepoFullName(repository)
  const response = await octokit
    .request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
      owner: repo.owner,
      repo: repo.name,
      ref: `heads/${branch}`,
    })
    .catch((error: unknown) => {
      if ((error as { status?: number })?.status === 404) return { status: 404, data: undefined }
      throw error
    })
  if (response.status === 404) return null
  const sha = (response.data as { object?: { sha?: string } } | undefined)?.object?.sha
  if (!sha) throw new Error(`GitHub did not say where ${branch} is (${response.status})`)
  return sha
}

function mergedResult(
  changeset: AgentChangeset,
  merge: ChangesetPullRequestMerge
): MergeChangesetResult {
  return {
    outcome: "merged",
    changeset,
    merge,
    receipt: {
      kind: PULL_REQUEST_MERGE_RECEIPT_KIND,
      ref: `${changeset.changesetId}/${merge.receiptId}`,
    },
  }
}

/** The acceptance of this changeset at its head that still stands. */
async function acceptanceOf(
  deps: ChangesetPullRequestDeps,
  changeset: AgentChangeset,
  input: { rootRunId: string; decisionInterruptId?: string },
  allowedSubjects: readonly string[]
): Promise<ExecutionRunInterrupt | undefined> {
  const [{ standingAcceptance }, decisions] = await Promise.all([
    import("@/lib/execution/acceptance-scope"),
    deps.listDecisions(input.rootRunId),
  ])
  return standingAcceptance(
    decisions,
    {
      ...(input.decisionInterruptId ? { decisionId: input.decisionInterruptId } : {}),
      subjectKinds: allowedSubjects,
      subjectId: changeset.changesetId,
      subjectRevision: changeset.headSha,
    },
    deps.scopeRevisionOf
  )
}

/** What a decision that names nobody else says: the person at this Host gave it. */
const LOCAL_DECIDER = "local-user"

function deciderOf(row: ExecutionRunInterrupt): string {
  const by = row.deliveryDecision?.outcome?.by
  return by?.principalId ?? by?.remoteUserId ?? by?.platformIdentityId ?? LOCAL_DECIDER
}

/**
 * Merge the changeset's pull request at the head a person accepted
 * (ADR-0264 §6), and record the merge on the changeset.
 */
export async function mergeChangesetPullRequest(
  input: MergeChangesetInput,
  overrides: Partial<ChangesetPullRequestDeps> = {}
): Promise<MergeChangesetResult> {
  const deps = withDefaults(overrides)
  const changeset = await deps.host.getChangeset(input.changesetId)
  if (!changeset) return { outcome: "refused", reason: "not_found" }
  const pull = changeset.pullRequest
  if (!pull) return { outcome: "refused", reason: "not_published", state: changeset.state }
  if (pull.merge) return mergedResult(changeset, pull.merge)
  if (pull.headSha !== changeset.headSha) {
    return { outcome: "refused", reason: "stale_publication", state: changeset.state }
  }
  if (pull.baseBranch !== branchOfRef(changeset.targetRef)) {
    return { outcome: "refused", reason: "base_moved", state: changeset.state }
  }
  // Only a final acceptance decision (`changeset`) authorizes a merge — never a
  // pre-publish approval (`changeset-publish`).
  const acceptance = await acceptanceOf(deps, changeset, input, [CHANGESET_DECISION_SUBJECT])
  if (!acceptance) return { outcome: "refused", reason: "not_accepted", state: changeset.state }
  // What the Host checks when the merge is recorded, checked before GitHub
  // merges: afterwards a refusal could no longer undo the merge.
  if (changeset.state !== "approved") {
    return { outcome: "refused", reason: "not_approved", state: changeset.state }
  }
  const eligibility = await deps.host.changesetEligibility(changeset.changesetId)
  if (!eligibility.eligible)
    return { outcome: "refused", reason: "not_eligible", state: changeset.state }

  const host = parseGithubHost(pull.host) ?? GITHUB_DOT_COM
  // Merging is what the person who accepted does, so it is their access when
  // that is the person at this Host.
  const octokit = await deps.octokitFor(
    pull.repository,
    host,
    deciderOf(acceptance) === LOCAL_DECIDER
      ? { localAuthorization: LOCAL_PERSON_RUN }
      : input.credentialContext
  )
  if (!octokit) return { outcome: "refused", reason: "no_credentials" }

  // Same head, but someone spoke up after the person accepted it.
  const [opinion] = await readPullRequestOpinions(octokit, {
    repoFullName: pull.repository,
    number: pull.number,
    since: acceptance.deliveryDecision?.outcome?.at ?? acceptance.createdAt,
  })
  if (opinion) await deps.voidAcceptance(acceptance.id, opinion)
  // Read again last: an opinion on the issue may have landed while GitHub answered.
  const standing = await acceptanceOf(deps, changeset, input, [CHANGESET_DECISION_SUBJECT])
  if (opinion || standing?.id !== acceptance.id) {
    return { outcome: "refused", reason: "not_accepted", state: changeset.state }
  }

  // The person's acceptance of this head is the merge's authorization.
  await deps.recordHumanWrite({
    targets: [await repositoryTargetOf(pull.repository, host)],
    operation: "github.mergePr",
    surface: "delivery-acceptance",
  })
  let mergeSha: string
  try {
    mergeSha = (
      await mergePullRequestAtHead(octokit, {
        repoFullName: pull.repository,
        number: pull.number,
        headSha: pull.headSha,
        baseBranch: pull.baseBranch,
        ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
      })
    ).mergeSha
  } catch (error) {
    if (error instanceof PullRequestMergeRefusedError) {
      return { outcome: "refused", reason: error.reason, state: changeset.state }
    }
    throw error
  }
  let updated: AgentChangeset
  try {
    updated = await deps.host.recordChangesetPullRequestMerge(changeset.changesetId, {
      number: pull.number,
      headSha: pull.headSha,
      mergeSha,
      mergedBy: deciderOf(acceptance),
    })
  } catch (error) {
    // GitHub merged it, so surface a structured pending-receipt result instead
    // of a generic failure. Retrying merge reconciles the remote merge into a
    // local receipt without re-merging.
    return {
      outcome: "merged_receipt_pending",
      changeset,
      number: pull.number,
      headSha: pull.headSha,
      mergeSha,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const merge = updated.pullRequest?.merge
  if (!merge) throw new Error("The Host recorded no merge for the pull request")
  return mergedResult(updated, merge)
}

// ── Approval ─────────────────────────────────────────────────────────────────

export interface ApproveChangesetInput {
  changesetId: string
  /** The delivery root the acceptance decision was asked on. */
  rootRunId: string
  /** A specific acceptance decision; default: the newest that matches. */
  decisionInterruptId?: string
}

export type ApproveChangesetResult =
  | { outcome: "approved"; changeset: AgentChangeset }
  | {
      outcome: "refused"
      reason: "not_found" | "terminal" | "not_accepted" | "stale_head"
      state?: ChangesetState
    }

/**
 * Record the human approval a review asked for (ADR-0264 §6), on the strength
 * of a person's approved acceptance decision of this changeset at its head,
 * and as that person. Nothing else approves for a person: no decision, a
 * decision for another head, or one a person revised or rejected is refused.
 */
export async function approveChangesetFromAcceptance(
  input: ApproveChangesetInput,
  overrides: Partial<ChangesetPullRequestDeps> = {}
): Promise<ApproveChangesetResult> {
  const deps = withDefaults(overrides)
  const changeset = await deps.host.getChangeset(input.changesetId)
  if (!changeset) return { outcome: "refused", reason: "not_found" }
  if (TERMINAL_CHANGESET_STATES.has(changeset.state)) {
    return { outcome: "refused", reason: "terminal", state: changeset.state }
  }
  const acceptance = await acceptanceOf(deps, changeset, input, [
    CHANGESET_PUBLISH_SUBJECT,
    CHANGESET_DECISION_SUBJECT,
  ])
  if (!acceptance) return { outcome: "refused", reason: "not_accepted", state: changeset.state }
  const approver = deciderOf(acceptance)
  if (
    changeset.approval?.headSha === changeset.headSha &&
    changeset.approval.approver === approver
  ) {
    return { outcome: "approved", changeset }
  }
  try {
    return {
      outcome: "approved",
      changeset: await deps.host.approveChangeset(
        changeset.changesetId,
        changeset.headSha,
        approver
      ),
    }
  } catch (error) {
    // Re-captured between the read and the write: the acceptance was for the old head.
    if (scmErrorCode(error) === "stale_head") {
      return { outcome: "refused", reason: "stale_head", state: changeset.state }
    }
    throw error
  }
}

// ── Defaults ─────────────────────────────────────────────────────────────────

export async function repositoryTargetOf(fullName: string, host: GithubHost) {
  const { repositoryOnHost, unknownGithubTarget } =
    await import("@/lib/policy/action-review/outbound-targets")
  // A name that does not parse is never granted, so it reaches a person.
  return repositoryOnHost(fullName, host.id) ?? unknownGithubTarget()
}

let defaultHost: ScmHost | undefined

export function withBranchDefaults(
  overrides: Partial<BranchPullRequestDeps>
): BranchPullRequestDeps {
  return {
    resolveRepository:
      overrides.resolveRepository ??
      (async (repoPath, remote) => {
        const { createResolveTeamRepo } = await import("@/lib/github/repository-access")
        const resolved = await createResolveTeamRepo()(repoPath, remote)
        return resolved
          ? {
              remote: resolved.remote,
              fullName: resolved.fullName,
              host: resolved.host,
              defaultBranch: resolved.defaultBranch,
              ...(resolved.pushMismatch ? { pushMismatch: true } : {}),
            }
          : null
      }),
    octokitFor:
      overrides.octokitFor ??
      (async (fullName, host) => {
        const { createResolveOctokit } = await import("@/lib/github/repository-access")
        return createResolveOctokit()(fullName, host, { localAuthorization: LOCAL_PERSON_RUN })
      }),
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    recordHumanWrite:
      overrides.recordHumanWrite ??
      (async (write) => {
        const { recordHumanGithubWrite } =
          await import("@/lib/policy/action-review/human-github-write")
        await recordHumanGithubWrite(write)
      }),
    recordOnSession:
      overrides.recordOnSession ??
      (async (sessionId, pullRequest) => {
        const { updateSession } = await import("@/lib/db/sessions")
        await updateSession(sessionId, { pullRequest })
      }),
  }
}

function withDefaults(overrides: Partial<ChangesetPullRequestDeps>): ChangesetPullRequestDeps {
  return {
    host: overrides.host ?? (defaultHost ??= createScmHost()),
    resolveRepository:
      overrides.resolveRepository ??
      (async (changeset) => {
        const { createResolveTeamRepo } = await import("@/lib/github/repository-access")
        const resolved = await createResolveTeamRepo()(changeset.sourceRoot)
        return resolved
          ? {
              remote: resolved.remote,
              fullName: resolved.fullName,
              host: resolved.host,
              ...(resolved.pushMismatch ? { pushMismatch: true } : {}),
            }
          : null
      }),
    octokitFor:
      overrides.octokitFor ??
      (async (fullName, host, context) => {
        const { createResolveOctokit } = await import("@/lib/github/repository-access")
        return createResolveOctokit()(fullName, host, context)
      }),
    pushHead:
      overrides.pushHead ??
      (async ({ repoPath, remote, headSha, branch, expectedRemoteOid }) => {
        const { gitPush, hasGitBridge } = await import("@/lib/git/commands")
        if (!hasGitBridge()) throw new Error("Publishing a changeset needs a Host with git")
        // First publish uses a safe non-force push (never overwrites someone
        // else's branch); updating a previously published PR pins the lease
        // explicitly to the prior published head SHA.
        await gitPush(repoPath, {
          remote,
          branch: `${headSha}:refs/heads/${branch}`,
          forceWithLease: expectedRemoteOid !== undefined,
          ...(expectedRemoteOid !== undefined ? { expectedRemoteOid } : {}),
        })
      }),
    planWrite:
      overrides.planWrite ??
      (async (plan) => {
        const { planIntegrationWrite } = await import("@/lib/policy/action-review/plan-integration")
        return planIntegrationWrite(plan)
      }),
    pushHold:
      overrides.pushHold ??
      (async (hold) => {
        const { isHeldIntegrationJobPushed, pushHeldIntegrationJob } =
          await import("@/lib/integrations/outbound-hold")
        if (isHeldIntegrationJobPushed(hold.jobId)) return
        await pushHeldIntegrationJob(hold)
      }),
    recordReceipt:
      overrides.recordReceipt ??
      (async (receipt) => {
        try {
          const { projectActionReviewSettled } =
            await import("@/lib/policy/action-review/projection")
          await projectActionReviewSettled(receipt.request, receipt.decision)
        } catch (error) {
          console.warn("[scm] recording the publish receipt failed", error)
        }
      }),
    recordHumanWrite:
      overrides.recordHumanWrite ??
      (async (write) => {
        const { recordHumanGithubWrite } =
          await import("@/lib/policy/action-review/human-github-write")
        await recordHumanGithubWrite(write)
      }),
    listDecisions:
      overrides.listDecisions ??
      (async (runId) => {
        const { listDeliveryDecisions } = await import("@/lib/execution/delivery-decision")
        return listDeliveryDecisions(runId)
      }),
    scopeRevisionOf:
      overrides.scopeRevisionOf ??
      (async (decision) => {
        const { currentScopeRevision } = await import("@/lib/db/issue-acceptance-scope")
        return currentScopeRevision(decision)
      }),
    voidAcceptance:
      overrides.voidAcceptance ??
      (async (interruptId, opinion) => {
        const { voidAcceptance } = await import("@/lib/db/issue-acceptance-scope")
        await voidAcceptance(interruptId, {
          source: "pull-request",
          by: { kind: "human", ...(opinion.login ? { label: opinion.login } : {}) },
          ...(opinion.url ? { url: opinion.url } : {}),
        })
      }),
  }
}
