/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"

import { CollabError, type CollabOrgRoster } from "@/lib/collab/client"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({ useSharedChatEnabled: () => true }))
jest.mock("next-intl", () => ({
  useNow: () => new Date(5000),
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${Object.values(values).join(",")}` : key
    t.has = () => true
    return t
  },
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { publishCollabAccessSignal } from "@/lib/collab/feed"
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
          { workspaceId: "proj_old", workspaceName: "Expired", role: "viewer", expiresAt: 1 },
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
    truncated: false,
    ...overrides,
  }
}

function deps(client: Record<string, jest.Mock>, refresh = jest.fn(async () => null)) {
  const context: CurrentCollabContext = {
    localAccountId: getActiveAccountId(),
    orgId: ORG,
    userId: "usr_ada",
    client: {
      listAccessRequests: jest.fn(async () => ({ requests: [], total: 0, nextCursor: null })),
      getMemberResources: async () => ({
        storageActive: true,
        sealedStorage: [],
        activeRuns: 0,
        runGrants: 0,
        services: [],
        activeServicesTotal: 0,
        pausedServicesTotal: 0,
      }),
      listDepartures: async () => ({
        sealedStorage: [],
        pausedServices: [],
        sealedStorageTotal: 0,
        pausedServicesTotal: 0,
        nextCursor: null,
      }),
      getExecutionCapacity: async () => ({
        limits: null,
        held: { runs: 0 },
        members: [],
        nextCursor: null,
      }),
      listAccessReviews: jest.fn(async () => ({
        periodDays: null,
        items: [],
        total: 0,
        nextCursor: null,
        elsewhere: [],
      })),
      listOwnerlessSessions: jest.fn(async () => []),
      ...client,
    } as unknown as CurrentCollabContext["client"],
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
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetOrgCapabilitiesCacheForTesting()
    jest.clearAllMocks()
  })

  it("allows a reviewed group mapping to change before its first user joins", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const reviewDirectory = jest.fn(async () => ({
      configured: true,
      plan: "empty",
      users: 0,
      groups: 1,
      mappingChanges: 1,
      mappingDetails: [
        {
          groupId: "g1",
          groupName: "Ops",
          workspaceId: "proj_1",
          workspaceName: "Mercury",
          oldRole: null,
          newRole: "maintainer",
        },
      ],
      unmapped: [],
      changes: [],
    }))
    const client = { listOrgRoster: jest.fn(async () => roster()), reviewDirectory }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByRole("button", { name: "directory.preview" }))
    // Nobody is in the group yet, so only its mapping says what will happen (M09).
    expect(await screen.findByTestId("directory-mapping-changes")).toHaveTextContent(
      "directory.mappingDetail:Ops,Mercury,directory.noMapping,role.maintainer"
    )
    fireEvent.click(await screen.findByRole("button", { name: "directory.apply" }))
    await waitFor(() => expect(reviewDirectory).toHaveBeenCalledWith(ORG, "empty"))
  })
  it("previews and applies only the directory plan that was reviewed", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const reviewDirectory = jest.fn(async () => ({
      configured: true,
      plan: "p1",
      mappingChanges: 1,
      mappingDetails: [],
      users: 2,
      groups: 1,
      unmapped: ["Ops"],
      changes: [{ user: "usr_gus", operation: "update", updates: { Mercury: "viewer" } }],
    }))
    const client = { listOrgRoster: jest.fn(async () => roster()), reviewDirectory }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    await screen.findByTestId("org-person-usr_cleo")
    fireEvent.click(await screen.findByRole("button", { name: "directory.preview" }))
    await waitFor(() => expect(reviewDirectory).toHaveBeenCalled())
    expect(await screen.findByText(/directory.unmapped:Ops/)).toBeVisible()
    expect(screen.getByText("directory.mappingChanges:1")).toBeVisible()
    expect(reviewDirectory).toHaveBeenCalledWith(ORG, undefined)
    fireEvent.click(screen.getByRole("button", { name: "directory.apply" }))
    await waitFor(() => expect(reviewDirectory).toHaveBeenCalledWith(ORG, "p1"))
    expect(await screen.findByText("directory.applied:1,1")).toBeVisible()
    expect(screen.queryByRole("button", { name: "directory.apply" })).toBeNull()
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
    expect(screen.queryByText(/seat:Expired/)).toBeNull()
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

  it("shows directory-managed leave without offering a local resume", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () =>
        roster({
          people: [{ ...roster().people[1]!, pausedAt: 42, pausedByDirectory: true }],
        })
      ),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    expect(await screen.findByText("directoryPaused")).toBeVisible()
    expect(screen.queryByRole("button", { name: "resumeMember:Cleo" })).toBeNull()
  })

  it("shows what else pausing ends before it can be confirmed (M02)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    let answer!: (resources: object) => void
    const getMemberResources = jest.fn(
      () => new Promise<object>((resolve) => (answer = resolve))
    ) as jest.Mock
    const setOrgMemberPaused = jest.fn(async () => undefined)
    render(
      <OrganizationPeopleSection
        adminDeps={deps({
          listOrgRoster: jest.fn(async () => roster()),
          getMemberResources,
          setOrgMemberPaused,
        })}
      />
    )
    fireEvent.click(await screen.findByRole("button", { name: "pauseMember:Cleo" }))
    const dialog = await screen.findByRole("alertdialog")
    const pause = within(dialog).getByRole("button", { name: "pause" })
    expect(pause).toBeDisabled()
    expect(getMemberResources).toHaveBeenCalledWith(ORG, "usr_cleo", {
      signal: expect.any(AbortSignal),
    })
    await act(async () =>
      answer({ storageActive: true, sealedStorage: [], activeRuns: 1, runGrants: 0, services: [] })
    )
    expect(within(dialog).getByTestId("standing-impact")).toHaveTextContent(
      "impact.runs:1impact.storage"
    )
    expect(pause).toBeEnabled()
    fireEvent.click(pause)
    await waitFor(() => expect(setOrgMemberPaused).toHaveBeenCalled())
  })

  it("pauses after confirmation, shows retained seats and resumes without reassigning work", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    let paused = false
    const client = {
      listOrgRoster: jest.fn(async (_org: string, options: { pausedOnly?: boolean }) => {
        const people = roster().people.map((person) =>
          person.userId === "usr_cleo" && paused
            ? { ...person, pausedAt: 42, ownedConversations: 0 }
            : person
        )
        return roster({
          people: options.pausedOnly ? people.filter((person) => person.pausedAt != null) : people,
        })
      }),
      setOrgMemberPaused: jest.fn(
        async (_org: string, _user: string, input: { paused: boolean }) => {
          paused = input.paused
        }
      ),
    }
    const refresh = jest.fn(async () => null)
    render(<OrganizationPeopleSection adminDeps={deps(client, refresh)} />)
    fireEvent.click(await screen.findByRole("button", { name: "pauseMember:Cleo" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("pauseBody")
    expect(screen.getByRole("alertdialog")).toHaveTextContent("offboardHandsOn:2")
    expect(client.setOrgMemberPaused).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "pause" }))
    expect(await screen.findByText("pausedSince:date(42)")).toBeVisible()
    expect(screen.queryByTestId("org-person-transfer-usr_cleo")).toBeNull()
    expect(screen.queryByTestId("org-person-role-usr_cleo")).toBeNull()
    expect(screen.queryByRole("checkbox", { name: "assignPerson:Cleo" })).toBeNull()
    expect(client.setOrgMemberPaused).toHaveBeenCalledWith(ORG, "usr_cleo", {
      paused: true,
      reason: "reason.paused",
    })
    fireEvent.click(screen.getByRole("checkbox", { name: "pausedOnly" }))
    await waitFor(() =>
      expect(client.listOrgRoster).toHaveBeenLastCalledWith(
        ORG,
        expect.objectContaining({ pausedOnly: true })
      )
    )
    fireEvent.click(await screen.findByRole("button", { name: "resumeMember:Cleo" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("resumeBody")
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "resume" }))
    expect(await screen.findByText("noPaused")).toBeVisible()
    expect(client.setOrgMemberPaused).toHaveBeenLastCalledWith(ORG, "usr_cleo", {
      paused: false,
      reason: "reason.resumed",
    })
    expect(refresh).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole("checkbox", { name: "pausedOnly" }))
    expect(await screen.findByTestId("org-person-transfer-usr_cleo")).toBeInTheDocument()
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

  it("lists the conversations waiting for a new owner apart from the people search (K02)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const listOwnerlessSessions = jest.fn(async () => [
      {
        sessionId: "ses_1",
        workspaceId: "proj_1",
        status: "active",
        createdByUserId: "usr_cleo",
        memberCount: 3,
        createdAt: 1,
        updatedAt: 2,
      },
    ])
    const client = {
      listOrgRoster: jest.fn(async () => roster({ truncated: true })),
      listOwnerlessSessions,
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    const waiting = await screen.findByTestId("workspace-ownerless-sessions")
    await waitFor(() => expect(waiting).toHaveTextContent("Mercury"))
    expect(waiting).toHaveTextContent("ownerless.startedBy:Cleo")
    fireEvent.change(screen.getByTestId("org-people-search"), { target: { value: "Cleo" } })
    await waitFor(() => expect(client.listOrgRoster).toHaveBeenCalledTimes(2))
    expect(listOwnerlessSessions).toHaveBeenCalledTimes(1)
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
            client: {
              listAccessRequests: async () => ({ requests: [], total: 0, nextCursor: null }),
              getMemberResources: async () => ({
                storageActive: true,
                sealedStorage: [],
                activeRuns: 0,
                runGrants: 0,
                services: [],
              }),
              listDepartures: async () => ({
                sealedStorage: [],
                pausedServices: [],
                sealedStorageTotal: 0,
                pausedServicesTotal: 0,
                nextCursor: null,
              }),
              getExecutionCapacity: async () => ({
                limits: null,
                held: { runs: 0 },
                members: [],
                nextCursor: null,
              }),
              listAccessReviews: async () => ({
                periodDays: null,
                items: [],
                total: 0,
                nextCursor: null,
                elsewhere: [],
              }),
              listOwnerlessSessions: async () => [],
              ...clientB,
            } as never,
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
  it("drops the old cursor immediately while debouncing a new search", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest
        .fn()
        .mockResolvedValueOnce(roster({ truncated: true }))
        .mockResolvedValueOnce(roster({ people: [] })),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    await screen.findByRole("button", { name: "serverList.loadMore" })
    fireEvent.change(screen.getByRole("textbox", { name: "searchPlaceholder" }), {
      target: { value: "Changed" },
    })
    expect(screen.queryByRole("button", { name: "serverList.loadMore" })).toBeNull()
    await waitFor(() =>
      expect(client.listOrgRoster).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({ q: "Changed" })
      )
    )
  })
  it("continues after the last server id, then searches across the org without retaining old pages", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const last = { ...roster().people[1]!, userId: "usr_last", displayName: "Cleo" }
    const client = {
      listOrgRoster: jest
        .fn()
        .mockResolvedValueOnce(roster({ truncated: true }))
        .mockResolvedValueOnce(roster({ people: [last] }))
        .mockResolvedValueOnce(
          roster({ people: [{ ...last, userId: "usr_hidden", displayName: "Hidden" }] })
        ),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByRole("button", { name: "serverList.loadMore" }))
    expect(await screen.findByTestId("org-person-usr_last")).toBeVisible()
    expect(screen.getByTestId("org-person-usr_cleo")).toBeVisible()
    expect(client.listOrgRoster).toHaveBeenNthCalledWith(
      2,
      ORG,
      expect.objectContaining({ after: "usr_owen" })
    )
    fireEvent.change(screen.getByRole("textbox", { name: "searchPlaceholder" }), {
      target: { value: "Hidden" },
    })
    expect(await screen.findByTestId("org-person-usr_hidden")).toBeVisible()
    expect(client.listOrgRoster).toHaveBeenNthCalledWith(
      3,
      ORG,
      expect.objectContaining({ q: "Hidden" })
    )
    expect(screen.queryByTestId("org-person-usr_last")).not.toBeInTheDocument()
  })
  it("offers org invitations and audit without a workspace, and keeps small searches local", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = { listOrgRoster: jest.fn(async () => roster()) }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    await screen.findByTestId("org-person-usr_cleo")
    fireEvent.change(screen.getByTestId("org-people-search"), { target: { value: "Cleo" } })
    expect(screen.queryByTestId("org-person-usr_ada")).not.toBeInTheDocument()
    expect(client.listOrgRoster).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("workspace-membership-audit-toggle")).toBeVisible()
    expect(screen.getByTestId("workspace-invitations-toggle")).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "invite" }))
    expect(await screen.findByTestId("workspace-invite-dialog")).toBeVisible()
    expect(screen.queryByTestId("workspace-invite-scope")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-invite-seat-term")).not.toBeInTheDocument()
  })

  it("assigns selected people to active workspaces and lists the outcomes", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () => roster()),
      listWorkspaces: jest.fn(async () => [
        { id: "proj_1", name: "Mercury" },
        { id: "proj_2", name: "Mars" },
        { id: "old", name: "Venus", state: "retired" },
      ]),
      assignWorkspaceMembers: jest
        .fn()
        .mockResolvedValueOnce([
          { userId: "usr_cleo", status: "existing", role: "maintainer" },
          { userId: "usr_owen", status: "assigned", role: "viewer", expiresAt: 9 },
        ])
        .mockResolvedValueOnce([
          { userId: "usr_cleo", status: "assigned", role: "viewer", expiresAt: 9 },
          { userId: "usr_owen", status: "failed", reason: "member_paused" },
        ]),
    }
    const refresh = jest.fn(async () => null)
    render(<OrganizationPeopleSection adminDeps={deps(client, refresh)} />)
    fireEvent.click(await screen.findByRole("checkbox", { name: "assignPerson:Cleo" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "assignPerson:Owen" }))
    expect(screen.queryByRole("checkbox", { name: "assignPerson:Gus" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "assignOpen:2" }))
    fireEvent.click(await screen.findByRole("checkbox", { name: "Mercury" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Mars" }))
    expect(screen.queryByRole("checkbox", { name: "Venus" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "assignConfirm" }))
    expect(await screen.findByTestId("assign-existing")).toHaveTextContent(
      "assignSeat:Cleo,Mercury,role.maintainer"
    )
    expect(client.assignWorkspaceMembers).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("re-reads the same depth in place when somebody else's access changes (R05)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const [gus, cleo, ada, owen] = roster().people
    const first = roster({ people: [gus!, cleo!], truncated: true })
    const second = roster({ people: [ada!, owen!] })
    const answers = [first, second, first, second]
    const listOrgRoster = jest.fn(async () => answers.shift()!)
    render(<OrganizationPeopleSection adminDeps={deps({ listOrgRoster })} />)
    fireEvent.click(await screen.findByRole("button", { name: "serverList.loadMore" }))
    fireEvent.click(await screen.findByRole("checkbox", { name: "assignPerson:Owen" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "assignPerson:Cleo" }))
    // Another administrator paused Cleo and renamed Owen.
    answers[0] = roster({ people: [gus!, { ...cleo!, pausedAt: 4 }], truncated: true })
    answers[1] = roster({ people: [ada!, { ...owen!, displayName: "Owen B" }] })
    act(() =>
      publishCollabAccessSignal(getActiveAccountId(), {
        reason: "changed",
        entity: "membership",
        userId: "usr_cleo",
      })
    )
    // The list stays on screen while it is read again, both pages of it.
    expect(screen.getByTestId("org-person-usr_owen")).toBeVisible()
    expect(await screen.findByRole("checkbox", { name: "assignPerson:Owen B" })).toBeChecked()
    expect(listOrgRoster).toHaveBeenCalledTimes(4)
    expect(screen.getByRole("button", { name: "assignOpen:1" })).toBeVisible()
  })

  it("keeps the rows and says so when a re-read fails", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const listOrgRoster = jest
      .fn()
      .mockResolvedValueOnce(roster())
      .mockRejectedValueOnce(new CollabError(503, "down"))
    render(<OrganizationPeopleSection adminDeps={deps({ listOrgRoster })} />)
    await screen.findByTestId("org-person-usr_cleo")
    fireEvent.click(screen.getByTestId("org-people-refresh"))
    expect(await screen.findByText("refreshFailed")).toBeVisible()
    expect(screen.getByTestId("org-person-usr_cleo")).toBeVisible()
  })

  it("opens the access explanation for a person (G02)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listOrgRoster: jest.fn(async () => roster()),
      listWorkspaces: jest.fn(async () => []),
    }
    render(<OrganizationPeopleSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByTestId("org-person-explain-usr_gus"))
    expect(await screen.findByTestId("access-explanation")).toHaveTextContent("title:Gus")
  })
})
