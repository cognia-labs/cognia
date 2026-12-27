const mockDispatch = jest.fn()
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchHostDiagnostic: (diagnostic: { code: string; meta?: object }) =>
    mockDispatch(diagnostic.code, diagnostic.meta),
}))
const mockRefused = jest.fn()
jest.mock("@/lib/ai/routing/provider-credential", () => ({
  announceRefusedCredential: (id: string) => mockRefused(id),
  providerLabel: (id: string) => `<${id}>`,
}))

import type { RoutingPlan } from "@cognia/provider-types/auto-router"

import {
  __resetRouteNoticesForTesting,
  announceBillingStart,
  announceKeptPlan,
  announcePlan,
  announceRefusedChoice,
} from "./route-notices"

const selected = { providerId: "openai", modelId: "m" } as RoutingPlan["selected"]
const passedOver = { providerId: "codex", modelId: "x", reasonCode: "circuit-open" as const }

beforeEach(() => {
  jest.clearAllMocks()
  __resetRouteNoticesForTesting()
})

it("tells once a day in each conversation that a key pays now", () => {
  expect(announceBillingStart("codex", "openai", "s1")).toBe(true)
  expect(announceBillingStart("codex", "openai", "s1")).toBe(false)
  expect(announceBillingStart("codex", "openai", "s2")).toBe(true)
  expect(mockDispatch).toHaveBeenCalledTimes(2)
  expect(mockDispatch).toHaveBeenCalledWith("billingStarted", {
    providerId: "openai",
    sessionId: "s1",
    extra: { plan: "<codex>", provider: "<openai>" },
  })
})

it("tells once a day that Auto stayed on the plan", () => {
  announceKeptPlan("codex", "s1")
  announceKeptPlan("codex", "s1")
  expect(mockDispatch.mock.calls).toEqual([
    ["autoKeepsPlan", { providerId: "codex", sessionId: "s1" }],
  ])
})

it("says of a plan only what changes the bill or needs the user", () => {
  announcePlan({ selected })
  announcePlan({ selected, passedOver })
  expect(mockDispatch).not.toHaveBeenCalled()

  announcePlan({ selected, passedOver: { ...passedOver, startsBilling: true } }, "s1")
  expect(mockDispatch.mock.calls.map(([code]) => code)).toEqual(["billingStarted"])

  announcePlan({ selected, passedOver: { ...passedOver, reasonCode: "credential-refused" } })
  expect(mockRefused).toHaveBeenCalledWith("codex")
})

it("tells of a refused choice alone while nothing was sent", () => {
  announceRefusedChoice({
    passedOver: { ...passedOver, reasonCode: "credential-refused", startsBilling: true },
  })
  expect(mockRefused).toHaveBeenCalledWith("codex")
  expect(mockDispatch).not.toHaveBeenCalled()
})
