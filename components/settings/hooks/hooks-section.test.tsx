/**
 * @jest-environment jsdom
 */

import React from "react"
import { EditorView } from "@codemirror/view"
import { undo, undoDepth } from "@codemirror/commands"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { HooksSection } from "./hooks-section"
import { knownHookRuntimeCapabilities } from "@/lib/ai/agent/execution/hooks/runtime-capabilities"

// Exercise the real editor and its history. jsdom has no Range measurements.
jest.mock("@/components/editor/load-language-support", () => ({
  loadLanguageSupport: async () => null,
}))

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  Range.prototype.getClientRects = () => document.body.getClientRects()
})

function commandView(index = 0) {
  return EditorView.findFromDOM(
    screen.getAllByTestId("handler-command")[index].querySelector(".cm-content")!
  )!
}

// Radix Tabs uses pointer events that jsdom doesn't fully simulate; replace
// the primitives with plain buttons so click() flips the active tab. Mirrors
// the pattern in `components/settings/provider/provider-settings.test.tsx`.
jest.mock("@/components/ui/tabs", () => {
  const TabsContext = React.createContext<{
    value?: string
    onValueChange?: (v: string) => void
  }>({})
  const Tabs = ({
    value,
    onValueChange,
    children,
  }: {
    value?: string
    onValueChange?: (v: string) => void
    children: React.ReactNode
  }) => <TabsContext.Provider value={{ value, onValueChange }}>{children}</TabsContext.Provider>
  const TabsList = ({ children }: { children: React.ReactNode }) => <div>{children}</div>
  const TabsTrigger = ({
    value,
    children,
    disabled,
    ...rest
  }: {
    value: string
    children: React.ReactNode
    disabled?: boolean
  } & Record<string, unknown>) => {
    const ctx = React.useContext(TabsContext)
    return (
      <button
        type="button"
        role="tab"
        disabled={disabled}
        aria-selected={ctx.value === value}
        onClick={() => ctx.onValueChange?.(value)}
        {...rest}
      >
        {children}
      </button>
    )
  }
  const TabsContent = ({ value, children }: { value: string; children: React.ReactNode }) => {
    const ctx = React.useContext(TabsContext)
    return ctx.value === value ? <div>{children}</div> : null
  }
  return { Tabs, TabsList, TabsTrigger, TabsContent }
})

// ---- Mocks ---------------------------------------------------------------

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const replaceMock = jest.fn()
let searchString = ""
jest.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(searchString),
}))

const mockReadUser = jest.fn()
const mockReadProject = jest.fn()
const mockReadLocal = jest.fn()
const mockPatch = jest.fn()

jest.mock("@/lib/ai/agent/execution/claude-settings", () => ({
  readClaudeUserSettings: () => mockReadUser(),
  readClaudeEffectiveSettings: async () => ({ user: await mockReadUser(), hookDiagnostics: [] }),
  readClaudeProjectSettings: (cwd: string) => mockReadProject(cwd),
  readClaudeLocalSettings: (cwd: string) => mockReadLocal(cwd),
  patchClaudeSettings: (request: unknown) => mockPatch(request),
  hookEventPatches: jest.requireActual("@/lib/ai/agent/execution/claude-settings").hookEventPatches,
  isClaudeSettingsConflict: (e: unknown) => String(e).includes("settings_conflict"),
  isClaudeSettingsBusy: (e: unknown) => String(e).includes("settings_busy"),
}))

type PatchRequest = { patches: Array<{ field: { event: string }; value: unknown }> }

/** What the Host would return: the patched events as written. */
function writtenFrom(request: PatchRequest) {
  const hooks = Object.fromEntries(
    request.patches.filter((p) => p.value !== null).map((p) => [p.field.event, p.value])
  )
  return { path: "/settings.json", settings: { hooks } }
}

/** The read for the current scope settled: groups can be added and saved. */
async function waitForReady() {
  await waitFor(() => expect(screen.getByTestId("hooks-add-group")).not.toBeDisabled())
}

// The active conversation's effective folder, which the project and local
// scopes edit when no `cwd` is passed.
let mockActiveCwd: string | null = null
jest.mock("@/hooks/chat/use-active-session-label", () => ({
  useActiveSessionLabel: () => ({ activeSessionId: null, session: undefined, label: null }),
}))
jest.mock("@/hooks/chat/use-effective-cwd", () => ({
  useEffectiveCwd: () => mockActiveCwd,
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("@/components/ui/sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
  },
}))

beforeEach(() => {
  mockActiveCwd = null
  searchString = ""
  replaceMock.mockReset()
  mockReadUser.mockReset()
  mockReadProject.mockReset()
  mockReadLocal.mockReset()
  mockPatch.mockReset()
  mockPatch.mockImplementation(async (request: PatchRequest) => writtenFrom(request))
  toastSuccess.mockReset()
  toastError.mockReset()
})

const mockSaveSettings = jest.fn(async (patch: unknown) => patch)
jest.mock("@/lib/db/settings", () => ({
  saveSettings: (patch: unknown) => mockSaveSettings(patch),
}))

it("opts into workspace snapshots separately from the settings.json hooks", async () => {
  mockReadUser.mockResolvedValue({ hooks: {} })
  render(<HooksSection />)
  const toggle = screen.getByRole("switch", { name: "workspaceSnapshot.label" })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  expect(mockSaveSettings).toHaveBeenCalledWith({ workspaceSnapshotEnabled: true })
  await waitFor(() => expect(toggle).toBeChecked())
  fireEvent.click(toggle)
  expect(mockSaveSettings).toHaveBeenLastCalledWith({ workspaceSnapshotEnabled: false })
  expect(mockPatch).not.toHaveBeenCalled()
  await waitFor(() => expect(toggle).not.toBeChecked())
})

describe("HooksSection — scroll ownership", () => {
  it("keeps the action bar fixed while long event lists and editors scroll", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    expect(screen.getByTestId("hooks-settings-region")).toHaveClass("overflow-hidden")
    expect(screen.getByTestId("hooks-settings-region")).not.toHaveClass("overflow-y-auto")
    expect(screen.getByLabelText("eventListLabel")).toHaveClass("overflow-y-auto")
    expect(screen.getByTestId("hooks-active-event").closest(".overflow-y-auto")).toBeInTheDocument()
  })
})

describe("HooksSection — load + scope switching", () => {
  it("keeps CodeMirror undo in its original event", async () => {
    const group = (command: string) => ({ hooks: [{ type: "command", command }] })
    mockReadUser.mockResolvedValue({
      hooks: { PreToolUse: [group("first")], Stop: [group("second")] },
    })
    const { rerender } = render(<HooksSection />)
    await waitForReady()
    act(() => commandView().dispatch({ changes: { from: 5, insert: "!" } }))
    expect(undoDepth(commandView().state)).toBe(1)
    searchString = "hookTab=Stop"
    rerender(<HooksSection />)
    const view = commandView()
    expect(view.state.doc.toString()).toBe("second")
    expect(undoDepth(view.state)).toBe(0)
    act(() => {
      expect(undo(view)).toBe(false)
    })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
    expect(mockPatch.mock.calls[0][0].patches).toMatchObject([
      { field: { event: "PreToolUse" }, value: [group("first!")] },
    ])
  })

  it("does not transfer undo history after removing an earlier group or handler", async () => {
    const group = (...commands: string[]) => ({
      hooks: commands.map((command) => ({ type: "command", command })),
    })
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [group("one"), group("two", "three")] } })
    render(<HooksSection />)
    await waitForReady()
    const last = commandView(2)
    act(() => last.dispatch({ changes: { from: 5, insert: "!" } }))
    fireEvent.click(screen.getAllByTestId("group-remove")[0])
    fireEvent.click(screen.getAllByTestId("handler-remove")[0])
    const remaining = commandView()
    expect(remaining.state.doc.toString()).toBe("three!")
    expect(remaining === last).toBe(true)
    act(() => {
      expect(undo(remaining)).toBe(true)
    })
    expect(remaining.state.doc.toString()).toBe("three")
    fireEvent.click(screen.getByRole("button", { name: "revert" }))
    expect(commandView().state.doc.toString()).toBe("one")
    expect(undoDepth(commandView().state)).toBe(0)
  })

  it("repairs an incomplete command against the unchanged on-disk shape", async () => {
    const original = [{ hooks: [{ type: "command", extraField: "retain" }] }]
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: original } })
    render(<HooksSection />)
    await waitForReady()
    expect(screen.getByText("commandRequired")).toBeVisible()
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    act(() => commandView().dispatch({ changes: { from: 0, insert: "ok" } }))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
    expect(mockPatch.mock.calls[0][0].patches[0]).toEqual({
      field: { kind: "hookEvent", event: "PreToolUse" },
      expected: original,
      value: [{ hooks: [{ type: "command", command: "ok", extraField: "retain" }] }],
    })
  })

  it.each([
    { bad: { bad: true } },
    { bad: [null] },
    { bad: [{ hooks: [{ type: "prompt", prompt: 42 }] }] },
  ])(
    "isolates an uneditable event and preserves it when saving another event (%j)",
    async ({ bad }) => {
      mockReadUser.mockResolvedValue({ hooks: { PreToolUse: bad } })
      const { rerender } = render(<HooksSection />)
      expect(await screen.findByText("invalidEvent")).toBeVisible()
      expect(screen.getByTestId("hooks-add-group")).toBeDisabled()
      searchString = "hookTab=Stop"
      rerender(<HooksSection />)
      fireEvent.click(screen.getByTestId("hooks-add-group"))
      fireEvent.click(screen.getByRole("button", { name: "save" }))
      await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
      expect(mockPatch.mock.calls[0][0].patches).toMatchObject([{ field: { event: "Stop" } }])
    }
  )

  it("retains an empty-array baseline after adding and removing a group", async () => {
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [] } })
    render(<HooksSection />)
    await waitForReady()
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByTestId("group-remove"))
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
    expect(mockPatch.mock.calls[0][0].patches[0].expected).toEqual([])
  })

  it("loads user-scope hooks on initial mount", async () => {
    mockReadUser.mockResolvedValue({
      model: "haiku",
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "log.sh" }] }] },
      extra: { customKey: "preserved" },
    })
    render(<HooksSection cwd="/repo" />)

    // PreToolUse default tab is active and shows the loaded group once the
    // async read settles.
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))
    // Save button starts disabled (clean state).
    expect(screen.getByTestId("hooks-save")).toBeDisabled()
  })

  it("reads from project scope when project tab is selected", async () => {
    mockReadUser.mockResolvedValue({})
    mockReadProject.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId("scope-project"))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalledWith("/repo"))
  })

  it("disables project + local scopes when there is no folder, and says why", async () => {
    mockReadUser.mockResolvedValue({})
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())
    expect(screen.getByTestId("scope-project")).toBeDisabled()
    expect(screen.getByTestId("scope-local")).toBeDisabled()
    expect(screen.getByTestId("hooks-scope-folder")).toHaveTextContent("scope.noFolder")
  })

  it("edits the active conversation's folder when no cwd is passed (F04)", async () => {
    mockActiveCwd = "/active/repo"
    mockReadUser.mockResolvedValue({})
    mockReadProject.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())
    expect(screen.getByTestId("scope-project")).not.toBeDisabled()
    expect(screen.getByTestId("hooks-scope-folder")).toHaveTextContent("scope.folder")
    fireEvent.click(screen.getByTestId("scope-project"))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalledWith("/active/repo"))
  })

  it("prefers an explicit cwd over the active folder", async () => {
    mockActiveCwd = "/active/repo"
    mockReadUser.mockResolvedValue({})
    mockReadLocal.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/explicit" />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId("scope-local"))
    await waitFor(() => expect(mockReadLocal).toHaveBeenCalledWith("/explicit"))
  })

  it("says the read failed, locks editing and offers a reload", async () => {
    // The built-in card reads the same file; both see the failure.
    mockReadUser.mockRejectedValue(new Error("nope"))
    render(<HooksSection />)
    await waitFor(() => expect(screen.getByTestId("hooks-load-error")).toHaveTextContent("nope"))
    expect(screen.getByTestId("hooks-add-group")).toBeDisabled()
    expect(screen.getByTestId("hooks-save")).toBeDisabled()
    mockReadUser.mockResolvedValue({ hooks: {} })
    fireEvent.click(
      within(screen.getByTestId("hooks-load-error")).getByRole("button", { name: "reload" })
    )
    await waitForReady()
    expect(screen.queryByTestId("hooks-load-error")).not.toBeInTheDocument()
  })

  it("never offers one scope's hooks for saving under another after a failed read", async () => {
    mockReadUser.mockResolvedValue({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] },
    })
    mockReadProject.mockRejectedValue(new Error("parse /repo/.claude/settings.json"))
    render(<HooksSection cwd="/repo" />)
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))
    fireEvent.click(screen.getByTestId("scope-project"))
    await waitFor(() => expect(screen.getByTestId("hooks-load-error")).toBeInTheDocument())
    expect(screen.queryByTestId("hook-group-editor")).not.toBeInTheDocument()
    expect(screen.getByTestId("hooks-save")).toBeDisabled()
    expect(mockPatch).not.toHaveBeenCalled()
  })
})

describe("HooksSection — editing + save", () => {
  it("retains edits made while saving, without accepting unseen changes as their baseline", async () => {
    const group = (matcher: string) => ({ matcher, hooks: [] })
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [group("Bash")], Stop: [group("Old")] } })
    const pending = Promise.withResolvers<ReturnType<typeof writtenFrom>>()
    mockPatch.mockImplementationOnce(() => pending.promise)
    const { rerender } = render(<HooksSection />)
    await waitForReady()
    const edit = (value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: "matcherLabel" }), { target: { value } })
    edit("Read")
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(screen.getByRole("tab", { name: "scope.user" })).toBeDisabled()
    edit("Write")
    searchString = "hookTab=Stop"
    rerender(<HooksSection />)
    edit("MyEdit")
    pending.resolve({
      path: "/settings.json",
      settings: {
        hooks: {
          PreToolUse: [group("Read")],
          Stop: [group("Theirs")],
        },
      },
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "save" })).toBeEnabled())
    expect(screen.getByRole("textbox", { name: "matcherLabel" })).toHaveValue("MyEdit")
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2))
    expect(mockPatch.mock.calls[1][0].patches).toMatchObject([
      { expected: [group("Read")], value: [group("Write")] },
      { expected: [group("Old")], value: [group("MyEdit")] },
    ])
  })

  it("preserves incomplete MCP JSON across events and only saves an object", async () => {
    const mcp = { type: "mcp_tool", server: "srv", tool: "lookup", input: { id: 1 } }
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [{ hooks: [mcp] }] } })
    const { rerender } = render(<HooksSection />)
    await waitForReady()
    const input = () => screen.getByRole("textbox", { name: "inputLabel" })
    for (const value of ["null", "[]", "1", '"text"', '{"id":']) {
      fireEvent.change(input(), { target: { value } })
      expect(input()).toHaveValue(value)
      expect(screen.getByRole("alert")).toHaveTextContent("inputInvalid")
      expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    }
    searchString = "hookTab=Stop"
    rerender(<HooksSection />)
    fireEvent.click(screen.getByRole("button", { name: "addGroup" }))
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    searchString = ""
    rerender(<HooksSection />)
    expect(input()).toHaveValue('{"id":')
    const value = '{\n  "id": 2\n}'
    fireEvent.change(input(), { target: { value } })
    expect(input()).toHaveValue(value)
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0].patches[0].value).toEqual([
      { hooks: [{ ...mcp, input: { id: 2 } }] },
    ])
  })

  it("keeps both HTTP header rows during a rename collision", async () => {
    const handler = { type: "http", url: "https://test.example", headers: { A: "1", B: "2" } }
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [{ hooks: [handler] }] } })
    render(<HooksSection />)
    await waitForReady()
    const keys = () => screen.getAllByPlaceholderText("headerKeyPlaceholder")
    fireEvent.change(keys()[0], { target: { value: "B" } })
    expect(keys()).toHaveLength(2)
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    fireEvent.change(keys()[0], { target: { value: "C" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0].patches[0].value[0].hooks[0].headers).toEqual({
      C: "1",
      B: "2",
    })
  })

  it("saves only valid selectors, with failClosed available for synchronous user handlers", async () => {
    const cmd = { type: "command", command: "check" }
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [{ hooks: [cmd] }] } })
    render(<HooksSection />)
    await waitForReady()
    const save = screen.getByRole("button", { name: "save" })
    const policy = screen.getByRole("checkbox", { name: "failClosedLabel" })
    fireEvent.click(policy)
    fireEvent.click(screen.getByRole("checkbox", { name: "asyncLabel" }))
    expect(policy).toBeDisabled()
    fireEvent.click(screen.getByRole("checkbox", { name: "asyncLabel" }))
    for (const name of ["agentsLabel", "toolKindsLabel"]) {
      const field = screen.getByRole("textbox", { name })
      fireEvent.change(field, { target: { value: "[" } })
      expect(save).toBeDisabled()
      fireEvent.change(field, { target: { value: name === "agentsLabel" ? "chat" : "edit" } })
    }
    fireEvent.click(save)
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0].patches[0].value[0]).toMatchObject({
      agents: "chat",
      toolKinds: "edit",
      hooks: [{ ...cmd, failClosed: true }],
    })
  })

  it("keeps global edits across folder changes and writes project edits only to their original folder", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockReadProject.mockResolvedValue({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] },
    })
    const { rerender } = render(<HooksSection cwd="/one" />)
    await waitForReady()
    fireEvent.click(screen.getByRole("button", { name: "addGroup" }))
    rerender(<HooksSection cwd="/two" />)
    await waitForReady()
    expect(screen.getByRole("button", { name: "save" })).toBeEnabled()
    fireEvent.click(screen.getByRole("button", { name: "revert" }))
    fireEvent.click(screen.getByRole("tab", { name: "scope.project" }))
    await waitForReady()
    expect(screen.getByRole("checkbox", { name: "failClosedLabel" })).toBeDisabled()
    act(() => commandView().dispatch({ changes: { from: 0, to: 1, insert: "edited" } }))
    rerender(<HooksSection cwd="/three" />)
    expect(screen.getByRole("textbox", { name: "commandLabel" })).toHaveTextContent("edited")
    expect(screen.getByTestId("hooks-scope-folder")).toHaveTextContent("/two")
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalledWith("/three"))
    expect(mockPatch.mock.calls[0][0]).toMatchObject({ scope: "project", cwd: "/two" })
  })
  it("threads runtime-proven handler capabilities into newly added groups", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    const runtimeCapabilities = {
      ...knownHookRuntimeCapabilities("claude"),
      handlerTypes: ["http"] as const,
      probed: true,
    }
    render(<HooksSection runtimeCapabilities={runtimeCapabilities} />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByTestId("group-add-handler"))
    expect(screen.getByTestId("hook-handler-form")).toHaveAttribute("data-handler-type", "http")
  })

  it("adding a group bumps the active event count badge and dirties the form", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getByTestId("hooks-save")).not.toBeDisabled()
    expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1)
  })

  it("saves only the changed event for the user scope, against what it read", async () => {
    const stop = [{ matcher: "", hooks: [{ type: "command", command: "stop.sh" }] }]
    mockReadUser.mockResolvedValue({
      model: "sonnet",
      permissions: { ask: ["Bash"] },
      hooks: { Stop: stop },
    })
    render(<HooksSection />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    await waitFor(() => expect(screen.getByTestId("hooks-save")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("hooks-save"))

    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch).toHaveBeenCalledWith({
      scope: "user",
      cwd: null,
      patches: [
        {
          field: { kind: "hookEvent", event: "PreToolUse" },
          expected: null,
          value: [{ matcher: "", hooks: [] }],
        },
      ],
    })
    expect(toastSuccess).toHaveBeenCalledWith("saved")
    await waitFor(() => expect(screen.queryByTestId("hooks-unsaved")).not.toBeInTheDocument())
  })

  it("saves the project scope with its folder", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockReadProject.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId("scope-project"))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalled())
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    await waitFor(() => expect(screen.getByTestId("hooks-save")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0]).toMatchObject({ scope: "project", cwd: "/repo" })
  })

  it("saves the local scope with its folder", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockReadLocal.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId("scope-local"))
    await waitFor(() => expect(mockReadLocal).toHaveBeenCalledWith("/repo"))
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    await waitFor(() => expect(screen.getByTestId("hooks-save")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0]).toMatchObject({ scope: "local", cwd: "/repo" })
  })

  it("save remains disabled when a group has invalid matcher regex", async () => {
    mockReadUser.mockResolvedValue({
      hooks: { PreToolUse: [{ matcher: "[bad", hooks: [] }] },
    })
    render(<HooksSection />)
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))

    // Dirty the form so save would otherwise enable.
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getByTestId("hooks-save")).toBeDisabled()
  })

  it("revert restores the last-saved hooks block", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1)
    fireEvent.click(screen.getByTestId("hooks-revert"))
    expect(screen.queryAllByTestId("hook-group-editor")).toHaveLength(0)
  })

  it("toasts on write failure and leaves dirty state intact for a retry", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockPatch.mockRejectedValue(new Error("io"))
    render(<HooksSection />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    // Dirty marker still set: button should not be disabled (modulo invalid-state).
    await waitFor(() => expect(screen.getByTestId("hooks-save")).not.toBeDisabled())
  })

  it("removing the only group for an event removes that event", async () => {
    const groups = [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }]
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: groups } })
    render(<HooksSection />)
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))

    fireEvent.click(screen.getByTestId("group-remove"))
    await waitFor(() => expect(screen.queryByTestId("hook-group-editor")).not.toBeInTheDocument())
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(mockPatch).toHaveBeenCalled())
    expect(mockPatch.mock.calls[0][0].patches).toEqual([
      { field: { kind: "hookEvent", event: "PreToolUse" }, expected: groups, value: null },
    ])
  })

  it("keeps the draft and offers a reload when the event changed elsewhere", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockPatch.mockRejectedValueOnce("settings_conflict: hooks.PreToolUse changed")
    render(<HooksSection />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(screen.getByTestId("hooks-conflict")).toBeInTheDocument())
    // The draft survives until the user chooses to reload.
    expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1)
    expect(screen.getByTestId("hooks-save")).toBeDisabled()

    // What the other writer saved: two groups, replacing this panel's draft.
    const theirs = { matcher: "Edit", hooks: [{ type: "command", command: "theirs" }] }
    mockReadUser.mockResolvedValue({ hooks: { PreToolUse: [theirs, theirs] } })
    fireEvent.click(screen.getByTestId("hooks-conflict-reload"))
    await waitFor(() => expect(screen.queryByTestId("hooks-conflict")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(2))
    expect(screen.queryByTestId("hooks-unsaved")).not.toBeInTheDocument()
  })

  it("says so when another Cognia process holds the file", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockPatch.mockRejectedValueOnce("settings_busy: another Cognia process is still writing")
    render(<HooksSection />)
    await waitForReady()
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    fireEvent.click(screen.getByTestId("hooks-save"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("busy"))
  })
})

describe("HooksSection — runtime event annotations", () => {
  it("labels the probed provider and flags only events outside its reported subset", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    const runtime = {
      ...knownHookRuntimeCapabilities("codex"),
      probed: true,
      runtimeVersion: "0.145.0",
      events: ["SessionStart"] as const,
    }
    render(<HooksSection runtimeCapabilities={runtime} />)
    await waitFor(() => expect(screen.getByTestId("hooks-empty")).toBeInTheDocument())
    const summary = screen.getByTestId("hooks-runtime")
    expect(summary).toHaveTextContent("providers.codex")
    expect(summary).toHaveTextContent("0.145.0")
    expect(summary).toHaveTextContent('"count":1')
    expect(summary).toHaveTextContent("probed")
    expect(screen.getByTestId("hooks-no-trigger-note")).toHaveTextContent("noTriggerNote")
    expect(screen.getByTestId("event-no-trigger-PreToolUse")).toBeInTheDocument()
    expect(screen.queryByTestId("event-no-trigger-SessionStart")).toBeNull()
    expect(screen.getByRole("button", { name: "addGroup" })).toBeDisabled()
  })

  it("reports an unprobed provider without assuming the Claude SDK version", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection runtimeCapabilities={knownHookRuntimeCapabilities("unknown")} />)
    await waitFor(() => expect(screen.getByTestId("hooks-empty")).toBeInTheDocument())
    const summary = screen.getByTestId("hooks-runtime")
    expect(summary).toHaveTextContent("providers.unknown")
    expect(summary).toHaveTextContent("declared")
    expect(summary).toHaveTextContent('"count":0')
    expect(summary).toHaveTextContent('"version":""')
  })
  it("does not mark SDK-native events as dormant", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    expect(screen.queryByTestId("event-no-trigger-WorktreeCreate")).not.toBeInTheDocument()
    expect(screen.queryByTestId("event-no-trigger-PostToolUse")).not.toBeInTheDocument()
  })

  it("does not show a dormant note for SDK-native lifecycle events", async () => {
    searchString = "hookTab=WorktreeCreate"
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())
    expect(screen.queryByTestId("hooks-no-trigger-note")).not.toBeInTheDocument()
  })
})

describe("HooksSection — category grouping + event description", () => {
  it("renders a section per lifecycle category", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    for (const cat of ["tools", "session", "permissions", "tasks", "lifecycle"]) {
      expect(screen.getByTestId(`event-category-${cat}`)).toBeInTheDocument()
    }
    // Every event still gets its own tab inside the right section.
    expect(screen.getByTestId("event-tab-PreToolUse")).toBeInTheDocument()
    expect(screen.getByTestId("event-tab-WorktreeCreate")).toBeInTheDocument()
  })

  it("shows the active event's localized label + description", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    // The local next-intl mock echoes the key, proving the catalog-derived
    // i18n path (not a raw event id) drives both the heading and the subtitle.
    expect(screen.getByTestId("hooks-active-event").textContent).toBe("events.PreToolUse.label")
    expect(screen.getByTestId("hooks-active-event-desc").textContent).toBe("events.PreToolUse.desc")
  })
})

describe("HooksSection — URL-driven event tab", () => {
  it("respects ?hookTab=PostToolUse on initial render", async () => {
    searchString = "hookTab=PostToolUse"
    mockReadUser.mockResolvedValue({ hooks: { PostToolUse: [{ matcher: "x", hooks: [] }] } })
    render(<HooksSection />)
    // Wait for the editor for PostToolUse to render — proves both that the
    // read settled AND the URL-driven activeEvent picked up.
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))
    expect(screen.getByTestId("event-tab-PostToolUse").dataset.active).toBe("true")
  })

  it("clicking another event tab updates the URL via router.replace", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId("event-tab-Stop"))
    await waitFor(() => expect(replaceMock).toHaveBeenCalled())
    const arg0 = replaceMock.mock.calls[replaceMock.mock.calls.length - 1][0] as string
    expect(arg0).toContain("hookTab=Stop")
  })
})

describe("HooksSection — unsaved-changes guard + feedback", () => {
  it("switches scope immediately when the draft is clean", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockReadProject.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId("scope-project"))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalledWith("/repo"))
    expect(screen.queryByTestId("hooks-scope-confirm")).not.toBeInTheDocument()
  })

  it("confirms before discarding unsaved edits on a scope switch", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    mockReadProject.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group")) // dirty
    fireEvent.click(screen.getByTestId("scope-project"))

    // The confirm dialog appears and the new scope is NOT read yet.
    expect(await screen.findByTestId("hooks-scope-confirm")).toBeInTheDocument()
    expect(mockReadProject).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("hooks-scope-discard"))
    await waitFor(() => expect(mockReadProject).toHaveBeenCalledWith("/repo"))
  })

  it("cancelling the scope switch keeps the draft intact", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection cwd="/repo" />)
    await waitForReady()

    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1)

    fireEvent.click(screen.getByTestId("scope-project"))
    fireEvent.click(await screen.findByTestId("hooks-scope-cancel"))

    expect(mockReadProject).not.toHaveBeenCalled()
    // Draft survived — the added group is still there.
    expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1)
  })

  it("shows the unsaved indicator only while the draft is dirty", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    expect(screen.queryByTestId("hooks-unsaved")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getByTestId("hooks-unsaved")).toBeInTheDocument()
  })

  it("summarises the configured group count in a badge", async () => {
    mockReadUser.mockResolvedValue({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [] }],
        Stop: [{ matcher: "", hooks: [] }],
      },
    })
    render(<HooksSection />)
    await waitFor(() => expect(screen.getByTestId("hooks-summary")).toBeInTheDocument())
    expect(screen.getByTestId("hooks-summary").textContent).toContain("2")
  })

  it("blocks save when a handler command is empty", async () => {
    mockReadUser.mockResolvedValue({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "" }] }],
      },
    })
    render(<HooksSection />)
    await waitFor(() => expect(screen.getAllByTestId("hook-group-editor")).toHaveLength(1))

    // Dirty the form so save would otherwise enable.
    fireEvent.click(screen.getByTestId("hooks-add-group"))
    expect(screen.getByTestId("hooks-save")).toBeDisabled()
  })
})
