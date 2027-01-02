/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockRemove = jest.fn()
jest.mock("@/lib/external-services/openapi/services", () => ({
  removeOpenApiService: (...args: unknown[]) => mockRemove(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import type { OpenApiService } from "@/lib/external-services/openapi/services"
import { OpenApiRemoveDialog } from "./openapi-remove-dialog"
import { renderPage } from "./test-support"

const onClose = jest.fn()
const show = (sourceKind: string) =>
  renderPage(
    <OpenApiRemoveDialog
      service={{ row: { id: "import-1", label: "Tickets", sourceKind } } as OpenApiService}
      onClose={onClose}
    />
  )
beforeEach(() => jest.clearAllMocks())

it("stays open with the reason until the removal went through", async () => {
  show("url")
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Workflows that use it stop")
  mockRemove.mockRejectedValueOnce(new Error("locked"))
  fireEvent.click(screen.getByRole("button", { name: "Remove" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("locked")
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Remove" }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockRemove).toHaveBeenLastCalledWith("import-1")
  expect(toast.success).toHaveBeenCalledWith("Tickets was removed.")
})

it("says that a plugin's API can be connected again", () => {
  show("plugin")
  expect(screen.getByRole("alertdialog")).toHaveTextContent("The plugin keeps offering it")
})
