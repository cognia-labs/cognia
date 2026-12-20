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

it("answers simple V2 forms through ctx.session.form.reply when available", async () => {
  readFileSync.mockImplementation((path) =>
    String(path).endsWith("agent-monitor.json")
      ? JSON.stringify({ port: 1, token: "tok", caPath: "ca.pem" })
      : "PEM"
  )
  const reply = jest.fn(async () => undefined)
  const cancel = jest.fn(async () => undefined)
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("/api/fleet/opencode/commands")) {
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })
    }
    const body = JSON.parse(String(init.body))
    if (body.event === "PermissionRequest" && body.payload.tool_name === "AskUserQuestion") {
      return new Response(
        JSON.stringify({
          status: "allow",
          updatedInput: { answers: { "Package manager?": "pnpm" } },
        })
      )
    }
    return new Response("")
  })
  let stop
  try {
    async function* events() {
      yield {
        type: "form.created",
        data: {
          form: {
            id: "form_1",
            sessionID: "ses_1",
            title: "Choose",
            fields: [
              {
                key: "pm",
                type: "string",
                title: "Package manager?",
                options: [{ value: "pnpm", label: "pnpm" }],
              },
            ],
          },
        },
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    stop = await plugin.setup({
      event: { subscribe: events },
      session: { prompt: jest.fn(), interrupt: jest.fn(), form: { reply, cancel } },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(reply).toHaveBeenCalledWith({
      sessionID: "ses_1",
      formID: "form_1",
      answer: { pm: "pnpm" },
    })
  } finally {
    stop?.()
    fetch.mockRestore()
  }
})
