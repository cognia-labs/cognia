/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en.json"
import {
  TeammateTemperatureField,
  type TeammateTemperatureFieldProps,
} from "./teammate-temperature-field"

function renderField(props: Partial<TeammateTemperatureFieldProps> = {}) {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeammateTemperatureField onChange={onChange} reach="always" {...props} />
    </NextIntlClientProvider>
  )
  return onChange
}

describe("TeammateTemperatureField", () => {
  it("shows the provider default while nothing sets a value", () => {
    renderField()
    expect(screen.getByText("Temperature (provider default)")).toBeInTheDocument()
    expect(screen.queryByTestId("teammate-temperature-slider")).not.toBeInTheDocument()
    expect(screen.queryByTestId("teammate-temperature-note")).not.toBeInTheDocument()
  })

  it("starts an override from the inherited value", () => {
    const onChange = renderField({ inherited: 0.3 })
    expect(screen.getByText("Temperature (inherits 0.3)")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("teammate-temperature-override"))
    expect(onChange).toHaveBeenCalledWith(0.3)
  })

  it("starts an override at 1 when nothing is inherited", () => {
    const onChange = renderField()
    fireEvent.click(screen.getByTestId("teammate-temperature-override"))
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it("keeps an explicit 0 as an override and clears it back to inherit", () => {
    const onChange = renderField({ value: 0 })
    expect(screen.getByText("Temperature (0.0)")).toBeInTheDocument()
    expect(screen.getByTestId("teammate-temperature-slider")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("teammate-temperature-override"))
    expect(onChange).toHaveBeenCalledWith(undefined)
  })

  it("is disabled with the reason where no temperature is sent", () => {
    renderField({ value: 0.5, reach: "never" })
    expect(screen.getByTestId("teammate-temperature-override")).toBeDisabled()
    expect(screen.queryByTestId("teammate-temperature-slider")).not.toBeInTheDocument()
    expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent(
      "External agents sample on their own"
    )
  })

  it("is disabled with the reason for a member on a remote worker", () => {
    renderField({ value: 0.5, reach: "remote" })
    expect(screen.getByTestId("teammate-temperature-override")).toBeDisabled()
    expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent(
      "A remote worker samples with its own settings"
    )
  })

  it("explains the text-only and Squad-wide reach", () => {
    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TeammateTemperatureField onChange={jest.fn()} reach="textOnly" />
      </NextIntlClientProvider>
    )
    expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent(
      "Claude Code tool turns take no temperature"
    )
    unmount()
    renderField({ reach: "squad", testIdPrefix: "squad-temp" })
    expect(screen.getByTestId("squad-temp-note")).toHaveTextContent("the lead keeps its own")
  })
})
