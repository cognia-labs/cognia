/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { useOpenSettings } from "./use-open-settings"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))

it("opens the named section with what it should show, and the settings otherwise", () => {
  const { result } = renderHook(() => useOpenSettings())
  result.current("ai-connections", { provider: "openai" })
  expect(mockPush).toHaveBeenLastCalledWith("/settings?section=ai-connections&provider=openai")
  result.current()
  expect(mockPush).toHaveBeenLastCalledWith("/settings")
})
