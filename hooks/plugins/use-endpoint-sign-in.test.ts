/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

const mockSignIn = jest.fn()
const mockRead = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => {
  class DiscoveryRequestError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return {
    DiscoveryRequestError,
    changeSignIn: (...args: unknown[]) => mockSignIn(...args),
    readDiscovery: (...args: unknown[]) => mockRead(...args),
  }
})
const mockOpen = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/native/opener", () => ({ openUrl: (...args: unknown[]) => mockOpen(...args) }))
let mockDesktop = true
const mockListen = jest.fn()
const mockWait = jest.fn()
const mockUnlisten = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/endpoints/device-callback", () => ({
  ...jest.requireActual("@/lib/plugin/endpoints/device-callback"),
  canListenForSignIn: () => mockDesktop,
  listenForSignIn: (...args: unknown[]) => mockListen(...args),
  waitForSignIn: (...args: unknown[]) => mockWait(...args),
  stopListeningForSignIn: (...args: unknown[]) => mockUnlisten(...args),
}))

import { DiscoveryRequestError } from "@/lib/plugin/discovery/client"
import { PASTED_CALLBACK_URL } from "@/lib/plugin/endpoints/device-callback"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import { SIGN_IN_POLL_MS, useEndpointSignIn } from "./use-endpoint-sign-in"

const endpoint = { pluginId: "demo", endpointId: "one" }
const page = { done: "yes", failed: "no" }
const pending = () => ({
  status: "pending",
  attemptId: "a1",
  authorizationUrl: "https://id.test/authorize",
  expiresAtMs: Date.now() + 600_000,
})
const requests = () => mockSignIn.mock.calls.map(([, request]) => request)
const mount = () => renderHook(() => useEndpointSignIn("host", endpoint, page))

beforeEach(() => {
  mockDesktop = true
  mockSignIn.mockReset().mockImplementation(async (_host, { op }) => (op === "start" ? pending() : null))
  mockRead.mockReset()
  mockOpen.mockClear()
  mockUnlisten.mockClear()
  mockListen.mockReset().mockResolvedValue({ listenerId: "l1", url: "http://127.0.0.1:5/callback" })
  mockWait.mockReset().mockResolvedValue({ code: "c", state: "s", iss: "https://id.test" })
})
afterEach(() => jest.useRealTimers())

it("signs in from a desktop, whichever Host keeps the token", async () => {
  const { result } = mount()
  expect(result.current.state.step).toBe("ready")
  act(() => result.current.start())
  await waitFor(() => expect(result.current.state.step).toBe("done"))
  expect(mockListen).toHaveBeenCalledWith(page)
  expect(requests()).toEqual([
    { op: "start", ...endpoint, callback: { kind: "loopback", url: "http://127.0.0.1:5/callback" } },
    { op: "complete", attemptId: "a1", code: "c", state: "s", iss: "https://id.test" },
  ])
  expect(mockSignIn.mock.calls.every(([host]) => host === "host")).toBe(true)
  expect(mockOpen).toHaveBeenCalledWith("https://id.test/authorize")
})

it("says when the person refused, and forgets the attempt on the Host", async () => {
  mockWait.mockResolvedValue({ error: "access_denied", state: "s" })
  const { result } = mount()
  act(() => result.current.start())
  await waitFor(() =>
    expect(result.current.state).toEqual({ step: "problem", problem: "refused" })
  )
  expect(requests().at(-1)).toEqual({ op: "cancel", attemptId: "a1" })
})

it("says when nobody came back in time, and why the Host said no", async () => {
  mockWait.mockResolvedValue(null)
  const { result } = mount()
  act(() => result.current.start())
  await waitFor(() =>
    expect(result.current.state).toEqual({ step: "problem", problem: "expired" })
  )
  mockSignIn.mockRejectedValueOnce(new DiscoveryRequestError("gone"))
  act(() => result.current.start())
  await waitFor(() => expect(result.current.state).toEqual({ step: "problem", problem: "gone" }))
  expect(mockUnlisten).toHaveBeenCalledWith("l1")
})

it("leaves nothing open when the dialog goes", async () => {
  mockWait.mockImplementation(() => new Promise(() => undefined))
  const { result, unmount } = mount()
  act(() => result.current.start())
  await waitFor(() => expect(result.current.state.step).toBe("browser"))
  act(() => result.current.reopen())
  expect(mockOpen).toHaveBeenCalledTimes(2)
  unmount()
  expect(mockUnlisten).toHaveBeenCalledWith("l1")
  expect(requests().at(-1)).toEqual({ op: "cancel", attemptId: "a1" })
})

it("stops an attempt that the Host opens after the dialog has gone", async () => {
  let open: (value: unknown) => void = () => undefined
  mockSignIn.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)))
  const { result, unmount } = mount()
  act(() => result.current.start())
  await waitFor(() => expect(mockSignIn).toHaveBeenCalled())
  unmount()
  await act(async () => open(pending()))
  expect(requests().at(-1)).toEqual({ op: "cancel", attemptId: "a1" })
  expect(mockOpen).not.toHaveBeenCalled()
})

it("waits for the approval of the Host and starts again after it", async () => {
  mockSignIn.mockRejectedValueOnce(new HostConsentRequiredError("wait", "K7Q2"))
  const { result } = mount()
  act(() => result.current.start())
  await waitFor(() => expect(result.current.approval.waiting?.code).toBe("K7Q2"))
  expect(mockUnlisten).toHaveBeenCalledWith("l1")
  act(() => result.current.approval.waiting?.again())
  await waitFor(() => expect(result.current.state.step).toBe("done"))
})

describe("without a desktop", () => {
  beforeEach(() => {
    mockDesktop = false
  })

  it("lets the Host receive the answer when it has an address", async () => {
    jest.useFakeTimers()
    mockRead
      .mockResolvedValueOnce({ signedIn: false, expiresAtMs: null, pendingAttemptId: "a1" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ signedIn: true, expiresAtMs: null, pendingAttemptId: null })
    const { result } = mount()
    await act(async () => result.current.start())
    expect(requests()[0].callback).toEqual({ kind: "public" })
    expect(result.current.state).toMatchObject({ step: "browser", paste: false })
    for (const step of ["browser", "browser", "done"]) {
      await act(() => jest.advanceTimersByTimeAsync(SIGN_IN_POLL_MS))
      expect(result.current.state.step).toBe(step)
    }
    expect(mockListen).not.toHaveBeenCalled()
  })

  it("notices that the attempt has ended without a sign-in", async () => {
    jest.useFakeTimers()
    mockRead.mockResolvedValue({ signedIn: false, expiresAtMs: null, pendingAttemptId: null })
    const { result } = mount()
    await act(async () => result.current.start())
    await act(() => jest.advanceTimersByTimeAsync(SIGN_IN_POLL_MS))
    expect(result.current.state).toEqual({ step: "problem", problem: "expired" })
  })

  it("asks for the last address when the Host has none", async () => {
    mockSignIn.mockResolvedValueOnce({ status: "no-public-address" })
    const { result } = mount()
    act(() => result.current.start())
    await waitFor(() => expect(result.current.state).toMatchObject({ paste: true }))
    expect(requests()[1].callback).toEqual({ kind: "loopback", url: PASTED_CALLBACK_URL })
    expect(result.current.paste("https://id.test/authorize")).toBe(false)
    await act(async () => {
      expect(result.current.paste(`${PASTED_CALLBACK_URL}?code=c&state=s`)).toBe(true)
    })
    expect(requests().at(-1)).toEqual({ op: "complete", attemptId: "a1", code: "c", state: "s" })
    expect(result.current.state.step).toBe("done")
  })
})
