/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import { TooltipProvider } from "@/components/ui/tooltip"
import enMessages from "@/i18n/messages/en.json"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"

import type { ManagedModel } from "./managed-models"
import { ProviderModelField } from "./provider-model-field"

jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

mountWindowedRows()

const managed = (id: string, over: Partial<ManagedModel> = {}): ManagedModel => ({
  id,
  name: id.toUpperCase(),
  origin: "listed",
  usable: true,
  metadata: {},
  ...over,
})

function show(model: string, models: ManagedModel[]) {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ProviderModelField
          providerId="gw"
          providerName="Gateway"
          models={models}
          model={model}
          label="Model"
          emptyLabel="Choose one"
          onChange={onChange}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: /^Model/ }))
  return onChange
}
const names = () => screen.getAllByRole("option").map((row) => row.textContent)

afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

it("offers this provider's models, found by typing, and none of another provider", () => {
  useSettingsStore.setState({
    settings: { customProviders: [{ id: "other", enabled: true, models: ["elsewhere"] }] } as never,
  })
  const onChange = show("a", [managed("a"), managed("embed", { usable: false }), managed("b")])
  expect(names()).toHaveLength(3)
  expect(screen.queryByText("elsewhere")).toBeNull()
  const search = screen.getByRole("combobox")
  fireEvent.change(search, { target: { value: "emb" } })
  fireEvent.keyDown(search, { key: "Enter" })
  expect(onChange).toHaveBeenCalledWith("embed")
})

it("leaves out what only the public catalog names, and keeps a saved model the provider dropped", () => {
  show("gone", [
    managed("a"),
    managed("public", { origin: "public" }),
    managed("gone", { origin: "unlisted" }),
  ])
  expect(names()).toHaveLength(2)
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("GONE")
  expect(screen.queryByTestId("model-field-note")).toBeNull()
})
