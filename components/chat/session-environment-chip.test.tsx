import { fireEvent, render, screen } from "@testing-library/react"

// Whether the device can hover decides the whole disclosure. Stated per test
// rather than inherited from jsdom's ambient `matchMedia`, which reports no
// hover and so silently exercised only the touch branch.
const hasHoverMock = jest.fn(() => true)
jest.mock("@/hooks/ui/use-pointer", () => ({
  useHasHover: () => hasHoverMock(),
  useCoarsePointer: () => false,
}))

// The SSH workspace's trust as the chip reads it: no binding, no answer.
type MockTrustView = {
  profile: { id: string; name: string } | null
  profileProblem: null
  trust: { state: string; key: string | null; fingerprints: string[] } | null
  pending: boolean
  error: string | null
  refresh: () => void
  trustFolder: () => Promise<boolean>
  revokeFolder: () => Promise<boolean>
}
const mockTrustFolder = jest.fn(async () => true)
let mockTrustView: MockTrustView
const trustBindings: unknown[] = []
jest.mock("@/hooks/terminal/use-ssh-workspace-trust", () => ({
  useSshWorkspaceTrust: (binding: unknown) => {
    trustBindings.push(binding)
    return mockTrustView
  },
}))

import { SessionEnvironmentChip } from "./session-environment-chip"

function noTrust(): MockTrustView {
  return {
    profile: null,
    profileProblem: null,
    trust: null,
    pending: false,
    error: null,
    refresh: jest.fn(),
    trustFolder: mockTrustFolder,
    revokeFolder: jest.fn(async () => true),
  }
}

beforeEach(() => {
  hasHoverMock.mockReturnValue(true)
  mockTrustView = noTrust()
  trustBindings.length = 0
  mockTrustFolder.mockClear()
})

describe("SessionEnvironmentChip", () => {
  it("shows the managed root and base, then opens environment management", async () => {
    const onManage = jest.fn()
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          branch: "feature/workspace",
          execution: {
            mode: "managed",
            base: { kind: "remoteDefault" },
            roots: [
              {
                logicalRootId: "root-1",
                role: "primary",
                aliasPath: "/tmp/cognia/workspace-1",
              },
            ],
          },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
          lifecycle: { state: "active", createdAt: 1, updatedAt: 2, pinned: false },
        }}
        onManage={onManage}
      />
    )

    fireEvent.focus(screen.getByLabelText("Worktree execution environment"))
    expect(await screen.findByText("/tmp/cognia/workspace-1")).toBeInTheDocument()
    expect(screen.getByText("Remote default")).toBeInTheDocument()
    expect(screen.getByText("feature/workspace")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Manage environment" }))
    expect(onManage).toHaveBeenCalledTimes(1)
  })

  it("surfaces a conflict state in the persistent chip", () => {
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
          lifecycle: { state: "conflict", createdAt: 1, updatedAt: 2, pinned: false },
        }}
        onManage={jest.fn()}
      />
    )

    expect(screen.getByLabelText("Worktree execution environment")).toHaveClass("text-destructive")
  })
  it("never names the source checkout for a managed workspace that is not on this device", async () => {
    // `worktreePath` is a legacy mirror the bundle path no longer writes, and
    // `projectRoot` is stripped from managed sync rows — reading either made
    // the chip name a directory this device does not have.
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "managedWorktree",
          workspaceBinding: { kind: "managed", workspaceId: "workspace-9" },
          managedWorkspace: { availability: "missing-on-device" },
          projectId: "project-1",
          projectRoot: "/repo",
          worktreePath: "/stale/worktree",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-9" },
        }}
        onManage={jest.fn()}
      />
    )

    fireEvent.focus(screen.getByLabelText("Worktree execution environment"))
    expect(screen.queryByText("/stale/worktree")).not.toBeInTheDocument()
    expect(screen.queryByText("/repo")).not.toBeInTheDocument()
  })

  it("prefers the leased alias over the legacy worktreePath mirror", async () => {
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          worktreePath: "/stale/worktree",
          execution: {
            mode: "managed",
            base: { kind: "workingState" },
            roots: [{ logicalRootId: "root-1", role: "primary", aliasPath: "/bundles/alias" }],
          },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        }}
        onManage={jest.fn()}
      />
    )

    fireEvent.focus(screen.getByLabelText("Worktree execution environment"))
    expect(await screen.findByText("/bundles/alias")).toBeInTheDocument()
    expect(screen.queryByText("/stale/worktree")).not.toBeInTheDocument()
  })

  it("opens on a tap where there is no hover", async () => {
    // The mobile shell renders this chip through the shared ChatHeader, and it
    // was a HoverCard alone. On a phone the panel naming the branch, base and
    // lifecycle state was unreachable, and so was the Manage button that is the
    // only route from here to changing any of it.
    hasHoverMock.mockReturnValue(false)
    const onManage = jest.fn()
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          branch: "feature/touch",
          execution: {
            mode: "managed",
            base: { kind: "remoteDefault" },
            roots: [
              { logicalRootId: "root-1", role: "primary", aliasPath: "/tmp/cognia/ws-touch" },
            ],
          },
          taskWorkspace: { taskId: "task-1", workspaceKey: "ws-touch" },
          lifecycle: { state: "active", createdAt: 1, updatedAt: 2, pinned: false },
        }}
        onManage={onManage}
      />
    )

    // A focus alone must not be enough here: that is the hover affordance.
    const trigger = screen.getByTestId("session-environment-chip")
    fireEvent.click(trigger)

    expect(await screen.findByText("/tmp/cognia/ws-touch")).toBeInTheDocument()
    expect(screen.getByText("feature/touch")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Manage environment" }))
    expect(onManage).toHaveBeenCalledTimes(1)
  })

  it("is a real button, so it is reachable by keyboard on either device", () => {
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "local",
          projectId: "p",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        }}
        onManage={jest.fn()}
      />
    )

    expect(screen.getByTestId("session-environment-chip").tagName).toBe("BUTTON")
  })

  it("derives lightweight SSH placement from the conversation's binding, with its trust (D1.2, D3.4)", async () => {
    mockTrustView = {
      ...noTrust(),
      profile: { id: "ssh-1", name: "prod-bastion" },
      trust: { state: "restricted", key: "k", fingerprints: ["SHA256:a"] },
    }
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "local",
          projectId: "",
          projectRoot: "",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        }}
        onManage={jest.fn()}
      />
    )

    const trigger = screen.getByTestId("session-environment-chip")
    expect(trigger).toHaveAttribute("data-placement", "lightweight-ssh")
    expect(trigger).toHaveAttribute("data-isolation-tier", "no-sandbox-ssh")
    expect(trigger).toHaveAttribute("data-trust-state", "restricted")
    expect(trigger).toHaveTextContent("SSH workspace · app")
    expect(screen.getByTestId("session-environment-restricted")).toHaveTextContent("Restricted")
    expect(trustBindings.at(-1)).toMatchObject({ profileId: "ssh-1", remoteRoot: "/srv/app" })

    fireEvent.focus(trigger)
    expect(await screen.findByTestId("session-environment-placement")).toHaveTextContent(
      "Lightweight SSH · prod-bastion"
    )
    expect(screen.getByTestId("session-environment-isolation-badge")).toHaveTextContent(
      "No Sandbox · Shell-Equivalent"
    )
    expect(screen.getByText("/srv/app")).toBeInTheDocument()
    // Worktree management is this device's; the remote folder's trust is changed here instead.
    expect(screen.queryByRole("button", { name: "Manage environment" })).toBeNull()
    fireEvent.click(screen.getByTestId("ssh-workspace-trust-folder"))
    expect(mockTrustFolder).toHaveBeenCalled()
    expect(screen.getByTestId("session-environment-devices-link")).toHaveAttribute(
      "href",
      "/devices"
    )
  })

  it("drops the restricted mark once the folder is trusted", () => {
    mockTrustView = {
      ...noTrust(),
      profile: { id: "ssh-1", name: "prod-bastion" },
      trust: { state: "trusted", key: "k", fingerprints: ["SHA256:a"] },
    }
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "local",
          projectId: "",
          projectRoot: "",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        }}
        onManage={jest.fn()}
      />
    )
    expect(screen.getByTestId("session-environment-chip")).toHaveAttribute(
      "data-trust-state",
      "trusted"
    )
    expect(screen.queryByTestId("session-environment-restricted")).toBeNull()
  })

  it("reads no SSH trust for a local conversation", () => {
    render(
      <SessionEnvironmentChip
        executionContext={{
          location: "local",
          projectId: "p",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        }}
        onManage={jest.fn()}
      />
    )
    const trigger = screen.getByTestId("session-environment-chip")
    expect(trigger).toHaveAttribute("data-placement", "local")
    expect(trigger).not.toHaveAttribute("data-trust-state")
    expect(trustBindings.every((binding) => binding === null)).toBe(true)
  })
})
