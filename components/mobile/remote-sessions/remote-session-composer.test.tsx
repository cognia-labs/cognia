/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"

import { dispatchComposerAppend } from "@/lib/chat/composer-append"
import {
  clearDraft,
  getDraft,
  onDraftSettled,
  setDraft,
  type ChatDraftRow,
  type DraftSettledEvent,
} from "@/lib/db/chat-drafts"
import {
  RemoteSessionComposer,
  type RemoteSessionComposerProps,
} from "./remote-session-composer"

// The real draft store over fake-indexeddb, with `getDraft` wrapped so a test
// can hold one read open and type into the gap.
jest.mock("@/lib/db/chat-drafts", () => {
  const actual = jest.requireActual<typeof import("@/lib/db/chat-drafts")>("@/lib/db/chat-drafts")
  return { ...actual, getDraft: jest.fn(actual.getDraft) }
})

/**
 * The composer reads the NEGOTIATED runtime snapshot, which is what the
 * companion shell populates — not `stores/remote-host`, which is the desktop's
 * own registry and is always empty on a phone.
 */
const HOST_WITH_UPLOADS = {
  compatible: true,
  operations: ["session_attachment_upload_init"],
  grants: [],
  limits: {
    attachmentAcceptTypes: ["image/*", ".pdf"],
    attachmentMaxPerMessage: 2,
    attachmentMaxBytes: 1024,
  },
}
const runtimeSnapshotMock = jest.fn((): unknown => ({
  target: null,
  vaultState: "unlocked",
  connectionState: "online",
  host: HOST_WITH_UPLOADS,
}))
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => runtimeSnapshotMock(),
}))

const prepareMock = jest.fn()
jest.mock("@/lib/chat/attachments/prepare", () => ({
  ...jest.requireActual("@/lib/chat/attachments/prepare"),
  prepareComposerAttachments: (...args: unknown[]) => prepareMock(...args),
}))

// The microphone itself is `VoiceControls`' own suite; here it is a button that
// opens, a phrase it heard, and a button that closes.
type MockVoiceControlsProps = {
  compact?: boolean
  dictationOnly?: boolean
  disabled?: boolean
  onTranscription: (text: string) => void
  onDictationStart?: () => void
  onDictationEnd?: () => void
  onListeningChange?: (active: boolean) => void
}
const voiceControlsProps = jest.fn()
jest.mock("@/components/chat/composer/voice-controls", () => ({
  VoiceControls: (props: MockVoiceControlsProps) => {
    voiceControlsProps(props)
    return (
      <>
        <button
          data-testid="mock-dictation-start"
          disabled={props.disabled}
          onClick={() => {
            props.onListeningChange?.(true)
            props.onDictationStart?.()
          }}
        />
        <button
          data-testid="mock-dictation-hear"
          onClick={() => props.onTranscription("run the tests")}
        />
        <button
          data-testid="mock-dictation-stop"
          onClick={() => {
            props.onDictationEnd?.()
            props.onListeningChange?.(false)
          }}
        />
      </>
    )
  },
}))

const abortUploadMock = jest.fn(async (_uploadId: string) => {})
jest.mock("@/lib/companion/attachment-upload-client", () => ({
  abortSessionAttachmentUpload: (uploadId: string) => abortUploadMock(uploadId),
}))

const toastWarning = jest.fn()
const toastError = jest.fn()
const toastInfo = jest.fn()
const toastDismiss = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    warning: (...args: unknown[]) => toastWarning(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
    dismiss: (...args: unknown[]) => toastDismiss(...args),
  },
}))

function pngFile(name = "shot.png", size = 32): File {
  const file = new File([new Uint8Array(size)], name, { type: "image/png" })
  // jsdom's File has no `arrayBuffer` in every version the suite runs on.
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => new ArrayBuffer(size),
    configurable: true,
  })
  return file
}

let sessionCounter = 0
/**
 * A conversation of its own for every test. Drafts persist in one database for
 * the whole file, and a debounced save outlives the test that scheduled it: a
 * shared id let one test's leftover draft restore into the next.
 */
function nextSessionId(): string {
  sessionCounter += 1
  return `ses-${sessionCounter}`
}

function setup(overrides: Partial<RemoteSessionComposerProps> = {}) {
  const props: RemoteSessionComposerProps = {
    sessionId: nextSessionId(),
    streaming: false,
    offline: false,
    onSend: jest.fn(async () => {}),
    onInterrupt: jest.fn(),
    ...overrides,
  }
  const view = render(<RemoteSessionComposer {...props} />, { wrapper: TooltipProvider })
  return {
    view,
    props,
    sessionId: props.sessionId,
    onSend: props.onSend as jest.Mock,
    onInterrupt: props.onInterrupt as jest.Mock,
  }
}

function input(): HTMLTextAreaElement {
  return screen.getByTestId("remote-composer-input") as HTMLTextAreaElement
}

/** Resolves when a send of `sessionId` has settled its stored draft. */
function nextSettle(sessionId: string): Promise<DraftSettledEvent> {
  return new Promise((resolve) => {
    const off = onDraftSettled((event) => {
      if (event.sessionId !== sessionId) return
      off()
      resolve(event)
    })
  })
}

/** A send the test resolves by hand, standing in for a slow upload. */
function heldSend() {
  const gate: { accept: () => void } = { accept: () => undefined }
  const onSend = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        gate.accept = resolve
      })
  )
  return { onSend, gate }
}

beforeEach(() => {
  runtimeSnapshotMock.mockReturnValue({
    target: null,
    vaultState: "unlocked",
    connectionState: "online",
    host: HOST_WITH_UPLOADS,
  })
  prepareMock.mockImplementation(async (files: readonly File[]) => ({
    files: [...files],
    unsupportedCount: 0,
    tooLargeCount: 0,
    optimizedCount: 0,
  }))
  toastWarning.mockClear()
  toastError.mockClear()
  abortUploadMock.mockClear()
  window.localStorage.clear()
})

describe("RemoteSessionComposer", () => {
  it("sends the text and clears only after the send resolves", async () => {
    const user = userEvent.setup()
    const { onSend } = setup()

    await user.type(input(), "look at this")
    await user.click(screen.getByTestId("remote-send"))

    expect(onSend).toHaveBeenCalledWith("look at this", [], expect.any(Object))
    await waitFor(() => expect(input()).toHaveValue(""))
  })

  describe("dictation", () => {
    it("puts what it heard in the draft and leaves sending to a tap", async () => {
      const user = userEvent.setup()
      const { onSend, sessionId } = setup()
      expect(voiceControlsProps).toHaveBeenLastCalledWith(
        expect.objectContaining({ compact: true, dictationOnly: true, disabled: false })
      )

      await user.type(input(), "after that")
      await user.click(screen.getByTestId("mock-dictation-start"))
      await user.click(screen.getByTestId("mock-dictation-hear"))
      await user.click(screen.getByTestId("mock-dictation-stop"))

      expect(input()).toHaveValue("after that run the tests")
      expect(onSend).not.toHaveBeenCalled()
      // A draft like any typed one: it survives leaving the page.
      await waitFor(async () =>
        expect((await getDraft(sessionId))?.text).toBe("after that run the tests")
      )

      await user.click(screen.getByTestId("remote-send"))
      expect(onSend).toHaveBeenCalledWith("after that run the tests", [], expect.any(Object))
    })

    it("does not send while it is still listening", async () => {
      const user = userEvent.setup()
      const { onSend } = setup()
      await user.type(input(), "half a thought")
      await user.click(screen.getByTestId("mock-dictation-start"))

      expect(screen.getByTestId("remote-send")).toBeDisabled()
      fireEvent.keyDown(input(), { key: "Enter" })
      expect(onSend).not.toHaveBeenCalled()

      await user.click(screen.getByTestId("mock-dictation-stop"))
      expect(screen.getByTestId("remote-send")).toBeEnabled()
    })

    it("keeps the microphone closed while a message goes out", async () => {
      const user = userEvent.setup()
      const { onSend, gate } = heldSend()
      setup({ onSend })
      await user.type(input(), "on its way")
      await user.click(screen.getByTestId("remote-send"))
      await waitFor(() => expect(screen.getByTestId("mock-dictation-start")).toBeDisabled())
      await act(async () => gate.accept())
      await waitFor(() => expect(screen.getByTestId("mock-dictation-start")).toBeEnabled())
    })

    it("can dictate offline, where only sending has to wait", async () => {
      const user = userEvent.setup()
      setup({ offline: true })
      await user.click(screen.getByTestId("mock-dictation-start"))
      await user.click(screen.getByTestId("mock-dictation-hear"))
      await user.click(screen.getByTestId("mock-dictation-stop"))
      expect(input()).toHaveValue("run the tests")
      expect(screen.getByTestId("remote-send")).toBeDisabled()
    })
  })

  it("keeps the text and the files when the send fails", async () => {
    const user = userEvent.setup()
    setup({
      onSend: jest.fn(async () => {
        throw new Error("host_state_not_controller")
      }),
    })

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile())
    await user.type(input(), "with a screenshot")
    await user.click(screen.getByTestId("remote-send"))

    await waitFor(() => expect(screen.getByTestId("remote-send")).toBeEnabled())
    expect(input()).toHaveValue("with a screenshot")
    expect(screen.getByTestId("remote-staged-attachments")).toBeInTheDocument()
  })

  it("uploads the staged bytes alongside the text", async () => {
    const user = userEvent.setup()
    const { onSend } = setup()

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile("diagram.png", 8))
    await user.click(screen.getByTestId("remote-send"))

    await waitFor(() => expect(onSend).toHaveBeenCalled())
    const [text, attachments] = onSend.mock.calls[0]!
    expect(text).toBe("")
    // The hash is computed once, at staging time — it is the Host's dedupe key,
    // and paying for it here is what makes a resume cost one round trip.
    expect(attachments).toEqual([
      {
        name: "diagram.png",
        mediaType: "image/png",
        bytes: expect.any(Uint8Array),
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ])
  })

  it("sends a file with no caption at all, and has nothing to send before one", async () => {
    const user = userEvent.setup()
    const { onSend } = setup()

    expect(screen.getByTestId("remote-send")).toBeDisabled()
    await user.click(screen.getByTestId("remote-send"))
    expect(onSend).not.toHaveBeenCalled()

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile())
    await waitFor(() => expect(screen.getByTestId("remote-send")).toBeEnabled())
    await user.click(screen.getByTestId("remote-send"))
    await waitFor(() => expect(onSend).toHaveBeenCalled())
  })

  it("restores the draft text and its staged files after a restart", async () => {
    const sessionId = nextSessionId()
    await setDraft(sessionId, "half typed", [
      {
        name: "kept.png",
        mediaType: "image/png",
        size: 4,
        bytes: Uint8Array.from([1, 2, 3, 4]),
        hash: "c".repeat(64),
        uploadId: "upl_prev",
        uploadedBytes: 2,
      },
    ])

    const { onSend } = setup({ sessionId })

    await waitFor(() => expect(input()).toHaveValue("half typed"))
    expect(screen.getByTestId("remote-staged-attachments")).toBeInTheDocument()
    // Bytes came back, so there is nothing to remind the user about.
    expect(screen.queryByTestId("remote-missing-attachments")).not.toBeInTheDocument()

    // The restored file rejoins its upload rather than being re-hashed and
    // re-sent: the hash it was staged with travels with it.
    await userEvent.setup().click(screen.getByTestId("remote-send"))
    await waitFor(() => expect(onSend).toHaveBeenCalled())
    expect(onSend.mock.calls[0]![1]).toEqual([
      {
        name: "kept.png",
        mediaType: "image/png",
        bytes: expect.any(Uint8Array),
        hash: "c".repeat(64),
      },
    ])
    await clearDraft(sessionId)
  })

  it("clears the draft once the host has the message", async () => {
    const user = userEvent.setup()
    const { sessionId } = setup()

    await user.type(input(), "sent")
    await waitFor(async () => expect((await getDraft(sessionId))?.text).toBe("sent"))

    await user.click(screen.getByTestId("remote-send"))
    await waitFor(async () => expect(await getDraft(sessionId)).toBeNull())
  })

  it("hides the paperclip entirely on a host that cannot receive attachments", () => {
    runtimeSnapshotMock.mockReturnValue({
      target: null,
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [] },
    })
    setup()
    expect(screen.queryByTestId("remote-attach")).not.toBeInTheDocument()
    expect(input()).toBeInTheDocument()
  })

  it("hides it on an incompatible host, and on one that reported nothing", () => {
    for (const host of [
      { compatible: false, operations: ["session_attachment_upload_init"], grants: [] },
      undefined,
    ]) {
      runtimeSnapshotMock.mockReturnValue({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host,
      })
      const { view } = setup()
      expect(screen.queryByTestId("remote-attach")).not.toBeInTheDocument()
      view.unmount()
    }
  })

  it("tells the host to drop the staging slot when a staged file is removed", async () => {
    const user = userEvent.setup()
    const gate: { release?: () => void } = {}
    const onSend: RemoteSessionComposerProps["onSend"] = jest.fn(
      async (_text, _attachments, options) => {
        options?.onUploadProgress?.(0, { uploadedBytes: 2, totalBytes: 8, uploadId: "upl_live" })
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
        throw new Error("send failed")
      }
    )
    setup({ onSend })

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile("drop.png", 8))
    await user.click(screen.getByTestId("remote-send"))
    await screen.findByTestId("remote-attachment-progress")
    gate.release?.()
    await waitFor(() =>
      expect(screen.queryByTestId("remote-attachment-remove")).toBeInTheDocument()
    )
    // A phone has no hover to reveal the inline chip's ×: touch shows it.
    expect(screen.getByTestId("remote-attachment-remove")).toHaveClass(
      "pointer-coarse:opacity-100",
      "touch-hit"
    )

    await user.click(screen.getByTestId("remote-attachment-remove"))
    // The slot is bounded per (session, device); a removed file that kept it
    // would cost the user one of their six places for the next 30 minutes.
    await waitFor(() => expect(abortUploadMock).toHaveBeenCalledWith("upl_live"))
  })

  it("holds the count ceiling the host published, not a local guess", async () => {
    const user = userEvent.setup()
    setup()

    await user.upload(screen.getByTestId("remote-attach-input"), [
      pngFile("a.png"),
      pngFile("b.png"),
      pngFile("c.png"),
    ])

    await waitFor(() => expect(toastWarning).toHaveBeenCalled())
    // Two staged, the third refused — the manifest said two.
    expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(2)
  })

  it("passes the host's per-file size ceiling to the shared staging gate", async () => {
    const user = userEvent.setup()
    setup()
    await user.upload(screen.getByTestId("remote-attach-input"), pngFile())
    expect(prepareMock).toHaveBeenCalledWith(expect.any(Array), {
      maxFileSize: 1024,
      optimizeImage: expect.any(Function),
    })
  })

  it("refuses an oversized original without clearing the draft or uploading a substitute", async () => {
    prepareMock.mockImplementation(
      jest.requireActual("@/lib/chat/attachments/prepare").prepareComposerAttachments
    )
    const user = userEvent.setup()
    const { onSend } = setup()
    await user.type(input(), "keep my question")
    await user.upload(screen.getByTestId("remote-attach-input"), pngFile("large.png", 2048))
    await waitFor(() => expect(toastWarning).toHaveBeenCalled())
    expect(input()).toHaveValue("keep my question")
    expect(screen.queryByTestId("remote-attachment-chip")).not.toBeInTheDocument()
    expect(onSend).not.toHaveBeenCalled()
  })

  it("says which files were skipped rather than dropping them silently", async () => {
    const user = userEvent.setup()
    prepareMock.mockResolvedValue({
      files: [],
      unsupportedCount: 1,
      tooLargeCount: 1,
      optimizedCount: 0,
    })
    setup()

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile("thing.png"))
    await waitFor(() => expect(toastWarning).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId("remote-staged-attachments")).not.toBeInTheDocument()
  })

  it("removes a staged file before it is sent", async () => {
    const user = userEvent.setup()
    setup()

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile())
    expect(screen.getByTestId("remote-staged-attachments")).toBeInTheDocument()

    await user.click(screen.getByTestId("remote-attachment-remove"))
    expect(screen.queryByTestId("remote-staged-attachments")).not.toBeInTheDocument()
  })

  describe("while the host turn is producing", () => {
    it("keeps a tappable follow-up beside Stop that steers the turn by default", async () => {
      const user = userEvent.setup()
      const onSteer = jest.fn(async () => true)
      const { onSend, onInterrupt } = setup({ streaming: true, onSteer })

      expect(screen.getByTestId("remote-interrupt")).toBeInTheDocument()
      // Present, and idle until there is something to send.
      const followUp = screen.getByTestId("composer-send-follow-up")
      expect(followUp).toBeDisabled()
      expect(followUp).toHaveAttribute("data-intent", "steer")

      await user.type(input(), "also run the linter")
      expect(followUp).toBeEnabled()
      await user.click(followUp)
      await waitFor(() => expect(onSteer).toHaveBeenCalledWith("also run the linter"))
      expect(onSend).not.toHaveBeenCalled()
      expect(input()).toHaveValue("")

      await user.click(screen.getByTestId("remote-interrupt"))
      expect(onInterrupt).toHaveBeenCalled()
    })

    it("holds a queued message and sends it as its own turn once the Host is idle", async () => {
      const user = userEvent.setup()
      const onSteer = jest.fn(async () => true)
      const { onSend, props, view } = setup({ streaming: true, onSteer })

      await user.type(input(), "then write the changelog")
      await user.click(screen.getByTestId("composer-follow-up-menu"))
      await user.click(await screen.findByTestId("composer-follow-up-queue"))
      // Nothing reaches the Host while its turn runs: a mid-turn enqueue would
      // land in that turn.
      expect(onSteer).not.toHaveBeenCalled()
      expect(onSend).not.toHaveBeenCalled()
      expect(input()).toHaveValue("")
      expect(screen.getByTestId("remote-held-follow-up")).toHaveTextContent(
        "then write the changelog"
      )

      view.rerender(<RemoteSessionComposer {...props} streaming={false} />)
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith("then write the changelog", [], {
          messageId: expect.any(String),
        })
      )
      expect(screen.queryByTestId("remote-held-follow-up")).toBeNull()
    })

    it("sends a queued message at once to a Host that holds it until the turn ends", async () => {
      runtimeSnapshotMock.mockReturnValue({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: {
          compatible: true,
          operations: ["host_state_submit", "host_state_enqueue_after_turn"],
          grants: [],
        },
      })
      const user = userEvent.setup()
      const shown = new Set<string>()
      const isShown = (messageId: string) => shown.has(messageId)
      const { onSend, onInterrupt, props, view } = setup({
        streaming: true,
        onSteer: jest.fn(async () => true),
        isShown,
      })

      await user.type(input(), "then write the changelog")
      await user.keyboard("{Alt>}{Enter}{/Alt}")
      // The Host holds it, durably: nothing waits on this device.
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith("then write the changelog", [], {
          messageId: expect.any(String),
        })
      )
      const held = await screen.findByTestId("remote-held-follow-up")
      expect(held).toHaveTextContent("then write the changelog")
      await waitFor(() =>
        expect(screen.queryByTestId("remote-held-follow-up-remove")).toBeNull()
      )

      // Stop ends the running turn only; the message is the Host's next one.
      await user.click(screen.getByTestId("remote-interrupt"))
      expect(onInterrupt).toHaveBeenCalled()
      expect(input()).toHaveValue("")
      expect(screen.getByTestId("remote-held-follow-up")).toBeInTheDocument()

      // Its row reaches the transcript: no longer waiting.
      const [, , options] = onSend.mock.calls[0] as [string, unknown[], { messageId: string }]
      shown.add(options.messageId)
      view.rerender(
        <RemoteSessionComposer {...props} streaming isShown={(id) => shown.has(id)} />
      )
      expect(screen.queryByTestId("remote-held-follow-up")).toBeNull()
    })

    it("shows a queued message going out instead of a × that could not stop it", async () => {
      runtimeSnapshotMock.mockReturnValue({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: {
          compatible: true,
          operations: ["host_state_submit", "host_state_enqueue_after_turn"],
          grants: [],
        },
      })
      const user = userEvent.setup()
      const { onSend, gate } = heldSend()
      setup({ streaming: true, onSteer: jest.fn(async () => true), onSend })

      await user.type(input(), "then write the changelog")
      await user.keyboard("{Alt>}{Enter}{/Alt}")
      await waitFor(() => expect(onSend).toHaveBeenCalled())

      const row = await screen.findByTestId("remote-held-follow-up")
      expect(row).toContainElement(screen.getByTestId("remote-held-follow-up-sending"))
      expect(screen.getByRole("status", { name: "Sending to the computer" })).toBeInTheDocument()
      expect(screen.queryByTestId("remote-held-follow-up-remove")).toBeNull()

      // On the Host now: it waits there, and neither control applies.
      await act(async () => gate.accept())
      await waitFor(() =>
        expect(screen.queryByTestId("remote-held-follow-up-sending")).toBeNull()
      )
      expect(screen.getByTestId("remote-held-follow-up")).toBeInTheDocument()
      expect(screen.queryByTestId("remote-held-follow-up-remove")).toBeNull()
    })

    it("still drops a queued message this device holds", async () => {
      const user = userEvent.setup()
      const { onSend } = setup({ streaming: true, onSteer: jest.fn(async () => true) })
      await user.type(input(), "never mind")
      await user.keyboard("{Alt>}{Enter}{/Alt}")
      expect(screen.queryByTestId("remote-held-follow-up-sending")).toBeNull()
      await user.click(screen.getByTestId("remote-held-follow-up-remove"))
      expect(screen.queryByTestId("remote-held-follow-up")).toBeNull()
      expect(onSend).not.toHaveBeenCalled()
    })

    it("queues the message on ⌥/Alt+Enter when the default is to steer", async () => {
      const user = userEvent.setup()
      const onSteer = jest.fn(async () => true)
      setup({ streaming: true, onSteer })
      await user.type(input(), "after this, deploy")
      await user.keyboard("{Alt>}{Enter}{/Alt}")
      expect(onSteer).not.toHaveBeenCalled()
      expect(screen.getByTestId("remote-held-follow-up")).toHaveTextContent("after this, deploy")
    })

    it("marks a steer no Host took and holds it for the next turn", async () => {
      const user = userEvent.setup()
      const onSteer = jest.fn(async () => false)
      setup({ streaming: true, onSteer })
      await user.type(input(), "use the staging db")
      await user.click(screen.getByTestId("composer-send-follow-up"))
      await waitFor(() => expect(onSteer).toHaveBeenCalled())
      const held = await screen.findByTestId("remote-held-follow-up")
      expect(held).toHaveTextContent("use the staging db")
      expect(held).toHaveTextContent("Not steered")
    })

    it("queues by default where no Host takes a steer from this device", () => {
      setup({ streaming: true })
      expect(screen.getByTestId("composer-send-follow-up")).toHaveAttribute("data-intent", "queue")
    })

    it("gives held messages back to the box on Stop", async () => {
      const user = userEvent.setup()
      const { onInterrupt } = setup({ streaming: true, onSteer: jest.fn(async () => true) })
      await user.type(input(), "queued one")
      await user.keyboard("{Alt>}{Enter}{/Alt}")
      expect(input()).toHaveValue("")
      await user.click(screen.getByTestId("remote-interrupt"))
      expect(onInterrupt).toHaveBeenCalled()
      expect(input()).toHaveValue("queued one")
      expect(screen.queryByTestId("remote-held-follow-up")).toBeNull()
      // One message is already what the box holds: there is no order to keep.
      expect(toastInfo.mock.calls).toEqual([[expect.any(String)]])
    })

    describe("sending what Stop gave back in order", () => {
      /** Queue two messages, leave a draft in the box and press Stop. */
      async function stopWithTwoHeld() {
        const user = userEvent.setup()
        const view = setup({ streaming: true, onSteer: jest.fn(async () => true) })
        for (const text of ["queued one", "queued two"]) {
          await user.type(input(), text)
          await user.keyboard("{Alt>}{Enter}{/Alt}")
        }
        await user.type(input(), "my draft")
        await user.click(screen.getByTestId("remote-interrupt"))
        expect(input()).toHaveValue("my draft\n\nqueued one\n\nqueued two")
        const options = toastInfo.mock.calls.at(-1)?.[1] as {
          action: { label: string; onClick: () => void }
        }
        return { ...view, user, press: () => act(() => options.action.onClick()) }
      }

      it("holds each as its own next turn again and keeps the draft", async () => {
        const { press } = await stopWithTwoHeld()
        press()
        expect(input()).toHaveValue("my draft")
        const held = screen.getAllByTestId("remote-held-follow-up")
        expect(held).toHaveLength(2)
        expect(held[0]).toHaveTextContent("queued one")
        expect(held[1]).toHaveTextContent("queued two")
      })

      it("leaves the box alone once it was edited", async () => {
        const { press, user } = await stopWithTwoHeld()
        await user.type(input(), "!")
        toastInfo.mockClear()
        press()
        expect(input()).toHaveValue("my draft\n\nqueued one\n\nqueued two!")
        expect(screen.queryByTestId("remote-held-follow-up")).toBeNull()
        expect(toastInfo).toHaveBeenCalledTimes(1)
      })
    })

    it("keeps that send blocked while the transport is down", () => {
      setup({ streaming: true, offline: true })
      fireEvent.change(input(), { target: { value: "queued?" } })
      expect(screen.getByTestId("composer-send-follow-up")).toBeDisabled()
      expect(screen.getByTestId("remote-interrupt")).toBeInTheDocument()
    })
  })

  describe("the multi-line message box", () => {
    it("breaks the line on Shift+Enter and sends on Enter", async () => {
      const user = userEvent.setup()
      const { onSend } = setup()

      expect(input().tagName).toBe("TEXTAREA")
      await user.type(input(), "line one{Shift>}{Enter}{/Shift}line two")
      expect(input()).toHaveValue("line one\nline two")
      expect(onSend).not.toHaveBeenCalled()

      await user.keyboard("{Enter}")
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith("line one\nline two", [], expect.any(Object))
      )
    })

    it("leaves an input method's confirming Enter to the input method", () => {
      const { onSend } = setup()
      fireEvent.change(input(), { target: { value: "ni hao" } })
      // WebKit — iOS's WebView — reports the Enter that picks a candidate after
      // compositionend, with `isComposing` false but keyCode 229.
      fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 })
      expect(onSend).not.toHaveBeenCalled()
      expect(input()).toHaveValue("ni hao")
    })

    it("recalls history with ↑ only from the first line", async () => {
      const user = userEvent.setup()
      setup()

      await user.type(input(), "first message{Enter}")
      await waitFor(() => expect(input()).toHaveValue(""))

      fireEvent.change(input(), { target: { value: "line a\nline b" } })
      const box = input()
      box.setSelectionRange(box.value.length, box.value.length)
      fireEvent.keyDown(box, { key: "ArrowUp" })
      // On the second line ↑ is caret movement, not recall.
      expect(box).toHaveValue("line a\nline b")

      box.setSelectionRange(0, 0)
      fireEvent.keyDown(box, { key: "ArrowUp" })
      expect(box).toHaveValue("first message")
    })
  })

  describe("material handed back from outside", () => {
    it("appends put-back text for this conversation and names files that could not come back", async () => {
      const { sessionId } = setup()
      await waitFor(() => expect(input()).toBeEnabled())
      fireEvent.change(input(), { target: { value: "draft" } })

      let claimed = false
      act(() => {
        claimed = dispatchComposerAppend({
          sessionId,
          text: "first\n\nsecond",
          missing: ["shot.png"],
        })
      })

      expect(claimed).toBe(true)
      // The box is multi-line: two withdrawn messages stay two paragraphs.
      expect(input()).toHaveValue("draft first\n\nsecond")
      expect(toastWarning).toHaveBeenCalledTimes(1)
    })

    it("stages handed-back files through the same gate as the paperclip", async () => {
      const { sessionId } = setup()
      act(() => {
        dispatchComposerAppend({ sessionId, files: [pngFile("back.png")] })
      })
      await waitFor(() =>
        expect(screen.getByTestId("remote-staged-attachments")).toBeInTheDocument()
      )
      expect(prepareMock).toHaveBeenCalled()
    })

    it("leaves events for other conversations, and un-addressed ones, unclaimed", () => {
      setup()
      let other = true
      let unaddressed = true
      act(() => {
        other = dispatchComposerAppend({ sessionId: "ses-elsewhere", text: "x" })
        unaddressed = dispatchComposerAppend({ text: "y" })
      })
      expect(other).toBe(false)
      expect(unaddressed).toBe(false)
      expect(input()).toHaveValue("")
    })

    it("keeps a submit request as a draft, since this composer cannot send on its own", () => {
      const { sessionId } = setup()
      const onSubmitted = jest.fn()
      act(() => {
        dispatchComposerAppend({ sessionId, text: "later", submit: true, onSubmitted })
      })
      expect(onSubmitted).toHaveBeenCalledWith(false)
      expect(input()).toHaveValue("later")
    })
  })

  it("blocks sending while the transport is down and says why", async () => {
    const user = userEvent.setup()
    const { onSend } = setup({ offline: true })

    expect(screen.getByTestId("remote-offline-hint")).toBeInTheDocument()
    expect(screen.getByTestId("remote-send")).toBeDisabled()
    await user.type(input(), "queued?{Enter}")
    expect(onSend).not.toHaveBeenCalled()
  })

  it("reports upload progress against the file it belongs to", async () => {
    const user = userEvent.setup()
    const gate: { release?: () => void } = {}
    const onSend: RemoteSessionComposerProps["onSend"] = jest.fn(
      async (_text, _attachments, options) => {
        options?.onUploadProgress?.(0, { uploadedBytes: 4, totalBytes: 8, uploadId: "upl_1" })
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
      }
    )
    setup({ onSend })

    await user.upload(screen.getByTestId("remote-attach-input"), pngFile("half.png", 8))
    await user.click(screen.getByTestId("remote-send"))

    const bar = await screen.findByTestId("remote-attachment-progress")
    expect(bar).toHaveAttribute("aria-valuenow", "50")
    gate.release?.()
  })

  describe("a synced draft with unfilled {{parameters}}", () => {
    it("refuses to send rather than shipping a literal token to the model", async () => {
      // `draft.replace` carries the TEXT of a desktop draft but not the values
      // bound to it, so a half-filled template arrives here with its holes and
      // nothing to fill them from. The check reads the tokens out of the text
      // precisely so it still holds on a device the binding never reached.
      const user = userEvent.setup()
      const { onSend } = setup()

      // `fireEvent.change`, not `user.type`: userEvent reads `{{` as an escape
      // for a literal `{`, so typing the token would produce `{module}}`.
      fireEvent.change(input(), { target: { value: "review {{module}}" } })
      await user.click(screen.getByTestId("remote-send"))

      expect(onSend).not.toHaveBeenCalled()
      expect(toastError).toHaveBeenCalled()
      // The text stays put — there is nowhere else it exists.
      expect(input()).toHaveValue("review {{module}}")
    })

    it("sends a `{{ }}` inside an inline code span untouched", async () => {
      const user = userEvent.setup()
      const { onSend } = setup()

      fireEvent.change(input(), { target: { value: "what does `{{x}}` mean" } })
      await user.click(screen.getByTestId("remote-send"))

      expect(onSend).toHaveBeenCalledWith("what does `{{x}}` mean", [], expect.any(Object))
      expect(toastError).not.toHaveBeenCalled()
    })
  })

  describe("a synced draft with a folded paste", () => {
    it("refuses a placeholder whose pasted text never reached this device", async () => {
      // This composer never folds a paste, so a placeholder here came from a
      // desktop draft whose body stayed behind (`pastedBlocks` is
      // device-local). Sending it would hand the model the placeholder.
      const user = userEvent.setup()
      const { onSend } = setup()

      // `fireEvent.change`: userEvent reads `[` as the start of a key name.
      fireEvent.change(input(), { target: { value: "see [Pasted 12 lines #1] for the log" } })
      await user.click(screen.getByTestId("remote-send"))
      fireEvent.keyDown(input(), { key: "Enter" })

      expect(onSend).not.toHaveBeenCalled()
      expect(toastError).toHaveBeenCalledTimes(2)
      expect(input()).toHaveValue("see [Pasted 12 lines #1] for the log")
    })
  })

  describe("a stored draft still loading", () => {
    function holdNextRead() {
      const read: { finish: (row: ChatDraftRow | null) => void } = { finish: () => undefined }
      jest.mocked(getDraft).mockImplementationOnce(
        () =>
          new Promise<ChatDraftRow | null>((resolve) => {
            read.finish = resolve
          })
      )
      return read
    }

    function storedRow(sessionId: string, text: string): ChatDraftRow {
      return {
        sessionId,
        text,
        updatedAt: 1,
        attachments: [
          {
            name: "kept.png",
            mediaType: "image/png",
            size: 4,
            bytes: Uint8Array.from([1, 2, 3, 4]),
            hash: "d".repeat(64),
          },
        ],
      }
    }

    it("keeps what was typed meanwhile, and still brings the stored files back", async () => {
      const sessionId = nextSessionId()
      const read = holdNextRead()
      const user = userEvent.setup()
      setup({ sessionId })

      fireEvent.change(input(), { target: { value: "typed while loading" } })
      await user.upload(screen.getByTestId("remote-attach-input"), pngFile("picked.png", 8))
      await waitFor(() => expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(1))

      await act(async () => {
        read.finish(storedRow(sessionId, "older saved draft"))
      })

      expect(input()).toHaveValue("typed while loading")
      // Files are additive: the stored one comes back, the picked one stays.
      expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(2)
      expect(screen.getByText("kept.png")).toBeInTheDocument()
      expect(screen.getByText("picked.png")).toBeInTheDocument()
      // And what is saved from here on is what the user sees.
      await waitFor(async () =>
        expect((await getDraft(sessionId))?.text).toBe("typed while loading")
      )
    })

    it("holds the host's ceiling across restored files and files picked meanwhile", async () => {
      const sessionId = nextSessionId()
      const read = holdNextRead()
      const user = userEvent.setup()
      setup({ sessionId })

      await user.upload(screen.getByTestId("remote-attach-input"), [
        pngFile("a.png"),
        pngFile("b.png"),
      ])
      await waitFor(() => expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(2))

      await act(async () => {
        read.finish(storedRow(sessionId, ""))
      })

      // The manifest says two: the restored file first, the newest pick refused.
      expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(2)
      expect(screen.getByText("kept.png")).toBeInTheDocument()
      expect(screen.getByText("a.png")).toBeInTheDocument()
      expect(screen.queryByText("b.png")).not.toBeInTheDocument()
      expect(toastWarning).toHaveBeenCalledWith("Only 2 attachments can ride one message.")
    })
  })

  describe("a restored draft whose files did not come back", () => {
    it("names them, keeps them in the draft, sends without them and then forgets them", async () => {
      const sessionId = nextSessionId()
      // Metadata only: the bytes were evicted by the draft quota.
      await setDraft(sessionId, "Summarize the upload", [
        { name: "lost.pdf", mediaType: "application/pdf", size: 42 },
      ])
      const user = userEvent.setup()
      const { onSend } = setup({ sessionId })

      await waitFor(() => expect(input()).toHaveValue("Summarize the upload"))
      expect(screen.getByTestId("remote-missing-attachment-chip")).toHaveTextContent("lost.pdf")
      // Said once, on restore — not on every render.
      expect(toastWarning).toHaveBeenCalledTimes(1)
      expect(toastWarning).toHaveBeenCalledWith(expect.any(String))
      // Never staged as an empty file.
      expect(screen.queryByTestId("remote-attachment-chip")).not.toBeInTheDocument()

      // An edit saves the reminder with the text instead of dropping it.
      await user.type(input(), "!")
      await waitFor(async () =>
        expect((await getDraft(sessionId))?.text).toBe("Summarize the upload!")
      )
      const stored = (await getDraft(sessionId))?.attachments ?? []
      expect(stored).toEqual([
        expect.objectContaining({ name: "lost.pdf", mediaType: "application/pdf", size: 42 }),
      ])
      expect(stored[0]?.bytes).toBeUndefined()

      await user.click(screen.getByTestId("remote-send"))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith("Summarize the upload!", [], expect.any(Object))
      )
      await waitFor(() =>
        expect(screen.queryByTestId("remote-missing-attachments")).not.toBeInTheDocument()
      )
      await waitFor(async () => expect(await getDraft(sessionId)).toBeNull())
    })

    it("lets each reminder be dismissed with a touch-sized ×, freeing its Host upload", async () => {
      const sessionId = nextSessionId()
      await setDraft(sessionId, "", [
        { name: "gone.png", mediaType: "image/png", size: 7, uploadId: "upl_gone", uploadedBytes: 3 },
      ])
      const user = userEvent.setup()
      setup({ sessionId })

      const dismiss = await screen.findByTestId("remote-missing-attachment-dismiss")
      expect(dismiss).toHaveClass("touch-hit", "pointer-coarse:opacity-100")
      expect(dismiss).toHaveAttribute("aria-label", expect.any(String))
      expect(dismiss.getAttribute("aria-label")).not.toBe("")

      await user.click(dismiss)
      expect(screen.queryByTestId("remote-missing-attachments")).not.toBeInTheDocument()
      expect(abortUploadMock).toHaveBeenCalledWith("upl_gone")
      await waitFor(async () => expect(await getDraft(sessionId)).toBeNull())
    })

    it("keeps the reminders when the send fails", async () => {
      const sessionId = nextSessionId()
      await setDraft(sessionId, "try again", [
        { name: "lost.pdf", mediaType: "application/pdf", size: 42 },
      ])
      const user = userEvent.setup()
      setup({
        sessionId,
        onSend: jest.fn(async () => {
          throw new Error("host_state_not_controller")
        }),
      })

      await waitFor(() => expect(input()).toHaveValue("try again"))
      await user.click(screen.getByTestId("remote-send"))
      await waitFor(() => expect(screen.getByTestId("remote-send")).toBeEnabled())
      expect(screen.getByTestId("remote-missing-attachment-chip")).toBeInTheDocument()
    })
  })

  describe("a send that resolves after the session was reopened", () => {
    it("keeps the draft written since in the reopened composer and in storage", async () => {
      const sessionId = nextSessionId()
      await setDraft(sessionId, "old submission")
      const { onSend, gate } = heldSend()
      const props: RemoteSessionComposerProps = {
        sessionId,
        streaming: false,
        offline: false,
        onSend,
        onInterrupt: jest.fn(),
      }

      const original = render(<RemoteSessionComposer {...props} />)
      await waitFor(() => expect(input()).toHaveValue("old submission"))
      fireEvent.click(screen.getByTestId("remote-send"))
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      original.unmount()

      const reopened = render(<RemoteSessionComposer {...props} />)
      await waitFor(() => expect(input()).toHaveValue("old submission"))
      fireEvent.change(input(), { target: { value: "newer draft" } })
      await waitFor(async () => expect((await getDraft(sessionId))?.text).toBe("newer draft"))

      const settled = nextSettle(sessionId)
      await act(async () => {
        gate.accept()
        await settled
      })

      expect((await getDraft(sessionId))?.text).toBe("newer draft")
      expect(input()).toHaveValue("newer draft")
      reopened.unmount()
      render(<RemoteSessionComposer {...props} />)
      await waitFor(() => expect(input()).toHaveValue("newer draft"))
    })

    it("drops from the reopened composer exactly what the earlier send took", async () => {
      const sessionId = nextSessionId()
      await setDraft(sessionId, "with the screenshot", [
        {
          name: "sent.png",
          mediaType: "image/png",
          size: 4,
          bytes: Uint8Array.from([1, 2, 3, 4]),
          hash: "e".repeat(64),
        },
      ])
      const { onSend, gate } = heldSend()
      const props: RemoteSessionComposerProps = {
        sessionId,
        streaming: false,
        offline: false,
        onSend,
        onInterrupt: jest.fn(),
      }

      const original = render(<RemoteSessionComposer {...props} />)
      await waitFor(() => expect(input()).toHaveValue("with the screenshot"))
      expect(screen.getByText("sent.png")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("remote-send"))
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      original.unmount()

      // Reopened: the same draft comes back, and a new file is picked.
      const user = userEvent.setup()
      render(<RemoteSessionComposer {...props} />)
      await waitFor(() => expect(input()).toHaveValue("with the screenshot"))
      await user.upload(screen.getByTestId("remote-attach-input"), pngFile("newer.png", 8))
      await waitFor(() => expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(2))
      await waitFor(async () =>
        expect((await getDraft(sessionId))?.attachments).toHaveLength(2)
      )

      const settled = nextSettle(sessionId)
      await act(async () => {
        gate.accept()
        await settled
      })

      await waitFor(() => expect(input()).toHaveValue(""))
      expect(screen.getAllByTestId("remote-attachment-chip")).toHaveLength(1)
      expect(screen.getByText("newer.png")).toBeInTheDocument()
      expect(screen.queryByText("sent.png")).not.toBeInTheDocument()
      const row = await getDraft(sessionId)
      expect(row?.text).toBe("")
      expect(row?.attachments?.map((attachment) => attachment.name)).toEqual(["newer.png"])
    })
  })

  // ADR-0188 D25: the "Run with Cascade / Panel" entry. The detail passes
  // `onFusionRun` only while the host reports the run healthy for this device.
  describe("Router + Fusion run entry", () => {
    it("shows no run-mode entry unless the host offers runs", () => {
      setup()
      expect(screen.queryByTestId("companion-fusion-mode")).toBeNull()
    })

    it("starts a Cascade run of the message instead of sending it", async () => {
      const user = userEvent.setup()
      const onFusionRun = jest.fn(async () => {})
      const { onSend, sessionId } = setup({ onFusionRun })

      await user.click(screen.getByTestId("companion-fusion-mode"))
      await user.click(await screen.findByTestId("companion-fusion-mode-cascade"))
      expect(screen.getByTestId("companion-fusion-mode")).toHaveAttribute("data-mode", "cascade")

      await user.type(input(), "summarise the thread")
      await user.click(screen.getByTestId("remote-send"))

      expect(onFusionRun).toHaveBeenCalledWith("summarise the thread", "cascade")
      expect(onSend).not.toHaveBeenCalled()
      await waitFor(() => expect(input()).toHaveValue(""))
      await waitFor(async () => expect(await getDraft(sessionId)).toBeNull())
    })

    it("refuses to run a message with attachments, keeping everything in place", async () => {
      const user = userEvent.setup()
      const onFusionRun = jest.fn(async () => {})
      const { onSend } = setup({ onFusionRun })

      await user.click(screen.getByTestId("companion-fusion-mode"))
      await user.click(await screen.findByTestId("companion-fusion-mode-panel"))
      await user.upload(screen.getByTestId("remote-attach-input"), pngFile())
      await user.type(input(), "compare these")
      await user.click(screen.getByTestId("remote-send"))

      expect(onFusionRun).not.toHaveBeenCalled()
      expect(onSend).not.toHaveBeenCalled()
      expect(toastWarning).toHaveBeenCalledWith(
        "Cascade and Panel take text only. Remove the attachments, or send it as a direct message."
      )
      expect(input()).toHaveValue("compare these")
      expect(screen.getByTestId("remote-staged-attachments")).toBeInTheDocument()
    })

    it("keeps the text when the run could not be queued", async () => {
      const user = userEvent.setup()
      const onFusionRun = jest.fn(async () => {
        throw new Error("Outbound queue requires an active account and runtime target.")
      })
      setup({ onFusionRun })

      await user.click(screen.getByTestId("companion-fusion-mode"))
      await user.click(await screen.findByTestId("companion-fusion-mode-panel"))
      await user.type(input(), "compare these")
      await user.click(screen.getByTestId("remote-send"))

      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith(
          "The run could not be queued: Outbound queue requires an active account and runtime target."
        )
      )
      expect(input()).toHaveValue("compare these")
    })
  })
})
