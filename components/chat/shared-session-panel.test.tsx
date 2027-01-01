/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type {
  ChatSession,
  SessionInvite,
  SessionMembership,
  SessionRole,
} from "@cognia/agent-config-types"

const mockToast = { error: jest.fn(), success: jest.fn(), warning: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    success: (...args: unknown[]) => mockToast.success(...args),
    warning: (...args: unknown[]) => mockToast.warning(...args),
  },
}))
const resolveContext = jest.fn()
const mockClose = jest.fn()
const mockActive = jest.fn()
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ closeSession: mockClose, setActiveSession: mockActive }) },
}))
const mockSync = jest.fn()
jest.mock("@/lib/collab/shared-chat-sync", () => ({
  ...jest.requireActual("@/lib/collab/shared-chat-sync"),
  syncSharedSession: (...args: unknown[]) => mockSync(...args),
}))
// Sharing a private conversation has its own suite (`shared-session-share.test.tsx`).
const mockConvert = jest.fn()
jest.mock("@/lib/collab/shared-chat-conversion", () => ({
  ...jest.requireActual("@/lib/collab/shared-chat-conversion"),
  convertLocalSessionToShared: (...args: unknown[]) => mockConvert(...args),
}))
const mockShareFromNow = jest.fn()
jest.mock("@/lib/collab/shared-chat-from-now", () => ({
  shareConversationFromNow: (...args: unknown[]) => mockShareFromNow(...args),
}))
jest.mock("@/hooks/chat/use-conversation-summary-draft", () => ({
  useConversationSummaryDraft: () => ({
    text: "",
    setText: jest.fn(),
    generating: false,
    fallback: null,
    generate: jest.fn(),
    reset: jest.fn(),
  }),
  readVisibleSessionMessages: () => [],
}))
const mockDeleteFails = jest.fn()
jest.mock("@/lib/chat/session-deletion", () => {
  const actual = jest.requireActual("@/lib/chat/session-deletion")
  return {
    ...actual,
    deleteSessionsWithTeardown: async (...args: unknown[]) => {
      mockDeleteFails()
      return actual.deleteSessionsWithTeardown(...args)
    },
  }
})
const mockAnnounce = jest.fn()
jest.mock("@/lib/filespace/lifecycle", () => ({
  ...jest.requireActual("@/lib/filespace/lifecycle"),
  announceFileSpaceSessionsChanged: (...args: unknown[]) => mockAnnounce(...args),
}))
jest.mock("@/components/shell/use-shell-nav", () => ({
  useShellNav: () => ({ switchToDm: jest.fn() }),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ setActiveProject: jest.fn() }) },
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  useNow: () => new Date(),
  useFormatter: () => ({ list: (items: Iterable<string>) => [...items].join(", ") }),
}))
const mockRevokeLink = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/share/client", () => ({
  ...jest.requireActual("@/lib/share/client"),
  revokeShareLink: (...args: unknown[]) => mockRevokeLink(...args),
}))
// The rollout gates. Unknown by default, which is what an older server or
// an unanswered request looks like: the panel's own gates decide alone.
type MockGate = {
  known: boolean
  decision: { key: string; state: string; reason: string | null; policyRevision: number } | null
  canStart: boolean
  canMutate: boolean
  canRead: boolean
}
const unknownGate: MockGate = {
  known: false,
  decision: null,
  canStart: true,
  canMutate: true,
  canRead: true,
}
const mockGates: Record<string, MockGate> = {}
let mockAvailability: Record<string, unknown> = { state: "available" }
jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({
  useSharedChatAvailability: () => mockAvailability,
}))
jest.mock("@/hooks/collab/use-collab-feature", () => ({
  useCollabFeature: (key: string) => mockGates[key] ?? unknownGate,
}))
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: (...args: unknown[]) => resolveContext(...args),
}))
// The members' Files section has its own suite; here only where it mounts.
jest.mock("./shared-session-files", () => ({
  SharedSessionFiles: (props: {
    orgId: string
    sessionId: string
    role: string | null
    canRemoveHost?: boolean
  }) => (
    <div
      data-testid="shared-session-files"
      data-role={props.role ?? ""}
      data-can-remove-host={String(Boolean(props.canRemoveHost))}
    >
      {`${props.orgId}/${props.sessionId}`}
    </div>
  ),
}))

import { CollabError } from "@/lib/collab/client"
import { putCollabChatSyncState, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { getDb } from "@/lib/db/schema"
import { recordSharedLink } from "@/lib/db/shared-links"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { SharedSessionPanel } from "./shared-session-panel"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const ENDPOINT = "https://collab.test"
const KEY = sharedChatCacheKey("org_1", "shared_1", ENDPOINT)

function session(collaboration?: ChatSession["collaboration"]): ChatSession {
  return {
    id: "local_1",
    projectId: "workspace_1",
    title: "Conversation",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    collaboration,
  }
}
const shared = session({
  endpoint: ENDPOINT,
  orgId: "org_1",
  workspaceId: "workspace_1",
  sessionId: "shared_1",
  policyRevision: 1,
  syncCursor: 0,
})

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  jest.clearAllMocks()
  mockDeleteFails.mockReset()
  resolveContext.mockReset().mockResolvedValue(null)
  mockAvailability = { state: "available" }
  await dbFixture.restore()
  await getDb().sessions.put(shared)
  await getDb().messages.bulkPut([
    {
      id: "old",
      sessionId: "local_1",
      role: "user",
      parts: [],
      collaboration: {
        remoteMessageId: "old",
        author: { kind: "human", id: "me" },
        sourceEventId: "e1",
        eventSequence: 100,
        version: 2,
      },
      createdAt: 1,
    },
    ...Array.from({ length: 50 }, (_, index) => ({
      id: `later-${index}`,
      sessionId: "local_1",
      role: "user" as const,
      parts: [],
      collaboration: {
        remoteMessageId: `later-${index}`,
        author: { kind: "human" as const, id: "me" },
        sourceEventId: `e-${index}`,
        eventSequence: index + 4,
        version: 1,
      },
      createdAt: index + 4,
    })),
  ])
})

const member = (
  userId: string,
  role: SessionRole,
  patch: Partial<SessionMembership> = {}
): SessionMembership => ({
  sessionId: "shared_1",
  userId,
  role,
  approver: false,
  guest: false,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
})
const invite = (id: string, expiresAt: number): SessionInvite => ({
  id,
  sessionId: "shared_1",
  role: "member",
  approver: false,
  guest: false,
  targetUserId: "invitee",
  expiresAt,
  status: "pending",
  createdByUserId: "me",
  createdAt: 1,
})

function configured(role: SessionRole = "owner") {
  const client = {
    baseUrl: ENDPOINT,
    getSharedSession: jest.fn().mockResolvedValue({
      id: "shared_1",
      title: "Sprint room",
      policyRevision: 1,
      revision: 1,
    }),
    listSessionMembers: jest.fn().mockResolvedValue([member("me", role)]),
    listSessionApprovals: jest.fn().mockResolvedValue([]),
    getActiveSessionRunLease: jest.fn().mockResolvedValue(null),
    listSessionRunQueue: jest
      .fn()
      .mockResolvedValue([
        { id: "queued", status: "queued", requestedByUserId: "me", position: 1 },
      ]),
    myMemberships: jest.fn().mockResolvedValue({ orgRole: "member" }),
    listSessionInvites: jest.fn().mockResolvedValue([invite("invite", 1)]),
    listSessionAuthorizationAudit: jest.fn().mockResolvedValue([]),
    revokeSessionInvite: jest.fn().mockResolvedValue({}),
    removeSessionMember: jest.fn().mockResolvedValue(undefined),
    createSessionInvite: jest.fn(),
    acceptSessionInvite: jest
      .fn()
      .mockResolvedValue({ invite: { id: "invite", sessionId: "shared_1" } }),
    resolveSessionApproval: jest.fn().mockResolvedValue({}),
    cancelSessionRunQueueItem: jest.fn().mockResolvedValue({}),
    createSessionBreakGlassGrant: jest.fn().mockResolvedValue({ id: "grant" }),
    listSessionBreakGlassEvents: jest.fn().mockResolvedValue([{ id: "raw" }]),
    listSessionBreakGlassGrants: jest.fn().mockResolvedValue([]),
    revokeSessionBreakGlassGrant: jest.fn().mockResolvedValue({}),
    deleteSharedSession: jest.fn().mockResolvedValue({}),
    updateSessionMember: jest.fn(),
    updateSharedSession: jest.fn(),
  }
  resolveContext.mockResolvedValue({ orgId: "org_1", userId: "me", client })
  return client
}

const openShared = () => fireEvent.click(screen.getByRole("button", { name: "openSharedSession" }))
const openPrivate = () =>
  fireEvent.click(screen.getByRole("button", { name: "openPrivateSession" }))

describe("the trigger", () => {
  it("stays, inert and naming why, when shared chat is not offered", () => {
    mockAvailability = { state: "unavailable", reason: "not_offered", accountId: "a", checkedAt: 0 }
    render(<SharedSessionPanel session={session()} />)
    const trigger = screen.getByRole("button", { name: "unavailable.not_offered" })
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute("title", "unavailable.not_offered")
    expect(trigger).toHaveAttribute("data-unavailable", "not_offered")
  })

  it("stays usable while the server is only out of reach", () => {
    mockAvailability = {
      state: "unavailable",
      reason: "server_unreachable",
      accountId: "a",
      checkedAt: 0,
    }
    render(<SharedSessionPanel session={session()} />)
    expect(screen.getByRole("button", { name: "openPrivateSession" })).toBeEnabled()
  })

  it("marks local sessions private by default", () => {
    render(<SharedSessionPanel session={session()} />)
    // Icon-only in the header: the state word lives in `title`, not in the row.
    expect(screen.getByRole("button", { name: "openPrivateSession" })).toHaveAttribute(
      "title",
      "private"
    )
  })

  it("marks a server-bound session shared and explains a missing setup", async () => {
    render(<SharedSessionPanel session={shared} />)
    openShared()
    expect(await screen.findByText("notConfigured")).toBeInTheDocument()
  })
})

describe("asking for an AI reply", () => {
  const listener = jest.fn()
  beforeEach(() => window.addEventListener("cognia:shared-request-ai", listener))
  afterEach(() => window.removeEventListener("cognia:shared-request-ai", listener))

  it("targets the latest shared correction, independently from Send", async () => {
    render(<SharedSessionPanel session={shared} />)
    const request = screen.getByRole("button", { name: "requestAI" })
    await waitFor(() => expect(request).toBeEnabled())
    fireEvent.click(request)
    // Corrected last, although 50 newer messages were created after it.
    expect(listener.mock.calls[0][0].detail).toEqual({
      sessionId: "local_1",
      messageId: "old",
      takeover: false,
    })
  })

  it("is inert in an asleep room, and says why", async () => {
    render(<SharedSessionPanel session={{ ...shared, roomSettings: { replyMode: "asleep" } }} />)
    const request = screen.getByRole("button", { name: "requestAI" })
    expect(request).toBeDisabled()
    expect(request).toHaveAttribute("title", "roomAsleep")
    expect(request).toHaveAttribute("data-unavailable", "room_asleep")
    fireEvent.click(request)
    expect(listener).not.toHaveBeenCalled()
  })

  it("stays available while the browser says offline, and never asks on reconnect", async () => {
    render(<SharedSessionPanel session={shared} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "requestAI" })).toBeEnabled())
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
    fireEvent(window, new Event("offline"))
    expect(screen.getByRole("button", { name: "requestAI" })).toBeEnabled()
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
    fireEvent(window, new Event("online"))
    expect(listener).not.toHaveBeenCalled()
  })

  it("requires an explicit takeover action for the queued run", async () => {
    configured()
    render(<SharedSessionPanel session={shared} />)
    openShared()
    const takeover = await screen.findByRole("button", { name: "takeoverExecution" })
    await waitFor(() => expect(takeover).toBeEnabled())
    fireEvent.click(takeover)
    expect(listener.mock.calls[0][0].detail.takeover).toBe(true)
  })

  it("is blocked while shared runs are stopped, and says why", () => {
    mockGates["shared-chat-execution"] = {
      known: true,
      decision: {
        key: "shared-chat-execution",
        state: "read-only",
        reason: "feature_killed",
        policyRevision: 9,
      },
      canStart: false,
      canMutate: false,
      canRead: true,
    }
    try {
      render(<SharedSessionPanel session={shared} />)
      const request = screen.getByRole("button", { name: "requestAI" })
      expect(request).toBeDisabled()
      expect(request).toHaveAttribute("title", "reason.feature_killed")
    } finally {
      delete mockGates["shared-chat-execution"]
    }
  })
})

it("reads a silence verdict in the audit as the room staying quiet, not a decision", async () => {
  const client = configured()
  client.listSessionAuthorizationAudit.mockResolvedValue([
    {
      id: "quiet",
      allowed: true,
      action: "room.silence",
      actorUserId: "me",
      reason: "reply_mode_asleep",
      messageId: "m1",
      trigger: "message",
    },
    {
      id: "refused",
      allowed: true,
      action: "room.silence",
      actorUserId: "other",
      reason: "reply_mode_asleep",
      messageId: "m1",
      trigger: "request",
    },
  ])
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const lines = await screen.findAllByTestId("shared-audit-silence")
  expect(lines.map((line) => line.textContent)).toEqual([
    'silenceVerdictMessage:{"user":"me"}',
    'silenceVerdictRequest:{"user":"other"}',
  ])
  expect(screen.getAllByText("silenceVerdict")).toHaveLength(2)
  expect(screen.queryByText("allowed")).not.toBeInTheDocument()
})

it("shows authorization audit metadata", async () => {
  const client = configured()
  client.listSessionAuthorizationAudit.mockResolvedValue([
    { id: "audit", allowed: true, action: "session.read", actorUserId: "me", reason: "owner" },
    {
      id: "denied",
      allowed: false,
      action: "session.delete",
      actorUserId: "other",
      reason: "member",
    },
  ])
  render(<SharedSessionPanel session={shared} />)
  openShared()
  expect(await screen.findByText("allowed")).toBeInTheDocument()
  expect(screen.getByText("denied")).toBeInTheDocument()
})

describe("leaving and deleting (C08, C10)", () => {
  const copyExists = async () => Boolean(await getDb().sessions.get("local_1"))

  it("does not let the last owner leave", async () => {
    configured()
    render(<SharedSessionPanel session={shared} />)
    openShared()
    expect(await screen.findByRole("button", { name: "leaveConversation" })).toBeDisabled()
    expect(screen.getByText("transferBeforeLeaving")).toBeInTheDocument()
  })

  it("leaves only after saying what follows, and removes the local copy", async () => {
    const client = configured("member")
    render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.click(await screen.findByRole("button", { name: "leaveConversation" }))
    const dialog = await screen.findByRole("alertdialog", {
      name: 'leaveTitle:{"title":"Sprint room"}',
    })
    expect(dialog).toHaveTextContent("leaveWarning")
    fireEvent.click(within(dialog).getByRole("button", { name: "cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(client.removeSessionMember).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "leaveConversation" }))
    fireEvent.click(await screen.findByRole("button", { name: "confirmLeave" }))
    await waitFor(() => expect(mockClose).toHaveBeenCalledWith("local_1"))
    expect(client.removeSessionMember).toHaveBeenCalledWith("org_1", "shared_1", "me")
    expect(await copyExists()).toBe(false)
    // Its live file shares end with it.
    expect(mockAnnounce).toHaveBeenCalledWith(["local_1"])
    expect(mockToast.success).toHaveBeenCalledWith("leftConversation")
  })

  it("says the person left when only the copy is still there, and removes it alone", async () => {
    const client = configured("member")
    mockDeleteFails.mockImplementationOnce(() => {
      throw new Error("disk full")
    })
    const { unmount } = render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.click(await screen.findByRole("button", { name: "leaveConversation" }))
    fireEvent.click(await screen.findByRole("button", { name: "confirmLeave" }))
    await waitFor(() => expect(mockToast.warning).toHaveBeenCalledWith("endedLeft"))
    expect(mockToast.error).not.toHaveBeenCalled()
    unmount()

    // Opened again without a server: what is left needs none.
    resolveContext.mockResolvedValue(null)
    render(<SharedSessionPanel session={shared} />)
    openShared()
    expect(await screen.findByTestId("shared-copy-left")).toHaveTextContent("endedLeft")
    fireEvent.click(screen.getByRole("button", { name: "removeCopy" }))
    await waitFor(() => expect(mockClose).toHaveBeenCalledWith("local_1"))
    expect(await copyExists()).toBe(false)
    expect(client.removeSessionMember).toHaveBeenCalledTimes(1)
  })

  it("offers the copy's removal even when leaving could not be noted here", async () => {
    const client = configured("member")
    client.removeSessionMember.mockImplementation(async () => {
      client.getSharedSession.mockRejectedValue(new CollabError(404, "not found"))
    })
    jest.spyOn(getDb().collabChatSyncStates, "put").mockRejectedValueOnce(new Error("disk full"))
    render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.click(await screen.findByRole("button", { name: "leaveConversation" }))
    fireEvent.click(await screen.findByRole("button", { name: "confirmLeave" }))
    expect(await screen.findByTestId("shared-copy-left")).toHaveTextContent("endedLost")
    fireEvent.click(screen.getByRole("button", { name: "removeCopy" }))
    await waitFor(() => expect(mockClose).toHaveBeenCalledWith("local_1"))
    expect(await copyExists()).toBe(false)
  })

  it("keeps the conversation when the server did not let the person go", async () => {
    const client = configured("member")
    client.removeSessionMember.mockRejectedValue(new TypeError("Failed to fetch"))
    render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.click(await screen.findByRole("button", { name: "leaveConversation" }))
    fireEvent.click(await screen.findByRole("button", { name: "confirmLeave" }))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("leaveFailed"))
    expect(await copyExists()).toBe(true)
    expect(mockClose).not.toHaveBeenCalled()
  })

  it("offers to remove the copy of a room the server no longer shows", async () => {
    const client = configured("member")
    client.getSharedSession.mockRejectedValue(new CollabError(404, "not found"))
    render(<SharedSessionPanel session={shared} />)
    openShared()
    expect(await screen.findByTestId("shared-copy-left")).toHaveTextContent("endedLost")
    expect(screen.queryByRole("button", { name: "leaveConversation" })).not.toBeInTheDocument()
  })

  it("revokes the links picked in the confirm, once the server let the person go (S10)", async () => {
    const client = configured("member")
    const shareOf = (code: string, sessionIds: string[]) =>
      recordSharedLink({
        code,
        kind: "chat-md",
        title: code,
        url: `https://share.example/share/view?c=${code}`,
        createdAt: 1,
        burnAfterRead: false,
        hasPassphrase: false,
        sessionIds,
      })
    await shareOf("own", ["local_1"])
    await shareOf("batch", ["local_1", "elsewhere"])
    client.removeSessionMember.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    render(<SharedSessionPanel session={shared} />)
    openShared()
    const leave = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "leaveConversation" }))
      const own = await screen.findByRole("checkbox", { name: 'option:{"count":1}' })
      // A choice made for an earlier confirm is not carried over.
      expect(own).not.toBeChecked()
      expect(screen.getByRole("checkbox", { name: /^batch/ })).not.toBeChecked()
      fireEvent.click(own)
      fireEvent.click(await screen.findByRole("button", { name: "confirmLeave" }))
    }
    await leave()
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("leaveFailed"))
    expect(mockRevokeLink).not.toHaveBeenCalled()

    await leave()
    await waitFor(() => expect(mockRevokeLink).toHaveBeenCalledTimes(1))
    expect(mockRevokeLink.mock.calls[0]![0]).toBe("own")
    const batch = await getDb().sharedLinks.where("code").equals("batch").first()
    expect(batch?.revokePending).toBeUndefined()
  })

  it("deletes for everyone only after confirmation", async () => {
    const client = configured()
    render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.click(await screen.findByRole("button", { name: "deleteConversation" }))
    expect(client.deleteSharedSession).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "confirmDelete" }))
    await waitFor(() => expect(mockClose).toHaveBeenCalledWith("local_1"))
    expect(client.deleteSharedSession).toHaveBeenCalledWith(
      "org_1",
      "shared_1",
      expect.objectContaining({ baseRevision: 1 })
    )
    expect(await copyExists()).toBe(false)
  })
})

describe("inviting", () => {
  it("keeps a new invite's token while the panel is closed, until it is revoked (C07)", async () => {
    const client = configured()
    const created = invite("new", Date.now() + 60_000)
    client.createSessionInvite.mockImplementation(async () => {
      client.listSessionInvites.mockResolvedValue([created])
      return { invite: created, token: "secret" }
    })
    render(<SharedSessionPanel session={shared} />)
    openShared()
    fireEvent.change(await screen.findByLabelText("userId"), { target: { value: "invitee" } })
    fireEvent.click(screen.getByRole("button", { name: "createInvite" }))
    await screen.findByRole("button", { name: "copyInvite" })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await waitFor(() => expect(screen.queryByLabelText("userId")).not.toBeInTheDocument())

    openShared()
    expect(await screen.findByRole("button", { name: "copyInvite" })).toBeInTheDocument()
    client.listSessionInvites.mockResolvedValue([])
    fireEvent.click(screen.getByRole("button", { name: "revokeInvite" }))
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "copyInvite" })).not.toBeInTheDocument()
    )
    expect(client.revokeSessionInvite).toHaveBeenCalledWith("org_1", "shared_1", "new")
  })

  it("accepts an invitation from private conversation controls", async () => {
    const client = configured()
    mockSync.mockResolvedValue({
      localSessionId: "joined",
      session: { workspaceId: "workspace_2" },
    })
    render(<SharedSessionPanel session={session()} />)
    openPrivate()
    fireEvent.change(await screen.findByLabelText("inviteToken"), { target: { value: " token " } })
    fireEvent.click(screen.getByRole("button", { name: "acceptInvite" }))
    await waitFor(() => expect(mockActive).toHaveBeenCalledWith("joined"))
    expect(client.acceptSessionInvite).toHaveBeenCalledWith("org_1", "token")
  })
})

it("cancels a queued request and asks again for the queue alone (C09)", async () => {
  const client = configured()
  render(<SharedSessionPanel session={shared} />)
  openShared()
  fireEvent.click(await screen.findByRole("button", { name: "cancelQueued" }))
  await waitFor(() => expect(client.listSessionRunQueue).toHaveBeenCalledTimes(2))
  expect(client.cancelSessionRunQueueItem).toHaveBeenCalledWith("org_1", "shared_1", "queued")
  expect(client.getSharedSession).toHaveBeenCalledTimes(1)
  expect(client.listSessionMembers).toHaveBeenCalledTimes(1)
  expect(client.listSessionInvites).toHaveBeenCalledTimes(1)
})

it("resolves a high-risk approval", async () => {
  const client = configured()
  client.listSessionApprovals.mockResolvedValue([
    { id: "approval", status: "pending", action: "shell", risk: "high", revision: 1 },
  ])
  render(<SharedSessionPanel session={shared} />)
  openShared()
  fireEvent.click(await screen.findByRole("button", { name: "approve" }))
  await waitFor(() =>
    expect(client.resolveSessionApproval).toHaveBeenCalledWith("org_1", "shared_1", "approval", {
      status: "approved",
      baseRevision: 1,
    })
  )
})

it("says what could not be read, and reads only that again (C09)", async () => {
  const client = configured()
  client.listSessionRunQueue.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent("loadFailed")
  fireEvent.click(within(alert).getByRole("button", { name: "retry" }))
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
  expect(client.listSessionRunQueue).toHaveBeenCalledTimes(2)
  expect(client.getSharedSession).toHaveBeenCalledTimes(1)
})

it("keeps what is being typed while a changed membership is read again", async () => {
  const client = configured()
  await putCollabChatSyncState({
    sessionId: KEY,
    orgId: "org_1",
    lastSequence: 0,
    policyRevision: 1,
    connected: true,
    updatedAt: 1,
  })
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const input = await screen.findByLabelText("userId")
  fireEvent.change(input, { target: { value: "unfinished invite" } })
  client.getSharedSession.mockReturnValueOnce(new Promise(() => undefined))
  await act(() => getDb().collabChatSyncStates.update(KEY, { policyRevision: 2 }))
  await waitFor(() => expect(client.getSharedSession).toHaveBeenCalledTimes(2))
  expect(input).toBeInTheDocument()
  expect(input).toHaveValue("unfinished invite")
})

describe("sharing a private conversation", () => {
  it("never converts or starts anything by opening", async () => {
    configured()
    render(<SharedSessionPanel session={session()} />)
    openPrivate()
    expect(await screen.findByRole("button", { name: "startShared" })).toBeEnabled()
    fireEvent.click(screen.getByRole("radio", { name: "shareModeHistory" }))
    expect(screen.getByRole("button", { name: "convertAndShare" })).toBeEnabled()
    expect(mockShareFromNow).not.toHaveBeenCalled()
    expect(mockConvert).not.toHaveBeenCalled()
  })

  it("offers none for a team room, and says why rather than hiding the button", async () => {
    // Converting a team room left it as both a team session and a shared one:
    // `useTeamChat` kept writing replies locally while the sync pulled server
    // events into the same list. A hidden button could not tell "not for this
    // conversation" from "broken", so it stays visible and disabled.
    configured()
    render(<SharedSessionPanel session={{ ...session(), kind: "team", teamId: "team_1" }} />)
    openPrivate()
    expect(await screen.findByRole("button", { name: "startShared" })).toBeDisabled()
    fireEvent.click(screen.getByRole("radio", { name: "shareModeHistory" }))
    expect(screen.getByRole("button", { name: "convertAndShare" })).toBeDisabled()
    expect(screen.getByText("teamRoomConversion")).toBeInTheDocument()
  })

  it("explains and blocks a share the organization is not offered", async () => {
    configured()
    mockGates["shared-chat"] = {
      known: true,
      decision: {
        key: "shared-chat",
        state: "existing-only",
        reason: "feature_paused",
        policyRevision: 3,
      },
      canStart: false,
      canMutate: true,
      canRead: true,
    }
    try {
      render(<SharedSessionPanel session={session()} />)
      openPrivate()
      expect(await screen.findByRole("button", { name: "startShared" })).toBeDisabled()
      expect(screen.getByTestId("shared-convert-unavailable")).toHaveTextContent(
        "reason.feature_paused"
      )
      fireEvent.click(screen.getByRole("radio", { name: "shareModeHistory" }))
      expect(screen.getByRole("button", { name: "convertAndShare" })).toBeDisabled()
    } finally {
      delete mockGates["shared-chat"]
    }
  })
})

it("requires a reason before an organization admin can expose audited raw events", async () => {
  const client = configured()
  client.myMemberships.mockResolvedValue({ orgRole: "admin" })
  render(<SharedSessionPanel session={shared} />)
  openShared()
  expect(await screen.findByRole("button", { name: "breakGlassAction" })).toBeDisabled()
  fireEvent.change(screen.getByLabelText("breakGlassReason"), {
    target: { value: "Investigating an incident" },
  })
  fireEvent.click(screen.getByRole("button", { name: "breakGlassAction" }))
  await waitFor(() => expect(client.createSessionBreakGlassGrant).toHaveBeenCalled())
  expect(await screen.findByLabelText("rawEvents")).toBeInTheDocument()
})

it("retries a failed emergency grant with the same operation id, and a new reason with a new one", async () => {
  const client = configured()
  client.myMemberships.mockResolvedValue({ orgRole: "admin" })
  client.createSessionBreakGlassGrant
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce({ id: "grant" })
  render(<SharedSessionPanel session={shared} />)
  openShared()
  await screen.findByRole("button", { name: "breakGlassAction" })
  fireEvent.change(screen.getByLabelText("breakGlassReason"), {
    target: { value: "Investigating an incident" },
  })
  fireEvent.click(screen.getByRole("button", { name: "breakGlassAction" }))
  await waitFor(() => expect(client.createSessionBreakGlassGrant).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole("button", { name: "breakGlassAction" }))
  await waitFor(() => expect(client.createSessionBreakGlassGrant).toHaveBeenCalledTimes(2))
  const [first, second] = client.createSessionBreakGlassGrant.mock.calls.map((call) => call[2])
  // A09: the retry is the same request, so the server can return the grant
  // it may already have made instead of opening a second one.
  expect(second.operationId).toBe(first.operationId)

  fireEvent.change(screen.getByLabelText("breakGlassReason"), {
    target: { value: "A different investigation" },
  })
  fireEvent.click(screen.getByRole("button", { name: "breakGlassAction" }))
  await waitFor(() => expect(client.createSessionBreakGlassGrant).toHaveBeenCalledTimes(3))
  expect(client.createSessionBreakGlassGrant.mock.calls[2][2].operationId).not.toBe(
    first.operationId
  )
})

it("lists open emergency grants and ends one early", async () => {
  const client = configured()
  client.myMemberships.mockResolvedValue({ orgRole: "owner" })
  const future = Date.now() + 10 * 60_000
  client.listSessionBreakGlassGrants.mockResolvedValue([
    { id: "bg_open", grantedToUserId: "usr_admin", expiresAt: future, revokedAt: null },
    { id: "bg_ended", grantedToUserId: "usr_admin", expiresAt: future, revokedAt: 5 },
    { id: "bg_expired", grantedToUserId: "usr_admin", expiresAt: 1, revokedAt: null },
  ])
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const list = await screen.findByLabelText("breakGlassOpenGrants")
  // Only the grant that still reads is offered for ending.
  expect(list.querySelectorAll("li")).toHaveLength(1)
  fireEvent.click(screen.getByRole("button", { name: /breakGlassEndLabel/ }))
  await waitFor(() =>
    expect(client.revokeSessionBreakGlassGrant).toHaveBeenCalledWith("org_1", "shared_1", "bg_open")
  )
})

it("does not show one room's emergency records under another", async () => {
  const client = configured()
  client.myMemberships.mockResolvedValue({ orgRole: "admin" })
  const { rerender } = render(<SharedSessionPanel session={shared} />)
  openShared()
  fireEvent.change(await screen.findByLabelText("breakGlassReason"), {
    target: { value: "Investigating an incident" },
  })
  fireEvent.click(screen.getByRole("button", { name: "breakGlassAction" }))
  expect(await screen.findByLabelText("rawEvents")).toBeInTheDocument()
  // The phone keeps one panel mounted while the conversation under it changes.
  rerender(
    <SharedSessionPanel
      session={{
        ...shared,
        id: "local_2",
        collaboration: { ...shared.collaboration!, sessionId: "shared_2" },
      }}
    />
  )
  await waitFor(() => expect(client.getSharedSession).toHaveBeenCalledWith("org_1", "shared_2"))
  expect(screen.queryByLabelText("rawEvents")).not.toBeInTheDocument()
})

describe("opened from outside", () => {
  it("draws no inline trigger when the caller owns the way in, and loads when it opens", async () => {
    const client = configured()
    const onOpenChange = jest.fn()
    const { rerender } = render(
      <SharedSessionPanel
        session={session()}
        trigger="none"
        open={false}
        onOpenChange={onOpenChange}
      />
    )
    expect(screen.queryByRole("button", { name: "openPrivateSession" })).toBeNull()
    expect(resolveContext).not.toHaveBeenCalled()
    rerender(
      <SharedSessionPanel session={session()} trigger="none" open onOpenChange={onOpenChange} />
    )
    // The sheet opens on the caller's word and fetches like the inline trigger does.
    expect(await screen.findByLabelText("inviteToken")).toBeInTheDocument()
    expect(resolveContext).toHaveBeenCalledTimes(1)
    expect(client).toBeDefined()
  })

  it("reports a close back to the caller", async () => {
    configured()
    const onOpenChange = jest.fn()
    render(
      <SharedSessionPanel session={session()} trigger="none" open onOpenChange={onOpenChange} />
    )
    await screen.findByLabelText("inviteToken")
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })
})

it("shows a member the files shared with the conversation's members", async () => {
  configured("viewer")
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const files = await screen.findByTestId("shared-session-files")
  expect(files).toHaveTextContent("org_1/shared_1")
  expect(files).toHaveAttribute("data-role", "viewer")
  expect(files).toHaveAttribute("data-can-remove-host", "false")
})

it("lets a member who may share the files remove the sharing device", async () => {
  configured("owner")
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const files = await screen.findByTestId("shared-session-files")
  expect(files).toHaveAttribute("data-can-remove-host", "true")
})

it("lets an owner change what members see of a tool call, and a viewer only read it (ADR-0241)", async () => {
  configured("owner")
  const { unmount } = render(<SharedSessionPanel session={shared} />)
  openShared()
  const owned = await screen.findByTestId("shared-tool-detail")
  expect(within(owned).getByRole("switch")).toBeEnabled()
  unmount()
  configured("viewer")
  render(<SharedSessionPanel session={shared} />)
  openShared()
  const viewed = await screen.findByTestId("shared-tool-detail")
  expect(within(viewed).getByRole("switch")).toBeDisabled()
})
