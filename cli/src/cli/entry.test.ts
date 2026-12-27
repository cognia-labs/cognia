/** @jest-environment node */
export {}

const mockOrder: string[] = []
let mockBoot: () => Promise<number>
let mockForceExit: boolean | undefined
let mockLingerMs: number | undefined

jest.mock("./role", () => ({
  BUILTIN_HOOK_FLAG: "--builtin-hook",
  selectRole: () => "cli",
}))
jest.mock("./entry-runtime", () => ({
  ...jest.requireActual("./entry-runtime"),
  installClosedPipeHandler: jest.fn(),
  runProcessEntrypoint: (
    boot: () => Promise<number>,
    _proc: unknown,
    options: { forceExitOnSuccess?: boolean; lingerMs?: number }
  ) => {
    mockForceExit = options.forceExitOnSuccess
    mockLingerMs = options.lingerMs
    mockBoot = boot
  },
}))
jest.mock("../runtime/process-proxy", () => ({
  installProcessProxy: async () => void mockOrder.push("proxy"),
}))
const startHostRuntimeSpy = jest.fn(async (_options: unknown) => void mockOrder.push("runtime"))
jest.mock("./host-runtime", () => ({
  startHostRuntime: (options: unknown) => startHostRuntimeSpy(options),
  stopHostRuntime: async () => void mockOrder.push("stop"),
}))
const mainSpy = jest.fn(async (_argv: string[]) => {
  mockOrder.push("main")
  return 0
})
jest.mock("./index", () => ({ main: (argv: string[]) => mainSpy(argv) }))

const realArgv = process.argv

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("./entry")
})

beforeEach(() => {
  mockOrder.length = 0
  startHostRuntimeSpy.mockClear()
  mainSpy.mockClear()
})

afterEach(() => {
  process.argv = realArgv
})

function boot(...argv: string[]): Promise<number> {
  process.argv = [realArgv[0], "cognia-agent", ...argv]
  return mockBoot()
}

test("a command that needs the runtime gets it before any of its code loads", async () => {
  await expect(boot("chat")).resolves.toBe(0)
  expect(mockOrder).toEqual(["proxy", "runtime", "main", "stop"])
  expect(mainSpy).toHaveBeenCalledWith(["chat"])
})

test("closes what the command opened although the command failed", async () => {
  mainSpy.mockRejectedValueOnce(new Error("boom"))
  await expect(boot("chat")).rejects.toThrow("boom")
  expect(mockOrder).toEqual(["proxy", "runtime", "stop"])
})

test("serve skips the local external-agent host on a person brain only", async () => {
  const prevProfile = process.env.COGNIA_BRAIN_PROFILE
  const serve = ["serve", "--server-url", "http://127.0.0.1:1"]
  try {
    delete process.env.COGNIA_BRAIN_PROFILE
    await boot(...serve)
    process.env.COGNIA_BRAIN_PROFILE = "person"
    await boot(...serve)
    // `resolveBrainProfile` matches exactly; `serve` rejects other spellings.
    process.env.COGNIA_BRAIN_PROFILE = "Person"
    await boot(...serve)
    expect(startHostRuntimeSpy.mock.calls).toEqual([
      [{ externalAgents: true }],
      [{ externalAgents: false }],
      [{ externalAgents: true }],
    ])
  } finally {
    if (prevProfile === undefined) delete process.env.COGNIA_BRAIN_PROFILE
    else process.env.COGNIA_BRAIN_PROFILE = prevProfile
  }
})

test.each([["--version"], ["help"], ["chat", "--help"], ["run", "-h"], ["definitely", "--help"]])(
  "%s %s answers without preparing anything",
  async (...argv) => {
    const words = argv.filter((word) => typeof word === "string")
    await expect(boot(...words)).resolves.toBe(0)
    expect(mockOrder).toEqual(["main", "stop"])
    expect(mainSpy).toHaveBeenCalledWith(words)
  }
)

test.each(["config", "auth", "run", "worker", "sessions-of-the-api"])(
  "%s only gets the network settings",
  async (command) => {
    await expect(boot(command)).resolves.toBe(0)
    expect(mockOrder).toEqual(["proxy", "main", "stop"])
  }
)

test("x chooses its own proxy, so an unusable inherited one cannot stop it", async () => {
  await expect(boot("x", "claude", "--proxy", "off")).resolves.toBe(0)
  expect(mockOrder).toEqual(["runtime", "main", "stop"])
})

test("catches and exits 1 when the built-in hook runner rejects instead of leaving an unhandled rejection", async () => {
  jest.resetModules()
  const argv = process.argv
  const stderrWrite = jest.spyOn(process.stderr, "write").mockReturnValue(true)
  const exitSpy = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never)
  jest.doMock("./role", () => ({
    BUILTIN_HOOK_FLAG: "--builtin-hook",
    selectRole: () => "cli",
  }))
  jest.doMock("../hooks/builtin-hooks-dir", () => ({
    runBuiltinHookScript: jest.fn().mockRejectedValue(new Error("hook script missing")),
  }))
  try {
    process.argv = [argv[0], "cognia-agent", "--builtin-hook", "pii-safety-guard.mjs"]
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("./entry")
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    expect(stderrWrite).toHaveBeenCalledWith("cognia-agent: fatal: hook script missing\n")
    expect(exitSpy).toHaveBeenCalledWith(1)
  } finally {
    process.argv = argv
    stderrWrite.mockRestore()
    exitSpy.mockRestore()
  }
})

test("a stopped Host brain exits although a runtime left a handle open", async () => {
  const argv = process.argv
  try {
    process.argv = [argv[0], "cognia-agent", "serve"]
    await jest.isolateModulesAsync(async () => {
      await import("./entry")
    })
    expect(mockForceExit).toBe(true)
  } finally {
    process.argv = argv
  }
})

test("a paired terminal can finish after cleanup even with timers in shared UI stores", async () => {
  const argv = process.argv
  try {
    process.argv = [argv[0], "cognia-agent", "workflow-chat", "--renderer"]
    await jest.isolateModulesAsync(async () => {
      await import("./entry")
    })
    expect(mockForceExit).toBe(true)
  } finally {
    process.argv = argv
  }
})

test("a finished command ends soon although a plugin or a UI timer still holds the process", async () => {
  const argv = process.argv
  try {
    process.argv = [argv[0], "cognia-agent", "run", "hi"]
    await jest.isolateModulesAsync(async () => {
      await import("./entry")
    })
    expect(mockForceExit).toBe(true)
    expect(mockLingerMs).toBeGreaterThan(0)
    expect(mockLingerMs).toBeLessThanOrEqual(500)
  } finally {
    process.argv = argv
  }
})
