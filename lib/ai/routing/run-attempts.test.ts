import type { AppSettings, SendOptions } from "@cognia/agent-config-types"
import type { RoutingPlan } from "@cognia/provider-types/auto-router"

import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { runRoutedAttempts, runRoutedCapture, type RoutedAttempt } from "./run-attempts"

const recorded: { name: string; attributes: Record<string, unknown> }[] = []
jest.mock("@cognia/agent-trace/emitter", () => ({
  ...jest.requireActual("@cognia/agent-trace/emitter"),
  recordEvent: (_spanId: string, event: (typeof recorded)[number]) => recorded.push(event),
}))
const closeSession = jest.fn(async (_id: string) => {})
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: (id: string) => closeSession(id),
}))
const prepareRoutedAttempt = jest.fn()
const mockNotices = jest.fn()
jest.mock("./route-notices", () => ({
  announceRefusedChoice: (...args: unknown[]) => mockNotices("choice", ...args),
  announceBillingStart: (...args: unknown[]) => mockNotices("billing", ...args),
  announceKeptPlan: (...args: unknown[]) => mockNotices("kept", ...args),
}))
const mockVerdict = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./provider-credential", () => ({
  ...jest.requireActual("./provider-credential"),
  recordCredentialVerdict: (...args: unknown[]) => mockVerdict(...args),
}))
jest.mock("./prepare-attempt", () => ({
  prepareRoutedAttempt: (input: unknown) => prepareRoutedAttempt(input),
}))

function planOf(...ids: string[]): RoutingPlan {
  const orderedCandidates = ids.map((id) => {
    const [providerId, modelId = "m"] = id.split("/")
    return { providerId, modelId, deploymentId: `${providerId}::${modelId}`, reasonCodes: [] }
  })
  return {
    decisionId: "d",
    surface: "agent",
    requested: { kind: "auto" },
    strategy: "reliability",
    selected: orderedCandidates[0],
    orderedCandidates,
    reasonCodes: [],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }
}

const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })

beforeEach(() => {
  jest.clearAllMocks()
  recorded.length = 0
  useHealthMetricsStore.getState().resetAll()
  useInFlightStore.getState().__resetForTesting()
})

/** Every surface that owns a promise runs its attempts through this one function. */
describe("runRoutedAttempts", () => {
  type Reply = string | Error | ((attempt: RoutedAttempt) => string)

  async function run(
    script: Record<string, Reply>,
    policy: Parameters<typeof runRoutedAttempts>[0]["policy"] = {},
    passedOver?: RoutingPlan["passedOver"]
  ) {
    const asked: string[] = []
    const answer = runRoutedAttempts({
      plan: { ...planOf(...Object.keys(script)), ...(passedOver ? { passedOver } : {}) },
      policy,
      attempt: async ({ providerId }, attempt) => {
        asked.push(providerId)
        const reply = script[providerId]
        if (reply instanceof Error) throw reply
        return typeof reply === "string" ? reply : reply(attempt)
      },
    })
    const outcome = await answer.catch((error: Error) => error)
    return { asked, outcome }
  }

  it.each([
    ["overloaded", http(503)],
    ["rate limited", http(429)],
    ["unreachable", new Error("ECONNREFUSED")],
  ])("asks the next model when the first is %s", async (_name, error) => {
    expect(await run({ a: error, b: "from b" })).toEqual({ asked: ["a", "b"], outcome: "from b" })
  })

  it.each([
    ["fallback is off", http(503), { fallbackEnabled: false }],
    ["no fallback is allowed", http(503), { maxFallbackAttempts: 0 }],
    ["the key is refused", http(401), {}],
    ["the request is invalid", http(400), {}],
    ["the conversation is too long", new Error("prompt is too long"), {}],
    ["a plugin refused the call", new RunAndCaptureError("no", "policy_refused"), {}],
    ["the caller stopped", new RunAndCaptureError("stopped", "aborted"), {}],
  ])("asks nobody else when %s", async (_name, error, policy) => {
    expect(await run({ a: error, b: "from b" }, policy)).toEqual({ asked: ["a"], outcome: error })
  })

  it("never repeats a turn whose output reached the user", async () => {
    const error = http(503)
    const partial = ({ commit }: RoutedAttempt) => {
      commit("text-delta")
      throw error
    }
    expect(await run({ a: partial, b: "from b" })).toEqual({ asked: ["a"], outcome: error })
  })

  it("spends no fallback on a candidate that was never sent (N-execution-08)", async () => {
    const unsent = new ProviderResolutionError({ reason: "no key" })
    expect(
      await run({ a: http(503), b: unsent, c: "from c", d: "from d" }, { maxFallbackAttempts: 1 })
    ).toEqual({ asked: ["a", "b", "c"], outcome: "from c" })
  })

  it("reports what the last asked provider said, not that a later one has no key", async () => {
    const error = http(503)
    const { outcome } = await run({
      a: error,
      b: new ProviderResolutionError({ reason: "no key" }),
    })
    expect(outcome).toBe(error)
  })

  it("takes an overflow to the list its mapping keeps for it", async () => {
    const policy = {
      specialFallbacks: { contextWindowExceeded: [{ providerId: "big", modelId: "m" }] },
    }
    const script = { a: new Error("prompt is too long"), b: "from b" }
    const asked: string[] = []
    await runRoutedAttempts({
      plan: planOf("a", "b"),
      policy,
      attempt: async ({ providerId }) => {
        asked.push(providerId)
        if (providerId === "a") throw script.a
        return providerId
      },
    })
    expect(asked).toEqual(["a", "big"])
  })

  describe("what the user is told about who pays", () => {
    const isPlan = ({ providerId }: { providerId: string }) => providerId.startsWith("plan")
    const startsBilling: NonNullable<
      Parameters<typeof runRoutedAttempts>[0]["policy"]["startsBilling"]
    > = (candidate, current) => isPlan(current) && !isPlan(candidate)
    const told = () => mockNotices.mock.calls.filter(([kind]) => kind !== "choice")
    const unsent = new ProviderResolutionError({ reason: "no key" })
    /** The plan the route starts on was held up before anything was sent. */
    const heldUp = {
      providerId: "plan",
      modelId: "m",
      reasonCode: "circuit-open",
      startsBilling: true,
    } as const

    it("says so once a key is asked after the plan failed", async () => {
      await run({ plan: http(503), key: "from key" }, { startsBilling })
      expect(told()).toEqual([["billing", "plan", "key", undefined]])
    })

    it("says so before the reply is over", async () => {
      await run(
        {
          plan: http(503),
          key: ({ commit }) => {
            commit("text-delta")
            expect(told()).toHaveLength(1)
            return "from key"
          },
        },
        { startsBilling }
      )
      expect(told()).toHaveLength(1)
    })

    it("names the key that was asked, not one that could not be", async () => {
      await run({ plan: http(503), keyless: unsent, key: "from key" }, { startsBilling })
      expect(told()).toEqual([["billing", "plan", "key", undefined]])
      mockNotices.mockClear()
      await run({ plan: http(503), keyless: unsent, plan2: "from plan2" }, { startsBilling })
      expect(told()).toEqual([])
    })

    it("says that the plan was kept when nothing else could answer", async () => {
      const error = http(503)
      const policy = { allows: () => false, keptOnPlan: () => true }
      expect(await run({ plan: error, key: "from key" }, policy)).toEqual({
        asked: ["plan"],
        outcome: error,
      })
      expect(told()).toEqual([["kept", "plan", undefined]])
    })

    it("does not say so to a user who stopped the turn", async () => {
      const policy = { allows: () => false, keptOnPlan: () => true }
      await run({ plan: new RunAndCaptureError("stopped", "aborted"), key: "from key" }, policy)
      expect(told()).toEqual([])
    })

    it("says so when the plan could not even be asked", async () => {
      await run({ plan: unsent, key: "from key" }, { startsBilling })
      expect(told()).toEqual([["billing", "plan", "key", undefined]])
    })

    it("says so of a plan the route passed over, once the key is asked", async () => {
      await run({ key: "from key" }, { startsBilling }, heldUp)
      expect(told()).toEqual([["billing", "plan", "key", undefined]])
    })

    it("says nothing when the key that was to take over could not be asked", async () => {
      await run({ key: unsent }, { startsBilling }, heldUp)
      expect(told()).toEqual([])
      await run({ key: unsent, plan2: "from plan2" }, { startsBilling }, heldUp)
      expect(told()).toEqual([])
    })
  })

  it("holds an answer or a refusal to what the request signed in with", async () => {
    const record = { attemptKey: "k", surface: "workflow", usageOf: () => undefined } as const
    const ask = (id: string, key: string, error?: Error) =>
      runRoutedAttempts({
        plan: planOf(id),
        policy: {},
        record,
        attempt: async (_candidate, { signsInWith }) => {
          signsInWith({ key })
          if (error) throw error
          return "ok"
        },
      }).catch(() => undefined)
    await ask("a", "bad", http(401))
    await ask("b", "good")
    await ask("c", "busy", http(503))
    expect(mockVerdict.mock.calls).toEqual([
      ["a", { key: "bad" }, { refused: true, error: "HTTP 401" }],
      ["b", { key: "good" }, { refused: false }],
    ])
  })

  it("records each request once, for the deployment that was asked", async () => {
    await runRoutedAttempts({
      plan: planOf("a", "b"),
      policy: {},
      record: {
        attemptKey: "k",
        surface: "workflow",
        usageOf: () => ({ inputTokens: 1, outputTokens: 1 }) as never,
      },
      attempt: async ({ providerId }) => {
        expect(useInFlightStore.getState().getInFlight(providerId)).toBe(1)
        if (providerId === "a") throw http(503)
        return "ok"
      },
    })
    const { getDeploymentMetrics } = useHealthMetricsStore.getState()
    expect(getDeploymentMetrics("a::m")).toMatchObject({ totalSuccesses: 0, totalErrors: 1 })
    expect(getDeploymentMetrics("b::m")).toMatchObject({ totalSuccesses: 1, totalErrors: 0 })
    expect(useInFlightStore.getState().getInFlight("b")).toBe(0)
  })

  it("leaves a request alone that is recorded by the call that sends it", async () => {
    await runRoutedAttempts({
      plan: planOf("a", "b"),
      policy: {},
      record: { attemptKey: "k", surface: "chat", usageOf: () => undefined },
      attempt: async ({ providerId }, { recordedElsewhere }) => {
        recordedElsewhere()
        expect(useInFlightStore.getState().getInFlight(providerId)).toBe(0)
        if (providerId === "a") throw http(503)
        return "ok"
      },
    })
    const { getDeploymentMetrics } = useHealthMetricsStore.getState()
    for (const key of ["a::m", "b::m"]) {
      expect(getDeploymentMetrics(key)?.totalRequests ?? 0).toBe(0)
    }
  })

  it("writes the turn's routing events", async () => {
    await runRoutedAttempts({
      plan: planOf("a", "b"),
      policy: {},
      spanId: "s",
      attempt: async ({ providerId }, { commit }) => {
        if (providerId === "a") throw http(503)
        commit("text-delta")
        return "ok"
      },
    })
    expect(
      recorded.map(({ name, attributes }) => [name, attributes.providerId, attributes.attemptIndex])
    ).toEqual([
      ["routing.plan", "a", undefined],
      ["routing.attempt", "a", 0],
      ["routing.fallback", "b", 1],
      ["routing.attempt", "b", 1],
      ["routing.commit", undefined, 1],
    ])
  })
})

describe("runRoutedCapture", () => {
  const first = { provider: "a", model: "m", routingPlan: planOf("a", "b", "c") } as SendOptions
  const reply = { text: "ok" } as RunAndCaptureResult

  function capture(
    send: Parameters<typeof runRoutedCapture>[0]["send"],
    patch: Partial<Parameters<typeof runRoutedCapture>[0]> = {}
  ) {
    return runRoutedCapture({
      sessionId: "s1",
      options: first,
      settings: {} as AppSettings,
      surface: "agent-executor",
      capture: {},
      send,
      ...patch,
    })
  }

  beforeEach(() => {
    prepareRoutedAttempt.mockImplementation(async ({ candidate, previous }) => ({
      ...previous,
      provider: candidate.providerId,
      model: candidate.modelId,
    }))
  })

  it("sends the resolved options untouched, then a freshly prepared candidate", async () => {
    const send = jest.fn().mockRejectedValueOnce(http(503)).mockResolvedValueOnce(reply)
    const answered = await capture(send, { temperature: 0.2, engine: "ai-sdk" })
    expect(send.mock.calls[0][0]).toBe(first)
    expect(prepareRoutedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: expect.objectContaining({ providerId: "b" }),
        previous: first,
        temperature: 0.2,
        engine: "ai-sdk",
      })
    )
    expect(answered).toMatchObject({
      result: reply,
      options: { provider: "b", model: "m" },
      fallbacks: 1,
      reason: "fallback-transient:server-error",
    })
    expect(closeSession).toHaveBeenCalledWith("s1")
  })

  it("passes over a candidate that cannot be prepared", async () => {
    prepareRoutedAttempt.mockRejectedValueOnce(new ProviderResolutionError({ reason: "no key" }))
    const send = jest.fn().mockRejectedValueOnce(http(503)).mockResolvedValueOnce(reply)
    await expect(capture(send)).resolves.toMatchObject({ options: { provider: "c" }, fallbacks: 1 })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("sends once when nothing was planned", async () => {
    const send = jest.fn().mockRejectedValue(http(503))
    await expect(
      capture(send, { options: { provider: "a", model: "m" } as SendOptions })
    ).rejects.toThrow("503")
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("commits on the first visible event, which still reaches the caller", async () => {
    const onEvent = jest.fn()
    const send = jest.fn(async (_options, { onEvent: emit }) => {
      emit({ type: "tool-call", toolName: "Bash", input: {} })
      throw http(503)
    })
    await expect(capture(send, { capture: { onEvent } })).rejects.toThrow("503")
    expect(send).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledTimes(1)
  })

  it("starts the next attempt only after the last runtime proved that it stopped", async () => {
    const order: string[] = []
    let stop!: () => void
    closeSession.mockImplementationOnce(async () => {
      order.push("closed")
      setTimeout(() => {
        order.push("stopped")
        stop()
      })
    })
    const send = jest.fn(async (options: SendOptions, { onExecutorStarted }) => {
      order.push(`sent ${options.provider}`)
      if (options.provider !== "a") return reply
      onExecutorStarted?.(new Promise<void>((resolve) => (stop = resolve)))
      throw http(503)
    })
    await capture(send, { capture: { onExecutorStarted: jest.fn() } })
    expect(order).toEqual(["sent a", "closed", "stopped", "sent b"])
  })

  it("does not start a second runtime beside one that may still be working", async () => {
    jest.useFakeTimers()
    try {
      const send = jest.fn(async (_options, { onExecutorStarted }) => {
        onExecutorStarted?.(new Promise<void>(() => {}))
        throw http(503)
      })
      const failed = expect(
        capture(send, { capture: { onExecutorStarted: jest.fn() } })
      ).rejects.toThrow("503")
      await jest.advanceTimersByTimeAsync(5_000)
      await failed
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })
})
