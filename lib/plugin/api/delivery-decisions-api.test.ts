/**
 * `ctx.deliveryDecisions`: the owner checks in front of the Host's delivery
 * decisions and the view a plugin reads. The decision store itself is pinned
 * by `lib/execution/delivery-decision.test.ts`.
 */
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

const guarded = jest.fn()
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  createGuardedAPI: (_id: string, api: unknown, map: Record<string, string>) => {
    guarded(map)
    return api
  },
}))
const mockRequireRoot = jest.fn(async (_plugin: string, rootId: string) => {
  if (rootId !== "root-1")
    throw new Error(`'${rootId}' is not one of this plugin's execution roots`)
  return { id: "root-1", status: "running" }
})
jest.mock("./execution-roots-api", () => ({
  requireOwnedExecutionRoot: (plugin: string, rootId: string) => mockRequireRoot(plugin, rootId),
}))
const mockGetInstallation = jest.fn(async (_id: string): Promise<unknown> => undefined)
jest.mock("@/lib/db/bot-installations", () => ({
  getBotInstallation: (id: string) => mockGetInstallation(id),
}))
const mockRequest = jest.fn(async (_input: unknown): Promise<unknown> => undefined)
const mockGet = jest.fn(async (_runId: string, _key: string): Promise<unknown> => undefined)
const mockList = jest.fn(async (_runId: string): Promise<unknown[]> => [])
const mockExpire = jest.fn(async (_runId: string, _key: string): Promise<boolean> => true)
jest.mock("@/lib/execution/delivery-decision", () => ({
  requestDeliveryDecision: (input: unknown) => mockRequest(input),
  getDeliveryDecision: (runId: string, key: string) => mockGet(runId, key),
  listDeliveryDecisions: (runId: string) => mockList(runId),
  expireDeliveryDecision: (runId: string, key: string) => mockExpire(runId, key),
}))

const mockShow = jest.fn((_request: unknown) => true)
jest.mock("@/lib/execution/delivery-decision-request", () => ({
  requestDeliveryDecisionAnswer: (request: unknown) => mockShow(request),
}))

import { createDeliveryDecisionsAPI, pluginDeliveryDecisionView } from "./delivery-decisions-api"

const NOTIFY = {
  installationId: "boti_1",
  eventType: "acme.decision.answered",
  correlationKey: "decision:plan-1",
}

function row(over: Partial<ExecutionRunInterrupt> = {}): ExecutionRunInterrupt {
  return {
    id: "delivery-decision:root-1:plan-1",
    runId: "root-1",
    type: "delivery_decision",
    status: "pending",
    title: "Approve the plan",
    expiresAt: 5_000,
    createdAt: 1_000,
    deliveryDecision: {
      kind: "plan",
      subject: { kind: "plan", id: "p1" },
      subjectRevision: "r1",
      notify: NOTIFY,
    },
    ...over,
  }
}

const input = {
  rootId: "root-1",
  requestKey: "plan-1",
  kind: "plan" as const,
  subject: { kind: "plan", id: "p1" },
  subjectRevision: "r1",
  title: "Approve the plan",
  notify: NOTIFY,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetInstallation.mockResolvedValue({
    id: "boti_1",
    definitionSource: "plugin",
    definitionId: "acme:delivery",
    status: "enabled",
  })
})

describe("pluginDeliveryDecisionView", () => {
  it("names the plugin's key, the due time and whether it is overdue", () => {
    expect(pluginDeliveryDecisionView(row(), 4_000)).toEqual({
      id: "delivery-decision:root-1:plan-1",
      rootId: "root-1",
      requestKey: "plan-1",
      kind: "plan",
      subject: { kind: "plan", id: "p1" },
      subjectRevision: "r1",
      title: "Approve the plan",
      status: "pending",
      dueAt: 5_000,
      overdue: false,
      createdAt: 1_000,
      notify: NOTIFY,
    })
    expect(pluginDeliveryDecisionView(row(), 6_000)?.overdue).toBe(true)
  })

  it("carries the answer without the decider, and never reads an answered one as overdue", () => {
    const answered = row({
      status: "denied",
      deliveryDecision: {
        kind: "plan",
        subject: { kind: "plan", id: "p1" },
        subjectRevision: "r1",
        outcome: { outcome: "revise", text: "Split it", at: 2_000, by: { userId: "u1" } as never },
      },
    })
    const view = pluginDeliveryDecisionView(answered, 9_000)
    expect(view?.overdue).toBe(false)
    expect(view?.outcome).toEqual({
      outcome: "revise",
      text: "Split it",
      at: 2_000,
      notified: false,
    })
    expect(view).not.toHaveProperty("notify")
  })

  it("reads nothing else as a delivery decision", () => {
    expect(pluginDeliveryDecisionView(row({ type: "tool_approval" }))).toBeNull()
    expect(pluginDeliveryDecisionView(row({ deliveryDecision: undefined }))).toBeNull()
  })
})

describe("createDeliveryDecisionsAPI", () => {
  it("gates every method on agent:control, and opening a dialog on extension:ui too", () => {
    const api = createDeliveryDecisionsAPI("acme")
    const map = guarded.mock.calls[0][0] as Record<string, string | string[]>
    expect(Object.keys(map).sort()).toEqual(Object.keys(api).sort())
    const { open, ...rest } = map
    expect(new Set(Object.values(rest))).toEqual(new Set(["agent:control"]))
    expect(open).toEqual(["agent:control", "extension:ui"])
  })

  it("asks on the plugin's own root and notifies its own installation", async () => {
    mockRequest.mockResolvedValueOnce({ outcome: "requested", interrupt: row() })
    const result = await createDeliveryDecisionsAPI("acme").request({ ...input, dueAt: 5_000 })
    expect(mockRequest).toHaveBeenCalledWith({
      runId: "root-1",
      requestKey: "plan-1",
      kind: "plan",
      subject: { kind: "plan", id: "p1" },
      subjectRevision: "r1",
      title: "Approve the plan",
      dueAt: 5_000,
      notify: NOTIFY,
    })
    expect(result).toMatchObject({ outcome: "requested", decision: { requestKey: "plan-1" } })
  })

  it("expires a pending decision on the plugin's own root (R3-M5)", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    expect(await api.expire!("root-1", " plan-1 ")).toBe(true)
    expect(mockExpire).toHaveBeenCalledWith("root-1", "plan-1")
    expect(await api.expire!("root-1", "  ")).toBe(false)
    await expect(api.expire!("foreign", "plan-1")).rejects.toThrow(/execution roots/)
  })

  it("answers a settled root as a refusal", async () => {
    mockRequest.mockResolvedValueOnce({ outcome: "refused", reason: "terminal" })
    await expect(createDeliveryDecisionsAPI("acme").request(input)).resolves.toEqual({
      outcome: "refused",
      reason: "terminal",
    })
  })

  it("refuses another plugin's root, installation or event namespace before asking", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    await expect(api.request({ ...input, rootId: "foreign" })).rejects.toThrow(/execution roots/)
    mockGetInstallation.mockResolvedValueOnce({
      id: "boti_2",
      definitionSource: "plugin",
      definitionId: "other:delivery",
      status: "enabled",
    })
    await expect(api.request(input)).rejects.toThrow(/this plugin's Bot installations/)
    mockGetInstallation.mockResolvedValueOnce({
      id: "boti_1",
      definitionSource: "plugin",
      definitionId: "acme:delivery",
      syncedFromHost: true,
    })
    await expect(api.request(input)).rejects.toThrow(/this plugin's Bot installations/)
    mockGetInstallation.mockResolvedValueOnce(undefined)
    await expect(api.request(input)).rejects.toThrow(/this plugin's Bot installations/)
    await expect(
      api.request({ ...input, notify: { ...NOTIFY, eventType: "other.decision.answered" } })
    ).rejects.toThrow(/must start with 'acme\.'/)
    await expect(
      api.request({ ...input, notify: { ...NOTIFY, eventType: "acmeX.decision" } })
    ).rejects.toThrow(/must start with 'acme\.'/)
    expect(mockRequest).not.toHaveBeenCalled()
  })

  it("asks without a notify target too", async () => {
    mockRequest.mockResolvedValueOnce({ outcome: "exists", interrupt: row() })
    const { notify: _notify, ...plain } = input
    await createDeliveryDecisionsAPI("acme").request(plain)
    expect(mockGetInstallation).not.toHaveBeenCalled()
    expect(mockRequest.mock.calls[0][0]).not.toHaveProperty("notify")
  })

  it("reads one decision and the root's list, only on its own roots", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    mockGet.mockResolvedValueOnce(row())
    expect(await api.get("root-1", "plan-1")).toMatchObject({ requestKey: "plan-1" })
    expect(mockGet).toHaveBeenCalledWith("root-1", "plan-1")
    expect(await api.get("root-1", "never")).toBeNull()
    mockList.mockResolvedValueOnce([row(), row({ id: "x", type: "tool_approval" })])
    expect((await api.list("root-1")).map((decision) => decision.id)).toEqual([
      "delivery-decision:root-1:plan-1",
    ])
    await expect(api.list("foreign")).rejects.toThrow(/execution roots/)
    await expect(api.get("foreign", "plan-1")).rejects.toThrow(/execution roots/)
  })

  it("opens the Host's answer dialog for a pending decision on its own root", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    mockGet.mockResolvedValueOnce(row())
    expect(await api.open("root-1", "plan-1")).toEqual({ opened: true })
    expect(mockShow).toHaveBeenCalledWith({
      runId: "root-1",
      interruptId: "delivery-decision:root-1:plan-1",
    })
  })

  it("says why it could not open one", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    expect(await api.open("root-1", "never")).toEqual({ opened: false, reason: "not_found" })
    mockGet.mockResolvedValueOnce(row({ status: "approved" }))
    expect(await api.open("root-1", "plan-1")).toEqual({ opened: false, reason: "answered" })
    mockGet.mockResolvedValueOnce(row())
    mockShow.mockReturnValueOnce(false)
    expect(await api.open("root-1", "plan-1")).toEqual({ opened: false, reason: "no_surface" })
    await expect(api.open("foreign", "plan-1")).rejects.toThrow(/execution roots/)
    expect(mockShow).toHaveBeenCalledTimes(1)
  })
})

describe("a voided acceptance", () => {
  const acceptance = (over: Partial<ExecutionRunInterrupt> = {}, scope = {}) =>
    row({
      id: "delivery-decision:root-1:accept-1",
      status: "approved",
      deliveryDecision: {
        kind: "acceptance",
        subject: { kind: "changeset", id: "cs-1" },
        subjectRevision: "head-1",
        outcome: { outcome: "approve", at: 2_000 },
        scope: { issueId: "i1", revision: 0, ...scope },
      },
      ...over,
    })
  const renewed = row({
    id: "delivery-decision:root-1:accept-1:scope-1",
    status: "denied",
    createdAt: 3_000,
    deliveryDecision: {
      kind: "acceptance",
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: "head-1",
      outcome: { outcome: "revise", text: "Offline first", at: 4_000 },
      scope: { issueId: "i1", revision: 1, renews: "delivery-decision:root-1:accept-1" },
    },
  })

  it("names the question the Host asked again, and its answer", async () => {
    const api = createDeliveryDecisionsAPI("acme")
    mockGet.mockResolvedValueOnce(acceptance())
    mockList.mockResolvedValueOnce([acceptance()])
    expect(await api.get("root-1", "accept-1")).not.toHaveProperty("renewal")

    mockGet.mockResolvedValueOnce(acceptance())
    mockList.mockResolvedValueOnce([renewed, acceptance()])
    const renewal = {
      decisionId: renewed.id,
      status: "denied",
      outcome: { outcome: "revise", text: "Offline first", at: 4_000 },
    }
    expect(await api.get("root-1", "accept-1")).toMatchObject({ status: "approved", renewal })

    mockList.mockResolvedValueOnce([renewed, acceptance()])
    const listed = await api.list("root-1")
    expect(listed[0]).not.toHaveProperty("renewal")
    expect(listed[1]).toMatchObject({ renewal })
  })
})
