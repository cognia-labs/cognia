/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { CollabConflictError, CollabError, type CollabWorkspace } from "@/lib/collab/client"

jest.mock("@/components/workspace/workspace-members", () => ({
  WorkspaceMembers: ({ workspaceId }: { workspaceId: string }) => <div>members-{workspaceId}</div>,
}))
jest.mock("@/components/workspace/workspace-activity", () => ({
  WorkspaceActivity: ({ workspaceId }: { workspaceId: string }) => (
    <div>activity-{workspaceId}</div>
  ),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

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

import { putOrgMembership } from "@/lib/db/identity"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { __resetOrgCapabilitiesCacheForTesting } from "@/hooks/collab/use-org-capabilities"

import {
  MAX_SHARED_WORKSPACE_NAME,
  OrganizationWorkspacesSection,
  orderSharedWorkspaces,
  stateAfterAction,
  validWorkspaceName,
  workspaceActionsFor,
} from "./organization-workspaces-section"

const ORG = "org_acme"

function workspace(overrides: Partial<CollabWorkspace>): CollabWorkspace {
  return { id: "proj_1", orgId: ORG, name: "Mercury", createdAt: 1, updatedAt: 1, ...overrides }
}

function list(): CollabWorkspace[] {
  return [
    workspace({ id: "proj_r", name: "Apollo", state: "retired", retiredAt: 5, purgeAfter: 9_000 }),
    workspace({ id: "proj_a", name: "Zeta" }),
    workspace({ id: "proj_x", name: "Beta", state: "archived", archivedAt: 3 }),
    // A server without lifecycle sends no state: it reads as active.
    workspace({ id: "proj_old", name: "Alpha" }),
  ]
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

describe("the shared workspace lifecycle helpers", () => {
  it("offer rename and archive only while active, retire until retired, restore after", () => {
    expect(workspaceActionsFor("active")).toEqual(["rename", "archive", "retire"])
    expect(workspaceActionsFor("archived")).toEqual(["restore", "retire"])
    expect(workspaceActionsFor("retired")).toEqual(["restore"])
  })

  it("order active, archived, then retired, each by name", () => {
    expect(orderSharedWorkspaces(list()).map((entry) => [entry.id, entry.state])).toEqual([
      ["proj_old", "active"],
      ["proj_a", "active"],
      ["proj_x", "archived"],
      ["proj_r", "retired"],
    ])
  })

  it("take a trimmed name within the server's limit and without control characters", () => {
    expect(validWorkspaceName("  Venus ")).toBe("Venus")
    expect(validWorkspaceName("   ")).toBeNull()
    expect(validWorkspaceName("x".repeat(MAX_SHARED_WORKSPACE_NAME))).not.toBeNull()
    expect(validWorkspaceName("x".repeat(MAX_SHARED_WORKSPACE_NAME + 1))).toBeNull()
    expect(validWorkspaceName("a\u0007b")).toBeNull()
  })
})

describe("OrganizationWorkspacesSection", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetOrgCapabilitiesCacheForTesting()
    jest.clearAllMocks()
  })

  it("lists the org's workspaces with their state and the actions each state allows", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = { listWorkspaces: jest.fn(async () => list()) }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)

    await screen.findByTestId("org-workspace-proj_a")
    expect(client.listWorkspaces).toHaveBeenCalledWith(ORG, expect.objectContaining({}))
    expect(
      screen.getAllByTestId(/^org-workspace-proj_[a-z]+$/).map((row) => row.dataset.testid)
    ).toEqual([
      "org-workspace-proj_old",
      "org-workspace-proj_a",
      "org-workspace-proj_x",
      "org-workspace-proj_r",
    ])
    expect(screen.getByTestId("org-workspace-state-proj_x")).toHaveTextContent("state.archived")
    expect(screen.getByTestId("org-workspace-purge-proj_r")).toHaveTextContent("purgeOn:date(9000)")
    // Archived: restore or retire, never rename.
    const archived = screen.getByTestId("org-workspace-proj_x")
    expect(within(archived).queryByTestId("org-workspace-rename-proj_x")).not.toBeInTheDocument()
    expect(within(archived).getByTestId("org-workspace-restore-proj_x")).toBeInTheDocument()
    expect(within(archived).getByTestId("org-workspace-retire-proj_x")).toBeInTheDocument()
    // Retired: restore only.
    expect(screen.queryByTestId("org-workspace-retire-proj_r")).not.toBeInTheDocument()
    expect(screen.getByTestId("org-workspace-restore-proj_r")).toBeInTheDocument()
  })

  it("creates a workspace from the dialog, then refreshes and re-reads", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    const client = {
      listWorkspaces: jest.fn(async () => list()),
      createSharedWorkspace: jest.fn(async () => workspace({ id: "ws_new", name: "Venus" })),
    }
    const refresh = jest.fn(async () => null)
    render(<OrganizationWorkspacesSection adminDeps={deps(client, refresh)} />)

    fireEvent.click(await screen.findByTestId("org-workspaces-create"))
    const submit = await screen.findByTestId("org-workspace-name-submit")
    expect(submit).toBeDisabled()
    fireEvent.change(screen.getByTestId("org-workspace-name-input"), {
      target: { value: " Venus " },
    })
    fireEvent.click(submit)
    await waitFor(() =>
      expect(client.createSharedWorkspace).toHaveBeenCalledWith(ORG, {
        id: expect.stringMatching(/^ws_/),
        name: "Venus",
        reason: "reason.created",
      })
    )
    expect(toast.success).toHaveBeenCalledWith("toast.created:Venus")
    expect(refresh).toHaveBeenCalled()
    await waitFor(() => expect(client.listWorkspaces).toHaveBeenCalledTimes(2))
  })

  it("archives and restores in one click, and renames an active workspace", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listWorkspaces: jest.fn(async () => list()),
      changeSharedWorkspace: jest.fn(async () => workspace({})),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)

    fireEvent.click(await screen.findByTestId("org-workspace-archive-proj_a"))
    await waitFor(() =>
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "proj_a", {
        state: "archived",
        expectedUpdatedAt: 1,
        reason: "reason.archive",
      })
    )
    fireEvent.click(screen.getByTestId("org-workspace-restore-proj_x"))
    await waitFor(() =>
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "proj_x", {
        state: "active",
        expectedUpdatedAt: 1,
        reason: "reason.restore",
      })
    )
    fireEvent.click(screen.getByTestId("org-workspace-rename-proj_a"))
    const input = await screen.findByTestId("org-workspace-name-input")
    expect(input).toHaveValue("Zeta")
    fireEvent.change(input, { target: { value: "Zeta Prime" } })
    fireEvent.click(screen.getByTestId("org-workspace-name-submit"))
    await waitFor(() =>
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "proj_a", {
        name: "Zeta Prime",
        expectedUpdatedAt: 1,
        reason: "reason.renamed",
      })
    )
  })

  it("retires only after a confirmation that says what the purge deletes", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listWorkspaces: jest.fn(async () => list()),
      changeSharedWorkspace: jest.fn(async () => workspace({ state: "retired" })),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)

    fireEvent.click(await screen.findByTestId("org-workspace-retire-proj_a"))
    expect(await screen.findByTestId("org-workspace-retire-confirm")).toHaveTextContent(
      "retireBody"
    )
    expect(client.changeSharedWorkspace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("org-workspace-retire-confirm-action"))
    await waitFor(() =>
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "proj_a", {
        state: "retired",
        expectedUpdatedAt: 1,
        reason: "reason.retire",
      })
    )
    expect(toast.success).toHaveBeenCalledWith("toast.retire:Zeta")
  })

  it("says when the content goes before asking to retire it (O03)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const retireGraceMs = 30 * 86_400_000
    const client = {
      listWorkspaces: jest.fn(async () => [workspace({ id: "proj_a", retireGraceMs })]),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByTestId("org-workspace-retire-proj_a"))
    expect(await screen.findByTestId("org-workspace-retire-confirm")).toHaveTextContent(
      `retireBodyDated:30,date(${5000 + retireGraceMs})`
    )
  })

  it("does not retire a workspace that changed since the confirm opened (O02)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const rows = [workspace({ id: "proj_a", name: "Zeta", updatedAt: 4 })]
    const client = {
      listWorkspaces: jest.fn(async () => rows),
      changeSharedWorkspace: jest.fn(async () => {
        throw new CollabConflictError("conflict", rows[0])
      }),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByTestId("org-workspace-retire-proj_a"))
    await screen.findByTestId("org-workspace-retire-confirm")
    // Another admin renames it, and this list follows, while the confirm is open.
    rows[0] = workspace({ id: "proj_a", name: "Renamed", updatedAt: 9 })
    fireEvent.click(screen.getByTestId("org-workspaces-refresh"))
    await waitFor(() => expect(client.listWorkspaces).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByTestId("org-workspace-retire-confirm-action"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("toast.changed"))
    // What was confirmed is what is sent, not whatever the row says by then.
    expect(client.changeSharedWorkspace).toHaveBeenCalledWith(
      ORG,
      "proj_a",
      expect.objectContaining({ state: "retired", expectedUpdatedAt: 4 })
    )
    await waitFor(() =>
      expect(screen.queryByTestId("org-workspace-retire-confirm")).not.toBeInTheDocument()
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("restores a workspace to the archive it was retired from, and says so (O03)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const retired = workspace({ id: "proj_r", name: "Apollo", state: "retired", archivedAt: 3 })
    expect(stateAfterAction(retired, "restore")).toBe("archived")
    expect(stateAfterAction({ ...retired, archivedAt: undefined }, "restore")).toBe("active")
    expect(stateAfterAction({ ...retired, state: "archived" }, "restore")).toBe("active")
    const client = {
      listWorkspaces: jest.fn(async () => [retired]),
      changeSharedWorkspace: jest.fn(async () => workspace({ state: "archived" })),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    fireEvent.click(await screen.findByRole("button", { name: "action.restoreArchived" }))
    await waitFor(() =>
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(
        ORG,
        "proj_r",
        expect.objectContaining({ state: "archived" })
      )
    )
    expect(toast.success).toHaveBeenCalledWith("toast.restoreArchived:Apollo")
  })

  it("asks for the same workspace again when a create is retried (O01)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    const create = jest
      .fn()
      .mockRejectedValueOnce(new TypeError("network"))
      .mockResolvedValue(workspace({ id: "ws_new", name: "Venus" }))
    const client = { listWorkspaces: jest.fn(async () => list()), createSharedWorkspace: create }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    const open = async () => {
      fireEvent.click(await screen.findByTestId("org-workspaces-create"))
      fireEvent.change(await screen.findByTestId("org-workspace-name-input"), {
        target: { value: "Venus" },
      })
    }
    await open()
    fireEvent.click(screen.getByTestId("org-workspace-name-submit"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId("org-workspace-name-submit")).toBeEnabled())
    fireEvent.click(screen.getByTestId("org-workspace-name-submit"))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    await open()
    fireEvent.click(screen.getByTestId("org-workspace-name-submit"))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3))
    const ids = create.mock.calls.map(([, input]) => (input as { id: string }).id)
    expect(ids[1]).toBe(ids[0])
    // A second workspace of the same name is another intent.
    expect(ids[2]).not.toBe(ids[0])
  })

  it("names the lifecycle refusal when the server turns a change down", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listWorkspaces: jest.fn(async () => list()),
      changeSharedWorkspace: jest.fn(async () => {
        throw new CollabError(409, "invalid_transition", "invalid_transition")
      }),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)

    fireEvent.click(await screen.findByTestId("org-workspace-archive-proj_a"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("toast.failed", {
        description: "errors.invalidTransition",
      })
    )
  })

  it("says the page is for owners and admins instead of reading the list", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    const client = { listWorkspaces: jest.fn(async () => list()) }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    expect(await screen.findByTestId("org-workspaces-not-permitted")).toBeInTheDocument()
    expect(client.listWorkspaces).not.toHaveBeenCalled()
  })

  it("says why when no collaboration server is available", async () => {
    render(
      <OrganizationWorkspacesSection
        adminDeps={{ resolveContext: async () => null, registry: { get: async () => null } }}
      />
    )
    expect(await screen.findByTestId("org-workspaces-unavailable")).toHaveTextContent(
      "unavailable.not-signed-in"
    )
  })

  it("clears stale workspaces and closes retire confirm when org/server scope switches (F17/F01)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    await putOrgMembership({ orgId: "org_beta", userId: "usr_ada", role: "admin", now: 1 })
    const clientA = {
      listWorkspaces: jest.fn(async () => list()),
    }
    const clientB = {
      baseUrl: "https://collab-b.test",
      listWorkspaces: jest.fn(async () => [
        {
          id: "proj_beta",
          orgId: "org_beta",
          name: "Beta",
          state: "active" as const,
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
    }
    const { rerender } = render(<OrganizationWorkspacesSection adminDeps={deps(clientA)} />)
    fireEvent.click(await screen.findByTestId("org-workspace-retire-proj_a"))
    expect(await screen.findByTestId("org-workspace-retire-confirm")).toBeInTheDocument()

    rerender(
      <OrganizationWorkspacesSection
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
      expect(screen.queryByTestId("org-workspace-retire-confirm")).not.toBeInTheDocument()
      expect(screen.queryByTestId("org-workspace-proj_a")).not.toBeInTheDocument()
    })
    expect(await screen.findByTestId("org-workspace-proj_beta")).toBeInTheDocument()
  })
  it("searches the directory by status, name and seat holder in one request, with member and activity views (K08)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    const client = {
      listWorkspaces: jest.fn(async () => list()),
      listWorkspaceHolders: jest.fn(async (_org: string, query: { role?: string }) =>
        query.role === "maintainer"
          ? [
              {
                workspaceId: "proj_a",
                total: 8,
                holders: [{ userId: "usr_z", displayName: "Cleo", role: "maintainer" }],
              },
            ]
          : [
              {
                workspaceId: "proj_old",
                total: 1,
                holders: [{ userId: "usr_a", displayName: "Cleo", role: "viewer" }],
              },
            ]
      ),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    await screen.findByTestId("org-workspace-proj_a")
    expect(client.listWorkspaceHolders).not.toHaveBeenCalled()
    const user = userEvent.setup()
    await user.click(screen.getByRole("combobox", { name: "filterState" }))
    await user.click(await screen.findByRole("option", { name: "state.active" }))
    expect(screen.queryByTestId("org-workspace-proj_x")).toBeNull()
    fireEvent.change(screen.getByRole("textbox", { name: "filterWorkspace" }), {
      target: { value: "zeta" },
    })
    expect(screen.queryByTestId("org-workspace-proj_old")).toBeNull()
    fireEvent.change(screen.getByRole("textbox", { name: "filterWorkspace" }), {
      target: { value: "" },
    })
    fireEvent.change(screen.getByRole("textbox", { name: "filterPerson" }), {
      target: { value: "Cleo" },
    })
    await user.click(screen.getByRole("combobox", { name: "filterRole" }))
    await user.click(await screen.findByRole("option", { name: "role.maintainer" }))
    const row = await screen.findByText("seatHolder:Cleo,role.maintainer")
    expect(row).toBeVisible()
    expect(screen.queryByTestId("org-workspace-proj_old")).toBeNull()
    expect(client.listWorkspaceHolders).toHaveBeenLastCalledWith(ORG, {
      q: "Cleo",
      role: "maintainer",
      signal: expect.any(AbortSignal),
    })
    // The first few are named, the rest are a count that opens the members (P07).
    fireEvent.click(screen.getByRole("button", { name: "moreHoldersOf:7,Zeta" }))
    expect(await screen.findByRole("dialog", { name: "members:Zeta" })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.click(screen.getByRole("button", { name: "members:Zeta" }))
    expect(await screen.findByRole("dialog", { name: "members:Zeta" })).toHaveTextContent(
      "members-proj_a"
    )
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.click(screen.getByRole("button", { name: "activity:Zeta" }))
    expect(await screen.findByRole("dialog", { name: "activity:Zeta" })).toHaveTextContent(
      "activity-proj_a"
    )
  })

  it("follows what others change, with the rows in place while it reads again (A07)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin", now: 1 })
    let answer!: (rows: CollabWorkspace[]) => void
    const client = {
      listWorkspaces: jest
        .fn()
        .mockResolvedValueOnce(list())
        .mockImplementationOnce(
          () => new Promise<CollabWorkspace[]>((resolve) => (answer = resolve))
        )
        .mockRejectedValue(new CollabError(500, "down")),
      listWorkspaceHolders: jest
        .fn()
        .mockResolvedValueOnce([
          {
            workspaceId: "proj_a",
            total: 1,
            holders: [{ userId: "usr_c", displayName: "Cleo", role: "viewer" }],
          },
        ])
        .mockResolvedValue([]),
    }
    render(<OrganizationWorkspacesSection adminDeps={deps(client)} />)
    await screen.findByTestId("org-workspace-proj_a")
    fireEvent.change(screen.getByRole("textbox", { name: "filterPerson" }), {
      target: { value: "Cleo" },
    })
    expect(await screen.findByText("seatHolder:Cleo,role.viewer")).toBeInTheDocument()

    const changed = () =>
      act(async () => {
        publishCollabAccessSignal(getActiveAccountId(), {
          reason: "changed",
          entity: "membership",
        })
        await new Promise((resolve) => setTimeout(resolve, 350))
      })
    await changed()
    expect(client.listWorkspaces).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("org-workspaces-list-loading")).toBeNull()
    // Cleo's seat went: the search is asked again too.
    expect(await screen.findByTestId("org-workspaces-empty")).toHaveTextContent("noMatches")
    fireEvent.change(screen.getByRole("textbox", { name: "filterPerson" }), {
      target: { value: "" },
    })
    expect(screen.getByTestId("org-workspace-proj_a")).toBeInTheDocument()
    await act(async () => answer([workspace({ id: "proj_new", name: "Nova" })]))
    expect(await screen.findByTestId("org-workspace-proj_new")).toBeInTheDocument()
    expect(screen.queryByTestId("org-workspace-proj_a")).toBeNull()

    await changed()
    expect(await screen.findByTestId("org-workspaces-stale")).toHaveTextContent("errors.server")
    expect(screen.getByTestId("org-workspace-proj_new")).toBeInTheDocument()
  })
})
