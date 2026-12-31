/** @jest-environment jsdom */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { ConsentOverlay } from "./consent-overlay"
import { __resetConsentRouting } from "@/lib/automation/consent-routing"
import { isTauri } from "@/lib/tauri"
import { desktop } from "@/lib/automation/client"
// Use the real event shape rather than a local copy — a hand-maintained
// duplicate silently stops catching drift the moment the wire type grows a
// field (as it did when the grant key gained `sessionKey`). `import type` is
// erased, so it survives the module mock below.
import type { ConsentRequestEvent } from "@/lib/automation/client"

// The overlay reaches the prompt stream through `useAutomationConsent`, which
// subscribes over `transport`. Stubbing the transport (rather than the hook)
// keeps the real queue, countdown and respond path under test.
jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
  transport: { subscribe: (...args: unknown[]) => mockSubscribe(...args) },
}))

const mockedIsTauri = isTauri as jest.MockedFunction<typeof isTauri>

const mockSubscribe = jest.fn()

jest.mock("@/lib/automation/client", () => ({
  desktop: {
    consentRespond: jest.fn().mockResolvedValue(undefined),
    consentPending: jest.fn().mockResolvedValue([]),
  },
}))

const mockedConsentRespond = (desktop as unknown as { consentRespond: jest.Mock }).consentRespond
const mockedConsentPending = (desktop as unknown as { consentPending: jest.Mock }).consentPending

beforeEach(() => {
  jest.clearAllMocks()
  __resetConsentRouting()
  mockedConsentRespond.mockResolvedValue(undefined)
  mockedConsentPending.mockResolvedValue([])
})

function setupListener() {
  const handlers = new Map<string, (payload: unknown) => void>()
  mockSubscribe.mockImplementation((event: string, handler: (payload: unknown) => void) => {
    handlers.set(event, handler)
    return jest.fn()
  })
  const emit = (event: string, payload: unknown) => {
    const handler = handlers.get(event)
    if (!handler) throw new Error(`no listener for ${event}`)
    act(() => handler(payload))
  }
  return {
    fire: (payload: ConsentRequestEvent) => emit("automation:consent-request", payload),
    settle: (id: string) => emit("automation:consent-settled", { id, outcome: "answered" }),
  }
}

function request(over: Partial<ConsentRequestEvent> & { id: string }): ConsentRequestEvent {
  return {
    command: "perform_action",
    surface: "computerUse",
    pluginId: null,
    processName: null,
    windowTitle: null,
    timeoutMs: 30_000,
    ...over,
  }
}

const allowOnce = () => screen.getByRole("button", { name: "Allow once" })
const answeredIds = () =>
  mockedConsentRespond.mock.calls.map(([args]) => (args as { id: string }).id)

/** Two requests are waiting. The overlay shows the first. */
function mountWithTwo() {
  mockedIsTauri.mockReturnValue(true)
  const listener = setupListener()
  render(<ConsentOverlay />)
  listener.fire(request({ id: "first", windowTitle: "First window" }))
  listener.fire(request({ id: "second", windowTitle: "Second window" }))
  return listener
}

describe("ConsentOverlay", () => {
  /**
   * The Tauri unlisten race (a throwing unlisten, a listen that resolves after
   * unmount) used to be handled by this file's own listener plumbing and pinned
   * by two cases here. That plumbing is now `TauriTransport.subscribe`, and
   * `lib/tauri/transport-tauri.test.ts` covers both races there. Re-asserting
   * them through the overlay would only re-test the stub above.
   */

  it("renders nothing on web mode", () => {
    mockedIsTauri.mockReturnValue(false)
    const { container } = render(<ConsentOverlay />)
    expect(container.firstChild).toBeNull()
    expect(mockSubscribe).not.toHaveBeenCalled()
  })

  it("renders the prompt + i18n-wired action buttons on desktop", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-1",
      command: "screenshot",
      surface: "computerUse",
      pluginId: "cognia-computer-use",
      processName: "notepad.exe",
      windowTitle: "Untitled - Notepad",
      timeoutMs: 30000,
    })

    expect(screen.getByText("Automation requests your consent")).toBeInTheDocument()
    expect(screen.getByText("Take screenshot")).toBeInTheDocument()
    expect(screen.getByText("Computer Use")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument()
    expect(screen.getByText("Stop asking about notepad.exe for:")).toBeInTheDocument()
    for (const minutes of [15, 30, 60]) {
      expect(screen.getByRole("button", { name: `${minutes} min` })).toBeInTheDocument()
    }
  })

  it("renders the command detail block for a shell-class action", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-bash",
      command: "bash",
      surface: "computerUse",
      pluginId: "cognia-computer-use",
      processName: null,
      windowTitle: null,
      commandDetail: "rm -rf /tmp/x && echo done",
      timeoutMs: 30000,
    })

    expect(screen.getByText("Command:")).toBeInTheDocument()
    expect(screen.getByText("rm -rf /tmp/x && echo done")).toBeInTheDocument()
  })

  it("omits the command detail block when absent", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-click2",
      command: "click",
      surface: "computerUse",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 30000,
    })

    expect(screen.queryByText("Command:")).not.toBeInTheDocument()
  })

  it("uses raw command name when the verb has no translation entry", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-unknown",
      command: "experimental_unknown_verb",
      surface: "plugin",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 30000,
    })

    expect(screen.getByText("experimental_unknown_verb")).toBeInTheDocument()
  })

  it("Allow once invokes consentRespond with persist=false", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-allow",
      command: "click",
      surface: "computerUse",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 30000,
    })

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    await waitFor(() =>
      expect(mockedConsentRespond).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-allow", allow: true, persist: false })
      )
    )
  })

  it("a timed grant sends the prompt back so the broker can register it", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-session",
      command: "click",
      surface: "computerUse",
      pluginId: "cognia-computer-use",
      processName: "notepad.exe",
      windowTitle: "Notepad",
      sessionKey: "session-a",
      timeoutMs: 90000,
    })

    fireEvent.click(screen.getByRole("button", { name: "30 min" }))
    await waitFor(() =>
      expect(mockedConsentRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "evt-session",
          allow: true,
          persist: true,
          grantDurationMs: 30 * 60_000,
          prompt: expect.objectContaining({
            command: "click",
            surface: "computerUse",
            pluginId: "cognia-computer-use",
            // Part of the host's grant key — dropping it would register the
            // grant under an empty session tag and it would never match.
            sessionKey: "session-a",
          }),
        })
      )
    )
  })

  it("each duration button asks for its own window", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-15",
      command: "click",
      surface: "computerUse",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 90000,
    })

    fireEvent.click(screen.getByRole("button", { name: "15 min" }))
    await waitFor(() =>
      expect(mockedConsentRespond).toHaveBeenCalledWith(
        expect.objectContaining({ grantDurationMs: 15 * 60_000 })
      )
    )
  })

  it("Allow once carries no grant duration", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-once-nogrant",
      command: "click",
      surface: "computerUse",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 90000,
    })

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    await waitFor(() =>
      expect(mockedConsentRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          persist: false,
          grantDurationMs: undefined,
          prompt: undefined,
        })
      )
    )
  })

  describe("a prompt that takes the place of another", () => {
    it("is not answered by the second click of a double-click", async () => {
      mountWithTwo()
      const user = userEvent.setup()
      await user.dblClick(allowOnce())
      await waitFor(() => expect(screen.getByText("Second window")).toBeInTheDocument())
      expect(allowOnce()).toBeDisabled()
      expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled()
      expect(screen.getByRole("button", { name: "Close" })).toBeDisabled()
      expect(screen.getByRole("button", { name: "15 min" })).toBeDisabled()
      await user.click(allowOnce())
      expect(answeredIds()).toEqual(["first"])

      await user.click(screen.getByTestId("consent-review"))
      await user.click(allowOnce())
      await waitFor(() => expect(answeredIds()).toEqual(["first", "second"]))
    })

    it("is not answered by a key that is still down or pressed twice", async () => {
      mountWithTwo()
      const user = userEvent.setup()
      act(() => allowOnce().focus())
      await user.keyboard("{Enter}")
      await waitFor(() => expect(screen.getByText("Second window")).toBeInTheDocument())
      expect(screen.getByTestId("consent-card")).toHaveFocus()
      await user.keyboard("{Enter}{Enter} ")
      expect(answeredIds()).toEqual(["first"])

      // One Tab reaches the way on, which leaves the focus on no decision.
      await user.tab()
      expect(screen.getByTestId("consent-review")).toHaveFocus()
      await user.keyboard("{Enter}{Enter}")
      expect(answeredIds()).toEqual(["first"])
      expect(allowOnce()).toBeEnabled()
    })

    it("is not answered by a click meant for one that another device answered", async () => {
      const { settle } = mountWithTwo()
      settle("first")
      expect(screen.getByText("Second window")).toBeInTheDocument()
      await userEvent.click(allowOnce())
      expect(mockedConsentRespond).not.toHaveBeenCalled()
    })
  })

  it("keeps the prompt until the host has the answer, and takes one answer", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    const receipt = Promise.withResolvers<void>()
    mockedConsentRespond.mockReturnValueOnce(receipt.promise)
    fire(request({ id: "slow" }))

    fireEvent.click(allowOnce())
    expect(await screen.findByText("Sending your answer…")).toBeInTheDocument()
    expect(allowOnce()).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Reject" }))
    expect(mockedConsentRespond).toHaveBeenCalledTimes(1)

    await act(async () => receipt.resolve())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("says when the answer did not arrive, and takes it again", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    fire(request({ id: "lost" }))
    mockedConsentRespond.mockRejectedValueOnce(new Error("connection closed"))
    mockedConsentPending.mockResolvedValue([request({ id: "lost" })])

    fireEvent.click(allowOnce())
    expect(await screen.findByTestId("consent-answer-failed")).toHaveTextContent(
      "connection closed"
    )
    fireEvent.click(allowOnce())
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(mockedConsentRespond).toHaveBeenCalledTimes(2)
  })

  it("offers no lasting permission for a call that is only approved once", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    fire(request({ id: "once", oneShot: true }))
    expect(screen.queryByText(/^Stop asking/)).not.toBeInTheDocument()
    expect(screen.queryByTestId("consent-allow-for-15")).not.toBeInTheDocument()
    expect(allowOnce()).toBeEnabled()
  })

  it("fits small windows: the details scroll, the decisions stay", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    fire(request({ id: "long", commandDetail: "x".repeat(4_000) }))
    expect(screen.getByRole("dialog")).toHaveClass("w-[calc(100vw-2rem)]", "max-w-sm")
    expect(screen.getByTestId("consent-card")).toHaveClass(
      "max-h-[calc(100dvh-2rem)]",
      "overflow-hidden"
    )
    expect(screen.getByTestId("consent-body")).toHaveClass("min-h-0", "overflow-y-auto")
    expect(screen.getByTestId("consent-decisions")).toHaveClass("shrink-0")
    expect(screen.getByTestId("consent-decisions")).toContainElement(allowOnce())
  })

  it("Reject sends allow=false", async () => {
    mockedIsTauri.mockReturnValue(true)
    const { fire } = setupListener()
    render(<ConsentOverlay />)
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalled())

    fire({
      id: "evt-reject",
      command: "click",
      surface: "computerUse",
      pluginId: null,
      processName: null,
      windowTitle: null,
      timeoutMs: 30000,
    })

    fireEvent.click(screen.getByRole("button", { name: "Reject" }))
    await waitFor(() =>
      expect(mockedConsentRespond).toHaveBeenCalledWith(
        expect.objectContaining({ id: "evt-reject", allow: false, persist: false })
      )
    )
  })
})

it("answers beside an open dialog without closing it", async () => {
  mockedIsTauri.mockReturnValue(true)
  const { fire } = setupListener()
  const onOpenChange = jest.fn()
  render(
    <>
      <ConsentOverlay />
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>A call</DialogTitle>
        </DialogContent>
      </Dialog>
    </>
  )
  fire(request({ id: "a" }))
  // The dialog hides the page from the accessibility tree, not from the mouse.
  const allow = screen.getByRole("button", { name: "Allow once", hidden: true })
  // Radix listens for a press outside from the next task on.
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve))))
  fireEvent.pointerDown(allow)
  fireEvent.click(allow)
  await waitFor(() => expect(answeredIds()).toEqual(["a"]))
  expect(onOpenChange).not.toHaveBeenCalled()

  fireEvent.pointerDown(document.body)
  fireEvent.click(document.body)
  expect(onOpenChange).toHaveBeenCalledWith(false)
})
