import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en.json"
import { seatEndAt, SeatTermSelect } from "./seat-term-select"

it("counts a term from now, and gives a lasting seat no end", () => {
  expect(seatEndAt("30", 1_000)).toBe(1_000 + 30 * 86_400_000)
  expect(seatEndAt("none", 1_000)).toBeNull()
})

it("offers every term and reports the choice", async () => {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SeatTermSelect value="none" onChange={onChange} aria-label="Term" />
    </NextIntlClientProvider>
  )
  await userEvent.click(screen.getByRole("combobox", { name: "Term" }))
  expect(screen.getAllByRole("option")).toHaveLength(5)
  await userEvent.click(screen.getByRole("option", { name: "90 days from now" }))
  expect(onChange).toHaveBeenCalledWith("90")
})
