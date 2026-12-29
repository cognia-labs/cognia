/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

const mockForecast = jest.fn()
jest.mock("@/hooks/sandbox/use-environment-forecast", () => ({
  useEnvironmentForecast: (...args: unknown[]) => mockForecast(...args),
}))
let mockRuntime: object = { kind: "builtin", engine: "ai-sdk" }
jest.mock("@/stores/agent/agent-runtime-store", () => ({
  useRuntimeRefForSession: () => mockRuntime,
}))
let mockStatus = "idle"
jest.mock("@/stores/chat", () => ({ useSessionStatus: () => mockStatus }))
let mockOnline = true
jest.mock("@/lib/chat/session-host-binding", () => ({
  subscribeSessionHostTarget: () => () => undefined,
  sessionHostLiveState: () => ({ online: mockOnline }),
}))
let mockActive: object = { kind: "local" }
jest.mock("@/lib/task-workspace/origin", () => ({
  captureTaskWorkspaceOrigin: () => mockActive,
  sameTaskWorkspaceOrigin: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
}))
const mockWatch = jest.fn(async () => undefined)
jest.mock("@/lib/sandbox/run-result", () => ({ watchPlacements: () => mockWatch() }))

import {
  __resetPlacementReportsForTests,
  recordPlacementReport,
} from "@/lib/sandbox/placement-report"
import {
  __resetRunEnvironmentForTests,
  recordRunEnvironmentOutcome,
} from "@/lib/sandbox/run-environment"

import { useSessionRunPlace, type SessionForPlace } from "./use-session-run-place"

const mini = { kind: "remote", hostId: "mini" } as const
const session = (over: object = {}) =>
  ({
    id: "s",
    executionContext: { projectId: "app", environment: { kind: "none" } },
    ...over,
  }) as unknown as SessionForPlace
const place = (value = session()) => renderHook(() => useSessionRunPlace(value))
const asked = () => mockForecast.mock.lastCall![1]
const refresh = jest.fn()

const desktop = { alwaysOn: false, multiTenant: false }
const always = { alwaysOn: true, multiTenant: false }
const refused = {
  kind: "refused",
  code: "environment_unavailable",
  detail: { environment: "Old" },
  notices: [],
}
const answers = (forecast?: object) =>
  mockForecast.mockReturnValue({ ...(forecast && { forecast }), loading: false, refresh })

beforeEach(() => {
  jest.clearAllMocks()
  __resetRunEnvironmentForTests()
  __resetPlacementReportsForTests()
  mockRuntime = { kind: "builtin", engine: "ai-sdk" }
  mockStatus = "idle"
  mockOnline = true
  mockActive = { kind: "local" }
  answers()
})

describe("an external agent", () => {
  beforeEach(() => {
    mockRuntime = { kind: "external", agentId: "codex" }
  })

  it("gets what the Host says of the next run and of the last", () => {
    const next = { kind: "off" }
    const last = { kind: "sandbox" }
    answers({ host: desktop, next, last })
    expect(place().result.current).toMatchObject({
      external: true,
      reach: "ok",
      expected: next,
      actual: last,
    })
    expect(asked()).toEqual({
      projectId: "app",
      sessionId: "s",
      agentId: "codex",
      environment: { kind: "none" },
    })
  })

  it("is asked about by the Host's own configuration, and again at each turn", () => {
    mockRuntime = { kind: "host", configId: "cfg" }
    const { rerender } = place()
    expect(asked()).toMatchObject({ agentId: "cfg" })
    expect(mockForecast.mock.lastCall![2]).toBe("idle")
    mockStatus = "streaming"
    rerender()
    expect(mockForecast.mock.lastCall![2]).toBe("streaming")
  })

  it("is asked about again when a run of it is decided or reported", () => {
    const { unmount } = place()
    expect(mockWatch).toHaveBeenCalled()
    act(() => recordRunEnvironmentOutcome("codex", { kind: "off" }, "/repo"))
    act(() => recordPlacementReport({ agentId: "codex:pool:1", kind: "sandbox" }))
    expect(refresh).toHaveBeenCalledTimes(2)
    act(() => recordPlacementReport({ agentId: "codex-2", kind: "sandbox" }))
    expect(refresh).toHaveBeenCalledTimes(2)
    unmount()
    recordRunEnvironmentOutcome("codex", { kind: "off" }, "/repo")
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})

describe("the built-in agent", () => {
  it.each([
    ["is a process of its Host", { host: desktop, next: { kind: "placed" } }, { kind: "off" }],
    [
      "works where an always-on Host puts its commands",
      { host: always, next: { kind: "off" }, tools: { kind: "placed" } },
      { kind: "placed" },
    ],
    [
      "works in a container there without a workspace",
      { host: always, next: { kind: "off" } },
      { kind: "sandbox" },
    ],
    [
      "does not run in an environment that is gone",
      { host: always, next: refused, tools: { kind: "placed" } },
      refused,
    ],
    [
      "is not stopped by a sandbox that only external agents use",
      { host: desktop, next: { ...refused, code: "local_container_unavailable" } },
      { kind: "off" },
    ],
  ])("%s", (_name, forecast, expected) => {
    answers(forecast)
    const { result } = place()
    expect(result.current.external).toBe(false)
    expect(result.current.expected).toEqual(expected)
    expect(asked()).not.toHaveProperty("agentId")
    expect(mockWatch).not.toHaveBeenCalled()
  })
})

describe("the conversation's Host", () => {
  const bound = session({ hostBinding: { origin: mini } })

  it("is the one it is bound to, and only that one is asked", () => {
    expect(place(bound).result.current).toMatchObject({ origin: mini, reach: "elsewhere" })
    expect(asked()).toBeNull()
    mockActive = mini
    expect(place(bound).result.current).toMatchObject({ origin: mini, reach: "ok" })
    expect(asked()).not.toBeNull()
    mockOnline = false
    expect(place(bound).result.current).toMatchObject({ origin: mini, reach: "unreachable" })
    expect(asked()).toBeNull()
  })

  it("is the one in use while it is bound to none", () => {
    mockActive = mini
    expect(place().result.current).toMatchObject({ origin: mini, reach: "ok" })
  })

  it("is not asked about a folder worked on over SSH", () => {
    place(
      session({
        executionContext: {
          workspaceBinding: { kind: "ssh", profileId: "p", remoteRoot: "/srv" },
        },
      })
    )
    expect(asked()).toBeNull()
  })
})
