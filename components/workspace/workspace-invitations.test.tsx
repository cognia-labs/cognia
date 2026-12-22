/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = () => true
    return t
  },
  useFormatter: () => ({
    dateTime: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      `date(${date.getTime()}/${options?.dateStyle})`,
  }),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import { CollabError, type CollabInvitation } from "@/lib/collab/client"

import { ACCESS_SIGNAL_COALESCE_MS } from "@/hooks/collab/use-collab-access-signal"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import { setCollabFeedLive } from "@/lib/collab/refresh-scheduler"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getNativeSelect } from "@/lib/testing/select-option"

import { WorkspaceInvitations, invitationStatus } from "./workspace-invitations"

const NOW = 1_000_000

function invitation(overrides: Partial<CollabInvitation> = {}): CollabInvitation {
  return {
    id: "inv_1",
    orgId: "org_acme",
    workspaceId: "proj_1",
    workspaceRole: "member",
    createdBy: "usr_ada",
    expiresAt: NOW + 86_400_000,
    createdAt: NOW - 10,
    ...overrides,
  }
}

function contextFor(orgId = "org_acme", userId = "usr_ada"): CurrentCollabContext {
  return {
    localAccountId: "acct_a",
    orgId,
    userId,
    client: { baseUrl: "https://collab.test" } as unknown as CurrentCollabContext["client"],
  }
}

function adminStub(rows: CollabInvitation[] = [invitation()], canManageOrg = false) {
  return {
    status: "ready" as const,
    canManageWorkspace: true,
    canManageOrg,
    busy: false,
    context: contextFor(),
    workspaceId: "proj_1",
    listInvitations: jest.fn(async (_query?: unknown) => rows),
    revokeInvitation: jest.fn(async (id: string) => invitation({ id, revokedAt: NOW })),
  }
}

describe("invitationStatus", () => {
  it("prefers the recorded facts over the clock", () => {
    expect(invitationStatus(invitation(), NOW)).toBe("pending")
    expect(invitationStatus(invitation({ expiresAt: NOW - 1 }), NOW)).toBe("expired")
    expect(invitationStatus(invitation({ revokedAt: 1, expiresAt: NOW - 1 }), NOW)).toBe("revoked")
    expect(invitationStatus(invitation({ redeemedAt: 1, revokedAt: 2 }), NOW)).toBe("redeemed")
  })
})

describe("WorkspaceInvitations", () => {
  it("renders nothing for somebody who may not manage the workspace", () => {
    const { container } = render(
      <WorkspaceInvitations admin={{ ...adminStub(), canManageWorkspace: false }} now={() => NOW} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  /** Invitations are not mirrored: nothing is fetched until the section opens. */
  it("loads from the server only once opened, and shows each invitation's standing", async () => {
    const admin = adminStub([
      invitation(),
      invitation({ id: "inv_2", orgRole: "admin", workspaceId: undefined, expiresAt: NOW - 1 }),
    ])
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    expect(admin.listInvitations).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    expect(await screen.findByTestId("workspace-invitation-inv_1")).toHaveAttribute(
      "data-status",
      "pending"
    )
    expect(screen.getByTestId("workspace-invitation-inv_1")).toHaveTextContent(
      "invitations.scopeWorkspace(role.member)"
    )
    expect(screen.getByTestId("workspace-invitation-inv_2")).toHaveAttribute(
      "data-status",
      "expired"
    )
    expect(screen.getByTestId("workspace-invitation-inv_2")).toHaveTextContent(
      "invitations.scopeOrg(orgRole.admin)"
    )
    // Only a pending invitation can be pulled back.
    expect(screen.getByTestId("workspace-invitation-revoke-inv_1")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-invitation-revoke-inv_2")).not.toBeInTheDocument()
  })

  /**
   * The expiry goes through the locale formatter, not the runtime's default,
   * and never wraps: a date broken over two lines inside a one-line row reads
   * as two facts.
   */
  it("formats the expiry in the reader's locale and keeps it on one line", async () => {
    render(<WorkspaceInvitations admin={adminStub()} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    const expiry = await screen.findByText(`invitations.expires(date(${NOW + 86_400_000}/medium))`)
    expect(expiry).toHaveClass("shrink-0", "whitespace-nowrap")
  })

  it("says the link's end and the seat's end apart, and names a recipient (F06)", async () => {
    const seatEnd = NOW + 30 * 86_400_000
    render(
      <WorkspaceInvitations
        admin={adminStub([invitation({ seatExpiresAt: seatEnd, recipientEmail: "x@y.org" })])}
        now={() => NOW}
      />
    )
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    expect(await screen.findByTestId("workspace-invitation-seat-end-inv_1")).toHaveTextContent(
      `invitations.seatEnds(date(${seatEnd}/medium))`
    )
    expect(
      screen.getByText(`invitations.expires(date(${NOW + 86_400_000}/medium))`)
    ).toBeInTheDocument()
    expect(screen.getByTestId("workspace-invitation-recipient-inv_1")).toHaveTextContent(
      "invitations.recipient(x@y.org)"
    )
  })

  it("revokes with the roster reason and reloads", async () => {
    const admin = adminStub()
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    fireEvent.click(await screen.findByTestId("workspace-invitation-revoke-inv_1"))
    await waitFor(() =>
      expect(admin.revokeInvitation).toHaveBeenCalledWith("inv_1", "reason.invitationRevoked")
    )
    await waitFor(() => expect(admin.listInvitations).toHaveBeenCalledTimes(2))
    expect(toast.success).toHaveBeenCalledWith("toast.invitationRevoked")
  })

  it("reloads when the key changes, and says so when the server refuses", async () => {
    const admin = adminStub()
    const { rerender } = render(
      <WorkspaceInvitations admin={admin} now={() => NOW} reloadKey={0} />
    )
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    await screen.findByTestId("workspace-invitation-inv_1")
    admin.listInvitations.mockRejectedValueOnce(new CollabError(403, "not yours"))
    rerender(<WorkspaceInvitations admin={admin} now={() => NOW} reloadKey={1} />)
    expect(await screen.findByTestId("workspace-invitations-error")).toHaveTextContent(
      "errors.forbidden"
    )
  })

  /** F37: the filters go to the server, which narrows before it pages. */
  it("asks for this workspace's pending invitations first, and an org manager may widen it", async () => {
    const admin = adminStub([invitation()], true)
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    await screen.findByTestId("workspace-invitation-inv_1")
    expect(admin.listInvitations).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: "pending",
        workspaceId: "proj_1",
        createdBy: undefined,
        limit: 50,
      })
    )
    fireEvent.change(getNativeSelect(screen.getByTestId("workspace-invitations-scope")), {
      target: { value: "org" },
    })
    await waitFor(() =>
      expect(admin.listInvitations).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: "pending", workspaceId: undefined })
      )
    )
    fireEvent.change(getNativeSelect(screen.getByTestId("workspace-invitations-state")), {
      target: { value: "all" },
    })
    await waitFor(() =>
      expect(admin.listInvitations).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: undefined, workspaceId: undefined })
      )
    )
    fireEvent.click(screen.getByTestId("workspace-invitations-mine"))
    await waitFor(() =>
      expect(admin.listInvitations).toHaveBeenLastCalledWith(
        expect.objectContaining({ createdBy: "usr_ada" })
      )
    )
  })

  it("offers a maintainer no org-wide filters, and names each invitation's target", async () => {
    const admin = adminStub([
      invitation(),
      invitation({ id: "inv_other", workspaceId: "proj_9" }),
      invitation({
        id: "inv_org",
        workspaceId: undefined,
        orgRole: "member",
        workspaceRole: undefined,
      }),
    ])
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    expect(await screen.findByTestId("workspace-invitation-inv_1")).toHaveTextContent(
      "invitations.targetThisWorkspace"
    )
    expect(screen.getByTestId("workspace-invitation-inv_other")).toHaveTextContent(
      "invitations.targetWorkspace(proj_9)"
    )
    expect(screen.getByTestId("workspace-invitation-inv_org")).toHaveTextContent(
      "invitations.targetOrg"
    )
    expect(screen.queryByTestId("workspace-invitations-scope")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-invitations-mine")).not.toBeInTheDocument()
  })

  it("pages on from the last row until a short page says nothing older matches", async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      invitation({ id: `inv_${index}`, createdAt: NOW - index })
    )
    const admin = adminStub(first)
    admin.listInvitations
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce([invitation({ id: "inv_old", createdAt: 5 })])
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    fireEvent.click(await screen.findByTestId("workspace-invitations-more"))
    expect(await screen.findByTestId("workspace-invitation-inv_old")).toBeInTheDocument()
    expect(admin.listInvitations).toHaveBeenLastCalledWith(
      expect.objectContaining({ before: { createdAt: NOW - 49, id: "inv_49" } })
    )
    expect(screen.getByTestId("workspace-invitation-inv_0")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-invitations-more")).not.toBeInTheDocument()
  })

  /** F17: an answer belongs to the org and person it was asked for. */
  it("hides the old org's rows at once and drops its late answer after a switch", async () => {
    let releaseOld: (rows: CollabInvitation[]) => void = () => {}
    const admin = adminStub()
    admin.listInvitations.mockImplementationOnce(
      () => new Promise<CollabInvitation[]>((resolve) => (releaseOld = resolve))
    )
    const { rerender } = render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    await waitFor(() => expect(admin.listInvitations).toHaveBeenCalledTimes(1))

    // The person switches org before the first answer arrives.
    const switched = {
      ...admin,
      context: contextFor("org_beta"),
      listInvitations: jest.fn(async () => [invitation({ id: "inv_beta", orgId: "org_beta" })]),
    }
    rerender(<WorkspaceInvitations admin={switched} now={() => NOW} />)
    expect(await screen.findByTestId("workspace-invitation-inv_beta")).toBeInTheDocument()
    // The old org's answer lands late and is dropped.
    releaseOld([invitation({ id: "inv_acme_secret" })])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByTestId("workspace-invitation-inv_acme_secret")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-invitation-inv_beta")).toBeInTheDocument()

    // A user switch in the same org hides what was shown until it is re-read.
    let releaseUser: (rows: CollabInvitation[]) => void = () => {}
    const otherUser = {
      ...switched,
      context: contextFor("org_beta", "usr_bob"),
      listInvitations: jest.fn(
        () => new Promise<CollabInvitation[]>((resolve) => (releaseUser = resolve))
      ),
    }
    rerender(<WorkspaceInvitations admin={otherUser} now={() => NOW} />)
    expect(screen.queryByTestId("workspace-invitation-inv_beta")).not.toBeInTheDocument()
    await waitFor(() => expect(otherUser.listInvitations).toHaveBeenCalled())
    releaseUser([])
    expect(await screen.findByTestId("workspace-invitations-empty")).toBeInTheDocument()
  })

  it("asks again when the window comes back", async () => {
    const admin = adminStub()
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    await screen.findByTestId("workspace-invitation-inv_1")
    const before = admin.listInvitations.mock.calls.length
    fireEvent(window, new Event("focus"))
    await waitFor(() => expect(admin.listInvitations.mock.calls.length).toBe(before + 1))
  })

  it("waits to be told while the feed is live, and re-reads once per change (K12)", async () => {
    const admin = adminStub()
    setCollabFeedLive(getActiveAccountId(), true)
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
    try {
      render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
      await act(async () => {
        fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
      })
      expect(admin.listInvitations).toHaveBeenCalledTimes(1)
      const signal = (entity: "invitation" | "workspace") =>
        publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity })
      await act(async () => {
        fireEvent(window, new Event("focus"))
        signal("workspace")
        await jest.advanceTimersByTimeAsync(5 * 60_000)
      })
      expect(admin.listInvitations).toHaveBeenCalledTimes(1)
      await act(async () => {
        signal("invitation")
        signal("invitation")
        await jest.advanceTimersByTimeAsync(1_000)
      })
      expect(admin.listInvitations).toHaveBeenCalledTimes(2)
    } finally {
      jest.useRealTimers()
      setCollabFeedLive(getActiveAccountId(), false)
    }
  })

  it("reads again once the page on its way has landed, when a change overtook it (K12)", async () => {
    const admin = adminStub()
    let finish!: (rows: CollabInvitation[]) => void
    admin.listInvitations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    await waitFor(() => expect(admin.listInvitations).toHaveBeenCalledTimes(1))
    publishCollabAccessSignal(getActiveAccountId(), { reason: "gap" })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ACCESS_SIGNAL_COALESCE_MS + 50))
    })
    expect(admin.listInvitations).toHaveBeenCalledTimes(1)
    await act(async () => finish([]))
    expect(await screen.findByTestId("workspace-invitation-inv_1")).toBeInTheDocument()
    expect(admin.listInvitations).toHaveBeenCalledTimes(2)
  })

  it("says when there is nothing", async () => {
    render(<WorkspaceInvitations admin={adminStub([])} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    expect(await screen.findByTestId("workspace-invitations-empty")).toBeInTheDocument()
  })
  it("finishes an explicit load-more before a focus refresh can replace it", async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      invitation({ id: "i" + index, createdAt: NOW - index })
    )
    const admin = adminStub(first)
    let finish!: (rows: CollabInvitation[]) => void
    admin.listInvitations.mockResolvedValueOnce(first).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    fireEvent.click(await screen.findByTestId("workspace-invitations-more"))
    fireEvent(window, new Event("focus"))
    await act(async () => finish([invitation({ id: "last", createdAt: 5 })]))
    expect(screen.getByTestId("workspace-invitation-last")).toBeInTheDocument()
    expect(admin.listInvitations).toHaveBeenCalledTimes(2)
  })

  it("reloads the entire expanded window beyond the server page limit", async () => {
    const all = Array.from({ length: 250 }, (_, i) =>
      invitation({ id: "i" + i, createdAt: NOW - i })
    )
    const admin = adminStub()
    admin.listInvitations.mockImplementation(async (value) => {
      const query = value as { before?: { createdAt: number }; limit: number }
      const start = query.before ? NOW - query.before.createdAt + 1 : 0
      return all.slice(start, start + query.limit)
    })
    const { rerender } = render(<WorkspaceInvitations admin={admin} now={() => NOW} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-invitations-toggle"))
    })
    for (let i = 0; i < 4; i++) {
      expect(screen.getByTestId("workspace-invitation-i" + (i * 50 + 49))).toBeInTheDocument()
      const more = screen.getByTestId("workspace-invitations-more")
      expect(more).toBeEnabled()
      await act(async () => {
        fireEvent.click(more)
      })
    }
    expect(screen.getByTestId("workspace-invitation-i249")).toBeInTheDocument()
    await act(async () => {
      rerender(<WorkspaceInvitations admin={admin} now={() => NOW} reloadKey={1} />)
    })
    expect(admin.listInvitations).toHaveBeenCalledTimes(7)
    expect(screen.getByTestId("workspace-invitation-i249")).toBeInTheDocument()
  }, 20000)
})
