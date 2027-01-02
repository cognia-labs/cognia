/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockSet = jest.fn()
jest.mock("@/lib/external-services/openapi/services", () => ({
  ...jest.requireActual<object>("@/lib/external-services/openapi/services"),
  setOpenApiWorkflowAccess: (...args: unknown[]) => mockSet(...args),
}))

import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import type { OpenApiService } from "@/lib/external-services/openapi/services"
import { OpenApiWorkflowAccessDialog } from "./openapi-workflow-access-dialog"
import { renderPage, TICKETS_DOCUMENT } from "./test-support"

const service = {
  row: { label: "Tickets" },
  provider: compileOpenApiDocument(TICKETS_DOCUMENT),
} as OpenApiService
const onClose = jest.fn()
beforeEach(() => jest.clearAllMocks())

it("lists only changes, marks the ones that delete, and saves the choice", async () => {
  renderPage(
    <OpenApiWorkflowAccessDialog service={service} allowed={["createTicket"]} onClose={onClose} />
  )
  const [create, remove, ...others] = screen.getAllByRole("checkbox")
  expect(others).toEqual([])
  expect(create).toBeChecked()
  expect(remove).not.toBeChecked()
  expect(remove.closest("li")).toHaveTextContent("Deletes or cannot be undone")
  fireEvent.click(remove)
  mockSet.mockRejectedValueOnce(new Error("database closed"))
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("database closed")
  expect(remove).toBeChecked()
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockSet).toHaveBeenLastCalledWith(service, ["createTicket", "deleteTicket"])
})
