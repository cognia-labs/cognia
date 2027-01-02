/**
 * @jest-environment jsdom
 */
jest.mock("@/lib/tauri/interactive-approval", () => ({
  ...jest.requireActual("@/lib/tauri/interactive-approval"),
}))
const call = jest.fn(async (_c: string, _a?: unknown): Promise<unknown> => null)
jest.mock("@/lib/tauri", () => ({ transport: { call: (c: string, a?: unknown) => call(c, a) } }))
const releaseOwner = jest.fn(async (_owner: string) => undefined)
jest.mock("@/lib/browser/shared-local-browser", () => ({
  releaseOwner: (owner: string) => releaseOwner(owner),
}))

import {
  __resetRunBrowserSessionsForTesting,
  closeRunBrowserSessions,
  dropRunBrowserSession,
  getRunBrowserSession,
  isRunBrowserGrantsPrimed,
  markRunBrowserGrantsPrimed,
  registerRunBrowserSession,
  prepareRunBrowserApproval,
  getRunBrowserApproval,
  switchRunBrowserSession,
} from "./session-registry"
import type { BrowserEngine } from "@/lib/browser/agent-engine"

const engine = {} as BrowserEngine

beforeEach(() => {
  jest.clearAllMocks()
  __resetRunBrowserSessionsForTesting()
})

describe("run browser session registry", () => {
  it("never requests device approval in the background and closes with the manual scope", async () => {
    const snapshot = await import("@/lib/runtime/runtime-snapshot-store")
    const approval = jest.requireMock<typeof import("@/lib/tauri/interactive-approval")>(
      "@/lib/tauri/interactive-approval"
    )
    snapshot.setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", hostKind: "desktop", platform: "web" },
      connectionState: "online",
      vaultState: "unlocked",
    })
    const scope = {
      authorize: jest.fn().mockResolvedValue(undefined),
      call: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn(),
    }
    const create = jest.spyOn(approval, "createInteractiveApprovalScope").mockReturnValue(scope)
    try {
      await expect(prepareRunBrowserApproval("run1", false)).rejects.toThrow(/manual/i)
      expect(scope.authorize).not.toHaveBeenCalled()
      await prepareRunBrowserApproval("run1", true)
      expect(scope.authorize).toHaveBeenCalledTimes(1)
      expect(getRunBrowserApproval("run1")).toBe(scope)
      registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
      await closeRunBrowserSessions("run1")
      expect(scope.call).toHaveBeenCalledWith("browser_session_close", { browserSessionId: "bs1" })
      expect(scope.clear).toHaveBeenCalled()
      expect(getRunBrowserApproval("run1")).toBeUndefined()
    } finally {
      snapshot.__resetRuntimeSnapshotForTesting()
      create.mockRestore()
    }
  })
  it("closes a paired run on its original Host and retains it until close completes", async () => {
    const { setActiveRemoteTransport } = await import("@/lib/tauri/transport-routing")
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    let finish!: () => void
    const closing = new Promise<void>((resolve) => {
      finish = resolve
    })
    const a = {
      call: jest.fn(async (name: string) =>
        name === "host_admin_lease_issue"
          ? { token: "mock", expiresAt: Date.now() + 600000 }
          : closing
      ),
      destroy: jest.fn(),
    }
    const b = { call: jest.fn() }
    try {
      setActiveRemoteTransport(a as unknown as import("@/lib/tauri/transport-types").Transport)
      setActiveRuntimeTargetContext("account_one", "host-one")
      await prepareRunBrowserApproval("moving", true)
      registerRunBrowserSession("moving", { browserSessionId: "run-a", engine })
      setActiveRemoteTransport(b as unknown as import("@/lib/tauri/transport-types").Transport)
      setActiveRuntimeTargetContext("account_one", "host-two")
      const cleanup = closeRunBrowserSessions("moving")
      expect(a.destroy).not.toHaveBeenCalled()
      expect(a.call).toHaveBeenCalledWith("browser_session_close", {
        browserSessionId: "run-a",
        adminLease: "mock",
      })
      finish()
      await cleanup
      expect(a.destroy).toHaveBeenCalledTimes(1)
      expect(b.call).not.toHaveBeenCalled()
      await closeRunBrowserSessions("moving")
      expect(a.call).toHaveBeenCalledTimes(2)
    } finally {
      finish()
      setActiveRemoteTransport(null)
      clearActiveRuntimeTargetContext()
    }
  })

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

  it("keeps the general browser next to one per website, and closes them all", async () => {
    const release = jest.fn(async () => undefined)
    registerRunBrowserSession("run1", { browserSessionId: "bs1", engine })
    registerRunBrowserSession("run1", { siteId: "shop", release, engine })
    expect(getRunBrowserSession("run1")?.siteId).toBe("shop")
    expect(switchRunBrowserSession("run1")?.browserSessionId).toBe("bs1")
    expect(switchRunBrowserSession("run1", "wiki")).toBeUndefined()
    expect(getRunBrowserSession("run1")?.browserSessionId).toBe("bs1")
    await closeRunBrowserSessions("run1")
    expect(release).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith("browser_session_close", { browserSessionId: "bs1" })
  })

  it("forgets a website's browser that closed under the run", async () => {
    const release = jest.fn(async () => undefined)
    registerRunBrowserSession("run1", { siteId: "shop", release, engine })
    dropRunBrowserSession("run1", "shop")
    expect(switchRunBrowserSession("run1", "shop")).toBeUndefined()
    await closeRunBrowserSessions("run1")
    expect(release).not.toHaveBeenCalled()
  })
})
