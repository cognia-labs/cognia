/** @jest-environment node */
import { PluginDisposableScope, withPluginDisposableScope } from "./disposable-scope"
import { PLUGIN_RESOURCE_EFFECTS } from "./resource-effects"
import { spawnPluginProcess } from "./shell-process"
import { grantPluginPermission, invokePluginApi } from "./transport"

jest.mock("./transport", () => ({ invokePluginApi: jest.fn(), grantPluginPermission: jest.fn() }))
jest.mock("../security/permission-guard", () => ({
  getPermissionGuard: () => mockGuard,
  PermissionError: class extends Error {},
}))
jest.mock("../security/consent-broker", () => ({ getPluginConsentBroker: () => ({}) }))
const mockGuard = {
  require: jest.fn(),
  checkWithConsent: jest.fn(),
  getTier: jest.fn(() => "confirm"),
}
const invoke = jest.mocked(invokePluginApi)
beforeEach(() => {
  jest.clearAllMocks()
  mockGuard.checkWithConsent.mockResolvedValue(true)
  const bytes = Array.from(new TextEncoder().encode("你好"))
  const chunks = [bytes.slice(0, 2), bytes.slice(2), null]
  invoke.mockImplementation(async (_plugin, api, payload) => {
    if (api === "shell:spawn") return { id: "child", pid: 42 }
    if (api === "shell:wait") return 0
    if (api === "shell:read")
      return (payload as { stream: string }).stream === "stdout" ? chunks.shift() : null
    return null
  })
})
it("signals admission, decodes split UTF-8 and delivers a late exit callback once", async () => {
  const child = spawnPluginProcess("demo", "formatter", ["--version"])
  expect(() => child.pid).toThrow(/ready/)
  await expect(child.ready).resolves.toBe(42)
  expect(child.pid).toBe(42)
  expect(grantPluginPermission).toHaveBeenCalledWith("demo", "process:spawn", "user")
  expect(invoke).toHaveBeenCalledWith("demo", "shell:spawn", {
    command: "formatter",
    options: { args: ["--version"] },
  })
  const reader = child.stdout.getReader()
  await expect(reader.read()).resolves.toMatchObject({ value: "你好" })
  await expect(reader.read()).resolves.toMatchObject({ done: true })
  await expect(child.stderr.getReader().read()).resolves.toMatchObject({ done: true })
  await expect(child.exited).resolves.toBe(0)
  expect(invoke).toHaveBeenCalledWith("demo", "shell:release", { id: "child" })
  const callback = jest.fn()
  child.onExit(callback)
  await Promise.resolve()
  expect(callback).toHaveBeenCalledWith(0)
  await child.dispose()
  expect(invoke.mock.calls.filter((c) => c[1] === "shell:release")).toHaveLength(1)
})
it("streams large Unicode writes and closes stdin independently", async () => {
  const child = spawnPluginProcess("demo", "formatter")
  const writer = child.stdin.getWriter()
  const text = "a".repeat(16383) + "🧩".repeat(36000)
  await writer.write(text)
  await writer.close()
  const writes = invoke.mock.calls
    .filter((c) => c[1] === "shell:write")
    .map((c) => (c[2] as { data: string | null }).data)
  expect(writes.pop()).toBeNull()
  expect(writes.map((s) => Buffer.from(s!).toString()).join("")).toBe(text)
  expect(writes.every((s) => Buffer.byteLength(s!) <= 65536)).toBe(true)
  await child.dispose()
})
it("denied admission rejects both promises without opening any process", async () => {
  mockGuard.checkWithConsent.mockResolvedValueOnce(false)
  const child = spawnPluginProcess("demo", "formatter")
  await expect(child.ready).rejects.toThrow(/denied/i)
  await expect(child.exited).rejects.toThrow(/denied/i)
  expect(invoke).not.toHaveBeenCalled()
  await child.dispose()
})
it("teardown while consent is pending never starts a child", async () => {
  let resolve!: (ok: boolean) => void
  mockGuard.checkWithConsent.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    })
  )
  const child = spawnPluginProcess("demo", "formatter")
  const closed = child.dispose()
  resolve(true)
  await closed
  await expect(child.ready).rejects.toMatchObject({ name: "AbortError" })
  expect(invoke).not.toHaveBeenCalled()
})
it("preserves kill semantics and disposes late launches", async () => {
  const child = spawnPluginProcess("demo", "formatter")
  await child.ready
  expect(() => child.kill("unsupported")).toThrow()
  await child.kill()
  await child.dispose()
  expect(invoke).toHaveBeenCalledWith("demo", "shell:kill", { id: "child" })
  expect(invoke).toHaveBeenCalledWith("demo", "shell:release", { id: "child" })
})

it("keeps unread output after exit and releases when both streams are cancelled", async () => {
  const child = spawnPluginProcess("demo", "formatter")
  await child.exited
  await child.stdout.cancel()
  expect(invoke.mock.calls.some((c) => c[1] === "shell:release")).toBe(false)
  await child.stderr.cancel()
  expect(invoke).toHaveBeenCalledWith("demo", "shell:release", { id: "child" })
  await child.kill()
  expect(invoke.mock.calls.some((c) => c[1] === "shell:kill")).toBe(false)
})

it("releases a launch that finishes after disposal exactly once", async () => {
  let start!: () => void
  let finish!: () => void
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ id: "late", pid: 17 })
        start()
      })
  )
  const child = spawnPluginProcess("demo", "formatter")
  await started
  const closed = child.dispose()
  finish()
  await closed
  await child.dispose()
  await expect(child.ready).rejects.toMatchObject({ name: "AbortError" })
  expect(invoke.mock.calls.map((c) => c[1])).toEqual(["shell:spawn", "shell:release"])
})

function scopedLaunch() {
  const scope = new PluginDisposableScope("demo")
  const shell = withPluginDisposableScope(
    scope,
    "ctx.shell",
    { spawn: spawnPluginProcess },
    PLUGIN_RESOURCE_EFFECTS
  )
  const child = shell.spawn("demo", "formatter")
  expect(scope.getUnresolvedLabels()).toEqual(["ctx.shell.spawn"])
  return { scope, child }
}

it("removes a failed launch from the lifecycle ledger", async () => {
  invoke.mockRejectedValueOnce(new Error("launch failed"))
  const { scope, child } = scopedLaunch()
  await expect(child.ready).rejects.toThrow("launch failed")
  await new Promise((resolve) => setImmediate(resolve))
  expect(scope.hasUnresolvedResources()).toBe(false)
})

it("discards errored streams and frees the lifecycle entry after exit", async () => {
  const { scope, child } = scopedLaunch()
  await child.exited
  invoke.mockRejectedValueOnce(new Error("buffer exceeded"))
  await expect(child.stdout.getReader().read()).rejects.toThrow("buffer exceeded")
  await child.stderr.cancel()
  await new Promise((resolve) => setImmediate(resolve))
  expect(scope.hasUnresolvedResources()).toBe(false)
  expect(invoke).toHaveBeenCalledWith("demo", "shell:release", { id: "child" })
})

it("lets teardown retry a transient release failure", async () => {
  const { scope, child } = scopedLaunch()
  await child.exited
  invoke.mockRejectedValueOnce(new Error("host busy"))
  await expect(child.dispose()).rejects.toThrow("host busy")
  await child.dispose()
  expect(scope.hasUnresolvedResources()).toBe(false)
  expect(invoke.mock.calls.filter((c) => c[1] === "shell:release")).toHaveLength(2)
})

it("supports SIGTERM/SIGINT kill signals and AbortSignal cancellation", async () => {
  let resolveWait!: (code: number) => void
  const baseImpl = invoke.getMockImplementation()
  invoke.mockImplementation((pluginId, api, payload) => {
    if (api === "shell:wait") {
      return new Promise<number>((resolve) => {
        resolveWait = resolve
      })
    }
    return baseImpl ? baseImpl(pluginId, api, payload) : Promise.resolve(null)
  })
  try {
    const controller = new AbortController()
    const child = spawnPluginProcess("demo", "formatter", [], { signal: controller.signal })
    await child.ready
    await child.kill("SIGTERM")
    expect(invoke).toHaveBeenCalledWith("demo", "shell:kill", { id: "child", signal: "SIGTERM" })
    await child.kill("SIGINT")
    expect(invoke).toHaveBeenCalledWith("demo", "shell:kill", { id: "child", signal: "SIGINT" })
    expect(() => child.kill("SIGHUP" as never)).toThrow(/SIGKILL, SIGTERM, and SIGINT/)

    controller.abort()
    await new Promise((resolve) => setImmediate(resolve))
    expect(invoke).toHaveBeenCalledWith("demo", "shell:kill", { id: "child", signal: "SIGKILL" })
    resolveWait(137)
    await child.exited
    await child.dispose()
  } finally {
    if (baseImpl) invoke.mockImplementation(baseImpl)
  }
})
