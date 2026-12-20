/** @jest-environment node */
const mockOrder: string[] = []
let mockBoot: () => Promise<number>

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
  loadCliReactRuntime: jest.fn(async () => undefined),
  installClosedPipeHandler: jest.fn(),
  runProcessEntrypoint: (boot: () => Promise<number>) => {
    mockBoot = boot
  },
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
    "main",
    "close-code-search",
  ])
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
