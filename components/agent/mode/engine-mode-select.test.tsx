import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import agentRuntimeMessages from "@/i18n/messages/en/agentRuntime.json"
import { EngineModeSelect } from "./engine-mode-select"

function renderSelect(props: Partial<Parameters<typeof EngineModeSelect>[0]> = {}) {
  const onValueChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={{ agentRuntime: agentRuntimeMessages }}>
      <EngineModeSelect value="enhanced" onValueChange={onValueChange} {...props} />
    </NextIntlClientProvider>
  )
  return { onValueChange }
}

describe("EngineModeSelect", () => {
  it("names the current mode and offers both", async () => {
    const user = userEvent.setup()
    renderSelect({ describedBy: "why" })
    const trigger = screen.getByRole("combobox", { name: "Mode" })
    expect(trigger).toHaveTextContent("Enhanced")
    expect(trigger).toHaveAttribute("aria-describedby", "why")
    await user.click(trigger)
    expect(screen.getByRole("option", { name: "Enhanced" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Pure" })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "Minimal" })).not.toBeInTheDocument()
  })

  it("never shows a stale AI SDK mode in an official engine picker", () => {
    renderSelect({ value: "minimal" })
    expect(screen.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Enhanced")
  })

  it("shows only Standard and Minimal on the AI SDK lane", async () => {
    const user = userEvent.setup()
    const { onValueChange } = renderSelect({ lane: "ai-sdk" })
    const trigger = screen.getByRole("combobox", { name: "Mode" })
    expect(trigger).toHaveTextContent("Standard")
    await user.click(trigger)
    expect(screen.queryByRole("option", { name: "Pure" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "Minimal" }))
    expect(onValueChange).toHaveBeenCalledWith("minimal")
  })

  it("explains why a disabled mode cannot be selected", async () => {
    const user = userEvent.setup()
    const { onValueChange } = renderSelect({ lane: "ai-sdk", minimalUnavailable: "requiresHost" })
    await user.click(screen.getByRole("combobox", { name: "Mode" }))
    const option = screen.getByRole("option", { name: /Minimal.*desktop/i })
    expect(option).toHaveAttribute("aria-disabled", "true")
    await user.click(option)
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it("reports a different pick and ignores the current one", async () => {
    const user = userEvent.setup()
    const { onValueChange } = renderSelect()
    await user.click(screen.getByTestId("engine-mode-select"))
    await user.click(screen.getByRole("option", { name: "Pure" }))
    expect(onValueChange).toHaveBeenCalledWith("pure")
    await user.click(screen.getByTestId("engine-mode-select"))
    await user.click(screen.getByRole("option", { name: "Enhanced" }))
    expect(onValueChange).toHaveBeenCalledTimes(1)
  })

  it("can be disabled", () => {
    renderSelect({ disabled: true })
    expect(screen.getByTestId("engine-mode-select")).toBeDisabled()
  })
})
