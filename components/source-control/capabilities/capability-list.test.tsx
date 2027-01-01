const mockCapabilities = jest.fn()
jest.mock("@/lib/git/capabilities", () => ({
  ...jest.requireActual("@/lib/git/capabilities"),
  sourceControlCapabilities: (...args: unknown[]) => mockCapabilities(...args),
}))
const mockHandoff = { available: true, sending: false, offer: jest.fn(async () => {}) }
jest.mock("@/hooks/git/use-handoff", () => ({ useHandoff: () => mockHandoff }))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { CapabilityList } from "./capability-list"

const PHONE = { layout: "compact", place: "host" } as const
const grant = (requiredGrant: string) => ({
  state: "requires-grant",
  reason: "missing-grant",
  requiredGrant,
})

beforeEach(() => {
  mockHandoff.available = true
  mockHandoff.offer.mockClear()
})

describe("CapabilityList", () => {
  it("says each reason once, above everything it holds for", () => {
    mockCapabilities.mockReturnValue([
      { id: "changes", state: "works" },
      { id: "commit", state: "blocked", why: grant("git.write") },
      { id: "stage", state: "blocked", why: grant("git.write") },
      { id: "lfs", state: "blocked", why: { state: "unsupported", reason: "unknown-command" } },
      { id: "stash", state: "viewOnly", why: grant("git.write") },
    ])
    render(<CapabilityList surface={PHONE} />)
    expect(mockCapabilities).toHaveBeenCalledWith(expect.anything(), PHONE)
    const blocked = screen.getAllByTestId("capabilities-blocked")
    expect(blocked).toHaveLength(2)
    expect(within(blocked[0]).getByTestId("capability-commit")).toBeInTheDocument()
    expect(within(blocked[0]).getByTestId("capability-stage")).toBeInTheDocument()
    expect(within(blocked[1]).getByTestId("capability-lfs")).toBeInTheDocument()
    expect(within(screen.getByTestId("capabilities-viewOnly")).getByRole("list")).toHaveTextContent(
      "Stashes"
    )
    expect(screen.queryByTestId("capabilities-computer")).not.toBeInTheDocument()
  })

  it("opens a tool on the computer, and says when that was asked", async () => {
    mockCapabilities.mockReturnValue([{ id: "tags", state: "computer", tool: "tags" }])
    const onHandedOff = jest.fn()
    render(<CapabilityList surface={PHONE} onHandedOff={onHandedOff} />)
    await act(async () => {
      fireEvent.click(screen.getByRole("button"))
    })
    expect(mockHandoff.offer).toHaveBeenCalledWith("tags")
    expect(onHandedOff).toHaveBeenCalledTimes(1)
  })

  it("only names the tools where the Host has no window to go on in", () => {
    mockHandoff.available = false
    mockCapabilities.mockReturnValue([{ id: "tags", state: "computer", tool: "tags" }])
    render(<CapabilityList surface={PHONE} />)
    expect(screen.getByTestId("capability-tags")).toHaveTextContent("Tags")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})
