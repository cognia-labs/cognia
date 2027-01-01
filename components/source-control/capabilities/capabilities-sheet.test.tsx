jest.mock("./capability-list", () => ({
  CapabilityList: ({ surface }: { surface: unknown }) => (
    <div data-testid="list">{JSON.stringify(surface)}</div>
  ),
}))
const mockHandoff = { available: true, sending: false, offer: jest.fn(async () => {}) }
jest.mock("@/hooks/git/use-handoff", () => ({ useHandoff: () => mockHandoff }))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { CapabilitiesSheet } from "./capabilities-sheet"

beforeEach(() => {
  mockHandoff.available = true
  mockHandoff.offer.mockClear()
})

describe("CapabilitiesSheet", () => {
  it("hands the page on as it is, and closes", async () => {
    const onOpenChange = jest.fn()
    render(<CapabilitiesSheet open onOpenChange={onOpenChange} layout="compact" />)
    expect(screen.getByTestId("list")).toHaveTextContent('{"layout":"compact","place":"host"}')
    await act(async () => {
      fireEvent.click(screen.getByTestId("handoff-offer"))
    })
    expect(mockHandoff.offer).toHaveBeenCalledWith()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("offers no computer where there is none", () => {
    mockHandoff.available = false
    render(<CapabilitiesSheet open onOpenChange={jest.fn()} layout="wide" />)
    expect(screen.queryByTestId("handoff-offer")).not.toBeInTheDocument()
    expect(screen.getByTestId("list")).toBeInTheDocument()
  })
})
