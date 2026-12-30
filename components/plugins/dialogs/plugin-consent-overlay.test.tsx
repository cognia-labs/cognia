import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import { PluginConsentOverlay } from "./plugin-consent-overlay"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import {
  PLUGIN_CONSENT_REQUEST_EVENT,
  getPluginConsentBroker,
  resetPluginConsentBroker,
  type PluginConsentRequestEvent,
} from "@/lib/plugin/security/consent-broker"

function renderOverlay() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PluginConsentOverlay />
    </NextIntlClientProvider>
  )
}

function fireRequestEvent(detail: PluginConsentRequestEvent) {
  act(() => {
    window.dispatchEvent(new CustomEvent(PLUGIN_CONSENT_REQUEST_EVENT, { detail }))
  })
}

// Silence the jest.setup global consent auto-responder so THIS overlay is the
// sole responder to `plugin:consent-request` events (otherwise both race to
// resolve the same broker request and the overlay assertions become flaky).
const consentFlags = globalThis as { __PLUGIN_CONSENT_AUTO?: "allow" | "deny" | "off" }

beforeEach(() => {
  consentFlags.__PLUGIN_CONSENT_AUTO = "off"
  resetPluginConsentBroker()
})

afterEach(() => {
  resetPluginConsentBroker()
  consentFlags.__PLUGIN_CONSENT_AUTO = "allow"
})

describe("PluginConsentOverlay", () => {
  it("renders nothing when there are no pending prompts", () => {
    const { container } = renderOverlay()
    expect(container.firstChild).toBeNull()
  })

  it("surfaces a freshly fired consent-request event", () => {
    renderOverlay()
    fireRequestEvent({
      requestId: "req-1",
      pluginId: "p1",
      permission: "shell:execute",
      reason: "spawn dev server",
      timeoutMs: 30_000,
    })
    expect(screen.getByText("p1")).toBeInTheDocument()
    expect(screen.getByText("shell:execute")).toBeInTheDocument()
    expect(screen.getByText("spawn dev server")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Allow once/i })).toBeInTheDocument()
  })

  it("falls back to default reason text when reason is empty", () => {
    renderOverlay()
    fireRequestEvent({
      requestId: "req-2",
      pluginId: "p1",
      permission: "filesystem:write",
      timeoutMs: 30_000,
    })
    expect(screen.getByText(/No reason supplied/i)).toBeInTheDocument()
  })

  it("keeps a change preview local to the pending prompt", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const event = jest.fn()
    window.addEventListener(PLUGIN_CONSENT_REQUEST_EVENT, event, { once: true })
    const promise = broker.request(
      { pluginId: "p1", permission: "agent-config:write", reason: "move from A to B" },
      { preview: "-1 original\n+1 updated" }
    )
    const detail = event.mock.calls[0][0].detail
    expect(JSON.stringify(detail)).not.toContain("original")
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("-1 original +1 updated")
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(promise).resolves.toBe(true)
    expect(broker.getPreview(detail.requestId)).toBeUndefined()
  })

  it("displays the actual number of evaluations and only offers one-time approval", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = broker.request(
      { pluginId: "p1", permission: "tests:run" },
      {
        preview: {
          kind: "evaluation",
          datasetId: "ds",
          target: "m",
          caseCount: 3,
          k: 10,
          scorerIds: ["exact-match"],
        },
      }
    )
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("3 × 10 = 30")
    expect(dialog).toHaveTextContent("exact-match")
    expect(screen.queryByRole("button", { name: /always allow/i })).toBeNull()
    await user.click(screen.getByRole("button", { name: /allow once/i }))
    await expect(promise).resolves.toBe(true)
    expect(broker.hasSessionGrant("p1", "tests:run")).toBe(false)
  })

  it("Allow once dismisses the prompt and resolves the broker as true", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = broker.request({
      pluginId: "p1",
      permission: "shell:execute",
      reason: "test",
    })
    // The broker's default emit dispatches the CustomEvent; wait for state.
    await screen.findByRole("button", { name: /Allow once/i })
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(promise).resolves.toBe(true)
    expect(screen.queryByRole("button", { name: /Allow once/i })).not.toBeInTheDocument()
    expect(broker.hasSessionGrant("p1", "shell:execute")).toBe(false)
  })

  it("Always allow this session resolves true and persists a session grant", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = broker.request({
      pluginId: "p1",
      permission: "filesystem:write",
    })
    await screen.findByRole("button", { name: /Always allow this session/i })
    await user.click(screen.getByRole("button", { name: /Always allow this session/i }))
    await expect(promise).resolves.toBe(true)
    expect(broker.hasSessionGrant("p1", "filesystem:write")).toBe(true)
  })

  it("Reject resolves false without persisting", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = broker.request({
      pluginId: "p1",
      permission: "filesystem:write",
    })
    await screen.findByRole("button", { name: /^Reject$/i })
    await user.click(screen.getByRole("button", { name: /^Reject$/i }))
    await expect(promise).resolves.toBe(false)
    expect(broker.hasSessionGrant("p1", "filesystem:write")).toBe(false)
  })

  it("close (X) button rejects the prompt", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = broker.request({
      pluginId: "p1",
      permission: "shell:execute",
    })
    await screen.findByRole("button", { name: /Close/i })
    await user.click(screen.getByRole("button", { name: /Close/i }))
    await expect(promise).resolves.toBe(false)
  })

  it("shows a 'more pending' badge when multiple prompts are queued", () => {
    renderOverlay()
    fireRequestEvent({
      requestId: "req-a",
      pluginId: "p1",
      permission: "shell:execute",
      timeoutMs: 30_000,
    })
    fireRequestEvent({
      requestId: "req-b",
      pluginId: "p2",
      permission: "filesystem:write",
      timeoutMs: 30_000,
    })
    expect(screen.getByText(/1 more pending/i)).toBeInTheDocument()
  })

  it("answers one request with a double-click, not the one behind it too", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const first = broker.request({ pluginId: "p1", permission: "shell:execute" })
    const secondAnswer = jest.fn()
    void broker.request({ pluginId: "p2", permission: "filesystem:write" }).then(secondAnswer)

    await user.dblClick(await screen.findByRole("button", { name: /Allow once/i }))
    await expect(first).resolves.toBe(true)
    // The second click landed on the prompt that took the first one's place.
    expect(screen.getByText("p2")).toBeInTheDocument()
    for (const name of [/Allow once/i, /Always allow this session/i, /^Reject$/i, /Close/i])
      expect(screen.getByRole("button", { name })).toBeDisabled()
    expect(secondAnswer).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: /Review this request/i }))
    await user.click(screen.getByRole("button", { name: /^Reject$/i }))
    await waitFor(() => expect(secondAnswer).toHaveBeenCalledWith(false))
  })

  it("deduplicates duplicate events with the same requestId", () => {
    renderOverlay()
    const ev: PluginConsentRequestEvent = {
      requestId: "req-dup",
      pluginId: "p1",
      permission: "shell:execute",
      timeoutMs: 30_000,
    }
    fireRequestEvent(ev)
    fireRequestEvent(ev)
    // Only one prompt should be visible; no "more pending" suffix.
    expect(screen.queryByText(/more pending/i)).not.toBeInTheDocument()
  })
})

describe("PluginConsentOverlay — remember this binary", () => {
  const BINARY = { path: "/plugins/acme/bin/tool", relPath: "bin/tool" }

  function requestBinary(broker = getPluginConsentBroker()) {
    return broker.requestBinary({
      pluginId: "acme",
      permission: "cli:execute",
      reason: "no recorded approval",
      binary: BINARY,
    })
  }

  it("offers the checkbox only for binary prompts", () => {
    renderOverlay()
    fireRequestEvent({
      requestId: "req-plain",
      pluginId: "p1",
      permission: "filesystem:write",
      timeoutMs: 30_000,
    })
    // A non-binary permission has no bytes to pin an approval to.
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
  })

  it("shows the binary path and a default-OFF checkbox", async () => {
    renderOverlay()
    void requestBinary()
    await screen.findByRole("button", { name: /Allow once/i })
    expect(screen.getByText("bin/tool")).toBeInTheDocument()
    // Default-OFF is the whole safety property: the durable grant must be an
    // act, not the consequence of not noticing a pre-ticked box.
    expect(screen.getByRole("checkbox", { name: /Remember this binary/i })).not.toBeChecked()
  })

  it("states honestly that the approval is pinned to the file's hash", async () => {
    renderOverlay()
    void requestBinary()
    await screen.findByRole("button", { name: /Allow once/i })
    // The copy must not read as "trust this publisher forever" — it has to say
    // what is actually remembered, and that changed bytes re-prompt.
    expect(screen.getByText(/pinned to the file's SHA-256/i)).toBeInTheDocument()
    expect(screen.getByText(/asks you again/i)).toBeInTheDocument()
  })

  it("unchecked Allow once resolves remember:false", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const promise = requestBinary()
    await screen.findByRole("button", { name: /Allow once/i })
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(promise).resolves.toEqual({ granted: true, remember: false })
  })

  it("unchecked Always allow this session stays session-scoped", async () => {
    // Session grant + remember:false — the ledger writer sees nothing durable.
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const promise = requestBinary(broker)
    await screen.findByRole("button", { name: /Always allow this session/i })
    await user.click(screen.getByRole("button", { name: /Always allow this session/i }))
    await expect(promise).resolves.toEqual({ granted: true, remember: false })
    expect(broker.hasSessionGrant("acme", "cli:execute")).toBe(true)
  })

  it("checked Allow once resolves remember:true", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const promise = requestBinary()
    await screen.findByRole("checkbox", { name: /Remember this binary/i })
    // Radix checkbox: fireEvent.click does not toggle it (jest-gotchas #4).
    await user.click(screen.getByRole("checkbox", { name: /Remember this binary/i }))
    expect(screen.getByRole("checkbox", { name: /Remember this binary/i })).toBeChecked()
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(promise).resolves.toEqual({ granted: true, remember: true })
  })

  it("checking then rejecting still resolves as denied and not remembered", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const promise = requestBinary()
    await screen.findByRole("checkbox", { name: /Remember this binary/i })
    await user.click(screen.getByRole("checkbox", { name: /Remember this binary/i }))
    await user.click(screen.getByRole("button", { name: /^Reject$/i }))
    await expect(promise).resolves.toEqual({ granted: false, remember: false })
  })

  it("does not leak a ticked checkbox into the next queued prompt", async () => {
    // The state is keyed by requestId precisely so a tick on prompt A cannot
    // silently persist prompt B's binary.
    const user = userEvent.setup()
    renderOverlay()
    const broker = getPluginConsentBroker()
    const first = broker.requestBinary({
      pluginId: "acme",
      permission: "cli:execute",
      binary: BINARY,
    })
    const second = broker.requestBinary({
      pluginId: "other",
      permission: "cli:execute",
      binary: { path: "/plugins/other/bin/x", relPath: "bin/x" },
    })
    await screen.findByRole("checkbox", { name: /Remember this binary/i })
    await user.click(screen.getByRole("checkbox", { name: /Remember this binary/i }))
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(first).resolves.toEqual({ granted: true, remember: true })

    // Second prompt is now current — its box must be fresh.
    await screen.findByText("bin/x")
    expect(screen.getByRole("checkbox", { name: /Remember this binary/i })).not.toBeChecked()
    await user.click(screen.getByRole("button", { name: /Review this request/i }))
    await user.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(second).resolves.toEqual({ granted: true, remember: false })
  })
})

describe("PluginConsentOverlay for an issue write", () => {
  const ask = () => {
    let answer!: Promise<boolean>
    act(() => {
      answer = getPluginConsentBroker().request(
        { pluginId: "p1", permission: "issue:write" },
        {
          timeoutMs: 120_000,
          preview: {
            kind: "issue-write",
            action: "create",
            target: "Apollo (APL)",
            fields: [
              { field: "title", value: "Crash on start" },
              { field: "description", value: "First\nSecond" },
            ],
          },
        }
      )
    })
    return answer
  }

  it("shows the write itself and offers no answer beyond it", async () => {
    renderOverlay()
    const answer = ask()
    expect(
      screen.getByRole("alertdialog", { name: "p1 wants to create an issue" })
    ).toBeInTheDocument()
    expect(screen.getByText("Apollo (APL)")).toBeInTheDocument()
    expect(screen.getByText("Crash on start")).toBeInTheDocument()
    expect(screen.queryByText(/No reason supplied/i)).not.toBeInTheDocument()
    expect(screen.queryByText("Permission")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /this session/i })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: /Allow once/i }))
    await expect(answer).resolves.toBe(true)
    expect(screen.queryByTestId("plugin-consent-card")).not.toBeInTheDocument()
  })

  it("counts down from the time the question arrives, not from when the app opened", async () => {
    renderOverlay()
    const later = Date.now() + 3_600_000
    const clock = jest.spyOn(Date, "now").mockReturnValue(later)
    const answer = ask()
    clock.mockRestore()
    expect(screen.getByTestId("plugin-consent-card")).toHaveTextContent("120s")
    act(() => getPluginConsentBroker().rejectAllPending())
    await expect(answer).resolves.toBe(false)
  })

  it("goes away when the question is settled somewhere else", async () => {
    renderOverlay()
    const answer = ask()
    act(() => getPluginConsentBroker().rejectAllPending())
    await expect(answer).resolves.toBe(false)
    await waitFor(() =>
      expect(screen.queryByTestId("plugin-consent-card")).not.toBeInTheDocument()
    )
  })
})

describe("PluginConsentOverlay identity, a11y and placement", () => {
  beforeEach(() => {
    consentFlags.__PLUGIN_CONSENT_AUTO = "off"
    resetPluginConsentBroker()
    usePluginStore.setState({
      plugins: { "com.acme.tools": { manifest: { name: "Acme Tools" } } } as never,
    })
  })

  afterEach(() => {
    usePluginStore.setState({ plugins: {} } as never)
  })

  const request = {
    requestId: "req-named",
    pluginId: "com.acme.tools",
    permission: "clipboard:read" as const,
    reason: "paste a snippet",
    timeoutMs: 30_000,
  }

  it("names the plugin and explains the permission instead of printing raw ids", () => {
    renderOverlay()
    fireRequestEvent(request)
    expect(screen.getByText("Acme Tools is asking to use a permission")).toBeInTheDocument()
    // The id stays visible as secondary detail.
    expect(screen.getByText("com.acme.tools")).toBeInTheDocument()
    expect(screen.getByText("Read from the clipboard")).toBeInTheDocument()
  })

  it("is an alertdialog that takes focus and announces the request", () => {
    renderOverlay()
    fireRequestEvent(request)
    const card = screen.getByRole("alertdialog", {
      name: "Acme Tools is asking to use a permission",
    })
    expect(card).toHaveFocus()
    expect(screen.getByRole("status")).toHaveTextContent(
      "Acme Tools is asking for permission: Read from the clipboard"
    )
  })

  it("sits above the phone's tab bar full-width and bottom-right from sm up", () => {
    renderOverlay()
    fireRequestEvent(request)
    const wrapper = screen.getByTestId("plugin-consent-card").parentElement as HTMLElement
    expect(wrapper).toHaveClass(
      "inset-x-3",
      "bottom-[calc(env(safe-area-inset-bottom)+4.5rem)]",
      "sm:inset-x-auto",
      "sm:right-6",
      "sm:bottom-6"
    )
    expect(screen.getByRole("button", { name: /Close/i })).toHaveClass("pointer-coarse:size-9")
  })
})
