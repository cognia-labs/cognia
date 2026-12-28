import { render, screen, waitFor } from "@testing-library/react"

import en from "@/i18n/messages/en/workflows/forms.json"
import zh from "@/i18n/messages/zh-CN/workflows/forms.json"

const mockCapabilities = jest.fn()
jest.mock("@/lib/automation/client", () => ({
  desktop: { capabilities: () => mockCapabilities() },
}))
const mockHasCapability = jest.fn()
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  hasCapability: (cap: string) => mockHasCapability(cap),
}))
jest.mock("@/hooks/sandbox/use-computer-use-targets", () => ({
  useComputerUseTargets: () => ({
    connections: [{ id: "box", name: "Box" }],
    managed: [],
    failed: false,
  }),
}))

import { DesktopGetAppStateConfig, DesktopPerformActionConfig } from "./desktop-forms"

const linux = { operations: { appSessions: false }, hasUia: false, hasA11yTree: false }

beforeEach(() => {
  mockCapabilities.mockReset().mockResolvedValue(linux)
  mockHasCapability.mockReset().mockReturnValue(true)
})

it("says what the step needs from the steps before it", () => {
  render(<DesktopPerformActionConfig params={{}} onChange={jest.fn()} />)
  expect(screen.getByText(/turnToken/)).toBeInTheDocument()
  expect(Object.keys(zh.desktopAction.hint)).toEqual(Object.keys(en.desktopAction.hint))
})

it("warns when this computer cannot work application windows", async () => {
  render(<DesktopGetAppStateConfig params={{}} onChange={jest.fn()} />)
  expect(await screen.findByRole("status")).toBeInTheDocument()
})

it("does not warn about a sandbox desktop, or where the shell has no desktop to ask", async () => {
  const { unmount } = render(
    <DesktopGetAppStateConfig params={{ target: { connectionId: "box" } }} onChange={jest.fn()} />
  )
  await waitFor(() => expect(mockCapabilities).toHaveBeenCalled())
  expect(screen.queryByRole("status")).toBeNull()
  unmount()

  mockCapabilities.mockClear()
  mockHasCapability.mockReturnValue(false)
  render(<DesktopGetAppStateConfig params={{}} onChange={jest.fn()} />)
  expect(mockCapabilities).not.toHaveBeenCalled()
  expect(screen.queryByRole("status")).toBeNull()
})
