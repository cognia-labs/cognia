const mockCoordinator = {
  discoveryOverview: jest.fn(),
  discoveryWorktreeSources: jest.fn(),
  forgetEndpointReads: jest.fn(),
  previewDiscoveryAction: jest.fn(),
  readDiscoveryRecords: jest.fn(),
  runDiscoveryAction: jest.fn(),
}
jest.mock("./coordinator", () =>
  Object.fromEntries(
    [
      "discoveryOverview",
      "discoveryWorktreeSources",
      "forgetEndpointReads",
      "previewDiscoveryAction",
      "readDiscoveryRecords",
      "runDiscoveryAction",
    ].map((name) => [
      name,
      (...args: unknown[]) => mockCoordinator[name as keyof typeof mockCoordinator](...args),
    ])
  )
)
const mockAdding = {
  prepareEndpoint: jest.fn(),
  confirmEndpoint: jest.fn(),
  removeEndpoint: jest.fn(),
}
jest.mock("@/lib/plugin/endpoints/adding", () => {
  class EndpointAddingError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return {
    EndpointAddingError,
    prepareEndpoint: (...args: unknown[]) => mockAdding.prepareEndpoint(...args),
    confirmEndpoint: (...args: unknown[]) => mockAdding.confirmEndpoint(...args),
    removeEndpoint: (...args: unknown[]) => mockAdding.removeEndpoint(...args),
  }
})
const mockSignIn = {
  startEndpointSignIn: jest.fn(),
  completeEndpointSignIn: jest.fn(),
  cancelEndpointSignIn: jest.fn(),
}
jest.mock("@/lib/plugin/endpoints/sign-in", () => ({
  LOCAL_DEVICE: "this-device",
  startEndpointSignIn: (...args: unknown[]) => mockSignIn.startEndpointSignIn(...args),
  completeEndpointSignIn: (...args: unknown[]) => mockSignIn.completeEndpointSignIn(...args),
  cancelEndpointSignIn: (...args: unknown[]) => mockSignIn.cancelEndpointSignIn(...args),
}))

import { EndpointAddingError } from "@/lib/plugin/endpoints/adding"

import { handleDiscoveryMutate, handleDiscoveryRead, handleMcpSignIn } from "./host-rpc"

const target = { pluginId: "demo", endpointId: "one", sourceId: "tool", readId: "all" }
const phone = { callerDeviceId: "phone", adminLease: "lease" }

beforeEach(() => {
  for (const mock of [mockCoordinator, mockAdding, mockSignIn]) {
    for (const fn of Object.values(mock)) fn.mockReset()
  }
})

it("passes only the fields of the request on, never the lease", async () => {
  mockAdding.prepareEndpoint.mockResolvedValue({ choices: [] })
  await expect(
    handleDiscoveryMutate({
      op: "add_prepare",
      pluginId: "demo",
      declarationId: "tool",
      locale: "en",
      ...phone,
    })
  ).resolves.toEqual({ ok: true, value: { choices: [] } })
  expect(mockAdding.prepareEndpoint).toHaveBeenCalledWith({
    pluginId: "demo",
    declarationId: "tool",
    locale: "en",
    deviceId: "phone",
  })
  mockCoordinator.runDiscoveryAction.mockResolvedValue({})
  await handleDiscoveryMutate({ op: "action_run", token: "t" })
  expect(mockCoordinator.runDiscoveryAction).toHaveBeenCalledWith({
    token: "t",
    deviceId: "this-device",
  })
})

it("forgets what was read once the target may be another one", async () => {
  mockAdding.confirmEndpoint.mockResolvedValue({
    pluginId: "demo",
    endpointId: "new",
    kind: "http",
  })
  await handleDiscoveryMutate({ op: "add_confirm", token: "t", label: " A\u0007 ", ...phone })
  expect(mockAdding.confirmEndpoint).toHaveBeenCalledWith({
    token: "t",
    label: "A",
    deviceId: "phone",
  })
  await expect(
    handleDiscoveryMutate({ op: "remove", pluginId: "demo", endpointId: "one" })
  ).resolves.toEqual({ ok: true, value: null })
  expect(mockAdding.removeEndpoint).toHaveBeenCalledWith("demo", "one")
  expect(mockCoordinator.forgetEndpointReads.mock.calls).toEqual([["new"], ["one"]])
})

it("lets a device stop its own read only", async () => {
  let signal!: AbortSignal
  let finish!: (value: unknown) => void
  mockCoordinator.readDiscoveryRecords.mockImplementation((_target, options) => {
    signal = options.signal
    return new Promise((resolve) => (finish = resolve))
  })
  const reading = handleDiscoveryRead({
    op: "records",
    requestId: "r",
    locale: "zh-CN",
    ...target,
    ...phone,
  })
  expect(mockCoordinator.readDiscoveryRecords.mock.calls[0]).toEqual([
    target,
    expect.objectContaining({ locale: "zh-CN" }),
  ])
  await handleDiscoveryRead({ op: "cancel", requestId: "r", callerDeviceId: "laptop" })
  expect(signal.aborted).toBe(false)
  await expect(handleDiscoveryRead({ op: "cancel", requestId: "r", ...phone })).resolves.toEqual({
    ok: true,
    value: null,
  })
  expect(signal.aborted).toBe(true)
  finish({ records: [], complete: false })
  await reading
})

it("answers with a code, never with the text of an error", async () => {
  mockCoordinator.discoveryOverview.mockRejectedValue(new Error("/Users/someone/secret"))
  await expect(handleDiscoveryRead({ op: "overview", locale: "en" })).resolves.toEqual({
    ok: false,
    error: { code: "failed" },
  })
  mockCoordinator.previewDiscoveryAction.mockRejectedValue(new EndpointAddingError("gone"))
  await expect(
    handleDiscoveryRead({
      op: "action_preview",
      ...target,
      actionId: "a",
      recordId: "r",
      locale: "en",
    })
  ).resolves.toEqual({ ok: false, error: { code: "gone" } })
})

it("binds a sign-in to the device that asked", async () => {
  mockSignIn.startEndpointSignIn.mockResolvedValue({ status: "authorized" })
  const callback = { kind: "loopback", url: "http://127.0.0.1:5/callback" }
  await expect(
    handleMcpSignIn({ op: "start", pluginId: "demo", endpointId: "one", callback, ...phone })
  ).resolves.toEqual({ ok: true, value: { status: "authorized" } })
  expect(mockSignIn.startEndpointSignIn).toHaveBeenCalledWith({
    pluginId: "demo",
    endpointId: "one",
    callback,
    deviceId: "phone",
  })
  await handleMcpSignIn({ op: "complete", attemptId: "a", code: "c", state: "s", ...phone })
  expect(mockSignIn.completeEndpointSignIn).toHaveBeenCalledWith({
    attemptId: "a",
    code: "c",
    state: "s",
    deviceId: "phone",
  })
  await handleMcpSignIn({ op: "cancel", attemptId: "a", ...phone })
  expect(mockSignIn.cancelEndpointSignIn).toHaveBeenCalledWith("a", "phone")
})
