/** @jest-environment node */
const mockOrder: string[] = []
let mockBoot: () => Promise<number>

jest.mock("./role", () => ({ selectRole: () => "cli" }))
jest.mock("./entry-runtime", () => ({
  withCliProductionEnvironment: async (load: () => Promise<unknown>) => {
    mockOrder.push("environment")
    return load()
  },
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
jest.mock("./index", () => ({
  main: () => {
    mockOrder.push("main")
    return 0
  },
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
