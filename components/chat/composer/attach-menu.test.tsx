jest.mock("@/hooks/use-platform", () => ({ usePlatform: jest.fn(() => "tauri") }))
jest.mock("@/hooks/data/use-client-live-query", () => ({ useClientLiveQuery: jest.fn() }))
jest.mock("@/lib/automation/client", () => ({
  backgroundWindow: {
    supported: jest.fn(async () => false),
    slotLimit: jest.fn(async () => 1),
    onExpired: jest.fn(() => jest.fn()),
    unbindAll: jest.fn(async () => undefined),
    list: jest.fn(),
    bind: jest.fn(),
    unbind: jest.fn(async () => undefined),
    frame: jest.fn(async () => undefined),
  },
  desktop: { listApps: jest.fn() },
}))
jest.mock("@/lib/ui/screenshot", () => ({ captureScreenshot: jest.fn() }))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
jest.mock("@/components/ai-elements/prompt-input", () => ({
  usePromptInputAttachments: jest.fn(() => ({ add: jest.fn(), files: [] })),
}))
const regionCapabilitiesMock = jest.fn()
const startRegionPickerMock = jest.fn()
const pickWindowAreaMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  getRegionPickerCapabilities: () => regionCapabilitiesMock(),
  startRegionPicker: (...args: unknown[]) => startRegionPickerMock(...args),
  pickWindowArea: () => pickWindowAreaMock(),
}))
jest.mock("@/lib/chat/folder-context", () => {
  const actual = jest.requireActual<typeof import("@/lib/chat/folder-context")>(
    "@/lib/chat/folder-context"
  )
  return { ...actual, pickFolder: jest.fn(), summarizeFolder: jest.fn() }
})
// Radix's Popover opens on pointer events, which jsdom doesn't emit for
// `fireEvent.click`. Flatten the primitives so the panel's contents are always
// visible and directly clickable (the pattern in
// agent/mode/runtime-selector.test.tsx).
jest.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import { registerDocsProvider } from "@/lib/docs-providers/registry"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { backgroundWindow, desktop, type WindowBinding } from "@/lib/automation/client"
import { ComposerSessionProvider } from "./composer-session-context"
import { ComposerAttachMenu } from "./attach-menu"
import {
  clearAllMockExtensions,
  registerMockExtension,
} from "@/components/plugins/test-utils/register-mock-extension"
import { usePlatform } from "@/hooks/use-platform"
import { UNSUPPORTED_CAPABILITIES } from "@/lib/tauri/region-picker"
import { pickFolder, summarizeFolder, type FolderSummary } from "@/lib/chat/folder-context"
import { captureScreenshot } from "@/lib/ui/screenshot"
import { toast } from "sonner"
import { usePromptInputAttachments } from "@/components/ai-elements/prompt-input"
import { useChatStore } from "@/stores/chat"
import { __setPortForTesting } from "@/lib/modules/ports"
import { useComposerTeamInputsStore } from "@/stores/chat/composer-team-inputs-store"
import { TEAM_FILE_INPUTS_MAX } from "@/lib/chat/team-file-inputs"
import type { PickTeamFileInputsDialogProps, TeamFilesPort } from "@/types/modules/ports/team-files"
import type { TeamFileRunInput } from "@/types/team-files"

const platformMock = usePlatform as jest.Mock
const pickMock = pickFolder as jest.Mock
const summarizeMock = summarizeFolder as jest.Mock
const captureMock = captureScreenshot as jest.Mock
const attachmentsMock = usePromptInputAttachments as unknown as jest.Mock
const addAttachment = jest.fn()

const summary = (over: Partial<FolderSummary> = {}): FolderSummary => ({
  absolute: "/repo/pkg",
  relative: "pkg",
  fileCount: 3,
  truncated: false,
  needsConfirm: false,
  ...over,
})

const acceptFiles = jest.fn(async (files: File[]) => files)

function renderMenu(
  onPickFiles = jest.fn(),
  capabilities: React.ReactNode = <div data-testid="composer-capabilities">Capabilities</div>,
  onSmartSnapshot?: () => void,
  smartSnapshotPending = false
) {
  render(
    <TooltipProvider>
      <ComposerAttachMenu
        onPickFiles={onPickFiles}
        onAcceptFiles={acceptFiles}
        capabilities={capabilities}
        onSmartSnapshot={onSmartSnapshot}
        smartSnapshotPending={smartSnapshotPending}
      />
    </TooltipProvider>
  )
  return onPickFiles
}

async function clickLabel(label: string | RegExp) {
  const match = (text: string) => (typeof label === "string" ? text === label : label.test(text))
  const btn = Array.from(document.body.querySelectorAll("button")).find((b) =>
    match(b.textContent?.trim() ?? "")
  )!
  await act(async () => {
    fireEvent.click(btn)
    await new Promise((r) => setTimeout(r, 30))
  })
}

beforeEach(() => {
  jest.mocked(useClientLiveQuery).mockReset()
  jest.mocked(backgroundWindow.supported).mockResolvedValue(false)
  jest.mocked(backgroundWindow.slotLimit).mockResolvedValue(1)
  jest.mocked(backgroundWindow.unbindAll).mockClear()
  jest.mocked(backgroundWindow.unbind).mockClear()
  acceptFiles.mockClear()
  useChatStore.getState().clear()
  useComposerTeamInputsStore.setState({ inputs: {} })
  // No team files module unless a test provides one.
  __setPortForTesting("team-files", null)
  platformMock.mockReturnValue("tauri")
  pickMock.mockReset()
  summarizeMock.mockReset()
  captureMock.mockReset()
  addAttachment.mockReset()
  ;(toast.error as jest.Mock).mockReset()
  attachmentsMock.mockReturnValue({ add: addAttachment, files: [] })
  regionCapabilitiesMock.mockResolvedValue({
    supported: false,
    platform: "linux",
    screenRecording: "notRequired",
    accessibility: "notRequired",
    elementSnap: false,
  })
  startRegionPickerMock.mockReset()
  startRegionPickerMock.mockResolvedValue("session-1")
})

describe("ComposerAttachMenu", () => {
  it("offers files and folders behind one `+` on desktop", async () => {
    const onPickFiles = renderMenu()
    expect(screen.getByTestId("composer-attach-menu")).toBeInTheDocument()
    expect(screen.getByTestId("composer-capabilities")).toBeInTheDocument()

    await clickLabel("Upload files")
    expect(onPickFiles).toHaveBeenCalledTimes(1)
  })

  it("runs the smart snapshot action when provided", async () => {
    const onSmartSnapshot = jest.fn()
    renderMenu(jest.fn(), undefined, onSmartSnapshot)

    await clickLabel("Smart snapshot")

    expect(onSmartSnapshot).toHaveBeenCalledTimes(1)
  })

  it("opens the region picker from the composer where the desktop supports it", async () => {
    regionCapabilitiesMock.mockResolvedValue({
      supported: true,
      platform: "macos",
      screenRecording: "granted",
      accessibility: "granted",
      elementSnap: true,
    })
    renderMenu()
    await act(async () => {})

    await clickLabel("Capture screen region")

    expect(startRegionPickerMock).toHaveBeenCalledWith("composer")
  })

  it("hides the region picker where it is dormant", async () => {
    renderMenu()
    await act(async () => {})
    expect(screen.queryByText("Capture screen region")).toBeNull()

    platformMock.mockReturnValue("web")
    regionCapabilitiesMock.mockClear()
    renderMenu()
    await act(async () => {})
    expect(regionCapabilitiesMock).not.toHaveBeenCalled()
  })

  // F32: the capture goes through the composer's intake gate (count, size,
  // type, destination) instead of straight into the provider.
  it("stages a screenshot through the composer's intake gate", async () => {
    const shot = new File(["x"], "screen.png", { type: "image/png" })
    captureMock.mockResolvedValue(shot)
    renderMenu()

    await clickLabel("Capture screenshot")

    expect(acceptFiles).toHaveBeenCalledWith([shot])
    expect(addAttachment).not.toHaveBeenCalled()
  })

  it("stages nothing when the screen picker is cancelled", async () => {
    captureMock.mockResolvedValue(null)
    renderMenu()

    await clickLabel("Capture screenshot")

    expect(acceptFiles).not.toHaveBeenCalled()
  })

  it("surfaces a failed capture instead of staging nothing silently", async () => {
    captureMock.mockRejectedValue(new Error("permission denied"))
    renderMenu()

    await clickLabel("Capture screenshot")

    expect(acceptFiles).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("permission denied")
  })

  it("keeps the composer usable when the folder dialog throws", async () => {
    pickMock.mockRejectedValue(new Error("dialog unavailable"))
    renderMenu()

    await clickLabel("Add folder")

    expect(useChatStore.getState().referencedPaths).toEqual([])
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("drops the desktop-only branches on web but keeps the panel", async () => {
    platformMock.mockReturnValue("web")
    const onPickFiles = renderMenu()

    expect(screen.getByTestId("composer-attach-menu")).toBeInTheDocument()
    // No filesystem path to reference and no screen to capture in a browser tab.
    expect(screen.queryByText("Add folder")).toBeNull()
    expect(screen.queryByText("Capture screenshot")).toBeNull()
    expect(screen.queryByText("Smart snapshot")).toBeNull()

    await clickLabel("Upload files")
    expect(onPickFiles).toHaveBeenCalledTimes(1)
  })

  it("adds a small folder as a reference without a dialog", async () => {
    pickMock.mockResolvedValue("/repo/pkg")
    summarizeMock.mockResolvedValue(summary())
    renderMenu()

    await clickLabel("Add folder")

    expect(useChatStore.getState().referencedPaths).toEqual([
      { absolute: "/repo/pkg", relative: "pkg", isDir: true },
    ])
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("does nothing when the folder picker is cancelled", async () => {
    pickMock.mockResolvedValue(null)
    renderMenu()

    await clickLabel("Add folder")

    expect(summarizeMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().referencedPaths).toEqual([])
  })

  it("confirms before adding a large folder", async () => {
    pickMock.mockResolvedValue("/repo/big")
    summarizeMock.mockResolvedValue(
      summary({ absolute: "/repo/big", relative: "big", fileCount: 250, needsConfirm: true })
    )
    renderMenu()

    await clickLabel("Add folder")
    expect(useChatStore.getState().referencedPaths).toEqual([])
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull()

    // The dialog's confirm carries the same label as the menu item, so target
    // the one inside the alert dialog.
    const confirm = Array.from(document.body.querySelectorAll('[role="alertdialog"] button')).find(
      (b) => b.textContent?.trim() === "Add folder"
    )!
    await act(async () => {
      fireEvent.click(confirm)
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useChatStore.getState().referencedPaths).toEqual([
      { absolute: "/repo/big", relative: "big", isDir: true },
    ])
  })

  it("keeps the folder out when the confirm is cancelled", async () => {
    pickMock.mockResolvedValue("/repo/big")
    summarizeMock.mockResolvedValue(summary({ needsConfirm: true, fileCount: 300 }))
    renderMenu()

    await clickLabel("Add folder")
    await clickLabel("Cancel")

    expect(useChatStore.getState().referencedPaths).toEqual([])
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })
})

// The rebuilt `+`: three groups, and every entry that cannot reach its target
// hides rather than rendering dead.
describe("ComposerAttachMenu — grouped menu", () => {
  it("hides the typing entries when it has no way to type", () => {
    renderMenu()
    expect(screen.queryByText("Reference a record")).toBeNull()
    expect(screen.queryByText("Slash commands")).toBeNull()
    expect(screen.queryByText("Set a goal")).toBeNull()
  })

  it("offers the namespace entries once it can type", () => {
    const onInsert = jest.fn()
    render(
      <TooltipProvider>
        <ComposerAttachMenu
          onPickFiles={jest.fn()}
          onAcceptFiles={acceptFiles}
          onInsert={onInsert}
        />
      </TooltipProvider>
    )
    expect(screen.getByText("This turn")).toBeInTheDocument()
    expect(screen.getByText("Extend")).toBeInTheDocument()
    expect(screen.getByText("Slash commands")).toBeInTheDocument()
  })

  it("seeds the composer instead of owning a picker", async () => {
    const onInsert = jest.fn()
    render(
      <TooltipProvider>
        <ComposerAttachMenu
          onPickFiles={jest.fn()}
          onAcceptFiles={acceptFiles}
          onInsert={onInsert}
        />
      </TooltipProvider>
    )
    await clickLabel("Slash commands")
    expect(onInsert).toHaveBeenCalledWith("/")
  })

  it("drills into the record namespaces in place, and back out", async () => {
    const onInsert = jest.fn()
    render(
      <TooltipProvider>
        <ComposerAttachMenu
          onPickFiles={jest.fn()}
          onAcceptFiles={acceptFiles}
          onInsert={onInsert}
        />
      </TooltipProvider>
    )
    await clickLabel("Reference a record")
    // The submenu replaced the root panel — the other groups are gone.
    expect(screen.queryByText("This turn")).toBeNull()
    await clickLabel("Reference a record")
    expect(screen.getByText("This turn")).toBeInTheDocument()
  })

  it("toggles plan mode for this composer's session", async () => {
    render(
      <TooltipProvider>
        <ComposerAttachMenu onPickFiles={jest.fn()} onAcceptFiles={acceptFiles} />
      </TooltipProvider>
    )
    await clickLabel("Plan mode")
    expect(useChatStore.getState().permissionMode).toBe("plan")
    await clickLabel("Plan mode")
    expect(useChatStore.getState().permissionMode).toBe("default")
  })
})

it("updates an open picker when plugin providers are registered and disabled", async () => {
  render(
    <TooltipProvider>
      <ComposerAttachMenu
        onPickFiles={jest.fn()}
        onAcceptFiles={acceptFiles}
        onInsert={jest.fn()}
      />
    </TooltipProvider>
  )
  let dispose!: () => void
  act(() => {
    dispose = registerDocsProvider({
      id: "plugin:picker/docs",
      label: "Acme Documents",
      mentionPrefix: "picker.docs:",
      kinds: ["doc"],
      hosts: ["tauri", "web"],
      listAccounts: async () => [],
      matchRef: () => null,
      fetch: jest.fn(),
    })
  })
  await clickLabel("Cloud document")
  expect(screen.getByRole("button", { name: "Acme Documents" })).toBeInTheDocument()
  act(() => dispose())
  expect(screen.queryByRole("button", { name: "Acme Documents" })).toBeNull()
})

describe("ComposerAttachMenu — team files (ADR-0262 S6)", () => {
  const picked = (path: string): TeamFileRunInput => ({
    workspaceId: "ws_1",
    workspaceName: "Design",
    entryId: `tfe_${path}`,
    versionId: `tfv_${path}`,
    path,
    byteLength: 1,
    sha256: "a".repeat(64),
    mediaType: "text/plain",
  })
  let dialog: PickTeamFileInputsDialogProps | null = null
  const port: TeamFilesPort = {
    Places: () => null,
    Location: ({ children }) => <>{children}</>,
    SaveDialog: () => null,
    PickInputsDialog: (props) => {
      dialog = props
      return props.open ? <div data-testid="team-inputs-dialog" /> : null
    },
    saveHeldBack: () => null,
  }

  beforeEach(() => {
    dialog = null
    useChatStore.getState().setActiveSession("s1")
  })

  it("offers no entry while the team files module is off", () => {
    renderMenu()
    expect(screen.queryByText("Team files")).toBeNull()
  })

  it("opens the module's picker and stages what it picks for this conversation", async () => {
    __setPortForTesting("team-files", port)
    renderMenu()
    await clickLabel("Team files")
    expect(screen.getByTestId("team-inputs-dialog")).toBeInTheDocument()
    expect(dialog?.limit).toBe(TEAM_FILE_INPUTS_MAX)
    act(() => dialog!.onPick([picked("a.csv")]))
    expect(useComposerTeamInputsStore.getState().inputs.s1).toEqual([picked("a.csv")])
  })

  it("passes only the room left, and says when a pick did not fit", async () => {
    __setPortForTesting("team-files", port)
    useComposerTeamInputsStore.getState().add(
      "s1",
      Array.from({ length: TEAM_FILE_INPUTS_MAX - 1 }, (_, index) => picked(`f${index}`))
    )
    renderMenu()
    await clickLabel("Team files")
    expect(dialog?.limit).toBe(1)
    act(() => dialog!.onPick([picked("x"), picked("y")]))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(useComposerTeamInputsStore.getState().inputs.s1).toHaveLength(TEAM_FILE_INPUTS_MAX)
  })
})

it("keeps slot numbers stable across apps, individual disconnects and slot reuse", async () => {
  const api = jest.mocked(backgroundWindow)
  const scope = { source: "chat", sessionId: "multi-pane" } as const
  jest.mocked(useClientLiveQuery).mockReturnValue({
    session: { id: scope.sessionId, characterId: "agent", kind: "direct" },
    character: { id: "agent", enableComputerUse: true },
  })
  api.supported.mockResolvedValue(true)
  api.slotLimit.mockResolvedValue(4)
  jest.mocked(desktop.listApps).mockResolvedValue([
    { displayName: "Search", processId: 42, bundleId: null, path: null },
    { displayName: "Library", processId: 43, bundleId: null, path: null },
  ])
  const { unmount } = render(
    <TooltipProvider>
      <ComposerSessionProvider value={scope.sessionId}>
        <ComposerAttachMenu onPickFiles={jest.fn()} onAcceptFiles={acceptFiles} />
      </ComposerSessionProvider>
    </TooltipProvider>
  )
  for (const slot of [1, 2, 3, 4]) {
    const id = String(slot)
    const target = slot === 1 ? scope : { ...scope, slot }
    api.list.mockResolvedValueOnce([
      { candidateId: id, title: "Book " + id, bounds: { x: 0, y: 0, width: 400, height: 300 } },
    ])
    api.bind.mockResolvedValueOnce({ appName: slot === 1 ? "Search" : "Library", windowRef: id })
    fireEvent.click(
      await screen.findByRole("button", {
        name: slot === 1 ? "Background window" : "Add window",
      })
    )
    expect(await screen.findByText(/Refer to windows as W1, W2/)).toBeInTheDocument()
    await screen.findByRole("option", { name: /Library/ })
    const processId = slot === 1 ? 42 : 43
    fireEvent.change(screen.getByRole("combobox", { name: "Running application" }), {
      target: { value: String(processId) },
    })
    fireEvent.click(screen.getByRole("button", { name: "List windows" }))
    fireEvent.click(await screen.findByRole("button", { name: new RegExp("Book " + id) }))
    await screen.findByRole("button", {
      name: slot === 1 ? /Disconnect W1.*Search.*Book 1/ : /Manage background windows/,
    })
    expect(api.list).toHaveBeenLastCalledWith(target, processId)
    expect(api.bind).toHaveBeenLastCalledWith(target, id)
  }
  expect(screen.queryByRole("button", { name: "Add window" })).toBeNull()
  const manager = screen.getByRole("button", { name: /Manage background windows/ })
  expect(manager).toHaveTextContent("W1 W2 W3 W4")
  const expire = api.onExpired.mock.calls.at(-1)![0]
  act(() => expire(scope))
  expect(manager).toHaveTextContent("Expired · W1 W2 W3 W4")
  expect(api.unbind).not.toHaveBeenCalled()
  fireEvent.click(manager)
  expect(screen.queryByRole("button", { name: "List windows" })).toBeNull()
  fireEvent.click(
    await screen.findByRole("button", { name: /Disconnect Expired.*W1.*Search.*Book 1/ })
  )
  expect(api.unbind).toHaveBeenCalledTimes(1)
  expect(api.unbind).toHaveBeenCalledWith(scope)
  expect(await screen.findByText("Choose a window for W1")).toBeInTheDocument()
  expect(manager).toHaveTextContent(/^W2 W3 W4$/)
  for (const slot of [2, 3, 4]) {
    expect(
      screen.getByRole("button", {
        name: new RegExp("Disconnect W" + slot + ".*Library.*Book " + slot),
      })
    ).toBeInTheDocument()
  }
  // A delayed reply to a replacement in W1 must not restore W4 if the
  // user disconnected W4 while the Host was confirming W1.
  let confirm!: (result: WindowBinding) => void
  api.bind.mockReturnValueOnce(
    new Promise((resolve) => {
      confirm = resolve
    })
  )
  api.list.mockResolvedValueOnce([
    { candidateId: "new", title: "Notes", bounds: { x: 0, y: 0, width: 400, height: 300 } },
  ])
  await screen.findByRole("option", { name: /Search/ })
  fireEvent.click(screen.getByRole("button", { name: "List windows" }))
  fireEvent.click(await screen.findByRole("button", { name: /Notes/ }))
  expect(api.bind).toHaveBeenLastCalledWith(scope, "new")
  fireEvent.click(screen.getByRole("button", { name: /Disconnect W4.*Book 4/ }))
  expect(api.unbind).toHaveBeenLastCalledWith({ ...scope, slot: 4 })
  await act(async () => confirm({ appName: "Search", windowRef: "new" }))
  fireEvent.click(await screen.findByRole("button", { name: "Manage background windows (3)" }))
  expect(screen.getByRole("button", { name: /Disconnect W1.*Notes/ })).toBeInTheDocument()
  expect(screen.queryByText(/Book 4/)).toBeNull()
  expect(screen.getByText("Choose a window for W4")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Close" }))
  expect(api.unbind).toHaveBeenCalledTimes(2)
  expect(acceptFiles).not.toHaveBeenCalled()
  expect(captureMock).not.toHaveBeenCalled()
  unmount()
  expect(api.unbindAll).toHaveBeenCalledWith(scope)
})

it("frames an area on the window it is asked for", async () => {
  const api = jest.mocked(backgroundWindow)
  const scope = { source: "chat", sessionId: "framing" } as const
  jest.mocked(useClientLiveQuery).mockReturnValue({
    session: { id: scope.sessionId, characterId: "agent", kind: "direct" },
    character: { id: "agent", enableComputerUse: true },
  })
  api.supported.mockResolvedValue(true)
  api.slotLimit.mockResolvedValue(4)
  regionCapabilitiesMock.mockResolvedValue({
    ...UNSUPPORTED_CAPABILITIES,
    platformSupported: true,
  })
  const picked = { sessionId: "s1", processId: 42 }
  pickWindowAreaMock.mockResolvedValue(picked)
  jest
    .mocked(desktop.listApps)
    .mockResolvedValue([{ displayName: "Search", processId: 42, bundleId: null, path: null }])
  render(
    <TooltipProvider>
      <ComposerSessionProvider value={scope.sessionId}>
        <ComposerAttachMenu onPickFiles={jest.fn()} onAcceptFiles={acceptFiles} />
      </ComposerSessionProvider>
    </TooltipProvider>
  )
  const entry = await screen.findByRole("button", { name: "Background window" })
  expect(screen.queryByRole("button", { name: "Frame an area" })).toBeNull()
  for (const slot of [1, 2]) {
    fireEvent.click(slot === 1 ? entry : screen.getByRole("button", { name: "Add window" }))
    await screen.findByRole("option", { name: /Search/ })
    const bounds = { x: 0, y: 0, width: 400, height: 300 }
    api.list.mockResolvedValueOnce([{ candidateId: "b", title: "Book " + slot, bounds }])
    api.bind.mockResolvedValueOnce({ appName: "Search", windowRef: "w" + slot })
    fireEvent.click(screen.getByRole("button", { name: "List windows" }))
    fireEvent.click(await screen.findByRole("button", { name: new RegExp("Book " + slot) }))
    if (slot === 1) {
      fireEvent.click(await screen.findByRole("button", { name: "Frame an area" }))
      await waitFor(() => expect(api.frame).toHaveBeenCalledWith(scope, picked))
    }
  }
  fireEvent.click(await screen.findByRole("button", { name: /Manage background windows/ }))
  fireEvent.click(await screen.findByRole("button", { name: /Frame an area in W2.*Book 2/ }))
  await waitFor(() => expect(api.frame).toHaveBeenLastCalledWith({ ...scope, slot: 2 }, picked))
  act(() => api.onExpired.mock.calls.at(-1)![0]({ ...scope, slot: 2 }))
  expect(screen.queryByRole("button", { name: /Frame an area in .*Book 2/ })).toBeNull()
})

it.each(["conversation", "branch", "target", "character"])(
  "binds only the pane's conversation and releases it on a %s change",
  async (change) => {
    const context = {
      session: { id: "other-pane", characterId: "agent", kind: "direct" },
      character: { id: "agent", enableComputerUse: true },
    }
    jest.mocked(useClientLiveQuery).mockReturnValue(context)
    const api = jest.mocked(backgroundWindow)
    api.supported.mockResolvedValue(true)
    jest
      .mocked(desktop.listApps)
      .mockResolvedValue([{ displayName: "Search", processId: 42, bundleId: null, path: null }])
    api.list.mockResolvedValue([
      { candidateId: "b", title: "Document B", bounds: { x: 10, y: 50, width: 400, height: 300 } },
    ])
    api.bind.mockResolvedValue({ appName: "Search", windowRef: "only-b" })
    const menu = (id: string) => (
      <TooltipProvider>
        <ComposerSessionProvider value={id}>
          <ComposerAttachMenu onPickFiles={jest.fn()} onAcceptFiles={acceptFiles} />
        </ComposerSessionProvider>
      </TooltipProvider>
    )
    const { rerender } = render(menu("other-pane"))
    fireEvent.click(await screen.findByRole("button", { name: "Background window" }))
    await screen.findByRole("option", { name: /Search/ })
    fireEvent.click(screen.getByRole("button", { name: "List windows" }))
    fireEvent.click(await screen.findByRole("button", { name: /Document B/ }))
    expect(
      await screen.findByRole("button", { name: /Disconnect.*Document B/ })
    ).toBeInTheDocument()
    expect(api.bind).toHaveBeenCalledWith({ source: "chat", sessionId: "other-pane" }, "b")
    expect(screen.queryByRole("button", { name: "Add window" })).toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(captureMock).not.toHaveBeenCalled()
    // Creating the first live slice for an initially empty session does not change branches.
    act(() => useChatStore.getState().setSessionMessages("other-pane", []))
    expect(api.unbind).not.toHaveBeenCalled()
    if (change === "branch") {
      act(() => useChatStore.getState().setSessionActiveBranch("other-pane", "group", "next"))
    } else if (change === "conversation") {
      rerender(menu("next"))
    } else {
      jest.mocked(useClientLiveQuery).mockReturnValue(
        change === "target"
          ? {
              ...context,
              session: { ...context.session, computerUseTarget: { connectionId: "managed" } },
            }
          : { ...context, character: { ...context.character, enableComputerUse: false } }
      )
      rerender(menu("other-pane"))
      expect(screen.queryByRole("button", { name: "Background window" })).toBeNull()
    }
    expect(api.unbind).toHaveBeenCalledWith({ source: "chat", sessionId: "other-pane" })
    expect(screen.queryByText(/Document B/)).toBeNull()
    api.supported.mockResolvedValue(false)
  }
)

it("mounts chat.input.attach extensions inside the + menu popover with closeMenu and insertText", async () => {
  const onInsert = jest.fn()
  const AttachEntry = ({
    context,
  }: {
    context?: { closeMenu?: () => void; insertText?: (text: string) => void }
  }) => (
    <button
      type="button"
      data-testid="plugin-attach-item"
      onClick={() => context?.insertText?.("@plugin:doc")}
    >
      Attach plugin doc
    </button>
  )
  registerMockExtension("chat.input.attach", AttachEntry)
  try {
    render(
      <TooltipProvider>
        <ComposerAttachMenu
          onPickFiles={jest.fn()}
          onAcceptFiles={acceptFiles}
          onInsert={onInsert}
        />
      </TooltipProvider>
    )
    fireEvent.click(screen.getByTestId("composer-attach-menu"))
    const item = await screen.findByTestId("plugin-attach-item")
    fireEvent.click(item)
    expect(onInsert).toHaveBeenCalledWith("@plugin:doc")
  } finally {
    act(() => clearAllMockExtensions())
  }
})
