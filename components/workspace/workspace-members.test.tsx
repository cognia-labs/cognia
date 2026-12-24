/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { CollabError } from "@/lib/collab/client"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string) => key
    t.has = () => true
    return t
  },
  // The invitation list, the audit and the invite dialog format dates.
  useNow: () => new Date(2026, 11, 13),
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

let mockOrgId: string | null | undefined = "org_acme"
jest.mock("@/hooks/collab/use-current-collab-org", () => ({
  useCurrentCollabOrgId: () => mockOrgId,
}))

import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { putOrgMembership, replaceWorkspaceRoster } from "@/lib/db/identity"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { UserBindingRegistry } from "@/lib/identity/user-binding"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { WorkspaceMembers, initialsFor } from "./workspace-members"

const ORG = "org_acme"
const WORKSPACE = "proj_1"

describe("WorkspaceMembers", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    mockOrgId = ORG
    await restoreDb()
  })

  it("renders nothing at all without a workspace", () => {
    const { container } = render(<WorkspaceMembers workspaceId={null} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("says a workspace nobody shares is empty, not broken", async () => {
    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-members-empty")).toBeInTheDocument()
  })

  /**
   * The live query answers `undefined` before its first read. Treating that as
   * an empty roster flashed "set up collaboration" at every workspace that has
   * members, which reads as the plane being broken.
   */
  it("shows a skeleton, not the set-up call to action, until the roster is read", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(screen.getByRole("status", { name: "loading" })).toHaveAttribute("aria-busy", "true")
    expect(screen.queryByTestId("workspace-members-empty")).not.toBeInTheDocument()

    expect(await screen.findByTestId("workspace-member-usr_ada")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-members-loading")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-members-empty")).not.toBeInTheDocument()
  })

  /**
   * The point of the whole surface: a guest is a person with workspace
   * membership and no org membership, and until the roster pull existed
   * nobody but the guest could see one.
   */
  it("marks the member who is not in the org as a guest", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: false },
      ],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)

    expect(await screen.findByTestId("workspace-member-usr_cleo")).toHaveTextContent("Cleo")
    expect(await screen.findByTestId("workspace-member-guest-usr_cleo")).toBeInTheDocument()
    // And the org member carries no guest badge.
    expect(screen.queryByTestId("workspace-member-guest-usr_ada")).not.toBeInTheDocument()
  })

  it("shows the current org's roster for a workspace id another org also holds (F25)", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: "org_other",
      members: [{ userId: "usr_zed", displayName: "Zed", role: "member", orgMember: true }],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-member-usr_ada")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-usr_zed")).not.toBeInTheDocument()
  })

  it("shows the raw id for somebody the projection has no name for", async () => {
    // An id you can search for beats "unknown person" — the same call the
    // device console and the Feishu principals card make.
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_nameless", displayName: "", role: "viewer", orgMember: true }],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-member-usr_nameless")).toHaveTextContent(
      "usr_nameless"
    )
  })

  /**
   * The first name anybody looks for is their own. Without a marker the reader
   * has to scan for it.
   */
  it("marks the reader's own row", async () => {
    await new UserBindingRegistry().bind({
      localAccountId: getActiveAccountId(),
      userId: "usr_ada",
      logtoSubject: "sub_ada",
      logtoIssuer: "https://logto.example",
      now: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: true },
      ],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-member-self-usr_ada")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-self-usr_cleo")).not.toBeInTheDocument()
  })

  /**
   * The server owns membership and exactly one production writer touches these
   * rows. Hiding the control would collapse "not built", "not permitted" and
   * "not available here" into one silence.
   */
  it("offers invite as refused-with-a-reason rather than not at all", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 1,
    })

    render(
      <WorkspaceMembers
        workspaceId={WORKSPACE}
        adminDeps={{ resolveContext: async () => null, registry: { get: async () => null } }}
      />
    )
    const invite = await screen.findByTestId("workspace-members-invite")
    await waitFor(() => expect(invite).toHaveAttribute("data-unavailable", "true"))
    expect(invite).toBeDisabled()
    expect(invite).toHaveAttribute("title", "unavailable.not-signed-in")
    expect(screen.getByTestId("workspace-members-invite-reason")).toHaveTextContent(
      "unavailable.not-signed-in"
    )
    // The one refusal the reader can clear themselves comes with the way to.
    expect(screen.getByTestId("workspace-members-sign-in")).toHaveAttribute(
      "href",
      expect.stringContaining("section=account")
    )
    // A plain member on a configured plane is refused with a different reason.
    expect(screen.queryByTestId("workspace-member-role-usr_ada")).not.toBeInTheDocument()
  })

  it("keeps the active role filter clearable after the roster shrinks", async () => {
    const members = Array.from({ length: 9 }, (_, i) => ({
      userId: "usr_" + i,
      displayName: "Person " + i,
      role: i === 8 ? ("maintainer" as const) : ("member" as const),
      orgMember: true,
    }))
    await replaceWorkspaceRoster({ orgId: ORG, workspaceId: WORKSPACE, members, now: 1 })
    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    const user = userEvent.setup()
    await user.click(await screen.findByTestId("workspace-members-role-filter"))
    await user.click(await screen.findByRole("option", { name: "role.maintainer" }))
    await act(async () => {
      await replaceWorkspaceRoster({
        orgId: ORG,
        workspaceId: WORKSPACE,
        members: members.slice(0, 8),
        now: 2,
      })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(await screen.findByTestId("workspace-members-no-matches")).toBeVisible()
    await user.click(screen.getByTestId("workspace-members-role-filter"))
    await user.click(await screen.findByRole("option", { name: "allRoles" }))
    expect(await screen.findByTestId("workspace-member-usr_0")).toBeVisible()
  })

  it("keeps organization browsing after an admin gives up an explicit seat", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      orgId: ORG,
      workspaceId: WORKSPACE,
      members: [{ userId: "usr_ada", role: "member", displayName: "Ada", orgMember: true }],
      now: 1,
    })
    const client = { leaveWorkspace: jest.fn(async () => undefined) }
    const onLeft = jest.fn()
    render(
      <WorkspaceMembers workspaceId={WORKSPACE} onLeft={onLeft} adminDeps={managerDeps(client)} />
    )
    await waitFor(() => expect(screen.getByTestId("workspace-members-invite")).toBeEnabled())
    fireEvent.click(await screen.findByTestId("workspace-member-leave-usr_ada"))
    expect(await screen.findByTestId("workspace-leave-dialog")).toHaveTextContent("adminBody")
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("toast.leftSeat"))
    expect(client.leaveWorkspace).toHaveBeenCalledTimes(1)
    expect(onLeft).not.toHaveBeenCalled()
  })

  function managerDeps(client: Record<string, jest.Mock>, refresh = jest.fn(async () => null)) {
    const context: CurrentCollabContext = {
      localAccountId: getActiveAccountId(),
      orgId: ORG,
      userId: "usr_ada",
      // The ownerless-conversations section reads on mount for an org admin.
      client: {
        listOwnerlessSessions: jest.fn(async () => []),
        listAccessRequests: jest.fn(async () => ({ requests: [], total: 0, nextCursor: null })),
        getMemberResources: async () => ({
          storageActive: true,
          sealedStorage: [],
          activeRuns: 0,
          runGrants: 0,
          services: [],
        }),
        listAccessReviews: jest.fn(async () => ({
          periodDays: null,
          items: [],
          total: 0,
          nextCursor: null,
          elsewhere: [],
        })),
        seatReminderDays: jest.fn(async () => 7),
        ...client,
      } as unknown as CurrentCollabContext["client"],
    }
    return {
      resolveContext: async () => context,
      registry: { get: async () => ({ userId: "usr_ada", orgId: ORG }) as never },
      refresh,
    }
  }

  /**
   * The controls belong to a maintainer. They never appear on the reader's
   * own row, and offboarding is an org power that needs an org seat to take.
   * An admin reaches plain members only, so it gets no org-role picker: the
   * only role it may give a member is the one they already hold (F23).
   */
  it("gives a maintainer role, remove and offboard controls on everybody but themselves", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
        { userId: "usr_gus", displayName: "Gus", role: "viewer", orgMember: false },
      ],
      now: 1,
    })
    const client = {
      removeWorkspaceMember: jest.fn(async () => undefined),
      offboardOrgMember: jest.fn(async () => undefined),
      changeWorkspaceMemberRole: jest.fn(async () => undefined),
    }
    const refresh = jest.fn(async () => null)
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client, refresh)} />)

    expect(await screen.findByTestId("workspace-member-role-usr_cleo")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-role-usr_ada")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-member-offboard-usr_cleo")).toBeInTheDocument()
    // A guest holds no org seat, so there is nothing to offboard them from.
    expect(screen.queryByTestId("workspace-member-offboard-usr_gus")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-member-remove-usr_gus")).toBeInTheDocument()
    const invite = screen.getByTestId("workspace-members-invite")
    await waitFor(() => expect(invite).not.toBeDisabled())

    // Nothing is sent on the tap itself: it asks first, naming what is lost.
    fireEvent.click(screen.getByTestId("workspace-member-remove-usr_cleo"))
    expect(await screen.findByTestId("workspace-member-confirm")).toHaveTextContent(
      "confirmRemoveTitle"
    )
    expect(client.removeWorkspaceMember).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("workspace-member-confirm-action"))
    await waitFor(() =>
      expect(client.removeWorkspaceMember).toHaveBeenCalledWith(
        ORG,
        WORKSPACE,
        "usr_cleo",
        "reason.removed"
      )
    )
    expect(refresh).toHaveBeenCalledWith(getActiveAccountId())

    fireEvent.click(screen.getByTestId("workspace-member-offboard-usr_cleo"))
    expect(await screen.findByTestId("workspace-member-confirm")).toHaveTextContent(
      "confirmOffboardBody"
    )
    expect(client.offboardOrgMember).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("workspace-member-confirm-action"))
    await waitFor(() =>
      expect(client.offboardOrgMember).toHaveBeenCalledWith(ORG, "usr_cleo", "reason.offboarded")
    )
    expect(toast.success).toHaveBeenCalledWith("toast.offboarded")

    // The row wraps instead of squeezing: the controls travel as one group
    // that can drop below the name, and the name keeps a floor of its own.
    const row = screen.getByTestId("workspace-member-usr_cleo")
    expect(row).toHaveClass("flex-wrap")
    const controls = screen.getByTestId("workspace-member-role-usr_cleo").parentElement!
    expect(controls).toHaveClass("ml-auto", "shrink-0")
    expect(screen.queryByTestId("workspace-member-org-role-usr_cleo")).not.toBeInTheDocument()
    expect(controls).toContainElement(screen.getByTestId("workspace-member-remove-usr_cleo"))
    expect(controls).toContainElement(screen.getByTestId("workspace-member-offboard-usr_cleo"))
    expect(within(row).getByText("Cleo")).toHaveClass("min-w-24")
    expect(controls).not.toContainElement(within(row).getByText("Cleo"))

    // The live sections and the dialog are mounted for a manager.
    expect(screen.getByTestId("workspace-invitations")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-membership-audit")).toBeInTheDocument()
    fireEvent.click(invite)
    expect(await screen.findByTestId("workspace-invite-dialog")).toBeInTheDocument()
  })

  /**
   * Ownership moves through the server's one-transaction route, offered only
   * to an owner, never on their own row, a guest's, or another owner's.
   */
  it("lets an owner hand the org over in one step, asking what they become", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    await putOrgMembership({ orgId: ORG, userId: "usr_bo", role: "owner", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_bo", displayName: "Bo", role: "member", orgMember: true, orgRole: "owner" },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
        { userId: "usr_gus", displayName: "Gus", role: "viewer", orgMember: false },
      ],
      now: 1,
    })
    const client = { transferOrgOwnership: jest.fn(async () => undefined) }
    const refresh = jest.fn(async () => null)
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client, refresh)} />)

    const transfer = await screen.findByTestId("workspace-member-transfer-usr_cleo")
    expect(screen.queryByTestId("workspace-member-transfer-usr_ada")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-transfer-usr_gus")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-transfer-usr_bo")).not.toBeInTheDocument()

    fireEvent.click(transfer)
    // The test translator returns bare keys, so the dialog reads its own.
    expect(await screen.findByTestId("workspace-transfer-ownership")).toHaveTextContent("title")
    expect(client.transferOrgOwnership).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("workspace-transfer-confirm"))
    await waitFor(() =>
      expect(client.transferOrgOwnership).toHaveBeenCalledWith(ORG, {
        toUserId: "usr_cleo",
        previousOwnerRole: "admin",
        reason: "reason.ownershipTransferred",
      })
    )
    expect(toast.success).toHaveBeenCalledWith("toast.ownershipTransferred")
    expect(refresh).toHaveBeenCalled()
  })

  it("never offers org changes or transfer on a roster that no longer discloses roles", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    const member = {
      userId: "usr_cleo",
      displayName: "Cleo",
      role: "member" as const,
      orgMember: true,
    }
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ ...member, orgRole: "member" }],
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)
    fireEvent.click(await screen.findByTestId("workspace-member-transfer-usr_cleo"))
    expect(await screen.findByTestId("workspace-transfer-confirm")).toBeVisible()
    await act(async () => {
      await replaceWorkspaceRoster({ workspaceId: WORKSPACE, orgId: ORG, members: [member] })
    })
    expect(await screen.findByText("unknownOrgRole")).toBeVisible()
    expect(screen.queryByTestId("workspace-transfer-confirm")).toBeNull()
    expect(screen.queryByTestId("workspace-member-org-role-usr_cleo")).toBeNull()
    expect(screen.queryByTestId("workspace-member-transfer-usr_cleo")).toBeNull()
    expect(screen.queryByTestId("workspace-member-offboard-usr_cleo")).toBeNull()
    expect(screen.queryByTestId("workspace-member-guest-usr_cleo")).toBeNull()
  })

  it("does not offer the handover to an admin who is not an owner", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
      ],
      now: 1,
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)
    expect(await screen.findByTestId("workspace-member-role-usr_cleo")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-transfer-usr_cleo")).not.toBeInTheDocument()
  })

  it("changes a workspace seat and an org role through their selects", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    await putOrgMembership({ orgId: ORG, userId: "usr_cleo", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
      ],
      now: 1,
    })
    const client = {
      changeWorkspaceMemberRole: jest.fn(async () => undefined),
      setOrgMemberRole: jest.fn(async () => undefined),
    }
    const user = userEvent.setup()
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client)} />)

    await user.click(await screen.findByTestId("workspace-member-role-usr_cleo"))
    await user.click(await screen.findByRole("option", { name: "role.viewer" }))
    await waitFor(() =>
      expect(client.changeWorkspaceMemberRole).toHaveBeenCalledWith(ORG, WORKSPACE, "usr_cleo", {
        role: "viewer",
        reason: "reason.roleChanged",
      })
    )

    const orgRole = await screen.findByTestId("workspace-member-org-role-usr_cleo")
    expect(orgRole).toHaveTextContent("orgRole.member")
    await user.click(orgRole)
    await user.click(await screen.findByRole("option", { name: "orgRole.admin" }))
    await waitFor(() =>
      expect(client.setOrgMemberRole).toHaveBeenCalledWith(ORG, "usr_cleo", {
        role: "admin",
        reason: "reason.orgRoleChanged",
      })
    )
    expect(toast.success).toHaveBeenCalledWith("toast.orgRoleChanged")
  })

  it("says a seat is gone and re-pulls the list instead of seating the person again", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_cleo", displayName: "Cleo", role: "member", orgMember: true },
      ],
      now: 1,
    })
    const client = {
      changeWorkspaceMemberRole: jest.fn(async () => {
        throw new CollabError(409, "seat_changed", "seat_changed")
      }),
    }
    const refresh = jest.fn(async () => null)
    const user = userEvent.setup()
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client, refresh)} />)
    await user.click(await screen.findByTestId("workspace-member-role-usr_cleo"))
    await user.click(await screen.findByRole("option", { name: "role.viewer" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("toast.failed", {
        description: "errors.seatChanged",
      })
    )
    expect(refresh).toHaveBeenCalledWith("local_acct_a")
    expect(toast.success).not.toHaveBeenCalled()
  })

  /** `org.admins.manage` is the owner's: an admin never touches an admin or owner (F23). */
  it("gives an admin no org controls on another admin's or an owner's row", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await putOrgMembership({ orgId: ORG, userId: "usr_bo", role: "admin", now: 1 })
    await putOrgMembership({ orgId: ORG, userId: "usr_oz", role: "owner", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_bo", displayName: "Bo", role: "member", orgMember: true, orgRole: "admin" },
        { userId: "usr_oz", displayName: "Oz", role: "member", orgMember: true, orgRole: "owner" },
      ],
      now: 1,
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)

    // The workspace seat is still theirs to manage: an admin traverses it.
    expect(await screen.findByTestId("workspace-member-role-usr_bo")).toBeInTheDocument()
    for (const userId of ["usr_bo", "usr_oz"]) {
      expect(screen.queryByTestId(`workspace-member-org-role-${userId}`)).not.toBeInTheDocument()
      expect(screen.queryByTestId(`workspace-member-offboard-${userId}`)).not.toBeInTheDocument()
    }
  })

  /** Only an org manager traversing into the workspace makes or unmakes a maintainer (F23). */
  it("lets a maintainer who is a plain org member manage seats below maintainer only", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
        { userId: "usr_max", displayName: "Max", role: "maintainer", orgMember: true },
      ],
      now: 1,
    })
    const user = userEvent.setup()
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)

    await user.click(await screen.findByTestId("workspace-member-role-usr_cleo"))
    expect(await screen.findByRole("option", { name: "role.viewer" })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "role.maintainer" })).not.toBeInTheDocument()
    await user.keyboard("{Escape}")
    expect(screen.getByTestId("workspace-member-remove-usr_cleo")).toBeInTheDocument()
    // Another maintainer is out of reach, and so are org roles.
    expect(screen.queryByTestId("workspace-member-role-usr_max")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-remove-usr_max")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-org-role-usr_cleo")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-offboard-usr_cleo")).not.toBeInTheDocument()
  })

  /** `workspace.members.manage` has `guestAllowed: false`: the seat alone is not enough (F23). */
  it("gives a guest holding a maintainer seat no member controls", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: false },
        { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: true },
      ],
      now: 1,
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)
    await screen.findByTestId("workspace-member-usr_cleo")
    const invite = screen.getByTestId("workspace-members-invite")
    await waitFor(() => expect(invite).toHaveAttribute("title", "unavailable.not-permitted"))
    expect(screen.queryByTestId("workspace-member-role-usr_cleo")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-remove-usr_cleo")).not.toBeInTheDocument()
  })

  /**
   * The refusal the server gives is the useful fact. It reaches the toast as
   * the description under a translated headline, read from the thrown error,
   * never from a state value captured before the click.
   */
  it("shows the server's refusal in the toast", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
      ],
      now: 1,
    })
    const client = {
      removeWorkspaceMember: jest.fn(async () => {
        throw new CollabError(409, "owners cannot be removed")
      }),
    }
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client)} />)
    fireEvent.click(await screen.findByTestId("workspace-member-remove-usr_cleo"))
    fireEvent.click(await screen.findByTestId("workspace-member-confirm-action"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("toast.failed", {
        description: "errors.server",
      })
    )
  })

  it("sends nothing when the confirmation is cancelled", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
      ],
      now: 1,
    })
    const client = { offboardOrgMember: jest.fn(async () => undefined) }
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client)} />)
    fireEvent.click(await screen.findByTestId("workspace-member-offboard-usr_cleo"))
    fireEvent.click(await screen.findByRole("button", { name: "cancel" }))
    await waitFor(() =>
      expect(screen.queryByTestId("workspace-member-confirm")).not.toBeInTheDocument()
    )
    expect(client.offboardOrgMember).not.toHaveBeenCalled()
  })

  it("refuses a plain member with the permission reason and no controls", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
      ],
      now: 1,
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)
    await screen.findByTestId("workspace-member-usr_cleo")
    const invite = screen.getByTestId("workspace-members-invite")
    await waitFor(() => expect(invite).toHaveAttribute("title", "unavailable.not-permitted"))
    expect(screen.queryByTestId("workspace-member-role-usr_cleo")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-member-remove-usr_cleo")).not.toBeInTheDocument()
  })

  /** A small roster does not need a filter, and a long one is unscannable without. */
  it("offers the role filter only once the roster stops being scannable", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 1,
    })
    const { unmount } = render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    await screen.findByTestId("workspace-member-usr_ada")
    expect(screen.queryByTestId("workspace-members-role-filter")).not.toBeInTheDocument()
    unmount()

    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: Array.from({ length: 9 }, (_, i) => ({
        userId: `usr_${i}`,
        displayName: `Person ${i}`,
        role: "member" as const,
        orgMember: true,
      })),
      now: 2,
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-members-role-filter")).toBeInTheDocument()
  })

  /**
   * Leaving is the reader's own path (F29): it sits on their row whatever
   * their seat, and the last maintainer names who takes over before the
   * server is asked.
   */
  it("lets the reader leave, asking the last maintainer for a successor", async () => {
    const user = userEvent.setup()
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          role: "member",
          orgMember: true,
          orgRole: "member",
        },
        { userId: "usr_gus", displayName: "Gus", role: "viewer", orgMember: false },
      ],
      now: 1,
    })
    const client = { leaveWorkspace: jest.fn(async () => undefined) }
    const refresh = jest.fn(async () => null)
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client, refresh)} />)

    expect(screen.queryByTestId("workspace-member-leave-usr_cleo")).not.toBeInTheDocument()
    fireEvent.click(await screen.findByTestId("workspace-member-leave-usr_ada"))
    expect(await screen.findByTestId("workspace-leave-dialog")).toHaveTextContent("title")
    const confirm = screen.getByTestId("workspace-leave-confirm")
    expect(confirm).toBeDisabled()

    await user.click(screen.getByTestId("workspace-leave-successor"))
    // The guest is not offered: a guest could not manage the roster.
    expect(screen.queryByRole("option", { name: "Gus" })).not.toBeInTheDocument()
    await user.click(await screen.findByRole("option", { name: "Cleo" }))
    await waitFor(() => expect(screen.getByTestId("workspace-leave-confirm")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))

    await waitFor(() =>
      expect(client.leaveWorkspace).toHaveBeenCalledWith(ORG, WORKSPACE, {
        successorUserId: "usr_cleo",
        reason: "reason.left",
      })
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("toast.left"))
    expect(refresh).toHaveBeenCalled()
  })

  it("explains the server's last-maintainer refusal", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true },
        { userId: "usr_cleo", displayName: "Cleo", role: "maintainer", orgMember: true },
      ],
      now: 1,
    })
    const client = {
      leaveWorkspace: jest.fn(async () => {
        throw new CollabError(409, "last_maintainer", "last_maintainer")
      }),
    }
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client)} />)
    fireEvent.click(await screen.findByTestId("workspace-member-leave-usr_ada"))
    // A plain member owes no successor: the dialog asks for nothing more.
    expect(await screen.findByTestId("workspace-leave-dialog")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-leave-successor")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("toast.failed", {
        description: "errors.lastMaintainer",
      })
    )
    expect(client.leaveWorkspace).toHaveBeenCalledWith(ORG, WORKSPACE, { reason: "reason.left" })
    // Still open: nothing happened, so the reader can cancel or retry.
    expect(screen.getByTestId("workspace-leave-dialog")).toBeInTheDocument()
  })

  it("retries reading a failed reminder preference without saving the default", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      orgId: ORG,
      workspaceId: WORKSPACE,
      now: 1,
      members: [
        {
          userId: "usr_ada",
          displayName: "Ada",
          role: "maintainer",
          orgMember: true,
          expiresAt: +new Date(2026, 11, 26),
        },
      ],
    })
    const seatReminderDays = jest.fn(async () => 14).mockRejectedValueOnce(new Error("offline"))
    render(
      <WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({ seatReminderDays })} />
    )
    fireEvent.click(await screen.findByRole("button", { name: "renewal.retryLoad" }))
    expect(await screen.findByText("renewal.self")).toBeVisible()
    expect(seatReminderDays.mock.calls).toEqual([[ORG], [ORG]])
  })

  it("reminds holders and shows managers only seats due within the chosen period", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const seats = [
      {
        userId: "usr_ada",
        displayName: "Ada",
        role: "maintainer" as const,
        orgMember: true,
        expiresAt: +new Date(2026, 11, 16),
      },
      {
        userId: "usr_gus",
        displayName: "Gus",
        role: "viewer" as const,
        orgMember: false,
        expiresAt: +new Date(2026, 11, 23),
      },
      {
        userId: "usr_end",
        displayName: "Ended",
        role: "viewer" as const,
        orgMember: false,
        expiresAt: +new Date(2026, 11, 12),
      },
    ]
    await replaceWorkspaceRoster({ orgId: ORG, workspaceId: WORKSPACE, members: seats, now: 1 })
    const seatReminderDays = jest.fn(async (_org: string, days?: number) => days ?? 7)
    render(
      <WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({ seatReminderDays })} />
    )
    expect(await screen.findByText("renewal.self")).toBeVisible()
    await waitFor(() => expect(seatReminderDays).toHaveBeenCalledWith(ORG))
    expect(screen.queryByTestId("workspace-member-usr_end")).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByRole("combobox", { name: "renewal.lead" }))
    await user.click((await screen.findAllByRole("option", { name: "renewal.window" }))[2]!)
    await waitFor(() => expect(seatReminderDays).toHaveBeenCalledWith(ORG, 14))
    fireEvent.click(await screen.findByRole("button", { name: "renewal.show" }))
    expect(screen.getByTestId("workspace-member-renew-usr_gus")).toBeVisible()
    expect(screen.queryByTestId("workspace-member-usr_end")).toBeNull()
    expect(screen.queryByTestId("workspace-member-usr_ada")).toBeNull()
    await act(async () => {
      await replaceWorkspaceRoster({
        orgId: ORG,
        workspaceId: WORKSPACE,
        members: [{ ...seats[1]!, expiresAt: +new Date(2027, 6, 1) }],
        now: 2,
      })
    })
    await waitFor(() => expect(screen.queryByText("renewal.self")).toBeNull())
    expect(screen.queryByRole("button", { name: "renewal.show" })).toBeNull()
  })

  /** F06: a seat's end shows on its row, and a manager renews it there. */
  it("shows when a seat ends and lets a manager renew it", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        {
          userId: "usr_gus",
          displayName: "Gus",
          role: "viewer",
          orgMember: false,
          expiresAt: Date.UTC(2030, 0, 4),
        },
      ],
      now: 1,
    })
    const client = { setWorkspaceSeatExpiry: jest.fn(async () => undefined) }
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client)} />)
    expect(await screen.findByTestId("workspace-member-seat-end-usr_gus")).toHaveTextContent(
      "seatEnds"
    )
    expect(screen.queryByTestId("workspace-member-seat-end-usr_ada")).not.toBeInTheDocument()
    const renew = await screen.findByTestId("workspace-member-renew-usr_gus")
    expect(screen.queryByTestId("workspace-member-renew-usr_ada")).not.toBeInTheDocument()
    fireEvent.click(renew)
    expect(await screen.findByTestId("workspace-renew-seat")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    await waitFor(() =>
      expect(client.setWorkspaceSeatExpiry).toHaveBeenCalledWith(ORG, WORKSPACE, "usr_gus", {
        expiresAt: expect.any(Number),
        expectedExpiresAt: Date.UTC(2030, 0, 4),
        reason: "reason.seatRenewed",
      })
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("toast.seatRenewed"))
  })

  const seatedGuest = (expiresAt: number | undefined) =>
    replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_gus", displayName: "Gus", role: "viewer", orgMember: false, expiresAt },
      ],
      now: 1,
    })

  it("asks again against the current end when somebody else changed it meanwhile (M01)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await seatedGuest(Date.UTC(2030, 0, 4))
    const longer = Date.UTC(2031, 0, 1)
    const client = {
      setWorkspaceSeatExpiry: jest
        .fn()
        .mockRejectedValueOnce(new CollabError(409, "seat_expiry_changed", "seat_expiry_changed"))
        .mockResolvedValueOnce(undefined),
    }
    // What the refresh after the refusal pulls.
    const refresh = jest.fn(async () => {
      await seatedGuest(longer)
      return null
    })
    render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps(client, refresh)} />)
    fireEvent.click(await screen.findByTestId("workspace-member-renew-usr_gus"))
    fireEvent.click(await screen.findByTestId("workspace-renew-seat-confirm"))
    expect(await screen.findByTestId("workspace-renew-changed")).toBeVisible()
    expect(toast.success).not.toHaveBeenCalledWith("toast.seatRenewed")
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    await waitFor(() =>
      expect(client.setWorkspaceSeatExpiry).toHaveBeenLastCalledWith(
        ORG,
        WORKSPACE,
        "usr_gus",
        expect.objectContaining({ expectedExpiresAt: longer })
      )
    )
    await waitFor(() => expect(screen.queryByTestId("workspace-renew-seat")).toBeNull())
  })

  it.each(["archived", "retired"] as const)(
    "offers no seat change or invitation in a %s workspace, but still removal and leaving (M07)",
    async (state) => {
      await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
      await seatedGuest(undefined)
      await replaceCollabWorkspaces(ORG, [
        {
          id: WORKSPACE,
          orgId: ORG,
          name: "W",
          createdAt: 1,
          updatedAt: 1,
          fetchedAt: 1,
          state,
        },
      ])
      render(<WorkspaceMembers workspaceId={WORKSPACE} adminDeps={managerDeps({})} />)
      expect(await screen.findByTestId("workspace-member-remove-usr_gus")).toBeEnabled()
      expect(await screen.findByTestId("workspace-members-invite-reason")).toHaveTextContent(
        state === "archived" ? "errors.workspaceArchived" : "errors.workspaceRetired"
      )
      expect(screen.getByTestId("workspace-members-invite")).toBeDisabled()
      expect(screen.queryByTestId("workspace-member-renew-usr_gus")).toBeNull()
      expect(screen.queryByTestId("workspace-member-role-usr_gus")).toBeNull()
      expect(screen.getByTestId("workspace-member-leave-usr_ada")).toBeEnabled()

      // Restoring it brings them back without reopening the page.
      await act(async () => {
        await replaceCollabWorkspaces(ORG, [
          { id: WORKSPACE, orgId: ORG, name: "W", createdAt: 1, updatedAt: 2, fetchedAt: 2 },
        ])
      })
      expect(await screen.findByTestId("workspace-member-renew-usr_gus")).toBeVisible()
      expect(screen.getByTestId("workspace-members-invite")).toBeEnabled()
    }
  )

  it("does not show another workspace's members", async () => {
    await replaceWorkspaceRoster({
      workspaceId: "proj_other",
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "member", orgMember: true }],
      now: 1,
    })

    render(<WorkspaceMembers workspaceId={WORKSPACE} />)
    expect(await screen.findByTestId("workspace-members-empty")).toBeInTheDocument()
  })
})

describe("initialsFor", () => {
  it("takes one letter from each of the first two words", () => {
    expect(
      initialsFor({
        membership: { id: "m", workspaceId: "w", userId: "usr_x", role: "member" } as never,
        user: { id: "usr_x", displayName: "Ada Lovelace" } as never,
        guest: false,
      })
    ).toBe("AL")
  })

  /**
   * The projection can hold a membership without the person, so the fallback
   * has to work on a raw id. The `usr_` prefix is on every one of them and
   * would make every avatar read "US".
   */
  it("falls back to the id with its prefix stripped", () => {
    expect(
      initialsFor({
        membership: { id: "m", workspaceId: "w", userId: "usr_cleo", role: "viewer" } as never,
        guest: true,
      })
    ).toBe("CL")
  })
})
