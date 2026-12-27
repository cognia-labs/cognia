/**
 * Answers the workspace commands a Squad run needs, for tasks that only read.
 *
 * On a real Host the native Workspace Registry gives every dispatch a checkout
 * of its own. The benchmark has no native Host, and its tasks change no file,
 * so each dispatch is given the task's own directory instead. No tokens depend
 * on it: the members see the same files at the same place in every group.
 */
import type { Transport } from "@/lib/tauri/transport-types"
import type {
  AcquireWorkspaceBundle,
  BeginWorkspaceBundleTurn,
  TaskRun,
  WorkspaceBundle,
  WorkspaceBundleTurnLease,
  WorkspaceBundleTurnOutcome,
} from "@/lib/task-workspace/types"

type Args = Record<string, unknown> | undefined

export class ReadOnlyWorkspaces {
  private readonly bundles = new Map<string, WorkspaceBundle>()
  private readonly turns = new Map<string, WorkspaceBundleTurnLease>()

  /** The answer to a workspace command, or `undefined` for any other command. */
  answer(name: string, args: Args): unknown {
    if (!name.startsWith("task_workspace_")) return undefined
    switch (name) {
      case "task_workspace_bundle_acquire":
        return this.acquire(args!.input as AcquireWorkspaceBundle)
      case "task_workspace_bundle_get":
        return this.bundles.get(args!.bundleId as string) ?? null
      case "task_workspace_bundle_list":
        return [...this.bundles.values()]
      case "task_workspace_bundle_turn_begin":
        return this.begin(args!.bundleId as string, args!.request as BeginWorkspaceBundleTurn)
      case "task_workspace_bundle_turn_get":
        return this.turns.get(args!.bundleTurnId as string) ?? null
      case "task_workspace_bundle_turn_settle":
        return this.end(args!.bundleTurnId as string, args!.finalState as TaskRun["state"])
      case "task_workspace_bundle_turn_abort":
        return this.end(args!.bundleTurnId as string, "cancelled")
      // Asked before every search: no workspace here holds a port.
      case "task_workspace_port_lease_resolve_ensure":
        return null
      default:
        throw new Error(`The benchmark has no answer for ${name}`)
    }
  }

  private acquire(input: AcquireWorkspaceBundle): WorkspaceBundle {
    const bundleId = crypto.randomUUID()
    const now = Date.now()
    const bundle: WorkspaceBundle = {
      bundleId,
      environmentKind: input.environmentKind,
      ownerType: input.ownerType,
      ownerRef: input.ownerRef,
      state: "active",
      leases: input.roots.map((root) => ({
        bundleId,
        workspaceId: `${bundleId}:${root.logicalRootId}`,
        logicalRootId: root.logicalRootId,
        role: root.role,
        aliasPath: root.sourceRoot,
      })),
      lastUsedAt: now,
      pinned: false,
      createdAt: now,
      layoutVersion: 2,
      flatLayout: null,
    }
    this.bundles.set(bundleId, bundle)
    return bundle
  }

  private begin(
    bundleId: string,
    { primaryLogicalRootId, run }: BeginWorkspaceBundleTurn
  ): WorkspaceBundleTurnLease {
    const bundle = this.bundles.get(bundleId)
    if (!bundle) throw new Error(`No bundle ${bundleId}`)
    const now = Date.now()
    const turn: WorkspaceBundleTurnLease = {
      bundleTurnId: crypto.randomUUID(),
      bundleId,
      primaryLogicalRootId,
      primaryAlias: bundle.leases.find((lease) => lease.logicalRootId === primaryLogicalRootId)!
        .aliasPath,
      additionalAliases: bundle.leases
        .filter((lease) => lease.logicalRootId !== primaryLogicalRootId)
        .map((lease) => lease.aliasPath),
      runs: bundle.leases.map((lease) => ({
        workspaceId: lease.workspaceId,
        logicalRootIds: [lease.logicalRootId],
        run: {
          runId:
            lease.logicalRootId === primaryLogicalRootId
              ? run.runId
              : `${run.runId}:${lease.logicalRootId}`,
          taskId: run.taskId,
          parentRunId: null,
          agentId: run.agentId,
          agentKind: run.agentKind,
          executionRoot: lease.aliasPath,
          isolationKind: "observed",
          isolationRef: null,
          workspaceId: lease.workspaceId,
          base: run.base ?? { kind: "workingState" },
          workspaceKey: run.workspaceKey ?? null,
          executionRunId: run.executionRunId ?? null,
          traceId: run.traceId ?? null,
          turnId: run.turnId ?? null,
          attemptId: run.attemptId ?? null,
          providerAttemptId: null,
          surface: run.surface ?? null,
          trackingPolicy: { generatedOutputRoots: [], autoDetect: false },
          baselineRevision: 0,
          state: "running",
          createdAt: now,
          settledAt: null,
        },
      })),
      state: "running",
      createdAt: now,
      settledAt: null,
    }
    this.turns.set(turn.bundleTurnId, turn)
    return turn
  }

  private end(bundleTurnId: string, state: TaskRun["state"]): WorkspaceBundleTurnOutcome {
    const turn = this.turns.get(bundleTurnId)
    if (!turn) throw new Error(`No turn ${bundleTurnId}`)
    turn.state = state
    turn.settledAt ??= Date.now()
    return {
      bundleTurnId,
      bundleId: turn.bundleId,
      state,
      runs: turn.runs.map(({ workspaceId, logicalRootIds, run }) => ({
        workspaceId,
        logicalRootIds,
        runId: run.runId,
        state,
        resources: [],
      })),
      resources: [],
      settledAt: turn.settledAt,
    }
  }
}

/** `inner`, with the workspace commands answered here. */
export function withReadOnlyWorkspaces(inner: Transport): Transport {
  const workspaces = new ReadOnlyWorkspaces()
  return {
    call: async <T = unknown>(name: string, args?: Record<string, unknown>): Promise<T> => {
      const answer = workspaces.answer(name, args)
      return answer === undefined ? inner.call<T>(name, args) : (answer as T)
    },
    subscribe: (event, handler) => inner.subscribe(event, handler),
  }
}
