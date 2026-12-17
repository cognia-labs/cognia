/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"

const toastError = jest.fn()
const toastWarning = jest.fn()
const toastInfo = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}))
const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

import { useDiagnosticToast } from "./use-diagnostic-toast"

beforeEach(() => {
  toastError.mockClear()
  toastWarning.mockClear()
  toastInfo.mockClear()
  push.mockClear()
})

describe("useDiagnosticToast", () => {
  it("classifies a raw auth error into a localized hint toast with Open Settings action", () => {
    const openSettings = jest.fn()
    const { result } = renderHook(() => useDiagnosticToast())

    const diagnostic = result.current(new Error("Invalid API key provided"), {
      source: "provider",
      deps: { openSettings },
    })

    expect(diagnostic.code).toBe("unauthorized")
    expect(toastError).toHaveBeenCalledTimes(1)
    const [title, opts] = toastError.mock.calls[0]
    expect(title).toMatch(/unauthorized|authentication|credentials/i)
    // Uses localized hint rather than raw provider text
    expect(opts.description).not.toBe("Invalid API key provided")
    expect(opts.action?.label).toBeTruthy()
    opts.action.onClick()
    expect(openSettings).toHaveBeenCalledWith("ai-connections", undefined)
  })

  it("wires wait-and-retry countdown through the caller's onRetry handler", () => {
    const onRetry = jest.fn()
    const { result } = renderHook(() => useDiagnosticToast())

    const diagnostic = result.current(new Error("Too many requests"), {
      source: "provider",
      meta: { httpStatus: 429, retryAfterMs: 15_000 },
      onRetry,
    })

    expect(diagnostic.code).toBe("rateLimited")
    expect(toastWarning).toHaveBeenCalledTimes(1)
    const [, opts] = toastWarning.mock.calls[0]
    expect(opts.action?.label).toContain("15")
    opts.action.onClick()
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("keeps unknown errors concise and still attaches a Copy Report / View Logs action", () => {
    const deliverReport = jest.fn(async () => undefined)
    const { result } = renderHook(() => useDiagnosticToast())

    const diagnostic = result.current(new Error(`unusual fault\n${"x".repeat(300)}`), {
      source: "settings",
      title: "Custom save failed",
      toastId: "save-1",
      deps: { deliverReport },
    })

    expect(diagnostic.code).toBe("unknown")
    expect(toastError).toHaveBeenCalledTimes(1)
    const [title, opts] = toastError.mock.calls[0]
    expect(title).toBe("Custom save failed")
    expect(opts.id).toBe("save-1")
    expect(opts.description.length).toBeLessThanOrEqual(161)
    expect(opts.action?.label).toBeTruthy()
  })
})
