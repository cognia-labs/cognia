/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const saveMock = jest.fn()
let settingsState: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      settings: settingsState,
      save: (edit: unknown) => saveMock(typeof edit === "function" ? edit(settingsState) : edit),
    }),
}))

import { SemanticRoutingSection } from "./semantic-routing-section"

beforeEach(() => {
  saveMock.mockClear()
  settingsState = {}
})

describe("SemanticRoutingSection", () => {
  it("renders defaults and toggles enabled via save patch", () => {
    render(<SemanticRoutingSection />)
    const toggle = screen.getByRole("switch")
    expect(toggle).toHaveAttribute("aria-checked", "false")
    fireEvent.click(toggle)
    expect(saveMock).toHaveBeenCalledWith({
      semanticToolRouting: expect.objectContaining({ enabled: true, topK: 12 }),
    })
  })

  it("persists numeric knobs and pinned tools", () => {
    settingsState = {
      semanticToolRouting: {
        enabled: true,
        activationToolCount: 24,
        topK: 12,
        threshold: 0.35,
        pinnedTools: [],
      },
    }
    render(<SemanticRoutingSection />)
    fireEvent.change(screen.getByLabelText("topK"), { target: { value: "5" } })
    fireEvent.blur(screen.getByLabelText("topK"))
    expect(saveMock).toHaveBeenCalledWith({
      semanticToolRouting: expect.objectContaining({ topK: 5 }),
    })
    fireEvent.change(screen.getByLabelText("pinnedTools"), {
      target: { value: "alpha, beta , ，gamma" },
    })
    fireEvent.blur(screen.getByLabelText("pinnedTools"))
    expect(saveMock).toHaveBeenCalledWith({
      semanticToolRouting: expect.objectContaining({ pinnedTools: ["alpha", "beta", "gamma"] }),
    })
    // A threshold outside the range is stored as the nearest one inside it.
    fireEvent.change(screen.getByLabelText("threshold"), { target: { value: "7" } })
    fireEvent.blur(screen.getByLabelText("threshold"))
    expect(saveMock).toHaveBeenLastCalledWith({
      semanticToolRouting: expect.objectContaining({ threshold: 1 }),
    })
  })
})
