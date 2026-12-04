const desktop = { value: true }
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => desktop.value }))

function fake(tag: string) {
  return {
    call: jest.fn(async (name: string) => `${tag}:${name}`),
    subscribe: jest.fn(() => () => undefined),
  }
}

const local = fake("local")
const app = fake("app")
jest.mock("./transport-instance", () => ({
  get localTransport() {
    return local
  },
  get transport() {
    return app
  },
}))

import { callHostAdmin, hostAdminTransport } from "./host-admin-target"
import {
  RoutingTransport,
  __resetRoutingForTests,
  setActiveRemoteTransport,
} from "./transport-routing"
import type { Transport } from "./transport-types"

beforeEach(() => {
  desktop.value = true
  __resetRoutingForTests()
  local.call.mockClear()
  app.call.mockClear()
})

describe("host-admin execution context", () => {
  it("sends a desktop's own administration to its IPC, even with a remote Host selected", async () => {
    const remote = fake("remote")
    setActiveRemoteTransport(remote as unknown as Transport)
    await expect(callHostAdmin("self", "companion_workspace_grants_list", {})).resolves.toBe(
      "local:companion_workspace_grants_list"
    )
    expect(remote.call).not.toHaveBeenCalled()
  })

  it("sends execution-Host administration to the selected remote Host, else this desktop", async () => {
    await expect(
      callHostAdmin("execution", "workspace_trust_status", { path: "/r" })
    ).resolves.toBe("local:workspace_trust_status")
    const remote = fake("remote")
    setActiveRemoteTransport(remote as unknown as Transport)
    await expect(
      callHostAdmin("execution", "workspace_trust_status", { path: "/r" })
    ).resolves.toBe("remote:workspace_trust_status")
    expect(remote.call).toHaveBeenCalledWith("workspace_trust_status", { path: "/r" }, undefined)
  })

  it("resolves the target when the call starts, so a later Host switch cannot redirect it", () => {
    const first = fake("first")
    setActiveRemoteTransport(first as unknown as Transport)
    const pinned = hostAdminTransport("execution")
    setActiveRemoteTransport(fake("second") as unknown as Transport)
    expect(pinned).toBe(first)
  })

  it("off the desktop, uses the app transport to the one paired Host for both targets", async () => {
    desktop.value = false
    await callHostAdmin("self", "companion_create_restricted_invitation", {})
    await callHostAdmin("execution", "workspace_trust_get", {})
    expect(app.call.mock.calls.map(([name]) => name)).toEqual([
      "companion_create_restricted_invitation",
      "workspace_trust_get",
    ])
    expect(local.call).not.toHaveBeenCalled()
  })

  it("is the explicit context the routing transport asks for instead of guessing", async () => {
    // The generic router keeps refusing an ambiguous host-admin call.
    const routing = new RoutingTransport(local as unknown as Transport)
    setActiveRemoteTransport(fake("remote") as unknown as Transport)
    await expect(routing.call("workspace_trust_status", { path: "/r" })).rejects.toThrow(
      /explicit host-admin execution context/
    )
  })
})
