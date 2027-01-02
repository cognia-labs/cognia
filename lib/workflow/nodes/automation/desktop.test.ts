/**
 * Tests for the canonical revision-bound desktop workflow executors.
 */

jest.mock("@/lib/automation/client", () => ({
  desktop: {
    listApps: jest.fn(),
    getAppState: jest.fn(),
    queryElements: jest.fn(),
    expandElement: jest.fn(),
    performAction: jest.fn(),
  },
}))

const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))

import { desktop } from "@/lib/automation/client"
import type {
  StepExecutionContext,
  TriggerEvent,
} from "@cognia/plugin-contract/types/workflow/visual"
import "./desktop"
import { getExecutor } from "../registry"
import { DESKTOP_SUBJECT, workflowsActingOn } from "@/lib/workflow/runtime/event-cause"

const mocks = desktop as unknown as Record<string, jest.Mock>

function makeCtx(params: Record<string, unknown> = {}): StepExecutionContext {
  return {
    runId: "r1",
    workflowId: "w1",
    stepId: "s1",
    params,
    upstream: {},
    trigger: {
      kind: "trigger.manual",
      runId: "r1",
      workflowId: "w1",
      originAt: 42,
      payload: { source: "fixture" },
    } as unknown as TriggerEvent,
    signal: new AbortController().signal,
    log: () => {},
    resolveSecret: async () => undefined,
  }
}

const callContext = {
  surface: "workflow",
  sessionKey: "w1",
  turnKey: "r1",
}

const handle = {
  sessionId: "workflow:w1:r1",
  lineageId: "lineage-1",
  revision: 2,
  index: 3,
  fingerprint: "button:Save",
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockReset()
  }
})

describe("canonical desktop workflow executors", () => {
  it("routes each node independently and never substitutes local for a bad target", async () => {
    const list = getExecutor("action.desktop.listApps", 1)!
    await list.execute(makeCtx({ target: { connectionId: "docker-2" } }))
    await list.execute(makeCtx({ target: "local" }))
    expect(mocks.listApps).toHaveBeenNthCalledWith(
      1,
      { ...callContext, sandboxConnectionId: "docker-2" },
      expect.any(AbortSignal)
    )
    expect(mocks.listApps).toHaveBeenNthCalledWith(2, callContext, expect.any(AbortSignal))
    await expect(list.execute(makeCtx({ target: { connectionId: " " } }))).rejects.toThrow()
    expect(mocks.listApps).toHaveBeenCalledTimes(2)
  })

  it("leaves the desktop to work that was given one window of it", async () => {
    const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
    const list = getExecutor("action.desktop.listApps", 1)!
    const act = getExecutor("action.desktop.performAction", 1)!
    const startedBy = (session: object, params: Record<string, unknown> = {}) => {
      getSession.mockResolvedValue({ id: "work", ...session })
      const origin = { sessionId: "work" } as StepExecutionContext["origin"]
      return { ...makeCtx({ request: {}, ...params }), origin }
    }
    for (const desktopWindow of [window, null]) {
      const refused = startedBy({ desktopWindow })
      await expect(list.execute(refused)).rejects.toThrow("limited to one window")
      await expect(act.execute(refused)).rejects.toThrow("limited to one window")
    }
    expect(mocks.listApps).not.toHaveBeenCalled()
    expect(mocks.performAction).not.toHaveBeenCalled()

    // Another computer has a mouse of its own, and other chats have no limit.
    await list.execute(
      startedBy({ desktopWindow: window }, { target: { connectionId: "docker-2" } })
    )
    await list.execute(startedBy({}))
    expect(mocks.listApps).toHaveBeenCalledTimes(2)
  })

  it("lists applications through the shared workflow call context", async () => {
    mocks.listApps.mockResolvedValueOnce([{ displayName: "TextEdit", processId: 7 }])

    const result = await getExecutor("action.desktop.listApps", 1)!.execute(makeCtx())

    expect(mocks.listApps).toHaveBeenCalledWith(callContext, expect.any(AbortSignal))
    expect(result.output).toEqual({
      apps: [{ displayName: "TextEdit", processId: 7 }],
    })
  })

  it("gets state with a stable run-scoped session by default", async () => {
    const state = { sessionId: "workflow:w1:r1", revision: 1, turnToken: "turn-1" }
    mocks.getAppState.mockResolvedValueOnce(state)

    const result = await getExecutor("action.desktop.getAppState", 1)!.execute(
      makeCtx({
        locator: { kind: "bundleId", bundleId: "com.apple.TextEdit" },
        options: { maxNodes: 500 },
      })
    )

    expect(mocks.getAppState).toHaveBeenCalledWith(
      "workflow:w1:r1",
      { kind: "bundleId", bundleId: "com.apple.TextEdit" },
      { maxNodes: 500 },
      callContext,
      expect.any(AbortSignal)
    )
    expect(result.output).toBe(state)
  })

  it("keeps the frame's size but neither its bytes nor the turn token in history", () => {
    const observes = getExecutor("action.desktop.getAppState", 1)!.observes!
    const tree = { nodes: [{ id: "n1" }] }
    const state = {
      sessionId: "s",
      revision: 1,
      turnToken: "turn-1",
      tree,
      screenshot: { bytes: "aGk=", width: 10, height: 5, capturedAt: 1, format: "png" },
    }
    expect(observes.record(state)).toEqual({
      sessionId: "s",
      revision: 1,
      tree,
      screenshot: { bytes: "", width: 10, height: 5, capturedAt: 1, format: "png" },
    })
    expect(observes.record({ ...state, screenshot: null })).toMatchObject({ screenshot: null })
  })

  it.each([
    ["listApps", true],
    ["getAppState", true],
    ["queryElements", true],
    ["expandElement", true],
    ["performAction", false],
  ])("%s is an observation a resumed run repeats: %s", (name, observed) => {
    const registration = getExecutor(`action.desktop.${name}` as never, 1)!
    expect(Boolean(registration.observes)).toBe(observed)
  })

  it("honors an explicit session id for state reads", async () => {
    mocks.getAppState.mockResolvedValueOnce({})

    await getExecutor("action.desktop.getAppState", 1)!.execute(
      makeCtx({
        sessionId: "existing-session",
        locator: { kind: "displayName", displayName: "TextEdit" },
      })
    )

    expect(mocks.getAppState).toHaveBeenCalledWith(
      "existing-session",
      { kind: "displayName", displayName: "TextEdit" },
      {},
      callContext,
      expect.any(AbortSignal)
    )
  })

  it.each([
    ["listApps", {}],
    ["getAppState", { locator: { kind: "path", path: "/a" }, options: { allowLaunch: true } }],
    ["queryElements", { sessionId: "s", lineageId: "l", revision: 1 }],
    ["expandElement", { handle }],
    ["performAction", { request: {} }],
  ])("stops %s with the step that made it", async (name, params) => {
    mocks[name].mockResolvedValueOnce({
      status: "unknown",
      delivery: { disposition: "deliveredUnverified" },
    })
    const ctx = makeCtx(params)
    await getExecutor(`action.desktop.${name}` as never, 1)!.execute(ctx)
    expect(mocks[name].mock.calls[0].at(-1)).toBe(ctx.signal)
  })

  it("requires a locator for state reads", async () => {
    await expect(getExecutor("action.desktop.getAppState", 1)!.execute(makeCtx())).rejects.toThrow(
      "requires an object 'locator'"
    )
  })

  it("queries only the specified revision lineage", async () => {
    mocks.queryElements.mockResolvedValueOnce([{ handle }])

    const result = await getExecutor("action.desktop.queryElements", 1)!.execute(
      makeCtx({
        sessionId: handle.sessionId,
        lineageId: handle.lineageId,
        revision: handle.revision,
        locator: { controlType: "AXButton" },
        limit: 20,
      })
    )

    expect(mocks.queryElements).toHaveBeenCalledWith(
      {
        sessionId: handle.sessionId,
        lineageId: handle.lineageId,
        revision: handle.revision,
      },
      { controlType: "AXButton" },
      20,
      callContext,
      expect.any(AbortSignal)
    )
    expect(result.output).toEqual({ nodes: [{ handle }] })
  })

  it("rejects an incomplete revision identity", async () => {
    await expect(
      getExecutor("action.desktop.queryElements", 1)!.execute(
        makeCtx({ sessionId: handle.sessionId, revision: handle.revision })
      )
    ).rejects.toThrow("requires sessionId, lineageId, and revision")
  })

  it("expands a handle with canonical pagination", async () => {
    const page = { nodes: [], continuationToken: "next-page" }
    mocks.expandElement.mockResolvedValueOnce(page)

    const result = await getExecutor("action.desktop.expandElement", 1)!.execute(
      makeCtx({ handle, continuationToken: "page-1", limit: 25 })
    )

    expect(mocks.expandElement).toHaveBeenCalledWith(
      handle,
      "page-1",
      25,
      callContext,
      expect.any(AbortSignal)
    )
    expect(result.output).toBe(page)
  })

  it("forwards the action envelope without translating coordinates or actions", async () => {
    const request = {
      turnToken: "turn-1",
      target: { kind: "element", handle },
      action: { kind: "click" },
      strategy: "semantic",
    }
    const actionResult = {
      status: "unknown",
      delivery: { disposition: "deliveredUnverified" },
      beforeRevision: 2,
      afterRevision: 3,
    }
    let actors: string[] = []
    mocks.performAction.mockImplementationOnce(async () => {
      actors = [...workflowsActingOn(DESKTOP_SUBJECT, Date.now())]
      return actionResult as never
    })

    const ctx = makeCtx({ request })
    const result = await getExecutor("action.desktop.performAction", 1)!.execute(ctx)

    // The step's own signal goes along: stopping the step stops the action.
    expect(mocks.performAction).toHaveBeenCalledWith(request, callContext, ctx.signal)
    expect(result.output).toEqual({ ...actionResult, outcome: "sent" })
    // The desktop trigger learns whose doing the resulting events are.
    expect(actors).toEqual(["w1"])
  })

  it.each([
    ["refused", "notDelivered", "desktop_action_not_sent"],
    ["notDelivered", "notDelivered", "desktop_action_not_sent"],
    ["unknown", "deliveryUncertain", "desktop_action_uncertain"],
  ])("fails the step on %s with %s, once", async (status, disposition, code) => {
    mocks.performAction.mockResolvedValue({ status, delivery: { disposition } })

    await expect(
      getExecutor("action.desktop.performAction", 1)!.execute(
        makeCtx({ request: { action: { kind: "click" } } })
      )
    ).rejects.toMatchObject({ code, retryable: false })
    expect(mocks.performAction).toHaveBeenCalledTimes(1)
  })
})

describe("trigger.desktop.event", () => {
  it("echoes the subscribed kinds and trigger evidence", async () => {
    const result = await getExecutor("trigger.desktop.event", 1)!.execute(
      makeCtx({ kinds: ["focus-changed"] })
    )

    expect(result.output).toEqual({
      kinds: ["focus-changed"],
      firedAt: 42,
      payload: { source: "fixture" },
    })
  })
})
