/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import type { ItemContactGuard } from "@cognia/plugin-contract/types/placement/item-owner"
import { ContactGuardSelect } from "./contact-guard-select"

jest.mock("@/components/ui/native-select", () => ({
  NativeSelect: ({ wrapperClassName: _w, size: _s, ...props }: Record<string, unknown>) => (
    <select {...props} />
  ),
  NativeSelectOption: (props: Record<string, unknown>) => <option {...props} />,
}))

const HOUR = 3_600_000
function setup(guard?: ItemContactGuard) {
  const onChange = jest.fn()
  render(
    <ContactGuardSelect
      label="Digest"
      host="Mac mini"
      guard={guard}
      disabled={false}
      onChange={onChange}
    />
  )
  return { onChange, select: screen.getByRole("combobox") as HTMLSelectElement }
}

it("is off by default and offers the windows in hours", () => {
  const { onChange, select } = setup()
  expect(select.value).toBe("off")
  expect(screen.getByRole("option", { name: "Pause after 6 hours" })).toBeInTheDocument()
  expect(screen.queryByText(/starts again by itself/)).toBeNull()
  fireEvent.change(select, { target: { value: String(6 * HOUR) } })
  expect(onChange).toHaveBeenCalledWith(6 * HOUR)
})

it("shows the window held and turns it off with null", () => {
  const { onChange, select } = setup({ windowMs: HOUR, sentAt: 1, state: "active" })
  expect(select.value).toBe(String(HOUR))
  expect(screen.getByText(/offline counts as out of contact/)).toBeInTheDocument()
  expect(screen.queryByText(/Waiting for Mac mini/)).toBeNull()
  fireEvent.change(select, { target: { value: "off" } })
  expect(onChange).toHaveBeenCalledWith(null)
})

it.each(["pending", "clearing"] as const)("says a %s change is unconfirmed", (state) => {
  setup({ windowMs: HOUR, sentAt: 1, state })
  expect(screen.getByText("Waiting for Mac mini to confirm.")).toBeInTheDocument()
})
