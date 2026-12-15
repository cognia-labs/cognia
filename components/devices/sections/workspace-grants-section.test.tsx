import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type {
  GrantableWorkspace,
  WorkspaceCapability,
  WorkspaceGrantRecord,
} from "@/lib/devices/workspace-grants"
import { getNativeSelect, selectOption } from "@/lib/testing/select-option"

import { WorkspaceGrantsSection } from "./workspace-grants-section"

const defaultListGrantsMock = jest.fn()
const defaultListWorkspacesMock = jest.fn()
jest.mock("@/lib/devices/workspace-grants", () => ({
  ...jest.requireActual("@/lib/devices/workspace-grants"),
  listWorkspaceGrants: (...args: unknown[]) => defaultListGrantsMock(...args),
  listGrantableWorkspaces: (...args: unknown[]) => defaultListWorkspacesMock(...args),
}))

// eslint-disable-next-line no-var -- jest.mock factories hoist above this body.
var mockHostProfile: string
jest.mock("@/hooks/use-host-profile", () => ({
  ...jest.requireActual("@/hooks/use-host-profile"),
  useHostProfile: () => mockHostProfile,
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

beforeEach(() => {
  mockHostProfile = "desktop"
})

const HOST_WORKSPACES: GrantableWorkspace[] = [
  { workspaceId: "ws-alpha", displayName: "Alpha app" },
  { workspaceId: "ws-beta", displayName: "Beta service" },
]
const listWorkspaces = jest.fn(async () => HOST_WORKSPACES)

describe("WorkspaceGrantsSection (ADR-0245)", () => {
  it("renders the Host-level bypass warning and lists existing grants", async () => {
    const initial: WorkspaceGrantRecord[] = [
      {
        id: "g1",
        deviceId: "d1",
        workspaceId: "ws-alpha",
        capability: "files.read",
        createdAt: 1000,
      },
    ]
    const listGrants = jest.fn(async () => initial)
    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        listGrants={listGrants}
        listWorkspaces={listWorkspaces}
      />
    )

    expect(screen.getByTestId("workspace-grants-host-level-warning")).toBeInTheDocument()
    const row = await screen.findByTestId("workspace-grant-row-ws-alpha")
    // A grant names the Host's own workspace, shown by its name.
    expect(row).toHaveTextContent("Alpha app")
    expect(listGrants).toHaveBeenCalledWith("d1")
  })

  it("marks legacy history grants as dormant, and can issue and revoke an active history grant", async () => {
    const existing = {
      id: "g1",
      deviceId: "d1",
      workspaceId: "ws-alpha",
      capability: "sessions.read" as const,
      createdAt: 1000,
    }
    const grantCapability = jest.fn(async () => ({
      ...existing,
      historyScope: "workspace-text-v1" as const,
    }))
    const revokeCapability = jest.fn(async () => true)
    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        listGrants={async () => [existing]}
        listWorkspaces={listWorkspaces}
        grantCapability={grantCapability}
        revokeCapability={revokeCapability}
      />
    )
    expect(
      await screen.findByTestId("workspace-grant-dormant-ws-alpha-sessions.read")
    ).toBeVisible()
    await selectOption(screen.getByTestId("workspace-grant-workspace-select"), "ws-alpha")
    await selectOption(screen.getByTestId("workspace-grant-capability-select"), "sessions.read")
    expect(screen.getByText(/Only conversation titles/)).toBeVisible()
    await userEvent.click(screen.getByTestId("workspace-grant-add-button"))
    expect(grantCapability).toHaveBeenCalledWith({
      deviceId: "d1",
      workspaceId: "ws-alpha",
      capability: "sessions.read",
    })
    await waitFor(() =>
      expect(screen.queryByTestId("workspace-grant-dormant-ws-alpha-sessions.read")).toBeNull()
    )
    await userEvent.click(screen.getByTestId("workspace-grant-revoke-ws-alpha-sessions.read"))
    expect(revokeCapability).toHaveBeenCalledWith({
      deviceId: "d1",
      workspaceId: "ws-alpha",
      capability: "sessions.read",
    })
  })

  // A07: a grant covers the folder it was made on. The Host lists one whose
  // workspace now names another folder as stale, and one whose workspace is
  // gone as missing; neither authorizes anything, and a stale one can be
  // granted again on the folder the workspace names now.
  it("marks grants on a re-pointed or vanished workspace as not in effect, and re-grants", async () => {
    const user = userEvent.setup()
    const listGrants = jest.fn(async () => [
      {
        id: "g1",
        deviceId: "d1",
        workspaceId: "ws-alpha",
        capability: "files.read" as const,
        createdAt: 1000,
        resourceState: "stale" as const,
      },
      {
        id: "g2",
        deviceId: "d1",
        workspaceId: "ws-gone",
        capability: "files.write" as const,
        createdAt: 1000,
        resourceState: "missing" as const,
      },
      {
        id: "g3",
        deviceId: "d1",
        workspaceId: "ws-beta",
        capability: "files.read" as const,
        createdAt: 1000,
        resourceState: "current" as const,
      },
    ])
    const grantCapability = jest.fn(
      async (input: {
        deviceId: string
        workspaceId: string
        capability: WorkspaceCapability
      }) => ({
        id: "g1",
        deviceId: input.deviceId,
        workspaceId: input.workspaceId,
        capability: input.capability,
        createdAt: 2000,
        resourceState: "current" as const,
      })
    )
    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        listGrants={listGrants}
        listWorkspaces={listWorkspaces}
        grantCapability={grantCapability}
      />
    )

    expect(
      await screen.findByTestId("workspace-grant-stale-ws-alpha-files.read")
    ).toBeInTheDocument()
    expect(screen.getByTestId("workspace-grant-missing-ws-gone-files.write")).toBeInTheDocument()
    expect(
      screen.queryByTestId("workspace-grant-regrant-ws-gone-files.write")
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-grant-stale-ws-beta-files.read")).not.toBeInTheDocument()

    await user.click(screen.getByTestId("workspace-grant-regrant-ws-alpha-files.read"))
    await waitFor(() =>
      expect(grantCapability).toHaveBeenCalledWith({
        deviceId: "d1",
        workspaceId: "ws-alpha",
        capability: "files.read",
      })
    )
    await waitFor(() =>
      expect(
        screen.queryByTestId("workspace-grant-stale-ws-alpha-files.read")
      ).not.toBeInTheDocument()
    )
  })

  // D2: a grant can be temporary. The console picks its term, shows what is
  // left, renews it for the same term, and marks a lapsed one as ended.
  it("grants for a chosen term, shows the time left, renews and marks a lapsed grant", async () => {
    const NOW_MS = 1_800_000_000_000
    const now = jest.spyOn(Date, "now").mockReturnValue(NOW_MS)
    try {
      const user = userEvent.setup()
      const listGrants = jest.fn(async () => [
        {
          id: "g1",
          deviceId: "d1",
          workspaceId: "ws-alpha",
          capability: "files.read" as const,
          createdAt: 1_800_000_000 - 3_600,
          expiresAt: 1_800_000_000 + 1_800,
          resourceState: "current" as const,
        },
        {
          id: "g2",
          deviceId: "d1",
          workspaceId: "ws-beta",
          capability: "files.read" as const,
          createdAt: 1_799_000_000,
          expiresAt: 1_799_999_000,
          resourceState: "expired" as const,
        },
      ])
      const grantCapability = jest.fn(
        async (input: {
          deviceId: string
          workspaceId: string
          capability: WorkspaceCapability
          expiresAt?: number
        }) => ({
          id: "g-new",
          ...input,
          createdAt: 1_800_000_000,
          resourceState: "current" as const,
        })
      )
      render(
        <WorkspaceGrantsSection
          deviceId="d1"
          listGrants={listGrants}
          listWorkspaces={listWorkspaces}
          grantCapability={grantCapability}
        />
      )

      expect(
        await screen.findByTestId("workspace-grant-expires-ws-alpha-files.read")
      ).toBeInTheDocument()
      expect(screen.getByTestId("workspace-grant-expired-ws-beta-files.read")).toBeInTheDocument()

      // Renewing gives the grant its own term (an hour and a half) again.
      await user.click(screen.getByTestId("workspace-grant-renew-ws-alpha-files.read"))
      await waitFor(() =>
        expect(grantCapability).toHaveBeenCalledWith({
          deviceId: "d1",
          workspaceId: "ws-alpha",
          capability: "files.read",
          expiresAt: 1_800_000_000 + 5_400,
        })
      )

      // A new grant for a day.
      await selectOption(screen.getByTestId("workspace-grant-workspace-select"), "ws-beta")
      await selectOption(screen.getByTestId("workspace-grant-capability-select"), "files.write")
      await selectOption(screen.getByTestId("workspace-grant-duration-select"), "1d")
      await user.click(screen.getByTestId("workspace-grant-add-button"))
      await waitFor(() =>
        expect(grantCapability).toHaveBeenLastCalledWith({
          deviceId: "d1",
          workspaceId: "ws-beta",
          capability: "files.write",
          expiresAt: 1_800_000_000 + 86_400,
        })
      )
    } finally {
      now.mockRestore()
    }
  })

  it("says so when the Host has no workspace to grant", async () => {
    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        listGrants={jest.fn(async () => [] as WorkspaceGrantRecord[])}
        listWorkspaces={jest.fn(async () => [] as GrantableWorkspace[])}
      />
    )

    expect(await screen.findByTestId("workspace-grants-no-workspaces")).toBeInTheDocument()
    expect(getNativeSelect(screen.getByTestId("workspace-grant-workspace-select"))).toBeDisabled()
    expect(screen.getByTestId("workspace-grant-add-button")).toBeDisabled()
  })

  it("grants and revokes per-workspace capabilities", async () => {
    const listGrants = jest.fn(async () => [] as WorkspaceGrantRecord[])
    const grantCapability = jest.fn(async (input) => ({
      id: "g-new",
      ...input,
      createdAt: 2000,
    }))
    const revokeCapability = jest.fn(async () => true)

    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        listGrants={listGrants}
        listWorkspaces={listWorkspaces}
        grantCapability={grantCapability}
        revokeCapability={revokeCapability}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId("workspace-grants-empty")).toBeInTheDocument()
    })

    // The workspace is picked from the Host's list, never typed in.
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalled())
    expect(screen.getByTestId("workspace-grant-add-button")).toBeDisabled()
    await selectOption(screen.getByTestId("workspace-grant-workspace-select"), "ws-beta")
    await selectOption(screen.getByTestId("workspace-grant-capability-select"), "files.write")
    await userEvent.click(screen.getByTestId("workspace-grant-add-button"))

    expect(grantCapability).toHaveBeenCalledWith({
      deviceId: "d1",
      workspaceId: "ws-beta",
      capability: "files.write",
    })
    expect(await screen.findByTestId("workspace-grant-row-ws-beta")).toHaveTextContent(
      "Beta service"
    )

    await userEvent.click(screen.getByTestId("workspace-grant-revoke-ws-beta-files.write"))
    expect(revokeCapability).toHaveBeenCalledWith({
      deviceId: "d1",
      workspaceId: "ws-beta",
      capability: "files.write",
    })
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-grant-row-ws-beta")).not.toBeInTheDocument()
    })
  })

  it("disables mutations for revoked devices", async () => {
    const listGrants = jest.fn(async () => [] as WorkspaceGrantRecord[])
    render(
      <WorkspaceGrantsSection
        deviceId="d1"
        revoked
        listGrants={listGrants}
        listWorkspaces={listWorkspaces}
      />
    )
    await waitFor(() => expect(listGrants).toHaveBeenCalled())
    expect(getNativeSelect(screen.getByTestId("workspace-grant-workspace-select"))).toBeDisabled()
    expect(screen.getByTestId("workspace-grant-add-button")).toBeDisabled()
  })

  it("auto-loads grants on a paired mobile/web Owner client without manual Refresh (F15)", async () => {
    mockHostProfile = "cloud-companion"
    defaultListGrantsMock.mockReset().mockResolvedValueOnce([
      {
        id: "g-mobile",
        deviceId: "d1",
        workspaceId: "ws-alpha",
        capability: "files.read",
        createdAt: 1000,
      },
    ])
    defaultListWorkspacesMock.mockReset().mockResolvedValueOnce(HOST_WORKSPACES)
    // Omit `listGrants` prop so the default `shouldAutoLoad` path runs under `!isTauri()`.
    render(<WorkspaceGrantsSection deviceId="d1" />)
    expect(await screen.findByTestId("workspace-grant-row-ws-alpha")).toBeInTheDocument()
    expect(defaultListGrantsMock).toHaveBeenCalledWith("d1")
    expect(defaultListWorkspacesMock).toHaveBeenCalled()
  })
})
