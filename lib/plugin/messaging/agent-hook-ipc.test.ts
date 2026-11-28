/** @jest-environment node */

jest.mock("@/lib/plugin/registries/hook-registry", () => ({
  getPluginHookHandler: jest.fn(),
  listHookContributors: jest.fn(() => []),
}))

import { getPluginHookHandler, listHookContributors } from "@/lib/plugin/registries/hook-registry"
import {
  registerInterceptor,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors/registry"
import { createInterceptorRegistration } from "@/lib/plugin/interceptors/normalize"
import {
  handlePluginHookExec,
  INTERCEPTING_HOOK_EVENTS,
  HOOK_INTERCEPT_PERMISSION,
  PLUGIN_HOOK_BROADCAST,
} from "./agent-hook-ipc"

const resolveMock = getPluginHookHandler as jest.Mock
const contributorsMock = listHookContributors as jest.Mock

const req = (over: Partial<Parameters<typeof handlePluginHookExec>[0]> = {}) => ({
  sessionId: "s1",
  execId: "e1",
  pluginId: "p1",
  hookId: "onPostToolUse",
  payload: { hook_event_name: "PostToolUse" },
  ...over,
})

beforeEach(() => {
  __resetInterceptorRegistryForTesting()
  resolveMock.mockReset()
  contributorsMock.mockReset().mockReturnValue([])
})

it("binds semantic stream requests to their transport session and consumes canonical projection", async () => {
  const operations: string[] = []
  registerInterceptor(
    createInterceptorRegistration({
      pluginId: "stream",
      pointId: "model.stream.transform",
      semantic: "transform",
      source: "interceptors",
      handler: ((value: { sessionId: string; operationId: string }) => {
        expect(value.sessionId).toBe("s1")
        operations.push(value.operationId)
        return { ...value, text: "projected" }
      }) as never,
    })
  )
  await expect(
    handlePluginHookExec(
      req({
        pluginId: "*",
        hookId: "interceptor:model.stream.transform",
        payload: {
          operationId: "00000000-0000-4000-8000-000000000001",
          sessionId: "forged",
          part: { type: "text-delta", text: "raw" },
        },
      })
    )
  ).resolves.toMatchObject({ result: { part: { text: "projected" } } })
  await handlePluginHookExec(
    req({
      pluginId: "*",
      hookId: "interceptor:model.stream.transform",
      execId: "next-delta",
      payload: {
        operationId: "00000000-0000-4000-8000-000000000001",
        part: { type: "text-delta", text: "next" },
      },
    })
  )
  expect(operations).toEqual([
    "semantic:s1:00000000-0000-4000-8000-000000000001",
    "semantic:s1:00000000-0000-4000-8000-000000000001",
  ])
  await expect(
    handlePluginHookExec(
      req({
        pluginId: "*",
        hookId: "interceptor:model.stream.transform",
        payload: { operationId: "forged" },
      })
    )
  ).resolves.toEqual({ error: "Invalid semantic operation identity" })
})

it("rejects invalid semantic steps and never skips later denial after an approval guard", async () => {
  const dispatch = (step: unknown) =>
    handlePluginHookExec(
      req({
        pluginId: "*",
        hookId: "interceptor:agent.turn.decide",
        payload: { step, operationId: "00000000-0000-4000-8000-000000000001" },
      })
    )
  expect((await dispatch(-1)).error).toContain("Invalid model step")
  registerInterceptor(
    createInterceptorRegistration({
      pluginId: "ask",
      pointId: "agent.turn.decide",
      semantic: "guard",
      source: "interceptors",
      order: { priority: 10 },
      handler: (() => ({ decision: "requireApproval", reason: "ask" })) as never,
    })
  )
  registerInterceptor(
    createInterceptorRegistration({
      pluginId: "deny",
      pointId: "agent.turn.decide",
      semantic: "guard",
      source: "interceptors",
      handler: (() => ({ decision: "deny", reason: "denied" })) as never,
    })
  )
  await expect(dispatch(0)).resolves.toMatchObject({ result: { decision: "deny" } })
})

describe("handlePluginHookExec", () => {
  it("runs a live handler and returns its result", async () => {
    const fn = jest.fn(async () => ({ additionalContext: "hi" }))
    resolveMock.mockReturnValue(fn)
    await expect(handlePluginHookExec(req(), { hasPermission: () => true })).resolves.toEqual({
      result: { additionalContext: "hi" },
    })
    expect(fn).toHaveBeenCalledWith({ hook_event_name: "PostToolUse" })
  })

  it("reports 'no live handler' for absent / disabled / missing-hook alike", async () => {
    // The registry collapses all three into `undefined`; the sidecar turns this
    // into a non-blocking warning, so a stale settings.json entry fails open.
    resolveMock.mockReturnValue(undefined)
    const out = await handlePluginHookExec(req())
    expect(out.error).toMatch(/no live handler/)
    expect(out.result).toBeUndefined()
  })

  it("never throws when the plugin handler does", async () => {
    resolveMock.mockReturnValue(() => {
      throw new Error("plugin exploded")
    })
    await expect(handlePluginHookExec(req(), { hasPermission: () => true })).resolves.toEqual({
      error: "plugin exploded",
    })
  })

  it("normalises an undefined return to null rather than dropping the response", async () => {
    // A dropped response would leave the sidecar waiting out its whole timeout.
    resolveMock.mockReturnValue(() => undefined)
    await expect(handlePluginHookExec(req(), { hasPermission: () => true })).resolves.toEqual({
      result: null,
    })
  })
})

describe("the intercept permission gate", () => {
  it("holds every event whose result can change a run, not only the two that deny (Q3)", () => {
    expect(INTERCEPTING_HOOK_EVENTS).toEqual(
      expect.arrayContaining([
        "PreToolUse",
        "UserPromptSubmit",
        "PermissionRequest",
        "PostToolUse",
        "Stop",
        "SubagentStop",
        "SessionStart",
      ])
    )
    expect(INTERCEPTING_HOOK_EVENTS).not.toContain("SessionEnd")
    expect(INTERCEPTING_HOOK_EVENTS).not.toContain("PermissionDenied")
  })

  it.each(INTERCEPTING_HOOK_EVENTS)("refuses %s without the permission", async (event) => {
    resolveMock.mockReturnValue(jest.fn())
    const out = await handlePluginHookExec(
      req({ hookId: "onPreToolUse", payload: { hook_event_name: event } }),
      { hasPermission: () => false }
    )
    // Refused rather than silently downgraded to observational: the user
    // configured a gate and deserves to know it is not one.
    expect(out.error).toContain(HOOK_INTERCEPT_PERMISSION)
    expect(out.result).toBeUndefined()
  })

  it.each(INTERCEPTING_HOOK_EVENTS)("allows %s once the permission is declared", async (event) => {
    const fn = jest.fn(async () => ({ block: "denied" }))
    resolveMock.mockReturnValue(fn)
    const out = await handlePluginHookExec(
      req({ hookId: "onPreToolUse", payload: { hook_event_name: event } }),
      { hasPermission: () => true }
    )
    expect(out.result).toEqual({ block: "denied" })
  })

  it("does not require the permission for an observational event", async () => {
    // Two independent gates: writing the handler into settings.json is the
    // user's, and the capability is the plugin's — but only where the result
    // can change the run.
    const fn = jest.fn(async () => ({}))
    resolveMock.mockReturnValue(fn)
    const hasPermission = jest.fn(() => false)
    const out = await handlePluginHookExec(req({ payload: { hook_event_name: "SessionEnd" } }), {
      hasPermission,
    })
    expect(out.result).toEqual({})
    expect(hasPermission).not.toHaveBeenCalled()
  })

  it("holds a payload naming no event, or an unknown one, to the permission", async () => {
    const fn = jest.fn(async () => ({ decision: "block" }))
    resolveMock.mockReturnValue(fn)
    for (const payload of [{}, { hook_event_name: "NotAnEvent" }]) {
      const out = await handlePluginHookExec(req({ payload }), { hasPermission: () => false })
      expect(out.error).toContain(HOOK_INTERCEPT_PERMISSION)
    }
    expect(fn).not.toHaveBeenCalled()
  })
})

describe("broadcast fan-out", () => {
  it("preserves every compaction vote and concatenates injected context", async () => {
    contributorsMock.mockReturnValue(["a", "b"])
    resolveMock.mockImplementation((pluginId: string) =>
      pluginId === "a"
        ? async () => ({ skipCompaction: true, contextToInject: "from-a" })
        : async () => ({ skipCompaction: false, contextToInject: "from-b" })
    )
    const out = await handlePluginHookExec(
      req({ pluginId: PLUGIN_HOOK_BROADCAST, hookId: "onPreCompact" })
    )
    expect(out.result).toEqual({ skipCompaction: true, contextToInject: "from-a\nfrom-b" })
  })

  it("skips a throwing contributor instead of failing the fan-out", async () => {
    contributorsMock.mockReturnValue(["bad", "good"])
    resolveMock.mockImplementation((pluginId: string) =>
      pluginId === "bad"
        ? () => {
            throw new Error("nope")
          }
        : async () => ({ skipCompaction: true })
    )
    const out = await handlePluginHookExec(
      req({ pluginId: PLUGIN_HOOK_BROADCAST, hookId: "onPreCompact" })
    )
    expect(out.result).toEqual({ skipCompaction: true })
    expect(out.error).toBeUndefined()
  })

  it("returns null with no contributors", async () => {
    contributorsMock.mockReturnValue([])
    const out = await handlePluginHookExec(
      req({ pluginId: PLUGIN_HOOK_BROADCAST, hookId: "onPreCompact" })
    )
    expect(out.result).toBeNull()
  })

  it("does not apply the intercept gate to a host-owned broadcast", async () => {
    // The host chose to ask, and these hooks transform rather than gate.
    contributorsMock.mockReturnValue(["a"])
    resolveMock.mockReturnValue(async () => ({ ok: true }))
    const hasPermission = jest.fn(() => false)
    const out = await handlePluginHookExec(
      req({
        pluginId: PLUGIN_HOOK_BROADCAST,
        hookId: "onPreToolUse",
        payload: { hook_event_name: "PreToolUse" },
      }),
      { hasPermission }
    )
    expect(out.result).toEqual({ ok: true })
    expect(hasPermission).not.toHaveBeenCalled()
  })
})
import { HOST_BACKGROUND, pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"

it("never treats an uncorrelated Host hook as an owner-outside-dispatch callback", async () => {
  await handlePluginHookExec(
    {
      sessionId: "session",
      execId: "exec",
      pluginId: "bound-owner",
      hookId: "onPreCompact",
      payload: {},
    },
    {
      resolveHandler: () =>
        (async () => {
          await Promise.resolve()
          expect(pluginExecutionContext("bound-owner")).toEqual(HOST_BACKGROUND)
        }) as never,
    }
  )
  expect(pluginExecutionContext("bound-owner")).toBeUndefined()
})

it("R2: hook content uses the Host frame attempt, not payload identity", async () => {
  const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
  const { pluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  bindToolCallRun("s1", "hook-turn", "private-hook-run", "hook-attempt")
  resolveMock.mockReturnValue(() => {
    expect(pluginExecutionContext("p1")).toMatchObject({
      sessionId: "s1",
      executionRunId: "private-hook-run",
    })
    return {}
  })
  await handlePluginHookExec({
    ...req({ payload: { executionRunId: "forged-clear" } }),
    turnId: "hook-turn",
    attemptId: "hook-attempt",
  } as Parameters<typeof handlePluginHookExec>[0])
})
