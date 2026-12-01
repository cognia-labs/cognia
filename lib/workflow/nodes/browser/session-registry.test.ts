/**
 * @jest-environment jsdom
 */
const call = jest.fn(async (_c: string, _a?: unknown): Promise<unknown> => null)
jest.mock("@/lib/tauri", () => ({ transport: { call: (c: string, a?: unknown) => call(c, a) } }))
const releaseOwner = jest.fn(async (_owner: string) => undefined)
jest.mock("@/lib/browser/shared-local-browser", () => ({
  releaseOwner: (owner: string) => releaseOwner(owner),
}))

import {
  __resetRunBrowserSessionsForTesting,
  closeRunBrowserSessions,
  getRunBrowserSession,
  isRunBrowserGrantsPrimed,
  markRunBrowserGrantsPrimed,
  registerRunBrowserSession,
} from "./session-registry"
import type { BrowserEngine } from "@/lib/browser/agent-engine"

const engine = {} as BrowserEngine

beforeEach(() => {
  jest.clearAllMocks()
  __resetRunBrowserSessionsForTesting()
})

describe("run browser session registry", () => {
  it("hands the same session back for the same run", () => {
    registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
    expect(getRunBrowserSession("run1")).toMatchObject({ browserSessionId: "bs1" })
    expect(getRunBrowserSession("run2")).toBeUndefined()
  })

  it("closes the session on the runtime and forgets it", async () => {
    registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
    await closeRunBrowserSessions("run1")
    expect(call).toHaveBeenCalledWith("browser_session_close", { browserSessionId: "bs1" })
    expect(getRunBrowserSession("run1")).toBeUndefined()
  })

  it("is safe to call twice, and for a run that never opened one", async () => {
    registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
    await closeRunBrowserSessions("run1")
    await closeRunBrowserSessions("run1")
    await closeRunBrowserSessions("never")
    expect(call).toHaveBeenCalledTimes(1)
  })

  it("does not fail a finished run when the runtime already reaped the session", async () => {
    call.mockRejectedValue(new Error("unknown session"))
    registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
    await expect(closeRunBrowserSessions("run1")).resolves.toBeUndefined()
    expect(getRunBrowserSession("run1")).toBeUndefined()
  })

  it("releases a local-chromium workflow owner and clears grant priming on run close", async () => {
    markRunBrowserGrantsPrimed("run-local")
    expect(isRunBrowserGrantsPrimed("run-local")).toBe(true)
    registerRunBrowserSession("run-local", {
      backend: "local-chromium",
      localOwner: "workflow:run-local",
      engine,
    })
    await closeRunBrowserSessions("run-local")
    expect(releaseOwner).toHaveBeenCalledWith("workflow:run-local")
    expect(call).not.toHaveBeenCalled()
    expect(isRunBrowserGrantsPrimed("run-local")).toBe(false)
    expect(getRunBrowserSession("run-local")).toBeUndefined()
  })
})
