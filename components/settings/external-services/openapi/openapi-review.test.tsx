/** @jest-environment jsdom */
import { fireEvent, screen } from "@testing-library/react"

import { inspectOpenApiDocument } from "@/lib/external-services/openapi/importer"
import { startOpenApiReview } from "@/lib/external-services/openapi/review"
import { selectOption } from "@/lib/testing/select-option"
import { OpenApiReview } from "./openapi-review"
import { renderPage, TICKETS_DOCUMENT } from "./test-support"

const onReviewChange = jest.fn()
const onServersChange = jest.fn()
beforeEach(() => jest.clearAllMocks())

async function show(document: object) {
  const inspection = await inspectOpenApiDocument({
    document: JSON.stringify({ ...TICKETS_DOCUMENT, ...document }),
    sourceKind: "file",
  })
  const review = startOpenApiReview(inspection.provider)
  renderPage(
    <OpenApiReview
      inspection={inspection}
      review={review}
      onReviewChange={onReviewChange}
      onServersChange={onServersChange}
    />
  )
  return review
}

it("lets the person choose where requests go", async () => {
  const review = await show({
    servers: [
      { url: "https://api.test", description: "Production" },
      { url: "https://api.test/beta" },
      { url: "https://eu.test" },
    ],
    webhooks: { closed: { post: { operationId: "closed", responses: {} } } },
  })
  expect(screen.getByText("Tickets, version 2.0")).toBeInTheDocument()
  expect(screen.getByLabelText("https://eu.test")).not.toBeChecked()
  fireEvent.click(screen.getByLabelText("https://eu.test"))
  expect(onReviewChange).toHaveBeenCalledWith({
    ...review,
    approvedOrigins: ["https://api.test", "https://eu.test"],
  })
  await selectOption(screen.getByLabelText("Server to use"), "https://api.test/beta")
  expect(onReviewChange).toHaveBeenLastCalledWith({
    ...review,
    serverUrl: "https://api.test/beta",
  })
  expect(screen.getByText(/also describes 1 webhook/)).toBeInTheDocument()
})

it("fills in the variables of a server when the person is done typing", async () => {
  await show({
    servers: [
      {
        url: "https://{tenant}.test/{stage}",
        variables: {
          tenant: { default: "demo", description: "Your tenant" },
          stage: { default: "v1", enum: ["v1", "v2"] },
        },
      },
    ],
  })
  const tenant = screen.getByLabelText("Value for tenant")
  expect(tenant).toHaveValue("demo")
  expect(tenant).toHaveAccessibleDescription("Your tenant")
  fireEvent.change(tenant, { target: { value: "acme" } })
  expect(onServersChange).not.toHaveBeenCalled()
  fireEvent.blur(tenant)
  expect(onServersChange).toHaveBeenCalledWith({
    serverBaseUrl: undefined,
    serverVariables: { tenant: "acme" },
  })
  await selectOption(screen.getByLabelText("Value for stage"), "v2")
  expect(onServersChange).toHaveBeenLastCalledWith({
    serverBaseUrl: undefined,
    serverVariables: { stage: "v2" },
  })
})
