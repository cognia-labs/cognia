import type { ChatSession } from "@cognia/agent-config-types"
import type { OctokitLike } from "@/lib/github/pr-observe/types"
import { GITHUB_DOT_COM, type GithubHost } from "@/lib/github/host"
import { fetchPrObservation } from "@/lib/github/pr-observe/fetch"
import { bindingRef, type PrWatchTarget } from "@/lib/squads/pr-feedback/binding"
import {
  createRealPrFeedbackTimers,
  PrFeedbackController,
  type PrFeedbackDeps,
  type PrObservationRecord,
} from "@/lib/squads/pr-feedback/observer"
import type { PrNudge } from "@/lib/squads/pr-feedback/reactions"
import {
  createResolveOctokit,
  createResolveTeamRepo,
  type ResolvedTeamRepo,
} from "@/lib/github/repository-access"
import {
  getSessionPrObservation,
  listSessionPrObservations,
  recordSessionPrObservation,
  setSessionPrFeedback,
  type ThreadPrFeedback,
} from "@/lib/db/session-pr-observations"
import { getSession, updateSession } from "@/lib/db/sessions"
import { resolveCoordinatorConfig } from "./config"
import { getProject } from "./project-access"
import { sendToThread } from "./thread-runtime"

/**
 * PR watch for conversations (ADR-0204, ADR-0268 P2) — the same observer,
 * reaction engine and fetcher the Agent Team PR loop uses, keyed by
 * conversation instead of teammate. A project thread is tracked once it pushed
 * a branch, and the PR it opens is found by that branch; any other
 * conversation once it opened a pull request (`ChatSession.pullRequest`). On CI
 * failure, requested changes or a conflict, a project thread whose project has
 * `autoFixPr` on gets the nudge as its next message; every other conversation
 * holds it as pending feedback, which the conversation shows until the person
 * hands it to the agent or dismisses it.
 */

export interface ThreadPrBinding extends PrWatchTarget {
  sessionId: string
  projectId: string
  /** A project coordinator's thread (ADR-0204), managed by the coordinator host. */
  coordinated: boolean
  /** The repository's GitHub deployment (ADR-0176); github.com when absent. */
  host?: GithubHost
}

/** Octokits are per deployment and repository: `acme/app` may exist on both. */
function clientKey(binding: { repo: string; host?: Pick<GithubHost, "id"> }): string {
  return `${(binding.host ?? GITHUB_DOT_COM).id}:${binding.repo}`
}

export interface PrWatchDeps {
  /** The conversations to watch again after a restart: their PRs are still open. */
  restorable: () => Promise<ChatSession[]>
  resolveRepo: (workingDir: string) => Promise<ResolvedTeamRepo | null>
  resolveOctokit: (repoFullName: string, host?: GithubHost) => Promise<OctokitLike | null>
  fetch: typeof fetchPrObservation
  persist: (record: PrObservationRecord<ThreadPrBinding>) => Promise<void>
  loadSignature: PrFeedbackDeps<ThreadPrBinding>["loadSignature"]
  /** Whether the thread took the nudge; a refused one stays pending (see `PrReactionContext.deliver`). */
  deliver: (binding: ThreadPrBinding, nudge: PrNudge) => Promise<boolean>
  onError: (binding: ThreadPrBinding, error: unknown) => void
  timers: Pick<PrFeedbackDeps, "now" | "setTimer" | "clearTimer">
  pollIntervalMs: number
}

export const THREAD_PR_POLL_INTERVAL_MS = 60_000

/** Whether an observation shows the pull request merged or closed. */
function isTerminal(record: PrObservationRecord<ThreadPrBinding>): boolean {
  return record.observation.pr.merged || record.observation.pr.closed
}

/**
 * Record the observation and mirror the PR reference onto the conversation
 * row. Feedback still waiting for the person is kept across observations, and
 * dropped once the pull request is merged or closed.
 */
export async function persistThreadPr(
  record: PrObservationRecord<ThreadPrBinding>,
  deps: {
    record: typeof recordSessionPrObservation
    getObservation: typeof getSessionPrObservation
    getSession: typeof getSession
    updateSession: (id: string, patch: Partial<ChatSession>) => Promise<unknown>
  } = {
    record: recordSessionPrObservation,
    getObservation: getSessionPrObservation,
    getSession,
    updateSession,
  }
): Promise<void> {
  const { binding, observation } = record
  const prUrl = observation.pr.url || binding.prUrl || ""
  const at = observation.observedAt
  const pending = isTerminal(record)
    ? undefined
    : (await deps.getObservation(binding.sessionId))?.pendingFeedback
  await deps.record({
    id: binding.sessionId,
    sessionId: binding.sessionId,
    projectId: binding.projectId,
    prUrl,
    ...(observation.pr.number ? { prNumber: observation.pr.number } : {}),
    branch: binding.branch,
    repo: binding.repo,
    facts: observation,
    derivedStatus: record.derivedStatus,
    lastNudgeSignature: record.signature,
    ...(pending ? { pendingFeedback: pending } : {}),
    observedAt: at,
    updatedAt: at,
  })
  const thread = await deps.getSession(binding.sessionId)
  if (!thread) return
  const current = thread.pullRequest
  if (
    current?.url === (prUrl || undefined) &&
    current?.number === (observation.pr.number || undefined)
  )
    return
  await deps.updateSession(binding.sessionId, {
    pullRequest: {
      repo: binding.repo,
      branch: binding.branch,
      ...(binding.host && binding.host.id !== GITHUB_DOT_COM.id ? { hostId: binding.host.id } : {}),
      ...(observation.pr.number ? { number: observation.pr.number } : {}),
      ...(prUrl ? { url: prUrl } : {}),
    },
  })
}

/**
 * Deliver a nudge (already PII-gated by the reaction engine). A project
 * thread whose project auto-fixes pull requests gets it as its next message;
 * resolves whether the thread took it, so one it refused (paused project, a
 * send the runtime turned down) stays pending and is offered again later, and
 * after a restart. Every other conversation holds it as pending feedback for
 * the person, replacing any older one.
 */
export async function deliverThreadNudge(
  binding: ThreadPrBinding,
  nudge: PrNudge,
  deps: {
    autoFix: (projectId: string) => boolean
    send: (threadId: string, text: string) => Promise<boolean>
    hold: (sessionId: string, feedback: ThreadPrFeedback) => Promise<void>
    now: () => number
  } = {
    autoFix: (projectId) => resolveCoordinatorConfig(getProject(projectId)).preferences.autoFixPr,
    send: sendToThread,
    hold: setSessionPrFeedback,
    now: Date.now,
  }
): Promise<boolean> {
  if (binding.coordinated && deps.autoFix(binding.projectId)) {
    return deps.send(binding.sessionId, nudge.message)
  }
  await deps.hold(binding.sessionId, {
    key: nudge.key,
    category: nudge.category,
    message: nudge.message,
    at: deps.now(),
  })
  return true
}

/** The conversations whose watched pull request is still open, for a restart. */
export async function restorableThreads(
  deps: {
    list: typeof listSessionPrObservations
    getSession: typeof getSession
  } = { list: listSessionPrObservations, getSession }
): Promise<ChatSession[]> {
  const rows = await deps.list()
  const open = rows.filter(
    (row) => row.derivedStatus !== "merged" && row.derivedStatus !== "closed"
  )
  const threads = await Promise.all(open.map((row) => deps.getSession(row.sessionId)))
  return threads.filter(
    (thread): thread is ChatSession =>
      thread !== undefined && thread.projectRole !== "thread" && thread.pullRequest !== undefined
  )
}

function defaultDeps(): PrWatchDeps {
  return {
    restorable: () => restorableThreads(),
    resolveRepo: createResolveTeamRepo(),
    resolveOctokit: createResolveOctokit(),
    fetch: fetchPrObservation,
    persist: (record) => persistThreadPr(record),
    loadSignature: async (binding) =>
      (await getSessionPrObservation(binding.sessionId))?.lastNudgeSignature,
    deliver: (binding, nudge) => deliverThreadNudge(binding, nudge),
    onError: (binding, error) =>
      console.warn("thread PR watch failed", { sessionId: binding.sessionId, error }),
    timers: createRealPrFeedbackTimers(),
    pollIntervalMs: THREAD_PR_POLL_INTERVAL_MS,
  }
}

/**
 * One watcher per app process. Tracks conversations whose branch is known,
 * keyed by conversation; the octokit for each repository is resolved once and
 * reused. The coordinator host hands it the project threads ({@link sync});
 * other conversations are tracked when they open a pull request and again
 * after a restart ({@link restore}), and dropped once it is merged or closed.
 */
export class ThreadPrWatch {
  private readonly octokits = new Map<string, OctokitLike>()
  private readonly bindings = new Map<string, ThreadPrBinding>()
  private readonly controller: PrFeedbackController<ThreadPrBinding>

  constructor(private readonly deps: PrWatchDeps = defaultDeps()) {
    this.controller = new PrFeedbackController<ThreadPrBinding>({
      identify: (binding) => ({ key: binding.sessionId, recipient: binding.sessionId }),
      ...deps.timers,
      pollIntervalMs: deps.pollIntervalMs,
      fetch: async (binding, prev) => {
        const octokit = this.octokits.get(clientKey(binding))
        if (!octokit) throw new Error(`No GitHub client for ${binding.repo}`)
        return deps.fetch(octokit, binding.repo, bindingRef(binding), prev, deps.timers.now())
      },
      persist: async (record) => {
        await deps.persist(record)
        if (!record.binding.coordinated && isTerminal(record)) {
          queueMicrotask(() => this.untrack(record.binding.sessionId))
        }
      },
      loadSignature: deps.loadSignature,
      deliver: deps.deliver,
      onError: deps.onError,
    })
  }

  /**
   * The binding for a conversation, when it has a branch on a configured
   * GitHub repository: a project thread's own branch, any other
   * conversation's only once it opened a pull request.
   */
  async bindingFor(thread: ChatSession): Promise<ThreadPrBinding | null> {
    const context = thread.executionContext
    const pull = thread.pullRequest
    const coordinated = thread.projectRole === "thread"
    if (!coordinated && !pull) return null
    const branch = pull?.branch ?? context?.branch
    const workingDir = context?.worktreePath ?? context?.projectRoot ?? thread.workingDir
    if (!branch || !workingDir || !thread.projectId) return null
    const repo = await this.deps.resolveRepo(workingDir)
    if (!repo || branch === repo.defaultBranch) return null
    return {
      sessionId: thread.id,
      projectId: thread.projectId,
      coordinated,
      repo: repo.fullName,
      host: repo.host,
      branch,
      ...(pull?.number ? { prNumber: pull.number } : {}),
      ...(pull?.url ? { prUrl: pull.url } : {}),
    }
  }

  /** Start watching a thread's PR. Idempotent; false when it cannot be watched. */
  async track(thread: ChatSession): Promise<boolean> {
    if (this.bindings.has(thread.id)) return true
    const binding = await this.bindingFor(thread)
    if (!binding) return false
    const key = clientKey(binding)
    if (!this.octokits.has(key)) {
      const octokit = await this.deps.resolveOctokit(binding.repo, binding.host)
      if (!octokit) return false
      this.octokits.set(key, octokit)
    }
    this.bindings.set(thread.id, binding)
    this.controller.track(binding)
    return true
  }

  untrack(threadId: string): void {
    const binding = this.bindings.get(threadId)
    if (!binding) return
    this.bindings.delete(threadId)
    this.controller.untrack(binding)
  }

  tracked(): string[] {
    return [...this.bindings.keys()]
  }

  /**
   * Watch exactly the project threads that should be watched and drop the
   * other project threads; conversations outside a project are left alone.
   */
  async sync(threads: readonly ChatSession[]): Promise<void> {
    const wanted = new Map(
      threads
        .filter((thread) => thread.projectThread?.resolvedAt === undefined)
        .map((thread) => [thread.id, thread])
    )
    for (const [id, binding] of this.bindings) {
      if (binding.coordinated && !wanted.has(id)) this.untrack(id)
    }
    for (const thread of wanted.values()) await this.track(thread)
  }

  /** Watch again the conversations whose pull request was open before a restart. */
  async restore(): Promise<void> {
    for (const thread of await this.deps.restorable()) await this.track(thread)
  }

  dispose(): void {
    this.controller.dispose()
    this.bindings.clear()
  }

  /**
   * The GitHub client resolved for a repository on its deployment, for
   * one-off actions (merge, create PR). Keyed exactly as `track` stored it:
   * the same `owner/name` can exist on github.com and on an Enterprise server.
   */
  octokitFor(repo: string, host?: Pick<GithubHost, "id">): OctokitLike | undefined {
    return this.octokits.get(clientKey({ repo, host }))
  }

  /** The deployment a tracked thread's repository lives on, when it is watched. */
  hostOf(threadId: string): GithubHost | undefined {
    return this.bindings.get(threadId)?.host
  }
}

let shared: ThreadPrWatch | undefined

export function getThreadPrWatch(): ThreadPrWatch {
  shared ??= new ThreadPrWatch()
  return shared
}
