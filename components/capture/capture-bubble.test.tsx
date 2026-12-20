import { render, screen, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { CaptureBubble } from "./capture-bubble"
import { useCaptureStore } from "@/stores/capture/capture-store"
import { persistCapture } from "@/lib/capture/capture-manager"
import { toast } from "sonner"
import type { CaptureCandidate } from "@cognia/plugin-contract/types/capture/index"

jest.mock("@/lib/capture/capture-manager", () => ({ persistCapture: jest.fn() }))
jest.mock("@/lib/capture/enrich", () => ({ buildEnrichDeps: jest.fn(() => ({})) }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const mockPersist = persistCapture as jest.Mock

const candidate: CaptureCandidate = {
  kind: "url",
  text: "https://x.test",
  sourceUrl: "https://x.test",
  sourceApp: "Chrome",
  fingerprint: "fp",
}

beforeEach(() => {
  jest.clearAllMocks()
  act(() => useCaptureStore.getState().clear())
})

describe("CaptureBubble", () => {
  it("renders nothing when there is no pending capture", () => {
    const { container } = render(<CaptureBubble timeoutSec={99} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("shows the candidate preview and source app", () => {
    act(() => useCaptureStore.getState().request(candidate))
    render(<CaptureBubble timeoutSec={99} />)
    expect(screen.getByTestId("capture-bubble")).toBeInTheDocument()
    expect(screen.getByText("https://x.test")).toBeInTheDocument()
    expect(screen.getByText(/Chrome/)).toBeInTheDocument()
  })

  it("saves on confirm and clears", async () => {
    mockPersist.mockResolvedValue({ id: "c1" })
    act(() => useCaptureStore.getState().request(candidate))
    render(<CaptureBubble timeoutSec={99} />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(mockPersist).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalled()
    expect(useCaptureStore.getState().pending).toBeNull()
  })

  it("dismisses without saving", async () => {
    act(() => useCaptureStore.getState().request(candidate))
    render(<CaptureBubble timeoutSec={99} />)
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(useCaptureStore.getState().pending).toBeNull()
    expect(mockPersist).not.toHaveBeenCalled()
  })

  it("keeps the bubble open with retry affordance when saving fails and closes on retry success", async () => {
    mockPersist.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce({ id: "c2" })
    act(() => useCaptureStore.getState().request(candidate))
    render(<CaptureBubble timeoutSec={99} />)

    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())

    // Must not lose the pending capture on failure.
    expect(useCaptureStore.getState().pending).toEqual(candidate)
    expect(screen.getByTestId("capture-bubble")).toBeInTheDocument()
    const retryBtn = screen.getByRole("button", { name: "Retry" })
    expect(retryBtn).toBeInTheDocument()

    // Toast also carries an actionable Retry callback.
    const toastOpts = (toast.error as jest.Mock).mock.calls[0]?.[1]
    expect(toastOpts?.action?.label).toBe("Retry")

    await userEvent.click(retryBtn)
    await waitFor(() => expect(useCaptureStore.getState().pending).toBeNull())
    expect(toast.success).toHaveBeenCalled()
  })
})
