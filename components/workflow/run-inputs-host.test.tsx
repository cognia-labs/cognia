/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import messages from "@/i18n/messages/en.json"
import { askRunInputs } from "@/lib/workflow/runs/run-inputs-request"
import { RunInputsHost } from "./run-inputs-host"

const schema = {
  type: "object",
  required: ["query"],
  properties: { query: { type: "string", title: "Query" } },
}

it("shows the form a caller asks for, names the workflow and answers the caller", async () => {
  render(
    <NextIntlClientProvider locale="en" messages={messages as never} timeZone="UTC">
      <RunInputsHost />
    </NextIntlClientProvider>
  )
  expect(screen.queryByRole("dialog")).toBeNull()

  let answer!: ReturnType<typeof askRunInputs>
  act(() => {
    answer = askRunInputs({ name: "Digest", schema, entered: { query: "a" } })
  })
  expect(await screen.findByRole("dialog", { name: "Start inputs for Digest" })).toBeInTheDocument()
  const query = screen.getByRole("textbox", { name: /Query/ })
  expect(query).toHaveValue("a")
  fireEvent.change(query, { target: { value: "b" } })
  fireEvent.click(screen.getByTestId("workflow-run-inputs-submit"))

  await expect(answer).resolves.toEqual({ query: "b" })
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
})
