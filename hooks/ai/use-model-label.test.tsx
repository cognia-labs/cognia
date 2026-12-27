/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { useSettingsStore } from "@/stores/settings"
import { useModelLabel } from "./use-model-label"

const label = (choice: { model?: string; providerId?: string; name?: string }) =>
  renderHook(() => useModelLabel(), {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {children}
      </NextIntlClientProvider>
    ),
  }).result.current(choice)

beforeEach(() =>
  useSettingsStore.setState({
    settings: {
      customProviders: [
        {
          id: "gw",
          name: "Gateway",
          models: ["m"],
          customModelMetadata: { m: { name: "Model M" } },
        },
      ],
    } as never,
  })
)
afterEach(() => useSettingsStore.setState({ settings: undefined as never }))

it.each([
  [{ model: "m", providerId: "gw" }, "Model M · Gateway"],
  [{ model: "gone", providerId: "gw" }, "gone · Gateway"],
  [{ providerId: "anthropic" }, "Default model of Anthropic"],
  [{ model: "own", providerId: "gw", name: "Own name" }, "Own name · Gateway"],
  [{ model: "fast" }, "fast"],
  [{}, undefined],
])("reads %j as %s", (choice, expected) => {
  expect(label(choice)).toBe(expected)
})
