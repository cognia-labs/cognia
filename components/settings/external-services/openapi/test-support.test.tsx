/** @jest-environment jsdom */
import { screen } from "@testing-library/react"

import { compileOpenApiDocument, isCallable } from "@/lib/external-services/openapi/compiler"
import { renderPage, TICKETS_DOCUMENT } from "./test-support"

it("describes an operation of every risk and one nobody can call", () => {
  const { operations } = compileOpenApiDocument(TICKETS_DOCUMENT)
  expect(operations.filter(isCallable).map(({ risk }) => risk)).toEqual([
    "read",
    "write",
    "destructive",
  ])
  expect(operations.filter((operation) => !isCallable(operation))).toHaveLength(1)
})

it("renders inside the page's messages", () => {
  renderPage(<p>inside</p>)
  expect(screen.getByText("inside")).toBeInTheDocument()
})
