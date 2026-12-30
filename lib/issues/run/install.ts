/**
 * Boot wiring for the run bridge — the part the `wiring-auditor` exists for.
 *
 * `installIssueRunBridge()` registers the three adapters and starts the
 * watchers that turn engine-side state changes into `poll` calls:
 *   - a Dexie `liveQuery` over the AgentTask rows, integration jobs and Squad
 *     run records the active runs point at (fires on any status/revision
 *     change),
 *   - a subscription on the AgentTeam store (tasks / team status),
 *   - the issues a person accepted while a pull request or sub-issue was open,
 *     completed when nothing is left (`lib/issues/verdict.ts`). Only the Host
 *     does that: a paired device may not have every sub-issue yet,
 *   - a slow safety interval and one reconcile at boot (the reload-recovery
 *     path — the adapters' in-flight promises are gone after a reload, the
 *     engine rows are not), preceded once by `repairStrandedIssues`.
 *
 * Idempotent: a second call returns the same disposer. Called from
 * `bootIssueTracker` (`components/providers/initializers/issue-tracker-initializer.tsx`).
 */

import Dexie from "dexie"
import { getDb } from "@/lib/db/schema"
import { listIssueRuns } from "@/lib/db/issue-runs"
import { refreshAcceptedPullRequests } from "@/lib/issues/accepted-pull-requests"
import { isHostCopy } from "@/lib/execution/dispatch-transport"
import { adoptTaskVerdict, completeAcceptedIssues, listAcceptedIssues } from "@/lib/issues/verdict"
import { createAgentTaskRunAdapter } from "./agent-task-adapter"
import { createAgentTeamRunAdapter, ensureAgentTeamStoreLoaded } from "./agent-team-adapter"
import { createGithubLoopRunAdapter } from "./github-loop-adapter"
import {
  getIssueRunRegistry,
  reconcileIssueRuns,
  repairStrandedIssues,
  type IssueRunRegistry,
} from "./registry"

export const ISSUE_RUN_RECONCILE_INTERVAL_MS = 60_000
const RECONCILE_DEBOUNCE_MS = 200

export interface InstallIssueRunBridgeOptions {
  registry?: IssueRunRegistry
  /** Test injection: skip the store subscription (no zustand store in the harness). */
  subscribeTeamStore?: boolean
  intervalMs?: number
  onError?: (error: unknown) => void
}

let installed: { dispose: () => void } | null = null

/**
 * A change signature over the engine rows the active runs point at. `liveQuery`
 * tracks every table range this reads, so any write to those rows (or to
 * `issueRuns`) re-emits — that is the whole trick.
 */
export async function engineChangeSignature(): Promise<string> {
  const runs = await listIssueRuns({ activeOnly: true })
  const db = getDb()
  // A claim still waiting for its engine points at nothing yet.
  const bound = runs.filter((run) => run.targetId !== "")
  const taskIds = bound.filter((run) => run.kind === "agent-task").map((run) => run.targetId)
  const jobIds = bound.filter((run) => run.kind === "github-loop").map((run) => run.targetId)
  const squadRunIds = bound.flatMap((run) =>
    run.kind === "agent-team" && run.targetRef?.squadRunId ? [run.targetRef.squadRunId] : []
  )
  const [tasks, jobs, squadRuns] = await Promise.all([
    taskIds.length ? db.agentTasks.where("id").anyOf(taskIds).toArray() : Promise.resolve([]),
    jobIds.length
      ? db.integrationActionJobs.where("id").anyOf(jobIds).toArray()
      : Promise.resolve([]),
    squadRunIds.length
      ? db.agentTeamRuns.where("id").anyOf(squadRunIds).toArray()
      : Promise.resolve([]),
  ])
  // An attempt of a task in a run tree links its child run without touching
  // the task, so the bridge watches those attempts too (ADR-0264 §5).
  const attemptIds = tasks.flatMap((task) =>
    task.parentRunId && task.activeAttemptId ? [task.activeAttemptId] : []
  )
  const attempts = attemptIds.length ? await db.agentTaskAttempts.bulkGet(attemptIds) : []
  // An accepted issue completes when its pull request merges or its last
  // sub-issue finishes (ADR-0288 §6).
  const accepted = await listAcceptedIssues()
  const children = accepted.length
    ? await db.issues
        .where("parentId")
        .anyOf(accepted.map((issue) => issue.id))
        .toArray()
    : []
  return [
    `runs:${runs.length}:${bound.length}`,
    ...tasks.map((task) => `task:${task.id}:${task.status}:${task.revision}`),
    ...attempts.flatMap((attempt) =>
      attempt ? [`attempt:${attempt.id}:${attempt.executionRunId ?? ""}`] : []
    ),
    ...jobs.map((job) => `job:${job.id}:${job.status}`),
    ...squadRuns.map((record) => `squad:${record.id}:${record.status}`),
    ...accepted.map((issue) => `accepted:${issue.id}:${issue.updatedAt}`),
    ...children.map((issue) => `child:${issue.id}:${issue.statusCategory}`),
  ].join("|")
}

export function installIssueRunBridge(options: InstallIssueRunBridgeOptions = {}): () => void {
  if (installed) return installed.dispose
  const registry = options.registry ?? getIssueRunRegistry()
  const onError = options.onError ?? (() => {})

  registry.register(createAgentTaskRunAdapter())
  registry.register(createAgentTeamRunAdapter())
  registry.register(createGithubLoopRunAdapter())

  let disposed = false
  let debounce: ReturnType<typeof setTimeout> | null = null
  let running: Promise<void> | null = null
  let rerun = false

  const runReconcile = (): Promise<void> => {
    if (running) {
      rerun = true
      return running
    }
    running = reconcileIssueRuns(registry)
      .then(async (result) => {
        // A poll that threw leaves its run active for the next pass (and,
        // once the failures outlast the window, settled failed); either way
        // the failure is reported rather than dropped.
        for (const { error } of result.errored) onError(error)
        if (isHostCopy()) return
        for (const runId of result.settled) await adoptTaskVerdict(runId)
        await completeAcceptedIssues()
      })
      .catch(onError)
      .finally(() => {
        running = null
        if (rerun && !disposed) {
          rerun = false
          void runReconcile()
        }
      })
    return running
  }

  const scheduleReconcile = () => {
    if (disposed) return
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      void runReconcile()
    }, RECONCILE_DEBOUNCE_MS)
  }

  // Engine tables (Dexie).
  let unsubscribeLive: (() => void) | null = null
  try {
    // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
    // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
    // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
    let lastSignature: string | undefined
    const subscription = Dexie.liveQuery(engineChangeSignature).subscribe({
      // Every write in range re-emits, reconcile's own included: retrying an
      // unconfirmed stop writes the rows it reads, so an unchanged signature
      // must not start another pass. Those retries wait for the interval.
      next: (signature) => {
        if (signature === lastSignature) return
        lastSignature = signature
        scheduleReconcile()
      },
      error: onError,
    })
    unsubscribeLive = () => subscription.unsubscribe()
  } catch (error) {
    onError(error)
  }

  // AgentTeam store (zustand, not Dexie).
  let unsubscribeStore: (() => void) | null = null
  if (options.subscribeTeamStore !== false) {
    void ensureAgentTeamStoreLoaded()
      .then((store) => {
        if (disposed) return
        unsubscribeStore = store.subscribe((state, previous) => {
          if (state.tasks !== previous.tasks || state.teams !== previous.teams) scheduleReconcile()
        })
      })
      .catch(onError)
  }

  const interval = setInterval(() => {
    void runReconcile()
    // A merge it reads changes the issue, which the watcher above picks up.
    if (!isHostCopy()) void refreshAcceptedPullRequests().catch(onError)
  }, options.intervalMs ?? ISSUE_RUN_RECONCILE_INTERVAL_MS)
  // Reload recovery: finish settles a crash interrupted, then settle whatever
  // finished while we were away.
  void repairStrandedIssues()
    .catch(onError)
    .then(() => runReconcile())

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (debounce) clearTimeout(debounce)
    clearInterval(interval)
    unsubscribeLive?.()
    unsubscribeStore?.()
    installed = null
  }
  installed = { dispose }
  return dispose
}

/** Test-only. */
export function __resetIssueRunBridgeForTesting(): void {
  installed?.dispose()
  installed = null
}
