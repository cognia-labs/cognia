/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"

import { CollabError, type CollabOrgRoster } from "@/lib/collab/client"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${Object.values(values).join(",")}` : key
    t.has = () => true
    return t
  },
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { putOrgMembership } from "@/lib/db/identity"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { __resetOrgCapabilitiesCacheForTesting } from "@/hooks/collab/use-org-capabilities"

import { OrganizationPeopleSection, filterRoster } from "./organization-people-section"

const ORG = "org_acme"

function roster(overrides: Partial<CollabOrgRoster> = {}): CollabOrgRoster {
  return {
    people: [
      {
        userId: "usr_gus",
        displayName: "Gus",
        seats: [
          { workspaceId: "proj_1", workspaceName: "Mercury", role: "viewer", expiresAt: 7_000 },
        ],
        ownedConversations: 0,
      },
      {
        userId: "usr_cleo",
        displayName: "Cleo",
        orgRole: "member",
        seats: [{ workspaceId: "proj_1", workspaceName: "Mercury", role: "maintainer" }],
        ownedConversations: 2,
      },
      { userId: "usr_ada", displayName: "Ada", orgRole: "admin", seats: [], ownedConversations: 0 },
      {
        userId: "usr_owen",
        displayName: "Owen",
        orgRole: "owner",
        seats: [],
        ownedConversations: 0,
      },
    ],
    pendingHandovers: [],
    truncated: false,
    ...overrides,
  }
}

function deps(client: Record<string, jest.Mock>, refresh = jest.fn(async () => null)) {
  const context: CurrentCollabContext = {
    localAccountId: getActiveAccountId(),
    orgId: ORG,
    userId: "usr_ada",
    client: client as unknown as CurrentCollabContext["client"],
  }
  return {
    resolveContext: async () => context,
    registry: { get: async () => ({ userId: "usr_ada", orgId: ORG }) as never },
    refresh,
  }
}

describe("filterRoster", () => {
  it("orders owners, admins, members, then guests, and searches names, ids and workspaces", () => {
    const people = roster().people
    expect(filterRoster(people, "").map((p) => p.userId)).toEqual([
      "usr_owen",
      "usr_ada",
      "usr_cleo",
      "usr_gus",
    ])
    expect(filterRoster(people, "mercury").map((p) => p.userId)).toEqual(["usr_cleo", "usr_gus"])
    expect(filterRoster(people, "USR_OW").map((p) => p.userId)).toEqual(["usr_owen"])
    expect(filterRoster(people, "nobody")).toEqual([])
  })
})

describe("OrganizationPeopleSection", () => {
  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    __resetOrgCapabilitiesCacheForTesting()
    jest.clearAllMocks()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("lists everyone with their standing, seats and owned conversations for an admin", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = { listOrgRoster: jest.fn(async () => roster()) }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)

    const cleo = await screen.findByTestId("org-person-usr_cleo")
    expect(client.listOrgRoster).toHaveBeenCalledWith(ORG, expect.objectContaining({}))
    const rows = screen.getAllByTestId(/^org-person-usr_/)
    expect(rows.map((row) => row.dataset.testid)).toEqual([
      "org-person-usr_owen",
      "org-person-usr_ada",
      "org-person-usr_cleo",
      "org-person-usr_gus",
    ])
    expect(within(cleo).getByText("seat:Mercury,role.maintainer")).toBeInTheDocument()
    // F06: a seat's end rides on its badge.
    expect(
      within(screen.getByTestId("org-person-usr_gus")).getByText(
        "seat:Mercury,role.viewer · seatEnds:date(7000)"
      )
    ).toBeInTheDocument()
    expect(screen.getByTestId("org-person-owned-usr_cleo")).toHaveTextContent(
      "ownedConversations:2"
    )
    expect(screen.getByTestId("org-person-standing-usr_gus")).toHaveTextContent("guest")
    expect(screen.getByTestId("org-person-no-seats-usr_owen")).toBeInTheDocument()
    // An admin offboards plain members only, never an owner or a guest, and
    // hands nothing over: transfer is the owner's.
    expect(screen.getByTestId("org-person-offboard-usr_cleo")).toBeInTheDocument()
    expect(screen.queryByTestId("org-person-offboard-usr_owen")).not.toBeInTheDocument()
    expect(screen.queryByTestId("org-person-offboard-usr_gus")).not.toBeInTheDocument()
    expect(screen.queryByTestId("org-person-offboard-usr_ada")).not.toBeInTheDocument()
    expect(screen.queryByTestId("org-person-transfer-usr_cleo")).not.toBeInTheDocument()
  })

  it("offboards after a confirmation that names what is handed on, then re-reads", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () => roster()),
      offboardOrgMember: jest.fn(async () => undefined),
    }
    const refresh = jest.fn(async () => null)
    render(<OrganizationPeopleSection adminDeps={deps(client, refresh)} />)

    fireEvent.click(await screen.findByTestId("org-person-offboard-usr_cleo"))
    expect(await screen.findByTestId("org-person-offboard-confirm")).toHaveTextContent(
      "offboardHandsOn:2"
    )
    expect(client.offboardOrgMember).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("org-person-offboard-confirm-action"))
    await waitFor(() =>
      expect(client.offboardOrgMember).toHaveBeenCalledWith(ORG, "usr_cleo", "reason.offboarded")
    )
    expect(toast.success).toHaveBeenCalledWith("toast.offboarded")
    expect(refresh).toHaveBeenCalled()
    await waitFor(() => expect(client.listOrgRoster).toHaveBeenCalledTimes(2))
  })

  it("lets an owner hand the org to a member from this page", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () => roster()),
      transferOrgOwnership: jest.fn(async () => undefined),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)

    fireEvent.click(await screen.findByTestId("org-person-transfer-usr_cleo"))
    expect(screen.queryByTestId("org-person-transfer-usr_owen")).not.toBeInTheDocument()
    expect(screen.queryByTestId("org-person-transfer-usr_gus")).not.toBeInTheDocument()
    fireEvent.click(await screen.findByTestId("workspace-transfer-confirm"))
    await waitFor(() =>
      expect(client.transferOrgOwnership).toHaveBeenCalledWith(ORG, {
        toUserId: "usr_cleo",
        previousOwnerRole: "admin",
        reason: "reason.ownershipTransferred",
      })
    )
    // An owner may also change roles: the member's row carries the picker.
    expect(screen.getByTestId("org-person-role-usr_cleo")).toBeInTheDocument()
  })

  it("lists the conversations waiting for a new owner", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () =>
        roster({
          pendingHandovers: [
            {
              sessionId: "ses_1",
              workspaceId: "proj_1",
              status: "active",
              createdByUserId: "usr_cleo",
              memberCount: 3,
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        })
      ),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    const handovers = await screen.findByTestId("org-people-handovers")
    expect(handovers).toHaveTextContent("Mercury")
    expect(handovers).toHaveTextContent("handoverRow:Cleo,3")
  })

  it("says the page is for owners and admins instead of reading the roster", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    const client = { listOrgRoster: jest.fn(async () => roster()) }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    expect(await screen.findByTestId("org-people-not-permitted")).toBeInTheDocument()
    expect(client.listOrgRoster).not.toHaveBeenCalled()
  })

  it("says why when no collaboration server is available", async () => {
    render(
      <OrganizationPeopleSection
        adminDeps={{ resolveContext: async () => null, registry: { get: async () => null } }}
      />
    )
    expect(await screen.findByTestId("org-people-unavailable")).toHaveTextContent(
      "unavailable.not-signed-in"
    )
  })

  it("shows the server's refusal when the roster cannot be read", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () => {
        throw new CollabError(403, "forbidden")
      }),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    expect(await screen.findByText("errors.forbidden")).toBeInTheDocument()
    expect(screen.getByText("loadFailed")).toBeInTheDocument()
  })

  it("clears stale rows and closes open destructive dialogs when org/user scope switches (F17/F04)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    await putOrgMembership({ orgId: "org_beta", userId: "usr_ada", role: "owner", now: 1 })
    let resolveBeta!: (value: ReturnType<typeof roster>) => void
    const clientA = {
      listOrgRoster: jest.fn(async () => roster()),
    }
    const clientB = {
      baseUrl: "https://collab-b.test",
      listOrgRoster: jest.fn(
        () =>
          new Promise<ReturnType<typeof roster>>((resolve) => {
            resolveBeta = resolve
          })
      ),
    }
    const { rerender } = render(<OrganizationPeopleSection adminDeps={deps(clientA)} />)
    expect(await screen.findByTestId("org-person-usr_cleo")).toBeInTheDocument()
    // Open offboard confirmation for Cleo in org A.
    fireEvent.click(screen.getByTestId("org-person-offboard-usr_cleo"))
    expect(await screen.findByTestId("org-person-offboard-confirm")).toBeInTheDocument()

    // Switch to org B (different server + org): stale rows and confirm dialog must disappear immediately.
    rerender(
      <OrganizationPeopleSection
        adminDeps={{
          resolveContext: async () => ({
            client: clientB as never,
            orgId: "org_beta",
            userId: "usr_ada",
            localAccountId: "acct_1",
          }),
          registry: {
            get: async () =>
              ({ id: "acct_1", cloud: { orgId: "org_beta", userId: "usr_ada" } }) as never,
          },
        }}
      />
    )
    await waitFor(() => {
      expect(screen.queryByTestId("org-person-usr_cleo")).not.toBeInTheDocument()
      expect(screen.queryByTestId("org-person-offboard-confirm")).not.toBeInTheDocument()
    })
    resolveBeta(
      roster({
        people: [
          {
            userId: "usr_ada",
            displayName: "Ada",
            orgRole: "owner",
            seats: [],
            ownedConversations: 0,
          },
        ],
      })
    )
    expect(await screen.findByTestId("org-person-usr_ada")).toBeInTheDocument()
  })
})
