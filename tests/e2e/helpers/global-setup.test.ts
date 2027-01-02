import { execFile, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { constants, getPriority, setPriority } from "node:os"
import type { FullConfig } from "@playwright/test"
import globalSetup from "../global-setup"
import { createMockCompanionServer } from "../mobile/mock-v2-server"
import { createMockAnthropicServer } from "../mocks/anthropic/server"
import { launchTauriCdp, tauriAnthropicMockUrl } from "./tauri-cdp-launch"
import { setAnthropicScenario, resetAnthropic, readAnthropicRequests } from "./anthropic-control"

jest.mock("../mobile/mock-v2-server", () => ({ createMockCompanionServer: jest.fn() }))
jest.mock("../mocks/anthropic/server", () => ({ createMockAnthropicServer: jest.fn() }))
jest.mock("./tauri-cdp-launch", () => ({
  ...jest.requireActual("./tauri-cdp-launch"),
  launchTauriCdp: jest.fn(),
}))
jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  spawn: jest.fn(),
  execFile: jest.fn(),
}))
jest.mock("node:os", () => ({
  ...jest.requireActual("node:os"),
  getPriority: jest.fn(),
  setPriority: jest.fn(),
}))

function selected(...names: string[]): FullConfig {
  return { filteredProjects: names.map((name) => ({ name, use: {} })) } as FullConfig
}

function service(port: number) {
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    start: jest.fn(async (_port: number) => {}),
    stop: jest.fn(async () => {}),
  }
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const taskkill = execFile as unknown as jest.Mock

beforeEach(() => {
  jest.mocked(getPriority).mockReturnValue(constants.priority.PRIORITY_NORMAL)
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  jest.replaceProperty(process, "env", {
    NODE_ENV: "test",
    PLAYWRIGHT_TAURI: "1",
    PLAYWRIGHT_TAURI_ALLOW_WINDOW: "1",
    E2E_DISABLE_VECTOR_DB: "1",
    E2E_DISABLE_LARK: "1",
    E2E_DISABLE_ANTHROPIC: "1",
  })
})

afterEach(() => {
  jest.useRealTimers()
  Object.defineProperty(process, "platform", platform)
  jest.restoreAllMocks()
  jest.resetAllMocks()
})

test("a hanging Tauri build terminates its own Windows tree before opening listeners", async () => {
  jest.useFakeTimers()
  process.env.PLAYWRIGHT_TAURI_BUILD = "1"
  process.env.PLAYWRIGHT_TAURI_BUILD_TIMEOUT = "800"
  const host = companion()
  const build = Object.assign(new EventEmitter(), {
    pid: 123456,
    exitCode: null,
    signalCode: null as string | null,
    kill: jest.fn(),
  })
  jest.mocked(spawn).mockReturnValue(build as unknown as ReturnType<typeof spawn>)
  taskkill.mockImplementation((_name, _args, _options, done) => {
    build.signalCode = "SIGKILL"
    build.emit("exit", null, "SIGKILL")
    build.emit("close", null, "SIGKILL")
    done(null, "", "")
  })
  const setup = globalSetup(selected("tauri")).catch((error: Error) => error)
  try {
    await jest.advanceTimersByTimeAsync(799)
    expect(execFile).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(execFile).toHaveBeenCalledWith(
      "taskkill",
      ["/PID", "123456", "/T", "/F"],
      expect.objectContaining({ timeout: 5_000 }),
      expect.any(Function)
    )
    await expect(setup).resolves.toMatchObject({
      message: expect.stringMatching(/Tauri build.*timed out.*800/),
    })
    expect(host.start).not.toHaveBeenCalled()
    expect(launchTauriCdp).not.toHaveBeenCalled()
    expect(build.listenerCount("close")).toBe(0)
  } finally {
    build.emit("close", 9, null)
    await setup
  }
})

test("a stalled default build reports both its deadline and a failed tree cleanup", async () => {
  jest.useFakeTimers()
  process.env.PLAYWRIGHT_TAURI_BUILD = "1"
  const host = companion()
  const build = Object.assign(new EventEmitter(), {
    pid: 123457,
    exitCode: null,
    signalCode: null as string | null,
    kill: jest.fn(() => {
      build.signalCode = "SIGKILL"
      build.emit("exit", null, "SIGKILL")
    }),
  })
  jest.mocked(spawn).mockReturnValue(build as unknown as ReturnType<typeof spawn>)
  taskkill.mockImplementation((_name, _args, _options, done) => done(new Error("timeout")))
  const setup = globalSetup(selected("desktop")).catch((error: Error) => error)
  await jest.advanceTimersByTimeAsync(30 * 60_000)
  await expect(setup).resolves.toMatchObject({
    message: expect.stringMatching(/1800000 ms.*taskkill.*123457/),
  })
  expect(build.kill).toHaveBeenCalledWith("SIGKILL")
  expect(host.start).not.toHaveBeenCalled()
  expect(launchTauriCdp).not.toHaveBeenCalled()
})

test.each(["0", "NaN", "-1", "2147483648"])(
  "invalid build timeout %s is rejected before spawn",
  async (timeout) => {
    process.env.PLAYWRIGHT_TAURI_BUILD = "1"
    process.env.PLAYWRIGHT_TAURI_BUILD_TIMEOUT = timeout
    await expect(globalSetup(selected("tauri"))).rejects.toThrow("PLAYWRIGHT_TAURI_BUILD_TIMEOUT")
    expect(spawn).not.toHaveBeenCalled()
  }
)

function companion() {
  const host = service(37400)
  jest
    .mocked(createMockCompanionServer)
    .mockReturnValue(host as unknown as ReturnType<typeof createMockCompanionServer>)
  return host
}

test.each(["tauri", "desktop"])(
  "the %s lane requires explicit consent before building or launching a Windows GUI",
  async (name) => {
    delete process.env.PLAYWRIGHT_TAURI_ALLOW_WINDOW
    process.env.CI = "true"
    process.env.PLAYWRIGHT_TAURI_BUILD = "1"
    const host = companion()
    await expect(globalSetup(selected(name))).rejects.toThrow("PLAYWRIGHT_TAURI_ALLOW_WINDOW")
    expect(spawn).not.toHaveBeenCalled()
    expect(host.start).not.toHaveBeenCalled()
    expect(launchTauriCdp).not.toHaveBeenCalled()
  }
)

test("a local headless run lowers only its own priority before starting services", async () => {
  const host = companion()
  const teardown = await globalSetup(selected("chromium", "mobile-pixel-7"))
  await teardown()
  expect(setPriority).toHaveBeenCalledTimes(1)
  expect(setPriority).toHaveBeenCalledWith(0, constants.priority.PRIORITY_BELOW_NORMAL)
  expect(jest.mocked(setPriority).mock.invocationCallOrder[0]).toBeLessThan(
    host.start.mock.invocationCallOrder[0]!
  )
})

test.each(["CI", "PWDEBUG", "CHAT_PERF_BENCH", "PLAYWRIGHT_KEEP_PRIORITY"])(
  "%s retains the caller's scheduling priority",
  async (flag) => {
    process.env[flag] = "1"
    companion()
    const teardown = await globalSetup(selected("chromium"))
    await teardown()
    expect(getPriority).not.toHaveBeenCalled()
    expect(setPriority).not.toHaveBeenCalled()
  }
)

test("the quick runner disables the inspector without disabling low priority", async () => {
  process.env.PWDEBUG = "0"
  companion()
  await (
    await globalSetup(selected("chromium"))
  )()
  expect(setPriority).toHaveBeenCalledWith(0, constants.priority.PRIORITY_BELOW_NORMAL)
})

test("headed runs and processes already at a lower priority keep their scheduling", async () => {
  const headed = selected("chromium")
  headed.filteredProjects[0]!.use.headless = false
  companion()
  await (
    await globalSetup(headed)
  )()
  expect(getPriority).not.toHaveBeenCalled()
  jest.mocked(getPriority).mockReturnValue(constants.priority.PRIORITY_LOW)
  companion()
  await (
    await globalSetup(selected("mobile-iphone-13"))
  )()
  expect(getPriority).toHaveBeenCalledTimes(1)
  expect(setPriority).not.toHaveBeenCalled()
})

test("a restricted scheduler still allows the local suite and cleans up its listeners", async () => {
  const denied = new Error("priority adjustment denied")
  jest.mocked(setPriority).mockImplementationOnce(() => {
    throw denied
  })
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  const host = companion()
  const teardown = await globalSetup(selected("chromium"))
  await teardown()
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("priority"), denied)
  expect(host.stop).toHaveBeenCalledTimes(1)
})

test("a web-only filter never launches the native binary, even if Tauri is enabled", async () => {
  delete process.env.PLAYWRIGHT_TAURI_ALLOW_WINDOW
  process.env.PLAYWRIGHT_TAURI_BUILD = "1"
  const host = companion()
  const teardown = await globalSetup(selected("chromium", "mobile-pixel-7"))
  await teardown()
  expect(launchTauriCdp).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
  expect(host.stop).toHaveBeenCalledTimes(1)
})

test("the local native command checks the OS before starting a build or opening ports", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" })
  process.env.PLAYWRIGHT_TAURI_BUILD = "1"
  const host = companion()
  await expect(globalSetup(selected("tauri"))).rejects.toThrow("Windows")
  expect(spawn).not.toHaveBeenCalled()
  expect(host.start).not.toHaveBeenCalled()
  expect(launchTauriCdp).not.toHaveBeenCalled()
})

test.each([0, 9])(
  "the Windows build receives the E2E flag and honors exit code %i",
  async (code) => {
    process.env.PLAYWRIGHT_TAURI_BUILD = "1"
    const host = companion()
    const build = new EventEmitter()
    jest.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => build.emit("close", code, null))
      return build as ReturnType<typeof spawn>
    })
    const stop = jest.fn(async () => {})
    jest.mocked(launchTauriCdp).mockResolvedValue({ cdpWsEndpoint: "ws://test", teardown: stop })
    const setup = globalSetup(selected("tauri"))
    if (code) {
      await expect(setup).rejects.toThrow(/Tauri build.*9/)
      expect(host.start).not.toHaveBeenCalled()
      expect(launchTauriCdp).not.toHaveBeenCalled()
    } else {
      const shutdown = await setup
      expect(launchTauriCdp).toHaveBeenCalledTimes(1)
      await shutdown()
      expect(stop).toHaveBeenCalledTimes(1)
    }
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ["scripts/dev/tauri.mjs", "build", "--debug", "--no-bundle"],
      expect.objectContaining({
        windowsHide: true,
        env: expect.objectContaining({
          NEXT_PUBLIC_E2E: "1",
          CARGO_BUILD_JOBS: "1",
          RAYON_NUM_THREADS: "2",
        }),
      })
    )
    expect(process.env.CARGO_BUILD_JOBS).toBeUndefined()
    expect(process.env.RAYON_NUM_THREADS).toBeUndefined()
  }
)

test.each(["tauri", "desktop"])("%s fails once and releases mocks when CDP fails", async (name) => {
  const host = companion()
  jest.mocked(launchTauriCdp).mockRejectedValue(new Error("desktop launch failed"))
  await expect(globalSetup(selected(name))).rejects.toThrow("desktop launch failed")
  expect(host.stop).toHaveBeenCalledTimes(1)
  expect(process.env.E2E_V2_BASE_URL).toBeUndefined()
})

test("a mixed run keeps its web mocks and never exposes a stale CDP endpoint", async () => {
  const host = companion()
  const error = jest.spyOn(console, "error").mockImplementation(() => {})
  process.env.PLAYWRIGHT_TAURI_CDP_WS = "ws://stale"
  jest.mocked(launchTauriCdp).mockRejectedValue(new Error("desktop launch failed"))
  const teardown = await globalSetup(selected("chromium", "tauri"))
  expect(error).toHaveBeenCalledWith(expect.stringContaining("desktop launch failed"))
  expect(process.env.PLAYWRIGHT_TAURI_CDP_WS).toBeUndefined()
  expect(process.env.E2E_V2_BASE_URL).toBe(host.baseUrl)
  await teardown()
  expect(host.stop).toHaveBeenCalledTimes(1)
})

test("mixed Windows desktop controls and resets leave browser and mobile replies untouched", async () => {
  companion()
  delete process.env.E2E_DISABLE_ANTHROPIC
  process.env.E2E_ANTHROPIC_PORT = "0"
  process.env.E2E_ANTHROPIC_CONTROL_TOKEN = "fixture-control"
  const factory = jest.requireActual<typeof import("../mocks/anthropic/server")>(
    "../mocks/anthropic/server"
  )
  const browser = factory.createMockAnthropicServer()
  const desktop = factory.createMockAnthropicServer()
  const browserStop = jest.spyOn(browser, "stop")
  const desktopStop = jest.spyOn(desktop, "stop")
  jest.mocked(createMockAnthropicServer).mockReturnValueOnce(browser).mockReturnValueOnce(desktop)
  let launched: string | undefined
  const stop = jest.fn(async () => {})
  jest.mocked(launchTauriCdp).mockImplementation(async () => {
    launched = tauriAnthropicMockUrl()
    return { cdpWsEndpoint: "ws://test", teardown: stop }
  })
  const teardown = await globalSetup(selected("chromium", "mobile-pixel-7", "tauri"))
  const message = async (base: string) => {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "question" }],
      }),
      signal: AbortSignal.timeout(2500),
    })
    const body = await response.json()
    return body.content[0].text
  }
  try {
    expect(launched).toBe(desktop.baseUrl)
    expect(launched).not.toBe(browser.baseUrl)
    expect(process.env.E2E_ANTHROPIC_BASE_URL).toBe(browser.baseUrl)
    await setAnthropicScenario({ kind: "canned", text: "desktop-only" })
    expect(await message(desktop.baseUrl)).toBe("desktop-only")
    expect(await message(browser.baseUrl)).toBe("[mock-anthropic-echo] question")
    expect((await readAnthropicRequests()).count).toBe(1)
    await resetAnthropic()
    expect(desktop.messagesCalls).toHaveLength(0)
    expect(browser.messagesCalls).toHaveLength(1)
  } finally {
    await teardown()
  }
  expect(stop).toHaveBeenCalledTimes(1)
  expect(browserStop).toHaveBeenCalledTimes(1)
  expect(desktopStop).toHaveBeenCalledTimes(1)
  expect(process.env.E2E_ANTHROPIC_BASE_URL).toBeUndefined()
  expect(process.env.E2E_ANTHROPIC_PORT_RESOLVED).toBeUndefined()
  expect(process.env.E2E_TAURI_ANTHROPIC_BASE_URL).toBeUndefined()
})

test.each(["tauri", "desktop"])(
  "%s alone keeps a single default model mock and ignores stale native endpoints",
  async (name) => {
    companion()
    process.env.E2E_TAURI_ANTHROPIC_BASE_URL = "http://127.0.0.1:3333"
    delete process.env.E2E_DISABLE_ANTHROPIC
    const model = service(37401)
    jest
      .mocked(createMockAnthropicServer)
      .mockReturnValue(model as unknown as ReturnType<typeof createMockAnthropicServer>)
    jest
      .mocked(launchTauriCdp)
      .mockResolvedValue({ cdpWsEndpoint: "ws://test", teardown: jest.fn(async () => {}) })
    const teardown = await globalSetup(selected(name))
    try {
      expect(createMockAnthropicServer).toHaveBeenCalledTimes(1)
      expect(tauriAnthropicMockUrl()).toBe(model.baseUrl)
      expect(process.env.E2E_TAURI_ANTHROPIC_BASE_URL).toBeUndefined()
    } finally {
      await teardown()
    }
    expect(model.stop).toHaveBeenCalledTimes(1)
  }
)

test("a failed mixed launch releases only its dedicated model listener and endpoint", async () => {
  companion()
  delete process.env.E2E_DISABLE_ANTHROPIC
  const browser = service(37410)
  const desktop = service(37411)
  jest
    .mocked(createMockAnthropicServer)
    .mockReturnValueOnce(browser as unknown as ReturnType<typeof createMockAnthropicServer>)
    .mockReturnValueOnce(desktop as unknown as ReturnType<typeof createMockAnthropicServer>)
  jest.spyOn(console, "error").mockImplementation(() => {})
  jest.mocked(launchTauriCdp).mockRejectedValue(new Error("launch failed"))
  const teardown = await globalSetup(selected("chromium", "tauri"))
  try {
    expect(desktop.stop).toHaveBeenCalledTimes(1)
    expect(browser.stop).not.toHaveBeenCalled()
    expect(process.env.E2E_TAURI_ANTHROPIC_BASE_URL).toBeUndefined()
    expect(process.env.E2E_ANTHROPIC_BASE_URL).toBe(browser.baseUrl)
  } finally {
    await teardown()
  }
  expect(browser.stop).toHaveBeenCalledTimes(1)
  expect(desktop.stop).toHaveBeenCalledTimes(1)
})

test("a late bind error releases earlier listeners without hiding the cause", async () => {
  const host = companion()
  delete process.env.E2E_DISABLE_ANTHROPIC
  const anthropic = service(37401)
  anthropic.start.mockRejectedValue(new Error("failed to bind"))
  jest
    .mocked(createMockAnthropicServer)
    .mockReturnValue(anthropic as unknown as ReturnType<typeof createMockAnthropicServer>)
  await expect(globalSetup(selected("chromium"))).rejects.toThrow("failed to bind")
  expect(host.stop).toHaveBeenCalledTimes(1)
  expect(process.env.E2E_V2_PORT_RESOLVED).toBeUndefined()
})

test("an occupied port falls back once and a completed run releases its endpoints", async () => {
  const host = companion()
  host.start.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EADDRINUSE" }))
  const closeApp = jest.fn(async () => {})
  jest.mocked(launchTauriCdp).mockResolvedValue({ cdpWsEndpoint: "ws://test", teardown: closeApp })
  const teardown = await globalSetup(selected("tauri"))
  expect(host.start.mock.calls).toEqual([[7891], [0]])
  expect(process.env.E2E_V2_PORT_RESOLVED).toBe(String(host.port))
  expect(process.env.PLAYWRIGHT_TAURI_CDP_WS).toBe("ws://test")
  await teardown()
  expect(closeApp).toHaveBeenCalledTimes(1)
  expect(host.stop).toHaveBeenCalledTimes(1)
  expect(process.env.PLAYWRIGHT_TAURI_CDP_WS).toBeUndefined()
  expect(process.env.E2E_V2_BASE_URL).toBeUndefined()
})
