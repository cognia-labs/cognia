/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import { ShareGuestShell } from "./share-guest-shell"

describe("ShareGuestShell", () => {
  it("wraps the page", () => {
    render(
      <ShareGuestShell>
        <p data-testid="page">page</p>
      </ShareGuestShell>
    )
    expect(screen.getByTestId("share-guest-shell")).toContainElement(screen.getByTestId("page"))
  })

  // The payload renderers use tooltips, and Radix refuses to mount a tooltip
  // without its provider. The full runtime supplies one; the guest shell has
  // to supply its own.
  it("provides the tooltip context the payload renderers need", () => {
    expect(() =>
      render(
        <ShareGuestShell>
          <Tooltip>
            <TooltipTrigger>trigger</TooltipTrigger>
            <TooltipContent>tip</TooltipContent>
          </Tooltip>
        </ShareGuestShell>
      )
    ).not.toThrow()
    expect(screen.getByText("trigger")).toBeInTheDocument()
  })

  // Copy feedback and similar notices from the payload renderers are toasts.
  // The full runtime mounts its Toaster below the gate, out of this shell's
  // reach, so without its own a guest's toasts would go nowhere. (Sonner is
  // stubbed in Jest; the stub is the mounted Toaster.)
  it("mounts a toaster for the page's notices", () => {
    render(
      <ShareGuestShell>
        <p>page</p>
      </ShareGuestShell>
    )
    expect(screen.getByTestId("toaster")).toBeInTheDocument()
  })
})
