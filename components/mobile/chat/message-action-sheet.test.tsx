/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { UIMessage } from "ai"

import { composeTurnText } from "@/lib/chat/prompt-preamble"
import { MessageActionSheet } from "./message-action-sheet"

jest.mock("@/lib/capacitor/share", () => ({
  __esModule: true,
  shareContent: jest.fn(),
}))

jest.mock("sonner", () => ({
  __esModule: true,
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

// Stub the branch dialog: opening it pulls in stores/Dexie we don't need here.
jest.mock("@/components/chat/branch-dialog", () => ({
  __esModule: true,
  BranchDialog: ({ sessionId, messageId }: { sessionId: string; messageId: string }) => (
    <div data-testid="branch-dialog" data-session={sessionId} data-message={messageId} />
  ),
}))
jest.mock("@/components/share/quote-card-dialog", () => ({
  QuoteCardDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="quote-card-dialog" /> : null,
}))
// The text sheet has its own suite; here only which message it is opened on.
jest.mock("./message-text-selection-sheet", () => ({
  MessageTextSelectionSheet: ({
    message,
    sessionId,
  }: {
    message: { id: string; parts?: Array<{ text?: string }> } | null
    sessionId: string | null
  }) =>
    message ? (
      <div
        data-testid="text-selection-sheet"
        data-message={message.id}
        data-session={sessionId}
        data-text={message.parts?.[0]?.text}
      />
    ) : null,
}))
jest.mock("@/components/chat/truncate-from-dialog", () => ({
  TruncateFromDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="truncate-from-dialog" /> : null,
}))
jest.mock("@/components/chat/restore-point-dialog", () => ({
  RestorePointDialog: ({
    open,
    sessionId,
    messageId,
    onTruncate,
  }: {
    open: boolean
    sessionId: string
    messageId: string
    onTruncate?: () => void
  }) =>
    open ? (
      <div data-testid="restore-point-dialog" data-session={sessionId} data-message={messageId}>
        <button type="button" data-testid="restore-point-truncate" onClick={onTruncate} />
      </div>
    ) : null,
}))

// Importing the composer for the append-event constant would drag in the whole
// composer module (stores, Dexie, etc.); stub it to just the string (mirrors
// plugins/ocr/src/ocr-result-card.test.tsx).
jest.mock("@/components/chat/composer", () => ({
  __esModule: true,
  COMPOSER_APPEND_EVENT: "cognia:composer-append",
  // Real dispatch behavior (it is two lines in the composer module) so the
  // listener-based assertions below still observe the event and its addressing.
  dispatchComposerAppend: (detail: unknown) =>
    window.dispatchEvent(new CustomEvent("cognia:composer-append", { detail })),
}))

jest.mock("@/lib/capacitor/haptics", () => ({
  __esModule: true,
  selectionFeedback: jest.fn(),
  notify: jest.fn(),
}))

// Store hooks: plain selector-callable fakes so the sheet's bookmark / TTS
// gates work without dragging Dexie-backed stores into jsdom.
const chatState = {
  bookmarkedIds: [] as string[],
  toggleBookmark: jest.fn(),
  // Per-session slices — the branch row reads the TARGET session's status, not
  // the active one's, so the sheet can be opened on a background pane's message.
  sessions: {} as Record<string, { status: string; messages?: UIMessage[] }>,
}
const mockSetReplyTo = jest.fn()
jest.mock("@/stores/chat", () => ({
  __esModule: true,
  useChatStore: Object.assign(
    (selector: (s: typeof chatState) => unknown) => selector(chatState),
    { getState: () => ({ ...chatState, setReplyTo: mockSetReplyTo }) }
  ),
}))

const settingsState = { settings: { ttsEnabled: true } }
jest.mock("@/lib/speech/settings", () => ({
  __esModule: true,
  useSpeechSettingsView: (selector: (s: typeof settingsState.settings) => unknown) =>
    selector(settingsState.settings),
}))

const readAloudStatus = { available: true, isActive: false, isLoading: false }
jest.mock("@/hooks/chat/use-read-aloud-status", () => ({
  __esModule: true,
  useReadAloudStatus: () => readAloudStatus,
}))

const mockSpeak = jest.fn(async () => {})
const mockTtsStop = jest.fn()

// BranchNavigator reads the chat store's live messages; stub it so the
// "variants" wrapper row can be asserted without store plumbing.
jest.mock("@/components/chat/branch-navigator", () => ({
  __esModule: true,
  BranchNavigator: () => <div data-testid="branch-navigator" />,
}))

import { shareContent } from "@/lib/capacitor/share"
import { toast } from "sonner"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import type { SpeechPort } from "@/types/modules/ports/speech"

const mockShare = shareContent as jest.Mock
const mockToastSuccess = toast.success as jest.Mock
const mockToastError = toast.error as jest.Mock
const speech = {
  readAloud: { speakChatMessage: mockSpeak, stop: mockTtsStop },
} as unknown as SpeechPort
/** Let the speech port's (already resolved) load hand over to the tap. */
const flush = () => act(async () => {})

const messages = {
  mobile: {
    messageActions: {
      title: "Message",
      description: "Pick an action.",
      copy: "Copy text",
      copySuccess: "Copied to clipboard.",
      copyFailed: "Copy failed: {message}",
      quote: "Quote",
      share: "Share…",
      shareCard: "Share as card",
      shareDialogTitle: "Share via",
      shareCopiedFallback: "Sharing isn't available here, so the message was copied to the clipboard.",
      shareFailed: "Share failed: {message}",
      branch: "Branch conversation",
      regenerate: "Regenerate reply",
      resend: "Resend",
      delete: "Delete message",
      deleteConfirmTitle: "Delete this message?",
      deleteConfirmDescription: "Removes it everywhere.",
      deleteConfirm: "Delete",
      deleteSuccess: "Message deleted.",
      deleteFailed: "Delete failed: {message}",
      edit: "Edit & resend",
      editFailed: "Resend failed: {message}",
      editInputAria: "Edit message text",
      editResend: "Resend",
      editKeepsReferences: "The references this message was sent with go along with the edit.",
      bookmark: "Bookmark",
      bookmarkRemove: "Remove bookmark",
      branchVariants: "Reply variants",
      readAloud: "Read aloud",
      stopReading: "Stop reading",
      truncate: "Delete from here",
      restorePoint: "Restore to here…",
      select: "Select messages",
      selectText: "Select text",
    },
  },
  common: { cancel: "Cancel" },
  chat: {
    message: {
      replyLabel: "Reply",
      rerunTemplateLabel: "Re-run this message",
      saveAsMemoryLabel: "Save as memory",
      saveAsIssueLabel: "Save as issue",
      sendToMainLabel: "Send to main thread",
      bringBackLabel: "Bring back to the main conversation",
    },
  },
}

function renderSheet(
  message: UIMessage | null,
  onOpenChange: jest.Mock,
  extra: {
    onRegenerate?: () => void | Promise<void>
    onDelete?: (m: UIMessage) => void | Promise<void>
    onEditResend?: (m: UIMessage, newText: string) => void | Promise<void>
    onSelect?: (m: UIMessage) => void
    character?: { voiceProfile?: undefined } | null
    allowedCommands?: ReadonlySet<import("@/lib/chat/message-action-commands").MessageActionCommandId>
  } = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MessageActionSheet message={message} onOpenChange={onOpenChange} {...extra} />
    </NextIntlClientProvider>
  )
}

/** A message outside any conversation (no session id, no transcript around it). */
function sessionless(text: string): UIMessage {
  return { id: "m1", role: "assistant", parts: [{ type: "text", text }] } as UIMessage
}

function makeMessage(text: string): UIMessage {
  return {
    id: "m1",
    role: "assistant",
    parts: [{ type: "text", text }],
    metadata: { sessionId: "s1" },
  } as UIMessage
}

describe("MessageActionSheet", () => {
  beforeEach(() => {
    mockShare.mockReset()
    mockToastSuccess.mockReset()
    mockToastError.mockReset()
    mockSpeak.mockClear()
    mockTtsStop.mockClear()
    __resetPortsForTesting()
    __setPortForTesting("speech", speech)
    readAloudStatus.available = true
    chatState.toggleBookmark.mockClear()
    chatState.bookmarkedIds = []
    chatState.sessions = {}
    settingsState.settings.ttsEnabled = true
    readAloudStatus.isActive = false
    readAloudStatus.isLoading = false
    Object.assign(navigator, {
      clipboard: { writeText: jest.fn().mockResolvedValue(undefined) },
    })
  })

  it("does not render content when message is null", () => {
    const onOpenChange = jest.fn()
    renderSheet(null, onOpenChange)
    expect(screen.queryByTestId("message-action-sheet")).not.toBeInTheDocument()
  })

  it("renders Copy and Share rows when a message is provided", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.getByTestId("message-action-copy")).toBeInTheDocument()
    expect(screen.getByTestId("message-action-share")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("message-action-share-card"))
    expect(screen.getByTestId("quote-card-dialog")).toBeInTheDocument()
  })

  it("shows a per-message usage footer for assistant messages with usage metadata", () => {
    const msg = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "hi" }],
      metadata: { usage: { inputTokens: 12, outputTokens: 34, totalCostUsd: 0.005 } },
    } as unknown as UIMessage
    renderSheet(msg, jest.fn())
    const usage = screen.getByTestId("message-action-usage")
    expect(usage).toHaveTextContent("12")
    expect(usage).toHaveTextContent("34")
  })

  it("omits the usage footer when the message carries no usage metadata", () => {
    renderSheet(makeMessage("plain"), jest.fn())
    expect(screen.queryByTestId("message-action-usage")).toBeNull()
  })

  it("hides the Branch row without a session id", () => {
    renderSheet(sessionless("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-branch")).not.toBeInTheDocument()
  })

  it("shows the Branch row and opens the dialog when a session id is present", () => {
    const msg = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "hi" }],
      metadata: { sessionId: "s9" },
    } as UIMessage
    const onOpenChange = jest.fn()
    renderSheet(msg, onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-branch"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    const dialog = screen.getByTestId("branch-dialog")
    expect(dialog).toHaveAttribute("data-session", "s9")
    expect(dialog).toHaveAttribute("data-message", "m1")
    fireEvent.click(screen.getByTestId("message-action-truncate"))
    expect(screen.getByTestId("truncate-from-dialog")).toBeInTheDocument()
  })

  it("opens the restore map on the user's own message and routes its choices", () => {
    const msg = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "do the thing" }],
      metadata: { sessionId: "s9" },
    } as UIMessage
    renderSheet(msg, jest.fn())
    fireEvent.click(screen.getByTestId("message-action-restore-point"))
    const dialog = screen.getByTestId("restore-point-dialog")
    expect(dialog).toHaveAttribute("data-session", "s9")
    expect(dialog).toHaveAttribute("data-message", "u1")
    fireEvent.click(screen.getByTestId("restore-point-truncate"))
    expect(screen.getByTestId("truncate-from-dialog")).toBeInTheDocument()
  })

  it("offers no restore map on a reply", () => {
    const msg = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "done" }],
      metadata: { sessionId: "s9" },
    } as UIMessage
    renderSheet(msg, jest.fn())
    expect(screen.queryByTestId("message-action-restore-point")).not.toBeInTheDocument()
  })

  it("blocks the Branch row while the TARGET session is mid-turn", () => {
    // A branch snapshots the visible thread, so taking one mid-turn would copy
    // a half-written reply and seed the child with an unfinished exchange. The
    // guard reads the target session's own slice, not the active one's — the
    // sheet can be opened on a message belonging to a background pane.
    chatState.sessions = { s9: { status: "streaming" } }
    const msg = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "hi" }],
      metadata: { sessionId: "s9" },
    } as UIMessage
    const onOpenChange = jest.fn()
    renderSheet(msg, onOpenChange)

    expect(screen.getByTestId("message-action-branch")).toBeDisabled()
    fireEvent.click(screen.getByTestId("message-action-branch"))
    expect(screen.queryByTestId("branch-dialog")).not.toBeInTheDocument()
  })

  it("calls clipboard.writeText and closes on Copy", async () => {
    const onOpenChange = jest.fn()
    renderSheet(makeMessage("hello world"), onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-copy"))
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("hello world")
    })
    expect(mockToastSuccess).toHaveBeenCalledWith("Copied to clipboard.")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("hides Regenerate and Delete rows when handlers are absent", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-regenerate")).not.toBeInTheDocument()
    expect(screen.queryByTestId("message-action-delete")).not.toBeInTheDocument()
  })

  it("runs onRegenerate and closes on the Regenerate row", () => {
    const onOpenChange = jest.fn()
    const onRegenerate = jest.fn()
    renderSheet(makeMessage("hello"), onOpenChange, { onRegenerate })
    fireEvent.click(screen.getByTestId("message-action-regenerate"))
    expect(onRegenerate).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("Delete asks for confirmation before calling onDelete", async () => {
    const onOpenChange = jest.fn()
    const onDelete = jest.fn().mockResolvedValue(undefined)
    const msg = makeMessage("hello")
    renderSheet(msg, onOpenChange, { onDelete })
    fireEvent.click(screen.getByTestId("message-action-delete"))
    expect(onDelete).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByTestId("message-action-delete-confirm"))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(msg))
    expect(mockToastSuccess).toHaveBeenCalledWith("Message deleted.")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("surfaces a toast when onDelete rejects", async () => {
    const onDelete = jest.fn().mockRejectedValue(new Error("boom"))
    renderSheet(makeMessage("hello"), jest.fn(), { onDelete })
    fireEvent.click(screen.getByTestId("message-action-delete"))
    fireEvent.click(await screen.findByTestId("message-action-delete-confirm"))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Delete failed: boom"))
  })

  it("renders the Quote row", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.getByTestId("message-action-quote")).toBeInTheDocument()
  })

  it("offers no Copy/Quote/Share for an empty message, as the desktop bar does", () => {
    renderSheet(makeMessage(""), jest.fn())
    expect(screen.queryByTestId("message-action-quote")).toBeNull()
    expect(screen.queryByTestId("message-action-copy")).toBeNull()
    expect(screen.queryByTestId("message-action-share")).toBeNull()
    expect(screen.getByTestId("message-action-bookmark")).toBeInTheDocument()
  })

  it("dispatches a markdown blockquote to the composer and closes on Quote", () => {
    const onOpenChange = jest.fn()
    const handler = jest.fn()
    window.addEventListener("cognia:composer-append", handler)
    renderSheet(makeMessage("line one\nline two"), onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-quote"))
    window.removeEventListener("cognia:composer-append", handler)
    expect(handler).toHaveBeenCalledTimes(1)
    const detail = (handler.mock.calls[0][0] as CustomEvent<{ text: string }>).detail
    expect(detail.text).toBe("> line one\n> line two\n\n")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("addresses the quote to the message's own session so other panes don't mirror it", () => {
    const handler = jest.fn()
    const message = {
      ...makeMessage("hello"),
      metadata: { sessionId: "s-owner" },
    } as UIMessage
    window.addEventListener("cognia:composer-append", handler)
    renderSheet(message, jest.fn())
    fireEvent.click(screen.getByTestId("message-action-quote"))
    window.removeEventListener("cognia:composer-append", handler)
    const detail = (handler.mock.calls[0][0] as CustomEvent<{ sessionId?: string }>).detail
    expect(detail.sessionId).toBe("s-owner")
  })

  it("invokes share and closes on shared outcome", async () => {
    mockShare.mockResolvedValue({ kind: "shared" })
    const onOpenChange = jest.fn()
    renderSheet(makeMessage("greetings"), onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-share"))
    await waitFor(() => {
      expect(mockShare).toHaveBeenCalledWith({
        text: "greetings",
        files: [],
        dialogTitle: "Share via",
      })
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("copies the message and says so where sharing is unavailable", async () => {
    mockShare.mockResolvedValue({ kind: "unsupported" })
    const onOpenChange = jest.fn()
    renderSheet(makeMessage("greetings"), onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-share"))
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith(
        "Sharing isn't available here, so the message was copied to the clipboard."
      )
    })
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("greetings")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("hands over the same text as desktop: typed words, no reasoning or context envelope", async () => {
    const { text } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    const message = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "reasoning", text: "private thinking" },
        { type: "text", text },
      ],
      metadata: { sessionId: "s1" },
    } as UIMessage
    renderSheet(message, jest.fn())
    fireEvent.click(screen.getByTestId("message-action-copy"))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("typed words"))
    const handler = jest.fn()
    window.addEventListener("cognia:composer-append", handler)
    renderSheet(message, jest.fn())
    fireEvent.click(screen.getAllByTestId("message-action-quote").at(-1)!)
    window.removeEventListener("cognia:composer-append", handler)
    const quoted = (handler.mock.calls[0][0] as CustomEvent<{ text: string }>).detail.text
    expect(quoted).toBe("> typed words\n\n")
  })

  it("shares an image-only message with its image, as desktop does", async () => {
    mockShare.mockResolvedValue({ kind: "shared" })
    const message = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "file", mediaType: "image/png", filename: "shot.png", url: "data:image/png;base64,iVBORw0KGgo=" }],
    } as UIMessage
    renderSheet(message, jest.fn())
    expect(screen.getByTestId("message-action-share")).not.toBeDisabled()
    fireEvent.click(screen.getByTestId("message-action-share"))
    await waitFor(() => expect(mockShare).toHaveBeenCalled())
    const [{ files, text }] = mockShare.mock.calls[0] as [{ files: File[]; text?: string }]
    expect(files.map((file) => file.name)).toEqual(["shot.png"])
    expect(text).toBe("shot.png")
  })

  it("does not toast on cancelled share", async () => {
    mockShare.mockResolvedValue({ kind: "cancelled" })
    renderSheet(makeMessage("greetings"), jest.fn())
    fireEvent.click(screen.getByTestId("message-action-share"))
    await waitFor(() => {
      expect(mockShare).toHaveBeenCalled()
    })
    expect(mockToastError).not.toHaveBeenCalled()
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it("hides the edit row when onEditResend is not provided", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-edit")).not.toBeInTheDocument()
  })

  it("opens the edit pane prefilled with the message text", () => {
    const message = { ...makeMessage("original text"), role: "user" as const }
    renderSheet(message, jest.fn(), { onEditResend: jest.fn() })
    fireEvent.click(screen.getByTestId("message-action-edit"))
    const input = screen.getByTestId("message-action-edit-input") as HTMLTextAreaElement
    expect(input.value).toBe("original text")
    // Action list is replaced by the edit pane.
    expect(screen.queryByTestId("message-action-copy")).not.toBeInTheDocument()
  })

  it("says the original's references go along with an edit, only when it has some", () => {
    // Audit D03: the edit pane drafts from the typed text alone.
    const cited = {
      ...makeMessage("compare these"),
      role: "user" as const,
      metadata: { mentions: [{ kind: "entity", id: "session:s9", label: "Sprint" }] },
    }
    const { unmount } = renderSheet(cited, jest.fn(), { onEditResend: jest.fn() })
    fireEvent.click(screen.getByTestId("message-action-edit"))
    expect(screen.getByTestId("message-action-edit-references")).toHaveTextContent(
      "The references this message was sent with go along with the edit."
    )
    unmount()

    renderSheet({ ...makeMessage("plain"), role: "user" }, jest.fn(), { onEditResend: jest.fn() })
    fireEvent.click(screen.getByTestId("message-action-edit"))
    expect(screen.queryByTestId("message-action-edit-references")).toBeNull()
  })

  it("resends the trimmed edited text and closes the sheet", async () => {
    const onEditResend = jest.fn().mockResolvedValue(undefined)
    const onOpenChange = jest.fn()
    const message = { ...makeMessage("original text"), role: "user" as const }
    renderSheet(message, onOpenChange, { onEditResend })

    fireEvent.click(screen.getByTestId("message-action-edit"))
    fireEvent.change(screen.getByTestId("message-action-edit-input"), {
      target: { value: "  fixed question  " },
    })
    fireEvent.click(screen.getByTestId("message-action-edit-send"))

    await waitFor(() => {
      expect(onEditResend).toHaveBeenCalledWith(message, "fixed question")
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("disables resend when the edited text is blank", () => {
    renderSheet({ ...makeMessage("original"), role: "user" }, jest.fn(), {
      onEditResend: jest.fn(),
    })
    fireEvent.click(screen.getByTestId("message-action-edit"))
    fireEvent.change(screen.getByTestId("message-action-edit-input"), {
      target: { value: "   " },
    })
    expect(screen.getByTestId("message-action-edit-send")).toBeDisabled()
  })

  it("resends the recorded text from the Resend row without opening the edit pane", async () => {
    const onEditResend = jest.fn().mockResolvedValue(undefined)
    const onOpenChange = jest.fn()
    const message = { ...makeMessage("send me again"), role: "user" as const }
    renderSheet(message, onOpenChange, { onEditResend })

    fireEvent.click(screen.getByTestId("message-action-resend"))

    await waitFor(() => {
      expect(onEditResend).toHaveBeenCalledWith(message, "send me again")
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    // The draft box never opened.
    expect(screen.queryByTestId("message-action-edit-input")).not.toBeInTheDocument()
  })

  it("reserves unknown outcomes for the explicit status check", () => {
    const message = {
      ...makeMessage("run once"),
      role: "user" as const,
      metadata: { turnAdmission: { state: "outcome_unknown", runId: "r1", at: 12 } },
    }
    renderSheet(message, jest.fn(), { onEditResend: jest.fn() })
    expect(screen.queryByTestId("message-action-resend")).toBeNull()
    expect(screen.queryByTestId("message-action-edit")).toBeNull()
  })

  it("hides the resend row when onEditResend is not provided", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-resend")).not.toBeInTheDocument()
  })

  it("disables edit and resend while the target session is mid-turn", () => {
    // A send now would land as a steer and orphan the branch the edit just
    // tagged — `awaiting_approval` steers the same way `streaming` does.
    chatState.sessions = { s9: { status: "awaiting_approval" } }
    const msg = {
      ...makeMessage("send me again"),
      role: "user" as const,
      metadata: { sessionId: "s9" },
    } as UIMessage
    renderSheet(msg, jest.fn(), { onEditResend: jest.fn() })
    expect(screen.getByTestId("message-action-resend")).toBeDisabled()
    expect(screen.getByTestId("message-action-edit")).toBeDisabled()
  })

  it("cancel returns to the action list without resending", () => {
    const onEditResend = jest.fn()
    renderSheet({ ...makeMessage("original"), role: "user" }, jest.fn(), { onEditResend })
    fireEvent.click(screen.getByTestId("message-action-edit"))
    fireEvent.click(screen.getByTestId("message-action-edit-cancel"))
    expect(screen.getByTestId("message-action-copy")).toBeInTheDocument()
    expect(onEditResend).not.toHaveBeenCalled()
  })

  it("toggles the bookmark and closes on the Bookmark row", () => {
    const onOpenChange = jest.fn()
    renderSheet(makeMessage("hello"), onOpenChange)
    fireEvent.click(screen.getByTestId("message-action-bookmark"))
    expect(chatState.toggleBookmark).toHaveBeenCalledWith("m1")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("labels the Bookmark row as removal when the message is already bookmarked", () => {
    chatState.bookmarkedIds = ["m1"]
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.getByTestId("message-action-bookmark")).toHaveTextContent("Remove bookmark")
  })

  it("starts read-aloud with the message text + character and closes", async () => {
    const onOpenChange = jest.fn()
    const character = { voiceProfile: undefined }
    renderSheet(makeMessage("say this"), onOpenChange, { character })
    fireEvent.click(screen.getByTestId("message-action-read-aloud"))
    await flush()
    expect(mockSpeak).toHaveBeenCalledWith({
      messageId: "m1",
      text: "say this",
      character,
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("stops read-aloud when it is already active", async () => {
    readAloudStatus.isActive = true
    renderSheet(makeMessage("say this"), jest.fn())
    const row = screen.getByTestId("message-action-read-aloud")
    expect(row).toHaveTextContent("Stop reading")
    fireEvent.click(row)
    await flush()
    expect(mockTtsStop).toHaveBeenCalledTimes(1)
    expect(mockSpeak).not.toHaveBeenCalled()
  })

  it("hides the read-aloud row where no module provides the speech port", () => {
    readAloudStatus.available = false
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-read-aloud")).not.toBeInTheDocument()
  })

  it("hides the read-aloud row when TTS is disabled or the message is not assistant", () => {
    settingsState.settings.ttsEnabled = false
    const { unmount } = renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.queryByTestId("message-action-read-aloud")).not.toBeInTheDocument()
    unmount()

    settingsState.settings.ttsEnabled = true
    const userMsg = {
      id: "m2",
      role: "user",
      parts: [{ type: "text", text: "hi" }],
    } as UIMessage
    renderSheet(userMsg, jest.fn())
    expect(screen.queryByTestId("message-action-read-aloud")).not.toBeInTheDocument()
  })

  it("hosts the branch-variants navigator row for assistant messages", () => {
    renderSheet(makeMessage("hello"), jest.fn())
    expect(screen.getByTestId("message-action-branch-variants")).toBeInTheDocument()
    expect(screen.getByTestId("branch-navigator")).toBeInTheDocument()
  })

  it("toasts and stays open when the resend fails", async () => {
    const onEditResend = jest.fn().mockRejectedValue(new Error("offline"))
    const onOpenChange = jest.fn()
    renderSheet({ ...makeMessage("original"), role: "user" }, onOpenChange, { onEditResend })

    fireEvent.click(screen.getByTestId("message-action-edit"))
    fireEvent.click(screen.getByTestId("message-action-edit-send"))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("Resend failed: offline")
    })
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByTestId("message-action-edit-input")).toBeInTheDocument()
  })

  describe("selecting", () => {
    const inSession = (text = "hello"): UIMessage =>
      ({
        id: "m1",
        role: "assistant",
        parts: [{ type: "text", text }],
        metadata: { sessionId: "s9" },
      }) as UIMessage

    // A long press selects no text on a phone, so the sheet is the way to part
    // of a message.
    it("opens the text sheet on this message and closes itself", () => {
      const onOpenChange = jest.fn()
      renderSheet(inSession(), onOpenChange)
      expect(screen.queryByTestId("text-selection-sheet")).toBeNull()
      fireEvent.click(screen.getByTestId("message-action-select-text"))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      const sheet = screen.getByTestId("text-selection-sheet")
      expect(sheet).toHaveAttribute("data-message", "m1")
      expect(sheet).toHaveAttribute("data-session", "s9")
    })

    it("offers no text to select on an image alone, which can still be shared", () => {
      // Audit D08: the text sheet opened on it had nothing to select.
      const image = {
        id: "m1",
        role: "assistant",
        parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" }],
        metadata: { sessionId: "s9" },
      } as UIMessage
      renderSheet(image, jest.fn())
      expect(screen.getByTestId("message-action-share")).toBeInTheDocument()
      expect(screen.queryByTestId("message-action-select-text")).toBeNull()
    })

    it("hands the text sheet the reply as it is now, not as it was when opened", () => {
      // Audit D09: opened mid-reply, the sheet kept the half it was opened on
      // while the whole-message reference read the finished row.
      const half = inSession("The first half")
      chatState.sessions = { s9: { status: "streaming", messages: [half] } }
      const view = renderSheet(half, jest.fn())
      fireEvent.click(screen.getByTestId("message-action-select-text"))
      expect(screen.getByTestId("text-selection-sheet")).toHaveAttribute(
        "data-text",
        "The first half"
      )
      chatState.sessions = {
        s9: { status: "idle", messages: [inSession("The first half, and the rest.")] },
      }
      view.rerender(
        <NextIntlClientProvider locale="en" messages={messages}>
          <MessageActionSheet message={null} onOpenChange={jest.fn()} />
        </NextIntlClientProvider>
      )
      expect(screen.getByTestId("text-selection-sheet")).toHaveAttribute(
        "data-text",
        "The first half, and the rest."
      )
    })

    it("offers no text to select without words or a conversation", () => {
      renderSheet(inSession(""), jest.fn())
      expect(screen.queryByTestId("message-action-select-text")).toBeNull()
      renderSheet(sessionless("no session"), jest.fn())
      expect(screen.queryByTestId("message-action-select-text")).toBeNull()
    })

    it("opens selection mode through the transcript that passed onSelect", () => {
      const onOpenChange = jest.fn()
      const onSelect = jest.fn()
      const message = inSession()
      renderSheet(message, onOpenChange, { onSelect })
      fireEvent.click(screen.getByTestId("message-action-select"))
      expect(onSelect).toHaveBeenCalledWith(message)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    // A read-only transcript has no mode for the row to open.
    it("offers no Select messages without onSelect", () => {
      renderSheet(inSession(), jest.fn())
      expect(screen.queryByTestId("message-action-select")).toBeNull()
    })
  })

  describe("the commands the desktop bar has (D10)", () => {
    it("offers reply, save as memory and save as issue on a reply in a conversation", () => {
      renderSheet(makeMessage("hello"), jest.fn())
      expect(screen.getByTestId("message-action-reply")).toBeInTheDocument()
      expect(screen.getByTestId("message-action-save-as-memory")).toBeInTheDocument()
      expect(screen.getByTestId("message-action-save-as-issue")).toBeInTheDocument()
    })

    it("lists the bar's commands before the menu's", () => {
      renderSheet(makeMessage("hello"), jest.fn())
      const order = screen
        .getAllByTestId(/^message-action-(copy|reply|share|branch)$/)
        .map((row) => row.dataset.testid)
      expect(order).toEqual([
        "message-action-copy",
        "message-action-reply",
        "message-action-share",
        "message-action-branch",
      ])
    })

    it("aims the composer's next send at the message on Reply, and closes", () => {
      const onOpenChange = jest.fn()
      renderSheet(makeMessage("hello"), onOpenChange)
      fireEvent.click(screen.getByTestId("message-action-reply"))
      expect(mockSetReplyTo).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m1" }), "s1")
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    it("draws the primary actions as a strip above a list that scrolls (D15)", () => {
      renderSheet(makeMessage("hello"), jest.fn())
      const strip = screen.getByTestId("message-action-primary")
      const list = screen.getByTestId("message-action-list")
      expect(
        Array.from(strip.querySelectorAll("[data-testid]")).map((el) => el.getAttribute("data-testid"))
      ).toEqual([
        "message-action-copy",
        "message-action-reply",
        "message-action-share",
        "message-action-read-aloud",
      ])
      expect(strip.contains(screen.getByTestId("message-action-branch"))).toBe(false)
      expect(list.contains(screen.getByTestId("message-action-branch"))).toBe(true)
      // The list scrolls inside the capped sheet and clears the home indicator.
      expect(list.className).toContain("min-h-0")
      expect(list.className).toContain("overflow-y-auto")
      expect(list.className).toContain("env(safe-area-inset-bottom)")
      expect(screen.getByTestId("message-action-copy").dataset.layout).toBe("tile")
      expect(screen.getByTestId("message-action-branch").dataset.layout).toBe("row")
    })

    it("keeps only the commands the surface allows", () => {
      renderSheet(makeMessage("hello"), jest.fn(), {
        allowedCommands: new Set(["copy", "readAloud"]),
      })
      expect(screen.getByTestId("message-action-copy")).toBeInTheDocument()
      expect(screen.queryByTestId("message-action-reply")).toBeNull()
      expect(screen.queryByTestId("message-action-branch")).toBeNull()
      expect(screen.queryByTestId("message-action-bookmark")).toBeNull()
    })
  })
})
