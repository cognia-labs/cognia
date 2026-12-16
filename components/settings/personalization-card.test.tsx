/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AppSettings } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}))

const save = jest.fn()
const storeState: { settings: Partial<AppSettings> } = { settings: {} }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: jest.fn((selector: (s: unknown) => unknown) =>
    selector({ settings: storeState.settings, save })
  ),
}))

import { PersonalizationCard } from "./personalization-card"

beforeEach(() => {
  save.mockReset()
  storeState.settings = {}
})

describe("PersonalizationCard", () => {
  it("renders the name field + style toggle", () => {
    render(<PersonalizationCard />)
    expect(screen.getByText("personalization.nameLabel")).toBeInTheDocument()
    expect(screen.getByText("personalization.styleLabel")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "personalization.styleRich" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "personalization.styleMinimal" })).toBeInTheDocument()
  })

  it("commits the name on blur", async () => {
    const user = userEvent.setup()
    render(<PersonalizationCard />)
    const input = screen.getByPlaceholderText("personalization.namePlaceholder")
    await user.type(input, "Max")
    fireEvent.blur(input)
    expect(save).toHaveBeenCalledWith({ userName: "Max" })
  })

  it("does not write when the name is unchanged", () => {
    storeState.settings = { userName: "Max" }
    render(<PersonalizationCard />)
    fireEvent.blur(screen.getByPlaceholderText("personalization.namePlaceholder"))
    expect(save).not.toHaveBeenCalled()
  })

  it("commits welcome hints on blur, one per line, trimmed + deduped", async () => {
    const user = userEvent.setup()
    render(<PersonalizationCard />)
    const input = screen.getByPlaceholderText("personalization.hintsPlaceholder")
    await user.type(input, "Summarize this week\n\n  Summarize this week  \nDraft a post")
    fireEvent.blur(input)
    expect(save).toHaveBeenCalledWith({
      welcomeHints: ["Summarize this week", "Draft a post"],
    })
  })

  it("clears welcome hints to undefined when the box is emptied", () => {
    storeState.settings = { welcomeHints: ["Summarize this week"] }
    render(<PersonalizationCard />)
    const input = screen.getByPlaceholderText("personalization.hintsPlaceholder")
    fireEvent.change(input, { target: { value: "  \n" } })
    fireEvent.blur(input)
    expect(save).toHaveBeenCalledWith({ welcomeHints: undefined })
  })

  it("does not write when the hints are unchanged", () => {
    storeState.settings = { welcomeHints: ["A", "B"] }
    render(<PersonalizationCard />)
    fireEvent.blur(screen.getByPlaceholderText("personalization.hintsPlaceholder"))
    expect(save).not.toHaveBeenCalled()
  })

  it("starts on minimal, listed first, and switches the welcome style on click", async () => {
    const user = userEvent.setup()
    render(<PersonalizationCard />)
    const minimal = screen.getByRole("button", { name: "personalization.styleMinimal" })
    const rich = screen.getByRole("button", { name: "personalization.styleRich" })
    // ADR-0270 §6: minimal is the default, and reads first like the welcome's switch.
    expect(minimal).toHaveAttribute("aria-pressed", "true")
    expect(minimal.compareDocumentPosition(rich) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await user.click(minimal)
    expect(save).not.toHaveBeenCalled()
    await user.click(rich)
    expect(save).toHaveBeenCalledWith({ welcomeStyle: "rich" })
  })

  it("shows the restore button only when sections are hidden and clears them", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<PersonalizationCard />)
    expect(
      screen.queryByRole("button", { name: "personalization.restoreSections" })
    ).not.toBeInTheDocument()

    storeState.settings = { welcomeHidden: { tryPrompt: true } }
    rerender(<PersonalizationCard />)
    await user.click(screen.getByRole("button", { name: "personalization.restoreSections" }))
    // The starters are the one section the welcome's ✕ can hide; the Glance
    // overview has no ✕ (Minimal is how to hide it).
    expect(save).toHaveBeenCalledWith({ welcomeHidden: {} })
  })

  it("keeps the restore button hidden when nothing was dismissed", () => {
    storeState.settings = { welcomeHidden: { tryPrompt: false } }
    render(<PersonalizationCard />)
    expect(
      screen.queryByRole("button", { name: "personalization.restoreSections" })
    ).not.toBeInTheDocument()
  })

  it("leaves the Glance overview's layout alone", async () => {
    const user = userEvent.setup()
    storeState.settings = {
      welcomeHidden: { tryPrompt: true },
      welcomeGlanceLayout: {
        version: 1,
        preset: "minimal",
        entries: [],
        scope: "all",
        options: { usage: { scope: "cognia", showSpend: false }, activity: { range: "3m" } },
      },
    }
    render(<PersonalizationCard />)
    await user.click(screen.getByRole("button", { name: "personalization.restoreSections" }))
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).not.toHaveProperty("welcomeGlanceLayout")
  })
})
