import { getDeviceId } from "@/lib/device/device-identity"
import { drivableRuns, ownRunMark } from "./own-runs"
import { hasNativeWorkflowPlane } from "./tauri-bridge"

jest.mock("@/lib/device/device-identity", () => ({ getDeviceId: jest.fn() }))
jest.mock("./tauri-bridge", () => ({ hasNativeWorkflowPlane: jest.fn() }))

const shell = (options: { host: boolean; deviceId: string | null }) => {
  jest.mocked(hasNativeWorkflowPlane).mockReturnValue(options.host)
  jest.mocked(getDeviceId).mockResolvedValue(options.deviceId)
}

const own = { startedOnDeviceId: "this-browser" }
const copyOfAHostRun = {}
const otherDevice = { startedOnDeviceId: "other-browser" }

describe("own runs", () => {
  it("marks what a browser starts, and lets it drive marked runs only", async () => {
    shell({ host: false, deviceId: "this-browser" })
    expect(await ownRunMark()).toEqual(own)
    const drivable = await drivableRuns()
    expect([own, copyOfAHostRun, otherDevice].map(drivable)).toEqual([true, false, false])
  })

  it.each([
    ["a Host", { host: true, deviceId: "desktop" }],
    ["a process without a window", { host: false, deviceId: null }],
  ])("lets %s drive its whole table, unmarked", async (_name, options) => {
    shell(options)
    expect(await ownRunMark()).toEqual({})
    const drivable = await drivableRuns()
    expect([own, copyOfAHostRun, otherDevice].map(drivable)).toEqual([true, true, true])
  })
})
