/** @jest-environment jsdom */

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { SessionMembership, SessionRole } from "@cognia/agent-config-types"

const mockToast = { error: jest.fn(), success: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    success: (...args: unknown[]) => mockToast.success(...args),
  },
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

import { useServerAnswer } from "@/hooks/collab/use-server-answer"
import { CollabConflictError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { SharedRoomMembers } from "./shared-room-members"

const member = (
  userId: string,
  role: SessionRole,
  patch: Partial<SessionMembership> = {}
): SessionMembership => ({
  sessionId: "room_1",
  userId,
  role,
  approver: false,
  guest: false,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
})

/** A server holding the members, which compares a role with the one it replaces. */
function createServer(rows: SessionMembership[]) {
  const held = new Map(rows.map((row) => [row.userId, row]))
  return {
    held,
    client: {
      baseUrl: "https://collab.test",
      listSessionMembers: jest.fn(async () => [...held.values()]),
      updateSessionMember: jest.fn(
        async (
          _org: string,
          _room: string,
          userId: string,
          patch: { role?: SessionRole; expectedRole?: SessionRole; approver?: boolean }
        ) => {
          const row = held.get(userId)!
          if (patch.role && patch.expectedRole !== row.role)
            throw new CollabConflictError("conflict", row)
          const { expectedRole: _expected, ...fields } = patch
          const next = { ...row, ...fields }
          held.set(userId, next)
          return next
        }
      ),
      removeSessionMember: jest.fn(async (_org: string, _room: string, userId: string) => {
        held.delete(userId)
      }),
    },
  }
}

function Members({
  server,
  me = "me",
  canManage = true,
}: {
  server: ReturnType<typeof createServer>
  me?: string
  canManage?: boolean
}) {
  const context = { orgId: "org_1", userId: me, client: server.client }
  const members = useServerAnswer(
    context as unknown as CurrentCollabContext,
    "members",
    [],
    ({ client }) => client.listSessionMembers("org_1", "room_1")
  )
  return (
    <SharedRoomMembers
      client={server.client as never}
      orgId="org_1"
      sessionId="room_1"
      title="Sprint room"
      members={members}
      me={members.value?.find((row) => row.userId === me) ?? null}
      canManage={canManage}
    />
  )
}

const roleOf = (userId: string) =>
  screen.getByRole("combobox", { name: `roleFor:${JSON.stringify({ user: userId })}` })
const approverOf = (userId: string) =>
  screen.getByRole("checkbox", { name: `toggleApprover:${JSON.stringify({ user: userId })}` })

async function choose(user: ReturnType<typeof userEvent.setup>, userId: string, role: string) {
  await user.click(roleOf(userId))
  await user.click(await screen.findByRole("option", { name: `roles.${role}` }))
}

beforeEach(() => jest.clearAllMocks())

it("sends only the setting that was changed (C06)", async () => {
  const server = createServer([member("me", "owner"), member("other", "member", { guest: true })])
  server.held.set("plain", member("plain", "member"))
  const user = userEvent.setup()
  render(<Members server={server} />)
  await user.click(await screen.findByRole("checkbox", { name: /toggleApprover.*plain/ }))
  await waitFor(() =>
    expect(server.client.updateSessionMember).toHaveBeenLastCalledWith("org_1", "room_1", "plain", {
      approver: true,
    })
  )
  await waitFor(() => expect(roleOf("plain")).toBeEnabled())
  await choose(user, "plain", "viewer")
  await waitFor(() =>
    expect(server.client.updateSessionMember).toHaveBeenLastCalledWith("org_1", "room_1", "plain", {
      role: "viewer",
      expectedRole: "member",
    })
  )
  expect(server.held.get("plain")).toMatchObject({ role: "viewer", approver: true })
})

it("keeps both changes when two people change one member at the same time (C06)", async () => {
  const server = createServer([member("me", "owner"), member("other", "member")])
  const user = userEvent.setup()
  render(<Members server={server} />)
  await screen.findByRole("combobox", { name: /other/ })
  // Somebody else makes them a viewer; this screen still shows a member.
  server.held.set("other", member("other", "viewer"))
  await user.click(approverOf("other"))
  await waitFor(() => expect(roleOf("other")).toHaveTextContent("roles.viewer"))
  expect(server.held.get("other")).toMatchObject({ role: "viewer", approver: true })
  expect(mockToast.error).not.toHaveBeenCalled()
})

it("shows the role somebody else set instead of replacing it (C06)", async () => {
  const server = createServer([member("me", "owner"), member("other", "member")])
  const user = userEvent.setup()
  render(<Members server={server} />)
  await screen.findByRole("combobox", { name: /other/ })
  server.held.set("other", member("other", "maintainer"))
  await choose(user, "other", "viewer")
  await waitFor(() => expect(roleOf("other")).toHaveTextContent("roles.maintainer"))
  expect(mockToast.error).toHaveBeenCalledWith('memberChanged:{"user":"other"}')
  expect(server.held.get("other")?.role).toBe("maintainer")
})

it("removes a member only after saying what follows (C10)", async () => {
  const server = createServer([
    member("me", "owner"),
    member("other", "member", { displayName: "Ada" }),
  ])
  const user = userEvent.setup()
  render(<Members server={server} />)
  await user.click(await screen.findByRole("button", { name: "remove" }))
  let dialog = await screen.findByRole("alertdialog", { name: 'removeMemberTitle:{"user":"Ada"}' })
  expect(dialog).toHaveTextContent('removeMemberWarning:{"user":"Ada","title":"Sprint room"}')
  await user.click(within(dialog).getByRole("button", { name: "cancel" }))
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  expect(server.client.removeSessionMember).not.toHaveBeenCalled()

  await user.click(screen.getByRole("button", { name: "remove" }))
  dialog = await screen.findByRole("alertdialog")
  await user.click(within(dialog).getByRole("button", { name: "remove" }))
  await waitFor(() => expect(screen.queryByText("Ada")).not.toBeInTheDocument())
  expect(server.client.removeSessionMember).toHaveBeenCalledWith("org_1", "room_1", "other")
  // And how they can come back.
  expect(mockToast.success).toHaveBeenCalledWith('memberRemoved:{"user":"Ada"}')
})

it("only shows roles to somebody who may not manage members", async () => {
  const server = createServer([member("me", "viewer"), member("other", "owner")])
  render(<Members server={server} canManage={false} />)
  expect(await screen.findByText("roles.owner")).toBeInTheDocument()
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "remove" })).not.toBeInTheDocument()
})
