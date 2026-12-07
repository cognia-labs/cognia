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
