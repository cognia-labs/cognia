/** @jest-environment jsdom */

const testPluginConfig = jest.fn()

jest.mock("@/lib/plugin/core/plugin-config-test", () => ({
  testPluginConfig: (...args: unknown[]) => testPluginConfig(...args),
}))

import { act, renderHook } from "@testing-library/react"

import { usePluginConfigTest } from "./use-plugin-config-test"

/** A test that settles when told to, and rejects with the abort reason when aborted. */
function controllableTest() {
  let settle: ((value: unknown) => void) | undefined
  testPluginConfig.mockImplementationOnce(
    (_id: string, _candidate: unknown, options: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        settle = resolve
        options.signal.addEventListener("abort", () => reject(options.signal.reason))
      })
  )
  return (value: unknown) => settle?.(value)
}

const passed = { ok: true, message: "Connected", checkedAt: 1 }

beforeEach(() => jest.clearAllMocks())

const saved = { url: "saved" }

function render(candidate: Record<string, unknown> = { url: "u" }) {
  return renderHook(
    (props: { id: string; candidate: Record<string, unknown>; saved: Record<string, unknown> }) =>
      usePluginConfigTest(props.id, { candidate: props.candidate, saved: props.saved }),
    { initialProps: { id: "p", candidate, saved } }
  )
}

describe("usePluginConfigTest", () => {
  it("tests the values on screen against the saved ones of the same scope", async () => {
    testPluginConfig.mockResolvedValue(passed)
    const { result } = render()
    let returned: unknown
    await act(async () => {
      returned = await result.current.run()
    })
    expect(testPluginConfig).toHaveBeenCalledWith(
      "p",
      { url: "u" },
      { saved, signal: expect.any(AbortSignal) }
    )
    expect(returned).toEqual(passed)
    expect(result.current.result).toEqual(passed)
    expect(result.current.running).toBe(false)
  })

  it("reports a test that could not run", async () => {
    const failure = new Error("no-config-test")
    testPluginConfig.mockRejectedValue(failure)
    const { result } = render()
    await act(async () => {
      await expect(result.current.run()).resolves.toBeNull()
    })
    expect(result.current.error).toBe(failure)
    expect(result.current.result).toBeNull()
  })

  it("cancels the previous test when a new one starts", async () => {
    const settleFirst = controllableTest()
    testPluginConfig.mockResolvedValueOnce(passed)
    const { result } = render()
    let first: Promise<unknown> | undefined
    act(() => {
      first = result.current.run()
    })
    expect(result.current.running).toBe(true)
    await act(async () => {
      await result.current.run()
    })
    await expect(first).resolves.toBeNull()
    settleFirst({ ok: false, checkedAt: 0 })
    expect(result.current.result).toEqual(passed)
    expect(result.current.error).toBeNull()
  })

  it("cancels on request", async () => {
    controllableTest()
    const { result } = render()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.run()
    })
    act(() => result.current.cancel())
    await act(async () => {
      await expect(pending).resolves.toBeNull()
    })
    expect(result.current.running).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it.each([
    ["an edit", { id: "p", candidate: { url: "edited" }, saved }],
    ["another scope", { id: "p", candidate: { url: "u" }, saved: { url: "workspace" } }],
    ["another plugin", { id: "q", candidate: { url: "u" }, saved }],
  ])("drops the result and the test in flight on %s", async (_label, next) => {
    testPluginConfig.mockResolvedValueOnce(passed)
    const { result, rerender } = render()
    await act(async () => {
      await result.current.run()
    })
    expect(result.current.result).toEqual(passed)
    rerender(next)
    expect(result.current.result).toBeNull()

    rerender({ id: "p", candidate: { url: "u" }, saved })
    const settle = controllableTest()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.run()
    })
    rerender(next)
    expect(result.current.running).toBe(false)
    await act(async () => {
      settle(passed)
      await expect(pending).resolves.toBeNull()
    })
    expect(result.current.result).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it("cancels when the hook unmounts", async () => {
    controllableTest()
    const { result, unmount } = render()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.run()
    })
    unmount()
    await expect(pending).resolves.toBeNull()
  })
})
