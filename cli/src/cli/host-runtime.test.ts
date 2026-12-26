/** @jest-environment node */
export {}

const mockOrder: string[] = []

jest.mock("./entry-runtime", () => ({
  withCliProductionEnvironment: async (load: () => Promise<unknown>) => {
    mockOrder.push("environment")
    return load()
  },
  loadCliReactRuntime: async () => void mockOrder.push("react"),
}))
jest.mock("../runtime/cli-host-marker", () => ({
  markCliHostProcess: () => mockOrder.push("marker"),
}))
jest.mock("../db/install-indexeddb", () => {
  mockOrder.push("indexeddb")
  return {}
})
jest.mock("@/lib/vector/runtime-adapters", () => ({
  installVectorRuntimeAdapters: () => mockOrder.push("vector"),
}))
jest.mock("../runtime/external/host-branch", () => ({
  installCliExternalAgentHost: () => mockOrder.push("external-host"),
}))
jest.mock("../runtime/code-search-backend", () => ({
  closeCliCodeSearch: () => mockOrder.push("close-code-search"),
}))

/** The module keeps one start per process, so each test gets its own process. */
async function inNewProcess(test: (runtime: typeof import("./host-runtime")) => Promise<void>) {
  mockOrder.length = 0
  await jest.isolateModulesAsync(async () => test(await import("./host-runtime")))
}

test("prepares the database globals before the shared modules that read them", async () => {
  await inNewProcess(async ({ startHostRuntime }) => {
    await startHostRuntime()
    expect(mockOrder).toEqual([
      "environment",
      "react",
      "marker",
      "indexeddb",
      "vector",
      "external-host",
    ])
  })
})

test("leaves the external-agent host out when asked", async () => {
  await inNewProcess(async ({ startHostRuntime }) => {
    await startHostRuntime({ externalAgents: false })
    expect(mockOrder).toEqual(["environment", "react", "marker", "indexeddb", "vector"])
  })
})

test("callers share one start", async () => {
  await inNewProcess(async ({ startHostRuntime }) => {
    await Promise.all([startHostRuntime(), startHostRuntime()])
    await startHostRuntime()
    expect(mockOrder.filter((step) => step === "indexeddb")).toHaveLength(1)
    expect(mockOrder.filter((step) => step === "external-host")).toHaveLength(1)
  })
})

test("stopping closes the code search, and loads nothing when nothing started", async () => {
  await inNewProcess(async ({ startHostRuntime, stopHostRuntime }) => {
    await stopHostRuntime()
    expect(mockOrder).toEqual([])
    await startHostRuntime()
    await stopHostRuntime()
    expect(mockOrder.at(-1)).toBe("close-code-search")
  })
})
