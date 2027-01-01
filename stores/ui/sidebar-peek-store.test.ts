import { useSidebarPeekStore } from "./sidebar-peek-store"

it("holds the folded list's hover handlers, and nothing once it is open", () => {
  expect(useSidebarPeekStore.getState().handle).toBeNull()
  const handle = { onMouseEnter: jest.fn(), onMouseLeave: jest.fn() }
  useSidebarPeekStore.getState().setHandle(handle)
  expect(useSidebarPeekStore.getState().handle).toBe(handle)
  useSidebarPeekStore.getState().setHandle(null)
  expect(useSidebarPeekStore.getState().handle).toBeNull()
})
