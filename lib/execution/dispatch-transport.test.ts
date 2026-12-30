/** @jest-environment jsdom */
import type { HostProfile } from "@/lib/platform/capabilities"
import type { Transport } from "@/lib/tauri/transport-types"
import { captureDispatchTransport, isHostCopy } from "./dispatch-transport"

let mockRemote: Transport | null = null
let mockGeneration = 0
jest.mock("@/lib/tauri/transport-companion", () => ({
  getCompanionConfigGeneration: () => mockGeneration,
}))
jest.mock("@/lib/tauri/transport-instance", () => ({ transport: { call: jest.fn() } }))
jest.mock("@/lib/tauri/transport-routing", () => ({ getActiveRemoteTransport: () => mockRemote }))

const own = jest.requireMock("@/lib/tauri/transport-instance").transport as Transport
const other = { call: jest.fn(), subscribe: jest.fn() } as unknown as Transport

beforeEach(() => {
  mockRemote = null
  mockGeneration = 0
})

it.each<[HostProfile, boolean]>([
  ["desktop", false],
  ["mobile-companion", true],
  ["cloud-companion", true],
])("knows whether %s runs the work itself", (profile, remoteHost) => {
  expect(captureDispatchTransport(profile)).toMatchObject({ target: own, remoteHost })
})

it("sends to the remote Host a desktop is driving", () => {
  mockRemote = other
  expect(captureDispatchTransport("desktop")).toMatchObject({ target: other, remoteHost: true })
})

it("notices a Host switch and a new pairing", () => {
  const before = captureDispatchTransport("desktop")
  expect(before.sameHost()).toBe(true)
  mockRemote = other
  expect(before.sameHost()).toBe(false)
  mockRemote = null
  mockGeneration = 1
  expect(before.sameHost()).toBe(false)
})

it("knows when what is shown here lives on another machine", () => {
  expect(isHostCopy("desktop")).toBe(false)
  expect(isHostCopy("mobile-companion")).toBe(true)
  expect(isHostCopy("cloud-companion")).toBe(true)
  mockRemote = other
  expect(isHostCopy("desktop")).toBe(true)
})
