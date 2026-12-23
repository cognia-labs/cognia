/** @jest-environment node */
const mockOrder: string[] = []
let mockBoot: () => Promise<number>
let mockForceExit: boolean | undefined

const loadReactSpy = jest.fn(async () => undefined)
const installExternalHostSpy = jest.fn(() => mockOrder.push("external-host"))

jest.mock("./role", () => ({
  BUILTIN_HOOK_FLAG: "--builtin-hook",
  selectRole: () => "cli",
}))
jest.mock("./entry-runtime", () => ({
  ...jest.requireActual("./entry-runtime"),
  withCliProductionEnvironment: async (load: () => Promise<unknown>) => {
    mockOrder.push("environment")
    return load()
  },
  loadCliReactRuntime: () => loadReactSpy(),
  installClosedPipeHandler: jest.fn(),
  runProcessEntrypoint: (
    boot: () => Promise<number>,
    _proc: unknown,
    options: { forceExitOnSuccess?: boolean }
  ) => {
    mockForceExit = options.forceExitOnSuccess
    mockBoot = boot
  },
}))
jest.mock("../runtime/external/host-branch", () => ({
  installCliExternalAgentHost: () => installExternalHostSpy(),
}))
jest.mock("../runtime/cli-host-marker", () => ({
  markCliHostProcess: () => mockOrder.push("marker"),
}))
jest.mock("../runtime/code-search-backend", () => ({
  closeCliCodeSearch: () => mockOrder.push("close-code-search"),
}))
jest.mock("../db/install-indexeddb", () => {
  mockOrder.push("indexeddb")
  return {}
})
jest.mock("@/lib/vector/runtime-adapters", () => ({
  installVectorRuntimeAdapters: () => mockOrder.push("vector"),
}))
const mainSpy = jest.fn((_argv?: string[]) => {
  mockOrder.push("main")
  return 0
})
jest.mock("./index", () => ({
  HELP: "cognia-agent — standalone Cognia coding agent\n",
  CHAT_CLI_HELP: "cognia-agent chat — interactive terminal coding agent\n",
  main: (argv: string[]) => mainSpy(argv),
}))

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("./entry")
})

test("installs vector capabilities after the database preamble and before CLI consumers", async () => {
  await expect(mockBoot()).resolves.toBe(0)
  expect(mockOrder).toEqual([
    "environment",
    "marker",
    "indexeddb",
    "vector",
    "external-host",
    "main",
    "close-code-search",
  ])
})

test("serve pins the React runtime and skips the local external-agent host on person-brain", async () => {
  const argv = process.argv
  const prevProfile = process.env.COGNIA_BRAIN_PROFILE
  try {
    process.argv = [argv[0], "cognia-agent", "serve", "--server-url", "http://127.0.0.1:1"]
    delete process.env.COGNIA_BRAIN_PROFILE
    mockOrder.length = 0
    loadReactSpy.mockClear()
    installExternalHostSpy.mockClear()
    await expect(mockBoot()).resolves.toBe(0)
    expect(loadReactSpy).toHaveBeenCalledTimes(1)
    expect(installExternalHostSpy).toHaveBeenCalledTimes(1)

    process.env.COGNIA_BRAIN_PROFILE = "person"
    mockOrder.length = 0
    loadReactSpy.mockClear()
    installExternalHostSpy.mockClear()
    await expect(mockBoot()).resolves.toBe(0)
    expect(loadReactSpy).toHaveBeenCalledTimes(1)
    expect(installExternalHostSpy).not.toHaveBeenCalled()

    // Match `resolveBrainProfile` exact `"person"` matching (typos/casing are rejected by `serve`).
    process.env.COGNIA_BRAIN_PROFILE = "Person"
    mockOrder.length = 0
    loadReactSpy.mockClear()
    installExternalHostSpy.mockClear()
    await expect(mockBoot()).resolves.toBe(0)
    expect(installExternalHostSpy).toHaveBeenCalledTimes(1)
  } finally {
    process.argv = argv
    if (prevProfile === undefined) delete process.env.COGNIA_BRAIN_PROFILE
    else process.env.COGNIA_BRAIN_PROFILE = prevProfile
  }
})

test.each(["--version", "-v", "version"])("%s avoids loading the host runtime", async (flag) => {
  const argv = process.argv
  const write = jest.spyOn(process.stdout, "write").mockReturnValue(true)
  try {
    process.argv = [argv[0], "cognia-agent", flag]
    mockOrder.length = 0
    await expect(mockBoot()).resolves.toBe(0)
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/^\d+\.\d+\.\d+.*\n$/))
    expect(mockOrder).toEqual([])
  } finally {
    process.argv = argv
    write.mockRestore()
  }
})

test.each(["--help", "-h", "help"])("%s avoids loading the host runtime", async (flag) => {
  const argv = process.argv
  const write = jest.spyOn(process.stdout, "write").mockReturnValue(true)
  try {
    process.argv = [argv[0], "cognia-agent", flag]
    mockOrder.length = 0
    await expect(mockBoot()).resolves.toBe(0)
    expect(write).toHaveBeenCalledWith(expect.stringContaining("cognia-agent"))
    expect(mockOrder).toEqual([])
  } finally {
    process.argv = argv
    write.mockRestore()
  }
})

test.each(["--help", "-h"])("chat %s avoids loading the host runtime", async (flag) => {
  const argv = process.argv
  const write = jest.spyOn(process.stdout, "write").mockReturnValue(true)
  try {
    process.argv = [argv[0], "cognia-agent", "chat", flag]
    mockOrder.length = 0
    await expect(mockBoot()).resolves.toBe(0)
    expect(write).toHaveBeenCalledWith(expect.stringContaining("cognia-agent chat"))
    expect(mockOrder).toEqual([])
  } finally {
    process.argv = argv
    write.mockRestore()
  }
})

test.each(["config", "auth", "update", "durability", "host", "api"])(
  "lightweight command %s dispatches straight to main without host runtime preamble",
  async (cmd) => {
    const argv = process.argv
    try {
      process.argv = [argv[0], "cognia-agent", cmd, "--help"]
      mockOrder.length = 0
      mainSpy.mockClear()
      await expect(mockBoot()).resolves.toBe(0)
      expect(mockOrder).toEqual(["main"])
      expect(mainSpy).toHaveBeenCalledWith([cmd, "--help"])
    } finally {
      process.argv = argv
    }
  }
)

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
