jest.mock("@/hooks/use-platform", () => ({ usePlatform: jest.fn(() => "tauri") }))
jest.mock("@/lib/ui/screenshot", () => ({ captureScreenshot: jest.fn() }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/components/ai-elements/prompt-input", () => ({
  usePromptInputAttachments: jest.fn(() => ({ add: jest.fn(), files: [] })),
}))
const regionCapabilitiesMock = jest.fn()
const startRegionPickerMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  getRegionPickerCapabilities: () => regionCapabilitiesMock(),
  startRegionPicker: (...args: unknown[]) => startRegionPickerMock(...args),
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
import { act, fireEvent, render, screen } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ComposerAttachMenu } from "./attach-menu"
import { usePlatform } from "@/hooks/use-platform"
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
