/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"
import { createDiagnostic } from "@cognia/diagnostics"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

import {
  buildDefaultDiagnosticHandlers,
  useDefaultDiagnosticHandlers,
} from "./use-default-diagnostic-handlers"

const diag = (code: Parameters<typeof createDiagnostic>[0], init = {}) =>
  createDiagnostic(code, { source: "chat", now: () => 0, id: "d1", ...init })

beforeEach(() => {
  push.mockClear()
})

describe("buildDefaultDiagnosticHandlers", () => {
  it("wires all global diagnostic actions without dropping reauth, reconnect, or support reports", async () => {
    const deps = {
      navigate: jest.fn(),
      openSettings: jest.fn(),
      reload: jest.fn(),
      restartSidecar: jest.fn(async () => undefined),
      exportCrashLog: jest.fn(async () => undefined),
      openExternal: jest.fn(async () => undefined),
      writeClipboard: jest.fn(async () => undefined),
      deliverReport: jest.fn(async () => undefined),
    }
    const diagnostic = diag("unauthorized", {
      message: "401 invalid key",
      meta: { providerId: "openai" },
    })
    const handlers = buildDefaultDiagnosticHandlers(diagnostic, deps)

    handlers["open-settings"]?.({ kind: "open-settings", section: "ai-connections" })
    expect(deps.openSettings).toHaveBeenCalledWith("ai-connections", "openai")

    handlers.reauth?.({ kind: "reauth", providerId: "anthropic" })
    expect(deps.openSettings).toHaveBeenCalledWith("ai-connections", "anthropic")

    handlers["reconnect-adapter"]?.({ kind: "reconnect-adapter" })
    expect(deps.openSettings).toHaveBeenCalledWith("connections")

    handlers["reconnect-external-agent"]?.({ kind: "reconnect-external-agent" })
    expect(deps.openSettings).toHaveBeenCalledWith("external-bridge")

    handlers["locate-binary"]?.({ kind: "locate-binary" })
    expect(deps.openSettings).toHaveBeenCalledWith("external-bridge")

    handlers["view-logs"]?.({ kind: "view-logs" })
    expect(deps.navigate).toHaveBeenCalledWith("/logs")

    handlers["reload-app"]?.({ kind: "reload-app" })
    expect(deps.reload).toHaveBeenCalledTimes(1)

    handlers["restart-sidecar"]?.({ kind: "restart-sidecar" })
    handlers["export-crash-log"]?.({ kind: "export-crash-log" })
    handlers["copy-install-command"]?.({ kind: "copy-install-command", command: "npm i -g codex" })
    handlers["open-external"]?.({ kind: "open-external", url: "https://cognia.dev" })
    handlers["copy-report"]?.({ kind: "copy-report" })
    handlers["report-issue"]?.({ kind: "report-issue" })

    await new Promise((resolve) => setImmediate(resolve))
    expect(deps.restartSidecar).toHaveBeenCalledTimes(1)
    expect(deps.exportCrashLog).toHaveBeenCalledTimes(1)
    expect(deps.writeClipboard).toHaveBeenCalledWith("npm i -g codex")
    expect(deps.openExternal).toHaveBeenCalledWith("https://cognia.dev")
    expect(deps.deliverReport).toHaveBeenCalledWith("copy", diagnostic)
    expect(deps.deliverReport).toHaveBeenCalledWith("issue", diagnostic)
  })

  it("swallows and logs async failures from restartSidecar instead of throwing unhandled rejections", async () => {
    const deps = {
      navigate: jest.fn(),
      restartSidecar: jest.fn(async () => {
        throw new Error("sidecar restart failed")
      }),
    }
    const handlers = buildDefaultDiagnosticHandlers(diag("sidecarExited"), deps)
    expect(() => handlers["restart-sidecar"]?.({ kind: "restart-sidecar" })).not.toThrow()
    await new Promise((resolve) => setImmediate(resolve))
    expect(deps.restartSidecar).toHaveBeenCalledTimes(1)
  })

  it("lets caller overrides win over defaults", () => {
    const customOpenSettings = jest.fn()
    const retry = jest.fn()
    const { result } = renderHook(() =>
      useDefaultDiagnosticHandlers(diag("rateLimited"), {
        "open-settings": customOpenSettings,
        retry,
      })
    )
    result.current["open-settings"]?.({ kind: "open-settings", section: "ai-connections" })
    result.current.retry?.({ kind: "retry" })
    result.current["view-logs"]?.({ kind: "view-logs" })

    expect(customOpenSettings).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith("/logs")
  })

  it("deep-links ai-connections with the failing providerId when using default openSettings", () => {
    const navigate = jest.fn()
    const handlers = buildDefaultDiagnosticHandlers(
      diag("unauthorized", { meta: { providerId: "anthropic" } }),
      { navigate }
    )
    handlers["open-settings"]?.({ kind: "open-settings", section: "ai-connections" })
    expect(navigate).toHaveBeenCalledWith("/settings?section=ai-connections&provider=anthropic")
  })
})
