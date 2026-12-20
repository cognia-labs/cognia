import { taskWorkspaceHostTransport } from "./origin"
import { resolvePullRequestWorkspaceBase } from "./pull-request-base"
import { EXECUTOR_STOP_WAIT_MS } from "./run-lease"
import type { Transport } from "@/lib/tauri/transport-types"
import type { SessionWorkspaceBaseSpec } from "@cognia/plugin-contract/types/execution-context"
import type {
  ResourceChange,
  TaskRun,
  WorkspaceBundle,
  WorkspaceBundleTurnLease,
  WorkspaceBundleTurnOutcome,
} from "./types"

async function waitForExecutorStopProof(executorStop: Promise<void>): Promise<boolean> {
  const proof = executorStop.then(
    () => true,
    () => false
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const stopped = await Promise.race([
    proof,
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), EXECUTOR_STOP_WAIT_MS)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  return stopped
}

/** Host-owned external runs have no renderer lease; the execution Host owns it. */
export async function openHostTaskWorkspaceTurn(
  input: {
    runId: string
    chatSessionId: string
    agentId: string
    workingDirectory: string
    agentKind?: string
    observeInPlace?: boolean
    /** Require stop proof before marking a cancelled/timed-out run reversible. */
    executorStopRequired?: boolean
    /** Requested Git baseline for managed turns; defaults to `workingState`. */
    base?: SessionWorkspaceBaseSpec
    projectId?: string
    environmentKind?: "managed" | "permanent"
    worktreeName?: string
  },
  target: Pick<Transport, "call"> = taskWorkspaceHostTransport()
) {
  if (input.observeInPlace) {
    const run = await target.call<TaskRun>("task_workspace_begin", {
      input: {
        taskId: `remote:${input.chatSessionId}`,
        sessionId: input.chatSessionId,
        runId: input.runId,
        executionRunId: input.runId,
        turnId: input.runId,
        workspaceKey: `local:${input.chatSessionId}`,
        workspaceRoot: input.workingDirectory,
        agentId: input.agentId,
        agentKind: input.agentKind ?? "external",
        surface: "chat",
        observeInPlace: true,
        base: { kind: "workingState" },
      },
    })
    if (run.isolationKind !== "observed") {
      await target.call("task_workspace_settle", { runId: run.runId, finalState: "cancelled" })
      throw new Error("Host cannot capture Local workspace turns in place")
    }
    let completion: Promise<ResourceChange[]> | undefined
    return {
      workingDirectory: run.executionRoot,
      bundleTurnId: undefined,
      runs: [
        {
          taskId: run.taskId,
          runId: run.runId,
          workspaceRoot: run.executionRoot,
          executionRoot: run.executionRoot,
          origin: { kind: "local" as const },
        },
      ],
      settle(state: "ready" | "failed" | "cancelled", executorStop?: Promise<void>) {
        completion ??= executorStop
          ? waitForExecutorStopProof(executorStop).then((stopped) => {
              const settlePromise = target.call<ResourceChange[]>("task_workspace_settle", {
                runId: run.runId,
                finalState: state,
                executorStopUnproven: !stopped,
              })
              if (!stopped) {
                // R2A-3 / R2B-4: wait for the initial unproven settle RPC to
                // finish before sending the late stop confirmation so the two
                // RPCs never race on the Host.
                void executorStop.then(
                  async () => {
                    await settlePromise.catch(() => undefined)
                    await target
                      .call("task_workspace_settle", {
                        runId: run.runId,
                        finalState: state,
                        executorStopUnproven: false,
                      })
                      .catch(() => undefined)
                  },
                  () => undefined
                )
              }
              return settlePromise
            })
          : target.call<ResourceChange[]>("task_workspace_settle", {
              runId: run.runId,
              finalState: state,
            })
        return completion
      },
      abort() {
        completion ??= target.call<ResourceChange[]>("task_workspace_settle", {
          runId: run.runId,
          finalState: "cancelled",
        })
        return completion
      },
    }
  }
  const requestedBase: SessionWorkspaceBaseSpec = input.base ?? { kind: "workingState" }
  const resolvedBase =
    requestedBase.kind === "pullRequest"
      ? await resolvePullRequestWorkspaceBase(input.workingDirectory, requestedBase)
      : requestedBase
  const bundle = await target.call<WorkspaceBundle>("task_workspace_bundle_acquire", {
    input: {
      ownerType: "session",
      ownerRef: input.chatSessionId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      environmentKind: input.environmentKind ?? "managed",
      base: resolvedBase,
      ...(input.worktreeName ? { requestedName: input.worktreeName } : {}),
      roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: input.workingDirectory }],
    },
  })
  const lease = await target.call<WorkspaceBundleTurnLease>("task_workspace_bundle_turn_begin", {
    bundleId: bundle.bundleId,
    ...(input.executorStopRequired ? { executorStopRequired: true } : {}),
    request: {
      primaryLogicalRootId: "primary",
      run: {
        taskId: `remote:${input.chatSessionId}`,
        sessionId: input.chatSessionId,
        runId: input.runId,
        executionRunId: input.runId,
        turnId: input.runId,
        agentId: input.agentId,
        agentKind: input.agentKind ?? "external",
        workspaceRoot: input.workingDirectory,
        surface: "chat",
      },
    },
  })
  if (!lease.primaryAlias || lease.runs.length === 0) {
    await target.call("task_workspace_bundle_turn_abort", { bundleTurnId: lease.bundleTurnId })
    throw new Error("Host returned no workspace execution root")
  }
  let completion: Promise<ResourceChange[]> | undefined
  return {
    workingDirectory: lease.primaryAlias,
    bundleTurnId: lease.bundleTurnId,
    runs: lease.runs.map(({ run }) => ({
      taskId: run.taskId,
      runId: run.runId,
      workspaceRoot: run.executionRoot,
      executionRoot: run.executionRoot,
      origin: { kind: "local" as const },
    })),
    settle(state: "ready" | "failed" | "cancelled", executorStop?: Promise<void>) {
      completion ??= executorStop
        ? waitForExecutorStopProof(executorStop)
            .then((stopped) => {
              const settlePromise = target.call<WorkspaceBundleTurnOutcome>(
                "task_workspace_bundle_turn_settle",
                {
                  bundleTurnId: lease.bundleTurnId,
                  finalState: state,
                  executorStopUnproven: !stopped,
                }
              )
              if (!stopped) {
                // R2-P1 #3 + R2A-3 / R2B-4: chain late stop confirmation strictly
                // after the unproven settle finishes so they never race.
                void executorStop.then(
                  async () => {
                    await settlePromise.catch(() => undefined)
                    await target
                      .call("task_workspace_bundle_turn_settle", {
                        bundleTurnId: lease.bundleTurnId,
                        finalState: state,
                        executorStopUnproven: false,
                      })
                      .catch(() => undefined)
                  },
                  () => undefined
                )
              }
              return settlePromise
            })
            .then((outcome) => outcome.resources)
        : target
            .call<WorkspaceBundleTurnOutcome>("task_workspace_bundle_turn_settle", {
              bundleTurnId: lease.bundleTurnId,
              finalState: state,
              ...(input.executorStopRequired ? { executorStopUnproven: false } : {}),
            })
            .then((outcome) => outcome.resources)
      return completion
    },
    abort() {
      completion ??= target
        .call<WorkspaceBundleTurnOutcome>("task_workspace_bundle_turn_abort", {
          bundleTurnId: lease.bundleTurnId,
        })
        .then((outcome) => outcome?.resources ?? [])
      return completion
    },
  }
}
