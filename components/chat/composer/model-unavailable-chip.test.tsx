/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { KeyRoundIcon } from "lucide-react"

import type { WelcomeNotice } from "@/lib/chat/welcome-notice"

import { ModelUnavailableChip } from "./model-unavailable-chip"

const onKey = jest.fn()

const notice: WelcomeNotice = {
  title: "No model connected yet",
  blocksSend: true,
  model: { chipLabel: "No model connected" },
  action: {
    kind: "choices",
    label: "Connect model",
    heading: "Choose how to connect",
    choices: [
      {
        id: "key",
        icon: KeyRoundIcon,
        title: "API key",
        description: "Any provider",
        onSelect: onKey,
      },
    ],
  },
}

beforeEach(() => onKey.mockClear())

describe("ModelUnavailableChip", () => {
  it("says no model is connected instead of naming one", () => {
    render(<ModelUnavailableChip notice={notice} />)
    const chip = screen.getByTestId("composer-model-unavailable")
    expect(chip).toHaveTextContent("No model connected")
    expect(chip).toHaveAccessibleName("No model connected — Connect model")
  })

  it("opens the notice's ways to connect, not a model list", async () => {
    const user = userEvent.setup()
    render(<ModelUnavailableChip notice={notice} />)
    await user.click(screen.getByTestId("composer-model-unavailable"))
    expect(await screen.findByTestId("welcome-notice-choices")).toHaveTextContent(
      "Choose how to connect"
    )
    await user.click(screen.getByTestId("welcome-notice-choice-key"))
    expect(onKey).toHaveBeenCalledTimes(1)
  })

  it("falls back to the notice's title and stays a plain chip without an action", async () => {
    render(<ModelUnavailableChip notice={{ ...notice, model: undefined, action: undefined }} />)
    const chip = screen.getByTestId("composer-model-unavailable")
    expect(chip).toHaveTextContent("No model connected yet")
    expect(chip).toHaveAccessibleName("No model connected yet")
    await userEvent.setup().click(chip)
    expect(screen.queryByTestId("welcome-notice-choices")).toBeNull()
  })
})
