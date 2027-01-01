jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => undefined),
}))
/**
 * `ctx.issues`: the plugin face of the tracker. The service is mocked, so
 * what is pinned here is the gate map, the actor stamp, and how a patch
 * becomes board actions.
 */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { assertPersonalSink } from "@/lib/execution/personal-sink"

const mockResolve = jest.fn(async (_ref: string): Promise<unknown> => undefined)
const mockCreate = jest.fn(async (req: unknown) => ({
  id: "n",
  identifier: "MERC-9",
  externalKeys: [],
  ...(req as object),
}))
const mockQuery = jest.fn(async (_q: unknown): Promise<unknown[]> => [])
const mockApply = jest.fn(
  async (
    ..._a: Parameters<typeof import("@/lib/issues/service").applyIssueAction>
  ): ReturnType<typeof import("@/lib/issues/service").applyIssueAction> => ({
    applied: 1,
    skipped: 0,
    failed: 0,
  })
)
jest.mock("@/lib/issues/service", () => {
  const actual = jest.requireActual("@/lib/issues/service")
  return {
    ...actual,
    resolveIssue: (ref: string) => mockResolve(ref),
    createIssueRecord: (req: unknown) => mockCreate(req),
    queryIssues: (q: unknown) => mockQuery(q),
    applyIssueAction: (...a: Parameters<typeof mockApply>) => mockApply(...a),
    holdIssueCompletionRecord: (...a: unknown[]) => mockHoldRecord(...a),
    releaseIssueCompletionHoldRecord: (...a: unknown[]) => mockReleaseRecord(...a),
    resetIssueCompletionHoldAcceptanceRecord: (...a: unknown[]) => mockResetAcceptanceRecord(...a),
    acceptIssueCompletionFromDecisionRecord: (...a: unknown[]) => mockAcceptRecord(...a),
    resolveIssueProject: (ref: string) => mockResolveProject(ref),
  }
})
const mockHoldRecord = jest.fn(async (..._a: unknown[]) => "held")
const mockReleaseRecord = jest.fn(async (..._a: unknown[]) => true)
const mockResetAcceptanceRecord = jest.fn(async (..._a: unknown[]) => true)
const mockAcceptRecord = jest.fn(async (..._a: unknown[]): Promise<{ at: number } | "no-hold"> => ({
  at: 42,
}))
const mockResolveProject = jest.fn(async (_ref: string): Promise<unknown> => undefined)
const mockListDecisions = jest.fn(async (_runId: string): Promise<unknown[]> => [])
jest.mock("@/lib/execution/delivery-decision", () => ({
  listDeliveryDecisions: (runId: string) => mockListDecisions(runId),
}))
const mockMatchesRevision = jest.fn(
  async (_input: { changesetId: string; rootId: string; expectedRevision: string }) => true
)
const mockLoadPort = jest.fn(async (id: string): Promise<unknown> =>
  id === "changeset-acceptance" ? { matchesRevision: mockMatchesRevision } : null
)
// The verdict itself is real (`acceptance-scope.ts`); only the issue's scope is told.
const mockScopeRevision = jest.fn(async (_row: unknown): Promise<number | undefined> => undefined)
jest.mock("@/lib/db/issue-acceptance-scope", () => ({
  ...jest.requireActual("@/lib/db/issue-acceptance-scope"),
  currentScopeRevision: (row: unknown) => mockScopeRevision(row),
}))
jest.mock("@/lib/modules/ports", () => ({
  loadPort: (id: string) => mockLoadPort(id),
}))
const mockRequireRoot = jest.fn(
  async (
    _plugin: string,
    rootId: string
  ): Promise<{
    id: string
    status: string
    completionObligation?: { closed?: { kind: string; ref: string } }
  }> => {
    if (rootId === "root-1" || rootId === "root-done" || rootId === "root-cancelled") {
      const status =
        rootId === "root-done" ? "completed" : rootId === "root-cancelled" ? "cancelled" : "running"
      return { id: rootId, status }
    }
    throw new Error(`'${rootId}' is not one of this plugin's execution roots`)
  }
)
jest.mock("./execution-roots-api", () => ({
  getOwnedExecutionRoot: async (plugin: string, rootId: string) => {
    try {
      return await mockRequireRoot(plugin, rootId)
    } catch {
      return undefined
    }
  },
  requireOwnedExecutionRoot: (plugin: string, rootId: string) => mockRequireRoot(plugin, rootId),
}))
class MockIssueRunRefusedError extends Error {
  constructor(
    readonly reason: string,
    readonly detail?: string
  ) {
    super(reason)
  }
}
const mockStartOnce = jest.fn(async (..._a: unknown[]): Promise<unknown> => undefined)
const mockCancelRun = jest.fn(async (_id: string): Promise<unknown> => undefined)
const mockLoadTarget = jest.fn(async (id: string): Promise<unknown> => ({ issue: { id } }))
jest.mock("@/lib/issues/run/registry", () => ({
  IssueRunRefusedError: MockIssueRunRefusedError,
  loadIssueRunTarget: (id: string) => mockLoadTarget(id),
  issueRunInputDigest: (target: unknown) => `digest:${JSON.stringify(target)}`,
  startIssueRunOnce: (...a: unknown[]) => mockStartOnce(...a),
  cancelIssueRun: (id: string) => mockCancelRun(id),
}))
const mockGetRun = jest.fn(async (_id: string): Promise<unknown> => undefined)
const mockListRuns = jest.fn(async (_q: unknown): Promise<unknown[]> => [])
jest.mock("@/lib/db/issue-runs", () => ({
  getIssueRun: (id: string) => mockGetRun(id),
  listIssueRuns: (q: unknown) => mockListRuns(q),
}))
const mockGetBundle = jest.fn(async (_id: string): Promise<unknown> => null)
jest.mock("@/lib/task-workspace/client", () => ({
  getWorkspaceBundle: (id: string) => mockGetBundle(id),
}))
const mockListEvents = jest.fn(async (_q: unknown) => [{ id: "e1" }])
jest.mock("@/lib/db/issue-events", () => ({ listIssueEvents: (q: unknown) => mockListEvents(q) }))
jest.mock("@/lib/issues/sync/apply", () => ({
  ensureIssueLabels: async (names: readonly string[]) =>
    names.map((name) => ({ id: `l:${name}`, name })),
}))
jest.mock("@/lib/db/labels", () => ({ listLabels: async () => [{ id: "l:bug", name: "Bug" }] }))
const mockRegister = jest.fn((_p: unknown) => () => {})
jest.mock("@/lib/issues/sync/registry", () => ({
  registerIssueSyncProvider: (p: unknown) => mockRegister(p),
}))
const guarded = jest.fn()
const mockHasWrite = jest.fn(() => true)
jest.mock("./sync-api", () => ({
  assertSyncConnection: jest.fn(async (_id, _ref, check) => check()),
}))
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => ({ check: (...args: unknown[]) => mockHasWrite(...(args as [])) }),
  createGuardedAPI: (_id: string, api: unknown, map: Record<string, string>) => {
    guarded(map)
    return api
  },
}))

import { emitIssueEvent } from "@/lib/issues/event-bus"
import type { IssueEvent } from "@cognia/plugin-contract/types/issues/index"
import type { IssueRunRefusalReason } from "@/lib/issues/run/types"
import { createIssuesAPI, pluginIssueActor, type PluginIssueRunRefusalReason } from "./issues-api"
import { assertSyncConnection } from "./sync-api"

const issue = { id: "i1", identifier: "MERC-1", projectId: "w1", externalKeys: ["k"] }

beforeEach(() => {
  jest.clearAllMocks()
  mockHasWrite.mockReturnValue(true)
  mockResolve.mockResolvedValue(issue)
  jest.mocked(assertSyncConnection).mockImplementation(async (_id, _ref, check) => check())
})

describe("createIssuesAPI", () => {
  it("retries authorization on prepare after the same connection's grant is restored", async () => {
    let granted = false
    jest.mocked(assertSyncConnection).mockImplementation(async (_id, _ref, check) => {
      check()
      if (!granted) throw new Error("Sync consumer grant required")
    })
    const api = createIssuesAPI("restored", {
      id: "restored",
      issueSyncProviders: [{ id: "tracker", label: "Tracker", schemaVersion: 1 }],
    })
    const pull = jest.fn(async () => ({ items: [], notModified: true }))
    api.registerSyncProvider({
      id: "tracker",
      label: "Tracker",
      connectionRef: "same-connection" as never,
      pullFields: [],
      pushFields: [],
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object", properties: {} },
        describe: () => ({ key: "a", label: "A" }),
      },
      pull,
    })
    const registered = mockRegister.mock
      .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
    const binding = { resource: { kind: "plugin" } } as never
    await expect(registered.prepare!(binding)).rejects.toThrow(/grant/)
    granted = true
    const prepared = await registered.prepare!(binding)
    expect(prepared.connectionRef).toBe("same-connection")
    await expect(prepared.provider.pull(binding, {})).resolves.toMatchObject({ notModified: true })
    expect(pull).toHaveBeenCalledTimes(1)
    expect(mockRegister).toHaveBeenCalledTimes(1)
  })
  it("grant-checks an immutable connection before registration execution and every read", async () => {
    const api = createIssuesAPI("bound", {
      id: "bound",
      issueSyncProviders: [{ id: "tracker", label: "Tracker", schemaVersion: 1 }],
    })
    const input = {
      id: "tracker",
      label: "Tracker",
      connectionRef: "connection" as never,
      pullFields: [],
      pushFields: [],
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object" as const, properties: {} },
        describe: () => ({ key: "a", label: "A" }),
      },
      pull: jest.fn(async () => ({ items: [], notModified: true })),
      pullPage: jest.fn(async () => ({ items: [], cursor: "next" })),
      confirmDeparted: jest.fn(async () => ["one"]),
      push: jest.fn(async () => ({ status: "applied" as const })),
      create: jest.fn(async () => ({ provider: "tracker", externalId: "one" })),
    }
    api.registerSyncProvider(input)
    const registered = mockRegister.mock
      .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
    input.connectionRef = "changed" as never
    expect(registered.connectionRef).toBe("connection")
    expect(() => Object.assign(registered, { connectionRef: "changed" })).toThrow()
    const b = { resource: { kind: "plugin" } } as never
    expect((await registered.prepare!(b)).connectionRef).toBe("connection")
    expect(assertSyncConnection).toHaveBeenCalledWith("bound", "connection", expect.any(Function))
    input.pull.mockImplementationOnce(async (...args: unknown[]) => {
      const pluginBinding = args[0] as { connectionRef?: string }
      pluginBinding.connectionRef = "other-granted-ref"
      return { items: [], notModified: true }
    })
    const stableBinding = { connectionRef: "connection", resource: { kind: "plugin" } } as never
    await expect(registered.pull(stableBinding, {})).rejects.toThrow()
    expect(stableBinding).toMatchObject({ connectionRef: "connection" })
    input.pull.mockClear()
    jest.mocked(assertSyncConnection).mockRejectedValue(new Error("Sync consumer grant required"))
    await expect(registered.pull(b, {})).rejects.toThrow(/grant/)
    expect(input.pull).not.toHaveBeenCalled()
    await expect(registered.pullPage!(b, { mode: "full" })).rejects.toThrow(/grant/)
    await expect(registered.confirmDeparted!(b, ["one"], {})).rejects.toThrow(/grant/)
    await expect(
      registered.push!(b, {} as never, {}, {} as never, {
        by: { kind: "human" },
        idempotencyKey: "one",
      })
    ).rejects.toThrow(/grant/)
    await expect(registered.create!(b, {} as never)).rejects.toThrow(/grant/)
    expect(input.pullPage).not.toHaveBeenCalled()
    expect(input.confirmDeparted).not.toHaveBeenCalled()
    expect(input.push).not.toHaveBeenCalled()
    expect(input.create).not.toHaveBeenCalled()
  })
  it("gates every method, reads and subscriptions on issue:read, the rest on issue:write", () => {
    const api = createIssuesAPI("p")
    const map = guarded.mock.calls[0][0] as Record<string, string>
    expect(Object.keys(map).sort()).toEqual(Object.keys(api).sort())
    expect(map.get).toBe("issue:read")
    expect(map.onEvent).toBe("issue:read")
    expect(map.create).toBe("issue:write")
    expect(map.registerSyncProvider).toBe("issue:write")
  })

  it("stamps the plugin as the actor on creates and actions", async () => {
    const api = createIssuesAPI("acme")
    const created = await api.create({ title: "x" })
    expect(mockCreate).toHaveBeenCalledWith({ title: "x", by: pluginIssueActor("acme") })
    expect("externalKeys" in created).toBe(false)
    await api.comment("MERC-1", " hi ")
    expect(mockApply).toHaveBeenCalledWith(
      issue,
      { kind: "comment", body: "hi" },
      pluginIssueActor("acme")
    )
  })

  it("turns a patch into ordered board actions and sums the outcomes", async () => {
    const api = createIssuesAPI("p")
    mockApply.mockResolvedValueOnce({ applied: 1, skipped: 0, failed: 0 })
    mockApply.mockResolvedValueOnce({ applied: 0, skipped: 1, failed: 0 })
    const out = await api.update("MERC-1", { status: "done", cycleId: null })
    expect(mockApply.mock.calls.map((c) => (c[1] as { kind: string }).kind)).toEqual([
      "status",
      "cycle",
    ])
    expect(out).toEqual({ applied: 1, skipped: 1, failed: 0 })
    await expect(api.update("MERC-1", {})).rejects.toThrow(/Nothing/)
    await expect(api.update("MERC-1", { status: "closed" })).rejects.toThrow(/status/)
  })

  it("stages and triages through board actions, refusing illegal values", async () => {
    const api = createIssuesAPI("p")
    await api.update("MERC-1", { stage: 2, triage: "pending" })
    await api.update("MERC-1", { stage: null, triage: null })
    expect(mockApply.mock.calls.map((c) => c[1])).toEqual([
      { kind: "stage", to: 2 },
      { kind: "triage", to: "pending" },
      { kind: "stage", to: null },
      { kind: "triage", to: null },
    ])
    mockApply.mockClear()
    await expect(api.update("MERC-1", { stage: 0 })).rejects.toThrow(/Stage/)
    await expect(api.update("MERC-1", { triage: "later" as unknown as "pending" })).rejects.toThrow(
      /triage/
    )
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("refuses a malformed action from plugin code before anything applies", async () => {
    const api = createIssuesAPI("p")
    await expect(api.assign("MERC-1", { kind: "robot", id: "r" } as never)).rejects.toThrow(
      /invalid to/
    )
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("returns null for an unknown ref on get, and throws on writes", async () => {
    const api = createIssuesAPI("p")
    mockResolve.mockResolvedValue(undefined)
    expect(await api.get("MERC-404")).toBeNull()
    await expect(api.assign("MERC-404", null)).rejects.toThrow(/No issue/)
  })

  it("labels by name, reads the trail newest first, and registers a sync provider", async () => {
    const api = createIssuesAPI("p", {
      id: "p",
      issueSyncProviders: [{ id: "acme-tracker", label: "Acme", schemaVersion: 1 }],
    })
    await api.label("MERC-1", { add: ["Docs"], remove: ["bug"] })
    expect(mockApply.mock.calls.map((c) => c[1])).toEqual([
      { kind: "addLabel", labelId: "l:Docs" },
      { kind: "removeLabel", labelId: "l:bug" },
    ])
    await api.listEvents("MERC-1", 5)
    expect(mockListEvents).toHaveBeenCalledWith({ issueId: "i1", descending: true, limit: 5 })
    const provider = {
      id: "acme-tracker",
      label: "Acme",
      pullFields: [],
      pushFields: [],
      resource: {
        label: "Acme",
        schemaVersion: 1,
        schema: { type: "object" as const, properties: {} },
        describe: () => ({ key: "a", label: "a" }),
      },
      pull: async () => ({ items: [], notModified: true }),
    }
    api.registerSyncProvider(provider)
    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "plugin:p/acme-tracker",
        resource: expect.objectContaining({ kind: "plugin" }),
      })
    )
    expect(() => api.registerSyncProvider({ ...provider, id: "undeclared" })).toThrow(/declared/)
    expect(() => api.registerSyncProvider({ id: " " } as never)).toThrow(/id/)
    mockHasWrite.mockReturnValue(false)
    expect(() => api.registerSyncProvider(provider)).toThrow(/issue:write/)
    mockHasWrite.mockReturnValue(true)
    expect(() =>
      api.registerSyncProvider({
        ...provider,
        resource: { ...provider.resource, schemaVersion: 2 },
      })
    ).toThrow(/manifest/)
    expect(() =>
      api.registerSyncProvider({
        ...provider,
        resource: {
          ...provider.resource,
          schema: { type: "object", properties: { connectionRef: { type: "string" } } },
        },
      })
    ).toThrow(/portable/)
  })

  it("delivers bus events to a subscriber until disposed", () => {
    const api = createIssuesAPI("p")
    const seen: string[] = []
    const off = api.onEvent((e) => seen.push(e.id), { kinds: ["commented"] })
    const event = {
      id: "e1",
      issueId: "i1",
      kind: "commented",
      ts: 1,
      payload: { kind: "commented" },
    } as unknown as IssueEvent
    emitIssueEvent(event)
    emitIssueEvent({ ...event, id: "e2", kind: "created" } as IssueEvent)
    off()
    emitIssueEvent({ ...event, id: "e3" })
    expect(seen).toEqual(["e1"])
  })

  it("drops results when issue:write is revoked during pull or push", async () => {
    const api = createIssuesAPI("revoked", {
      id: "revoked",
      issueSyncProviders: [{ id: "tracker", label: "Tracker", schemaVersion: 1 }],
    })
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    api.registerSyncProvider({
      id: "tracker",
      label: "Tracker",
      pullFields: [],
      pushFields: [],
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object", properties: {} },
        describe: () => ({ key: "a", label: "A" }),
      },
      pull: async () => {
        await pending
        return { items: [], notModified: true }
      },
      completeFullScan: true,
      fullScanOnly: true,
      pullPage: async () => {
        await pending
        return { items: [], cursor: "next" }
      },
      confirmDeparted: async () => {
        await pending
        return ["removed"]
      },
      push: async () => {
        await pending
        return { status: "applied", remoteUpdatedAt: 9999 }
      },
    })
    const registered = mockRegister.mock
      .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
    const pulled = registered.pull({} as never, {})
    const paged = registered.pullPage!({} as never, { mode: "full" })
    const confirmed = registered.confirmDeparted!({} as never, ["removed"], {})
    const pushed = registered.push!({} as never, {} as never, {}, {} as never, {
      idempotencyKey: "test",
      by: { kind: "human" },
    })
    mockHasWrite.mockReturnValue(false)
    finish()
    await expect(pulled).rejects.toThrow(/issue:write/)
    await expect(paged).rejects.toThrow(/issue:write/)
    await expect(confirmed).rejects.toThrow(/issue:write/)
    await expect(pushed).rejects.toThrow(/issue:write/)
  })

  it("drops paged results after cancellation or provider disposal", async () => {
    const api = createIssuesAPI("paged", {
      id: "paged",
      issueSyncProviders: [{ id: "tracker", label: "Tracker", schemaVersion: 1 }],
    })
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const input = {
      id: "tracker",
      label: "Tracker",
      pullFields: [],
      pushFields: [],
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object" as const, properties: {} },
        describe: () => ({ key: "one", label: "One" }),
      },
      pull: async () => ({ items: [], notModified: true }),
      pullPage: jest.fn(async () => {
        await pending
        return { items: [], cursor: "next" }
      }),
      confirmDeparted: jest.fn(async () => {
        await pending
        return ["removed"]
      }),
      completeFullScan: true,
      fullScanOnly: true,
    }
    const dispose = api.registerSyncProvider(input)
    const registered = mockRegister.mock
      .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
    const controller = new AbortController()
    const cancelled = registered.pullPage!({} as never, { mode: "full", signal: controller.signal })
    const cancelledConfirmation = registered.confirmDeparted!({} as never, ["removed"], {
      signal: controller.signal,
    })
    controller.abort()
    finish()
    await expect(cancelled).rejects.toThrow()
    await expect(cancelledConfirmation).rejects.toThrow()
    await expect(
      registered.pullPage!({} as never, { mode: "full", signal: controller.signal })
    ).rejects.toThrow()
    expect(input.pullPage).toHaveBeenCalledTimes(1)
    await expect(
      registered.confirmDeparted!({} as never, ["removed"], { signal: controller.signal })
    ).rejects.toThrow()
    expect(input.confirmDeparted).toHaveBeenCalledTimes(1)
    dispose()
    await expect(registered.pullPage!({} as never, { mode: "full" })).rejects.toThrow(/issue:write/)
    await expect(registered.confirmDeparted!({} as never, ["removed"], {})).rejects.toThrow(
      /issue:write/
    )
    expect(registered).toMatchObject({ completeFullScan: true, fullScanOnly: true })
    expect(() => api.registerSyncProvider({ ...input, pullPage: undefined })).toThrow(/descriptor/)
    expect(() => api.registerSyncProvider({ ...input, confirmDeparted: true } as never)).toThrow(
      /descriptor/
    )
  })
})

it("keeps refusing an unvouched write on a host with no page to ask in", async () => {
  // The headless host makes a `window` of the global, but it has no document.
  const host = globalThis as { window?: unknown }
  host.window = globalThis
  try {
    expect(typeof document).toBe("undefined")
    jest.mocked(assertPersonalSink).mockRejectedValueOnce(new Error("withheld"))
    await expect(createIssuesAPI("p").create({ title: "x" })).rejects.toThrow("withheld")
    expect(mockCreate).not.toHaveBeenCalled()
  } finally {
    delete host.window
  }
})

it("projects portable sync options instead of leaking Host admission to plugin callbacks", async () => {
  const pull = jest.fn(async () => {
    expect(pluginExecutionContext("p")?.localAuthorization).toBe(LOCAL_PERSON_RUN)
    return { items: [], notModified: true }
  })
  const push = jest.fn(async (..._args: unknown[]) => ({ status: "applied" as const }))
  const create = jest.fn(async (..._args: unknown[]) => ({ provider: "p", externalId: "1" }))
  createIssuesAPI("p", {
    id: "p",
    issueSyncProviders: [{ id: "private", label: "Private", schemaVersion: 1 }],
  }).registerSyncProvider({
    id: "private",
    label: "Private",
    pullFields: [],
    pushFields: [],
    resource: {
      label: "Private",
      schemaVersion: 1,
      schema: { type: "object", properties: {} },
      describe: () => ({ key: "private", label: "Private" }),
    },
    pull,
    push,
    create,
  } as never)
  const wrapped = mockRegister.mock
    .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  await wrapped.pull({} as never, { credentialContext, full: true })
  await wrapped.push!({} as never, {} as never, {}, {} as never, {
    idempotencyKey: "k",
    by: { kind: "agent" },
    credentialContext,
  })
  await wrapped.create!({} as never, {} as never, credentialContext)
  expect(pull).toHaveBeenCalledWith({}, { full: true, since: undefined, signal: undefined })
  expect(push.mock.calls[0]).toHaveLength(5)
  expect(push.mock.calls[0][4]).not.toHaveProperty("credentialContext")
  expect(create.mock.calls[0]).toHaveLength(2)
})
import { pluginExecutionContext } from "../core/invocation-identity"

it("fences cursor and departure callbacks with operation identity and hides Host proof", async () => {
  const { HOST_BACKGROUND, bindPluginContextCallbacks } =
    await import("../core/invocation-identity")
  const seen: unknown[] = []
  const pullPage = jest.fn(async (..._args: unknown[]) => {
    seen.push(pluginExecutionContext("cursor-owner"))
    await Promise.resolve()
    seen.push(pluginExecutionContext("cursor-owner"))
    return { items: [], cursor: "next" }
  })
  const confirmDeparted = jest.fn(async (..._args: unknown[]) => {
    seen.push(pluginExecutionContext("cursor-owner"))
    return []
  })
  bindPluginContextCallbacks(
    "cursor-owner",
    createIssuesAPI("cursor-owner", {
      id: "cursor-owner",
      issueSyncProviders: [{ id: "private", label: "Private", schemaVersion: 1 }],
    })
  ).registerSyncProvider({
    id: "private",
    label: "Private",
    pullFields: [],
    pushFields: [],
    resource: {
      label: "Private",
      schemaVersion: 1,
      schema: { type: "object", properties: {} },
      describe: () => ({ key: "private", label: "Private" }),
    },
    pull: async () => ({ items: [], notModified: true }),
    pullPage,
    confirmDeparted,
  } as never)
  const wrapped = mockRegister.mock
    .calls[0][0] as import("@/lib/issues/sync/types").IssueSyncProvider
  const credentialContext = { sessionId: "s", executionRunId: "exact-run" }
  await wrapped.pullPage!({} as never, { mode: "full", credentialContext })
  await wrapped.confirmDeparted!({} as never, [], { credentialContext })
  expect(seen).toEqual([credentialContext, credentialContext, credentialContext])
  expect(pullPage.mock.calls[0][1]).not.toHaveProperty("credentialContext")
  expect(confirmDeparted.mock.calls[0][2]).not.toHaveProperty("credentialContext")
  seen.length = 0
  await wrapped.pullPage!({} as never, { mode: "full", executionRunId: "forged" } as never)
  expect(seen).toEqual([HOST_BACKGROUND, HOST_BACKGROUND])
  expect(pluginExecutionContext("cursor-owner")).toBeUndefined()
})

describe("runs and completion holds (ADR-0264 §7)", () => {
  const run = (over: Record<string, unknown> = {}) => ({
    id: "run-1",
    issueId: "i1",
    projectId: "w1",
    adapterId: "agent-task",
    kind: "agent-task",
    targetId: "t",
    status: "running",
    by: pluginIssueActor("acme"),
    startedAt: 1,
    updatedAt: 2,
    artifacts: [{ label: "Report", href: "https://example.com/r" }],
    parentRunId: "root-1",
    requestKey: "plugin:acme:deliver-1",
    ...over,
  })

  it("mirrors the tracker's refusal reasons exactly", () => {
    // Fails to compile when a reason is added on one side only.
    const same: [IssueRunRefusalReason] extends [PluginIssueRunRefusalReason]
      ? [PluginIssueRunRefusalReason] extends [IssueRunRefusalReason]
        ? true
        : false
      : false = true
    expect(same).toBe(true)
  })

  it("gates starts and cancels on agent:dispatch and holds on agent:control", () => {
    createIssuesAPI("acme")
    const map = guarded.mock.calls[0][0] as Record<string, unknown>
    expect(map.startRun).toEqual(["issue:write", "agent:dispatch"])
    expect(map.cancelRun).toEqual(["issue:write", "agent:dispatch"])
    expect(map.getRun).toBe("issue:read")
    expect(map.listRuns).toBe("issue:read")
    expect(map.holdCompletion).toEqual(["issue:write", "agent:control"])
    expect(map.releaseCompletion).toEqual(["issue:write", "agent:control"])
    expect(map.acceptCompletion).toEqual(["issue:write", "agent:control"])
    expect(map.getProject).toBe("issue:read")
  })

  it("starts as the plugin under its own key, joined to its root and that root's workspace", async () => {
    mockGetBundle.mockResolvedValueOnce({ bundleId: "b1", ownerRef: "root-1" })
    mockStartOnce.mockResolvedValueOnce({ run: run(), created: true })
    const result = await createIssuesAPI("acme").startRun("MERC-1", {
      engine: "agent-task",
      requestKey: " deliver-1 ",
      parentRunId: "root-1",
      workspace: { bundleId: "b1" },
      brief: "Follow the plan.",
    })
    expect(mockStartOnce).toHaveBeenCalledWith({
      issueId: "i1",
      adapterId: "agent-task",
      by: pluginIssueActor("acme"),
      origin: "plugin",
      requestKey: "plugin:acme:deliver-1",
      parentRunId: "root-1",
      workspace: { bundleId: "b1" },
      brief: "Follow the plan.",
      inputDigest: 'digest:{"issue":{"id":"i1"}}',
    })
    // Read before the workspace check waited on anything.
    expect(mockLoadTarget.mock.invocationCallOrder[0]!).toBeLessThan(
      mockGetBundle.mock.invocationCallOrder[0]!
    )
    expect(result).toEqual({
      started: true,
      created: true,
      run: {
        id: "run-1",
        issueId: "i1",
        engine: "agent-task",
        status: "running",
        startedAt: 1,
        updatedAt: 2,
        artifacts: [{ label: "Report", href: "https://example.com/r" }],
        parentRunId: "root-1",
        requestKey: "deliver-1",
      },
    })
  })

  it("answers a refusal as a result, and rethrows anything else", async () => {
    const api = createIssuesAPI("acme")
    const input = { engine: "agent-team" as const, requestKey: "k" }
    mockStartOnce.mockRejectedValueOnce(new MockIssueRunRefusedError("issue-in-triage"))
    await expect(api.startRun("MERC-1", input)).resolves.toEqual({
      started: false,
      reason: "issue-in-triage",
    })
    mockStartOnce.mockRejectedValueOnce(new MockIssueRunRefusedError("blocked", "MERC-2"))
    await expect(api.startRun("MERC-1", input)).resolves.toEqual({
      started: false,
      reason: "blocked",
      detail: "MERC-2",
    })
    mockStartOnce.mockRejectedValueOnce(new Error("engine down"))
    await expect(api.startRun("MERC-1", input)).rejects.toThrow("engine down")
  })

  it("refuses another engine, a blank key, and a parent or workspace that is not the plugin's", async () => {
    const api = createIssuesAPI("acme")
    await expect(
      api.startRun("MERC-1", { engine: "github-loop" as never, requestKey: "k" })
    ).rejects.toThrow(/agent-task/)
    await expect(api.startRun("MERC-1", { engine: "agent-task", requestKey: " " })).rejects.toThrow(
      /requestKey/
    )
    await expect(
      api.startRun("MERC-1", { engine: "agent-task", requestKey: "k", parentRunId: "foreign" })
    ).rejects.toThrow(/execution roots/)
    await expect(
      api.startRun("MERC-1", { engine: "agent-task", requestKey: "k", parentRunId: "root-done" })
    ).rejects.toThrow(/ended/)
    mockGetBundle.mockResolvedValueOnce({ bundleId: "b2", ownerRef: "root-other" })
    await expect(
      api.startRun("MERC-1", {
        engine: "agent-task",
        requestKey: "k",
        parentRunId: "root-1",
        workspace: { bundleId: "b2" },
      })
    ).rejects.toThrow(/not the workspace/)
    // A workspace always belongs to the root the run joins.
    mockGetBundle.mockResolvedValueOnce({ bundleId: "b1", ownerRef: "root-1" })
    await expect(
      api.startRun("MERC-1", {
        engine: "agent-task",
        requestKey: "k",
        workspace: { bundleId: "b1" },
      })
    ).rejects.toThrow(/not the workspace/)
    expect(mockStartOnce).not.toHaveBeenCalled()
  })

  it("joins the run the plugin was invoked under without it being a root", async () => {
    const { withPluginExecutionContext } = await import("../core/invocation-identity")
    mockStartOnce.mockResolvedValueOnce({ run: run({ parentRunId: "bot-run" }), created: true })
    await withPluginExecutionContext("acme", { executionRunId: "bot-run" }, () =>
      createIssuesAPI("acme").startRun("MERC-1", {
        engine: "agent-task",
        requestKey: "k",
        parentRunId: "bot-run",
      })
    )
    expect(mockStartOnce.mock.calls[0][0]).toMatchObject({ parentRunId: "bot-run" })
    expect(mockRequireRoot).not.toHaveBeenCalled()
  })

  it("reads any run, but shows only its own request keys", async () => {
    const api = createIssuesAPI("acme")
    mockGetRun.mockResolvedValueOnce(run({ requestKey: "plugin:other:k" }))
    const read = await api.getRun("run-1")
    expect(read).toMatchObject({ id: "run-1" })
    expect(read).not.toHaveProperty("requestKey")
    expect(await api.getRun("missing")).toBeNull()
    mockListRuns.mockResolvedValueOnce([run(), run({ id: "run-0", requestKey: undefined })])
    const listed = await api.listRuns("MERC-1", { activeOnly: true })
    expect(mockListRuns).toHaveBeenCalledWith({ issueId: "i1", activeOnly: true })
    expect(listed.map((row) => [row.id, row.requestKey])).toEqual([
      ["run-1", "deliver-1"],
      ["run-0", undefined],
    ])
  })

  it("cancels only the runs it started", async () => {
    const api = createIssuesAPI("acme")
    mockGetRun.mockResolvedValueOnce(run())
    mockCancelRun.mockResolvedValueOnce(run({ status: "cancelled", endedAt: 3 }))
    expect(await api.cancelRun("run-1")).toMatchObject({ status: "cancelled", endedAt: 3 })
    // A run the engine had not accepted yet stays active until the Host stops it.
    mockGetRun.mockResolvedValueOnce(run())
    mockCancelRun.mockResolvedValueOnce(run({ status: "queued" }))
    expect(await api.cancelRun("run-1")).toMatchObject({ status: "queued" })
    mockGetRun.mockResolvedValueOnce(run())
    mockCancelRun.mockResolvedValueOnce(undefined)
    expect(await api.cancelRun("run-1")).toBeNull()
    mockGetRun.mockResolvedValueOnce(run({ requestKey: undefined, by: { kind: "human" } }))
    await expect(api.cancelRun("run-1")).rejects.toThrow(/not started by this plugin/)
    mockGetRun.mockResolvedValueOnce(undefined)
    await expect(api.cancelRun("gone")).rejects.toThrow(/No issue run/)
    expect(mockCancelRun).toHaveBeenCalledTimes(3)
  })

  it("holds and releases completion only for its own going roots", async () => {
    const api = createIssuesAPI("acme")
    expect(await api.holdCompletion("MERC-1", { rootId: "root-1", profile: " merged " })).toBe(
      "held"
    )
    expect(mockHoldRecord).toHaveBeenCalledWith("i1", { rootRunId: "root-1", profile: "merged" })
    await expect(
      api.holdCompletion("MERC-1", { rootId: "root-done", profile: "merged" })
    ).rejects.toThrow(/ended/)
    await expect(
      api.holdCompletion("MERC-1", { rootId: "foreign", profile: "merged" })
    ).rejects.toThrow(/execution roots/)
    expect(await api.releaseCompletion("MERC-1", "root-done")).toBe(true)
    expect(mockReleaseRecord).toHaveBeenCalledWith("i1", "root-done")
    await expect(api.releaseCompletion("MERC-1", "foreign")).rejects.toThrow(/execution roots/)
  })

  const decision = (over: Record<string, unknown> = {}, outcome: Record<string, unknown> = {}) => ({
    id: "dd-1",
    runId: "root-1",
    type: "delivery_decision",
    status: "approved",
    createdAt: 1,
    title: "Accept MERC-1",
    deliveryDecision: {
      kind: "acceptance",
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: "abc123",
      outcome: {
        outcome: "approve",
        at: 5,
        by: { principalId: "p-1", displayName: "Ada" },
        ...outcome,
      },
    },
    ...over,
  })

  it("satisfies a hold with the acceptance a person recorded on its own root", async () => {
    mockListDecisions.mockResolvedValueOnce([decision()])
    const result = await createIssuesAPI("acme").acceptCompletion("MERC-1", {
      rootId: "root-1",
      decisionId: " dd-1 ",
    })
    expect(result).toEqual({ outcome: "accepted", at: 42 })
    expect(mockListDecisions).toHaveBeenCalledWith("root-1")
    expect(mockAcceptRecord).toHaveBeenCalledWith("i1", {
      rootRunId: "root-1",
      decisionId: "dd-1",
      digest: "abc123",
      label: "Accept MERC-1",
      by: { kind: "human", id: "p-1", label: "Ada" },
    })
  })

  it.each([
    ["pending", decision({ status: "pending" })],
    [
      "a plan decision",
      decision({ deliveryDecision: { ...decision().deliveryDecision, kind: "plan" } }),
    ],
    ["a revise answer", decision({ status: "denied" }, { outcome: "revise", text: "again" })],
    ["another id", decision({ id: "dd-2" })],
    [
      "the permission to publish",
      decision({
        deliveryDecision: {
          ...decision().deliveryDecision,
          subject: { kind: "changeset-publish", id: "cs-1" },
        },
      }),
    ],
  ])("refuses %s as not accepted, without touching the hold", async (_label, row) => {
    mockListDecisions.mockResolvedValueOnce([row])
    expect(
      await createIssuesAPI("acme").acceptCompletion("MERC-1", {
        rootId: "root-1",
        decisionId: "dd-1",
      })
    ).toEqual({ outcome: "refused", reason: "not_accepted" })
    expect(mockAcceptRecord).not.toHaveBeenCalled()
  })

  it("refuses an approval the issue's scope moved past, and takes its renewed one", async () => {
    const api = createIssuesAPI("acme")
    mockScopeRevision.mockResolvedValue(1)
    try {
      mockListDecisions.mockResolvedValueOnce([decision()])
      expect(
        await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })
      ).toEqual({ outcome: "refused", reason: "not_accepted" })
      expect(mockAcceptRecord).not.toHaveBeenCalled()

      const renewed = decision({
        id: "dd-1:scope-1",
        createdAt: 2,
        deliveryDecision: {
          ...decision().deliveryDecision,
          scope: { issueId: "i1", revision: 1, renews: "dd-1" },
        },
      })
      mockListDecisions.mockResolvedValueOnce([renewed, decision()])
      expect(
        await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })
      ).toEqual({ outcome: "accepted", at: 42 })
      expect(mockAcceptRecord).toHaveBeenCalledWith(
        "i1",
        expect.objectContaining({ decisionId: "dd-1:scope-1" })
      )
    } finally {
      mockScopeRevision.mockResolvedValue(undefined)
    }
  })

  it("answers no_hold when the root does not hold the issue, and refuses foreign roots", async () => {
    mockListDecisions.mockResolvedValueOnce([decision()])
    mockAcceptRecord.mockResolvedValueOnce("no-hold")
    const api = createIssuesAPI("acme")
    expect(await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })).toEqual({
      outcome: "refused",
      reason: "no_hold",
    })
    await expect(
      api.acceptCompletion("MERC-1", { rootId: "foreign", decisionId: "dd-1" })
    ).rejects.toThrow(/execution roots/)
    await expect(
      api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: " " })
    ).rejects.toThrow(/decisionId/)
  })

  it("refuses acceptCompletion when the changeset verifier rejects the revision or is unavailable", async () => {
    const api = createIssuesAPI("acme")

    mockListDecisions.mockResolvedValueOnce([decision()])
    mockMatchesRevision.mockResolvedValueOnce(false)
    expect(await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })).toEqual({
      outcome: "refused",
      reason: "not_accepted",
    })
    expect(mockMatchesRevision).toHaveBeenCalledWith({
      changesetId: "cs-1",
      rootId: "root-1",
      expectedRevision: "abc123",
    })

    mockListDecisions.mockResolvedValueOnce([decision()])
    mockLoadPort.mockResolvedValueOnce(null)
    expect(await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })).toEqual({
      outcome: "refused",
      reason: "not_accepted",
    })
    expect(mockAcceptRecord).not.toHaveBeenCalled()
  })

  it("refuses acceptCompletion when the execution root is already terminal or its obligation closed", async () => {
    const api = createIssuesAPI("acme")

    mockListDecisions.mockResolvedValueOnce([decision({ runId: "root-cancelled" })])
    expect(
      await api.acceptCompletion("MERC-1", { rootId: "root-cancelled", decisionId: "dd-1" })
    ).toEqual({
      outcome: "refused",
      reason: "not_accepted",
    })

    mockRequireRoot.mockResolvedValueOnce({
      id: "root-1",
      status: "running",
      completionObligation: { closed: { kind: "manual-report", ref: "other" } },
    })
    mockListDecisions.mockResolvedValueOnce([decision()])
    expect(await api.acceptCompletion("MERC-1", { rootId: "root-1", decisionId: "dd-1" })).toEqual({
      outcome: "refused",
      reason: "not_accepted",
    })
    expect(mockAcceptRecord).not.toHaveBeenCalled()
  })

  it("reads an issue's project by id or key", async () => {
    const project = { id: "ip-1", key: "MERC", status: "paused" }
    mockResolveProject.mockResolvedValueOnce(project)
    const api = createIssuesAPI("acme")
    expect(await api.getProject("merc")).toBe(project)
    expect(mockResolveProject).toHaveBeenCalledWith("merc")
    expect(await api.getProject("nope")).toBeNull()
  })

  it("validates every field in a multi-field update before writing and applies valid siblings when done is skipped (R2-M7)", async () => {
    const row = { id: "i1", identifier: "MERC-1", status: "in_review" }
    mockResolve.mockResolvedValue(row)
    mockApply.mockClear()

    // Malformed sibling field throws before any action applies.
    await expect(
      createIssuesAPI("acme").update("MERC-1", {
        title: "New",
        dueDate: "not-a-number" as unknown as number,
        status: "done",
      })
    ).rejects.toThrow()
    expect(mockApply).not.toHaveBeenCalled()

    // Valid multi-field patch applies title and skips only refused status: done.
    mockApply
      .mockResolvedValueOnce({ applied: 1, skipped: 0, failed: 0 })
      .mockResolvedValueOnce({ applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" })
    const out = await createIssuesAPI("acme").update("MERC-1", {
      title: "Updated title",
      status: "done",
    })
    expect(out).toEqual({ applied: 1, skipped: 1, failed: 0, reason: "acceptance-required" })
  })
})
