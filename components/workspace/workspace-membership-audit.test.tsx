/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

// Keys the catalogue does not have, so the fallback path can be exercised.
const mockMissingKeys = new Set<string>([
  "audit.actions.workspaceMemberTeleported",
  "role.overlord",
])

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }))
const mockDownload = jest.fn(async (_blob: Blob, _name: string) => ({
  kind: "downloaded" as const,
}))
jest.mock("@/lib/files/download", () => ({
  downloadBlob: (blob: Blob, name: string) => mockDownload(blob, name),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = (key: string) => !mockMissingKeys.has(key)
    return t
  },
  useFormatter: () => ({
    dateTime: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      `date(${date.getTime()},${options?.dateStyle},${options?.timeStyle})`,
  }),
}))

import enWorkspace from "@/i18n/messages/en/workspace.json"
import zhWorkspace from "@/i18n/messages/zh-CN/workspace.json"
import { CollabError, type CollabMembershipAuditEvent } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getNativeSelect } from "@/lib/testing/select-option"

import { toast } from "sonner"

import {
  CONVERSATION_AUDIT_ACTIONS,
  MEMBERSHIP_AUDIT_ACTIONS,
  WorkspaceMembershipAudit,
  auditActionKey,
  auditFilterFor,
} from "./workspace-membership-audit"

function event(overrides: Partial<CollabMembershipAuditEvent> = {}): CollabMembershipAuditEvent {
  return {
    id: "aud_1",
    orgId: "org_acme",
    actorUserId: "usr_ada",
    targetUserId: "usr_cleo",
    workspaceId: "proj_1",
    action: "workspace.member.changed",
    oldRole: "member",
    newRole: "maintainer",
    reason: "lead",
    requestId: "req_1",
    createdAt: 1,
    ...overrides,
  }
}

function contextWith(
  listAuthorizationAudit: jest.Mock,
  orgId = "org_acme",
  exportAuthorizationAudit: jest.Mock = jest.fn()
): CurrentCollabContext {
  return {
    localAccountId: "acct_a",
    orgId,
    userId: "usr_ada",
    client: {
      baseUrl: "https://collab.test",
      listAuthorizationAudit,
      exportAuthorizationAudit,
    } as unknown as CurrentCollabContext["client"],
  }
}

function adminWith(listAuthorizationAudit: jest.Mock, canManageOrg = true) {
  return {
    status: "ready" as const,
    canManageOrg,
    context: contextWith(listAuthorizationAudit),
    workspaceId: "proj_1",
  }
}

describe("WorkspaceMembershipAudit", () => {
  it("is for org managers only", () => {
    const { container } = render(
      <WorkspaceMembershipAudit
        admin={adminWith(
          jest.fn(async () => []),
          false
        )}
      />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("reads the org audit on demand and shows who did what to whom, and why", async () => {
    const list = jest.fn(async () => [event()])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    expect(list).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    // The membership view asks for membership actions only, so grant mints
    // and conversation reads do not bury them.
    expect(list).toHaveBeenCalledWith(
      "org_acme",
      50,
      expect.objectContaining({ actions: MEMBERSHIP_AUDIT_ACTIONS, workspaceId: undefined })
    )
    // The headline is the translated action, never the server's dotted code.
    expect(row).toHaveTextContent("audit.actions.workspaceMemberChanged")
    expect(row).not.toHaveTextContent("workspace.member.changed")
    expect(row).toHaveTextContent("usr_cleo")
    // A workspace event carries workspace seats, in the reader's words.
    expect(row).toHaveTextContent("audit.roleChange(role.member,role.maintainer)")
    expect(row).toHaveTextContent("audit.detail(lead,audit.actor(usr_ada))")
    expect(row).toHaveTextContent("date(1,medium,short)")
  })

  it("tells one renewal from the next by its old and new end (H03)", async () => {
    const at = (id: string, source: CollabMembershipAuditEvent["source"]) =>
      event({ id, action: "workspace.member.expiry", oldRole: "viewer", newRole: "viewer", source })
    const list = jest.fn(async () => [
      at("dated", { previousExpiresAt: 5, expiresAt: 9 }),
      at("lasting", { previousExpiresAt: 9, expiresAt: null }),
      at("granted", { expiresAt: 7 }),
      at("silent", {}),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const end = (id: string) => screen.queryByTestId(`workspace-membership-audit-end-${id}`)
    await screen.findByTestId("workspace-membership-audit-dated")
    expect(end("dated")).toHaveTextContent(
      "audit.seatEndChange(date(5,medium,short),date(9,medium,short))"
    )
    expect(end("lasting")).toHaveTextContent(
      "audit.seatEndChange(date(9,medium,short),audit.seatLasts)"
    )
    expect(end("granted")).toHaveTextContent("audit.seatEnd(date(7,medium,short))")
    expect(end("silent")).toBeNull()
  })

  it("describes a paused member without reporting a role change", async () => {
    const list = jest.fn(async () => [
      event({
        action: "org.member.paused",
        workspaceId: undefined,
        oldRole: "member",
        newRole: "member",
      }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    expect(row).toHaveTextContent("audit.actions.orgMemberPaused")
    expect(row).toHaveTextContent("orgRole.member")
    expect(row).not.toHaveTextContent("audit.roleChange")
  })

  it("labels an org event's roles as org roles", async () => {
    const list = jest.fn(async () => [
      event({ action: "org.member.changed", workspaceId: undefined, newRole: "admin" }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    expect(row).toHaveTextContent("audit.actions.orgMemberChanged")
    expect(row).toHaveTextContent("audit.roleChange(orgRole.member,orgRole.admin)")
  })

  it("shows a lone role without an arrow pointing from nothing", async () => {
    const list = jest.fn(async () => [
      event({
        action: "invitation.created",
        workspaceId: undefined,
        oldRole: undefined,
        newRole: "admin",
      }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    expect(row).toHaveTextContent("audit.actions.invitationCreated")
    expect(row).toHaveTextContent("orgRole.admin")
    expect(row).not.toHaveTextContent("audit.roleChange")
  })

  /**
   * A server newer than this client can record an action nobody translated yet.
   * The raw code is uglier than a label, and far better than a blank.
   */
  it("falls back to the raw action and role the catalogue does not know", async () => {
    const list = jest.fn(async () => [
      event({ action: "workspace.member.teleported", oldRole: "member", newRole: "overlord" }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    expect(row).toHaveTextContent("workspace.member.teleported")
    expect(row).toHaveTextContent("audit.roleChange(role.member,overlord)")
  })

  it("reloads on the key and says when the server refuses", async () => {
    const list = jest.fn(async () => [event()])
    const admin = adminWith(list)
    const { rerender } = render(<WorkspaceMembershipAudit admin={admin} reloadKey={0} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    await screen.findByTestId("workspace-membership-audit-aud_1")
    list.mockRejectedValueOnce(new CollabError(500, "db down"))
    rerender(<WorkspaceMembershipAudit admin={admin} reloadKey={1} />)
    expect(await screen.findByTestId("workspace-membership-audit-error")).toHaveTextContent(
      "errors.server(db down)"
    )
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  })

  it("says which workspace each event touched, or that it was org-wide", async () => {
    const list = jest.fn(async () => [
      event({ id: "aud_here" }),
      event({ id: "aud_there", workspaceId: "proj_9" }),
      event({ id: "aud_org", workspaceId: undefined, action: "org.ownership.transferred" }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    expect(await screen.findByTestId("workspace-membership-audit-aud_here")).toHaveTextContent(
      "audit.whereThisWorkspace"
    )
    expect(screen.getByTestId("workspace-membership-audit-aud_there")).toHaveTextContent(
      "audit.whereWorkspace(proj_9)"
    )
    const org = screen.getByTestId("workspace-membership-audit-aud_org")
    expect(org).toHaveTextContent("audit.whereOrg")
    // F36: an ownership transfer has its own label, not its dotted code.
    expect(org).toHaveTextContent("audit.actions.orgOwnershipTransferred")
  })

  /** F05: every filter is the server's to apply, and the page goes on from the last row. */
  it("sends the filters to the server and pages on from the last row", async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      event({ id: `aud_${index}`, createdAt: 1000 - index })
    )
    const list = jest.fn(async (..._args: unknown[]) => first)
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce([event({ id: "aud_old", createdAt: 1 })])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    fireEvent.click(await screen.findByTestId("workspace-membership-audit-more"))
    expect(await screen.findByTestId("workspace-membership-audit-aud_old")).toBeInTheDocument()
    expect(list).toHaveBeenLastCalledWith(
      "org_acme",
      50,
      expect.objectContaining({ before: { createdAt: 951, id: "aud_49" } })
    )

    list.mockResolvedValue([])
    fireEvent.change(getNativeSelect(screen.getByTestId("workspace-membership-audit-category")), {
      target: { value: "conversations" },
    })
    fireEvent.change(getNativeSelect(screen.getByTestId("workspace-membership-audit-scope")), {
      target: { value: "workspace" },
    })
    fireEvent.change(screen.getByTestId("workspace-membership-audit-person"), {
      target: { value: "usr_cleo" },
    })
    fireEvent.keyDown(screen.getByTestId("workspace-membership-audit-person"), { key: "Enter" })
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        "org_acme",
        50,
        expect.objectContaining({
          actions: CONVERSATION_AUDIT_ACTIONS,
          workspaceId: "proj_1",
          personUserId: "usr_cleo",
          before: undefined,
        })
      )
    )
    expect(await screen.findByTestId("workspace-membership-audit-empty")).toBeInTheDocument()
  })

  it("exports what the filters select and warns when the export was capped", async () => {
    const list = jest.fn(async () => [event()])
    const exportAudit = jest.fn(async () => ({
      blob: new Blob(["a,b"]),
      filename: "cognia-audit.csv",
      truncated: true,
    }))
    const admin = { ...adminWith(list), context: contextWith(list, "org_acme", exportAudit) }
    render(<WorkspaceMembershipAudit admin={admin} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    await screen.findByTestId("workspace-membership-audit-aud_1")
    fireEvent.click(screen.getByTestId("workspace-membership-audit-export-csv"))
    await waitFor(() =>
      expect(mockDownload).toHaveBeenCalledWith(expect.any(Blob), "cognia-audit.csv")
    )
    expect(exportAudit).toHaveBeenCalledWith(
      "org_acme",
      "csv",
      expect.objectContaining({ actions: MEMBERSHIP_AUDIT_ACTIONS })
    )
    expect(toast.warning).toHaveBeenCalledWith("audit.exportTruncated")
  })

  /** F17: switching org hides the old rows and drops their late answer. */
  it("drops a late answer from the org it switched away from", async () => {
    let releaseOld: (rows: CollabMembershipAuditEvent[]) => void = () => {}
    const oldList = jest.fn(
      () => new Promise<CollabMembershipAuditEvent[]>((resolve) => (releaseOld = resolve))
    )
    const { rerender } = render(<WorkspaceMembershipAudit admin={adminWith(oldList)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    await waitFor(() => expect(oldList).toHaveBeenCalledTimes(1))
    const newList = jest.fn(async () => [event({ id: "aud_beta", orgId: "org_beta" })])
    rerender(
      <WorkspaceMembershipAudit
        admin={{ ...adminWith(newList), context: contextWith(newList, "org_beta") }}
      />
    )
    expect(await screen.findByTestId("workspace-membership-audit-aud_beta")).toBeInTheDocument()
    releaseOld([event({ id: "aud_acme" })])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByTestId("workspace-membership-audit-aud_acme")).not.toBeInTheDocument()
  })

  it("says when nothing has been recorded", async () => {
    render(<WorkspaceMembershipAudit admin={adminWith(jest.fn(async () => []))} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    expect(await screen.findByTestId("workspace-membership-audit-empty")).toBeInTheDocument()
  })
})

describe("auditActionKey", () => {
  it("flattens the server's dotted action into one message key", () => {
    expect(auditActionKey("org.member.changed")).toBe("orgMemberChanged")
    expect(MEMBERSHIP_AUDIT_ACTIONS).toEqual(
      expect.arrayContaining(["org.member.paused", "org.member.resumed", "directory.user.updated"])
    )
    expect(auditActionKey("invitation.created")).toBe("invitationCreated")
    expect(auditActionKey("account.bootstrapped")).toBe("accountBootstrapped")
  })

  it("labels a conversation's ownership change with session roles", async () => {
    const list = jest.fn(async () => [
      event({ action: "session.ownership.succeeded", oldRole: "member", newRole: "owner" }),
    ])
    render(<WorkspaceMembershipAudit admin={adminWith(list)} />)
    fireEvent.click(screen.getByTestId("workspace-membership-audit-toggle"))
    const row = await screen.findByTestId("workspace-membership-audit-aud_1")
    expect(row).toHaveTextContent("audit.actions.sessionOwnershipSucceeded")
    expect(row).toHaveTextContent("audit.roleChange(sessionRole.member,sessionRole.owner)")
    for (const role of ["owner", "maintainer", "member", "viewer"]) {
      expect(
        enWorkspace.members.sessionRole[role as keyof typeof enWorkspace.members.sessionRole]
      ).toBeTruthy()
      expect(
        zhWorkspace.members.sessionRole[role as keyof typeof zhWorkspace.members.sessionRole]
      ).toBeTruthy()
    }
  })

  /**
   * `lint:i18n` only sees literal keys, so a dynamic `audit.actions.*` lookup
   * needs a test that walks the list. Without it an action the server writes
   * renders its raw code in one locale and nothing fails.
   */
  it("has a label in both locales for every action the server writes", () => {
    type Actions = { members: { audit: { actions: Record<string, string> } } }
    for (const action of [...MEMBERSHIP_AUDIT_ACTIONS, ...CONVERSATION_AUDIT_ACTIONS]) {
      const key = auditActionKey(action)
      expect((enWorkspace as Actions).members.audit.actions[key]).toBeTruthy()
      expect((zhWorkspace as Actions).members.audit.actions[key]).toBeTruthy()
    }
  })
})

describe("auditFilterFor", () => {
  it("turns local dates into a half-open window that covers the whole last day", () => {
    const filter = auditFilterFor(
      {
        category: "all",
        scope: "org",
        person: " usr_a ",
        since: "2026-03-01",
        until: "2026-03-02",
      },
      "proj_1"
    )
    expect(filter.actions).toBeUndefined()
    expect(filter.workspaceId).toBeUndefined()
    expect(filter.personUserId).toBe("usr_a")
    expect(filter.since).toBe(new Date(2026, 2, 1).getTime())
    expect(filter.until).toBe(new Date(2026, 2, 3).getTime())
    expect(
      auditFilterFor(
        { category: "membership", scope: "workspace", person: "", since: "x", until: "" },
        "proj_1"
      )
    ).toEqual(
      expect.objectContaining({
        workspaceId: "proj_1",
        since: undefined,
        until: undefined,
        personUserId: undefined,
      })
    )
  })
  it.each([
    [2, 8],
    [10, 1],
  ])("calculates the local calendar boundary on DST dates %i/%i", (month, day) => {
    const date = "2026-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0")
    const range = auditFilterFor(
      { category: "membership", scope: "org", person: "", since: date, until: date },
      null
    )
    expect(range.since).toBe(new Date(2026, month, day).getTime())
    expect(range.until).toBe(new Date(2026, month, day + 1).getTime())
  })
})
