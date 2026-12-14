import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { SshWorkspaceTrustView } from "@/hooks/terminal/use-ssh-workspace-trust"

let mockView: SshWorkspaceTrustView
jest.mock("@/hooks/terminal/use-ssh-workspace-trust", () => ({
  useSshWorkspaceTrust: () => mockView,
}))

import { SshWorkspaceTrustControl } from "./ssh-workspace-trust-control"

const BINDING = { profileId: "ssh-1", remoteRoot: "/srv/app" }

function view(patch: Partial<SshWorkspaceTrustView>): SshWorkspaceTrustView {
  return {
    profile: { id: "ssh-1" } as SshWorkspaceTrustView["profile"],
    profileProblem: null,
    trust: { state: "restricted", key: "k", fingerprints: ["SHA256:a"] },
    pending: false,
    error: null,
    refresh: jest.fn(),
    trustFolder: jest.fn(async () => true),
    revokeFolder: jest.fn(async () => true),
    ...patch,
  }
}

describe("SshWorkspaceTrustControl", () => {
  it("offers to trust a restricted folder and says what restricted refuses", async () => {
    mockView = view({})
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByTestId("ssh-workspace-trust")).toHaveAttribute(
      "data-trust-state",
      "restricted"
    )
    expect(screen.getByText(/Uploads, edits, deletes/)).toBeInTheDocument()
    await userEvent.click(screen.getByTestId("ssh-workspace-trust-folder"))
    expect(mockView.trustFolder).toHaveBeenCalled()
  })

  it("offers to stop trusting a trusted folder", async () => {
    mockView = view({ trust: { state: "trusted", key: "k", fingerprints: ["SHA256:a"] } })
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.queryByTestId("ssh-workspace-trust-folder")).toBeNull()
    await userEvent.click(screen.getByTestId("ssh-workspace-revoke"))
    expect(mockView.revokeFolder).toHaveBeenCalled()
  })

  it("offers no trust for an unpinned server and says how to pin its key", () => {
    mockView = view({ trust: { state: "unpinned", key: null, fingerprints: [] } })
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.queryByTestId("ssh-workspace-trust-folder")).toBeNull()
    expect(screen.getByText(/pin its key/)).toBeInTheDocument()
  })

  it("names the reason when the trust file cannot be read", () => {
    mockView = view({
      trust: { state: "unavailable", key: null, fingerprints: [], error: "Host down" },
    })
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByText(/Host down/)).toBeInTheDocument()
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("explains a missing saved host and a host dialed from elsewhere", () => {
    mockView = view({ profile: null, profileProblem: "missing", trust: null })
    const { rerender } = render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByText(/no longer exists/)).toBeInTheDocument()
    mockView = view({ profile: null, profileProblem: "remote-scope", trust: null })
    rerender(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByText(/dialed from another Host/)).toBeInTheDocument()
  })

  it("shows a failed change", () => {
    mockView = view({ error: "denied" })
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByTestId("ssh-workspace-trust-error")).toHaveTextContent("denied")
  })

  it("disables the change while one is in flight", () => {
    mockView = view({ pending: true })
    render(<SshWorkspaceTrustControl binding={BINDING} />)
    expect(screen.getByTestId("ssh-workspace-trust-folder")).toBeDisabled()
  })
})
