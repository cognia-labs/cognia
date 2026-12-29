/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

const mockAsk = jest.fn()
jest.mock("@/lib/workspace/environment-forecast", () => ({
  environmentForecast: (request: unknown) => mockAsk(request),
}))
const mockWatch = jest.fn(async () => undefined)
const mockInstanceListeners = new Set<() => void>()
jest.mock("@/lib/sandbox/run-result", () => ({
  watchPlacements: () => mockWatch(),
  onSandboxInstances: (listener: () => void) => {
    mockInstanceListeners.add(listener)
    return () => mockInstanceListeners.delete(listener)
  },
}))
let mockHost = "local"
const mockHostListeners = new Set<() => void>()
jest.mock("@/lib/project-environment/host-route", () => ({
  currentEnvironmentHostScopeKey: () => mockHost,
  subscribeEnvironmentHostChange: (listener: () => void) => {
    mockHostListeners.add(listener)
    return () => mockHostListeners.delete(listener)
  },
}))

import type { EnvironmentForecastRequest } from "@/lib/workspace/environment-forecast"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"

import { useEnvironmentForecast } from "./use-environment-forecast"

const about = (projectId: string): EnvironmentForecastRequest => ({ projectId })
const draft = (updatedAt: number): EnvironmentForecastRequest => ({
  projectId: "app",
  draft: { runtime: { ...FOLLOWS_HOST, updatedAt } },
})

/** Answers that arrive when the test says so. */
function deferred() {
  const answers: { resolve(value: unknown): void; reject(cause: unknown): void }[] = []
  mockAsk.mockImplementation(
    () => new Promise((resolve, reject) => answers.push({ resolve, reject }))
  )
  return answers
}

type Props = { subject: string; request: EnvironmentForecastRequest | null; version?: string }
const mount = (initialProps: Props) =>
  renderHook(
    ({ subject, request, version }: Props) => useEnvironmentForecast(subject, request, version),
    { initialProps }
  )

beforeEach(() => {
  mockAsk.mockReset().mockImplementation(async (request) => ({ next: request }))
  mockHost = "local"
})
afterEach(() => jest.useRealTimers())

it("shows the Host's answer, and keeps it while a newer one is on its way", async () => {
  const answers = deferred()
  const { result, rerender } = mount({ subject: "s", request: about("app") })
  expect(result.current).toMatchObject({ loading: true })
  expect(result.current.forecast).toBeUndefined()
  await act(async () => answers[0].resolve({ next: "one" }))
  expect(result.current).toMatchObject({ loading: false, forecast: { next: "one" } })

  rerender({ subject: "s", request: about("app"), version: "streaming" })
  expect(result.current).toMatchObject({ loading: true, forecast: { next: "one" } })
  await act(async () => answers[1].resolve({ next: "two" }))
  expect(result.current).toMatchObject({ loading: false, forecast: { next: "two" } })
})

it("asks once for the same question", async () => {
  const { result, rerender } = mount({ subject: "s", request: about("app") })
  await waitFor(() => expect(result.current.loading).toBe(false))
  rerender({ subject: "s", request: about("app") })
  expect(mockAsk).toHaveBeenCalledTimes(1)
})

it("never shows an answer about something else or from another Host", async () => {
  const answers = deferred()
  const { result, rerender } = mount({ subject: "a", request: about("app") })
  rerender({ subject: "b", request: about("other") })
  await act(async () => answers[0].resolve({ next: "late" }))
  expect(result.current.forecast).toBeUndefined()
  await act(async () => answers[1].resolve({ next: "b" }))
  expect(result.current.forecast).toEqual({ next: "b" })

  act(() => {
    mockHost = "remote:mini"
    mockHostListeners.forEach((listener) => listener())
  })
  expect(result.current).toMatchObject({ loading: true })
  expect(result.current.forecast).toBeUndefined()
  expect(mockAsk).toHaveBeenCalledTimes(3)
})

it("says why the Host did not answer, and asks again when told to", async () => {
  mockAsk.mockRejectedValueOnce({ code: "offline", message: "no route" })
  const { result } = mount({ subject: "s", request: about("app") })
  await waitFor(() => expect(result.current.error).toBe("no route"))
  act(() => result.current.refresh())
  await waitFor(() => expect(result.current.forecast).toBeDefined())
  expect(result.current.error).toBeUndefined()
  // Docker may have been started in another window.
  act(() => void window.dispatchEvent(new Event("focus")))
  await waitFor(() => expect(mockAsk).toHaveBeenCalledTimes(3))
})

it("asks nothing without a request, and keeps what it knew", async () => {
  const { result, rerender } = mount({ subject: "s", request: about("app") })
  await waitFor(() => expect(result.current.forecast).toBeDefined())
  rerender({ subject: "s", request: null })
  expect(result.current).toMatchObject({ loading: false, forecast: { next: { projectId: "app" } } })
  expect(mockAsk).toHaveBeenCalledTimes(1)
})

it("waits until settings that are being edited rest", async () => {
  jest.useFakeTimers()
  const { result, rerender } = mount({ subject: "env", request: draft(1) })
  await act(async () => undefined)
  expect(mockAsk).toHaveBeenCalledTimes(1)
  rerender({ subject: "env", request: draft(2) })
  rerender({ subject: "env", request: draft(3) })
  expect(mockAsk).toHaveBeenCalledTimes(1)
  await act(async () => jest.advanceTimersByTime(300))
  expect(mockAsk).toHaveBeenCalledTimes(2)
  expect(mockAsk).toHaveBeenLastCalledWith(draft(3))
  expect(result.current.loading).toBe(false)
})

it("asks again when a sandbox starts or ends, for settings that say what runs now", async () => {
  jest.useFakeTimers()
  const { rerender, unmount } = mount({ subject: "s", request: about("app") })
  await act(async () => undefined)
  expect(mockInstanceListeners.size).toBe(0)
  rerender({ subject: "s", request: draft(1) })
  await act(async () => jest.advanceTimersByTime(300))
  expect(mockWatch).toHaveBeenCalled()
  const asked = mockAsk.mock.calls.length
  act(() => mockInstanceListeners.forEach((notify) => notify()))
  await act(async () => jest.advanceTimersByTime(300))
  expect(mockAsk).toHaveBeenCalledTimes(asked + 1)
  unmount()
  expect(mockInstanceListeners.size).toBe(0)
})
