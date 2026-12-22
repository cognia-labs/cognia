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
      `date(${date.getTime()}/${options?.dateStyle}/${options?.timeStyle})`,
  }),
}))

import userEvent from "@testing-library/user-event"

import {
  WorkspaceInviteDialog,
  inviteRecipients,
  seatTermsFor,
  type WorkspaceInviteDialogProps,
} from "./workspace-invite-dialog"

function adminStub(overrides: Partial<WorkspaceInviteDialogProps["admin"]> = {}) {
  return {
    authority: {
      actions: new Set(["workspace.members.manage", "org.members.manage"] as const),
      via: "membership" as const,
    },
    canManageOrg: false,
    canManageWorkspace: true,
    busy: false,
    inviteToWorkspace: jest.fn(async () => ({
      id: "inv_1",
      orgId: "org_acme",
      workspaceId: "proj_1",
      workspaceRole: "member" as const,
      createdBy: "usr_ada",
      expiresAt: Date.UTC(2030, 0, 1),
      createdAt: 1,
      token: "one-time-token",
    })),
    inviteToOrg: jest.fn(async () => {
      throw new Error("not in this test")
    }),
    ...overrides,
  }
}

describe("WorkspaceInviteDialog", () => {
  it("requires a reason before it will mint anything", async () => {
    const admin = adminStub()
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />)
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    expect(await screen.findByTestId("workspace-invite-error")).toHaveTextContent("reasonRequired")
    expect(admin.inviteToWorkspace).not.toHaveBeenCalled()
  })

  /**
   * The token is shown once, from the create response, and never stored. The
   * dialog is the only place it ever appears.
   */
  it("mints a workspace invitation and shows the token once", async () => {
    const admin = adminStub()
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />)
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), {
      target: { value: "  onboarding  " },
    })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    expect(await screen.findByTestId("workspace-invite-token")).toHaveTextContent("one-time-token")
    expect(admin.inviteToWorkspace).toHaveBeenCalledWith({
      role: "member",
      reason: "onboarding",
      expiresInDays: 7,
    })
    // The expiry goes through the locale formatter, not the runtime default.
    expect(screen.getByTestId("workspace-invite-issued")).toHaveTextContent(
      `expires(date(${Date.UTC(2030, 0, 1)}/medium/short))`
    )
  })

  it("offers only seat terms longer than the link", () => {
    expect(seatTermsFor(1)).toEqual([7, 30, 90, 180])
    expect(seatTermsFor(7)).toEqual([30, 90, 180])
    expect(seatTermsFor(30)).toEqual([90, 180])
  })

  it("binds a recipient and a seat term, and says both once issued (F06)", async () => {
    const seatEnd = Date.UTC(2030, 1, 1)
    const admin = adminStub({
      inviteToWorkspace: jest.fn(async () => ({
        id: "inv_1",
        orgId: "org_acme",
        workspaceId: "proj_1",
        workspaceRole: "member" as const,
        createdBy: "usr_ada",
        expiresAt: Date.UTC(2030, 0, 1),
        createdAt: 1,
        token: "one-time-token",
        recipientEmail: "x@y.org",
        seatExpiresAt: seatEnd,
      })),
    })
    const user = userEvent.setup()
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />)
    await user.click(screen.getByTestId("workspace-invite-seat-term"))
    await user.click(await screen.findByRole("option", { name: "seatTermDays(30)" }))
    fireEvent.change(screen.getByTestId("workspace-invite-recipient-input"), {
      target: { value: " x@y.org " },
    })
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), {
      target: { value: "contractor" },
    })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    expect(await screen.findByTestId("workspace-invite-seat-end")).toHaveTextContent(
      `seatEnds(date(${seatEnd}/medium/undefined))`
    )
    expect(screen.getByTestId("workspace-invite-recipient")).toHaveTextContent(
      "recipientOnly(x@y.org)"
    )
    expect(admin.inviteToWorkspace).toHaveBeenCalledWith({
      role: "member",
      reason: "contractor",
      expiresInDays: 7,
      recipientEmail: "x@y.org",
      seatExpiresInDays: 30,
    })
  })

  /** A long form on a short window scrolls inside the dialog instead of off-screen. */
  it("caps the dialog's height and scrolls its content", () => {
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={adminStub()} />)
    expect(screen.getByTestId("workspace-invite-dialog")).toHaveClass(
      "max-h-[85dvh]",
      "overflow-y-auto"
    )
  })

  it("offers the org scope only to somebody who may manage the org", () => {
    const { rerender } = render(
      <WorkspaceInviteDialog open onOpenChange={() => {}} admin={adminStub()} />
    )
    expect(screen.queryByTestId("workspace-invite-scope")).not.toBeInTheDocument()
    rerender(
      <WorkspaceInviteDialog
        open
        onOpenChange={() => {}}
        admin={adminStub({ canManageOrg: true })}
      />
    )
    expect(screen.getByTestId("workspace-invite-scope")).toBeInTheDocument()
  })

  /** An org invitation is a different server call with a different role set. */
  it("mints an org invitation when the org scope is chosen", async () => {
    const onIssued = jest.fn()
    const admin = adminStub({
      canManageOrg: true,
      inviteToOrg: jest.fn(async () => ({
        id: "inv_2",
        orgId: "org_acme",
        orgRole: "member" as const,
        createdBy: "usr_ada",
        expiresAt: Date.UTC(2030, 0, 1),
        createdAt: 1,
        token: "org-token",
      })),
    })
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} onIssued={onIssued} />)
    fireEvent.click(screen.getByTestId("workspace-invite-scope-org"))
    expect(screen.getByTestId("workspace-invite-scope-org")).toHaveAttribute("aria-pressed", "true")
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "hire" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    expect(await screen.findByTestId("workspace-invite-token")).toHaveTextContent("org-token")
    expect(admin.inviteToOrg).toHaveBeenCalledWith({
      role: "member",
      reason: "hire",
      expiresInDays: 7,
    })
    expect(admin.inviteToWorkspace).not.toHaveBeenCalled()
    expect(onIssued).toHaveBeenCalledWith(expect.objectContaining({ id: "inv_2" }))
  })

  it("copies the token and reports the copy, and Done closes the dialog", async () => {
    const writeText = jest.fn(async () => undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const onOpenChange = jest.fn()
    const admin = adminStub()
    render(<WorkspaceInviteDialog open onOpenChange={onOpenChange} admin={admin} />)
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "r" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    await screen.findByTestId("workspace-invite-token")
    fireEvent.click(screen.getByTestId("workspace-invite-copy"))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("one-time-token"))
    await waitFor(() =>
      expect(screen.getByTestId("workspace-invite-copy")).toHaveTextContent("copied")
    )
    fireEvent.click(screen.getByRole("button", { name: "done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("Cancel closes without minting", () => {
    const onOpenChange = jest.fn()
    const admin = adminStub()
    render(<WorkspaceInviteDialog open onOpenChange={onOpenChange} admin={admin} />)
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(admin.inviteToWorkspace).not.toHaveBeenCalled()
  })

  it("shows the server's refusal instead of a token", async () => {
    const admin = adminStub({
      inviteToWorkspace: jest.fn(async () => {
        throw new Error("only a maintainer may invite")
      }),
    })
    render(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />)
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "r" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    // The headline is translated. The server's sentence is its {message} value.
    expect(await screen.findByTestId("workspace-invite-error")).toHaveTextContent("errors.server")
    expect(screen.queryByTestId("workspace-invite-token")).not.toBeInTheDocument()
  })

  it("forgets the token when closed", async () => {
    const admin = adminStub()
    const { rerender } = render(
      <WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />
    )
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "r" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    await screen.findByTestId("workspace-invite-token")
    rerender(<WorkspaceInviteDialog open={false} onOpenChange={() => {}} admin={admin} />)
    rerender(<WorkspaceInviteDialog open onOpenChange={() => {}} admin={admin} />)
    await waitFor(() =>
      expect(screen.queryByTestId("workspace-invite-token")).not.toBeInTheDocument()
    )
    expect(screen.getByTestId("workspace-invite-reason")).toHaveValue("")
  })

  it("keeps submit off while a write is in flight or the person may not invite", () => {
    const { rerender } = render(
      <WorkspaceInviteDialog open onOpenChange={() => {}} admin={adminStub({ busy: true })} />
    )
    expect(screen.getByTestId("workspace-invite-submit")).toBeDisabled()
    rerender(
      <WorkspaceInviteDialog
        open
        onOpenChange={() => {}}
        admin={adminStub({ canManageWorkspace: false })}
      />
    )
    expect(screen.getByTestId("workspace-invite-submit")).toBeDisabled()
  })
  it("offers only roles the operator can grant to a new member", async () => {
    const user = userEvent.setup()
    render(
      <WorkspaceInviteDialog
        open
        onOpenChange={jest.fn()}
        admin={adminStub({ canManageOrg: true })}
      />
    )
    await user.click(screen.getByTestId("workspace-invite-role"))
    expect(await screen.findByRole("option", { name: "workspaceRole.member" })).toBeVisible()
    expect(screen.queryByRole("option", { name: "workspaceRole.maintainer" })).toBeNull()
    await user.keyboard("{Escape}")
    await user.click(screen.getByTestId("workspace-invite-scope-org"))
    await user.click(screen.getByTestId("workspace-invite-role"))
    expect(await screen.findByRole("option", { name: "orgRole.member" })).toBeVisible()
    expect(screen.queryByRole("option", { name: "orgRole.owner" })).toBeNull()
    expect(screen.queryByRole("option", { name: "orgRole.admin" })).toBeNull()
  })

  it("requires a fresh term when a longer link invalidates a fixed seat", async () => {
    const user = userEvent.setup()
    const admin = adminStub()
    render(<WorkspaceInviteDialog open onOpenChange={jest.fn()} admin={admin} />)
    const pick = async (field: string, name: string) => {
      await user.click(screen.getByTestId("workspace-invite-" + field))
      await user.click(await screen.findByRole("option", { name }))
    }
    await pick("seat-term", "seatTermDays(30)")
    await pick("expiry", "expiryDays(30)")
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "review" } })
    expect(screen.getByRole("alert")).toHaveTextContent("seatTermInvalid")
    expect(screen.getByTestId("workspace-invite-submit")).toBeDisabled()
    await pick("expiry", "expiryDays(7)")
    expect(screen.getByTestId("workspace-invite-submit")).toBeDisabled()
    await pick("seat-term", "seatTermDays(90)")
    await user.click(screen.getByTestId("workspace-invite-submit"))
    expect(admin.inviteToWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ seatExpiresInDays: 90 })
    )
  })
  it("issues one invitation per unique recipient and keeps successes visible alongside failures", async () => {
    const issued = jest.fn()
    const admin = adminStub({
      inviteToWorkspace: jest
        .fn()
        .mockResolvedValueOnce({
          id: "inv_test",
          token: "invite-a",
          workspaceRole: "member",
          recipientEmail: "a@example.org",
          expiresAt: 5000,
        })
        .mockRejectedValueOnce(new Error("failed")),
    })
    render(<WorkspaceInviteDialog open onOpenChange={jest.fn()} admin={admin} onIssued={issued} />)
    fireEvent.change(screen.getByTestId("workspace-invite-recipient-input"), {
      target: { value: "a@example.org, b@example.org, a@example.org" },
    })
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "team" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
    expect(await screen.findByRole("alert")).toHaveTextContent("b@example.org")
    expect(screen.getByTestId("workspace-invite-token")).toHaveTextContent("invite-a")
    expect(admin.inviteToWorkspace).toHaveBeenCalledTimes(2)
    expect(admin.inviteToWorkspace).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ recipientEmail: "b@example.org" })
    )
    expect(issued).toHaveBeenCalledTimes(1)
  })
})

describe("a batch under way (M05, M06)", () => {
  const answer = (recipientEmail: string) => ({
    id: `inv_${recipientEmail}`,
    token: `token-${recipientEmail}`,
    workspaceRole: "member" as const,
    recipientEmail,
    expiresAt: 5000,
  })

  function held() {
    const pending: Array<{ email: string; answer: () => void }> = []
    const inviteToWorkspace = jest.fn(
      ({ recipientEmail = "" }: { recipientEmail?: string }) =>
        new Promise((resolve) =>
          pending.push({ email: recipientEmail, answer: () => resolve(answer(recipientEmail)) })
        )
    )
    return { pending, admin: adminStub({ inviteToWorkspace: inviteToWorkspace as never }) }
  }

  function send(emails: string) {
    fireEvent.change(screen.getByTestId("workspace-invite-recipient-input"), {
      target: { value: emails },
    })
    fireEvent.change(screen.getByTestId("workspace-invite-reason"), { target: { value: "team" } })
    fireEvent.click(screen.getByTestId("workspace-invite-submit"))
  }

  it("shows and announces each link as soon as it exists, and asks before closing on the rest", async () => {
    const { pending, admin } = held()
    const onOpenChange = jest.fn()
    const onIssued = jest.fn()
    render(
      <WorkspaceInviteDialog open onOpenChange={onOpenChange} admin={admin} onIssued={onIssued} />
    )
    send("a@x.org, b@x.org, c@x.org")
    expect(await screen.findByText("progress(0,3)")).toBeVisible()
    await act(async () => pending[0]!.answer())
    expect(screen.getByTestId("workspace-invite-token")).toHaveTextContent("token-a@x.org")
    expect(onIssued).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "done" }))
    const stop = screen.getByTestId("workspace-invite-stop")
    expect(stop).toHaveTextContent("stopBody(b@x.org)")
    expect(stop).toHaveTextContent("stopUnsent(c@x.org)")
    expect(onOpenChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "stopKeep" }))
    expect(screen.queryByTestId("workspace-invite-stop")).toBeNull()

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    fireEvent.click(await screen.findByRole("button", { name: "stopConfirm" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("announces the one that lands after closing, and sends no further", async () => {
    const { pending, admin } = held()
    const onIssued = jest.fn()
    const props = { onOpenChange: jest.fn(), admin, onIssued }
    const { rerender } = render(<WorkspaceInviteDialog open {...props} />)
    send("a@x.org, b@x.org")
    await waitFor(() => expect(pending).toHaveLength(1))
    rerender(<WorkspaceInviteDialog open={false} {...props} />)
    await act(async () => pending[0]!.answer())
    expect(onIssued).toHaveBeenCalledTimes(1)
    expect(pending).toHaveLength(1)
    // Opening again starts a clean form that closes without asking.
    rerender(<WorkspaceInviteDialog open {...props} />)
    fireEvent.click(await screen.findByRole("button", { name: "cancel" }))
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  it("reads one person out of every spelling of an address", () => {
    expect(inviteRecipients(" A@x.org ,a@X.org；b@x.org、B@x.org，c@x.org\n c@x.org ;")).toEqual([
      "A@x.org",
      "b@x.org",
      "c@x.org",
    ])
    expect(inviteRecipients(" , ")).toEqual([])
  })
})

describe("invitationLink", () => {
  it("points at /invite with the token, on this origin", async () => {
    const { invitationLink } = await import("./workspace-invite-dialog")
    expect(invitationLink("a b")).toBe(`${window.location.origin}/invite?token=a%20b`)
  })

  it("prefers the deployment's web origin, and refuses a shell origin nobody else can open", async () => {
    const { invitationLink } = await import("./workspace-invite-dialog")
    expect(invitationLink("t", "https://app.example.com", "tauri://localhost")).toBe(
      "https://app.example.com/invite?token=t"
    )
    expect(invitationLink("t", null, "tauri://localhost")).toBeNull()
    expect(invitationLink("t", null, "capacitor://localhost")).toBeNull()
    expect(invitationLink("t", null, "https://cognia.example")).toBe(
      "https://cognia.example/invite?token=t"
    )
  })
})
