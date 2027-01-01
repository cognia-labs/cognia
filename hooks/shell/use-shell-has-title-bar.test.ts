/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { usePlatform } from "@/hooks/use-platform"
import { useUIStore } from "@/stores/ui/ui-store"
import { useShellHasTitleBar } from "./use-shell-has-title-bar"

jest.mock("@/hooks/use-platform", () => ({ usePlatform: jest.fn() }))

it.each([
  ["tauri", false, true],
  ["web", false, false],
  ["web", true, true],
  ["mobile", true, false],
] as const)("on %s with the web title bar set to %s: %s", (platform, enabled, expected) => {
  jest.mocked(usePlatform).mockReturnValue(platform)
  useUIStore.setState({ webTitleBarEnabled: enabled })
  expect(renderHook(() => useShellHasTitleBar()).result.current).toBe(expected)
})
