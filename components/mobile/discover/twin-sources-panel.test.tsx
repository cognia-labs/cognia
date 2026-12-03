/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { TwinSourcesPanel } from "./twin-sources-panel"
import { useCameraRecovery } from "@/hooks/use-camera-recovery"

jest.mock("@/hooks/use-camera-recovery", () => ({ useCameraRecovery: jest.fn() }))
const recoveryMock = jest.mocked(useCameraRecovery)

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

// The panel lists sources over `twin_source_list` rather than from Dexie:
// `twinSources` is not a companion-sync table, so the local mirror it used to
// read is empty on every paired device.
let mockSources: Array<Record<string, unknown>> = []
const transportCallMock = jest.fn(async (command: string) =>
  command === "twin_source_list" ? { sources: mockSources } : {}
)
jest.mock("@/lib/tauri", () => ({
  transport: { call: (...a: unknown[]) => transportCallMock(...(a as [string])) },
}))
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => ({ target: null, host: null }),
}))

// Every write goes through a scope captured before the path's first await.
// `mockScopeActive` flips to model an account or Host switch during that await.
let mockScopeActive = true
let mockScopeSerial = 0
const enqueueMock = jest.fn(async (..._a: unknown[]) => ({}))
const enqueueOnceMock = jest.fn(async (..._a: unknown[]) => ({ alreadyQueued: false }))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  captureOutboundQueueScope: () => {
    const serial = ++mockScopeSerial
    return {
      serial,
      assertActive: () => {
        if (!mockScopeActive) throw new Error("outbound_queue_scope_changed")
      },
    }
  },
  enqueueInScope: async (scope: { assertActive(): void }, input: unknown) => {
    scope.assertActive()
    return enqueueMock(input)
  },
  enqueueOnceInScope: async (scope: { assertActive(): void }, input: unknown) => {
    scope.assertActive()
    return enqueueOnceMock(input)
  },
}))

const promptMock = jest.fn()
jest.mock("@/lib/capacitor/dialog", () => ({ prompt: (...a: unknown[]) => promptMock(...a) }))

const pickPhotoMock = jest.fn()
jest.mock("@/lib/capacitor/camera", () => ({ pickPhoto: (...a: unknown[]) => pickPhotoMock(...a) }))

let mockNoLeak = true
jest.mock("@cognia/redact", () => ({ hasNoLeakingPii: () => mockNoLeak }))


jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))
import { toast } from "sonner"

// Stub the redact sheet so we can assert it opened with the pending text.
let redactConfirm: ((chosen: string) => Promise<void>) | undefined
jest.mock("@/components/mobile/discover/redact-review-sheet", () => ({
  RedactReviewSheet: ({
    open,
    text,
    onConfirm,
  }: {
    open: boolean
    text: string
    onConfirm: (chosen: string) => Promise<void>
  }) => {
    redactConfirm = onConfirm
    return open ? <div data-testid="stub-redact-sheet" data-text={text} /> : null
  },
}))

// Stub LongPress → expose its onLongPress as a click.
jest.mock("@/components/interactions/long-press", () => ({
  LongPress: ({ children, onLongPress }: { children: React.ReactNode; onLongPress: () => void }) => (
    <div data-testid="stub-longpress" onClick={onLongPress}>
      {children}
    </div>
  ),
}))

beforeEach(() => {
  mockSources = []
  mockNoLeak = true
  mockScopeActive = true
  enqueueMock.mockClear()
  enqueueOnceMock.mockClear()
  jest.mocked(toast.success).mockClear()
  jest.mocked(toast.error).mockClear()
  promptMock.mockReset()
  pickPhotoMock.mockReset()
  transportCallMock.mockClear()
  recoveryMock.mockClear()
})

describe("<TwinSourcesPanel />", () => {
  it("enqueues clean pasted text directly (no redact sheet)", async () => {
    promptMock.mockResolvedValue({ kind: "submitted", value: "hello world" })
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-paste"))
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({ command: "twin_source_create" })
      )
    )
    expect(screen.queryByTestId("stub-redact-sheet")).not.toBeInTheDocument()
  })

  it("routes pasted PII text through the redact-review sheet instead of enqueueing", async () => {
    mockNoLeak = false
    promptMock.mockResolvedValue({ kind: "submitted", value: "ssn 123-45-6789" })
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-paste"))
    await waitFor(() => expect(screen.getByTestId("stub-redact-sheet")).toBeInTheDocument())
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it("enqueues a captured image (camera path)", async () => {
    pickPhotoMock.mockResolvedValue({ kind: "captured", base64: "BBBB", format: "png" })
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-camera"))
    expect(pickPhotoMock).toHaveBeenCalledWith({
      source: "camera",
      resultType: "base64",
      recoveryTarget: { kind: "twin", id: "twin-1" },
    })
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "twin_source_create",
          payload: expect.objectContaining({ format: "image", base64: "BBBB" }),
        })
      )
    )
  })

  it("delivers a restored photo through the existing Twin queue, keyed on its receipt", async () => {
    render(<TwinSourcesPanel twinId="restored-twin" />)
    const [target, deliver] = recoveryMock.mock.calls.at(-1)!
    expect(target).toEqual({ kind: "twin", id: "restored-twin" })
    await expect(
      deliver({ kind: "photo", photo: { base64: "AAAA", format: "jpeg" } }, () => true, "r-1")
    ).resolves.toBe(true)
    expect(enqueueOnceMock).toHaveBeenCalledWith({
      command: "twin_source_create",
      payload: { twinId: "restored-twin", kind: "document", format: "image", base64: "AAAA", mime: "image/jpeg" },
      label: "pickCamera",
      id: "camera-recovery:r-1",
      idempotencyKey: "camera-recovery:r-1",
    })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it("replays an interrupted recovery under the same queue key instead of a fresh one", async () => {
    render(<TwinSourcesPanel twinId="restored-twin" />)
    const deliver = recoveryMock.mock.calls.at(-1)![1]
    const photo = { kind: "photo" as const, photo: { base64: "AAAA", format: "jpeg" } }
    await deliver(photo, () => true, "r-7")
    enqueueOnceMock.mockResolvedValueOnce({ alreadyQueued: true })
    await expect(deliver(photo, () => true, "r-7")).resolves.toBe(true)
    const keys = enqueueOnceMock.mock.calls.map(
      ([input]) => (input as { idempotencyKey: string }).idempotencyKey
    )
    expect(keys).toEqual(["camera-recovery:r-7", "camera-recovery:r-7"])
  })

  it("settles a restored photo whose URI can no longer be read, saying so once", async () => {
    const originalFetch = global.fetch
    global.fetch = jest.fn(async () => ({ ok: false, status: 404 }) as Response)
    try {
      render(<TwinSourcesPanel twinId="old-twin" />)
      const deliver = recoveryMock.mock.calls.at(-1)![1]
      await expect(
        deliver({ kind: "photo", photo: { uri: "file:gone", format: "png" } }, () => true, "r-2")
      ).resolves.toBe(true)
      expect(toast.error).toHaveBeenCalledWith("photoUnreadable")
      expect(enqueueOnceMock).not.toHaveBeenCalled()
    } finally {
      global.fetch = originalFetch
    }
  })

  it.each([true, false])("queues restored URI bytes only while its destination is current (%s)", async (remainsCurrent) => {
    let finish!: (response: Response) => void
    const originalFetch = global.fetch
    global.fetch = jest.fn(() => new Promise<Response>((resolve) => { finish = resolve }))
    try {
      render(<TwinSourcesPanel twinId="old-twin" />)
      const deliver = recoveryMock.mock.calls.at(-1)![1]
      let current = true
      const result = deliver({ kind: "photo", photo: { uri: "file:photo", format: "png" } }, () => current, "r-3")
      current = remainsCurrent
      finish({ ok: true, blob: async () => new Blob(["image"]) } as Response)
      await expect(result).resolves.toBe(remainsCurrent)
      if (remainsCurrent) {
        expect(enqueueOnceMock).toHaveBeenCalledWith(expect.objectContaining({
          payload: expect.objectContaining({ twinId: "old-twin", base64: btoa("image") }),
        }))
      } else {
        expect(enqueueOnceMock).not.toHaveBeenCalled()
      }
    } finally {
      global.fetch = originalFetch
    }
  })

  it("drops a camera capture that returns after an account or Host switch", async () => {
    let finish!: (value: unknown) => void
    pickPhotoMock.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-a" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-camera"))
    mockScopeActive = false
    finish({ kind: "captured", base64: "BBBB", format: "png" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(enqueueOnceMock).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("drops a camera capture that returns after the panel unmounted", async () => {
    let finish!: (value: unknown) => void
    pickPhotoMock.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const user = userEvent.setup()
    const { unmount } = render(<TwinSourcesPanel twinId="twin-a" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-camera"))
    unmount()
    finish({ kind: "captured", base64: "BBBB", format: "png" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("drops pasted text, a rename and a file read that return after a switch", async () => {
    mockSources = [
      { id: "s3", title: "Old", status: "parsed", format: "pdf", bytes: 1024, createdAt: 1 },
    ]
    let answer!: (value: unknown) => void
    promptMock.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-a" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-paste"))
    mockScopeActive = false
    answer({ kind: "submitted", value: "hello" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    mockScopeActive = true
    await user.click(await screen.findByTestId("stub-longpress"))
    await user.click(await screen.findByTestId("twin-source-retitle"))
    mockScopeActive = false
    answer({ kind: "submitted", value: "New title" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    mockScopeActive = true
    let release!: (buffer: ArrayBuffer) => void
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    Object.defineProperty(file, "arrayBuffer", {
      value: () => new Promise<ArrayBuffer>((resolve) => { release = resolve }),
    })
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.upload(screen.getByTestId("twin-sources-file-input") as HTMLInputElement, file)
    mockScopeActive = false
    release(new TextEncoder().encode("hello").buffer)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("keeps a redact review pinned to the scope it was entered in", async () => {
    mockNoLeak = false
    promptMock.mockResolvedValue({ kind: "submitted", value: "ssn 123-45-6789" })
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    await user.click(screen.getByTestId("twin-sources-paste"))
    await waitFor(() => expect(screen.getByTestId("stub-redact-sheet")).toBeInTheDocument())
    expect(redactConfirm).toBeDefined()
    mockScopeActive = false
    await redactConfirm!("ssn [redacted]")
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it("enqueues a picked file as base64", async () => {
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(screen.getByTestId("twin-sources-add"))
    const input = screen.getByTestId("twin-sources-file-input") as HTMLInputElement
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    // jsdom's File lacks arrayBuffer(); provide it for the base64 encode path.
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode("hello").buffer,
    })
    await user.upload(input, file)
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "twin_source_create",
          payload: expect.objectContaining({ filename: "notes.txt" }),
        })
      )
    )
  })

  it("renders the empty state when there are no sources", async () => {
    mockSources = []
    render(<TwinSourcesPanel twinId="twin-1" />)
    expect(await screen.findByText("empty")).toBeInTheDocument()
  })

  it("lists the sources the host reports rather than a local mirror", async () => {
    mockSources = [
      { id: "s9", title: "Handbook", status: "parsed", format: "pdf", bytes: 10, createdAt: 1 },
    ]
    render(<TwinSourcesPanel twinId="twin-7" />)
    expect(await screen.findByText("Handbook")).toBeInTheDocument()
    expect(transportCallMock).toHaveBeenCalledWith("twin_source_list", { twinId: "twin-7" })
  })

  it("long-pressing a source can retitle it", async () => {
    mockSources = [
      { id: "s2", title: "Old", status: "parsed", format: "pdf", bytes: 1024, createdAt: 1 },
    ]
    promptMock.mockResolvedValue({ kind: "submitted", value: "New title" })
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(await screen.findByTestId("stub-longpress"))
    await user.click(await screen.findByTestId("twin-source-retitle"))
    // Queued for the host, not written into the local mirror. The old path
    // called `updateTwinSource` directly, so a rename on a paired phone was
    // gone again the next time the list refreshed.
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "twin_source_update",
          payload: { id: "s2", patch: { title: "New title" } },
        })
      )
    )
  })

  it("long-pressing a source opens the editor and deletes it", async () => {
    mockSources = [
      { id: "s1", title: "Resume", status: "parsed", format: "pdf", bytes: 2048, createdAt: 1 },
    ]
    const user = userEvent.setup()
    render(<TwinSourcesPanel twinId="twin-1" />)
    await user.click(await screen.findByTestId("stub-longpress"))
    expect(await screen.findByTestId("twin-source-edit-sheet")).toBeInTheDocument()
    await user.click(screen.getByTestId("twin-source-delete"))
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({ command: "twin_source_delete", payload: { id: "s1" } })
      )
    )
  })
})
