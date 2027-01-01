/** @jest-environment jsdom */

import { useState } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { SessionInvite } from "@cognia/agent-config-types"

const mockToast = { error: jest.fn(), success: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    success: (...args: unknown[]) => mockToast.success(...args),
  },
}))
let mockNow = 1_000
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useNow: () => new Date(mockNow),
}))
const mockCopy = jest.fn()
jest.mock("@/hooks/ui/use-copy", () => ({
  copyTextToClipboard: (...args: unknown[]) => mockCopy(...args),
}))

import { useServerAnswer } from "@/hooks/collab/use-server-answer"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { SharedRoomInvites, type CreatedInvite } from "./shared-room-invites"

const invite = (id: string, patch: Partial<SessionInvite> = {}): SessionInvite => ({
  id,
  sessionId: "room_1",
  role: "member",
  approver: false,
  guest: false,
  targetUserId: `for_${id}`,
  expiresAt: 10_000,
  status: "pending",
  createdByUserId: "me",
  createdAt: 1,
  ...patch,
})

function createServer(rows: SessionInvite[] = []) {
  const held = new Map(rows.map((row) => [row.id, row]))
  let count = 0
  return {
    held,
    client: {
      baseUrl: "https://collab.test",
      listSessionInvites: jest.fn(async () => [...held.values()]),
      createSessionInvite: jest.fn(async () => {
        count += 1
        const created = invite(`new_${count}`)
        held.set(created.id, created)
        return { invite: created, token: `token_${count}` }
      }),
      revokeSessionInvite: jest.fn(async (_org: string, _room: string, id: string) => {
        held.set(id, { ...held.get(id)!, status: "revoked" })
      }),
    },
  }
}

function Invites({
  server,
  blocked,
}: {
  server: ReturnType<typeof createServer>
  blocked?: { reason: string }
}) {
  const context = { orgId: "org_1", userId: "me", client: server.client }
  const invites = useServerAnswer(
    context as unknown as CurrentCollabContext,
    "invites",
    [],
    ({ client }) => client.listSessionInvites("org_1", "room_1")
  )
  const [created, setCreated] = useState<CreatedInvite | null>(null)
  return (
    <>
      <button onClick={invites.reload}>read again</button>
      <SharedRoomInvites
        client={server.client as never}
        orgId="org_1"
        sessionId="room_1"
        invites={invites}
        created={created}
        onCreated={setCreated}
        blocked={blocked}
      />
    </>
  )
}

async function createInvite(server: ReturnType<typeof createServer>) {
  const user = userEvent.setup()
  const view = render(<Invites server={server} />)
  await user.type(await screen.findByLabelText("userId"), "usr_2")
  await user.click(screen.getByRole("button", { name: "createInvite" }))
  await screen.findByRole("button", { name: "copyInvite" })
  return { user, view }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockNow = 1_000
  mockCopy.mockResolvedValue(true)
})

it("offers the token of a new invite, and says it was copied once it was", async () => {
  const server = createServer()
  const { user } = await createInvite(server)
  expect(server.client.createSessionInvite).toHaveBeenCalledWith(
    "org_1",
    "room_1",
    expect.objectContaining({ targetUserId: "usr_2", role: "member", guest: false })
  )
  await user.click(screen.getByRole("button", { name: "copyInvite" }))
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("inviteCopied"))
  expect(mockCopy).toHaveBeenCalledWith("token_1", expect.anything())
})

it("says so when the clipboard refuses, and leaves a way to get the token (C07)", async () => {
  mockCopy.mockResolvedValueOnce(false)
  const { user } = await createInvite(createServer())
  await user.click(screen.getByRole("button", { name: "copyInvite" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("inviteCopyFailed")
  expect(screen.getByLabelText("inviteToken")).toHaveValue("token_1")
  expect(mockToast.success).not.toHaveBeenCalled()

  await user.click(screen.getByRole("button", { name: "copyInvite" }))
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("inviteCopied"))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("takes the token back once its invite is revoked (C07)", async () => {
  const { user } = await createInvite(createServer())
  await user.click(screen.getByRole("button", { name: "revokeInvite" }))
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "copyInvite" })).not.toBeInTheDocument()
  )
})

it("takes the token back once its invite expired (C07)", async () => {
  const server = createServer()
  const { view } = await createInvite(server)
  mockNow = 10_000
  view.rerender(<Invites server={server} />)
  expect(screen.queryByRole("button", { name: "copyInvite" })).not.toBeInTheDocument()
  expect(screen.getByText("inviteExpired")).toBeInTheDocument()
})

it("takes the token back once its invite was used (C07)", async () => {
  const server = createServer()
  const { user } = await createInvite(server)
  server.held.set("new_1", { ...server.held.get("new_1")!, status: "accepted" })
  await user.click(screen.getByRole("button", { name: "read again" }))
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "copyInvite" })).not.toBeInTheDocument()
  )
})

it("keeps an invite it could not revoke, and says so", async () => {
  const server = createServer([invite("old")])
  server.client.revokeSessionInvite.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  const user = userEvent.setup()
  render(<Invites server={server} />)
  await user.click(await screen.findByRole("button", { name: "revokeInvite" }))
  await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("revokeInviteFailed"))
  expect(screen.getByText("for_old")).toBeInTheDocument()
})

it("creates nothing while the organization is not offered it", async () => {
  const server = createServer()
  const user = userEvent.setup()
  render(<Invites server={server} blocked={{ reason: "paused" }} />)
  await user.type(await screen.findByLabelText("userId"), "usr_2")
  const create = screen.getByRole("button", { name: "createInvite" })
  expect(create).toBeDisabled()
  expect(create).toHaveAttribute("title", "paused")
})
