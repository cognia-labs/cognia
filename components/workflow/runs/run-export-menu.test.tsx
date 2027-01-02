/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { RunExportMenu } from "./run-export-menu"

const onExport = jest.fn()
beforeEach(() => onExport.mockClear())

function renderMenu(props: Partial<React.ComponentProps<typeof RunExportMenu>> = {}) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RunExportMenu runCount={3} onExport={onExport} testId="export" {...props} />
    </NextIntlClientProvider>
  )
  return userEvent.setup({ pointerEventsCheck: 0 })
}

it("writes a summary at once, and the full content only after saying what it holds (WF64)", async () => {
  const user = renderMenu({ eventCount: 12 })
  await user.click(screen.getByTestId("export"))
  expect(screen.queryByText("Summary (CSV)")).toBeNull()
  await user.click(await screen.findByText("Summary (JSON)"))
  expect(onExport.mock.calls).toEqual([["summary"]])

  await user.click(screen.getByTestId("export"))
  await user.click(await screen.findByText("Full content (JSON)…"))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("Export the full content of 3 runs?")
  expect(dialog).toHaveTextContent("trigger data and inputs")
  expect(dialog).toHaveTextContent("12 log entries")
  expect(onExport).toHaveBeenCalledTimes(1)
  await user.click(screen.getByTestId("export-confirm-full"))
  expect(onExport.mock.calls).toEqual([["summary"], ["full"]])
})

it("writes nothing when the full content is declined", async () => {
  const user = renderMenu({ csv: true })
  await user.click(screen.getByTestId("export"))
  await user.click(await screen.findByText("Summary (CSV)"))
  await user.click(screen.getByTestId("export"))
  await user.click(await screen.findByText("Full content (JSON)…"))
  expect(await screen.findByRole("alertdialog")).not.toHaveTextContent("log entr")
  await user.click(screen.getByText("Cancel"))
  expect(onExport.mock.calls).toEqual([["summary-csv"]])
})

it("offers nothing before it is known which runs there are", () => {
  renderMenu({ runCount: undefined })
  expect(screen.getByTestId("export")).toBeDisabled()
})
