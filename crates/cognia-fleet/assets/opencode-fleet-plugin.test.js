/** @jest-environment node */
import { getEventListeners } from "node:events"
import { readFileSync } from "node:fs"
import plugin from "./opencode-fleet-plugin"

// No monitor is running. Both loops should idle and release each completed wait.
jest.mock("node:fs", () => ({ readFileSync: jest.fn(() => "null") }))

it("retains only the current waits after 100 idle cycles and none after shutdown", async () => {
  jest.useFakeTimers()
  const subscribe = jest.fn(() => [])
  const stop = await plugin.setup({ event: { subscribe } })
  const { signal } = subscribe.mock.calls[0][0]
  try {
    await jest.advanceTimersByTimeAsync(75_000)
    expect(subscribe).toHaveBeenCalledTimes(76)
    // 75 reconnects plus 25 monitor polls. Only the two current waits remain.
    expect(getEventListeners(signal, "abort")).toHaveLength(2)
  } finally {
    stop()
    jest.useRealTimers()
  }
  expect(getEventListeners(signal, "abort")).toHaveLength(0)
})

it("does not schedule another wait when shutdown interrupts an announcement", async () => {
  jest.useFakeTimers()
  readFileSync.mockReturnValueOnce(JSON.stringify({ port: 1, token: "test", caPath: "test.pem" }))
  let signal
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
    signal = init.signal
    return new Response("")
  })
  try {
    const stop = await plugin.setup({ event: { subscribe: () => [] } })
    stop()
    await jest.advanceTimersByTimeAsync(0)
    expect(signal.aborted).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    fetch.mockRestore()
    jest.useRealTimers()
  }
})
