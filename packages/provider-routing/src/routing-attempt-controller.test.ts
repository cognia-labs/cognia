import type { RoutingPlan } from "@cognia/provider-types/auto-router"
import {
  fallbackReasonOf,
  RoutingAttemptController,
  type RoutingAttemptPolicy,
} from "./routing-attempt-controller"

function plan(...models: string[]): Pick<RoutingPlan, "orderedCandidates"> {
  return {
    orderedCandidates: (models.length > 0 ? models : ["one", "two", "three"]).map((modelId) => ({
      providerId: "provider",
      modelId,
      deploymentId: `provider::${modelId}`,
      reasonCodes: [],
    })),
  }
}

/** The models a turn was sent to when every attempt fails with `errorClass`. */
function sentTo(
  policy: RoutingAttemptPolicy,
  errorClass: Parameters<RoutingAttemptController["fail"]>[0] = "server-error",
  models: string[] = []
): string[] {
  const controller = new RoutingAttemptController(plan(...models), policy)
  const sent: string[] = []
  for (let next = controller.begin(); next; next = controller.fail(errorClass)) {
    sent.push(next.modelId)
  }
  return sent
}

describe("RoutingAttemptController", () => {
  it("walks the plan in order, up to the allowed number of fallbacks", () => {
    expect(sentTo({ maxFallbackAttempts: 2 })).toEqual(["one", "two", "three"])
    expect(sentTo({ maxFallbackAttempts: 1 })).toEqual(["one", "two"])
    expect(sentTo({ maxFallbackAttempts: 0 })).toEqual(["one"])
    // The app's default when nothing was configured.
    expect(sentTo({}, "server-error", ["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "d"])
  })

  it("sends once when the user turned fallback off", () => {
    expect(sentTo({ fallbackEnabled: false, maxFallbackAttempts: 3 })).toEqual(["one"])
  })

  it.each(["rate-limit", "timeout", "network", "server-error"] as const)(
    "moves on after a %s",
    (errorClass) => {
      expect(sentTo({}, errorClass)).toEqual(["one", "two", "three"])
    }
  )

  it.each([
    "auth",
    "invalid-request",
    "unknown",
    "context-window-exceeded",
    "content-policy",
  ] as const)("does not move on after a %s", (errorClass) => {
    expect(sentTo({}, errorClass)).toEqual(["one"])
  })

  it("spends a separate budget per kind of failure", () => {
    const controller = new RoutingAttemptController(plan(), {
      retryPolicy: { "rate-limit": { maxRetries: 1 } },
    })
    controller.begin()
    expect(controller.fail("rate-limit")?.modelId).toBe("two")
    expect(controller.fail("server-error")?.modelId).toBe("three")

    const spent = new RoutingAttemptController(plan(), {
      retryPolicy: { "rate-limit": { maxRetries: 1 } },
    })
    spent.begin()
    spent.fail("rate-limit")
    expect(spent.fail("rate-limit")).toBeNull()
    expect(sentTo({ retryPolicy: { "rate-limit": { maxRetries: 0 } } }, "rate-limit")).toEqual([
      "one",
    ])
  })

  it("never advances after visible output or a tool call", () => {
    const controller = new RoutingAttemptController(plan())
    controller.begin()
    controller.commit()
    expect(controller.isCommitted).toBe(true)
    expect(controller.fail("server-error")).toBeNull()
    expect(controller.current()).toBeNull()
  })

  it("never advances once the turn was ended", () => {
    const controller = new RoutingAttemptController(plan())
    controller.begin()
    controller.end()
    expect(controller.fail("server-error")).toBeNull()
    expect(controller.skip()).toBeNull()
  })

  it("passes over candidates that were never sent without spending an attempt", () => {
    const blocked = sentTo({
      maxFallbackAttempts: 1,
      allows: (candidate) => candidate.modelId !== "two",
    })
    expect(blocked).toEqual(["one", "three"])

    const controller = new RoutingAttemptController(plan("a", "b", "c", "d"), {
      maxFallbackAttempts: 1,
    })
    controller.begin()
    expect(controller.fail("server-error")?.modelId).toBe("b")
    expect(controller.skip()?.modelId).toBe("c")
    expect(controller.fallbacksSent).toBe(1)
    expect(controller.fail("server-error")).toBeNull()
  })

  it("compares the next candidate with the last one that was sent", () => {
    const pay: Record<string, string> = { a: "key", plan: "plan", b: "key" }
    const controller = new RoutingAttemptController(plan("a", "plan", "b"), {
      maxFallbackAttempts: 2,
      allows: (to, from) => pay[from.modelId] !== "plan" || pay[to.modelId] === "plan",
    })
    controller.begin()
    expect(controller.fail("server-error")?.modelId).toBe("plan")
    expect(controller.skip()?.modelId).toBe("b")
  })

  it("skips a first candidate that could not be sent", () => {
    const controller = new RoutingAttemptController(plan(), { maxFallbackAttempts: 1 })
    controller.begin()
    expect(controller.skip()?.modelId).toBe("two")
    expect(controller.fallbacksSent).toBe(0)
    const off = new RoutingAttemptController(plan(), { fallbackEnabled: false })
    off.begin()
    expect(off.skip()).toBeNull()
  })

  it("tells the policy which candidate the turn would leave", () => {
    const allows = jest.fn<boolean, Parameters<NonNullable<RoutingAttemptPolicy["allows"]>>>(
      () => true
    )
    const controller = new RoutingAttemptController(plan(), { allows })
    controller.begin()
    controller.fail("network")
    controller.fail("network")
    expect(allows.mock.calls.map(([to, from]) => [from.modelId, to.modelId])).toEqual([
      ["one", "two"],
      ["two", "three"],
    ])
  })

  describe("lists kept for one kind of failure", () => {
    const special = (modelId: string) => ({ providerId: "wide", modelId })
    const policy: RoutingAttemptPolicy = {
      specialFallbacks: {
        contextWindowExceeded: [special("large"), special("larger")],
        contentPolicy: [special("other")],
      },
    }

    it("sends a context overflow only to its own list", () => {
      expect(sentTo(policy, "context-window-exceeded")).toEqual(["one", "large", "larger"])
      expect(sentTo(policy, "content-policy")).toEqual(["one", "other"])
    })

    it("stays on that list when one of its models is only busy", () => {
      const controller = new RoutingAttemptController(plan(), policy)
      controller.begin()
      controller.fail("context-window-exceeded")
      expect(controller.fail("server-error")?.modelId).toBe("larger")
      expect(controller.fail("server-error")).toBeNull()
    })

    it("applies the shared attempt limit and the policy to it", () => {
      expect(sentTo({ ...policy, maxFallbackAttempts: 1 }, "context-window-exceeded")).toEqual([
        "one",
        "large",
      ])
      expect(
        sentTo(
          { ...policy, allows: (candidate) => candidate.modelId === "larger" },
          "context-window-exceeded"
        )
      ).toEqual(["one", "larger"])
    })
  })

  describe("a turn resumed between events", () => {
    it("continues from its snapshot", () => {
      const first = new RoutingAttemptController(plan("a", "b", "c", "d"), {
        maxFallbackAttempts: 2,
        retryPolicy: { "rate-limit": { maxRetries: 1 } },
      })
      first.begin()
      first.fail("rate-limit")
      const resumed = new RoutingAttemptController(
        plan("a", "b", "c", "d"),
        { maxFallbackAttempts: 2, retryPolicy: { "rate-limit": { maxRetries: 1 } } },
        { fallbacksSent: first.fallbacksSent, cursor: first.snapshot() }
      )
      expect(resumed.current()?.modelId).toBe("b")
      expect(resumed.fail("server-error")?.modelId).toBe("c")
      expect(resumed.fail("server-error")).toBeNull()
    })

    it("starts at the plan's first candidate when nothing was recorded", () => {
      const resumed = new RoutingAttemptController(plan(), {}, { fallbacksSent: 0 })
      expect(resumed.fail("network")?.modelId).toBe("two")
    })

    it("does not replay a turn whose output was already visible", () => {
      const resumed = new RoutingAttemptController(
        plan(),
        {},
        { fallbacksSent: 0, committed: true }
      )
      expect(resumed.fail("network")).toBeNull()
    })
  })

  it("handles an empty plan", () => {
    const controller = new RoutingAttemptController({ orderedCandidates: [] })
    expect(controller.begin()).toBeNull()
    expect(controller.current()).toBeNull()
    expect(controller.fail("network")).toBeNull()
  })
})

describe("fallbackReasonOf", () => {
  it("names the failure the turn left its model for", () => {
    expect(fallbackReasonOf("context-window-exceeded")).toBe("fallback-context")
    expect(fallbackReasonOf("content-policy")).toBe("fallback-content-policy")
    expect(fallbackReasonOf("rate-limit")).toBe("fallback-transient:rate-limit")
  })
})
