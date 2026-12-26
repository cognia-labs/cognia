import type {
  DiscoveryReadResult,
  PluginDiscoveryAdapter,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"

import type { EndpointGrant } from "@/lib/plugin/endpoints/native"

let mockGrants: EndpointGrant[] = []
let mockPlatform = "macos"
const mockBegin = jest.fn(async (..._args: unknown[]) => "action-run")
const mockEnd = jest.fn(async (..._args: unknown[]) => undefined)
const mockDeclare = jest.fn(async (..._args: unknown[]) => undefined)
// Real paths: `/link/…` is the same folder as `/repo/…`, `/gone/…` does not exist.
const mockReal = (path: string) =>
  path.startsWith("/gone") ? null : path.replace(/^\/link\//, "/repo/")
jest.mock("@/lib/plugin/endpoints/native", () => ({
  ...jest.requireActual("@/lib/plugin/endpoints/native"),
  beginEndpointAction: (...args: unknown[]) => mockBegin(...args),
  endEndpointAction: (...args: unknown[]) => mockEnd(...args),
  declareEndpoints: (...args: unknown[]) => mockDeclare(...args),
  endpointHostPlatform: async () => mockPlatform,
  listEndpointGrants: async (pluginId?: string) =>
    mockGrants.filter((grant) => pluginId === undefined || grant.pluginId === pluginId),
  canonicalizePaths: async (paths: string[]) => paths.map(mockReal),
}))
jest.mock("@/lib/plugin/endpoints/sign-in", () => ({
  ...jest.requireActual("@/lib/plugin/endpoints/sign-in"),
  endpointSignInStatus: async () => ({ signedIn: true, expiresAtMs: 99, pendingAttemptId: null }),
}))
let mockPermitted = true
jest.mock("@/lib/plugin/api/permission-api", () => ({
  pluginHoldsPermission: () => mockPermitted,
}))
let mockAccount = "account-a"
jest.mock("@/lib/plugin/security/account-runtime-gate", () => ({
  ...jest.requireActual("@/lib/plugin/security/account-runtime-gate"),
  getPluginRuntimeAccountId: () => mockAccount,
}))
const mockResume = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ resumePlugin: (...args: unknown[]) => mockResume(...args) }),
}))
let mockProjects: unknown[] = []
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ projects: mockProjects }) },
}))
const mockStoredProjects = jest.fn(async () => mockProjects)
jest.mock("@/lib/db/projects", () => ({ getAllProjects: () => mockStoredProjects() }))

import { noteSignInNeeded } from "@/lib/plugin/endpoints/sign-in"
import { usePluginStore } from "@/stores/plugin-runtime"

import {
  ACTION_TOKEN_TTL_MS,
  discoveryOverview,
  discoveryWorktreeSources,
  forgetEndpointReads,
  FRESH_MS,
  MAX_READS_AT_ONCE,
  previewDiscoveryAction,
  READ_TIMEOUT_MS,
  readDiscoveryRecords,
  resetDiscovery,
  runDiscoveryAction,
} from "./coordinator"
import { registerDiscoverySource, unregisterDiscoverySourcesByPlugin } from "./registry"

const manifest = {
  id: "demo",
  name: "Demo",
  i18n: {
    locales: {
      "zh-CN": { trees: "工作树", "tool.name": "小工具", saved: "已保存", other: "其他" },
    },
  },
  endpoints: [
    {
      id: "cli",
      kind: "program",
      label: "Tool",
      labelKey: "tool.name",
      program: { macos: "tool" },
    },
    { id: "service", kind: "mcp", label: "Service", tools: [] },
    { id: "unused", kind: "mcp", label: "Unused", tools: [] },
  ],
  discoverySources: [
    {
      id: "tool",
      label: "Tool",
      endpoint: "cli",
      minimumToolVersion: "1.2.0",
      reads: [
        { id: "trees", label: "Worktrees", labelKey: "trees", records: ["worktree"] },
        { id: "links", label: "Links", records: ["worktree"], contactsOtherMachines: true },
      ],
      actions: [{ id: "forget", label: "Forget", records: ["worktree"], risk: "destructive" }],
    },
    { id: "remote", label: "Remote", endpoint: "service", reads: [] },
  ],
} as unknown as PluginManifest

const grant = (id: string, change: Partial<EndpointGrant> = {}): EndpointGrant => ({
  id,
  pluginId: "demo",
  declarationId: "cli",
  target: { kind: "program", entryPath: "/bin/tool" },
  label: `Tool ${id}`,
  addedAt: "",
  state: "ready",
  isThisHost: true,
  ...change,
})
const tree = (name: string, change = {}) => ({
  kind: "worktree" as const,
  id: name,
  name,
  path: `/repo/${name}`,
  place: "this-host" as const,
  ...change,
})
const target = (endpointId = "one", readId = "trees") => ({
  pluginId: "demo",
  endpointId,
  sourceId: "tool",
  readId,
})
const never = () => new AbortController().signal
const read = (options = {}, endpointId = "one", readId = "trees") =>
  readDiscoveryRecords(target(endpointId, readId), { signal: never(), locale: "en", ...options })

type Read = PluginDiscoveryAdapter["read"]
const adapterRead = jest.fn<ReturnType<Read>, Parameters<Read>>()
const adapterAction = jest.fn()
const answers = (...records: DiscoveryReadResult["records"]): DiscoveryReadResult => ({
  records,
  complete: true,
  toolVersion: "1.4.3",
})
/** Reads that wait until the test answers them. */
function held() {
  const calls: { signal: AbortSignal; answer: (result: DiscoveryReadResult) => void }[] = []
  adapterRead.mockImplementation(
    ({ signal }) => new Promise((answer) => calls.push({ signal, answer }))
  )
  return calls
}
const until = async (done: () => boolean) => {
  for (let turn = 0; turn < 200 && !done(); turn++) await Promise.resolve()
  expect(done()).toBe(true)
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  resetDiscovery()
  mockGrants = [grant("one")]
  mockPlatform = "macos"
  mockPermitted = true
  mockAccount = "account-a"
  mockProjects = []
  adapterRead.mockReset().mockResolvedValue(answers(tree("a")))
  adapterAction.mockReset().mockResolvedValue({ message: " done\n" })
  usePluginStore.setState({ plugins: { demo: { manifest, status: "enabled" } } } as never)
  registerDiscoverySource("demo", manifest.discoverySources![0], {
    read: adapterRead,
    runAction: adapterAction,
  })
})
afterEach(() => {
  unregisterDiscoverySourcesByPlugin("demo")
  jest.useRealTimers()
})

describe("reading a source", () => {
  it("answers from memory for a minute, unless the person refreshes", async () => {
    await expect(read()).resolves.toMatchObject({
      records: [tree("a")],
      complete: true,
      toolVersion: "1.4.3",
      readAt: Date.now(),
    })
    await read()
    expect(adapterRead).toHaveBeenCalledTimes(1)
    await read({ refresh: true })
    expect(adapterRead).toHaveBeenCalledTimes(2)
    jest.advanceTimersByTime(FRESH_MS)
    await read()
    expect(adapterRead).toHaveBeenCalledTimes(3)
  })

  it("keeps the last result beside the reason when a later read fails", async () => {
    await read()
    const readAt = Date.now()
    jest.advanceTimersByTime(FRESH_MS)
    adapterRead.mockRejectedValue(Object.assign(new Error("/secret"), { reason: "not-running" }))
    await expect(read()).resolves.toEqual({
      records: [tree("a")],
      complete: true,
      toolVersion: "1.4.3",
      readAt,
      failure: { code: "not-running" },
    })
  })

  it("does not show what a version that is too old returned", async () => {
    adapterRead.mockResolvedValue({ ...answers(tree("a")), toolVersion: "1.1.9" })
    await expect(read()).resolves.toEqual({
      records: [],
      complete: false,
      failure: { code: "unsupported-version", minimumVersion: "1.2.0" },
    })
  })

  it("starts nothing for an endpoint that is not ready", async () => {
    mockGrants = [grant("one", { state: "missing" })]
    await expect(read()).resolves.toMatchObject({ failure: { code: "program-missing" } })
    mockGrants = [grant("one", { state: "needs-confirmation" })]
    await expect(read()).resolves.toMatchObject({ failure: { code: "confirmation-required" } })
    expect(adapterRead).not.toHaveBeenCalled()
    mockGrants = []
    await expect(read()).rejects.toMatchObject({ code: "gone" })
    mockGrants = [grant("one", { declarationId: "service" })]
    await expect(read()).rejects.toMatchObject({ code: "gone" })
  })

  it("wakes a plugin that was suspended", async () => {
    unregisterDiscoverySourcesByPlugin("demo")
    usePluginStore.setState({ plugins: { demo: { manifest, status: "suspended" } } } as never)
    mockResume.mockImplementation(async () => {
      registerDiscoverySource("demo", manifest.discoverySources![0], { read: adapterRead })
    })
    await expect(read()).resolves.toMatchObject({ records: [tree("a")] })
    expect(mockResume).toHaveBeenCalledWith("demo", "discovery")
  })

  it("stops after 20 seconds, also when the plugin does not listen", async () => {
    const calls = held()
    const answer = read()
    await until(() => calls.length === 1)
    jest.advanceTimersByTime(READ_TIMEOUT_MS)
    await expect(answer).resolves.toMatchObject({ failure: { code: "timeout" } })
    expect(calls[0].signal.aborted).toBe(true)
    // An answer that comes too late is not kept.
    calls[0].answer(answers(tree("late")))
    mockGrants = [grant("one", { state: "missing" })]
    await expect(read()).resolves.toMatchObject({ records: [] })
  })

  it("joins the same read, and stops it when the last one who waits leaves", async () => {
    const calls = held()
    const first = new AbortController()
    const second = new AbortController()
    const one = read({ signal: first.signal })
    const two = read({ signal: second.signal, refresh: true })
    await until(() => calls.length === 1)
    first.abort()
    await expect(one).resolves.toMatchObject({ failure: { code: "cancelled" } })
    expect(calls[0].signal.aborted).toBe(false)
    second.abort()
    await expect(two).resolves.toMatchObject({ failure: { code: "cancelled" } })
    expect(calls[0].signal.aborted).toBe(true)
    // The next one starts again.
    const three = read()
    await until(() => calls.length === 2)
    calls[1].answer(answers(tree("b")))
    await expect(three).resolves.toMatchObject({ records: [tree("b")] })
  })

  it("runs four at once, and one for each endpoint", async () => {
    const ids = ["1", "2", "3", "4", "5"]
    mockGrants = ids.map((id) => grant(id))
    const calls = held()
    const all = [read({}, "1", "links"), ...ids.map((id) => read({}, id))]
    await until(() => calls.length === MAX_READS_AT_ONCE)
    for (let turn = 0; turn < 50; turn++) await Promise.resolve()
    expect(adapterRead.mock.calls.map(([request]) => request.endpointId)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ])
    for (let done = 0; done < all.length; done++) {
      await until(() => calls.length > done)
      calls[done].answer(answers())
    }
    await Promise.all(all)
    expect(adapterRead).toHaveBeenCalledTimes(6)
  })

  it("ends with its plugin, and forgets with its endpoint and its account", async () => {
    const calls = held()
    const stopped = read()
    await until(() => calls.length === 1)
    unregisterDiscoverySourcesByPlugin("demo")
    await expect(stopped).resolves.toMatchObject({ failure: { code: "cancelled" } })

    registerDiscoverySource("demo", manifest.discoverySources![0], { read: adapterRead })
    adapterRead.mockResolvedValue(answers(tree("a")))
    await read()
    for (const forget of [() => forgetEndpointReads("one"), resetDiscovery]) {
      adapterRead.mockResolvedValue(answers(tree("a")))
      await read({ refresh: true })
      forget()
      adapterRead.mockRejectedValue(new Error("no"))
      await expect(read()).resolves.toEqual({
        records: [],
        complete: false,
        failure: { code: "plugin-error" },
      })
    }
  })

  it("marks a folder that is open as a workspace here, by its real path", async () => {
    mockProjects = [
      { id: "archived", isArchived: true, roots: [{ path: "/repo/a" }] },
      { id: "workspace", roots: [{ path: "/link/a" }] },
      { id: "parent", roots: [{ path: "/repo" }] },
    ]
    adapterRead.mockResolvedValue(
      answers(tree("a"), tree("b"), tree("elsewhere", { path: "/repo/a", place: "unknown" }))
    )
    const { records } = await read()
    expect(records).toEqual([
      { ...tree("a"), workspaceId: "workspace" },
      tree("b"),
      tree("elsewhere", { path: "/repo/a", place: "unknown" }),
    ])
  })
})

describe("what the page lists", () => {
  it("describes what can be added and what was added, in the asked language", async () => {
    mockGrants = [
      grant("one"),
      grant("two", {
        declarationId: "service",
        target: { kind: "mcp", url: "https://a.example/mcp" },
      }),
    ]
    noteSignInNeeded("two", true)
    try {
      const overview = await discoveryOverview("zh-CN")
      expect(overview).toMatchObject({ platform: "macos", supported: true })
      expect(overview.kinds.map(({ declarationId }) => declarationId)).toEqual(["cli", "service"])
      expect(overview.sources).toMatchObject([
        {
          endpointId: "one",
          target: "/bin/tool",
          state: "ready",
          reads: [
            { readId: "trees", label: "工作树", contactsOtherMachines: false },
            { readId: "links", contactsOtherMachines: true },
          ],
          actions: [{ actionId: "forget", risk: "destructive" }],
        },
        { endpointId: "two", state: "sign-in-required", signInExpiresAtMs: 99, reads: [] },
      ])
      expect(adapterRead).not.toHaveBeenCalled()
      expect(mockDeclare).toHaveBeenCalledWith("demo", manifest)
    } finally {
      noteSignInNeeded("two", false)
    }
  })

  it("offers nothing without the permission, the program or the plugin", async () => {
    mockPlatform = "linux"
    expect((await discoveryOverview("en")).kinds.map(({ kind }) => kind)).toEqual(["mcp"])
    mockPlatform = "windows"
    expect((await discoveryOverview("en")).supported).toBe(false)
    mockPermitted = false
    await expect(discoveryOverview("en")).resolves.toMatchObject({ kinds: [], sources: [] })
    mockPermitted = true
    usePluginStore.setState({ plugins: { demo: { manifest, status: "disabled" } } } as never)
    await expect(discoveryOverview("en")).resolves.toMatchObject({ kinds: [], sources: [] })
  })

  it("shows the plugin's own texts to each reader in their language, from one read", async () => {
    mockGrants = [grant("one", { label: "Tool" }), grant("two", { label: "My tool" })]
    adapterRead.mockResolvedValue(
      answers(
        tree("a", { detail: "saved", detailKey: "saved" }),
        tree("b", { name: "Other", nameKey: "other", detail: "from the tool", detailKey: "gone" })
      )
    )
    const shown = async (locale: string) =>
      (await read({ locale })).records.map(({ name, detail }) => [name, detail])
    await expect(shown("zh-CN")).resolves.toEqual([
      ["a", "已保存"],
      ["其他", "from the tool"],
    ])
    await expect(shown("en")).resolves.toEqual([
      ["a", "saved"],
      ["Other", "from the tool"],
    ])
    expect(adapterRead).toHaveBeenCalledTimes(1)
    expect((await read()).records[0]).not.toHaveProperty("detailKey")

    const names = async (locale: string) =>
      (await discoveryOverview(locale)).sources.map(({ label }) => label)
    await expect(names("zh-CN")).resolves.toEqual(["小工具", "My tool"])
    await expect(names("en")).resolves.toEqual(["Tool", "My tool"])
    await expect(
      discoveryWorktreeSources(["/repo/a"], { signal: never(), locale: "zh-CN" })
    ).resolves.toEqual([{ path: "/repo/a", labels: ["小工具", "My tool"] }])
    await expect(
      previewDiscoveryAction({
        ...target(),
        actionId: "forget",
        recordId: "b",
        deviceId: "phone",
        locale: "zh-CN",
      })
    ).resolves.toMatchObject({ sourceLabel: "小工具", recordName: "其他" })
  })

  it("names the tools that know a folder, without the reads that go further", async () => {
    mockGrants = [grant("one"), grant("two"), grant("away", { isThisHost: false })]
    adapterRead.mockImplementation(async ({ endpointId }) => {
      if (endpointId === "two") throw new Error("broken")
      return answers(tree("a"), tree("lost", { path: "/gone/x" }))
    })
    await expect(
      discoveryWorktreeSources(["/link/a", "/repo/b", "/gone/x"], {
        signal: never(),
        locale: "en",
      })
    ).resolves.toEqual([{ path: "/link/a", labels: ["Tool one"] }])
    expect(adapterRead.mock.calls.map(([request]) => request.readId)).toEqual(["trees", "trees"])
    adapterRead.mockClear()
    mockPlatform = "windows"
    await expect(
      discoveryWorktreeSources(["/repo/a"], { signal: never(), locale: "en" })
    ).resolves.toEqual([])
    expect(adapterRead).not.toHaveBeenCalled()
  })
})

describe("an action", () => {
  const preview = (change = {}) =>
    previewDiscoveryAction({
      ...target(),
      actionId: "forget",
      recordId: "a",
      deviceId: "phone",
      locale: "en",
      ...change,
    })

  it("shows what the Host read, and runs once within the confirmed risk", async () => {
    await read()
    const shown = await preview()
    expect(shown).toEqual({
      token: expect.any(String),
      pluginName: "Demo",
      sourceLabel: "Tool one",
      actionLabel: "Forget",
      risk: "destructive",
      recordName: "a",
      recordPath: "/repo/a",
    })
    await expect(runDiscoveryAction({ token: shown.token, deviceId: "phone" })).resolves.toEqual({
      message: "done",
    })
    expect(mockBegin).toHaveBeenCalledWith("demo", "one", "destructive")
    expect(adapterAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "forget", record: tree("a"), actionRunId: "action-run" })
    )
    expect(mockEnd).toHaveBeenCalledWith("action-run")
    await expect(
      runDiscoveryAction({ token: shown.token, deviceId: "phone" })
    ).rejects.toMatchObject({ code: "expired" })
    // What the tool says now may be different.
    await read()
    expect(adapterRead).toHaveBeenCalledTimes(2)
  })

  it("needs a record that this Host has read, of a kind the action is for", async () => {
    await expect(preview()).rejects.toMatchObject({ code: "gone" })
    await read()
    await expect(preview({ recordId: "other" })).rejects.toMatchObject({ code: "gone" })
    await expect(preview({ actionId: "other" })).rejects.toMatchObject({ code: "gone" })
  })

  it("takes the answer only from the same device and account, in time", async () => {
    await read()
    const { token } = await preview()
    await expect(runDiscoveryAction({ token, deviceId: "laptop" })).rejects.toMatchObject({
      code: "expired",
    })
    mockAccount = "account-b"
    await expect(runDiscoveryAction({ token, deviceId: "phone" })).rejects.toMatchObject({
      code: "expired",
    })
    mockAccount = "account-a"
    jest.advanceTimersByTime(ACTION_TOKEN_TTL_MS)
    await expect(runDiscoveryAction({ token, deviceId: "phone" })).rejects.toMatchObject({
      code: "expired",
    })
    expect(adapterAction).not.toHaveBeenCalled()
  })

  it("does not run on a record that has changed since", async () => {
    await read()
    const { token } = await preview()
    adapterRead.mockResolvedValue(answers(tree("a", { path: "/repo/another" })))
    await read({ refresh: true })
    await expect(runDiscoveryAction({ token, deviceId: "phone" })).rejects.toMatchObject({
      code: "gone",
    })
    expect(mockBegin).not.toHaveBeenCalled()
  })

  it("ends the permission also when the plugin fails", async () => {
    await read()
    const { token } = await preview()
    adapterAction.mockRejectedValue(new Error("no"))
    await expect(runDiscoveryAction({ token, deviceId: "phone" })).rejects.toThrow("no")
    expect(mockEnd).toHaveBeenCalledWith("action-run")
  })
})
