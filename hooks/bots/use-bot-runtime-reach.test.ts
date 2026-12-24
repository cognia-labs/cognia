/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useBotRuntimeReach } from "./use-bot-runtime-reach"

let mockReach = "local"
let mockChanged: (() => void) | undefined
const mockUnsubscribe = jest.fn()
jest.mock("@/lib/bot/console/runtime-reach", () => ({ resolveBotRuntimeReach: () => mockReach }))
jest.mock("@/lib/tauri/transport-routing", () => ({
  subscribeActiveRemoteTransport: (listener: () => void) => {
    mockChanged = listener
    return mockUnsubscribe
  },
}))

it("answers again when this shell starts to drive another Host", () => {
  const { result, unmount } = renderHook(() => useBotRuntimeReach())
  expect(result.current).toBe("local")
  act(() => {
    mockReach = "remote"
    mockChanged!()
  })
  expect(result.current).toBe("remote")
  unmount()
  expect(mockUnsubscribe).toHaveBeenCalled()
})
