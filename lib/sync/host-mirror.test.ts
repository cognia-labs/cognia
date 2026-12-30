import type { PlaneHealthSource } from "@/lib/companion/host-link"
import type { Transport } from "@/lib/tauri/transport-types"
import { openHostMirror } from "./host-mirror"
import {
  installBehindTableRetry,
  installEventDrivenSync,
  installForegroundSync,
  installNetworkSync,
  installWorkflowRunStatusSync,
} from "./companion-sync"
import { installHostStateSyncForTarget } from "./host-state-service"

jest.mock("./companion-sync", () => ({
  installBehindTableRetry: jest.fn(),
  installEventDrivenSync: jest.fn(),
  installForegroundSync: jest.fn(),
  installNetworkSync: jest.fn(),
  installWorkflowRunStatusSync: jest.fn(),
}))
jest.mock("./host-state-service", () => ({ installHostStateSyncForTarget: jest.fn() }))

const planes: PlaneHealthSource = {
  getPlaneHealth: () => ({ rpc: "ready", events: "ready" }) as const,
  onPlaneHealthChange: () => () => {},
}
const transport = {} as Transport
const scope = { accountId: "a", runtimeTargetId: "desktop" }
const stop = jest.fn()
const stopNetwork = jest.fn()
const host = { stop: jest.fn(), resync: jest.fn() }

beforeEach(() => {
  jest.clearAllMocks()
  for (const install of [
    installEventDrivenSync,
    installWorkflowRunStatusSync,
    installBehindTableRetry,
    installForegroundSync,
  ]) {
    jest.mocked(install).mockReturnValue(stop)
  }
  jest.mocked(installNetworkSync).mockResolvedValue(stopNetwork)
  jest
    .mocked(installHostStateSyncForTarget)
    .mockResolvedValue(host as unknown as Awaited<ReturnType<typeof installHostStateSyncForTarget>>)
})

it("reuses subscriptions only for an unchanged Host namespace", async () => {
  const health = jest.fn(planes.getPlaneHealth)
  const mirror = openHostMirror(transport, { ...planes, getPlaneHealth: health }, scope)
  expect(mirror.matches({ ...scope })).toBe(true)
  expect(mirror.matches({ ...scope, accountId: "b" })).toBe(false)
  expect(mirror.matches({ ...scope, runtimeTargetId: "peer" })).toBe(false)
  expect(mirror.matches(undefined)).toBe(false)
  await mirror.refresh()
  await mirror.refresh()
  await Promise.all([mirror.startBackground(), mirror.startBackground()])
  expect(host.resync).toHaveBeenCalledTimes(1)
  expect(installHostStateSyncForTarget).toHaveBeenCalledTimes(1)
  expect(installHostStateSyncForTarget).toHaveBeenCalledWith({
    transport,
    ...scope,
    signal: mirror.signal,
  })
  expect(installBehindTableRetry).toHaveBeenCalledTimes(1)
  const retry = jest.mocked(installBehindTableRetry).mock.calls[0][0]!
  expect(retry.signal).toBe(mirror.signal)
  expect(retry.canPull?.()).toBe(true)
  health.mockReturnValueOnce({ rpc: "unavailable", events: "ready" })
  expect(retry.canPull?.()).toBe(false)
  expect(retry.canPull?.()).toBe(true)
  for (const install of [
    installEventDrivenSync,
    installWorkflowRunStatusSync,
    installForegroundSync,
    installNetworkSync,
  ]) {
    expect(install).toHaveBeenCalledTimes(1)
    expect(install).toHaveBeenCalledWith({ signal: mirror.signal })
  }
  mirror.stop()
  expect(mirror.signal.aborted).toBe(true)
  expect(stop).toHaveBeenCalledTimes(4)
  expect(stopNetwork).toHaveBeenCalledTimes(1)
  expect(host.stop).toHaveBeenCalledTimes(1)
})

it("detaches every listener even when one subscription throws on teardown", async () => {
  const mirror = openHostMirror(transport, planes)
  jest.mocked(installEventDrivenSync).mockReturnValueOnce(() => {
    throw new Error("already closed")
  })
  await mirror.refresh()
  await mirror.startBackground()
  mirror.stop()
  expect(stop).toHaveBeenCalledTimes(3)
  expect(stopNetwork).toHaveBeenCalledTimes(1)
})

it("releases an outstanding network subscription and leaves table-only Hosts usable", async () => {
  const network = Promise.withResolvers<() => void>()
  jest.mocked(installNetworkSync).mockReturnValueOnce(network.promise)
  const mirror = openHostMirror(transport, planes)
  await mirror.refresh()
  expect(mirror.matches(scope)).toBe(false)
  expect(installHostStateSyncForTarget).not.toHaveBeenCalled()
  const installing = mirror.startBackground()
  mirror.stop()
  network.resolve(stopNetwork)
  await installing
  expect(stopNetwork).toHaveBeenCalledTimes(1)
})
