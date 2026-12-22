/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useNow: () => new Date(5000),
  useFormatter: () => ({ dateTime: () => "Jan 4" }),
  useTranslations: (namespace: string) => (key: string) => `${namespace}.${key}`,
}))

import type { WorkspaceRosterEntry } from "@/lib/db/identity"
import type { WorkspaceRole } from "@/types/identity"

import { LeaveWorkspaceDialog, planLeave } from "./leave-workspace-dialog"

function entry(userId: string, role: WorkspaceRole, guest = false): WorkspaceRosterEntry {
  return {
    membership: { id: `m_${userId}`, workspaceId: "proj_1", userId, role } as never,
    user: { id: userId, displayName: userId.replace(/^usr_/, "") } as never,
    guest,
  }
}

describe("planLeave", () => {
  it("asks for a successor only from the last org-member maintainer", () => {
    const roster = [entry("usr_ada", "maintainer"), entry("usr_cleo", "member")]
    expect(planLeave(roster, ["usr_ada"]).needsSuccessor).toBe(true)
    expect(planLeave(roster, ["usr_cleo"]).needsSuccessor).toBe(false)
    const twoMaintainers = [...roster, entry("usr_dan", "maintainer")]
    expect(planLeave(twoMaintainers, ["usr_ada"]).needsSuccessor).toBe(false)
  })

  it("does not count a guest maintainer, and never offers a guest", () => {
    const roster = [
      entry("usr_ada", "maintainer"),
      entry("usr_gus", "maintainer", true),
      entry("usr_cleo", "viewer"),
    ]
    const plan = planLeave(roster, ["usr_ada"])
    expect(plan.needsSuccessor).toBe(true)
    expect(plan.candidates.map((row) => row.membership.userId)).toEqual(["usr_cleo"])
  })

  it("never asks a guest maintainer, who has no roster to hand over", () => {
    const alone = [entry("usr_gus", "maintainer", true), entry("usr_hal", "member", true)]
    expect(planLeave(alone, ["usr_gus"])).toMatchObject({ hasSeat: true, needsSuccessor: false })
    const seated = [entry("usr_gus", "maintainer", true), entry("usr_cleo", "member")]
    expect(planLeave(seated, ["usr_gus"]).needsSuccessor).toBe(false)
  })

  it("ignores expired maintainers and successor candidates at the exact deadline", () => {
    const old = entry("old", "maintainer")
    old.membership.expiresAt = 42
    const next = entry("next", "member")
    next.membership.expiresAt = 43
    const roster = [entry("self", "maintainer"), old, next]
    expect(planLeave(roster, ["self"], 42)).toMatchObject({
      needsSuccessor: true,
      candidates: [next],
    })
    expect(planLeave(roster, ["self"], 43).candidates).toEqual([])
  })

  it("recognises the reader under a legacy alias", () => {
    const roster = [entry("usr_old_ada", "maintainer"), entry("usr_cleo", "member")]
    expect(planLeave(roster, ["usr_ada", "usr_old_ada"]).needsSuccessor).toBe(true)
  })
})

describe("LeaveWorkspaceDialog", () => {
  it("leaves without a successor when none is owed", () => {
    const onConfirm = jest.fn()
    render(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_ada", "member"), entry("usr_cleo", "maintainer")]}
        selfUserIds={["usr_ada"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
      />
    )
    expect(screen.getByTestId("workspace-leave-dialog")).toHaveTextContent(
      "workspace.members.leave.body"
    )
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))
    expect(onConfirm).toHaveBeenCalledWith({})
  })

  it("names the successor the last maintainer picks", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    render(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_ada", "maintainer"), entry("usr_cleo", "member")]}
        selfUserIds={["usr_ada"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
      />
    )
    expect(screen.getByTestId("workspace-leave-confirm")).toBeDisabled()
    await user.click(screen.getByTestId("workspace-leave-successor"))
    await user.click(await screen.findByRole("option", { name: "cleo" }))
    await waitFor(() => expect(screen.getByTestId("workspace-leave-confirm")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))
    expect(onConfirm).toHaveBeenCalledWith({ successorUserId: "usr_cleo" })
  })

  it("lets a guest maintainer go when nobody from the org is seated", () => {
    const onConfirm = jest.fn()
    render(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_gus", "maintainer", true), entry("usr_hal", "member", true)]}
        selfUserIds={["usr_gus"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
      />
    )
    expect(screen.queryByTestId("workspace-leave-no-candidates")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-leave-confirm"))
    expect(onConfirm).toHaveBeenCalledWith({})
  })

  it("says why it cannot leave when nobody here could take over", () => {
    render(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_ada", "maintainer"), entry("usr_gus", "member", true)]}
        selfUserIds={["usr_ada"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByTestId("workspace-leave-no-candidates")).toHaveTextContent(
      "workspace.members.leave.noCandidates"
    )
    expect(screen.getByTestId("workspace-leave-confirm")).toBeDisabled()
  })

  it("is closed when not open and holds while a write is in flight", () => {
    const { rerender } = render(
      <LeaveWorkspaceDialog
        open={false}
        roster={[entry("usr_ada", "member")]}
        selfUserIds={["usr_ada"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.queryByTestId("workspace-leave-dialog")).not.toBeInTheDocument()
    rerender(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_ada", "member")]}
        selfUserIds={["usr_ada"]}
        busy
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByTestId("workspace-leave-confirm")).toBeDisabled()
  })
  it("explains the end of a limited term before handing over", async () => {
    const successor = entry("usr_cleo", "member")
    successor.membership.expiresAt = Date.UTC(2030, 0, 4)
    render(
      <LeaveWorkspaceDialog
        open
        roster={[entry("usr_ada", "maintainer"), successor]}
        selfUserIds={["usr_ada"]}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    const user = userEvent.setup()
    await user.click(screen.getByTestId("workspace-leave-successor"))
    await user.click(await screen.findByRole("option", { name: /cleo/ }))
    expect(screen.getByTestId("workspace-leave-dialog")).toHaveTextContent("successorTermEnds")
  })
})
