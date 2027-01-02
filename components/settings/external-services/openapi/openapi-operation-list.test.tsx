/** @jest-environment jsdom */
import { useState } from "react"
import { fireEvent, screen, within } from "@testing-library/react"

import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import { startOpenApiReview, type OpenApiReview } from "@/lib/external-services/openapi/review"
import { selectOption } from "@/lib/testing/select-option"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { OpenApiOperationList, type OperationNews } from "./openapi-operation-list"
import { renderPage, TICKETS_DOCUMENT } from "./test-support"

mountWindowedRows()

const provider = compileOpenApiDocument(TICKETS_DOCUMENT)
const onReview = jest.fn<void, [OpenApiReview]>()
/** The review as the last change left it. */
const operations = () => onReview.mock.lastCall![0].operations

function Harness({ news }: { news: ReadonlyMap<string, OperationNews> }) {
  const [value, setValue] = useState(() => startOpenApiReview(provider))
  return (
    <OpenApiOperationList
      operations={provider.operations}
      news={news}
      review={value}
      onChange={(next) => {
        onReview(next)
        setValue(next)
      }}
    />
  )
}

const show = (news: [string, OperationNews][] = []) => renderPage(<Harness news={new Map(news)} />)
const paths = () =>
  within(screen.getByTestId("openapi-operations"))
    .queryAllByRole("checkbox")
    .map((box) => box.closest("li")!.querySelector(".font-mono")!.textContent)

it("lists every operation and explains the one nobody can call", () => {
  show()
  expect(paths()).toEqual(["GET /tickets", "POST /tickets", "DELETE /tickets/{id}", "GET /admin"])
  const admin = screen.getByRole("checkbox", { name: /admin/ })
  expect(admin).toBeDisabled()
  expect(admin).not.toBeChecked()
  expect(screen.getByText(/sso \(oauth2\)/)).toBeInTheDocument()
  expect(screen.queryByLabelText("Risk of admin")).not.toBeInTheDocument()
})

it("puts what an update brought first", () => {
  show([["deleteTicket", "changed"]])
  expect(paths()[0]).toBe("DELETE /tickets/{id}")
  expect(screen.getByText("Changed")).toBeInTheDocument()
})

it("finds operations by words and by risk, and includes or leaves out what is shown", async () => {
  show()
  fireEvent.change(screen.getByLabelText("Search operations"), { target: { value: "ticket get" } })
  expect(paths()).toEqual(["GET /tickets"])
  expect(screen.getByRole("status")).toHaveTextContent("1 of 4 shown")
  fireEvent.click(screen.getByRole("button", { name: "Leave out shown" }))
  expect(operations().listTickets).toEqual({ risk: "read", disabled: true })
  expect(operations().createTicket).toEqual({ risk: "write" })

  fireEvent.change(screen.getByLabelText("Search operations"), { target: { value: "" } })
  const filter = screen.getByLabelText("Operations to show")
  await selectOption(filter, "left-out")
  expect(paths()).toEqual(["GET /tickets"])
  await selectOption(filter, "unavailable")
  expect(paths()).toEqual(["GET /admin"])
  await selectOption(filter, "destructive")
  expect(paths()).toEqual(["DELETE /tickets/{id}"])
  await selectOption(filter, "all")
  fireEvent.click(screen.getByRole("button", { name: "Include shown" }))
  expect(Object.values(operations()).some(({ disabled }) => disabled)).toBe(false)

  fireEvent.change(screen.getByLabelText("Search operations"), { target: { value: "nothing" } })
  expect(screen.getByText("No operation matches.")).toBeInTheDocument()
})

it("lets the person correct a risk", async () => {
  show()
  await selectOption(screen.getByLabelText("Risk of Open a ticket"), "read")
  expect(operations().createTicket).toEqual({ risk: "read" })
  fireEvent.click(screen.getByRole("checkbox", { name: /List tickets/ }))
  expect(operations().listTickets).toEqual({ risk: "read", disabled: true })
})
