/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import { AppearanceToggleRow } from "./appearance-toggle-row"

describe("AppearanceToggleRow", () => {
  it("renders label, hint, and notifies on toggle", () => {
    const onChange = jest.fn()
    render(
      <AppearanceToggleRow
        label="Enable rotation"
        hint="Cycle wallpapers daily"
        checked={false}
        onChange={onChange}
        testId="rotation-switch"
      />
    )
    expect(screen.getByText("Enable rotation")).toBeInTheDocument()
    expect(screen.getByText("Cycle wallpapers daily")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("rotation-switch"))
    expect(onChange).toHaveBeenCalledWith(true)
  })
})
