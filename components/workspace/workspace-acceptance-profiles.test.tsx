/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

import {
  WorkspaceAcceptanceProfiles,
  type AcceptanceProfileListingView,
} from "./workspace-acceptance-profiles"

function listing(over: Partial<AcceptanceProfileListingView> = {}): AcceptanceProfileListingView {
  return {
    available: true,
    profiles: [
      {
        profileId: "unit",
        commandHash: "abcdef0123456789".repeat(4),
        source: "repository",
        status: "approved",
      },
    ],
    reason: null,
    ...over,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe("WorkspaceAcceptanceProfiles", () => {
  // Changeset checks and Agent Team checks read these approvals too, so they
  // are never behind the Router + Fusion switch (ADR-0268).
  it("reads the workspace's profiles with no other switch on", async () => {
    const listProfiles = jest.fn(async () => listing())
    render(<WorkspaceAcceptanceProfiles projectId="project-1" listProfiles={listProfiles} />)
    expect(await screen.findByTestId("workspace-acceptance-profile-unit")).toBeInTheDocument()
    expect(listProfiles).toHaveBeenCalledWith("project-1")
  })

  it("shows each profile with its source, status and command hash", async () => {
    render(
      <WorkspaceAcceptanceProfiles projectId="project-1" listProfiles={async () => listing()} />
    )
    const row = await screen.findByTestId("workspace-acceptance-profile-unit")
    expect(row).toHaveTextContent("unit")
    expect(row).toHaveTextContent("Repository")
    expect(row).toHaveTextContent("Approved")
    expect(row).toHaveTextContent("Command abcdef012345")
    // An approved profile offers only the withdrawal.
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Revoke" })).toBeInTheDocument()
  })

  it("approves a profile at the hash that was on screen", async () => {
    const user = userEvent.setup()
    const approveProfile = jest.fn().mockResolvedValue({ ok: true })
    render(
      <WorkspaceAcceptanceProfiles
        projectId="project-1"
        listProfiles={async () =>
          listing({
            available: false,
            reason: "approval_pending",
            profiles: [
              {
                profileId: "unit",
                commandHash: "f".repeat(64),
                source: "project",
                status: "unapproved",
              },
            ],
          })
        }
        approveProfile={approveProfile}
      />
    )
    await user.click(await screen.findByRole("button", { name: "Approve" }))
    expect(approveProfile).toHaveBeenCalledWith("project-1", "unit", "f".repeat(64))
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith('Approved "unit".'))
  })

  it("explains a refused approval instead of showing it as approved", async () => {
    const user = userEvent.setup()
    render(
      <WorkspaceAcceptanceProfiles
        projectId="project-1"
        listProfiles={async () =>
          listing({
            profiles: [
              {
                profileId: "unit",
                commandHash: "f".repeat(64),
                source: "repository",
                status: "changed",
                approvedCommandHash: "0".repeat(64),
              },
            ],
          })
        }
        approveProfile={async () => ({ ok: false, code: "ACCEPTANCE_PROFILE_CHANGED" })}
      />
    )
    const row = await screen.findByTestId("workspace-acceptance-profile-unit")
    expect(row).toHaveTextContent("Command changed")
    expect(row).toHaveTextContent("Approved at 000000000000")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        '"unit" was not approved: the command changed after it was shown; review it again'
      )
    )
    expect(mockToast.success).not.toHaveBeenCalled()
  })

  it("withdraws an approval", async () => {
    const user = userEvent.setup()
    const revokeProfile = jest.fn().mockResolvedValue({ ok: true, removed: true })
    render(
      <WorkspaceAcceptanceProfiles
        projectId="project-1"
        listProfiles={async () => listing()}
        revokeProfile={revokeProfile}
      />
    )
    await user.click(await screen.findByRole("button", { name: "Revoke" }))
    expect(revokeProfile).toHaveBeenCalledWith("project-1", "unit")
    await waitFor(() =>
      expect(mockToast.success).toHaveBeenCalledWith('Withdrew the approval of "unit".')
    )
  })

  it("says why a project has nothing to approve", async () => {
    render(
      <WorkspaceAcceptanceProfiles
        projectId="project-1"
        listProfiles={async () => listing({ available: false, profiles: [], reason: "absent" })}
      />
    )
    expect(await screen.findByTestId("workspace-acceptance-unavailable")).toHaveTextContent(
      "This project declares no acceptance profile"
    )
  })

  it("reports a read that failed as a fault, not as an empty project", async () => {
    render(
      <WorkspaceAcceptanceProfiles
        projectId="project-1"
        listProfiles={async () => {
          throw new Error("workspace.json is unreadable")
        }}
      />
    )
    expect(await screen.findByTestId("workspace-acceptance-unavailable")).toHaveTextContent(
      "workspace.json is unreadable"
    )
  })
})
