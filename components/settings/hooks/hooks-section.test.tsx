/**
 * @jest-environment jsdom
 */

import React from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { HooksSection } from "./hooks-section"
import { knownHookRuntimeCapabilities } from "@/lib/ai/agent/execution/hooks/runtime-capabilities"

// The command field renders the shared CodeMirror `LightCodeEditor`, which
// measures the DOM and crashes under jsdom. Swap it for a plain textarea with
// the same value/onChange(string)/data-testid contract.
jest.mock("@/components/editor/light-code-editor", () => ({
  LightCodeEditor: ({
    value,
    onChange,
    "data-testid": testId,
    "aria-label": ariaLabel,
  }: {
    value: string
    onChange: (next: string) => void
    "data-testid"?: string
    "aria-label"?: string
  }) => (
    <textarea
      data-testid={testId}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}))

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

describe("HooksSection — scroll ownership", () => {
  it("keeps the settings region fixed and gives vertical scrolling only to the event list", async () => {
    mockReadUser.mockResolvedValue({ hooks: {} })
    render(<HooksSection />)
    await waitFor(() => expect(mockReadUser).toHaveBeenCalled())

    expect(screen.getByTestId("hooks-settings-region")).toHaveClass("overflow-hidden")
    expect(screen.getByTestId("hooks-settings-region")).not.toHaveClass("overflow-y-auto")
    expect(screen.getByLabelText("eventListLabel")).toHaveClass("overflow-y-auto")
  })
})

describe("HooksSection — load + scope switching", () => {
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
