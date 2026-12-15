import { createModalAPI } from "./modal-api"
import { bindPluginCallbacks } from "@/lib/plugin/core/invocation-identity"
import { configurePersonalDispatchFence } from "@/lib/execution/personal-operation"
import {
  getPermissionGuard,
  PermissionError,
  resetPermissionGuard,
} from "@/lib/plugin/security/permission-guard"
const mockOpen = jest.fn()
jest.mock("@cognia/plugin-contract/lib/plugin/api/modal-api", () => ({
  createModalAPI: () => ({ openModal: (...args: unknown[]) => mockOpen(...args), closeAll() {} }),
}))
it("refuses modal API calls without extension:ui", () => {
  resetPermissionGuard()
  getPermissionGuard().registerPlugin("unpriv", [])
  expect(() => createModalAPI("unpriv").openModal(() => null)).toThrow(PermissionError)
  expect(() => createModalAPI("unpriv").closeAll()).toThrow(PermissionError)
})
it("R11 modal renderer synchronously stays empty while cold", () => {
  resetPermissionGuard()
  getPermissionGuard().registerPlugin("r11", ["extension:ui"])
  const restore = configurePersonalDispatchFence(() => undefined)
  const guest = jest.fn(() => null)
  try {
    createModalAPI("r11").openModal(guest)
    const registered = mockOpen.mock.calls[0][0]
    expect(
      bindPluginCallbacks("r11", registered, () => ({ executionRunId: "r11-cold" }))()
    ).toBeNull()
    expect(guest).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})
