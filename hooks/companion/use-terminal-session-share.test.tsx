/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

const guardOutcome: { blocked: string | null } = { blocked: null }
jest.mock("@/hooks/use-biometric-guard", () => ({
  useBiometricGuard: () => async (_gate: unknown, action: () => Promise<unknown>) =>
    guardOutcome.blocked
      ? { kind: "blocked", reason: guardOutcome.blocked }
      : { kind: "ok", value: await action() },
}))
jest.mock("@/hooks/use-biometric-block-reason", () => ({
  useBiometricBlockReason: () => (reason: string) => reason,
}))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }))

const api = { list: jest.fn(), set: jest.fn(), revoke: jest.fn() }
jest.mock("@/lib/terminal/collaboration/session-shares", () => ({
  ...jest.requireActual("@/lib/terminal/collaboration/session-shares"),
  listTerminalShares: (...a: unknown[]) => api.list(...a),
  setTerminalShare: (...a: unknown[]) => api.set(...a),
  revokeTerminalShare: (...a: unknown[]) => api.revoke(...a),
}))

import { useTerminalSessionShares } from "./use-terminal-session-share"

const phone = { deviceId: "d", label: "Phone" }
const row = (expiresAt: number) => ({
  deviceId: "d",
  sessionId: "s",
  mode: "view",
  createdAt: 1,
  expiresAt,
})

beforeEach(() => {
  jest.clearAllMocks()
  guardOutcome.blocked = null
  api.list.mockResolvedValue([])
  api.set.mockResolvedValue(undefined)
  api.revoke.mockResolvedValue(true)
})
afterEach(() => jest.useRealTimers())

async function mounted() {
  const view = renderHook(() => useTerminalSessionShares("s", true))
  await waitFor(() => expect(view.result.current.shares).toBeDefined())
  return view
}

describe("useTerminalSessionShares", () => {
  it("shares behind the guard and reads the list back", async () => {
    const { result } = await mounted()
    api.list.mockResolvedValue([row(4_000_000_000)])
    const before = Math.floor(Date.now() / 1000)
    await act(() => result.current.share(phone, "view", "1h"))
    expect(api.set).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "d", sessionId: "s", mode: "view" })
    )
    expect(api.set.mock.calls[0][0].expiresAt - before).toBeGreaterThanOrEqual(3_600)
    await waitFor(() => expect(result.current.shares?.has("d")).toBe(true))
  })

  it("grants nothing when the guard blocks, and says so unless cancelled", async () => {
    const { result } = await mounted()
    guardOutcome.blocked = "cancelled"
    await act(() => result.current.share(phone, "control", "1h"))
    expect(toastError).not.toHaveBeenCalled()
    guardOutcome.blocked = "unavailable"
    await act(() => result.current.share(phone, "control", "1h"))
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(api.set).not.toHaveBeenCalled()
  })

  it("stops without the guard and reports a failed stop", async () => {
    const { result } = await mounted()
    guardOutcome.blocked = "unavailable"
    await act(() => result.current.stop(phone))
    expect(api.revoke).toHaveBeenCalledWith({ deviceId: "d", sessionId: "s" })
    api.revoke.mockRejectedValue(new Error("x"))
    await act(() => result.current.stop(phone))
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("still has access"))
  })

  it("rereads when the next share ends", async () => {
    jest.useFakeTimers()
    api.list.mockResolvedValueOnce([row(Math.floor(Date.now() / 1000) + 5)])
    const { result } = renderHook(() => useTerminalSessionShares("s", true))
    await act(async () => {})
    expect(result.current.shares?.size).toBe(1)
    await act(() => jest.advanceTimersByTimeAsync(7_000))
    expect(result.current.shares?.size).toBe(0)
  })

  it("reads nothing while disabled", () => {
    renderHook(() => useTerminalSessionShares("s", false))
    expect(api.list).not.toHaveBeenCalled()
  })
})
