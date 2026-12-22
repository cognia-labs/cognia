/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import { TerminalSessionShareControls } from "./terminal-session-share-controls"

function setup(mode?: "view" | "control") {
  const onShare = jest.fn()
  const onStop = jest.fn()
  render(
    <TerminalSessionShareControls
      deviceId="d"
      label="Phone"
      share={
        mode && { deviceId: "d", sessionId: "s", mode, createdAt: 1, expiresAt: 1_800_000_000 }
      }
      disabled={false}
      onShare={onShare}
      onStop={onStop}
    />
  )
  return { onShare, onStop }
}

describe("<TerminalSessionShareControls />", () => {
  it("starts unshared and asks for the mode picked", () => {
    const { onShare, onStop } = setup()
    expect(screen.getByRole("radio", { name: "Not shared" })).toBeChecked()
    expect(screen.getByText("Cannot see this terminal.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("radio", { name: "Can type" }))
    expect(onShare).toHaveBeenCalledWith("control", "1h")
    expect(onStop).not.toHaveBeenCalled()
  })

  it("says what a running share allows and when it ends, and stops it", () => {
    const { onShare, onStop } = setup("view")
    expect(screen.getByText(/^Can watch this terminal until .*2027/)).toBeInTheDocument()
    // The pressed item again is not a change.
    fireEvent.click(screen.getByRole("radio", { name: "View only" }))
    expect(onShare).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("radio", { name: "Not shared" }))
    expect(onStop).toHaveBeenCalledTimes(1)
  })
})
