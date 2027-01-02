/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"
import { toast } from "sonner"

import messages from "@/i18n/messages/en/workflows/canvasToast.json"
import type { EditorStore } from "@/lib/workflow/editor/store"
import { useReloadLatest } from "./use-reload-latest"

const reloadStoredWorkflow = jest.fn<Promise<boolean>, [unknown]>()
jest.mock("@/lib/workflow/editor/persist-workflow", () => ({
  reloadStoredWorkflow: (store: unknown) => reloadStoredWorkflow(store),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const store = {} as EditorStore
const reload = async () => {
  const { result } = renderHook(() => useReloadLatest(store))
  await act(() => result.current())
}
beforeEach(() => jest.clearAllMocks())

it("says that the latest version is shown and how to go back", async () => {
  reloadStoredWorkflow.mockResolvedValue(true)
  await reload()
  expect(reloadStoredWorkflow).toHaveBeenCalledWith(store)
  expect(toast.success).toHaveBeenCalledWith(messages.reloaded)
})

it("says when there is no latest version, or it cannot be read", async () => {
  reloadStoredWorkflow.mockResolvedValue(false)
  await reload()
  expect(toast.error).toHaveBeenLastCalledWith(messages.reloadMissing)
  reloadStoredWorkflow.mockRejectedValue(new Error("database closed"))
  await reload()
  expect(toast.error).toHaveBeenLastCalledWith("database closed")
  expect(toast.success).not.toHaveBeenCalled()
})
