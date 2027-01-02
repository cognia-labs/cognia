/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import type { NamedOpenApiOperation } from "@/hooks/external-services/use-openapi-operation"

jest.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
}))
let mockOperation: NamedOpenApiOperation | null | undefined
const mockLookUp = jest.fn((..._ids: [string, string]) => mockOperation)
jest.mock("@/hooks/external-services/use-openapi-operation", () => ({
  useOpenApiOperation: (...ids: [string, string]) => mockLookUp(...ids),
}))

import { isOpenApiApprovalTool, OpenApiApprovalPreview } from "./openapi-approval-preview"

const input = { service: "openapi:1", operation: "deletePet", arguments: { id: 7 } }

it("stands for a change through an imported API only", () => {
  expect(isOpenApiApprovalTool("openapi_write")).toBe(true)
  expect(isOpenApiApprovalTool("openapi_read")).toBe(false)
  expect(isOpenApiApprovalTool(undefined)).toBe(false)
})

it("names the API, where the request goes and what it sends", () => {
  mockOperation = {
    api: "Pet shop",
    method: "DELETE",
    address: "https://api.pets.test/pets/{id}",
    summary: "Remove a pet",
    destructive: true,
  }
  render(<OpenApiApprovalPreview input={input} />)
  expect(mockLookUp).toHaveBeenCalledWith("openapi:1", "deletePet")
  expect(screen.getByText("Pet shop")).toBeInTheDocument()
  expect(screen.getByText("Remove a pet")).toBeInTheDocument()
  expect(screen.getByText("DELETE https://api.pets.test/pets/{id}")).toBeInTheDocument()
  expect(
    screen.getByText("Delete something or make a change that cannot be undone")
  ).toBeInTheDocument()
  expect(screen.getByText(/"id": 7/)).toBeInTheDocument()
})

it("shows the ids when this device does not hold the API", () => {
  mockOperation = null
  render(<OpenApiApprovalPreview input={input} />)
  expect(screen.getByText(/openapi:1.*deletePet/)).toBeInTheDocument()
  expect(screen.getByText("Change something through an imported API")).toBeInTheDocument()
})

it("waits for the name without hiding what is sent", () => {
  mockOperation = undefined
  render(<OpenApiApprovalPreview input={{ service: "openapi:1", operation: "addPet" }} />)
  expect(screen.queryByText(/openapi:1/)).not.toBeInTheDocument()
  expect(screen.getByText("{}")).toBeInTheDocument()
})
