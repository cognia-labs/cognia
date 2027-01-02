/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockChange = jest.fn()
const mockStored = jest.fn()
jest.mock("@/lib/external-services/openapi/services", () => ({
  ...jest.requireActual<object>("@/lib/external-services/openapi/services"),
  changeOpenApiCredentials: (...args: unknown[]) => mockChange(...args),
  listOpenApiSignIns: (...args: unknown[]) => mockStored(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import { OpenApiCredentialError } from "@/lib/external-services/openapi/credentials"
import type { OpenApiService } from "@/lib/external-services/openapi/services"
import { OpenApiSignInDialog } from "./openapi-sign-in-dialog"
import { renderPage, TICKETS_DOCUMENT } from "./test-support"

const service = {
  row: { id: "import-1", label: "Tickets" },
  provider: compileOpenApiDocument(TICKETS_DOCUMENT),
} as OpenApiService
const onClose = jest.fn()
beforeEach(() => jest.clearAllMocks())

it("keeps what was typed when the secret store refuses it", async () => {
  mockStored.mockResolvedValue({})
  mockChange.mockRejectedValueOnce(new OpenApiCredentialError("not-stored", "x"))
  renderPage(<OpenApiSignInDialog service={service} onClose={onClose} />)
  const token = screen.getByLabelText("Access token")
  await waitFor(() => expect(token).toBeEnabled())
  expect(screen.queryByRole("button", { name: "Remove sign-in" })).not.toBeInTheDocument()
  fireEvent.change(token, { target: { value: "tok" } })
  fireEvent.submit(token.closest("form")!)
  expect(await screen.findByRole("alert")).toHaveTextContent("did not keep the sign-in")
  expect(onClose).not.toHaveBeenCalled()
  expect(token).toHaveValue("tok")
  fireEvent.submit(token.closest("form")!)
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockChange).toHaveBeenLastCalledWith(service, { token: { secret: "tok" } })
})

it("removes every stored secret", async () => {
  mockStored.mockResolvedValue({ token: {}, login: { username: "jane" } })
  renderPage(<OpenApiSignInDialog service={service} onClose={onClose} />)
  fireEvent.click(await screen.findByRole("button", { name: "Remove sign-in" }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockChange).toHaveBeenCalledWith(service, { token: null, login: null })
})

it("does not let anyone type over secrets it could not read", async () => {
  mockStored.mockRejectedValue(new Error("keyring is locked"))
  renderPage(<OpenApiSignInDialog service={service} onClose={onClose} />)
  expect(await screen.findByRole("alert")).toHaveTextContent("keyring is locked")
  expect(screen.getByLabelText("Access token")).toBeDisabled()
})
