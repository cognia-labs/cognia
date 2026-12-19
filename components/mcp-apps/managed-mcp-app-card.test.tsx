/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const loadMock = jest.fn()
const callMock = jest.fn()
const promoteMock = jest.fn()
const toolRisk: { value: "read" | "write" | "destructive" } = { value: "write" }
jest.mock("@/lib/mcp/apps-runtime", () => ({
  loadMcpAppForTool: (...args: unknown[]) => loadMock(...args),
  resolveMcpAppToolCredentialContext: async (sessionId: string) => ({
    sessionId,
    executionRunId: "",
  }),
  callMcpAppTool: (...args: unknown[]) => callMock(...args),
  promoteMcpAppDownload: (...args: unknown[]) => promoteMock(...args),
  getMcpAppToolRisk: () => toolRisk.value,
}))
jest.mock("@/lib/tauri/opener", () => ({ openExternal: jest.fn() }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
// Answers the frame's approval callbacks resolved with, in call order.
const answers: Array<boolean> = []
// How often the sandboxed frame mounted: a remount reloads the app.
const mockFrame = { mounts: 0, requested: [] as string[] }
jest.mock("./mcp-app-frame", () => ({
  McpAppFrame: function MockFrame(props: {
    quarantineDownload: (contents: unknown[]) => void
    authorizeToolCall: (request: { name: string }) => boolean | Promise<boolean>
    confirmOpenLink: (request: { url: string; hostname: string }) => boolean | Promise<boolean>
    confirmDownload: (request: { contents: unknown[] }) => boolean | Promise<boolean>
    displayMode?: string
    availableDisplayModes?: readonly string[]
    onRequestDisplayMode?: (mode: "inline" | "fullscreen") => string | Promise<string>
  }) {
    const { useEffect } = jest.requireActual<typeof import("react")>("react")
    useEffect(() => {
      mockFrame.mounts += 1
    }, [])
    return (
      <>
        <span data-testid="frame-modes" data-mode={props.displayMode}>
          {(props.availableDisplayModes ?? []).join(",")}
        </span>
        <button
          onClick={() =>
            void Promise.resolve(props.onRequestDisplayMode?.("fullscreen")).then((mode) =>
              mockFrame.requested.push(String(mode))
            )
          }
        >
          app-request-fullscreen
        </button>
        <button onClick={() => props.quarantineDownload([{ type: "resource" }])}>app-frame</button>
        <button
          onClick={() =>
            void Promise.resolve(props.authorizeToolCall({ name: "delete_node" })).then((value) =>
              answers.push(value)
            )
          }
        >
          call-tool
        </button>
        <button
          onClick={() =>
            void Promise.resolve(
              props.confirmOpenLink({ url: "https://figma.com/x", hostname: "figma.com" })
            ).then((value) => answers.push(value))
          }
        >
          open-link
        </button>
        <button
          onClick={() =>
            void Promise.resolve(props.confirmDownload({ contents: [] })).then((value) =>
              answers.push(value)
            )
          }
        >
          download
        </button>
      </>
    )
  },
}))

import { ManagedMcpAppCard } from "./managed-mcp-app-card"

const app = {
  server: { id: "server", name: "figma", toolRiskRules: [] },
  toolName: "edit",
  resourceUri: "ui://figma/editor",
  html: "<main>Editor</main>",
  csp: { connectDomains: ["https://api.figma.com"] },
  permissions: { clipboardWrite: {} },
  risk: "write",
}

const part = {
  type: "tool-mcp__figma__edit",
  toolCallId: "call",
  state: "output-available",
  input: { node: "1" },
  output: "ok",
} as never

beforeEach(() => {
  answers.length = 0
  mockFrame.mounts = 0
  mockFrame.requested.length = 0
  toolRisk.value = "write"
  loadMock.mockReset()
  callMock.mockReset()
  promoteMock.mockReset()
})

describe("ManagedMcpAppCard", () => {
  describe("fullscreen", () => {
    const loaded = { ...app, csp: undefined, permissions: undefined }
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>
    let shown: HTMLElement[]
    let hidden: HTMLElement[]

    describe("with the Popover API", () => {
      beforeEach(() => {
        shown = []
        hidden = []
        // jsdom has no Popover API; the WebViews the app ships in do.
        proto.showPopover = function (this: HTMLElement) {
          shown.push(this)
        }
        proto.hidePopover = function (this: HTMLElement) {
          hidden.push(this)
        }
      })
      afterEach(() => {
        delete proto.showPopover
        delete proto.hidePopover
      })

      it("lifts the card into the top layer in place, without reloading the app", async () => {
        loadMock.mockResolvedValue(loaded)
        const user = userEvent.setup()
        render(
          <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
        )
        const card = await screen.findByTestId("managed-mcp-app")
        expect(screen.getByTestId("frame-modes")).toHaveTextContent("inline,fullscreen")
        await user.click(screen.getByRole("button", { name: "enterFullscreen" }))
        expect(card).toHaveAttribute("popover", "manual")
        expect(card).toHaveAttribute("data-display-mode", "fullscreen")
        expect(shown).toEqual([card])
        // Same node, same frame: a portal would have remounted the iframe.
        expect(screen.getByTestId("managed-mcp-app")).toBe(card)
        await user.click(screen.getByRole("button", { name: "exitFullscreen" }))
        expect(card).not.toHaveAttribute("popover")
        expect(card).toHaveAttribute("data-display-mode", "inline")
        expect(mockFrame.mounts).toBe(1)
      })

      it("keeps approval dialogs above the card and lets Escape close them first", async () => {
        loadMock.mockResolvedValue(loaded)
        const user = userEvent.setup()
        render(
          <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
        )
        const card = await screen.findByTestId("managed-mcp-app")
        await user.click(screen.getByText("app-request-fullscreen"))
        await waitFor(() => expect(mockFrame.requested).toEqual(["fullscreen"]))
        expect(card).toHaveAttribute("data-display-mode", "fullscreen")
        await user.click(screen.getByText("call-tool"))
        const dialog = await screen.findByTestId("mcp-app-approve-tool")
        // Rendered inside the top-layer card, or it would sit beneath it.
        expect(card).toContainElement(dialog)
        await user.keyboard("{Escape}")
        await waitFor(() => expect(answers).toEqual([false]))
        expect(card).toHaveAttribute("data-display-mode", "fullscreen")
        await user.keyboard("{Escape}")
        expect(card).toHaveAttribute("data-display-mode", "inline")
        expect(mockFrame.mounts).toBe(1)
      })

      it("leaves the top layer when unmounted mid-fullscreen", async () => {
        loadMock.mockResolvedValue(loaded)
        const user = userEvent.setup()
        const { unmount } = render(
          <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
        )
        const card = await screen.findByTestId("managed-mcp-app")
        await user.click(screen.getByRole("button", { name: "enterFullscreen" }))
        jest.spyOn(card, "matches").mockReturnValue(true)
        unmount()
        expect(hidden).toEqual([card])
      })
    })

    it("offers only inline where the WebView has no top layer", async () => {
      loadMock.mockResolvedValue(loaded)
      const user = userEvent.setup()
      render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      const card = await screen.findByTestId("managed-mcp-app")
      expect(screen.queryByRole("button", { name: "enterFullscreen" })).toBeNull()
      expect(screen.getByTestId("frame-modes")).toHaveTextContent(/^inline$/)
      await user.click(screen.getByText("app-request-fullscreen"))
      await waitFor(() => expect(mockFrame.requested).toEqual(["inline"]))
      expect(card).toHaveAttribute("data-display-mode", "inline")
      expect(card).not.toHaveAttribute("popover")
    })
  })

  it("stays absent for ordinary MCP tools", async () => {
    loadMock.mockResolvedValue(undefined)
    const { container } = render(
      <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
    )
    await waitFor(() => expect(loadMock).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("requires every origin and device permission before mounting the sandbox", async () => {
    loadMock.mockResolvedValue(app)
    render(<ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />)
    expect(await screen.findByText("reviewTitle")).toBeInTheDocument()
    expect(screen.queryByText("app-frame")).toBeNull()
    fireEvent.click(screen.getByLabelText("connectDomains: https://api.figma.com"))
    expect(screen.queryByText("app-frame")).toBeNull()
    fireEvent.click(screen.getByLabelText("clipboardWrite"))
    expect(await screen.findByText("app-frame")).toBeInTheDocument()
  })

  it("keeps downloads quarantined until the user saves or discards them", async () => {
    loadMock.mockResolvedValue({ ...app, csp: undefined, permissions: undefined })
    promoteMock.mockResolvedValue(1)
    render(<ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />)
    fireEvent.click(await screen.findByText("app-frame"))
    expect(screen.getByText(/quarantinedDownload/)).toBeInTheDocument()
    fireEvent.click(screen.getByText("saveDownload"))
    await waitFor(() => expect(promoteMock).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(/quarantinedDownload/)).toBeNull())
  })

  describe("approvals", () => {
    const loaded = { ...app, csp: undefined, permissions: undefined }

    it("asks once for an ordinary tool call and passes the answer back", async () => {
      loadMock.mockResolvedValue(loaded)
      const user = userEvent.setup()
      render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      await user.click(await screen.findByText("call-tool"))
      const dialog = await screen.findByTestId("mcp-app-approve-tool")
      expect(dialog).toHaveTextContent('toolCall.title:{"tool":"delete_node"}')
      expect(dialog).toHaveTextContent('"server":"figma"')
      expect(dialog).toHaveTextContent('"risk":"risk.write"')
      await user.click(within(dialog).getByTestId("mcp-app-approve-tool-confirm"))
      await waitFor(() => expect(answers).toEqual([true]))
      expect(screen.queryByTestId("mcp-app-approve-destructive")).toBeNull()
    })

    it("needs a second, separate yes for a destructive tool and denies when it is refused", async () => {
      toolRisk.value = "destructive"
      loadMock.mockResolvedValue(loaded)
      const user = userEvent.setup()
      render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      await user.click(await screen.findByText("call-tool"))
      await user.click(
        within(await screen.findByTestId("mcp-app-approve-tool")).getByTestId(
          "mcp-app-approve-tool-confirm"
        )
      )
      const second = await screen.findByTestId("mcp-app-approve-destructive")
      expect(answers).toEqual([])
      await user.click(within(second).getByTestId("mcp-app-approve-destructive-cancel"))
      await waitFor(() => expect(answers).toEqual([false]))
    })

    it("allows a destructive tool only after both approvals", async () => {
      toolRisk.value = "destructive"
      loadMock.mockResolvedValue(loaded)
      const user = userEvent.setup()
      render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      await user.click(await screen.findByText("call-tool"))
      await user.click(await screen.findByTestId("mcp-app-approve-tool-confirm"))
      await user.click(await screen.findByTestId("mcp-app-approve-destructive-confirm"))
      await waitFor(() => expect(answers).toEqual([true]))
    })

    it("answers queued link and download requests separately, in order", async () => {
      loadMock.mockResolvedValue(loaded)
      const user = userEvent.setup()
      render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      fireEvent.click(await screen.findByText("open-link"))
      fireEvent.click(screen.getByText("download"))
      const link = await screen.findByTestId("mcp-app-approve-link")
      expect(link).toHaveTextContent('"hostname":"figma.com"')
      await user.click(within(link).getByTestId("mcp-app-approve-link-cancel"))
      await user.click(await screen.findByTestId("mcp-app-approve-download-confirm"))
      await waitFor(() => expect(answers).toEqual([false, true]))
    })

    it("denies a pending request when the card unmounts", async () => {
      loadMock.mockResolvedValue(loaded)
      const { unmount } = render(
        <ManagedMcpAppCard part={part} namespacedToolName="mcp__figma__edit" sessionId="chat" />
      )
      fireEvent.click(await screen.findByText("call-tool"))
      await screen.findByTestId("mcp-app-approve-tool")
      unmount()
      await waitFor(() => expect(answers).toEqual([false]))
    })
  })
})

it("never grants local admission merely by mounting conversation history", async () => {
  loadMock.mockResolvedValue(app)
  render(
    <ManagedMcpAppCard namespacedToolName="mcp__figma__tool" sessionId="history" part={part} />
  )
  await waitFor(() =>
    expect(loadMock).toHaveBeenLastCalledWith("mcp__figma__tool", "history", {
      credentialContext: { sessionId: "history", executionRunId: "" },
    })
  )
})
