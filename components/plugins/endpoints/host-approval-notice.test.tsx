import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { HostApprovalNotice } from "./host-approval-notice"

const run = async () => undefined

it("shows the code and goes on when the person says so", async () => {
  const again = jest.fn()
  const { rerender } = render(
    <HostApprovalNotice
      host="Studio"
      approval={{ run, busy: false, waiting: { code: "K7Q2", again } }}
    />
  )
  expect(screen.getByText("K7Q2")).toBeInTheDocument()
  expect(screen.getByText(/Studio is waiting/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button"))
  expect(again).toHaveBeenCalled()

  rerender(<HostApprovalNotice host="Studio" approval={{ run, busy: false, waiting: null }} />)
  expect(screen.queryByTestId("host-approval-notice")).not.toBeInTheDocument()
})
