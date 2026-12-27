/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import { mountWindowedRows } from "@/lib/testing/windowed-rows"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const save = jest.fn()
let difficultyRouting: Record<string, unknown>
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      settings: {
        difficultyRouting,
        customProviders: [
          {
            id: "gw",
            name: "Gateway",
            baseURL: "https://gw.example/v1",
            apiKey: "k",
            enabled: true,
            models: ["small", "large"],
          },
        ],
      },
      save: (edit: (current: unknown) => unknown) => save(edit({ difficultyRouting })),
    }),
}))

import { DifficultyRoutingSection } from "./difficulty-routing-section"

mountWindowedRows()

beforeEach(() => {
  save.mockClear()
  difficultyRouting = { enabled: true, threshold: 0.5 }
})

const field = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) })

it("stores the picked provider and model as one pair", () => {
  render(<DifficultyRoutingSection />)
  fireEvent.click(field("weakModel"))
  fireEvent.click(screen.getByRole("option", { name: /small/ }))
  expect(save).toHaveBeenCalledWith({
    difficultyRouting: {
      enabled: true,
      threshold: 0.5,
      weakModel: { providerId: "gw", modelId: "small" },
    },
  })
})

it("empties one model without touching the other", () => {
  const strongModel = { providerId: "gw", modelId: "large" }
  difficultyRouting = {
    ...difficultyRouting,
    weakModel: { providerId: "gw", modelId: "small" },
    strongModel,
  }
  render(<DifficultyRoutingSection />)
  fireEvent.click(field("weakModel"))
  fireEvent.click(screen.getByRole("option", { name: "entryPickerNone" }))
  expect(save).toHaveBeenCalledWith({
    difficultyRouting: { enabled: true, threshold: 0.5, weakModel: undefined, strongModel },
  })
})

it("locks the models while the section is off", () => {
  difficultyRouting = { enabled: false, threshold: 0.5 }
  render(<DifficultyRoutingSection />)
  expect(field("strongModel")).toBeDisabled()
  fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
  expect(save).toHaveBeenCalledWith({ difficultyRouting: { enabled: true, threshold: 0.5 } })
})

it("saves only a threshold between 0 and 1, once it is typed", () => {
  render(<DifficultyRoutingSection />)
  fireEvent.change(screen.getByLabelText("threshold"), { target: { value: "3" } })
  expect(save).not.toHaveBeenCalled()
  fireEvent.blur(screen.getByLabelText("threshold"))
  expect(save).toHaveBeenLastCalledWith({ difficultyRouting: { enabled: true, threshold: 1 } })
  fireEvent.change(screen.getByLabelText("threshold"), { target: { value: "0.8" } })
  fireEvent.blur(screen.getByLabelText("threshold"))
  expect(save).toHaveBeenLastCalledWith({ difficultyRouting: { enabled: true, threshold: 0.8 } })
})
