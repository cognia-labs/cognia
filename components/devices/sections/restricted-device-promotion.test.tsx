import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { RestrictedDevicePromotion } from "./restricted-device-promotion"

describe("RestrictedDevicePromotion (ADR-0245 §1)", () => {
  it("states the consequences before it promotes, and promotes only on confirmation", async () => {
    const user = userEvent.setup()
    const promote = jest.fn(async () => {})
    render(<RestrictedDevicePromotion deviceId="d1" label="Guest laptop" promote={promote} />)

    expect(screen.getByTestId("device-access-restricted")).toBeInTheDocument()
    await user.click(screen.getByTestId("device-promote-d1"))
    const consequences = await screen.findByTestId("device-promote-consequences")
    expect(consequences.querySelectorAll("li")).toHaveLength(4)
    expect(promote).not.toHaveBeenCalled()

    await user.click(screen.getByTestId("device-promote-confirm-d1"))
    await waitFor(() => expect(promote).toHaveBeenCalledWith("d1", "Guest laptop"))
  })

  it("does nothing when the confirmation is cancelled", async () => {
    const user = userEvent.setup()
    const promote = jest.fn(async () => {})
    render(<RestrictedDevicePromotion deviceId="d1" label="Guest laptop" promote={promote} />)
    await user.click(screen.getByTestId("device-promote-d1"))
    await user.click(await screen.findByRole("button", { name: "Cancel" }))
    expect(promote).not.toHaveBeenCalled()
  })

  it("cannot be started for a revoked device", () => {
    render(
      <RestrictedDevicePromotion deviceId="d1" label="Guest laptop" disabled promote={jest.fn()} />
    )
    expect(screen.getByTestId("device-promote-d1")).toBeDisabled()
  })
})
