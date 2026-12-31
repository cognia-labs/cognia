/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { MobileConsentSheet } from "./mobile-consent-sheet"
import type { AutomationConsentStream } from "@/hooks/automation/use-automation-consent"
import type { PendingConsent } from "@/lib/automation/consent-stream"
import type { ControlCapability } from "@/hooks/data/use-can-control"

let canControl: ControlCapability = true
jest.mock("@/hooks/data/use-can-control", () => ({
  useCanControl: () => canControl,
}))

const respondMock = jest.fn().mockResolvedValue(undefined)
let stream: AutomationConsentStream
jest.mock("@/hooks/automation/use-automation-consent", () => ({
  useAutomationConsent: () => stream,
}))

// Biometric guard — default impl runs the action and reports ok.
let guardImpl: (gate: unknown, action: () => Promise<unknown>) => Promise<unknown>
jest.mock("@/hooks/use-biometric-guard", () => ({
  useBiometricGuard:
    () => (gate: unknown, action: () => Promise<unknown>) =>
      guardImpl(gate, action),
}))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastErrorMock(...a) } }))

function prompt(overrides: Partial<PendingConsent> = {}): PendingConsent {
  return {
    id: "evt-1",
    command: "screenshot",
    surface: "computerUse",
    pluginId: "cognia-computer-use",
    processName: "notepad.exe",
    windowTitle: "Untitled - Notepad",
    timeoutMs: 30000,
    expiresAt: Date.now() + 30000,
    ...overrides,
  } as PendingConsent
}

function baseStream(queue: PendingConsent[]): AutomationConsentStream {
  return { queue, now: Date.now(), remoteHost: false, respond: respondMock }
}

beforeEach(() => {
  canControl = true
  respondMock.mockClear().mockResolvedValue(undefined)
  toastErrorMock.mockClear()
  guardImpl = async (_gate, action) => ({ kind: "ok", value: await action() })
  stream = baseStream([])
})

describe("<MobileConsentSheet />", () => {
  it("renders nothing when the device cannot control", () => {
    canControl = false
    stream = baseStream([prompt()])
    const { container } = render(<MobileConsentSheet />)
    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId("mobile-consent-sheet")).not.toBeInTheDocument()
  })

  it("renders nothing when the queue is empty", () => {
    stream = baseStream([])
    render(<MobileConsentSheet />)
    expect(screen.queryByTestId("mobile-consent-sheet")).not.toBeInTheDocument()
  })

  it("renders the prompt with translated command + surface when controllable", () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    expect(screen.getByTestId("mobile-consent-sheet")).toBeInTheDocument()
    expect(screen.getByText("Take screenshot")).toBeInTheDocument()
    expect(screen.getByText("Computer Use")).toBeInTheDocument()
    expect(screen.getByText("cognia-computer-use")).toBeInTheDocument()
  })

  it("uses the raw command name when the verb has no translation", () => {
    stream = baseStream([prompt({ command: "experimental_verb" })])
    render(<MobileConsentSheet />)
    expect(screen.getByText("experimental_verb")).toBeInTheDocument()
  })

  it("renders the screen thumbnail so the approver is not deciding blind", () => {
    stream = baseStream([
      prompt({
        thumbnail: { bytes: "aGVsbG8=", width: 640, height: 400, redacted: false },
      }),
    ])
    render(<MobileConsentSheet />)
    const img = screen.getByAltText("Screen at the moment of the request")
    expect(img).toHaveAttribute("src", "data:image/png;base64,aGVsbG8=")
    expect(screen.queryByText(/Screen hidden/)).not.toBeInTheDocument()
  })

  it("explains a blanked frame instead of showing a bare black rectangle", () => {
    stream = baseStream([
      prompt({
        thumbnail: { bytes: "aGVsbG8=", width: 640, height: 400, redacted: true },
      }),
    ])
    render(<MobileConsentSheet />)
    expect(screen.getByText(/credential prompt/)).toBeInTheDocument()
  })

  it("says so when capture produced nothing", () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    expect(screen.queryByTestId("consent-preview")).not.toBeInTheDocument()
    expect(screen.getByTestId("consent-preview-missing")).toBeInTheDocument()
    // …and the decision is still actionable.
    expect(screen.getByTestId("mobile-consent-allow")).toBeInTheDocument()
  })

  it("Allow once runs the biometric guard then responds with persist=false", async () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    fireEvent.click(screen.getByTestId("mobile-consent-allow"))
    await waitFor(() =>
      expect(respondMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-1" }),
        true,
        false,
        undefined
      )
    )
  })

  it("each duration button responds with persist=true and its own window", async () => {
    for (const minutes of [15, 30, 60]) {
      respondMock.mockClear()
      stream = baseStream([prompt()])
      const { unmount } = render(<MobileConsentSheet />)
      fireEvent.click(screen.getByTestId(`mobile-consent-allow-for-${minutes}`))
      await waitFor(() =>
        expect(respondMock).toHaveBeenCalledWith(
          expect.objectContaining({ id: "evt-1" }),
          true,
          true,
          minutes * 60_000
        )
      )
      unmount()
    }
  })

  it("Reject responds immediately without the biometric guard", async () => {
    const guardSpy = jest.fn()
    guardImpl = async (_gate, action) => {
      guardSpy()
      return { kind: "ok", value: await action() }
    }
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    fireEvent.click(screen.getByTestId("mobile-consent-reject"))
    await waitFor(() =>
      expect(respondMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-1" }),
        false,
        false
      )
    )
    expect(guardSpy).not.toHaveBeenCalled()
  })

  it("rejects the current prompt on Android hardware back (popstate)", async () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    fireEvent.popState(window)
    await waitFor(() =>
      expect(respondMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-1" }),
        false,
        false
      )
    )
  })

  it("focuses the sheet itself, so a key already on its way answers nothing", async () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    expect(screen.getByTestId("mobile-consent-sheet")).toHaveFocus()
    await userEvent.keyboard("{Enter} ")
    expect(respondMock).not.toHaveBeenCalled()
  })

  it("holds a request that follows another until it is looked at", async () => {
    stream = baseStream([prompt(), prompt({ id: "evt-2", windowTitle: "Second" })])
    const { rerender } = render(<MobileConsentSheet />)
    expect(screen.getByTestId("mobile-consent-allow")).toBeEnabled()
    stream = baseStream([prompt({ id: "evt-2", windowTitle: "Second" })])
    rerender(<MobileConsentSheet />)

    expect(screen.getByTestId("mobile-consent-allow")).toBeDisabled()
    expect(screen.getByTestId("mobile-consent-reject")).toBeDisabled()
    fireEvent.click(screen.getByTestId("consent-review"))
    fireEvent.click(screen.getByTestId("mobile-consent-reject"))
    await waitFor(() =>
      expect(respondMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-2" }),
        false,
        false
      )
    )
  })

  it("does not reject a held request with a dismissal meant for the one before", () => {
    stream = baseStream([prompt()])
    const { rerender } = render(<MobileConsentSheet />)
    stream = baseStream([prompt({ id: "evt-2" })])
    rerender(<MobileConsentSheet />)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    expect(respondMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("mobile-consent-allow")).toBeEnabled()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    expect(respondMock).toHaveBeenCalledWith(expect.objectContaining({ id: "evt-2" }), false, false)
  })

  it("opens one unlock prompt per answer", async () => {
    const unlock = Promise.withResolvers<void>()
    const guard = jest.fn()
    guardImpl = async (_gate, action) => {
      guard()
      await unlock.promise
      return { kind: "ok", value: await action() }
    }
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    fireEvent.click(screen.getByTestId("mobile-consent-allow"))
    expect(screen.getByTestId("mobile-consent-allow")).toBeDisabled()
    fireEvent.click(screen.getByTestId("mobile-consent-allow-for-15"))
    expect(guard).toHaveBeenCalledTimes(1)
    await act(async () => unlock.resolve())
    await waitFor(() => expect(screen.getByTestId("mobile-consent-allow")).toBeEnabled())
  })

  it("keeps a request whose answer did not arrive, with a way to answer again", () => {
    stream = baseStream([prompt({ answer: { state: "failed", error: "offline" } })])
    render(<MobileConsentSheet />)
    expect(screen.getByTestId("consent-answer-failed")).toHaveTextContent("offline")
    expect(screen.getByTestId("mobile-consent-allow")).toBeEnabled()
  })

  it("offers no lasting permission for a call that is only approved once", () => {
    stream = baseStream([prompt({ oneShot: true })])
    render(<MobileConsentSheet />)
    expect(screen.queryByTestId("mobile-consent-allow-for-15")).not.toBeInTheDocument()
    expect(screen.getByTestId("mobile-consent-allow")).toBeInTheDocument()
  })

  it("fits a phone on its side: the details scroll, the decisions stay", () => {
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    expect(screen.getByTestId("mobile-consent-sheet").className).toContain("max-h-[calc(100dvh")
    expect(screen.getByTestId("mobile-consent-body")).toHaveClass("min-h-0", "overflow-y-auto")
    expect(screen.getByTestId("mobile-consent-decisions")).toHaveClass("shrink-0")
  })

  it("surfaces a toast and does not respond when the guard blocks (non-cancel)", async () => {
    guardImpl = async () => ({ kind: "blocked", reason: "lockout" })
    stream = baseStream([prompt()])
    render(<MobileConsentSheet />)
    fireEvent.click(screen.getByTestId("mobile-consent-allow"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    // The reason reads as words, not the guard's `lockout` code.
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Approval not completed. Too many attempts. Unlock your phone, then try again."
    )
    expect(toastErrorMock.mock.calls[0][0]).not.toContain("lockout")
    expect(respondMock).not.toHaveBeenCalled()
  })
})
