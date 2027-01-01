/**
 * Plugin execution roots: `ctx.executionRoots` (ADR-0264 §3, §5, §7).
 *
 * A root is a delegation run the plugin created under a key of its own
 * (`plugin:<pluginId>:<key>`), so every read and write here first proves the
 * root is the calling plugin's. The root is the child of the run the plugin
 * was invoked under (a bot run handling an event), when there is one: it acts
 * with that run's identity, never a wider one, and a person who stops that
 * run from the console stops the work under it too.
 *
 * The obligation, the stop and the workspace are the Host's: the receipt
 * close is a compare-and-set on the root's revision
 * (`closeCompletionObligation`), the stop is the one run-tree stop, and the
 * workspace is one Git worktree on a branch the plugin names, owned by the
 * root and acquired once.
 *
 * Gated by `agent:control`, like `ctx.bots`.
 */

import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import type { IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import { CHANGESET_DECISION_SUBJECT } from "@/lib/execution/decision-subjects"
import type {
  PluginExecutionRoot,
  PluginExecutionRootsAPI,
  PluginExecutionRootWorkspace,
} from "@cognia/plugin-contract/lib/plugin/api/execution-roots-api"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { pluginExecutionContext } from "../core/invocation-identity"

export type {
  PluginExecutionRoot,
  PluginExecutionRootCloseInput,
  PluginExecutionRootCloseResult,
  PluginExecutionRootCreateInput,
  PluginExecutionRootCreateResult,
  PluginExecutionRootStopResult,
  PluginExecutionRootWorkspace,
  PluginExecutionRootWorkspaceInput,
  PluginExecutionRootsAPI,
} from "@cognia/plugin-contract/lib/plugin/api/execution-roots-api"

const KEY_MAX = 200
const TITLE_MAX = 300
const BRANCH_MAX = 200
const PRIMARY_ROOT_ID = "primary"

/** The delegation id prefix every root a plugin creates carries. */
export function pluginRootSourcePrefix(pluginId: string): string {
  return `plugin:${pluginId}:`
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${field} must be a non-empty string of at most ${max} characters`)
  }
  return value.trim()
}

/** A branch name git accepts and that cannot be read as an option. */
export function assertRootBranchName(value: unknown): string {
  const branch = requireText(value, "branch", BRANCH_MAX)
  if (
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(branch)
  ) {
    throw new Error(`'${branch}' is not a valid branch name`)
  }
  return branch
}

function rootView(run: ExecutionRun, pluginId: string): PluginExecutionRoot {
  const obligation = run.completionObligation
  return {
    id: run.id,
    key: run.sourceId.slice(pluginRootSourcePrefix(pluginId).length),
    title: run.title,
    status: run.status,
    revision: run.currentRevision,
    ...(run.projectId ? { projectId: run.projectId } : {}),
    startedAt: run.startedAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    ...(obligation
      ? {
          completionObligation: {
            profile: obligation.profile,
            openedAt: obligation.openedAt,
            ...(obligation.closed
              ? {
                  closed: {
                    kind: obligation.closed.kind,
                    ref: obligation.closed.ref,
                    at: obligation.closed.at,
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

/** The run, when it is a root this plugin created; undefined otherwise. */
export async function getOwnedExecutionRoot(
  pluginId: string,
  rootId: string
): Promise<ExecutionRun | undefined> {
  if (typeof rootId !== "string" || !rootId.trim()) return undefined
  const { getExecutionRun } = await import("@/lib/db/execution-runs")
  const run = await getExecutionRun(rootId.trim())
  if (!run || run.kind !== "delegation") return undefined
  return run.sourceId.startsWith(pluginRootSourcePrefix(pluginId)) ? run : undefined
}

/** The root, or a refusal naming it: callers act only on their own roots. */
export async function requireOwnedExecutionRoot(
  pluginId: string,
  rootId: string
): Promise<ExecutionRun> {
  const run = await getOwnedExecutionRoot(pluginId, rootId)
  if (!run) throw new Error(`'${rootId}' is not one of this plugin's execution roots`)
  return run
}

/** The live workspace bundle a root owns, the newest when there are several. */
export async function rootWorkspaceBundle(rootId: string): Promise<WorkspaceBundle | undefined> {
  const { listWorkspaceBundles } = await import("@/lib/task-workspace/client")
  return (await listWorkspaceBundles())
    .filter(
      (bundle) =>
        bundle.ownerRef === rootId && bundle.state !== "removed" && bundle.state !== "removing"
    )
    .sort((left, right) => right.createdAt - left.createdAt)[0]
}

/**
 * The workspace as the Host recorded it: the branch is the one its managed
 * worktree was created on, read from the Host's record, never assumed from
 * the request. Whether the worktree is still on it, and clean, is checked
 * where it matters: before a run that lands work into it starts.
 */
function normalizeRootPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === "/" || trimmed === "\\") return trimmed
  return trimmed.replace(/[\\/]+$/, "")
}

async function workspaceView(
  bundle: WorkspaceBundle,
  options: {
    sourceRootId?: string
    record?: Awaited<
      ReturnType<(typeof import("@/lib/task-workspace/client"))["getManagedWorkspace"]>
    >
  } = {}
): Promise<PluginExecutionRootWorkspace> {
  const primary = bundle.leases.find((lease) => lease.role === "primary")
  if (!primary) throw new Error(`Workspace bundle ${bundle.bundleId} has no primary root`)
  let record = options.record
  if (record === undefined) {
    const { getManagedWorkspace } = await import("@/lib/task-workspace/client")
    record =
      bundle.state === "active"
        ? await getManagedWorkspace(primary.workspaceId)
        : await getManagedWorkspace(primary.workspaceId).catch(() => null)
  }
  return {
    bundleId: bundle.bundleId,
    workspaceId: primary.workspaceId,
    branch: record?.branch ?? null,
    state: bundle.state,
    ...(options.sourceRootId ? { sourceRootId: options.sourceRootId } : {}),
  }
}

export interface ResolveExecutionSourceRootOptions {
  workspaceId: string
  roots: readonly WorkspaceRoot[]
  workspaceRootId?: string
  issueProject?: IssueProject
  /** Seam for matching local checkout paths against `github-repo` bindings. */
  resolveRepoFullName?: (repoPath: string) => Promise<string | null>
}

async function defaultResolveRepoFullName(repoPath: string): Promise<string | null> {
  try {
    const { loadPort } = await import("@/lib/modules/ports")
    const port = await loadPort("changeset-acceptance")
    return port?.resolveRepositoryFullName ? await port.resolveRepositoryFullName(repoPath) : null
  } catch {
    return null
  }
}

/**
 * Select the mounted Workspace root for an execution root's worktree (P1-08).
 *
 * Respects an explicit `workspaceRootId` first, then the `IssueProject`'s
 * bound `workspace-root` and `github-repo` resources, falling back to the
 * Workspace primary root only when the Project has no conflicting repo/root
 * binding. Refuses missing or ambiguous bindings rather than silently checking
 * out the wrong repository.
 */
export async function resolveExecutionSourceRoot(
  options: ResolveExecutionSourceRootOptions
): Promise<WorkspaceRoot> {
  const { workspaceId, roots, workspaceRootId, issueProject } = options
  const resolveRepo = options.resolveRepoFullName ?? defaultResolveRepoFullName
  const mounted = roots.filter((root) => Boolean(root.path?.trim()))
  if (mounted.length === 0) {
    throw new Error(`Workspace ${workspaceId} has no root directory`)
  }

  const boundRootIds = [
    ...new Set(
      (issueProject?.resources ?? []).flatMap((resource) =>
        resource.kind === "workspace-root" ? [resource.rootId] : []
      )
    ),
  ]
  const boundGithubRepos = [
    ...new Set(
      (issueProject?.resources ?? []).flatMap((resource) =>
        resource.kind === "github-repo" ? [resource.repoFullName.trim()] : []
      )
    ),
  ].filter(Boolean)

  if (workspaceRootId !== undefined) {
    const chosen = mounted.find((root) => root.id === workspaceRootId)
    if (!chosen) {
      throw new Error(
        `Workspace root '${workspaceRootId}' was not found in Workspace ${workspaceId}`
      )
    }
    if (boundRootIds.length > 0 && !boundRootIds.includes(chosen.id)) {
      throw new Error(
        `Workspace root '${workspaceRootId}' is not bound to Project '${issueProject!.key}'`
      )
    }
    if (boundGithubRepos.length > 0) {
      const wanted = new Set(boundGithubRepos.map((repo) => repo.toLowerCase()))
      const fullName = await resolveRepo(chosen.path.trim())
      if (fullName && !wanted.has(fullName.toLowerCase())) {
        throw new Error(
          `Workspace root '${workspaceRootId}' points to '${fullName}', which does not match Project '${issueProject!.key}' repository binding '${boundGithubRepos.join(", ")}'`
        )
      }
    }
    return chosen
  }

  if (boundRootIds.length > 0) {
    const missingIds = boundRootIds.filter((id) => !mounted.some((root) => root.id === id))
    if (missingIds.length > 0) {
      throw new Error(
        `Project '${issueProject!.key}' references missing workspace root(s): ${missingIds.join(", ")}`
      )
    }
    const boundMounted = boundRootIds
      .map((id) => mounted.find((root) => root.id === id))
      .filter((root): root is WorkspaceRoot => Boolean(root))
    if (boundMounted.length === 1) return boundMounted[0]!
    if (boundGithubRepos.length > 0) {
      const wanted = new Set(boundGithubRepos.map((repo) => repo.toLowerCase()))
      const matched: WorkspaceRoot[] = []
      for (const root of boundMounted) {
        const fullName = await resolveRepo(root.path.trim())
        if (fullName && wanted.has(fullName.toLowerCase())) matched.push(root)
      }
      if (matched.length === 1) return matched[0]!
    }
    throw new Error(
      `Project '${issueProject!.key}' binds multiple workspace roots; specify workspaceRootId`
    )
  }

  if (boundGithubRepos.length > 0) {
    const wanted = new Set(boundGithubRepos.map((repo) => repo.toLowerCase()))
    const matched: WorkspaceRoot[] = []
    let resolvedAnyRepo = false
    for (const root of mounted) {
      const fullName = await resolveRepo(root.path.trim())
      if (!fullName) continue
      resolvedAnyRepo = true
      if (wanted.has(fullName.toLowerCase())) matched.push(root)
    }
    if (matched.length === 1) return matched[0]!
    if (matched.length > 1) {
      throw new Error(
        `Multiple workspace roots match Project '${issueProject!.key}' repositories; specify workspaceRootId`
      )
    }
    if (!resolvedAnyRepo) {
      throw new Error(
        `Could not verify GitHub repository binding '${boundGithubRepos.join(", ")}' for Project '${issueProject!.key}' against mounted workspace roots`
      )
    }
    throw new Error(
      `Project '${issueProject!.key}' is bound to GitHub repository '${boundGithubRepos.join(", ")}', which does not match any mounted workspace root`
    )
  }

  const { primaryRootOf } = await import("@/lib/workspace/roots")
  const primary = primaryRootOf({ roots: [...mounted] })
  if (!primary?.path?.trim()) throw new Error(`Workspace ${workspaceId} has no root directory`)
  return primary
}

export function createExecutionRootsAPI(pluginId: string): PluginExecutionRootsAPI {
  const api: PluginExecutionRootsAPI = {
    create: async (input) => {
      const key = requireText(input?.key, "key", KEY_MAX)
      const title = requireText(input?.title, "title", TITLE_MAX)
      const profile = input.completionObligation
        ? requireText(input.completionObligation.profile, "completionObligation.profile", KEY_MAX)
        : undefined
      const projectId =
        input.projectId === undefined
          ? undefined
          : requireText(input.projectId, "projectId", KEY_MAX)
      const parentRunId = pluginExecutionContext(pluginId)?.executionRunId
      const { acceptDelegation } = await import("@/lib/execution/delegation")
      const accepted = await acceptDelegation({
        delegationId: `${pluginRootSourcePrefix(pluginId)}${key}`,
        title,
        ...(projectId ? { projectId } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(profile ? { completionObligation: { profile } } : {}),
      })
      const run = await requireOwnedExecutionRoot(pluginId, accepted.runId)
      return { root: rootView(run, pluginId), created: accepted.created }
    },
    get: async (rootId) => {
      const run = await getOwnedExecutionRoot(pluginId, rootId)
      return run ? rootView(run, pluginId) : null
    },
    list: async (options = {}) => {
      const { listExecutionRunsBySourcePrefix } = await import("@/lib/db/execution-runs")
      const runs = await listExecutionRunsBySourcePrefix(
        "delegation",
        pluginRootSourcePrefix(pluginId)
      )
      return runs
        .filter((run) => !options.activeOnly || !isTerminalRunStatus(run.status))
        .sort((left, right) => right.startedAt - left.startedAt)
        .map((run) => rootView(run, pluginId))
    },
    closeObligation: async (input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      if (!Number.isInteger(input.expectedRevision)) {
        throw new Error("expectedRevision must be the root's revision")
      }
      const receipt = {
        kind: requireText(input.receipt?.kind, "receipt.kind", KEY_MAX),
        ref: requireText(input.receipt?.ref, "receipt.ref", KEY_MAX),
      }
      const expectedHeadSha =
        input.expectedHeadSha === undefined
          ? undefined
          : requireText(input.expectedHeadSha, "expectedHeadSha", KEY_MAX)
      const explicitChangesetId =
        input.changesetId === undefined
          ? undefined
          : requireText(input.changesetId, "changesetId", KEY_MAX)

      // Host-verified head binding on obligation close (P1-01 / B01): an old
      // acceptance decision or stale head must never discharge the root.
      if (receipt.kind === "delivery-acceptance") {
        const { listDeliveryDecisions } = await import("@/lib/execution/delivery-decision")
        const { standingAcceptance } = await import("@/lib/execution/acceptance-scope")
        const row = await standingAcceptance(await listDeliveryDecisions(root.id), {
          decisionId: receipt.ref,
        })
        const decision = row?.deliveryDecision
        if (!decision) return { outcome: "receipt-stale", reason: "invalid-decision" }
        if (expectedHeadSha !== undefined && decision.subjectRevision !== expectedHeadSha) {
          return { outcome: "receipt-stale", reason: "head-mismatch" }
        }
        if (decision.subject.kind === CHANGESET_DECISION_SUBJECT) {
          const { loadPort } = await import("@/lib/modules/ports")
          const verifier = await loadPort("changeset-acceptance")
          if (
            !verifier ||
            !(await verifier.matchesRevision({
              changesetId: decision.subject.id,
              rootId: root.id,
              expectedRevision: expectedHeadSha ?? decision.subjectRevision,
            }))
          ) {
            return { outcome: "receipt-stale", reason: "head-changed" }
          }
        }
      } else if (receipt.kind === "pull-request-merge") {
        // Always verify merge state and receipt identity (even when
        // expectedHeadSha is omitted) so an unmerged or forged receipt cannot
        // discharge a merged-profile obligation (R2-H3).
        const slash = receipt.ref.indexOf("/")
        const parsedChangesetId = slash > 0 ? receipt.ref.slice(0, slash).trim() : ""
        const receiptId = slash > 0 ? receipt.ref.slice(slash + 1).trim() : ""
        const changesetId = explicitChangesetId ?? parsedChangesetId
        if (
          !changesetId ||
          !receiptId ||
          (explicitChangesetId && parsedChangesetId && explicitChangesetId !== parsedChangesetId)
        ) {
          return { outcome: "receipt-stale", reason: "invalid-merge-receipt" }
        }
        const { loadPort } = await import("@/lib/modules/ports")
        const verifier = await loadPort("changeset-acceptance")
        if (!verifier) {
          return { outcome: "receipt-stale", reason: "verifier-unavailable" }
        }
        const verified = verifier.matchesMergedReceipt
          ? await verifier.matchesMergedReceipt({
              changesetId,
              rootId: root.id,
              receiptId,
              ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
            })
          : expectedHeadSha !== undefined
            ? await verifier.matchesRevision({
                changesetId,
                rootId: root.id,
                expectedRevision: expectedHeadSha,
              })
            : false
        if (!verified) {
          return { outcome: "receipt-stale", reason: "not-merged" }
        }
      }

      const { closeCompletionObligation } = await import("@/lib/execution/delegation-bridge")
      const result = await closeCompletionObligation({
        runId: root.id,
        receipt,
        expectedRevision: input.expectedRevision,
      })
      switch (result.outcome) {
        case "closed":
          return { outcome: "closed", settled: result.settled }
        case "already-closed":
          return {
            outcome: "already-closed",
            receipt: { kind: result.receipt.kind, ref: result.receipt.ref },
          }
        case "stale":
          return { outcome: "stale", currentRevision: result.currentRevision }
        case "no-obligation":
        case "settled":
          return { outcome: result.outcome }
        case "not-found":
          // Ownership was proven above; the row cannot have changed kind since.
          throw new Error(`Execution root ${root.id} is gone`)
      }
    },
    stop: async (rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const { stopRunTree } = await import("@/lib/execution/run-control")
      const result = await stopRunTree(root.id, {
        actor: { displayName: `plugin:${pluginId}` },
        idempotencyKey: `plugin-stop:${pluginId}:${root.id}`,
      })
      const reason =
        result.reason === "terminal" || result.reason === "source_rejected"
          ? result.reason
          : result.reason
            ? ("unsupported" as const)
            : undefined
      return {
        stopped: result.stopped,
        ...(reason ? { reason } : {}),
        descendantsStopped: result.descendantsStopped,
      }
    },
    acquireWorkspace: async (input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      if (isTerminalRunStatus(root.status)) {
        throw new Error(`Execution root ${root.id} has ended; it takes no workspace`)
      }
      const branch = assertRootBranchName(input.branch)
      const projectId = requireText(input.projectId, "projectId", KEY_MAX)
      const workspaceRootId =
        input.workspaceRootId === undefined
          ? undefined
          : requireText(input.workspaceRootId, "workspaceRootId", KEY_MAX)
      const issueProjectId =
        input.issueProjectId === undefined
          ? undefined
          : requireText(input.issueProjectId, "issueProjectId", KEY_MAX)
      if (root.projectId && root.projectId !== projectId) {
        throw new Error(`Execution root ${root.id} belongs to another Workspace`)
      }
      const existing = await rootWorkspaceBundle(root.id)
      const [
        { getDb },
        { bundleProvisioningForPath },
        { acquireWorkspaceBundle, getManagedWorkspace },
      ] = await Promise.all([
        import("@/lib/db/schema"),
        import("@/lib/task-workspace/workspace-provisioning"),
        import("@/lib/task-workspace/client"),
      ])
      const project = await getDb().projects.get(projectId)
      if (!project) throw new Error(`Workspace ${projectId} was not found`)
      let issueProject: IssueProject | undefined
      if (issueProjectId !== undefined) {
        issueProject = await getDb().issueProjects.get(issueProjectId)
        if (!issueProject) throw new Error(`Project ${issueProjectId} was not found`)
        if (issueProject.projectId !== projectId) {
          throw new Error(`Project '${issueProject.key}' belongs to another Workspace`)
        }
      }
      if (existing) {
        const primaryLease = existing.leases.find((lease) => lease.role === "primary")
        if (!primaryLease) {
          throw new Error(`Workspace bundle ${existing.bundleId} has no primary root`)
        }
        const record =
          existing.state === "active"
            ? await getManagedWorkspace(primaryLease.workspaceId)
            : await getManagedWorkspace(primaryLease.workspaceId).catch(() => null)
        const view = await workspaceView(existing, { record })
        if (view.branch && view.branch !== branch) {
          throw new Error(`Execution root ${root.id} already works on branch '${view.branch}'`)
        }
        const recordSourceRoot =
          record && "sourceRoot" in record && typeof record.sourceRoot === "string"
            ? normalizeRootPath(record.sourceRoot)
            : undefined
        if (workspaceRootId !== undefined || issueProject !== undefined) {
          const target = await resolveExecutionSourceRoot({
            workspaceId: projectId,
            roots: project.roots ?? [],
            ...(workspaceRootId !== undefined ? { workspaceRootId } : {}),
            ...(issueProject ? { issueProject } : {}),
          })
          const normalizedTarget = normalizeRootPath(target.path)
          if (recordSourceRoot && recordSourceRoot !== normalizedTarget) {
            throw new Error(
              `Execution root ${root.id} already works in '${recordSourceRoot}', not '${normalizedTarget}'`
            )
          }
          if (recordSourceRoot || existing.state === "active") {
            return { ...view, sourceRootId: target.id }
          }
          return view
        }
        const matchedExistingRoot = recordSourceRoot
          ? (project.roots ?? []).find((r) => normalizeRootPath(r.path) === recordSourceRoot)
          : undefined
        return matchedExistingRoot ? { ...view, sourceRootId: matchedExistingRoot.id } : view
      }
      const resolvedRoot = await resolveExecutionSourceRoot({
        workspaceId: projectId,
        roots: project.roots ?? [],
        ...(workspaceRootId !== undefined ? { workspaceRootId } : {}),
        ...(issueProject ? { issueProject } : {}),
      })
      const sourceRoot = resolvedRoot.path.trim()
      const base = input.base ?? { kind: "workingState" as const }
      if (base.kind === "gitRef") requireText(base.gitRef, "base.gitRef", BRANCH_MAX)
      // Whatever the Workspace provisions its worktrees with applies here
      // for the same reason and by the same consent (as a scheduled run).
      const provisioning = await bundleProvisioningForPath(sourceRoot).catch(() => ({}))
      const bundle = await acquireWorkspaceBundle({
        ownerType: "user",
        ownerRef: root.id,
        projectId,
        environmentKind: "managed",
        base,
        roots: [{ logicalRootId: PRIMARY_ROOT_ID, role: "primary", sourceRoot }],
        requestedName: branch,
        ...provisioning,
      })
      return workspaceView(bundle, { sourceRootId: resolvedRoot.id })
    },
    releaseWorkspace: async (rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const bundle = await rootWorkspaceBundle(root.id)
      if (!bundle) return false
      const { flattenTree, readRunSubtree } = await import("@/lib/execution/run-tree")
      // A stop reaches descendants best-effort, so one may still be writing
      // here after its root ended. The caller retries once it has stopped.
      const tree = await readRunSubtree(root.id)
      const live = flattenTree(tree?.children ?? []).filter(
        (node) => !isTerminalRunStatus(node.item.status)
      )
      if (live.length > 0) {
        throw new Error(
          `Execution root ${root.id} still has ${live.length} live run(s) in its workspace`
        )
      }
      const { archiveManagedWorkspace } = await import("@/lib/task-workspace/client")
      for (const lease of bundle.leases) await archiveManagedWorkspace(lease.workspaceId)
      return true
    },
  }

  return createGuardedAPI(pluginId, api, {
    create: "agent:control",
    get: "agent:control",
    list: "agent:control",
    closeObligation: "agent:control",
    stop: "agent:control",
    acquireWorkspace: "agent:control",
    releaseWorkspace: "agent:control",
  })
}
