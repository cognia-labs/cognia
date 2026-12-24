/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { DesktopActiveWorkDialog } from "./active-work-dialog"

describe("DesktopActiveWorkDialog (HU-05)", () => {
  it("renders nothing when summary is null", () => {
    render(<DesktopActiveWorkDialog summary={null} onWait={jest.fn()} onProceed={jest.fn()} />)
    expect(screen.queryByTestId("desktop-update-active-work-dialog")).not.toBeInTheDocument()
  })

  it("prompts the user to wait or continue when active work is present", () => {
    const onWait = jest.fn()
    const onProceed = jest.fn()
    render(
      <DesktopActiveWorkDialog
        summary={{
          activeChats: 1,
          runningTerminals: 2,
          unsavedSkillFiles: 1,
          runningWorkflows: 1,
          pendingDraftWrites: 1,
          hasActiveWork: true,
          workIds: [],
        }}
        onWait={onWait}
        onProceed={onProceed}
      />
    )
    expect(screen.getByTestId("desktop-update-active-work-dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("desktop-update-wait"))
    expect(onWait).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("desktop-update-proceed"))
    expect(onProceed).toHaveBeenCalledTimes(1)
  })
})
