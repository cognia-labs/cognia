/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import { DEFAULT_MEMORY_CONFIG } from "@cognia/plugin-contract/types/memory/memory"
import { LearningPanel } from "./learning-panel"

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: true, durationScale: 1 }),
}))

describe("LearningPanel", () => {
  it("updates the learning policy from the primary switch", () => {
    const update = jest.fn()
    const { rerender } = render(<LearningPanel config={DEFAULT_MEMORY_CONFIG} update={update} />)
    const toggle = screen.getByRole("switch", { name: "Learn from conversations" })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(update).toHaveBeenLastCalledWith({ learnFromChats: true })

    rerender(
      <LearningPanel config={{ ...DEFAULT_MEMORY_CONFIG, learnFromChats: true }} update={update} />
    )
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(update).toHaveBeenLastCalledWith({ learnFromChats: false })
  })

  it("gates dependent controls when learning is disabled", () => {
    render(
      <LearningPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, learnFromChats: false }}
        update={jest.fn()}
      />
    )

    expect(screen.getByTestId("memory-gate-reason")).toHaveTextContent(
      "Turn on learning from conversations"
    )
    expect(
      screen.getByRole("switch", { name: "Extract automatically" }).closest("[inert]")
    ).not.toBeNull()
  })

  it("toggles automatic activation for sensitive topics (G3)", () => {
    const update = jest.fn()
    render(
      <LearningPanel config={{ ...DEFAULT_MEMORY_CONFIG, learnFromChats: true }} update={update} />
    )
    const toggle = screen.getByRole("switch", { name: "Auto-activate sensitive topics" })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(update).toHaveBeenCalledWith({ allowSensitiveTopics: true })
  })
})
