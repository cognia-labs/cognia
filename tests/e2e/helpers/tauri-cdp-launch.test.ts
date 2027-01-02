import { execFile, spawn, type ChildProcess } from "node:child_process"
import { devNull } from "node:os"
import { EventEmitter, once } from "node:events"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:http"
import { launchTauriCdp, requireTauriWindowOptIn } from "./tauri-cdp-launch"

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  spawn: jest.fn(),
  execFile: jest.fn(),
}))
jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  rm: jest.fn(jest.requireActual("node:fs/promises").rm),
}))

const mockSpawn = jest.mocked(spawn)
const taskkill = execFile as unknown as jest.Mock
const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const environment = process.env

function mockApp(pid?: number) {
  const app = Object.assign(new EventEmitter(), {
    pid,
    unref: jest.fn(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: jest.fn(() => {
      app.signalCode = "SIGTERM"
      app.emit("exit", null, app.signalCode)
      return true
    }),
  })
  mockSpawn.mockReturnValue(app as unknown as ChildProcess)
  return app
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  jest.replaceProperty(process, "env", {
    ...environment,
    PLAYWRIGHT_TAURI: "1",
    PLAYWRIGHT_TAURI_ALLOW_WINDOW: "1",
    COGNIA_E2E_CONSENT_PROBE: "0",
    GIT_INDEX_FILE: "parent-index",
    Git_Dir: "parent-repository",
    PLAYWRIGHT_TAURI_BIN: process.execPath,
    E2E_ANTHROPIC_BASE_URL: "http://127.0.0.1:7922",
    E2E_ANTHROPIC_CONTROL_TOKEN: "mock-control-only",
    ANTHROPIC_API_KEY: "inherited",
    ANTHROPIC_AUTH_TOKEN: "inherited",
    CLAUDE_CODE_OAUTH_TOKEN: "inherited",
    COGNIA_DEV_KEYCHAIN: "1",
    COGNIA_MASTER_KEY: "inherited",
    COGNIA_MASTER_KEY_FILE: "inherited",
  })
  delete process.env.WEBVIEW2_REMOTE_DEBUGGING_PORT
  delete process.env.E2E_TAURI_ANTHROPIC_BASE_URL
})

afterEach(() => {
  Object.defineProperty(process, "platform", platform)
  jest.useRealTimers()
  jest.restoreAllMocks()
  jest.mocked(rm).mockClear()
  taskkill.mockReset()
  mockSpawn.mockReset()
})

test("a stale desktop endpoint cannot replace managed startup even with window consent", () => {
  process.env.PLAYWRIGHT_NO_GLOBAL_SETUP = "1"
  process.env.PLAYWRIGHT_TAURI_CDP_WS = "ws://127.0.0.1:9999/devtools/browser/stale"
  expect(() => requireTauriWindowOptIn()).toThrow("PLAYWRIGHT_NO_GLOBAL_SETUP")
})

test.each(["darwin", "linux"])("WebView2 never tries to start a binary on %s", async (value) => {
  Object.defineProperty(process, "platform", { ...platform, value })
  process.env.PLAYWRIGHT_TAURI_BIN = "missing-e2e-shell"
  await expect(launchTauriCdp()).rejects.toThrow("WebView2 over CDP on Windows")
  expect(mockSpawn).not.toHaveBeenCalled()
})

test("direct Windows startup refuses an implicit window even with a prebuilt binary", async () => {
  process.env.PLAYWRIGHT_TAURI_ALLOW_WINDOW = "0"
  mockSpawn.mockImplementationOnce(() => {
    throw new Error("unexpected native launch")
  })
  await expect(launchTauriCdp()).rejects.toThrow("PLAYWRIGHT_TAURI_ALLOW_WINDOW")
  expect(mockSpawn).not.toHaveBeenCalled()
})

async function windowsApp() {
  const app = mockApp(43210)
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const port = new URL(String(url)).port
    return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test` })
  })
  const handle = await launchTauriCdp()
  const options = mockSpawn.mock.calls[0][2]!
  const folder = options.env!.WEBVIEW2_USER_DATA_FOLDER!
  return { app, handle, folder, options }
}

test("Windows uses the isolated model endpoint and waits for exit before deleting the profile", async () => {
  process.env.E2E_TAURI_ANTHROPIC_BASE_URL = "http://127.0.0.1:7993"
  const { app, handle, folder, options } = await windowsApp()
  taskkill.mockImplementation((_name, _args, _opts, done) => done(null, "", ""))
  const teardown = handle.teardown()
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(taskkill).toHaveBeenCalledWith(
      "taskkill",
      ["/PID", "43210", "/T", "/F"],
      expect.objectContaining({ timeout: 5_000, windowsHide: true }),
      expect.any(Function)
    )
    expect(rm).not.toHaveBeenCalled()
    expect(existsSync(folder)).toBe(true)
    expect(options.windowsHide).toBe(true)
    expect(options.env?.COGNIA_E2E_CONSENT_PROBE).toBe("1")
    expect(process.env.COGNIA_E2E_CONSENT_PROBE).toBe("0")
    expect(options.env?.GIT_INDEX_FILE).toBeUndefined()
    expect(options.env?.Git_Dir).toBeUndefined()
    expect(options.env?.GIT_CONFIG_NOSYSTEM).toBe("1")
    expect(options.env?.GIT_CONFIG_GLOBAL).toBe(devNull)
    expect(options.env?.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:7993")
  } finally {
    app.exitCode = 0
    app.emit("exit", 0, null)
    await teardown
  }
  expect(app.kill).not.toHaveBeenCalled()
  expect(existsSync(folder)).toBe(false)
})

test("a timed-out taskkill falls back to the child and waits for its exit before cleanup", async () => {
  const { app, handle, folder } = await windowsApp()
  taskkill.mockImplementation((_name, _args, _opts, done) => done(new Error("taskkill timeout")))
  app.kill.mockImplementation(() => true)
  const teardown = handle.teardown().catch((error: Error) => error)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(app.kill).toHaveBeenCalledWith("SIGKILL")
    expect(rm).not.toHaveBeenCalled()
    expect(existsSync(folder)).toBe(true)
  } finally {
    app.signalCode = "SIGKILL"
    app.emit("exit", null, "SIGKILL")
    await teardown
  }
  expect(existsSync(folder)).toBe(false)
  await expect(teardown).resolves.toMatchObject({ message: expect.stringContaining("taskkill") })
})

test("a process still running after forced termination does not lose its profile or hold Jest open", async () => {
  const { app, handle, folder } = await windowsApp()
  taskkill.mockImplementation((_name, _args, _opts, done) => done(new Error("taskkill timeout")))
  app.kill.mockImplementation(() => true)
  const deadline = new AbortController()
  jest.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
  const teardown = handle.teardown().catch((error: Error) => error)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    deadline.abort()
    await expect(teardown).resolves.toMatchObject({
      message: expect.stringMatching(/43210.*did not exit/),
    })
    expect(app.unref).toHaveBeenCalledTimes(1)
    expect(rm).not.toHaveBeenCalled()
    expect(existsSync(folder)).toBe(true)
  } finally {
    app.signalCode = "SIGKILL"
    app.emit("exit", null, "SIGKILL")
    await handle.teardown()
  }
})

test("refuses an occupied debug port before launching or binding an unrelated browser", async () => {
  mockApp()
  const server = createServer((_req, response) => {
    response.end(
      JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/another" })
    )
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("missing port")
    process.env.WEBVIEW2_REMOTE_DEBUGGING_PORT = String(address.port)
    await expect(launchTauriCdp()).rejects.toMatchObject({ code: "EADDRINUSE" })
    expect(mockSpawn).not.toHaveBeenCalled()
  } finally {
    server.close()
  }
})

test("cancels the pending version request when the app exits", async () => {
  const app = mockApp()
  jest.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const aborted = once(init!.signal!, "abort")
    app.exitCode = 23
    app.emit("exit", 23, null)
    await aborted
    throw new Error("request cancelled")
  })
  await expect(launchTauriCdp()).rejects.toThrow(/Tauri exited.*23/)
  expect(app.kill).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(1)
})

test("rejects a spawn error immediately", async () => {
  const app = mockApp()
  jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
    app.emit("error", new Error("permission denied"))
    return new Response("{}")
  })
  await expect(launchTauriCdp()).rejects.toThrow("permission denied")
})

test("rejects an unrelated endpoint and terminates the app on startup failure", async () => {
  const app = mockApp()
  jest.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      webSocketDebuggerUrl: "ws://example.invalid/devtools/browser/not-this-app",
    })
  )
  await expect(launchTauriCdp()).rejects.toThrow("Invalid WebView2 CDP browser endpoint")
  expect(app.kill).toHaveBeenCalledTimes(1)
})

test("a failed tree cleanup preserves the original startup failure", async () => {
  mockApp(43210)
  jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json({ webSocketDebuggerUrl: "ws://example.invalid/devtools/browser/not-this-app" })
    )
  taskkill.mockImplementation((_name, _args, _options, done) => done(new Error("timeout")))
  await expect(launchTauriCdp()).rejects.toMatchObject({
    errors: [
      expect.objectContaining({ message: expect.stringContaining("Invalid WebView2 CDP") }),
      expect.objectContaining({ message: expect.stringContaining("taskkill") }),
    ],
  })
})

test("uses a private WebView2 profile, drains app output and waits for cleanup", async () => {
  const app = mockApp()
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const port = new URL(String(url)).port
    return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test` })
  })
  const handle = await launchTauriCdp()
  const options = mockSpawn.mock.calls[0][2]!
  const folder = options.env!.WEBVIEW2_USER_DATA_FOLDER!
  try {
    expect(existsSync(folder)).toBe(true)
    expect(options.env?.ANTHROPIC_BASE_URL).toBe(process.env.E2E_ANTHROPIC_BASE_URL)
    expect(options.env?.ANTHROPIC_API_KEY).toBe("test-e2e-key")
    expect(options.env?.E2E_ANTHROPIC_CONTROL_TOKEN).toBeUndefined()
    expect(options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(options.env?.COGNIA_DEV_KEYCHAIN).toBeUndefined()
    expect(options.env?.COGNIA_MASTER_KEY).toBeUndefined()
    expect(options.env?.COGNIA_MASTER_KEY_FILE).toBeUndefined()
    expect(options.stdio).toEqual(["ignore", "inherit", "inherit"])
    expect(options.env!.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).toBe(
      `--remote-debugging-port=${new URL(handle.cdpWsEndpoint).port}`
    )
  } finally {
    await handle.teardown()
  }
  expect(app.kill).toHaveBeenCalledTimes(1)
  expect(existsSync(folder)).toBe(false)
})

test("rejects a non-local model endpoint before launching the shell", async () => {
  process.env.E2E_ANTHROPIC_BASE_URL = "https://example.invalid"
  await expect(launchTauriCdp()).rejects.toThrow("loopback")
  expect(mockSpawn).not.toHaveBeenCalled()
})
