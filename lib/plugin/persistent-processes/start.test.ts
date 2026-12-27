import type {
  PluginManifest,
  PluginPersistentProcessDef,
} from "@cognia/plugin-contract/types/plugin/index"

import type { ProcessApprovalQuestion } from "./approval"
import type { PersistentProcessRecord, PersistentProcessStartRequest } from "./client"

const mockGuard = {
  check: jest.fn(() => true),
  getTier: jest.fn(() => "silent"),
  recordUsage: jest.fn(),
  recordRefusal: jest.fn(),
}
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => mockGuard,
}))
const mockRate = jest.fn()
jest.mock("@/lib/plugin/security/rate-limiter", () => ({
  getPluginRateLimiter: () => ({ check: mockRate }),
}))
const mockGrant = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/core/transport", () => ({
  grantPluginPermission: (...args: unknown[]) => mockGrant(...args),
}))
const mockUntrack = jest.fn()
const mockTrack = jest.fn((..._args: unknown[]) => mockUntrack)
jest.mock("@/lib/execution/personal-egress", () => ({
  runPersonalEgressOperation: (_source: unknown, task: () => Promise<unknown>) => task(),
  trackPersonalEgressProcess: (...args: unknown[]) => mockTrack(...args),
}))
const mockAsk = jest.fn<Promise<boolean>, [ProcessApprovalQuestion]>()
jest.mock("./approval", () => ({
  requestProcessApproval: (question: ProcessApprovalQuestion) => mockAsk(question),
}))
const mockRoot = jest.fn<Promise<string>, [string, unknown]>()
jest.mock("./place", () => ({
  captureStartOrigin: (_id: string, options: object) => options,
  conversationOfStart: ({ workspace }: { workspace?: { sessionId?: string } }) =>
    workspace?.sessionId,
  resolveStartRoot: (id: string, origin: unknown) => mockRoot(id, origin),
}))
const mockNative = {
  supported: jest.fn(async () => true),
  approval: jest.fn(),
  approve: jest.fn(async (..._args: unknown[]) => undefined),
  list: jest.fn<Promise<PersistentProcessRecord[]>, [string?]>(),
  start: jest.fn<
    Promise<PersistentProcessRecord>,
    [string, PersistentProcessStartRequest, unknown?]
  >(),
}
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  persistentProcessesSupported: () => mockNative.supported(),
  readPersistentProcessApproval: (...args: unknown[]) => mockNative.approval(...args),
  approvePersistentProcess: (...args: unknown[]) => mockNative.approve(...args),
  listNativePersistentProcesses: (id?: string) => mockNative.list(id),
  startNativePersistentProcess: (
    id: string,
    request: PersistentProcessStartRequest,
    python?: unknown
  ) => mockNative.start(id, request, python),
}))
const mockDetect = jest.fn()
jest.mock("@/lib/cli-bridge/detect-cli", () => ({
  detectCli: (name: string) => mockDetect(name),
  satisfiesMinVersion: (version: string, min?: string) => !min || version >= min,
}))
const mockEvaluate = jest.fn()
jest.mock("@/lib/plugin/cli-tools/cli-binary-policy", () => ({
  evaluateCliBinary: (input: unknown) => mockEvaluate(input),
}))
const mockConfirmBinary = jest.fn()
jest.mock("@/lib/plugin/security/binary-consent", () => ({
  confirmBinarySpawn: (input: unknown) => mockConfirmBinary(input),
}))

import {
  mayRepeatStart,
  repeatPersistentProcess,
  startPersistentProcess,
  type ProcessPlugin,
} from "./start"
import { __resetPersistentProcessStoreForTesting, noteProcessRecord } from "./store"
import { processRecord } from "./test-record"

const plugin = (change: Partial<PluginPersistentProcessDef> = {}): ProcessPlugin => ({
  id: "demo",
  path: "/plugins/demo",
  manifest: {
    id: "demo",
    requires: { binaries: [{ name: "serve", minVersion: "2.0.0" }] },
    persistentProcesses: [
      {
        id: "api",
        label: "API",
        scope: "workspace",
        program: { kind: "requires", name: "serve" },
        argv: [{ port: "http", prefix: "--port=" }],
        ports: [{ name: "http", preferred: 4000 }],
        passEnv: ["TOKEN"],
        ready: { kind: "listen", port: "http" },
        ...change,
      },
    ],
  } as unknown as PluginManifest,
})

let digest = ""
beforeEach(() => {
  jest.clearAllMocks()
  __resetPersistentProcessStoreForTesting()
  mockGuard.check.mockReturnValue(true)
  mockGuard.getTier.mockReturnValue("silent")
  mockRate.mockReset()
  mockAsk.mockReset().mockResolvedValue(true)
  mockRoot.mockReset().mockResolvedValue("/work")
  mockNative.supported.mockResolvedValue(true)
  mockNative.approval
    .mockReset()
    .mockResolvedValue({ approved: false, root: "/work", exposure: "loopback" })
  mockNative.list.mockReset().mockResolvedValue([])
  mockNative.start.mockReset().mockImplementation(async (_id, request) => {
    digest = request.optionsDigest
    return processRecord({ state: "starting", optionsDigest: request.optionsDigest })
  })
  mockDetect.mockReset().mockResolvedValue({
    available: true,
    path: "/usr/bin/serve",
    version: "2.1.0",
  })
  mockEvaluate.mockReset().mockResolvedValue({ allowed: true })
  mockConfirmBinary.mockReset()
})

const approved = () =>
  mockNative.approval.mockResolvedValue({ approved: true, root: "/work", exposure: "loopback" })

describe("startPersistentProcess", () => {
  it("shows the user what would run, remembers the answer and starts it", async () => {
    const record = await startPersistentProcess(plugin(), "api", { directory: "apps/web" })
    expect(record.state).toBe("starting")
    expect(mockAsk).toHaveBeenCalledWith({
      pluginId: "demo",
      declarationId: "api",
      label: "API",
      command: "serve --port=<http>",
      directory: "/work/apps/web",
      scope: "workspace",
      ports: [{ name: "http", number: 4000, fixed: false }],
      passEnv: ["TOKEN"],
      exposure: "loopback",
      opensInput: false,
      remembers: true,
      onlyExposure: false,
    })
    expect(mockNative.approve).toHaveBeenCalledWith("demo", "api", "/work")
    expect(mockNative.start.mock.calls[0][1]).toMatchObject({
      declarationId: "api",
      root: "/work",
      directory: "apps/web",
      program: "/usr/bin/serve",
      args: [{ port: "http", prefix: "--port=" }],
      options: { directory: "apps/web" },
      networkAcknowledged: false,
    })
    expect(mockGuard.recordUsage).toHaveBeenCalledWith(
      "demo",
      "process:persistent",
      expect.stringContaining("start api")
    )
  })

  it("does not ask twice for the same place", async () => {
    approved()
    await startPersistentProcess(plugin(), "api")
    expect(mockAsk).not.toHaveBeenCalled()
    expect(mockNative.approve).not.toHaveBeenCalled()
    expect(mockNative.start).toHaveBeenCalledTimes(1)
  })

  it("starts nothing after a no, and looks for no program", async () => {
    mockAsk.mockResolvedValue(false)
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "approval_declined",
    })
    expect(mockDetect).not.toHaveBeenCalled()
    expect(mockNative.start).not.toHaveBeenCalled()
    expect(mockGuard.recordRefusal).toHaveBeenCalledWith(
      "demo",
      "process:persistent",
      "start api refused: approval_declined"
    )
  })

  it("warns about the network at every start, also after an agreement", async () => {
    mockNative.approval.mockResolvedValue({ approved: true, root: "/work", exposure: "network" })
    await startPersistentProcess(plugin({ exposure: "network" }), "api")
    expect(mockAsk.mock.calls[0][0]).toMatchObject({
      exposure: "network",
      onlyExposure: true,
      remembers: false,
    })
    expect(mockNative.approve).not.toHaveBeenCalled()
    expect(mockNative.start.mock.calls[0][1].networkAcknowledged).toBe(true)
  })

  it("tells the user when the plugin is going to talk to the program", async () => {
    await startPersistentProcess(plugin({ stdin: "open" }), "api")
    expect(mockAsk.mock.calls[0][0].opensInput).toBe(true)
  })

  it("asks each time when the user wants that, and only then gives the native grant", async () => {
    approved()
    mockGuard.getTier.mockReturnValue("confirm")
    mockAsk.mockResolvedValueOnce(false)
    await expect(startPersistentProcess(plugin(), "api")).rejects.toBeDefined()
    expect(mockGrant).not.toHaveBeenCalled()
    await startPersistentProcess(plugin(), "api")
    expect(mockAsk.mock.calls[1][0]).toMatchObject({ remembers: false, onlyExposure: false })
    expect(mockGrant).toHaveBeenCalledWith("demo", "process:persistent", "user")
  })

  it("returns the one that runs without a question, a limit or a new process", async () => {
    approved()
    await startPersistentProcess(plugin(), "api")
    jest.clearAllMocks()
    mockNative.approval.mockResolvedValue({ approved: false, root: "/work", exposure: "network" })
    mockNative.list.mockResolvedValue([processRecord({ optionsDigest: digest, revision: 5 })])
    const again = await startPersistentProcess(plugin(), "api")
    expect(again.state).toBe("ready")
    expect(mockAsk).not.toHaveBeenCalled()
    expect(mockRate).not.toHaveBeenCalled()
    expect(mockNative.start).not.toHaveBeenCalled()
  })

  it("says that it runs with other options before it asks anything", async () => {
    mockNative.list.mockResolvedValue([processRecord({ optionsDigest: "other" })])
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "running_with_other_options",
    })
    expect(mockAsk).not.toHaveBeenCalled()
  })

  it("does not take a process in another place, or one that ends, for the same", async () => {
    mockNative.list.mockResolvedValue([
      processRecord({ root: "/elsewhere", optionsDigest: "x" }),
      processRecord({ key: "b", optionsDigest: "x" }),
      processRecord({ state: "stopping", optionsDigest: "x" }),
      processRecord({ state: "exited", optionsDigest: "x" }),
    ])
    await startPersistentProcess(plugin(), "api")
    expect(mockNative.start).toHaveBeenCalledTimes(1)
  })

  it("answers two calls for the same thing with one question", async () => {
    let answer: (allowed: boolean) => void = () => undefined
    mockAsk.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const both = Promise.all([
      startPersistentProcess(plugin(), "api"),
      startPersistentProcess(plugin(), "api"),
    ])
    const turn = () => new Promise((resolve) => setImmediate(resolve))
    while (mockRoot.mock.calls.length < 2 || mockAsk.mock.calls.length < 1) await turn()
    await turn()
    answer(true)
    const [one, two] = await both
    expect(one).toBe(two)
    expect(mockAsk).toHaveBeenCalledTimes(1)
    expect(mockNative.start).toHaveBeenCalledTimes(1)
  })

  it("checks the grant again after the dialog", async () => {
    mockAsk.mockImplementation(async () => {
      mockGuard.check.mockReturnValue(false)
      return true
    })
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "permission_denied",
    })
    expect(mockNative.start).not.toHaveBeenCalled()
  })

  it.each([
    ["is missing", { available: false, path: null, version: null }],
    ["is too old", { available: true, path: "/usr/bin/serve", version: "1.9.0" }],
  ])("says when the program %s", async (_name, found) => {
    mockDetect.mockResolvedValue(found)
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "program_not_found",
    })
  })

  it("asks about a file of the plugin that nobody vouches for", async () => {
    const shipped = plugin({ program: { kind: "plugin-dir", relPath: "bin/serve" } })
    mockEvaluate.mockResolvedValue({ allowed: false, requiresPrompt: true, reason: "unsigned" })
    mockConfirmBinary.mockResolvedValueOnce({ granted: false }).mockResolvedValue({ granted: true })
    await expect(startPersistentProcess(shipped, "api")).rejects.toMatchObject({
      reason: "approval_declined",
    })
    await startPersistentProcess(shipped, "api")
    expect(mockEvaluate.mock.calls[0][0]).toMatchObject({
      binaryPath: "/plugins/demo/bin/serve",
    })
    // The Host finds the file itself.
    expect(mockNative.start.mock.calls[0][1].program).toBeUndefined()
  })

  it("needs no workspace for a process of the whole app", async () => {
    await startPersistentProcess(plugin({ scope: "app" }), "api")
    expect(mockRoot).not.toHaveBeenCalled()
    expect(mockNative.approval).toHaveBeenCalledWith("demo", "api", undefined)
    expect(mockNative.start.mock.calls[0][1].root).toBeUndefined()
  })

  it("refuses without support, without the grant and for an unknown name", async () => {
    await expect(startPersistentProcess(plugin(), "nope")).rejects.toThrow("no declared process")
    mockGuard.check.mockReturnValue(false)
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "permission_denied",
    })
    mockNative.supported.mockResolvedValue(false)
    await expect(startPersistentProcess(plugin(), "api")).rejects.toMatchObject({
      reason: "not_supported",
    })
  })

  it("holds the producer's data back for as long as the process runs", async () => {
    const source = { executionRunId: "run" }
    await startPersistentProcess(plugin(), "api", {}, source)
    expect(mockTrack).toHaveBeenCalledWith(source, "i1", expect.any(Function))
    const alive = mockTrack.mock.calls[0][2] as () => boolean
    noteProcessRecord(processRecord({ state: "ready", revision: 2 }))
    expect([alive(), mockUntrack.mock.calls.length]).toEqual([true, 0])
    noteProcessRecord(processRecord({ state: "exited", revision: 3 }))
    expect([alive(), mockUntrack.mock.calls.length]).toEqual([false, 1])
  })
})

describe("repeatPersistentProcess", () => {
  const parameters = {
    type: "object",
    properties: { model: { type: "string" } },
    required: ["model"],
  }

  it("starts an instance with the options and in the place that its record names", async () => {
    const demo = plugin({ parameters, argv: [{ param: "model" }] })
    await startPersistentProcess(demo, "api", { params: { model: "a" }, directory: "sub" })
    const [[, first]] = mockNative.start.mock.calls
    expect(first.options).toEqual({ params: { model: "a" }, directory: "sub" })
    // The window was reloaded, or the app was. Only the Host remembers.
    mockRoot.mockClear()
    const record = processRecord({ state: "exited", root: "/work", options: first.options })
    await repeatPersistentProcess(demo, record)
    expect(mockRoot).not.toHaveBeenCalled()
    expect(mockNative.start.mock.calls[1][1]).toEqual(first)
  })

  it("fails when the declaration no longer takes the options", async () => {
    const demo = plugin({ parameters, argv: [{ param: "model" }] })
    await expect(repeatPersistentProcess(demo, processRecord())).rejects.toBeDefined()
    expect(mockNative.start).not.toHaveBeenCalled()
  })

  it("is offered as long as the plugin declares the process", () => {
    expect(mayRepeatStart(plugin(), processRecord({ key: "a" }))).toBe(true)
    expect(mayRepeatStart(plugin(), processRecord({ declarationId: "gone" }))).toBe(false)
  })
})
