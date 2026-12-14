/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

type Listing = { file: string; enforce: boolean; folders: string[]; error?: string }
let listing: Listing
const listMock = jest.fn(async (): Promise<Listing> => listing)
const enforceMock = jest.fn(async (enforce: boolean) => {
  listing = { ...listing, enforce }
  return listing
})
jest.mock("@/lib/workspace/host-trust", () => ({
  getHostTrustListing: () => listMock(),
  setHostTrustEnforced: (enforce: boolean) => enforceMock(enforce),
}))
const revokeMock = jest.fn(async (path: string) => {
  listing = { ...listing, folders: listing.folders.filter((f) => f !== path) }
  return { removed: [path], status: {} }
})
jest.mock("@/lib/workspace/trust-actions", () => ({
  revokeWorkspaceRoot: (path: string) => revokeMock(path),
}))

const saveMock = jest.fn(async () => undefined)
let mockSettings: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: mockSettings, save: saveMock }),
}))

let mockDesktop = false
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => mockDesktop }))
jest.mock("./remote-trusted-folders", () => ({
  RemoteTrustedFolders: () => <div data-testid="mock-remote-trusted-folders" />,
}))

import { WorkspaceTrustSection } from "./workspace-trust-section"

beforeEach(() => {
  mockDesktop = false
  jest.clearAllMocks()
  listing = { file: "/home/u/.cognia/trusted-folders.json", enforce: true, folders: ["/trusted/a"] }
  mockSettings = { workspaceTrust: { promptOnSwitch: false } }
})

it("switches enforcement on the Host, not in app settings (D23)", async () => {
  render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByLabelText("enabledLabel")).not.toBeDisabled())
  await act(async () => {
    fireEvent.click(screen.getByLabelText("enabledLabel"))
  })
  expect(enforceMock).toHaveBeenCalledWith(false)
  expect(saveMock).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByLabelText("enabledLabel")).not.toBeChecked())
  // Nothing is enforced, so there is nothing to prompt about.
  expect(screen.getByLabelText("promptOnSwitchLabel")).toBeDisabled()
})

it("keeps promptOnSwitch an app setting", async () => {
  render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByText("/trusted/a")).toBeInTheDocument())
  fireEvent.click(screen.getByLabelText("promptOnSwitchLabel"))
  expect(saveMock).toHaveBeenCalledWith({ workspaceTrust: { promptOnSwitch: true } })
})

it("lists the Host's trusted folders and where they are kept, and revokes one", async () => {
  render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByText("/trusted/a")).toBeInTheDocument())
  expect(screen.getByTestId("workspace-trust-file")).toHaveTextContent(
    "/home/u/.cognia/trusted-folders.json"
  )
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "revoke" }))
  })
  expect(revokeMock).toHaveBeenCalledWith("/trusted/a")
  await waitFor(() => expect(screen.getByText("noTrusted")).toBeInTheDocument())
})

it("says when the Host cannot be asked, and offers no change", async () => {
  listMock.mockRejectedValueOnce(new Error("host.admin capability required"))
  render(<WorkspaceTrustSection />)
  await waitFor(() =>
    expect(screen.getByTestId("workspace-trust-unavailable")).toHaveTextContent(
      "host.admin capability required"
    )
  )
  expect(screen.getByLabelText("enabledLabel")).toBeDisabled()
})

it("says the trust file is broken and refuses changes until it is fixed", async () => {
  listing = { ...listing, folders: [], error: "trusted-folders.json cannot be used: eof" }
  render(<WorkspaceTrustSection />)
  await waitFor(() =>
    expect(screen.getByTestId("workspace-trust-file-broken")).toHaveTextContent("eof")
  )
  expect(screen.getByLabelText("enabledLabel")).toBeDisabled()
  expect(screen.queryByText("noTrusted")).not.toBeInTheDocument()
})

it("reports a change the Host refused", async () => {
  enforceMock.mockRejectedValueOnce(new Error("could not be written"))
  render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByLabelText("enabledLabel")).not.toBeDisabled())
  await act(async () => {
    fireEvent.click(screen.getByLabelText("enabledLabel"))
  })
  expect(screen.getByRole("alert")).toHaveTextContent("could not be written")
})

it("lists the trusted folders on SSH machines on the desktop only (ADR-0082 D1.2)", async () => {
  const { unmount } = render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByText("/trusted/a")).toBeInTheDocument())
  expect(screen.queryByTestId("mock-remote-trusted-folders")).toBeNull()
  unmount()

  mockDesktop = true
  render(<WorkspaceTrustSection />)
  await waitFor(() => expect(screen.getByText("/trusted/a")).toBeInTheDocument())
  expect(screen.getByTestId("mock-remote-trusted-folders")).toBeInTheDocument()
})
