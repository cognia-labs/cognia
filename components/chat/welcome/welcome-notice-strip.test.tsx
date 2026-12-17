/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { KeyRoundIcon } from "lucide-react"

import type { WelcomeNotice } from "@/lib/chat/welcome-notice"

import { WelcomeNoticeStrip, WelcomeNoticeStripSlot } from "./welcome-notice-strip"

const base: WelcomeNotice = {
  icon: KeyRoundIcon,
  title: "No model connected yet",
  description: "Write your message now; it sends once a model is connected.",
  blocksSend: true,
}

describe("WelcomeNoticeStrip", () => {
  it("names the problem and what still works, as a status line", () => {
    render(<WelcomeNoticeStrip notice={base} />)
    const strip = screen.getByRole("status")
    expect(strip).toHaveAttribute("data-welcome-notice-fused")
    expect(strip).toHaveTextContent("No model connected yet")
    expect(strip).toHaveTextContent("it sends once a model is connected")
    expect(screen.queryByTestId("welcome-notice-action")).toBeNull()
  })

  it("draws only the title when there is no description", () => {
    render(<WelcomeNoticeStrip notice={{ ...base, description: undefined }} />)
    expect(screen.getByRole("status")).toHaveTextContent(/^No model connected yet$/)
  })

  it("carries the notice's action", async () => {
    const onSelect = jest.fn()
    render(
      <WelcomeNoticeStrip
        notice={{ ...base, action: { kind: "run", label: "Connect model", onSelect } }}
      />
    )
    await userEvent.setup().click(screen.getByTestId("welcome-notice-action"))
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("welcome-notice-action")).toHaveTextContent("Connect model")
  })

  it("ships the rules that fuse it onto the composer's top edge", () => {
    const { container } = render(<WelcomeNoticeStrip notice={base} />)
    const css = container.querySelector("style")?.textContent ?? ""
    // Scoped to the hero slot, as the context bar's own repairs are.
    expect(css).toContain(
      "[data-ctxbar-scope]:has([data-welcome-notice-fused]) [data-ctxbar-fused]"
    )
    expect(css).toContain(":not(:has([data-ctxbar-fused])) [data-composer-skin]")
    // A docked composer's scrim padding would open a gap under the strip.
    expect(css).toContain(
      "[data-ctxbar-scope]:has([data-welcome-notice-fused]) .composer-scrim{padding-top:0}"
    )
  })
})

describe("WelcomeNoticeStripSlot", () => {
  it("draws nothing without a notice", () => {
    render(<WelcomeNoticeStripSlot notice={null} />)
    expect(screen.queryByTestId("welcome-notice-strip-slot")).toBeNull()
  })

  it("draws a notice already there on mount at rest, unclipped so its halo shows", () => {
    render(<WelcomeNoticeStripSlot notice={base} className="px-5" />)
    const slot = screen.getByTestId("welcome-notice-strip-slot")
    expect(slot).toHaveClass("px-5", "overflow-visible")
    expect(slot).not.toHaveClass("overflow-hidden")
    expect(screen.getByTestId("welcome-notice-strip")).toHaveTextContent("No model connected yet")
  })

  it("opens for a notice that arrives and takes the strip away when it clears", async () => {
    const { rerender } = render(<WelcomeNoticeStripSlot notice={null} />)
    rerender(<WelcomeNoticeStripSlot notice={base} />)
    expect(screen.getByTestId("welcome-notice-strip")).toBeInTheDocument()
    rerender(<WelcomeNoticeStripSlot notice={null} />)
    await waitFor(() => expect(screen.queryByTestId("welcome-notice-strip")).toBeNull())
  })
})
