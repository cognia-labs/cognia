/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import { TooltipProvider } from "@/components/ui/tooltip"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import enMessages from "@/i18n/messages/en.json"
import { useSettingsStore } from "@/stores/settings"
import { ProviderModelSwitcher } from "./provider-model-switcher"

const mockUpsert = jest.fn()
jest.mock("@/lib/connectors/inbox-writes", () => ({
  mutateConversationOverride: (input: unknown) => mockUpsert(input),
}))
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

const strings = enMessages.inbox.providerModelSwitcher

mountWindowedRows()

beforeEach(() => {
  mockUpsert.mockReset().mockResolvedValue(undefined)
  useSettingsStore.setState({
    settings: {
      customProviders: [
        {
          id: "keyed",
          name: "Keyed",
          baseURL: "https://a.example",
          apiKey: "k",
          enabled: true,
          models: ["alpha"],
        },
        {
          id: "bare",
          name: "Bare",
          baseURL: "https://b.example",
          apiKey: "",
          enabled: true,
          models: ["beta"],
        },
        {
          id: "off",
          name: "Off",
          baseURL: "https://c.example",
          apiKey: "k",
          enabled: false,
          models: ["gamma"],
        },
      ],
    } as never,
  })
})
afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

function open(override: { providerOverride?: string; modelOverride?: string } = {}) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ProviderModelSwitcher conversationKey="telegram:tg:1" sessionId="s1" {...override} />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByTestId("provider-model-switcher-trigger"))
}
const written = (input: object) =>
  waitFor(() =>
    expect(mockUpsert).toHaveBeenCalledWith({
      kind: "upsert",
      input: { conversationKey: "telegram:tg:1", sessionId: "s1", ...input },
    })
  )

it("reads Default while nothing is overridden, with nothing to clear", () => {
  open()
  expect(screen.getByTestId("provider-model-switcher-trigger")).toHaveTextContent(strings.default)
  expect(screen.queryByRole("option", { name: strings.clearOverride })).toBeNull()
})

it("writes the picked model with its provider", async () => {
  open()
  fireEvent.click(screen.getByText("alpha"))
  await written({ providerOverride: "keyed", modelOverride: "alpha" })
})

it("offers no model of a switched-off provider and does not take one without a key", () => {
  open()
  expect(screen.queryByText("gamma")).toBeNull()
  fireEvent.click(screen.getByText("beta"))
  expect(mockUpsert).not.toHaveBeenCalled()
})

it("clears both halves of the override", async () => {
  open({ providerOverride: "keyed", modelOverride: "alpha" })
  fireEvent.click(screen.getByRole("option", { name: strings.clearOverride }))
  await written({ providerOverride: undefined, modelOverride: undefined })
})
