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

import type { ExecutionRun } from "@/types/execution/run"
import { isTerminalRunStatus } from "@/types/execution/run"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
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
async function workspaceView(bundle: WorkspaceBundle): Promise<PluginExecutionRootWorkspace> {
  const primary = bundle.leases.find((lease) => lease.role === "primary")
  if (!primary) throw new Error(`Workspace bundle ${bundle.bundleId} has no primary root`)
  const { getManagedWorkspace } = await import("@/lib/task-workspace/client")
  const record = bundle.state === "active" ? await getManagedWorkspace(primary.workspaceId) : null
  return {
    bundleId: bundle.bundleId,
    workspaceId: primary.workspaceId,
    branch: record?.branch ?? null,
    state: bundle.state,
  }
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
      if (root.projectId && root.projectId !== projectId) {
        throw new Error(`Execution root ${root.id} belongs to another Workspace`)
      }
      const existing = await rootWorkspaceBundle(root.id)
      if (existing) {
        const view = await workspaceView(existing)
        if (view.branch && view.branch !== branch) {
          throw new Error(`Execution root ${root.id} already works on branch '${view.branch}'`)
        }
        return view
      }
      const [
        { getDb },
        { primaryRootOf },
        { bundleProvisioningForPath },
        { acquireWorkspaceBundle },
      ] = await Promise.all([
        import("@/lib/db/schema"),
        import("@/lib/workspace/roots"),
        import("@/lib/task-workspace/workspace-provisioning"),
        import("@/lib/task-workspace/client"),
      ])
      const project = await getDb().projects.get(projectId)
      if (!project) throw new Error(`Workspace ${projectId} was not found`)
      const sourceRoot = primaryRootOf(project)?.path?.trim()
      if (!sourceRoot) throw new Error(`Workspace ${projectId} has no root directory`)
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
      return workspaceView(bundle)
    },
    releaseWorkspace: async (rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const bundle = await rootWorkspaceBundle(root.id)
      if (!bundle) return false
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
