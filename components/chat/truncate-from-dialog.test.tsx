/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import en from "@/i18n/messages/en/chat.json"
import type { ThreadDeletion } from "@/lib/chat/delete-messages"
import type { ThreadTruncationPlan } from "@/lib/chat/thread-removal"
import { useChatStore } from "@/stores/chat/chat-store"
import { TruncateFromDialog } from "./truncate-from-dialog"

const plan = (ids: string[], visibleIds = ids, otherVersionRemains = false) => ({
  ids,
  visibleIds,
  otherVersionRemains,
})
const mockRead = jest.fn<Promise<ThreadTruncationPlan | null>, unknown[]>()
jest.mock("@/lib/db/messages", () => ({
  readThreadTruncation: (...args: unknown[]) => mockRead(...args),
}))
jest.mock("@/lib/db/sessions", () => ({
  getSession: async () => ({ activeBranchByGroup: { g: "saved" } }),
}))
const mockDelete = jest.fn<Promise<ThreadDeletion>, unknown[]>()
jest.mock("@/lib/chat/delete-messages", () => ({
  deleteThreadFrom: (...args: unknown[]) => mockDelete(...args),
}))
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

const reload = jest.fn()
const onOpenChange = jest.fn()

async function open(sessionId = "s1") {
  render(
    <NextIntlClientProvider locale="en" messages={{ chat: { truncateFrom: en.truncateFrom } }}>
      <TruncateFromDialog sessionId={sessionId} messageId="m2" open onOpenChange={onOpenChange} />
    </NextIntlClientProvider>
  )
  await act(async () => {})
}
const confirm = () => screen.getByRole("button", { name: "Delete permanently" })

beforeEach(() => {
  jest.clearAllMocks()
  mockRead.mockResolvedValue(plan(["m2", "m3", "m4"]))
  mockDelete.mockResolvedValue({ status: "deleted", ids: ["m2", "m3", "m4"] })
  useChatStore.setState({
    requestSessionMessagesReload: reload,
    sessions: { s1: { messages: [], activeBranchByGroup: { g: "shown" }, status: "idle" } },
  } as never)
})

describe("TruncateFromDialog", () => {
  it("deletes exactly the messages it counted, on the versions shown", async () => {
    await open()
    expect(screen.getByText(/These 3 messages will be permanently deleted/)).toBeInTheDocument()
    fireEvent.click(confirm())
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(mockDelete).toHaveBeenCalledWith({
      sessionId: "s1",
      anchorId: "m2",
      picks: { g: "shown" },
      reviewedIds: ["m2", "m3", "m4"],
    })
    expect(reload).toHaveBeenCalledWith("s1")
    expect(mockToast.success).toHaveBeenCalledWith("Deleted 3 messages.")
  })

  it("names what goes unseen and what stays", async () => {
    mockRead.mockResolvedValue(plan(["m2", "m3", "x1", "x2"], ["m2", "m3"], true))
    await open()
    expect(screen.getByText(/2 messages in other versions/)).toBeInTheDocument()
    expect(screen.getByText(/other versions of this message stay/)).toBeInTheDocument()
  })

  it("reads the saved versions of a conversation no pane holds", async () => {
    await open("elsewhere")
    expect(mockRead).toHaveBeenCalledWith("elsewhere", "m2", { g: "saved" })
  })

  it("asks again when the conversation changed, and deletes nothing", async () => {
    mockDelete.mockResolvedValueOnce({
      status: "changed",
      plan: plan(["m2", "m3", "m4", "m5"]),
    })
    await open()
    fireEvent.click(confirm())
    expect(await screen.findByText(/The conversation changed/)).toBeInTheDocument()
    expect(screen.getByText(/These 4 messages/)).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(mockToast.success).not.toHaveBeenCalled()
  })

  it("offers nothing to confirm for a message the thread no longer holds", async () => {
    mockRead.mockResolvedValue(null)
    await open()
    expect(screen.getByText(/no longer in the conversation/)).toBeInTheDocument()
    expect(confirm()).toBeDisabled()
  })

  it("waits for a reply that is still being written", async () => {
    useChatStore.setState({
      sessions: { s1: { messages: [], activeBranchByGroup: {}, status: "streaming" } },
    } as never)
    await open()
    expect(screen.getByText(/still being written/)).toBeInTheDocument()
    expect(confirm()).toBeDisabled()
  })

  it("says how much went when the host stopped part way", async () => {
    mockDelete.mockResolvedValueOnce({
      status: "partial",
      ids: ["m4"],
      left: 2,
      error: new Error("offline"),
    })
    await open()
    fireEvent.click(confirm())
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        "Deleted 1 message, then your host stopped answering. 2 are still there."
      )
    )
    expect(reload).toHaveBeenCalledWith("s1")
  })

  it("keeps the dialog open when nothing was deleted", async () => {
    const error = Object.assign(new Error("refused"), { code: "HOST_UNAVAILABLE" })
    mockDelete.mockResolvedValueOnce({ status: "partial", ids: [], left: 3, error })
    await open()
    fireEvent.click(confirm())
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(en.truncateFrom.hostUnavailable)
    )
    mockDelete.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.click(confirm())
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(en.truncateFrom.error))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })
})
