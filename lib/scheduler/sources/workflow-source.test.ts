import {
  createWorkflowSource,
  deriveWorkflowSchedules,
  listWorkflowSchedules,
  toUnifiedTrigger,
  WorkflowSourceWriteNotSupportedError,
  type WorkflowScheduleEntry,
  type WorkflowRawObservable,
} from "./workflow-source"
import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { dispatchPlacedWorkflowTrigger } from "@/lib/workflow/runtime/placed-trigger"

jest.mock("@/lib/workflow/runtime/placed-trigger", () => ({
  dispatchPlacedWorkflowTrigger: jest.fn(),
}))

// Only the two reads `listWorkflowSchedules` makes are replaced; a Proxy keeps
// every other export live, because both modules sit in a circular import with
// the database schema and an eager spread would read it half-initialised.
jest.mock("@/lib/accounts/active-account-id", () => {
  const actual = jest.requireActual("@/lib/accounts/active-account-id")
  const getActiveAccountId = jest.fn(() => actual.getActiveAccountId())
  return new Proxy(actual, {
    get: (target, key) => (key === "getActiveAccountId" ? getActiveAccountId : target[key]),
  })
})
jest.mock("@/lib/db/schema", () => {
  const actual = jest.requireActual("@/lib/db/schema")
  const getDb = jest.fn(() => actual.getDb())
  return new Proxy(actual, { get: (target, key) => (key === "getDb" ? getDb : target[key]) })
})

function cron(
  id: string,
  expression: string,
  extra: Partial<WorkflowNode["data"]> = {}
): WorkflowNode {
  return {
    id,
    type: "trigger.cron",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: { cron: expression, timezone: "UTC" }, ...extra },
  }
}

function makeWorkflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf-1",
    schemaVersion: 2,
    name: "Daily digest",
    createdAt: 1,
    updatedAt: 1,
    nodes: [cron("trigger-1", "0 9 * * *")],
    edges: [],
    settings: {} as VisualWorkflow["settings"],
    ...overrides,
  }
}

function entry(overrides: Partial<WorkflowScheduleEntry> = {}): WorkflowScheduleEntry {
  return {
    workflowId: "wf-1",
    workflowName: "Daily digest",
    triggerId: "trigger-1",
    cron: "0 9 * * *",
    timezone: "UTC",
    missedRunPolicy: "skip",
    published: true,
    paused: false,
    ...overrides,
  }
}

describe("deriveWorkflowSchedules (WF-07)", () => {
  it("lists every published cron trigger, however the workflow was published", () => {
    const draft = makeWorkflow()
    const deployed = new Map([["wf-1", makeWorkflow()]])
    expect(deriveWorkflowSchedules([draft], deployed)).toEqual([entry()])
  })

  it("reports what the published version runs, not the draft's edited cron", () => {
    const draft = makeWorkflow({ nodes: [cron("trigger-1", "*/5 * * * *")] })
    const deployed = new Map([["wf-1", makeWorkflow()]])
    expect(deriveWorkflowSchedules([draft], deployed)).toEqual([entry({ cron: "0 9 * * *" })])
  })

  it("lists a cron node that exists only in the draft as awaiting publish", () => {
    const draft = makeWorkflow({
      nodes: [cron("trigger-1", "0 9 * * *"), cron("new", "0 18 * * *")],
    })
    const deployed = new Map([["wf-1", makeWorkflow()]])
    expect(deriveWorkflowSchedules([draft], deployed)).toEqual([
      entry(),
      entry({ triggerId: "new", cron: "0 18 * * *", published: false }),
    ])
    // A never-published workflow has only draft schedules.
    expect(deriveWorkflowSchedules([draft], new Map()).every((e) => !e.published)).toBe(true)
  })

  it("takes the pause override from the draft row and skips disabled, template and built-in rows", () => {
    const draft = makeWorkflow({ triggerPauses: { "trigger-1": 5 } })
    const deployed = new Map([["wf-1", makeWorkflow()]])
    expect(deriveWorkflowSchedules([draft], deployed)).toEqual([entry({ paused: true })])

    const disabled = makeWorkflow({ nodes: [cron("trigger-1", "0 9 * * *", { disabled: true })] })
    expect(deriveWorkflowSchedules([disabled], new Map([["wf-1", disabled]]))).toEqual([])
    expect(
      deriveWorkflowSchedules(
        [makeWorkflow({ isTemplate: true })],
        new Map([["wf-1", makeWorkflow()]])
      )
    ).toEqual([])
  })
})

describe("toUnifiedTrigger", () => {
  const registration = {
    workflowId: "wf-1",
    triggerId: "trigger-1",
    status: "registered" as const,
    recordedAt: 1,
  }

  it("does not predict an unreachable calendar or an unconfirmed registration", () => {
    for (const row of [entry(), entry({ cron: "0 0 31 2 *", registration })]) {
      const item = toUnifiedTrigger(row)
      expect(item.status).toBe("unknown")
      expect(item.nextRunAt).toBeUndefined()
    }
  })

  it("maps a published schedule with its next fire time", () => {
    const now = Date.UTC(2026, 0, 1, 8, 0, 0)
    const u = toUnifiedTrigger(entry({ registration }), now)
    expect(u.unifiedId).toBe("workflow:wf-1:trigger-1")
    expect(u.sourceId).toBe("wf-1:trigger-1")
    expect(u.status).toBe("active")
    expect(u.triggerSummary).toEqual({
      type: "cron",
      cron: "0 9 * * *",
      cronDialect: "workflow",
      eventType: "trigger.cron",
      timezone: "UTC",
    })
    expect(u.nextRunAt).toBe(Date.UTC(2026, 0, 1, 9, 0, 0))
    expect(u.capabilities).toEqual({ runNow: true, pause: true, edit: false, delete: false })
    expect(u.origin.deepLinkHref).toBe("/workflows/editor?id=wf-1")
  })

  it("shows the date the daemon fires, which needs both the day and the weekday (T11)", () => {
    const u = toUnifiedTrigger(entry({ cron: "0 0 13 * 5", registration }), Date.UTC(2026, 5, 1))
    expect(u.nextRunAt).toBe(Date.UTC(2026, 10, 13))
  })

  it.each([
    ["unhosted", "unknown", false],
    ["unregistered", "unknown", false],
    ["skipped", "unknown", false],
    ["paired-host", "active", true],
  ] as const)("shows a %s schedule for what it is (T09)", (status, shown, fires) => {
    const u = toUnifiedTrigger(
      entry({
        registration: { workflowId: "wf-1", triggerId: "trigger-1", status, recordedAt: 1 },
      })
    )
    expect(u.status).toBe(shown)
    expect(u.nextRunAt !== undefined).toBe(fires)
    expect(u.registration?.state).toBe(status)
  })

  it("maps a paused schedule to paused with no next fire", () => {
    const u = toUnifiedTrigger(entry({ paused: true }))
    expect(u.status).toBe("paused")
    expect(u.nextRunAt).toBeUndefined()
  })

  it("marks a draft-only schedule as awaiting publish, with nothing to run or pause", () => {
    const u = toUnifiedTrigger(entry({ published: false }))
    expect(u.status).toBe("disabled")
    expect(u.descriptionKey).toBe("workflowTriggerAwaitingPublish")
    expect(u.nextRunAt).toBeUndefined()
    expect(u.capabilities.runNow).toBe(false)
    expect(u.capabilities.pause).toBe(false)
  })

  it("drops active status and nextRunAt when runtime registration failed (F02)", () => {
    const now = Date.UTC(2026, 0, 1, 8, 0, 0)
    const u = toUnifiedTrigger(
      entry({
        registration: {
          workflowId: "wf-1",
          triggerId: "trigger-1",
          status: "failed",
          error: "daemon offline",
          recordedAt: now,
        },
      }),
      now
    )
    expect(u.status).toBe("unknown")
    expect(u.nextRunAt).toBeUndefined()
    expect(u.registration).toEqual({
      configuredStatus: "active",
      state: "failed",
      error: "daemon offline",
      recordedAt: now,
    })
  })

  it("keeps status unknown when a paused trigger failed to sync its disable projection (F02)", () => {
    const now = Date.UTC(2026, 0, 1, 8, 0, 0)
    const u = toUnifiedTrigger(
      entry({
        paused: true,
        registration: {
          workflowId: "wf-1",
          triggerId: "trigger-1",
          status: "failed",
          error: "ipc refused",
          recordedAt: now,
        },
      }),
      now
    )
    expect(u.status).toBe("unknown")
    expect(u.nextRunAt).toBeUndefined()
    expect(u.registration).toMatchObject({
      configuredStatus: "paused",
      state: "failed",
      error: "ipc refused",
    })
  })
})

describe("createWorkflowSource", () => {
  function makeStubs(entries: WorkflowScheduleEntry[] = [entry()]) {
    const list = jest.fn(async () => entries)
    const setPaused = jest.fn(async (): Promise<{ ok: true } | { ok: false; error: string }> => ({
      ok: true,
    }))
    const run = jest.fn(async () => ({ status: "succeeded" }))
    return { list, setPaused, run }
  }

  it("list() returns the derived schedules", async () => {
    const stubs = makeStubs()
    const items = await createWorkflowSource(stubs).list()
    expect(items.map((item) => item.unifiedId)).toEqual(["workflow:wf-1:trigger-1"])
  })

  it("shows an armed schedule as failed while nobody receives its events (T08)", async () => {
    const armed = {
      workflowId: "wf-1",
      triggerId: "trigger-1",
      status: "registered" as const,
      recordedAt: 1,
    }
    const listener = { status: "failed" as const, error: "event plane refused", recordedAt: 2 }
    const [item] = await createWorkflowSource({
      ...makeStubs(),
      getRegistrationHealth: () => ({ registrations: [armed], listener }),
    }).list()
    expect(item.status).toBe("unknown")
    expect(item.nextRunAt).toBeUndefined()
    expect(item.registration).toMatchObject({ state: "failed", error: "event plane refused" })
  })

  it("loads recent workflow runs through the source contract", async () => {
    expect(createWorkflowSource().liveRuns).toBe(true)
    const listRuns = jest.fn(async () => [])
    const source = createWorkflowSource({ ...makeStubs(), listRuns })
    expect(source.liveRuns).toBe(false)
    await expect(source.listRuns?.(7)).resolves.toEqual([])
    expect(listRuns).toHaveBeenCalledWith(7)
  })

  it("excludes draft previews and non-schedule runs while keeping Cron and Scheduler Run now runs (WTA-07, WTA-08)", async () => {
    const formalBinding = {
      versionId: "v1",
      deploymentId: "d1",
      deploymentRevision: 1,
      entrypoint: "schedule" as const,
      caller: "trigger.cron",
    }
    const now = Date.UTC(2026, 11, 10, 12, 0, 0)
    const base = {
      workflowId: "wf-1",
      status: "succeeded" as const,
      startedAt: now,
      completedAt: now + 100,
      workflowSnapshot: makeWorkflow(),
    }
    const listRuns = jest.fn(async () => [
      {
        ...base,
        id: "run-cron",
        triggerKind: "trigger.cron" as const,
        triggerId: "trigger-1",
        triggerPayload: {},
        executionBinding: formalBinding,
      },
      {
        ...base,
        id: "run-now",
        triggerKind: "trigger.cron" as const,
        triggerId: "trigger-1",
        triggerPayload: { triggerId: "trigger-1", firedAt: now },
        triggeredBy: { source: "ui" as const },
        executionBinding: formalBinding,
      },
      {
        ...base,
        id: "run-draft-fail",
        status: "failed" as const,
        triggerKind: "trigger.manual" as const,
        triggerPayload: {},
      },
      {
        ...base,
        id: "run-draft-cron-preview",
        status: "failed" as const,
        triggerKind: "trigger.cron" as const,
        triggerId: "trigger-1",
        triggerPayload: {},
      },
      {
        ...base,
        id: "run-webhook",
        triggerKind: "trigger.webhook" as const,
        triggerId: "wh-1",
        triggerPayload: {},
        executionBinding: { ...formalBinding, entrypoint: "http" as const, caller: "webhook" },
      },
    ])
    const source = createWorkflowSource({ ...makeStubs(), listRuns })
    const runs = await source.listRuns!(20, { since: now - 1_000 })
    expect(listRuns).toHaveBeenCalledWith(20, { since: now - 1_000 })
    expect(runs.map((r) => [r.unifiedId, r.itemUnifiedId, r.triggerSource])).toEqual([
      ["workflow:run-cron", "workflow:wf-1:trigger-1", "schedule"],
      ["workflow:run-now", "workflow:wf-1:trigger-1", "manual"],
    ])
  })

  it("get() resolves by the composite source id and misses anything else", async () => {
    const source = createWorkflowSource(makeStubs())
    expect((await source.get("wf-1:trigger-1"))?.name).toBe("Daily digest · 0 9 * * *")
    expect(await source.get("trigger-1")).toBeUndefined()
    expect(await source.get("wf-1:missing")).toBeUndefined()
  })

  it("create() and delete() reject with the documented sentinel error", async () => {
    const source = createWorkflowSource(makeStubs())
    await expect((source.create as () => Promise<unknown>)()).rejects.toBeInstanceOf(
      WorkflowSourceWriteNotSupportedError
    )
    await expect(source.delete("wf-1:trigger-1")).rejects.toBeInstanceOf(
      WorkflowSourceWriteNotSupportedError
    )
  })

  it("pause and resume set the runtime override, never the draft graph", async () => {
    const stubs = makeStubs()
    const source = createWorkflowSource(stubs)
    await source.pause("wf-1:trigger-1")
    await source.resume("wf-1:trigger-1")
    expect(stubs.setPaused.mock.calls).toEqual([
      ["wf-1", "trigger-1", true],
      ["wf-1", "trigger-1", false],
    ])
  })

  it("rejects pause and resume when runtime registration projection returns { ok: false } (F02)", async () => {
    const stubs = makeStubs()
    stubs.setPaused.mockResolvedValueOnce({ ok: false, error: "cron daemon unreachable" })
    const source = createWorkflowSource(stubs)
    await expect(source.pause("wf-1:trigger-1")).rejects.toThrow("cron daemon unreachable")

    stubs.setPaused.mockResolvedValueOnce({ ok: false, error: "invalid cron expression" })
    await expect(source.resume("wf-1:trigger-1")).rejects.toThrow("invalid cron expression")
  })

  it("waits for a fresh schedule list before publishing health updates after a read error", () => {
    let stream!: Parameters<WorkflowRawObservable["subscribe"]>[0]
    let healthChanged!: () => void
    const source = createWorkflowSource({
      ...makeStubs(),
      observe: () => ({
        subscribe: (observer) => {
          stream = observer
          return { unsubscribe: jest.fn() }
        },
      }),
      subscribeRegistrationHealth: (listener) => {
        healthChanged = listener
        return jest.fn()
      },
    })
    const next = jest.fn()
    const error = jest.fn()
    const sub = source.subscribe({ next, error })
    stream.next([entry()])
    const failure = new Error("database closed")
    stream.error?.(failure)
    healthChanged()
    expect(error).toHaveBeenCalledWith(failure)
    expect(next).toHaveBeenCalledTimes(1)
    stream.next([])
    healthChanged()
    expect(next).toHaveBeenCalledTimes(3)
    expect(next).toHaveBeenLastCalledWith([])
    sub.unsubscribe()
  })

  it("re-emits subscribed workflow items when registration health changes (F02)", () => {
    const healthListeners = new Set<() => void>()
    let registrations: Array<{
      workflowId: string
      triggerId: string
      status: "registered" | "unregistered" | "skipped" | "failed"
      error?: string
      recordedAt: number
    }> = [{ workflowId: "wf-1", triggerId: "trigger-1", status: "registered", recordedAt: 1 }]
    let pushRows: ((rows: WorkflowScheduleEntry[]) => void) | undefined
    const source = createWorkflowSource({
      ...makeStubs(),
      observe: () => ({
        subscribe: ({ next }) => {
          pushRows = next
          return { unsubscribe: jest.fn() }
        },
      }),
      getRegistrationHealth: () => ({ registrations }),
      subscribeRegistrationHealth: (listener) => {
        healthListeners.add(listener)
        return () => healthListeners.delete(listener)
      },
      now: () => Date.UTC(2026, 0, 1, 8, 0, 0),
    })

    const emissions: Array<ReturnType<typeof toUnifiedTrigger>[]> = []
    const sub = source.subscribe({ next: (items) => emissions.push(items) })
    pushRows?.([entry()])
    expect(emissions).toHaveLength(1)
    expect(emissions[0][0].status).toBe("active")
    expect(emissions[0][0].nextRunAt).toBeDefined()

    registrations = [
      {
        workflowId: "wf-1",
        triggerId: "trigger-1",
        status: "failed",
        error: "daemon rejected",
        recordedAt: 100,
      },
    ]
    for (const listener of healthListeners) listener()
    expect(emissions).toHaveLength(2)
    expect(emissions[1][0].status).toBe("unknown")
    expect(emissions[1][0].nextRunAt).toBeUndefined()
    expect(emissions[1][0].registration).toMatchObject({
      configuredStatus: "active",
      state: "failed",
      error: "daemon rejected",
    })

    sub.unsubscribe()
    expect(healthListeners.size).toBe(0)
  })

  it("refuses to pause or run a schedule that is not published yet", async () => {
    const stubs = makeStubs([entry({ published: false })])
    const source = createWorkflowSource(stubs)
    await expect(source.pause("wf-1:trigger-1")).rejects.toThrow(/not published yet/)
    await expect(source.runNow("wf-1:trigger-1")).rejects.toThrow(/not published yet/)
    expect(stubs.setPaused).not.toHaveBeenCalled()
    expect(stubs.run).not.toHaveBeenCalled()
  })

  it("refuses a cron edit, which belongs to the editor, and ignores an empty patch", async () => {
    const stubs = makeStubs()
    const source = createWorkflowSource(stubs)
    await expect(source.update("wf-1:trigger-1", { cron: "*/5 * * * *" })).rejects.toBeInstanceOf(
      WorkflowSourceWriteNotSupportedError
    )
    await source.update("wf-1:trigger-1", {})
    expect(stubs.setPaused).not.toHaveBeenCalled()
  })

  it.each(["runNow", "pause", "resume"] as const)(
    "T005/T070 rejects %s when another account takes over during the published schedule lookup",
    async (action) => {
      const stubs = makeStubs()
      const pending = createWorkflowSource(stubs)[action]("wf-1:trigger-1")
      activateAccountDatabase("workflow-next")
      try {
        await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
        expect(stubs.run).not.toHaveBeenCalled()
        expect(stubs.setPaused).not.toHaveBeenCalled()
      } finally {
        clearAccountDatabaseSelection()
      }
    }
  )

  it.each(["before admission", "before commit"])(
    "T005/T070 checks the initiating activation %s when a lock cycle returns to the same account",
    async (phase) => {
      const admitted = jest.fn()
      jest.mocked(dispatchPlacedWorkflowTrigger).mockImplementationOnce(async (input) => {
        const finish = phase === "before commit" ? await input.admissionCheck?.() : undefined
        activateAccountDatabase("workflow-away")
        clearAccountDatabaseSelection()
        if (phase === "before admission") await input.admissionCheck?.()
        else finish?.()
        admitted()
        return { kind: "local", runId: "unexpected" }
      })
      const source = createWorkflowSource({ list: makeStubs().list })
      await expect(source.runNow("wf-1:trigger-1")).rejects.toMatchObject({
        code: "database_scope_changed",
      })
      expect(admitted).not.toHaveBeenCalled()
    }
  )

  it("runNow invokes the deployment authority adapter", async () => {
    const stubs = makeStubs()
    await createWorkflowSource(stubs).runNow("wf-1:trigger-1")
    expect(stubs.run).toHaveBeenCalledWith({ workflowId: "wf-1", triggerId: "trigger-1" })
  })

  it("runNow rejects when the schedule is missing, so the caller can say so", async () => {
    const stubs = makeStubs([])
    await expect(createWorkflowSource(stubs).runNow("wf-1:missing")).rejects.toThrow(
      "Workflow trigger wf-1:missing was not found."
    )
    expect(stubs.run).not.toHaveBeenCalled()
  })

  it("projects persisted workflow cron missed-run summaries onto unified items (F03)", () => {
    const draft = makeWorkflow({
      triggerCronState: {
        "trigger-1": {
          watermarkAt: 2_000,
          scheduleKey: "0 9 * * *\0UTC",
          lastMissed: {
            at: 2_000,
            policy: "latest",
            missedCount: 3,
            replayedSlots: [1_900],
            expiredSlots: [1_000],
            skippedSlots: [1_500],
            reason: "missed-run-coalesced",
          },
        },
      },
    })
    const deployed = new Map([
      [
        "wf-1",
        makeWorkflow({
          nodes: [
            cron("trigger-1", "0 9 * * *", {
              params: {
                cron: "0 9 * * *",
                timezone: "UTC",
                missedRunPolicy: "latest",
                catchupWindowMs: 900_000,
              },
            }),
          ],
        }),
      ],
    ])
    const derived = deriveWorkflowSchedules([draft], deployed)
    expect(derived[0]).toMatchObject({
      missedRunPolicy: "latest",
      catchupWindowMs: 900_000,
      lastMissed: expect.objectContaining({ missedCount: 3, reason: "missed-run-coalesced" }),
    })
    const unified = toUnifiedTrigger(derived[0], Date.UTC(2026, 0, 1, 8, 0, 0))
    expect(unified.missedSummary).toEqual({
      at: 2_000,
      policy: "latest",
      missedCount: 3,
      replayedCount: 1,
      expiredCount: 1,
      skippedCount: 1,
      reason: "missed-run-coalesced",
    })
  })
})

describe("listWorkflowSchedules", () => {
  it("runs only what the active local profile deployed to production", async () => {
    const draft = makeWorkflow({ nodes: [cron("trigger-1", "*/5 * * * *")] })
    const published = makeWorkflow()
    const versions: Record<string, { id: string; workflowId: string; accountId: string }> = {
      "v-alpha": { id: "v-alpha", workflowId: "wf-1", accountId: "acct_alpha" },
      "v-foreign": { id: "v-foreign", workflowId: "wf-1", accountId: "acct_bravo" },
    }
    const deployments = [
      {
        id: "d-alpha",
        accountId: "acct_alpha",
        workflowId: "wf-1",
        environment: "production",
        versionId: "v-alpha",
        status: "active",
      },
      {
        id: "d-charlie",
        accountId: "acct_charlie",
        workflowId: "wf-1",
        environment: "production",
        versionId: "v-foreign",
        status: "active",
      },
    ]
    const db = {
      workflows: { toArray: async () => [draft] },
      workflowDeployments: {
        where: () => ({ equals: () => ({ toArray: async () => deployments }) }),
      },
      workflowVersions: {
        bulkGet: async (ids: string[]) =>
          ids.map((id) => (versions[id] ? { ...versions[id], definition: published } : undefined)),
      },
    }
    jest.mocked(getDb).mockReturnValue(db as never)
    try {
      const deployed = deriveWorkflowSchedules([draft], new Map([["wf-1", published]]))
      const undeployed = deriveWorkflowSchedules([draft], new Map())
      expect(deployed).not.toEqual(undeployed)

      jest.mocked(getActiveAccountId).mockReturnValue("acct_alpha")
      await expect(listWorkflowSchedules()).resolves.toEqual(deployed)
      // Another profile's deployment, and a version recorded under a third profile, run nothing here.
      jest.mocked(getActiveAccountId).mockReturnValue("acct_charlie")
      await expect(listWorkflowSchedules()).resolves.toEqual(undeployed)
    } finally {
      jest.mocked(getDb).mockReset()
      jest.mocked(getActiveAccountId).mockReset()
    }
  })
})
