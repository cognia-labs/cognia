/** @jest-environment jsdom */

import { useState } from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"

const mockToast = { error: jest.fn(), success: jest.fn(), warning: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    success: (...args: unknown[]) => mockToast.success(...args),
    warning: (...args: unknown[]) => mockToast.warning(...args),
  },
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  useLocale: () => "en",
}))
const mockActive = jest.fn()
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ setActiveSession: mockActive }) },
}))
const mockGenerate = jest.fn()
jest.mock("@/hooks/chat/use-conversation-summary-draft", () => ({
  useConversationSummaryDraft: () => {
    const [text, setText] = jest.requireActual("react").useState("")
    return {
      text,
      setText,
      generating: false,
      fallback: null,
      generate: mockGenerate,
      reset: () => setText(""),
    }
  },
  readVisibleSessionMessages: () => [{ id: "m1", role: "user", parts: [] }],
}))
const mockScan = jest.fn()
jest.mock("@/lib/collab/shared-reference-scan", () => ({
  ...jest.requireActual("@/lib/collab/shared-reference-scan"),
  scanSharedTranscriptReferences: (...args: unknown[]) => mockScan(...args),
}))
jest.mock("@/lib/collab/shared-chat-feature", () => ({
  assertSharedChatClientEnabled: () => undefined,
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readHostPersonContext: jest.fn().mockResolvedValue({ connectedOwners: [] }),
  recordPersonalSinkReceipt: jest.fn().mockResolvedValue(undefined),
}))

import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  createFakeSharedChatServer,
  type FakeSharedChatServer,
} from "@/lib/collab/testing/fake-shared-chat-server"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getExecutionBroker } from "@/lib/execution/broker"
import {
  SharedSessionShareForm,
  SharedSessionShareReview,
  useSharedSessionShare,
} from "./shared-session-share"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const SESSION: ChatSession = {
  id: "local_1",
  projectId: "workspace_1",
  title: "Conversation",
  kind: "direct",
  createdAt: 1,
  updatedAt: 1,
}

async function putMessage(id: string, patch: Partial<StoredMessage> = {}) {
  await getDb().messages.put({
    id,
    sessionId: "local_1",
    role: "user",
    parts: [{ type: "text", text: id }],
    createdAt: 1,
    ...patch,
  })
}

const PERSONAL = {
  personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
} as never

beforeEach(async () => {
  jest.clearAllMocks()
  mockScan.mockResolvedValue([])
  await dbFixture.restore()
  await getDb().sessions.put(SESSION)
  await putMessage("m1")
})

function Share({ server, disabled = false }: { server: FakeSharedChatServer; disabled?: boolean }) {
  const [shared, setShared] = useState(false)
  const share = useSharedSessionShare({
    session: SESSION,
    context: {
      orgId: "org_1",
      userId: "user_1",
      client: server.client,
    } as unknown as CurrentCollabContext,
    onShared: () => setShared(true),
  })
  return (
    <>
      <SharedSessionShareForm share={share} disabled={disabled} />
      <SharedSessionShareReview share={share} />
      {shared ? <p>shared</p> : null}
    </>
  )
}

const sessionRow = () => getDb().sessions.get("local_1")

async function openReview() {
  fireEvent.click(await screen.findByRole("radio", { name: "shareModeHistory" }))
  fireEvent.click(screen.getByRole("button", { name: "convertAndShare" }))
  return screen.findByRole("alertdialog")
}
const confirm = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "reviewConfirm" }))

describe("sharing the full history", () => {
  it("sends nothing until the owner has seen what goes, then sends exactly that (C04)", async () => {
    await putMessage("m2", {
      createdAt: 2,
      parts: [
        { type: "text", text: "look" },
        { type: "file", mediaType: "text/plain", url: "cognia://shared-attachment/held" },
      ],
    })
    await putMessage("private", { createdAt: 3, metadata: PERSONAL })
    await putMessage("recalled", { createdAt: 4, metadata: { deletedAt: 5 } as never })
    const server = createFakeSharedChatServer()
    render(<Share server={server} />)
    const dialog = await openReview()
    expect(dialog).toHaveTextContent('historyWarning:{"messages":3,"attachments":1}')
    expect(dialog).toHaveTextContent('reviewWithheld:{"count":1}')
    expect(dialog).toHaveTextContent('reviewRecalled:{"count":1}')
    expect(server.requests()).toBe(0)

    confirm(dialog)
    await screen.findByText("shared")
    const [room] = server.rooms()
    expect(server.transcript(room.id).map(([id]) => id)).toEqual(["m1", "m2", "private"])
    expect((await sessionRow())?.collaboration?.sessionId).toBe(room.id)
    expect(mockToast.success).toHaveBeenCalledWith("conversionComplete")
  })

  it("scans for quoted conversations the same messages it counts (C04)", async () => {
    await putMessage("recalled", { createdAt: 4, metadata: { deletedAt: 5 } as never })
    mockScan.mockResolvedValue([
      { entityKind: "session", sessionId: "s-other", title: "Sprint planning" },
    ])
    render(<Share server={createFakeSharedChatServer()} />)
    const dialog = await openReview()
    expect(dialog).toHaveTextContent('shareReferencesWarning:{"count":1}')
    expect(dialog).toHaveTextContent("Sprint planning")
    expect(mockScan).toHaveBeenCalledWith("local_1", [expect.objectContaining({ id: "m1" })])
  })

  it("says the check failed instead of claiming nothing is quoted, and still shares", async () => {
    mockScan.mockRejectedValue(new Error("db closed"))
    const server = createFakeSharedChatServer()
    render(<Share server={server} />)
    const dialog = await openReview()
    expect(dialog).toHaveTextContent("shareReferencesWarningUnknown")
    confirm(dialog)
    await screen.findByText("shared")
  })

  it("lets the owner back out without telling the server anything", async () => {
    const server = createFakeSharedChatServer()
    render(<Share server={server} />)
    fireEvent.click(within(await openReview()).getByRole("button", { name: "cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(server.requests()).toBe(0)
  })

  it("asks for another review when the conversation changed after the first (C01, C04)", async () => {
    const server = createFakeSharedChatServer()
    render(<Share server={server} />)
    const dialog = await openReview()
    await putMessage("m2", { createdAt: 2 })
    confirm(dialog)
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("conversionChanged"))
    expect(server.requests()).toBe(0)
    expect((await sessionRow())?.collaboration).toBeUndefined()

    confirm(await openReview())
    await screen.findByText("shared")
    expect(server.transcript(server.rooms()[0].id)).toHaveLength(2)
  })

  it("waits for a running answer instead of sharing around it (C01)", async () => {
    const leg = await getExecutionBroker().acquire({
      kind: "chat",
      label: "turn",
      sessionId: "local_1",
    })
    try {
      render(<Share server={createFakeSharedChatServer()} />)
      fireEvent.click(await screen.findByRole("radio", { name: "shareModeHistory" }))
      fireEvent.click(screen.getByRole("button", { name: "convertAndShare" }))
      await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("conversionTurnRunning"))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    } finally {
      leg.release()
    }
  })

  it("says when an edit made meanwhile could not reach the room", async () => {
    await putMessage("answer", { role: "assistant", createdAt: 2 })
    const server = createFakeSharedChatServer()
    const open = server.client.updateSharedSession.getMockImplementation()!
    server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
      await getDb().messages.update("answer", { parts: [{ type: "text", text: "edited" }] })
      return open(...args)
    })
    render(<Share server={server} />)
    confirm(await openReview())
    await waitFor(() =>
      expect(mockToast.warning).toHaveBeenCalledWith('conversionEditsRefused:{"count":1}')
    )
  })

  it("names the one message that is too large", async () => {
    await putMessage("huge", { createdAt: 2, parts: [{ type: "text", text: "x".repeat(5_000) }] })
    render(<Share server={createFakeSharedChatServer({ bodyLimit: 2_000 })} />)
    confirm(await openReview())
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("conversionTooLarge"))
  })

  it("offers an unfinished share again after a remount, and can drop it (C02)", async () => {
    const server = createFakeSharedChatServer()
    server.client.updateSharedSession.mockRejectedValueOnce(new TypeError("offline"))
    const { unmount } = render(<Share server={server} />)
    confirm(await openReview())
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("conversionFailed"))
    unmount()

    render(<Share server={server} />)
    expect(await screen.findByTestId("shared-unfinished")).toHaveTextContent("unfinishedHistory")
    expect(screen.getByRole("radio", { name: "shareModeHistory" })).toBeChecked()
    fireEvent.click(screen.getByRole("button", { name: "discardUnfinished" }))
    await waitFor(() => expect(screen.queryByTestId("shared-unfinished")).not.toBeInTheDocument())
    expect(server.rooms()).toEqual([])
    expect(mockToast.success).toHaveBeenCalledWith("discardedUnfinished")
  })

  it("keeps the unfinished share when the server cannot be told to drop it", async () => {
    const server = createFakeSharedChatServer()
    server.client.updateSharedSession.mockRejectedValueOnce(new TypeError("offline"))
    render(<Share server={server} />)
    confirm(await openReview())
    const discard = await screen.findByRole("button", { name: "discardUnfinished" })
    await waitFor(() => expect(discard).toBeEnabled())
    server.client.getSharedSession.mockRejectedValueOnce(new TypeError("offline"))
    fireEvent.click(discard)
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("discardUnfinishedFailed"))
    expect(screen.getByTestId("shared-unfinished")).toBeInTheDocument()
    expect(server.rooms()).toHaveLength(1)
  })
})

describe("sharing from now on (ADR-0241)", () => {
  const start = () => fireEvent.click(screen.getByRole("button", { name: "startShared" }))

  it("is the default, starts an empty room and leaves the history private", async () => {
    const server = createFakeSharedChatServer()
    render(<Share server={server} />)
    expect(await screen.findByRole("radio", { name: "shareModeFromNow" })).toBeChecked()
    expect(screen.queryByText("historyWarningTitle")).not.toBeInTheDocument()
    start()
    await screen.findByText("shared")
    const [room] = server.rooms()
    expect(server.events(room.id)).toEqual([])
    const local = (await getDb().sessions.toArray()).find((row) => row.parentSessionId)
    expect(mockActive).toHaveBeenCalledWith(local?.id)
    expect((await sessionRow())?.collaboration).toBeUndefined()
  })

  it("drafts the background from the conversation's visible thread", async () => {
    render(<Share server={createFakeSharedChatServer()} />)
    fireEvent.click(await screen.findByRole("button", { name: "backgroundDraft" }))
    expect(mockGenerate).toHaveBeenCalledWith([{ id: "m1", role: "user", parts: [] }])
  })

  it("goes on with the same room and background after a remount (C05)", async () => {
    const server = createFakeSharedChatServer()
    // The room is there and its background posted; reading it back fails.
    server.client.listSessionMembers.mockRejectedValueOnce(new TypeError("offline"))
    const { unmount } = render(<Share server={server} />)
    fireEvent.change(await screen.findByLabelText("backgroundLabel"), {
      target: { value: "We chose Postgres." },
    })
    start()
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("shareFromNowFailed"))
    unmount()

    render(<Share server={server} />)
    expect(await screen.findByTestId("shared-unfinished")).toHaveTextContent("unfinishedFromNow")
    expect(await screen.findByLabelText("backgroundLabel")).toHaveValue("We chose Postgres.")
    fireEvent.click(screen.getByRole("button", { name: "continueShared" }))
    await screen.findByText("shared")
    expect(server.rooms()).toHaveLength(1)
    expect(server.transcript(server.rooms()[0].id)).toEqual([
      [expect.any(String), "backgroundHeading\n\nWe chose Postgres."],
    ])
    await waitFor(() => expect(screen.queryByTestId("shared-unfinished")).not.toBeInTheDocument())
  })
})

it("starts nothing while the conversation cannot be shared", async () => {
  const server = createFakeSharedChatServer()
  render(<Share server={server} disabled />)
  expect(await screen.findByRole("button", { name: "startShared" })).toBeDisabled()
  fireEvent.click(screen.getByRole("radio", { name: "shareModeHistory" }))
  expect(screen.getByRole("button", { name: "convertAndShare" })).toBeDisabled()
})
