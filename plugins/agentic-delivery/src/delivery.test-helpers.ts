/**
 * An in-memory host for the delivery suites: the namespaces the plugin uses
 * (`issues`, `executionRoots`, `deliveryDecisions`, `changesets`, `bots`,
 * `agent`, `project`, `i18n`, `dexie`) with the host's documented semantics,
 * plus a Bot run whose steps memoize like the host's. Test-only; never
 * imported by the plugin entry.
 */
import type {
  BotDeliveryStatus,
  BotRunContextV1,
  PluginChangeset,
  PluginContext,
  PluginDeliveryDecision,
  PluginExecutionRoot,
  PluginIssueRun,
} from "@cognia/plugin-sdk"
import type { IssueProject, IssueWire } from "@cognia/plugin-sdk/api/issues"

import manifestJson from "../plugin.json"
import { parseConfig, type DeliveryConfig } from "./config"
import type { DeliveryEnv } from "./env"
import { createDeliveryStore, type RowTable } from "./records"

export const NOW = Date.UTC(2026, 10, 30, 9, 0, 0)

const EN: Record<string, string> = manifestJson.i18n.locales.en

export function translate(key: string, params?: Record<string, string | number>): string {
  const template = EN[key] ?? key
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
}

/** A Dexie-shaped table over a Map, with `where(index).equals(value)`. */
export function memoryTable<T extends { id: string }>(): RowTable<T> & { rows: Map<string, T> } {
  const rows = new Map<string, T>()
  return {
    rows,
    get: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : undefined),
    put: async (row) => {
      rows.set(row.id, structuredClone(row))
    },
    toArray: async () => [...rows.values()].map((row) => structuredClone(row)),
    where: (index) => ({
      equals: (value) => ({
        toArray: async () =>
          [...rows.values()]
            .filter((row) => (row as unknown as Record<string, unknown>)[index] === value)
            .map((row) => structuredClone(row)),
      }),
    }),
  }
}

export function issueFixture(over: Partial<IssueWire> = {}): IssueWire {
  return {
    id: "issue-1",
    identifier: "MERC-12",
    number: 12,
    projectId: "ws-1",
    issueProjectId: "ip-1",
    title: "Add retries to the uploader",
    description: "Uploads fail on a flaky network; retry three times with backoff.",
    status: "todo",
    statusCategory: "unstarted",
    priority: "none",
    createdBy: { kind: "human" },
    assignee: { kind: "agent", id: "agent-1", label: "Coder" },
    assigneeKind: "agent",
    assigneeId: "agent-1",
    labelIds: [],
    externalRefs: [],
    order: 0,
    createdAt: NOW - 1_000,
    updatedAt: NOW - 1_000,
    ...over,
  } as IssueWire
}

const TERMINAL = new Set(["completed", "failed", "cancelled"])

export function createFakeHost(options: { config?: Record<string, unknown> } = {}) {
  let clock = NOW
  const now = () => clock
  const issues = new Map<string, IssueWire>([["issue-1", issueFixture()]])
  const projects = new Map<string, IssueProject>([
    [
      "ip-1",
      {
        id: "ip-1",
        projectId: "ws-1",
        key: "MERC",
        name: "Mercury",
        status: "in_progress",
        priority: "none",
        resources: [],
        createdAt: NOW,
        updatedAt: NOW,
      } as IssueProject,
    ],
  ])
  const workspaces = new Map<
    string,
    { id: string; roots: { id: string; path: string; isPrimary?: boolean }[] }
  >([["ws-1", { id: "ws-1", roots: [{ id: "r1", path: "/repo", isPrimary: true }] }]])
  const roots = new Map<string, PluginExecutionRoot & { workspace?: string }>()
  const decisions = new Map<string, PluginDeliveryDecision>()
  const runs = new Map<string, PluginIssueRun>()
  const holds = new Map<string, { rootId: string; profile: string; accepted?: string }>()
  const changesets = new Map<string, PluginChangeset>()
  const enqueued: Array<{
    triggerId: string
    eventId: string
    payload: unknown
    type?: string
    resource?: { kind: string; id: string }
  }> = []
  /** Queue state per enqueued event id; `pending` until a test settles it. */
  const queueStatus = new Map<string, BotDeliveryStatus>()
  const botRuns = new Map<string, string>()
  const calls: string[] = []
  let head = "head-1"
  let reviewVerdict: "approve" | "requestChanges" = "approve"
  let requiresHumanApproval = false
  let publishOutcome: "published" | "held" = "published"
  let planObject: unknown = {
    summary: "Wrap the uploader in a retry loop with exponential backoff.",
    steps: ["Add a retry helper", "Use it in the uploader", "Test three failures then success"],
    risks: ["Retries could duplicate an upload"],
  }

  const decisionKey = (rootId: string, key: string) => `${rootId}::${key}`

  const issuesApi = {
    get: async (ref: string) =>
      [...issues.values()].find((issue) => issue.id === ref || issue.identifier === ref) ?? null,
    getProject: async (ref: string) => projects.get(ref) ?? null,
    startRun: async (
      ref: string,
      input: {
        engine: string
        requestKey: string
        parentRunId?: string
        workspace?: { bundleId: string }
        brief?: string
      }
    ) => {
      calls.push(`startRun:${input.requestKey}`)
      const existing = [...runs.values()].find((run) => run.requestKey === input.requestKey)
      if (existing) return { started: true as const, run: existing, created: false }
      const blocked = startRefusal
      if (blocked) return { started: false as const, reason: blocked }
      const run: PluginIssueRun = {
        id: `run-${runs.size + 1}`,
        issueId: ref,
        engine: input.engine,
        status: "running",
        startedAt: clock,
        updatedAt: clock,
        artifacts: [],
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        requestKey: input.requestKey,
      }
      runs.set(run.id, run)
      briefs.push(input.brief ?? "")
      return { started: true as const, run, created: true }
    },
    getRun: async (id: string) => runs.get(id) ?? null,
    cancelRun: async (id: string) => {
      const run = runs.get(id)
      if (!run) return null
      run.status = "cancelled"
      return run
    },
    holdCompletion: async (ref: string, input: { rootId: string; profile: string }) => {
      const hold = holds.get(ref)
      if (hold) return hold.rootId === input.rootId ? ("held" as const) : ("hold-exists" as const)
      holds.set(ref, { rootId: input.rootId, profile: input.profile })
      return "held" as const
    },
    releaseCompletion: async (ref: string, rootId: string) => {
      if (holds.get(ref)?.rootId !== rootId) return false
      holds.delete(ref)
      return true
    },
    acceptCompletion: async (ref: string, input: { rootId: string; decisionId: string }) => {
      const root = roots.get(input.rootId)
      if (
        !root ||
        root.status === "completed" ||
        root.status === "failed" ||
        root.status === "cancelled" ||
        root.completionObligation?.closed
      ) {
        return { outcome: "refused" as const, reason: "not_accepted" as const }
      }
      const decision = [...decisions.values()].find(
        (entry) => entry.id === input.decisionId && entry.rootId === input.rootId
      )
      if (!decision || decision.status !== "approved" || decision.kind !== "acceptance") {
        return { outcome: "refused" as const, reason: "not_accepted" as const }
      }
      if (decision.subject.kind === "changeset") {
        const cs = changesets.get(decision.subject.id)
        if (
          !cs ||
          cs.rootId !== input.rootId ||
          cs.headSha !== decision.subjectRevision ||
          (cs.pullRequest && cs.pullRequest.headSha !== decision.subjectRevision)
        ) {
          return { outcome: "refused" as const, reason: "not_accepted" as const }
        }
      }
      const hold = holds.get(ref)
      if (!hold || hold.rootId !== input.rootId) {
        return { outcome: "refused" as const, reason: "no_hold" as const }
      }
      hold.accepted = input.decisionId
      return { outcome: "accepted" as const, at: clock }
    },
    update: async (ref: string, patch: { status?: string }) => {
      const issue = issues.get(ref)
      if (!issue || !patch.status) return { applied: 0, skipped: 1, failed: 0 }
      const hold = holds.get(ref)
      if (patch.status === "done" && hold && !hold.accepted) {
        return { applied: 0, skipped: 0, failed: 1 }
      }
      const nextStatus = patch.status as IssueWire["status"]
      issue.status = nextStatus
      if (nextStatus === "done") {
        issue.statusCategory = "completed"
        holds.delete(ref)
      } else if (nextStatus === "canceled") {
        issue.statusCategory = "canceled"
      } else if (nextStatus === "in_progress" || nextStatus === "in_review") {
        issue.statusCategory = "started"
      } else {
        issue.statusCategory = "unstarted"
      }
      return { applied: 1, skipped: 0, failed: 0 }
    },
  }

  let startRefusal: string | undefined
  const briefs: string[] = []

  const rootsApi = {
    create: async (input: {
      key: string
      title: string
      projectId?: string
      completionObligation?: { profile: string }
    }) => {
      const existing = [...roots.values()].find((root) => root.key === input.key)
      if (existing) return { root: { ...existing }, created: false }
      const root: PluginExecutionRoot = {
        id: `root-${roots.size + 1}`,
        key: input.key,
        title: input.title,
        status: "running",
        revision: 1,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        startedAt: clock,
        ...(input.completionObligation
          ? {
              completionObligation: {
                profile: input.completionObligation.profile,
                openedAt: clock,
              },
            }
          : {}),
      }
      roots.set(root.id, root)
      return { root: { ...root }, created: true }
    },
    get: async (id: string) => (roots.has(id) ? { ...roots.get(id)! } : null),
    list: async () => [...roots.values()],
    closeObligation: async (input: {
      rootId: string
      receipt: { kind: string; ref: string }
      expectedRevision: number
      expectedHeadSha?: string
      changesetId?: string
    }) => {
      const root = roots.get(input.rootId)!
      if (root.revision !== input.expectedRevision) {
        return { outcome: "stale" as const, currentRevision: root.revision }
      }
      if (input.expectedHeadSha) {
        const cs = input.changesetId
          ? changesets.get(input.changesetId)
          : [...changesets.values()].find((entry) => entry.rootId === input.rootId)
        if (
          cs &&
          (cs.headSha !== input.expectedHeadSha ||
            (cs.pullRequest && cs.pullRequest.headSha !== input.expectedHeadSha))
        ) {
          return { outcome: "receipt-stale" as const, reason: "head-changed" }
        }
      }
      root.completionObligation = {
        ...root.completionObligation!,
        closed: { ...input.receipt, at: clock },
      }
      root.status = "completed"
      root.revision += 1
      return { outcome: "closed" as const, settled: true }
    },
    stop: async (id: string) => {
      const root = roots.get(id)!
      if (TERMINAL.has(root.status))
        return { stopped: false, reason: "terminal" as const, descendantsStopped: 0 }
      root.status = "cancelled"
      root.revision += 1
      return { stopped: true, descendantsStopped: 0 }
    },
    acquireWorkspace: async (input: {
      rootId: string
      projectId?: string
      issueProjectId?: string
      workspaceRootId?: string
      branch: string
    }) => {
      calls.push(
        input.workspaceRootId
          ? `acquire:${input.branch}@${input.workspaceRootId}`
          : `acquire:${input.branch}`
      )
      const root = roots.get(input.rootId)!
      root.workspace = `bundle-${input.rootId}`
      return {
        bundleId: `bundle-${input.rootId}`,
        workspaceId: `wt-${input.rootId}`,
        branch: input.branch,
        state: "active",
        ...(input.workspaceRootId ? { sourceRootId: input.workspaceRootId } : {}),
      }
    },
    releaseWorkspace: async (id: string) => {
      calls.push(`release:${id}`)
      return true
    },
  }

  const decisionsApi = {
    request: async (input: {
      rootId: string
      requestKey: string
      kind: PluginDeliveryDecision["kind"]
      subject: { kind: string; id: string }
      subjectRevision: string
      title: string
      dueAt?: number
      notify?: PluginDeliveryDecision["notify"]
    }) => {
      const root = roots.get(input.rootId)
      if (!root || TERMINAL.has(root.status)) {
        return { outcome: "refused" as const, reason: "terminal" as const }
      }
      const key = decisionKey(input.rootId, input.requestKey)
      const existing = decisions.get(key)
      if (existing) {
        if (existing.subjectRevision !== input.subjectRevision || existing.kind !== input.kind) {
          throw new Error("A different question under the same request key")
        }
        return { outcome: "exists" as const, decision: { ...existing } }
      }
      // As the Host does: a newer question about the same subject retires the
      // pending one about an older revision.
      for (const older of decisions.values()) {
        if (
          older.rootId === input.rootId &&
          older.status === "pending" &&
          older.subject.kind === input.subject.kind &&
          older.subject.id === input.subject.id &&
          older.subjectRevision !== input.subjectRevision
        ) {
          older.status = "expired"
        }
      }
      const decision: PluginDeliveryDecision = {
        id: `dd-${decisions.size + 1}`,
        rootId: input.rootId,
        requestKey: input.requestKey,
        kind: input.kind,
        subject: input.subject,
        subjectRevision: input.subjectRevision,
        title: input.title,
        status: "pending",
        dueAt: input.dueAt ?? clock,
        overdue: false,
        createdAt: clock,
        ...(input.notify ? { notify: input.notify } : {}),
      }
      decisions.set(key, decision)
      return { outcome: "requested" as const, decision: { ...decision } }
    },
    get: async (rootId: string, requestKey: string) => {
      const found = decisions.get(decisionKey(rootId, requestKey))
      return found ? { ...found } : null
    },
    list: async (rootId: string) =>
      [...decisions.values()].filter((entry) => entry.rootId === rootId),
    /** The Host's answer dialog: shown for a pending decision. */
    open: jest.fn(async (rootId: string, requestKey: string) => {
      const found = decisions.get(decisionKey(rootId, requestKey))
      if (!found) return { opened: false as const, reason: "not_found" as const }
      if (found.status !== "pending") return { opened: false as const, reason: "answered" as const }
      return { opened: true as const }
    }),
    expire: jest.fn(async (rootId: string, requestKey: string) => {
      const found = decisions.get(decisionKey(rootId, requestKey))
      if (!found || found.status !== "pending") return false
      found.status = "expired"
      return true
    }),
  }

  function changesetView(id: string, rootId: string): PluginChangeset {
    return {
      id,
      rootId,
      workspaceId: `wt-${rootId}`,
      targetRef: "main",
      baseSha: "base",
      headSha: head,
      title: "",
      state: "draft",
      files: [
        {
          path: "src/upload.ts",
          oldPath: null,
          status: "M",
          insertions: 10,
          deletions: 2,
          binary: false,
          sensitive: false,
          excluded: false,
        },
      ],
      review: null,
      checks: [],
      requiredChecks: [],
      approval: null,
      pullRequest: null,
      version: 1,
      createdAt: clock,
      updatedAt: clock,
    }
  }

  const changesetsApi = {
    capture: async (input: { rootId: string; title: string; changesetId?: string }) => {
      calls.push(`capture:${head}`)
      const id = input.changesetId ?? `cs-${changesets.size + 1}`
      const previous = changesets.get(id)
      const next = { ...changesetView(id, input.rootId), title: input.title }
      if (previous && previous.headSha === head) return { ...previous }
      if (previous?.pullRequest) next.pullRequest = previous.pullRequest
      if (emptyCapture) next.files = []
      changesets.set(id, next)
      return { ...next }
    },
    get: async (id: string) => (changesets.has(id) ? structuredClone(changesets.get(id)!) : null),
    list: async (rootId: string) => [...changesets.values()].filter((cs) => cs.rootId === rootId),
    review: async (id: string) => {
      calls.push(`review:${id}`)
      const cs = changesets.get(id)!
      cs.review = {
        headSha: cs.headSha,
        verdict: reviewVerdict,
        reviewer: "deterministic",
        riskTier: "low",
        reasons: reviewVerdict === "approve" ? [] : ["Missing test for the retry limit"],
        findings:
          reviewVerdict === "approve"
            ? []
            : [{ path: "src/upload.ts", severity: "warning", note: "no limit" }],
        requiresHumanApproval,
        recordedAt: clock,
      }
      cs.state = reviewVerdict === "approve" && !requiresHumanApproval ? "approved" : "ready"
      return structuredClone(cs)
    },
    eligibility: async (id: string) => {
      const cs = changesets.get(id)!
      const gaps: { kind: string }[] = []
      if (cs.review?.verdict !== "approve") gaps.push({ kind: "reviewNotApproved" })
      if (cs.review?.requiresHumanApproval && !cs.approval)
        gaps.push({ kind: "missingHumanApproval" })
      return { eligible: gaps.length === 0, gaps } as never
    },
    approve: async (input: { changesetId: string; rootId: string; decisionId?: string }) => {
      const cs = changesets.get(input.changesetId)!
      cs.approval = { headSha: cs.headSha, approver: "local-user", approvedAt: clock }
      cs.state = "approved"
      return { outcome: "approved" as const, changeset: structuredClone(cs) }
    },
    publish: async (input: { changesetId: string }) => {
      calls.push(`publish:${input.changesetId}`)
      if (publishOutcome === "held") return { outcome: "held" as const }
      const cs = changesets.get(input.changesetId)!
      cs.pullRequest = {
        forge: "github",
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        branch: "cognia/changesets/cs",
        baseBranch: "main",
        headSha: cs.headSha,
        publishedAt: clock,
        merge: null,
      }
      return {
        outcome: "published" as const,
        changeset: structuredClone(cs),
        pullRequest: structuredClone(cs.pullRequest),
      }
    },
    merge: async (input: { changesetId: string }) => {
      const cs = changesets.get(input.changesetId)!
      cs.state = "merged"
      cs.pullRequest!.merge = {
        receiptId: "m1",
        headSha: cs.headSha,
        mergeSha: "merge-1",
        mergedBy: "ada",
        mergedAt: clock,
      }
      return {
        outcome: "merged" as const,
        changeset: structuredClone(cs),
        receipt: { kind: "pull-request-merge", ref: `${cs.id}/m1` },
      }
    },
    verifyPullRequest: async (id: string) => {
      const cs = changesets.get(id)
      if (!cs) return { outcome: "refused" as const, reason: "not_found" as const }
      if (!cs.pullRequest) return { outcome: "refused" as const, reason: "not_published" as const }
      if (cs.pullRequest.headSha !== cs.headSha) {
        return { outcome: "refused" as const, reason: "stale_publication" as const }
      }
      return {
        outcome: "valid" as const,
        state: cs.state === "merged" ? ("merged" as const) : ("open" as const),
        ...(cs.pullRequest.merge?.mergeSha ? { mergeSha: cs.pullRequest.merge.mergeSha } : {}),
      }
    },
    abandon: async (id: string) => {
      const cs = changesets.get(id)!
      cs.state = "abandoned"
      return structuredClone(cs)
    },
  }
  let emptyCapture = false

  const deliveries = memoryTable<import("./records").Delivery>()
  const events = memoryTable<import("./records").DeliveryEvent>()
  const store = createDeliveryStore({ deliveries, events })

  const agent = {
    run: jest.fn(async () => ({
      text: JSON.stringify(planObject),
      object: planObject,
      channel: "text" as const,
      toolsAvailable: false,
      agentId: "planner",
    })),
  }

  const context = {
    issues: issuesApi,
    executionRoots: rootsApi,
    deliveryDecisions: decisionsApi,
    changesets: changesetsApi,
    bots: {
      enqueue: async (
        _runId: string,
        input: { triggerId: string; eventId: string; payload: unknown }
      ) => {
        // One record per event id, whatever became of it: the Host's dedupe.
        if (!enqueued.some((entry) => entry.eventId === input.eventId)) {
          enqueued.push(input)
          queueStatus.set(input.eventId, "pending")
        }
        return { deliveryId: `bd-${input.eventId}` }
      },
      listDeliveries: async (
        _runId: string,
        query: {
          resourceId?: string
          triggerId?: string
          status?: BotDeliveryStatus[]
          limit?: number
        } = {}
      ) =>
        [...enqueued]
          .reverse()
          .filter(
            (entry) =>
              (!query.resourceId || entry.resource?.id === query.resourceId) &&
              (!query.triggerId || entry.triggerId === query.triggerId) &&
              (!query.status || query.status.includes(queueStatus.get(entry.eventId)!))
          )
          .slice(0, query.limit ?? 50)
          .map((entry) => ({
            id: `bd-${entry.eventId}`,
            eventId: `bev_bot_${entry.eventId}`,
            triggerId: entry.triggerId,
            type: entry.type ?? "",
            status: queueStatus.get(entry.eventId)!,
            ...(entry.resource ? { resource: entry.resource } : {}),
            receivedAt: clock,
            attempts: 0,
          })),
      getRunResult: async (_runId: string, input: { runId: string }) => {
        const status = botRuns.get(input.runId)
        return status ? { status } : null
      },
    },
    agent,
    project: { getProject: async (id: string) => workspaces.get(id) ?? null },
    i18n: { t: translate },
    dexie: { table: (name: string) => (name === "deliveries" ? deliveries : events) },
    ui: {
      navigate: jest.fn(() => true),
      openViewContainer: jest.fn(async () => undefined),
    },
  } as unknown as PluginContext

  // An invalid config is for the handler to report, not for the fixture to reject.
  const config: DeliveryConfig = (() => {
    try {
      return parseConfig(options.config ?? {})
    } catch {
      return parseConfig({})
    }
  })()

  /**
   * A Bot run with the host's memo semantics; a wait times out at once.
   * `memo` re-enters a run that died: the host keeps its completed steps.
   * `abort` cancels it, as the host does to a run whose process went away.
   */
  function botRun(
    runId = "bot-run-1",
    over: Partial<BotRunContextV1["event"]> = {},
    memo = new Map<string, unknown>()
  ) {
    const controller = new AbortController()
    const waits: string[] = []
    const run = {
      runId,
      installationId: "install-1",
      botId: "agentic-delivery:delivery",
      config: options.config ?? {},
      signal: controller.signal,
      event: {
        eventId: "event-1",
        deliveryId: "delivery-1",
        source: "manual",
        type: "manual",
        installationId: "install-1",
        triggerId: "advance",
        occurredAt: NOW,
        receivedAt: NOW,
        payload: {},
        provenance: { selfProduced: false, depth: 0 },
        ...over,
      },
      step: {
        run: async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
          if (memo.has(name)) return memo.get(name) as T
          const value = await fn()
          memo.set(name, value)
          return value
        },
        waitForApproval: jest.fn(),
        waitForEvent: jest.fn(async (name: string) => {
          waits.push(name)
          return null
        }),
      },
      log: jest.fn(),
      progress: jest.fn(),
    } as unknown as BotRunContextV1
    botRuns.set(runId, "running")
    return { run, memo, waits, abort: () => controller.abort() }
  }

  function env(run: BotRunContextV1): DeliveryEnv {
    return { ctx: context, run, store, config, now }
  }

  /** A person answers the decision asked under `requestKey`. */
  function answer(
    requestKey: string,
    outcome: "approve" | "revise" | "reject",
    text?: string
  ): PluginDeliveryDecision {
    const found = [...decisions.values()].find((entry) => entry.requestKey === requestKey)
    if (!found) throw new Error(`No decision ${requestKey}`)
    // The Host's gate refuses an answer to a question that is no longer pending.
    if (found.status !== "pending") throw new Error(`Decision ${requestKey} is ${found.status}`)
    found.status = outcome === "approve" ? "approved" : "denied"
    found.outcome = { outcome, ...(text ? { text } : {}), at: clock, notified: true }
    return found
  }

  return {
    context,
    config,
    store,
    deliveries,
    events,
    issues,
    projects,
    workspaces,
    roots,
    decisions,
    runs,
    holds,
    changesets,
    enqueued,
    /** Settle a queued advance, as the Host's queue would after running it. */
    settleQueued: (eventId: string, status: BotDeliveryStatus) => {
      queueStatus.set(eventId, status)
    },
    botRuns,
    calls,
    briefs,
    agent,
    botRun,
    env,
    answer,
    tick: (ms: number) => {
      clock += ms
    },
    settleRun: (id: string, status: PluginIssueRun["status"], error?: string) => {
      const run = runs.get(id)!
      run.status = status
      if (error) run.error = error
    },
    pending: () => [...decisions.values()].filter((entry) => entry.status === "pending"),
    setHead: (sha: string) => {
      head = sha
    },
    setReview: (verdict: "approve" | "requestChanges", human = false) => {
      reviewVerdict = verdict
      requiresHumanApproval = human
    },
    setPublish: (outcome: "published" | "held") => {
      publishOutcome = outcome
    },
    setStartRefusal: (reason: string | undefined) => {
      startRefusal = reason
    },
    setEmptyCapture: (empty: boolean) => {
      emptyCapture = empty
    },
    setPlan: (value: unknown) => {
      planObject = value
    },
  }
}

export type FakeHost = ReturnType<typeof createFakeHost>

/** A delivery a person started on MERC-12, before its first pass. */
export async function startedDelivery(host: FakeHost, runId = "start") {
  const { startDelivery } = await import("./intake")
  const { run } = host.botRun(runId)
  const intake = await startDelivery(host.env(run), { issue: "MERC-12" })
  if (intake.outcome !== "started") throw new Error(intake.outcome)
  return intake.delivery
}

/** One pass of the delivery, as a run that then ends. */
export async function passDelivery(
  host: FakeHost,
  delivery: Pick<import("./records").Delivery, "id">,
  runId: string
) {
  const { advanceDelivery } = await import("./advance")
  const { run } = host.botRun(runId)
  const summary = await advanceDelivery(host.env(run), delivery.id)
  host.botRuns.set(runId, "completed")
  return { summary, delivery: (await host.store.get(delivery.id))! }
}

/** The one pending decision of `kind`'s request key. */
export function pendingKey(host: FakeHost, kind: string): string {
  const open = host.pending().filter((decision) => decision.kind === kind)
  if (open.length !== 1) throw new Error(`Expected one pending ${kind}, found ${open.length}`)
  return open[0]!.requestKey
}

/** Started and planned: waiting for the plan's approval. */
export async function deliveryWaitingOnPlan(host: FakeHost) {
  const delivery = await startedDelivery(host)
  return (await passDelivery(host, delivery, "pass-plan")).delivery
}

/** Planned, approved, engine done, published: waiting for acceptance. */
export async function deliveryWaitingOnAcceptance(host: FakeHost) {
  const delivery = await startedDelivery(host)
  await passDelivery(host, delivery, "pass-plan")
  host.answer(pendingKey(host, "plan"), "approve")
  const dispatched = await passDelivery(host, delivery, "pass-dispatch")
  host.settleRun(dispatched.delivery.issueRun!.id, "succeeded")
  return (await passDelivery(host, delivery, "pass-publish")).delivery
}
