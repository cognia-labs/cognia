/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { InterruptReason } from "@/lib/skills/recording/types"

import { RecorderInterruptBanner } from "./recorder-interrupt-banner"

const REASONS: InterruptReason[] = [
  "killSwitch",
  "limitReached",
  "scopeLost",
  "permissionLost",
  "userInterrupt",
  "appShutdown",
  "nativeFailure",
]

function renderBanner(reason: InterruptReason, stepCount = 3) {
  const handlers = { onReview: jest.fn(), onStartOver: jest.fn(), onDiscard: jest.fn() }
  const view = render(
    <RecorderInterruptBanner reason={reason} stepCount={stepCount} {...handlers} />
  )
  return { ...handlers, ...view }
}

describe("RecorderInterruptBanner", () => {
  it.each(REASONS)("says why it stopped, and offers what was captured: %s", async (reason) => {
    // Whatever the reason was. Reviewing is not recording, so a kill switch or a
    // lost permission is nothing it could go against.
    const { onReview } = renderBanner(reason)
    expect(screen.getByText(`reason.${reason}`)).toBeInTheDocument()
    expect(screen.getByText("recoverable")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "review" }))
    expect(onReview).toHaveBeenCalledTimes(1)
  })

  it("offers to delete it instead", async () => {
    const { onDiscard, onReview } = renderBanner("nativeFailure")
    await userEvent.click(screen.getByRole("button", { name: "discard" }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(onReview).not.toHaveBeenCalled()
  })

  it("does not offer a review of nothing", async () => {
    const { onStartOver } = renderBanner("scopeLost", 0)
    expect(screen.getByText("nothingCaptured")).toBeInTheDocument()
    expect(screen.queryByText("recoverable")).not.toBeInTheDocument()
    expect(screen.getAllByRole("button")).toHaveLength(1)
    await userEvent.click(screen.getByRole("button", { name: "startOver" }))
    expect(onStartOver).toHaveBeenCalledTimes(1)
  })
})
