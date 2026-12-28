import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { HostApprovalNotice } from "./host-approval-notice"

let mockPairedHost: string | undefined
jest.mock("@/hooks/companion/use-paired-host-name", () => ({
  usePairedHostName: () => mockPairedHost,
}))

it("shows the code and goes on when the person says so", async () => {
  const again = jest.fn()
  const { rerender } = render(
    <HostApprovalNotice
      host="Studio"
      approval={{ busy: false, waiting: { code: "K7Q2", again } }}
    />
  )
  expect(screen.getByText("K7Q2")).toBeInTheDocument()
  expect(screen.getByText(/Studio is waiting/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button"))
  expect(again).toHaveBeenCalled()

  rerender(<HostApprovalNotice host="Studio" approval={{ busy: false, waiting: null }} />)
  expect(screen.queryByTestId("host-approval-notice")).not.toBeInTheDocument()
})

it("names the Host this device works with when the caller names none", () => {
  const approval = { busy: false, waiting: { code: null, again: jest.fn() } }
  const { rerender } = render(<HostApprovalNotice approval={approval} />)
  expect(screen.getByText("Paired Host is waiting for approval")).toBeInTheDocument()
  mockPairedHost = "Mac mini"
  rerender(<HostApprovalNotice approval={approval} />)
  expect(screen.getByText("Mac mini is waiting for approval")).toBeInTheDocument()
})
