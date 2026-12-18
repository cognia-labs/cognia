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

describe("usePluginConfigTest", () => {
  it("runs the test with the candidate and keeps the result", async () => {
    testPluginConfig.mockResolvedValue(passed)
    const { result } = renderHook(() => usePluginConfigTest("p"))
    let returned: unknown
    await act(async () => {
      returned = await result.current.run({ url: "u" })
    })
    expect(testPluginConfig).toHaveBeenCalledWith(
      "p",
      { url: "u" },
      {
        signal: expect.any(AbortSignal),
      }
    )
    expect(returned).toEqual(passed)
    expect(result.current.result).toEqual(passed)
    expect(result.current.running).toBe(false)
    act(() => result.current.reset())
    expect(result.current.result).toBeNull()
  })

  it("reports a test that could not run", async () => {
    const failure = new Error("no-config-test")
    testPluginConfig.mockRejectedValue(failure)
    const { result } = renderHook(() => usePluginConfigTest("p"))
    await act(async () => {
      await expect(result.current.run({})).resolves.toBeNull()
    })
    expect(result.current.error).toBe(failure)
    expect(result.current.result).toBeNull()
  })

  it("cancels the previous test when a new one starts", async () => {
    const settleFirst = controllableTest()
    testPluginConfig.mockResolvedValueOnce(passed)
    const { result } = renderHook(() => usePluginConfigTest("p"))
    let first: Promise<unknown> | undefined
    act(() => {
      first = result.current.run({ n: 1 })
    })
    expect(result.current.running).toBe(true)
    await act(async () => {
      await result.current.run({ n: 2 })
    })
    await expect(first).resolves.toBeNull()
    settleFirst({ ok: false, checkedAt: 0 })
    expect(result.current.result).toEqual(passed)
    expect(result.current.error).toBeNull()
  })

  it("cancels on request", async () => {
    controllableTest()
    const { result } = renderHook(() => usePluginConfigTest("p"))
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.run({})
    })
    act(() => result.current.cancel())
    await act(async () => {
      await expect(pending).resolves.toBeNull()
    })
    expect(result.current.running).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it("cancels and clears when the plugin changes or the hook unmounts", async () => {
    testPluginConfig.mockResolvedValueOnce(passed)
    const { result, rerender, unmount } = renderHook(({ id }) => usePluginConfigTest(id), {
      initialProps: { id: "p" },
    })
    await act(async () => {
      await result.current.run({})
    })
    rerender({ id: "q" })
    expect(result.current.result).toBeNull()

    controllableTest()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = result.current.run({})
    })
    unmount()
    await expect(pending).resolves.toBeNull()
  })

  it("refuses to run without a plugin", async () => {
    const { result } = renderHook(() => usePluginConfigTest(null))
    await expect(result.current.run({})).rejects.toThrow("no plugin")
  })
})
