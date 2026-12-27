/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import { TooltipProvider } from "@/components/ui/tooltip"
import en from "@/i18n/messages/en.json"
import { getPresetConfig } from "@/lib/ai/agent/external/config/presets"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"

import { RoleModelFields } from "./role-model-fields"

jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

mountWindowedRows()

// Radix Select asks for these, and jsdom has none of them.
beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false
  Element.prototype.setPointerCapture ??= () => undefined
  Element.prototype.releasePointerCapture ??= () => undefined
  Element.prototype.scrollIntoView ??= () => undefined
})
afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

// The closing select used to take the focus back, which closed the picker the
// choice had just opened.
it("keeps the model list open after another model is asked for", async () => {
  useSettingsStore.setState({
    settings: {
      providerSettings: { anthropic: { enabled: true, apiKey: "k" } },
      customProviders: [],
    } as never,
  })
  const user = userEvent.setup()
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TooltipProvider>
        <RoleModelFields
          config={getPresetConfig("claude-code") as never}
          primary={{ providerId: "anthropic", modelId: "claude-sonnet-5" }}
          onChange={onChange}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  const [slot] = screen.getAllByRole("combobox")
  act(() => slot.focus())
  await user.keyboard("{Enter}")
  await user.click(screen.getByRole("option", { name: en.externalAgent.roleModels.modes.model }))
  const search = await screen.findByRole("combobox", {
    name: en.chat.composer.modelPicker.searchPlaceholder,
  })
  // Longer than the select takes to let go of the focus.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(search).toBeInTheDocument()
  expect(search).toHaveFocus()
  await user.click(screen.getAllByRole("option")[0])
  expect(onChange).toHaveBeenCalledTimes(1)
})
