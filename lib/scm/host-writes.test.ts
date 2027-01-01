let mockPlatform = "tauri"
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => mockPlatform,
}))
const mockDevice = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ pairedDevices: { get: (id: string) => mockDevice(id) } }),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({
      projects: [{ name: "App", roots: [{ id: "root-1", path: "/work/app" }] }],
    }),
  },
}))

import { onHandoff, type ReceivedHandoff } from "./handoff"
import { hostWriteCommands } from "./host-writes"
import scm from "./module"

const offer = (payload: Record<string, unknown>) =>
  hostWriteCommands.source_control_handoff_offer(payload, { partition: false })

describe("source_control_handoff_offer", () => {
  let received: ReceivedHandoff[]
  let stop: () => void
  beforeEach(() => {
    mockPlatform = "tauri"
    mockDevice.mockReset().mockResolvedValue({ label: "Max's phone" })
    received = []
    stop = onHandoff((handoff) => received.push(handoff))
  })
  afterEach(() => stop())

  it("is what the module declares", () => {
    expect(scm.hostWriteCommands?.commands).toEqual(Object.keys(hostWriteCommands))
  })

  it("finds the folder of the workspace and the name of the device", async () => {
    await expect(
      offer({
        workspaceId: "root-1",
        relativePath: "packages/api",
        branch: "main",
        file: { path: "a.ts", staged: true },
        tool: "blame",
        callerDeviceId: "device-1",
      })
    ).resolves.toBeNull()
    expect(mockDevice).toHaveBeenCalledWith("device-1")
    expect(received).toEqual([
      {
        rootDir: "/work/app/packages/api",
        workspace: "App",
        device: "Max's phone",
        branch: "main",
        file: { path: "a.ts", staged: true },
        tool: "blame",
      },
    ])
  })

  it("names no device that is not on the list any more", async () => {
    mockDevice.mockResolvedValue(undefined)
    await offer({ workspaceId: "root-1", callerDeviceId: "gone" })
    expect(received).toEqual([{ rootDir: "/work/app", workspace: "App", device: null }])
  })

  it.each(["../secret", "packages/../../secret", "/etc", "C:\\secret", "\\\\server\\share"])(
    "refuses %s, which is not inside the workspace",
    async (relativePath) => {
      await expect(offer({ workspaceId: "root-1", relativePath })).rejects.toThrow(
        "must stay inside the workspace"
      )
      expect(received).toEqual([])
    }
  )

  it("refuses a workspace that is not open here, and a tool there is none of", async () => {
    await expect(offer({ workspaceId: "other" })).rejects.toThrow("no such workspace")
    await expect(offer({ workspaceId: "root-1", tool: "commit" })).rejects.toThrow()
    expect(received).toEqual([])
  })

  it("says that a Host without a window has nobody to ask", async () => {
    mockPlatform = "headless"
    await expect(offer({ workspaceId: "root-1" })).rejects.toThrow("headless_host")
    expect(received).toEqual([])
  })
})
