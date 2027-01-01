/**
 * Plugin changesets: `ctx.changesets` (ADR-0264 §6, §7), the scm module's
 * plugin host API (ADR-0250 §14 `pluginApi`).
 *
 * A plugin captures, reviews and delivers the workspace of one of its own
 * execution roots, through the same Host pipeline every changeset takes:
 *
 * - capture records the root's workspace at its head; the changeset's owner
 *   is the workspace's owner, the root, which is how every later call proves
 *   the changeset is this plugin's;
 * - review is the Host's review (`createScmRuntime().review`): a draft is
 *   marked ready, and the target's policy, the risk assessment and the
 *   required checks run at the head (the review agent stays the person's own,
 *   for the reviews they start in Source Control);
 * - approval is recorded only as the person whose acceptance decision on the
 *   root approved this changeset at its head (`approveChangesetFromAcceptance`);
 * - publish pushes the approved head and opens its pull request, planned by
 *   the outbound policy as plugin code; merge needs that person's acceptance
 *   again, at the published head.
 *
 * The view a plugin reads carries no local paths (`sourceRoot`, the Git
 * directories). Reads are gated by `git:read`, writes by `git:write`, and
 * every method by `agent:control` because a changeset is reached through a
 * root; publishing and merging also need `integrations:execute`.
 */

import type { AgentChangeset } from "../types"
import type {
  PluginChangeset,
  PluginChangesetsAPI,
} from "@cognia/plugin-contract/lib/plugin/api/changesets-api"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import {
  getOwnedExecutionRoot,
  requireOwnedExecutionRoot,
  rootWorkspaceBundle,
} from "@/lib/plugin/api/execution-roots-api"

export type {
  PluginChangeset,
  PluginChangesetApproveResult,
  PluginChangesetCaptureInput,
  PluginChangesetCheck,
  PluginChangesetEligibility,
  PluginChangesetEligibilityGap,
  PluginChangesetFile,
  PluginChangesetMergeRefusal,
  PluginChangesetMergeResult,
  PluginChangesetPublishResult,
  PluginChangesetPullRequest,
  PluginChangesetReview,
  PluginChangesetState,
  PluginChangesetVerifyPullRequestResult,
  PluginChangesetsAPI,
} from "@cognia/plugin-contract/lib/plugin/api/changesets-api"

const TEXT_MAX = 300
const BODY_MAX = 60_000
const MERGE_METHODS = new Set(["merge", "squash", "rebase"])

function requireText(value: unknown, field: string, max = TEXT_MAX): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${field} must be a non-empty string of at most ${max} characters`)
  }
  return value.trim()
}

function optionalText(value: unknown, field: string, max = TEXT_MAX): string | undefined {
  return value === undefined ? undefined : requireText(value, field, max)
}

/** A changeset as a plugin reads it: the record without its local paths. */
export function pluginChangesetView(changeset: AgentChangeset, rootId: string): PluginChangeset {
  const pull = changeset.pullRequest
  return {
    id: changeset.changesetId,
    rootId,
    workspaceId: changeset.workspaceId,
    targetRef: changeset.targetRef,
    baseSha: changeset.baseSha,
    headSha: changeset.headSha,
    title: changeset.title,
    state: changeset.state,
    files: changeset.files.map((file) => ({ ...file })),
    review: changeset.review
      ? {
          ...changeset.review,
          reasons: [...changeset.review.reasons],
          findings: changeset.review.findings.map((finding) => ({ ...finding })),
        }
      : null,
    checks: changeset.checks.map((check) => ({
      headSha: check.headSha,
      profileId: check.profileId,
      outcome: check.outcome,
      tier: check.tier,
      reportDigest: check.reportDigest,
      ranAt: check.ranAt,
    })),
    requiredChecks: [...changeset.requiredChecks],
    approval: changeset.approval ? { ...changeset.approval } : null,
    pullRequest: pull
      ? {
          forge: pull.forge,
          host: pull.host,
          repository: pull.repository,
          number: pull.number,
          url: pull.url,
          branch: pull.branch,
          baseBranch: pull.baseBranch,
          headSha: pull.headSha,
          publishedAt: pull.publishedAt,
          merge: pull.merge ? { ...pull.merge } : null,
        }
      : null,
    version: changeset.version,
    createdAt: changeset.createdAt,
    updatedAt: changeset.updatedAt,
  }
}

/**
 * The selected Host's changeset records: resolved per call instead of cached in
 * a permanent module-level singleton so switching between local and remote
 * paired Hosts always targets the live host transport.
 */
async function scmHost() {
  return (await import("../host")).createScmHost()
}

export function createChangesetsAPI(pluginId: string): PluginChangesetsAPI {
  /**
   * Whose GitHub access a call may use: that of the invocation it is made in,
   * or of the root being delivered when the plugin calls on its own, such as
   * from a timer. The Host decides what either may use from its own records.
   */
  const credentialContextFor = (rootId: string): PersonalCredentialContext =>
    pluginExecutionContext(pluginId) ?? { executionRunId: rootId }

  /** The changeset and the root it belongs to, when that root is this plugin's. */
  async function owned(changesetId: unknown) {
    if (typeof changesetId !== "string" || !changesetId.trim()) return undefined
    const changeset = await (await scmHost()).getChangeset(changesetId.trim())
    if (!changeset?.ownerRef) return undefined
    const root = await getOwnedExecutionRoot(pluginId, changeset.ownerRef)
    return root ? { changeset, root } : undefined
  }

  async function requireOwned(changesetId: unknown) {
    const found = await owned(changesetId)
    if (!found) {
      throw new Error(
        `'${String(changesetId)}' is not a changeset of this plugin's execution roots`
      )
    }
    return found
  }

  const api: PluginChangesetsAPI = {
    capture: async (input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      const title = requireText(input.title, "title")
      const targetRef = optionalText(input.targetRef, "targetRef")
      if (
        input.requiredChecks !== undefined &&
        (!Array.isArray(input.requiredChecks) ||
          input.requiredChecks.some((profile) => typeof profile !== "string" || !profile.trim()))
      ) {
        throw new Error("requiredChecks must be a list of check profile ids")
      }
      if (input.changesetId !== undefined) {
        const previous = await requireOwned(input.changesetId)
        if (previous.root.id !== root.id) {
          throw new Error(`Changeset ${input.changesetId} belongs to another execution root`)
        }
      }
      const bundle = await rootWorkspaceBundle(root.id)
      const primary = bundle?.leases.find((lease) => lease.role === "primary")
      if (!bundle || bundle.state !== "active" || !primary) {
        throw new Error(`Execution root ${root.id} has no workspace to capture`)
      }
      const changeset = await (
        await scmHost()
      ).captureChangeset({
        workspaceId: primary.workspaceId,
        title,
        ...(targetRef ? { targetRef } : {}),
        ...(input.requiredChecks?.length
          ? { requiredChecks: input.requiredChecks.map((profile) => profile.trim()) }
          : {}),
        ...(input.changesetId ? { changesetId: input.changesetId.trim() } : {}),
      })
      // The workspace's owner is the changeset's: anything else would make it
      // unreachable through the root, so it is never handed out.
      if (changeset.ownerRef !== root.id) {
        throw new Error(
          `Changeset ${changeset.changesetId} is not owned by execution root ${root.id}`
        )
      }
      return pluginChangesetView(changeset, root.id)
    },
    get: async (changesetId) => {
      const found = await owned(changesetId)
      return found ? pluginChangesetView(found.changeset, found.root.id) : null
    },
    list: async (rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const changesets = await (await scmHost()).listChangesets({ ownerRef: root.id })
      return changesets
        .filter((changeset) => changeset.ownerRef === root.id)
        .sort((left, right) => right.createdAt - left.createdAt)
        .map((changeset) => pluginChangesetView(changeset, root.id))
    },
    review: async (changesetId, options = {}) => {
      const { changeset, root } = await requireOwned(changesetId)
      const { createScmRuntime } = await import("../runtime")
      // No review agent: a person turns that on for the reviews they start in
      // Source Control, and a plugin's request is not one. The target's
      // policy, the change risk and the Workspace's approved checks all run,
      // and a person's acceptance is the approval of record.
      const result = await createScmRuntime({
        projectId: root.projectId ?? null,
        appSettings: null,
      }).review(changeset.changesetId, options.signal ?? new AbortController().signal)
      return pluginChangesetView(result.changeset, root.id)
    },
    eligibility: async (changesetId) => {
      const { changeset } = await requireOwned(changesetId)
      const eligibility = await (await scmHost()).changesetEligibility(changeset.changesetId)
      return { eligible: eligibility.eligible, gaps: eligibility.gaps.map((gap) => ({ ...gap })) }
    },
    approve: async (input) => {
      const { changeset, root } = await requireOwned(input?.changesetId)
      if (input.rootId !== root.id) {
        throw new Error(`Changeset ${changeset.changesetId} belongs to another execution root`)
      }
      const decisionId = optionalText(input.decisionId, "decisionId")
      const { approveChangesetFromAcceptance } = await import("../pull-request")
      const result = await approveChangesetFromAcceptance({
        changesetId: changeset.changesetId,
        rootRunId: root.id,
        ...(decisionId ? { decisionInterruptId: decisionId } : {}),
      })
      return result.outcome === "approved"
        ? { outcome: "approved", changeset: pluginChangesetView(result.changeset, root.id) }
        : result
    },
    publish: async (input) => {
      const { changeset, root } = await requireOwned(input?.changesetId)
      const title = optionalText(input.title, "title")
      if (
        input.body !== undefined &&
        (typeof input.body !== "string" || input.body.length > BODY_MAX)
      ) {
        throw new Error(`body must be a string of at most ${BODY_MAX} characters`)
      }
      const invocation = pluginExecutionContext(pluginId)
      const { publishChangesetPullRequest } = await import("../pull-request")
      const result = await publishChangesetPullRequest({
        changesetId: changeset.changesetId,
        // Plugin code asks; the outbound policy decides as it does for any
        // plugin write, under the run the plugin was invoked in.
        authorization: {
          kind: "plugin",
          pluginId,
          ...(invocation?.sessionId ? { sessionId: invocation.sessionId } : {}),
          ...(invocation?.executionRunId ? { executionRunId: invocation.executionRunId } : {}),
        },
        credentialContext: credentialContextFor(root.id),
        ...(title ? { title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.draft !== undefined ? { draft: input.draft === true } : {}),
      })
      if (result.outcome === "published") {
        const view = pluginChangesetView(result.changeset, root.id)
        if (!view.pullRequest) throw new Error("The published changeset has no pull request")
        return { outcome: "published", changeset: view, pullRequest: view.pullRequest }
      }
      if (result.outcome === "held") return { outcome: "held" }
      return {
        outcome: "refused",
        reason: result.reason,
        ...(result.state ? { state: result.state } : {}),
        ...(result.gaps ? { gaps: result.gaps.map((gap) => ({ ...gap })) } : {}),
      }
    },
    merge: async (input) => {
      const { changeset, root } = await requireOwned(input?.changesetId)
      if (input.rootId !== root.id) {
        throw new Error(`Changeset ${changeset.changesetId} belongs to another execution root`)
      }
      const decisionId = optionalText(input.decisionId, "decisionId")
      if (input.mergeMethod !== undefined && !MERGE_METHODS.has(input.mergeMethod)) {
        throw new Error(`Unknown merge method '${String(input.mergeMethod)}'`)
      }
      const { mergeChangesetPullRequest } = await import("../pull-request")
      const result = await mergeChangesetPullRequest({
        changesetId: changeset.changesetId,
        rootRunId: root.id,
        ...(decisionId ? { decisionInterruptId: decisionId } : {}),
        ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
        credentialContext: credentialContextFor(root.id),
      })
      if (result.outcome === "refused") return result
      if (result.outcome === "merged_receipt_pending") {
        return {
          outcome: "merged_receipt_pending",
          changeset: pluginChangesetView(result.changeset, root.id),
          number: result.number,
          headSha: result.headSha,
          mergeSha: result.mergeSha,
          error: result.error,
        }
      }
      return {
        outcome: "merged",
        changeset: pluginChangesetView(result.changeset, root.id),
        receipt: { kind: result.receipt.kind, ref: result.receipt.ref },
      }
    },
    verifyPullRequest: async (changesetId) => {
      const { changeset, root } = await requireOwned(changesetId)
      const { verifyChangesetPullRequest } = await import("../pull-request")
      return verifyChangesetPullRequest(changeset.changesetId, credentialContextFor(root.id))
    },
    abandon: async (changesetId) => {
      const { changeset, root } = await requireOwned(changesetId)
      const abandoned = await (await scmHost()).abandonChangeset(changeset.changesetId)
      return pluginChangesetView(abandoned, root.id)
    },
  }

  return createGuardedAPI(pluginId, api, {
    capture: ["git:write", "agent:control"],
    get: ["git:read", "agent:control"],
    list: ["git:read", "agent:control"],
    review: ["git:write", "agent:control"],
    eligibility: ["git:read", "agent:control"],
    approve: ["git:write", "agent:control"],
    publish: ["git:write", "integrations:execute", "agent:control"],
    merge: ["git:write", "integrations:execute", "agent:control"],
    verifyPullRequest: ["git:read", "integrations:execute", "agent:control"],
    abandon: ["git:write", "agent:control"],
  })
}
