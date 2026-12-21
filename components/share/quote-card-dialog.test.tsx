import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { QuoteCardDialog } from "./quote-card-dialog"
import type { SharePayload } from "@/lib/share/types"

const mockHtml2canvas = jest.fn()
jest.mock("html2canvas-pro", () => ({
  __esModule: true,
  default: (...a: unknown[]) => mockHtml2canvas(...a),
}))

const mockSaveExport = jest.fn()
jest.mock("@/lib/files/save-export", () => ({
  saveExport: (...a: unknown[]) => mockSaveExport(...a),
}))

const mockBuildQuoteCardShare = jest.fn()
jest.mock("@/lib/share/chat-export", () => ({
  buildQuoteCardShare: (...a: unknown[]) => mockBuildQuoteCardShare(...a),
}))

let capturedBuildPayload: (() => SharePayload | Promise<SharePayload>) | null = null
let capturedSourceKey: string | undefined
jest.mock("@/components/share/share-link-dialog", () => ({
  ShareLinkDialog: ({
    buildPayload,
    sourceKey,
    trigger,
  }: {
    buildPayload: () => SharePayload | Promise<SharePayload>
    sourceKey?: string
    trigger?: React.ReactNode
  }) => {
    capturedBuildPayload = buildPayload
    capturedSourceKey = sourceKey
    return <div data-testid="share-link-dialog">{trigger}</div>
  },
}))

jest.mock("@cognia/logging", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}))

jest.mock("@/lib/export/html/wallpapers.generated", () => ({
  THEME_WALLPAPERS: { arknights: "data:image/webp;base64,FAKEWALL" },
}))

function fakeCanvas(blob: Blob | null = new Blob(["png"], { type: "image/png" })) {
  return { toBlob: (cb: (b: Blob | null) => void) => cb(blob) }
}

beforeEach(() => {
  jest.clearAllMocks()
  capturedBuildPayload = null
  capturedSourceKey = undefined
  mockSaveExport.mockResolvedValue({
    kind: "saved",
    platform: "web",
    location: "downloads",
    filename: "cognia-message-card-2026-01-10.png",
  })
})

function open(props = {}) {
  return render(
    <QuoteCardDialog
      role="assistant"
      authorName="Amiya"
      text="Hello world"
      model="opus"
      timestamp={new Date("2026-01-10T12:00:00Z")}
      sessionTitle="My chat"
      open
      onOpenChange={() => {}}
      {...props}
    />
  )
}

describe("QuoteCardDialog", () => {
  it("previews the quote card in a no-script sandbox", () => {
    open()
    const frame = screen.getByTestId("quote-card-preview") as HTMLIFrameElement
    expect(frame.getAttribute("sandbox")).toBe("")
    const doc = frame.getAttribute("srcdoc") ?? ""
    expect(doc).toContain('class="qcard"')
    expect(doc).toContain("Hello world")
    expect(doc).toContain("Amiya")
  })

  it("scrolls only the body, so the title, the close button and the actions stay on screen", () => {
    open()
    const dialog = screen.getByRole("dialog")
    const body = screen.getByTestId("quote-card-body")
    expect(dialog).not.toHaveClass("overflow-y-auto")
    expect(body).toHaveClass("overflow-y-auto")
    expect(body).toContainElement(screen.getByTestId("quote-card-preview"))
    const close = screen.getByRole("button", { name: "Close" })
    expect(body).not.toContainElement(close)
    expect(body).not.toContainElement(screen.getByTestId("quote-card-download"))
    expect(body).not.toContainElement(screen.getByRole("heading"))
  })

  it("renders the theme gallery", () => {
    open()
    expect(screen.getByTestId("theme-gallery")).toBeInTheDocument()
  })

  it("saves the PNG through the cross-platform export boundary and cleans up the host", async () => {
    const blob = new Blob(["png"], { type: "image/png" })
    mockHtml2canvas.mockResolvedValue(fakeCanvas(blob))
    open()
    fireEvent.click(screen.getByTestId("quote-card-download"))
    await waitFor(() =>
      expect(mockSaveExport).toHaveBeenCalledWith({
        filename: expect.stringMatching(/^cognia-message-card-\d{4}-\d{2}-\d{2}\.png$/),
        data: blob,
        mimeType: "image/png",
      })
    )
    expect(document.querySelector(".qcard")).toBeNull()
  })

  it("shows an error when rasterisation fails", async () => {
    mockHtml2canvas.mockRejectedValue(new Error("boom"))
    open()
    fireEvent.click(screen.getByTestId("quote-card-download"))
    await waitFor(() =>
      expect(screen.getByText("Failed to render the image. Try again.")).toBeInTheDocument()
    )
  })

  it("surfaces the error when toBlob yields null", async () => {
    mockHtml2canvas.mockResolvedValue(fakeCanvas(null))
    open()
    fireEvent.click(screen.getByTestId("quote-card-download"))
    await waitFor(() =>
      expect(screen.getByText("Failed to render the image. Try again.")).toBeInTheDocument()
    )
    expect(mockSaveExport).not.toHaveBeenCalled()
  })

  it("injects the wallpaper into the preview when enabled", async () => {
    open()
    fireEvent.click(screen.getByTestId("quote-card-wallpaper"))
    await waitFor(() => {
      const frame = screen.getByTestId("quote-card-preview") as HTMLIFrameElement
      expect(frame.getAttribute("srcdoc") ?? "").toContain("data:image/webp;base64,FAKEWALL")
    })
  })

  it("hands the share dialog a chat-quote payload", async () => {
    open()
    expect(capturedBuildPayload).not.toBeNull()
    const payload = await capturedBuildPayload!()
    expect(payload.kind).toBe("chat-quote")
    expect(payload.mime).toBe("text/html")
    expect(payload.data).toContain('class="qcard"')
    expect(payload.title).toBe("My chat")
  })

  it("falls back to the default card title when no session title is given", async () => {
    open({ sessionTitle: undefined })
    const payload = await capturedBuildPayload!()
    expect(payload.title).toBe("Cognia message card")
  })

  it("delegates to buildQuoteCardShare with sessionId and messageId when available (S02)", async () => {
    const built = {
      payload: {
        kind: "chat-quote" as const,
        mime: "text/html",
        data: "<html>authorized</html>",
        encoding: "utf8" as const,
        title: "My chat",
      },
      attachments: [],
    }
    mockBuildQuoteCardShare.mockResolvedValue(built)
    open({ sessionId: "sess-1", messageId: "msg-1" })
    expect(capturedSourceKey).toContain("sess-1")
    const result = await capturedBuildPayload!()
    expect(mockBuildQuoteCardShare).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        messageId: "msg-1",
        role: "assistant",
        text: "Hello world",
      })
    )
    expect(result).toBe(built)
  })

  it("produces distinct sourceKeys for equal-length but different quote texts", () => {
    open({ text: "Hello A" })
    const keyA = capturedSourceKey
    open({ text: "Hello B" })
    const keyB = capturedSourceKey
    expect(keyA).toBeDefined()
    expect(keyB).toBeDefined()
    expect(keyA).not.toBe(keyB)
  })
})
