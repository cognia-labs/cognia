/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useUIStore } from "@/stores/ui/ui-store"
import { useFocusModeScope } from "./use-focus-mode-scope"

beforeEach(() =>
  useUIStore.setState({
    selectedGuild: { kind: "dm" },
    sidebarCollapsed: false,
    sidebarAutoCollapsed: false,
    guildRailCollapsed: false,
    focusMode: null,
  })
)

const enter = () => act(() => useUIStore.getState().toggleFocusMode())

it("leaves focus alone while the chat workspace is showing, a group chat included", () => {
  renderHook(() => useFocusModeScope(true))
  enter()
  act(() => useUIStore.setState({ selectedGuild: { kind: "team", teamId: "t" } }))
  expect(useUIStore.getState().focusMode).not.toBeNull()
})

it("ends focus on another page, giving the list back", () => {
  const { rerender } = renderHook(({ onChat }) => useFocusModeScope(onChat), {
    initialProps: { onChat: true },
  })
  enter()
  rerender({ onChat: false })
  expect(useUIStore.getState()).toMatchObject({ focusMode: null, sidebarCollapsed: false })
})

it("ends focus in Canvas, which shares the home route", () => {
  renderHook(() => useFocusModeScope(true))
  enter()
  act(() => useUIStore.setState({ selectedGuild: { kind: "canvas" } }))
  expect(useUIStore.getState().focusMode).toBeNull()
})

it("keeps focus that was turned on from another page on its way to the chat workspace", () => {
  const { rerender } = renderHook(({ onChat }) => useFocusModeScope(onChat), {
    initialProps: { onChat: false },
  })
  enter()
  rerender({ onChat: true })
  expect(useUIStore.getState().focusMode).not.toBeNull()
})
