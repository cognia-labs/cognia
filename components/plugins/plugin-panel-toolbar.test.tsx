/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"

// The cogset switcher has its own suite; here it only needs to render.
jest.mock("@/components/plugins/cogsets/cogset-switcher", () => ({
  CogsetSwitcher: () => null,
}))
const cogpackPick = jest.fn()
jest.mock("@/components/plugins/cogpacks/use-cogpack-import", () => ({
  useCogpackImport: () => ({ pick: cogpackPick, element: null }),
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

// Tooltips are presentation; the trigger and its accessible name are what
// these tests drive. A passthrough keeps them out of Radix's provider rule.
jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="tooltip-content">{children}</span>
  ),
}))

let updateAvailable = 0
jest.mock("@/hooks/plugins/use-plugins", () => ({
  usePlugins: () => ({ totals: { updateAvailable } }),
}))

const setImportStaging = jest.fn()
jest.mock("@/stores/plugins", () => ({
  usePluginsStore: (selector: (s: unknown) => unknown) => selector({ setImportStaging }),
}))

const canUseTauriInvokeMock = jest.fn()
jest.mock("@/lib/native/utils", () => ({
  canUseTauriInvoke: () => canUseTauriInvokeMock(),
}))

const wasmTriggerMock = jest.fn()
jest.mock("./dialogs/install-wasm-plugin-button", () => ({
  useInstallWasmFromLocal: () => ({
    trigger: wasmTriggerMock,
    busy: false,
    error: null,
    dialogs: <div data-testid="wasm-install-dialogs" />,
  }),
}))

jest.mock("./dialogs/plugin-signed-install-from-url-dialog", () => ({
  PluginSignedInstallFromUrlDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (o: boolean) => void
  }) =>
    open ? (
      <div data-testid="signed-url-dialog">
        <button onClick={() => onOpenChange(false)}>close-signed-dialog</button>
      </div>
    ) : null,
}))

jest.mock("./dialogs/plugin-vsix-install-dialog", () => ({
  PluginVsixInstallDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="vsix-dialog" /> : null,
}))

const mockGithubRoute = jest.fn()
jest.mock("@/hooks/plugins/use-plugin-package-route", () => ({
  usePluginPackageRoute: () => mockGithubRoute(),
}))

let renderRealWasmGitDialog = false
const mockInstallWasmGit = jest.fn()
const mockRequestWasmGrant = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ installWasmPluginFromGit: mockInstallWasmGit }),
}))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: async () => [],
  getPlugin: async () => null,
}))
jest.mock("@/hooks/plugins/use-wasm-capability-grant", () => ({
  useWasmCapabilityGrant: () => ({
    sheet: null,
    requestGrant: mockRequestWasmGrant,
    cancel: () => {},
  }),
}))
jest.mock("./dialogs/plugin-wasm-from-git-dialog", () => ({
  PluginWasmFromGitDialog: (props: { open: boolean; onOpenChange: (open: boolean) => void }) => {
    if (renderRealWasmGitDialog) {
      const { PluginWasmFromGitDialog } = jest.requireActual(
        "./dialogs/plugin-wasm-from-git-dialog"
      )
      return <PluginWasmFromGitDialog {...props} />
    }
    return props.open ? <div data-testid="wasm-git-dialog" /> : null
  },
}))

// The radix DropdownMenu uses pointer events that fireEvent.click does not
// drive — render its content unconditionally so the menu items are always in
// the DOM tree, matching the pattern used by other tests in this repo.
jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children, asChild }: { children: React.ReactNode; asChild?: boolean }) =>
    asChild ? <>{children}</> : <button>{children}</button>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="dropdown-content">{children}</div>
  ),
  // `data-testid` and `aria-disabled` are forwarded because the desktop-only
  // items are now rendered-and-disabled rather than hidden, and that is what
  // the web-mode tests assert on.
  DropdownMenuItem: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children: React.ReactNode
    onClick?: () => void
    disabled?: boolean
    className?: string
    "data-testid"?: string
  }) => (
    <button onClick={onClick} disabled={disabled} aria-disabled={disabled} {...rest}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
}))

// Stub the inner URL dialog — its behavior has its own dedicated test file.
jest.mock("./dialogs/plugin-install-from-url-dialog", () => ({
  PluginInstallFromUrlDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (o: boolean) => void
  }) =>
    open ? (
      <div data-testid="url-dialog">
        <button onClick={() => onOpenChange(false)}>close-dialog</button>
      </div>
    ) : null,
}))

jest.mock("./dialogs/plugin-conversion-dialog", () => ({
  PluginConversionDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div aria-label="conversion-dialog">
        <button onClick={() => onOpenChange(false)}>close-conversion</button>
      </div>
    ) : null,
}))

import { PluginPanelToolbar } from "./plugin-panel-toolbar"

// Cache the prototype createElement once at module load — before any spy
// can replace the instance property — so file-install tests can stub
// individual inputs without recursing through their own mock.
const realCreateElement = Document.prototype.createElement

function spyOnInputCreation(): {
  inputs: HTMLInputElement[]
  restore: () => void
} {
  const inputs: HTMLInputElement[] = []
  const spy = jest.spyOn(Document.prototype, "createElement").mockImplementation(function (
    this: Document,
    tag: string,
    ...rest: unknown[]
  ) {
    const el = realCreateElement.apply(this, [tag, ...rest] as Parameters<
      typeof realCreateElement
    >) as HTMLElement
    if (tag === "input") {
      const input = el as HTMLInputElement
      input.click = jest.fn()
      inputs.push(input)
    }
    return el as ReturnType<typeof realCreateElement>
  })
  return { inputs, restore: () => spy.mockRestore() }
}

describe("PluginPanelToolbar", () => {
  beforeEach(() => {
    renderRealWasmGitDialog = false
    mockInstallWasmGit.mockReset()
    mockRequestWasmGrant.mockReset()
    setImportStaging.mockClear()
    wasmTriggerMock.mockClear()
    canUseTauriInvokeMock.mockReset()
    canUseTauriInvokeMock.mockReturnValue(true)
    mockGithubRoute.mockReset()
    mockGithubRoute.mockImplementation(() =>
      canUseTauriInvokeMock()
        ? { route: { kind: "local" }, blockedText: null }
        : { route: { kind: "blocked", reason: "noHost" }, blockedText: "noHost" }
    )
  })

  it("B16 reconciles the toolbar's Git install through the manager without an onInstalled callback", async () => {
    renderRealWasmGitDialog = true
    const staged = {
      manifest: {
        id: "demo.wasm",
        name: "Demo",
        version: "1.0.0",
        description: "x",
        type: "wasm",
        capabilities: [],
        wasmMain: "main.wasm",
        wasm: { apiVersion: "0.1.0" },
      },
      path: "/plugins/demo.wasm",
    }
    const decision = { pluginId: "demo.wasm", grantedPermissions: [], grantedPreopens: [] }
    mockRequestWasmGrant.mockResolvedValue({ decision })
    mockInstallWasmGit.mockImplementation(async (_args, review) => {
      expect(await review(staged)).toEqual({ grant: decision })
      return staged
    })
    render(<PluginPanelToolbar />)
    fireEvent.click(screen.getByRole("button", { name: "fromWasmGit" }))
    fireEvent.change(await screen.findByLabelText("repoUrlLabel"), {
      target: { value: "https://example.com/plugin.git" },
    })
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "install" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(mockInstallWasmGit).toHaveBeenCalledWith(
      { repoUrl: "https://example.com/plugin.git", branch: undefined },
      expect.any(Function)
    )
    expect(mockRequestWasmGrant).toHaveBeenCalledWith(expect.objectContaining({ persist: false }))
  })

  it("renders one primary action, Check for updates, and an overflow for the registry sync", () => {
    render(<PluginPanelToolbar />)
    expect(screen.getByTestId("plugin-install-trigger")).toHaveTextContent("install")
    expect(screen.getByTestId("plugin-check-updates")).toHaveAttribute("data-variant", "outline")
    // Sync is a rare, explained action in the overflow menu, not a third
    // equal-weight button competing with Install.
    expect(screen.getByTestId("plugin-toolbar-more")).toHaveAccessibleName("moreActions")
    expect(screen.getByTestId("plugin-sync-registry")).toHaveTextContent("syncRegistryHint")
  })

  it("clicking checkUpdates invokes onCheckUpdates", () => {
    const onCheckUpdates = jest.fn()
    render(<PluginPanelToolbar onCheckUpdates={onCheckUpdates} />)
    fireEvent.click(screen.getByTestId("plugin-check-updates"))
    expect(onCheckUpdates).toHaveBeenCalled()
  })

  it("syncRegistry item is disabled when no handler is provided", () => {
    render(<PluginPanelToolbar />)
    expect(screen.getByTestId("plugin-sync-registry")).toBeDisabled()
  })

  it("syncRegistry calls handler when provided", async () => {
    const onSyncRegistry = jest.fn().mockResolvedValue(undefined)
    render(<PluginPanelToolbar onSyncRegistry={onSyncRegistry} />)
    const sync = screen.getByTestId("plugin-sync-registry")
    expect(sync).not.toBeDisabled()
    fireEvent.click(sync)
    await waitFor(() => expect(onSyncRegistry).toHaveBeenCalled())
  })

  it("syncRegistry item is disabled and says so while syncing", () => {
    render(<PluginPanelToolbar onSyncRegistry={jest.fn()} syncing={true} />)
    const sync = screen.getByTestId("plugin-sync-registry")
    expect(sync).toBeDisabled()
    expect(sync).toHaveTextContent("syncing")
  })

  it("compact layout folds Check for updates into the overflow", () => {
    const onCheckUpdates = jest.fn()
    render(<PluginPanelToolbar layout="compact" onCheckUpdates={onCheckUpdates} />)
    const items = screen.getAllByTestId("plugin-check-updates")
    // Exactly one, and it is the menu item (no outline button on the bar).
    expect(items).toHaveLength(1)
    expect(items[0]).not.toHaveAttribute("data-variant")
    fireEvent.click(items[0])
    expect(onCheckUpdates).toHaveBeenCalled()
    expect(screen.getByTestId("plugin-panel-toolbar")).toHaveAttribute("data-layout", "compact")
  })

  it("header layout leaves the registry sync to the page header and ends with Install", () => {
    const onCheckUpdates = jest.fn()
    render(<PluginPanelToolbar layout="header" onCheckUpdates={onCheckUpdates} />)
    const bar = screen.getByTestId("plugin-panel-toolbar")
    expect(bar).toHaveAttribute("data-layout", "header")
    expect(screen.queryByTestId("plugin-toolbar-more")).toBeNull()
    expect(screen.queryByTestId("plugin-sync-registry")).toBeNull()
    // Install closes the strip, where the header draws its primary button.
    // (This suite stubs DropdownMenu as a wrapper div, so the last child holds
    // the trigger rather than being it.)
    expect(bar.lastElementChild).toContainElement(screen.getByTestId("plugin-install-trigger"))
    const check = screen.getByTestId("plugin-check-updates")
    expect(
      check.compareDocumentPosition(screen.getByTestId("plugin-install-trigger")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    fireEvent.click(check)
    expect(onCheckUpdates).toHaveBeenCalled()
  })

  it("Cogpack menu item opens the cogpack picker", () => {
    render(<PluginPanelToolbar />)
    fireEvent.click(screen.getByTestId("plugin-install-from-cogpack"))
    expect(cogpackPick).toHaveBeenCalled()
  })

  it("From URL menu item opens the URL dialog", async () => {
    render(<PluginPanelToolbar />)
    fireEvent.click(screen.getByText("fromUrl"))
    expect(await screen.findByTestId("url-dialog")).toBeInTheDocument()
  })

  it("From File menu item opens a file picker accepting only JSON", async () => {
    render(<PluginPanelToolbar />)
    const { inputs, restore } = spyOnInputCreation()
    fireEvent.click(screen.getByText("fromFile"))
    await waitFor(() => expect(inputs.length).toBeGreaterThan(0))
    const input = inputs[inputs.length - 1]
    expect(input.accept).toBe(".json,application/json")
    input.oncancel?.(new Event("cancel"))
    restore()
  })

  function makeFile(text: string, name: string): File {
    const file = new File([text], name, { type: "application/json" })
    // jsdom's File.text() does not always return the constructor blob content
    // reliably — stub it so the test asserts on the toolbar's parsing branch
    // without relying on jsdom's Blob plumbing.
    Object.defineProperty(file, "text", {
      value: () => Promise.resolve(text),
    })
    return file
  }

  it("File install stages parsed manifests on success", async () => {
    render(<PluginPanelToolbar />)
    const { inputs, restore } = spyOnInputCreation()
    fireEvent.click(screen.getByText("fromFile"))
    await waitFor(() => expect(inputs.length).toBeGreaterThan(0))
    const input = inputs[inputs.length - 1]

    const file = makeFile(JSON.stringify({ id: "p1", name: "P1", version: "2.0.0" }), "p.json")
    Object.defineProperty(input, "files", { value: [file] })
    input.onchange?.(new Event("change"))

    await waitFor(() => expect(setImportStaging).toHaveBeenCalled())
    const [[arg]] = setImportStaging.mock.calls
    expect(arg.drafts).toHaveLength(1)
    expect(arg.drafts[0]).toMatchObject({
      id: "p1",
      name: "P1",
      version: "2.0.0",
    })
    expect(arg.parseErrors).toHaveLength(0)
    restore()
  })

  it("File install collects parse errors for non-JSON content", async () => {
    render(<PluginPanelToolbar />)
    const { inputs, restore } = spyOnInputCreation()
    fireEvent.click(screen.getByText("fromFile"))
    await waitFor(() => expect(inputs.length).toBeGreaterThan(0))
    const input = inputs[inputs.length - 1]
    const file = makeFile("not json {", "broken.json")
    Object.defineProperty(input, "files", { value: [file] })
    input.onchange?.(new Event("change"))

    await waitFor(() => expect(setImportStaging).toHaveBeenCalled())
    const [[arg]] = setImportStaging.mock.calls
    expect(arg.parseErrors.length).toBeGreaterThan(0)
    restore()
  })

  describe("WASM bundle group (Tauri-only)", () => {
    it("renders the WASM group label and both items in Tauri mode", () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      expect(screen.getByText("groupWasm")).toBeInTheDocument()
      expect(screen.getByText("fromLocalWasm")).toBeInTheDocument()
      expect(screen.getByText("fromUrlSigned")).toBeInTheDocument()
    })

    // These used to be hidden in web mode, which collapsed three answers into
    // one blank menu: "this does not exist", "this exists and needs the
    // desktop app", and "this is broken". They are rendered and disabled now,
    // with the reason attached.
    it("disables the WASM group in web mode instead of hiding it", () => {
      canUseTauriInvokeMock.mockReturnValue(false)
      render(<PluginPanelToolbar />)
      expect(screen.getByText("groupWasm")).toBeInTheDocument()
      expect(screen.getByTestId("plugin-install-from-local-wasm")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
      expect(screen.getByTestId("plugin-install-from-signed-url")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
      expect(screen.getByTestId("plugin-install-desktop-only-hint")).toBeInTheDocument()
    })

    it("From local .wasm/.zip menu item triggers the install flow", () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      fireEvent.click(screen.getByText("fromLocalWasm"))
      expect(wasmTriggerMock).toHaveBeenCalledTimes(1)
    })

    it("From signed URL menu item opens the signed URL dialog", async () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      fireEvent.click(screen.getByText("fromUrlSigned"))
      expect(await screen.findByTestId("signed-url-dialog")).toBeInTheDocument()
    })

    it("mounts the install review exactly once when in Tauri mode", () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      expect(screen.getAllByTestId("wasm-install-dialogs")).toHaveLength(1)
    })

    it("From .vsix menu item opens the VSIX dialog", async () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      fireEvent.click(screen.getByText("fromVsix"))
      expect(await screen.findByTestId("vsix-dialog")).toBeInTheDocument()
    })

    it("From Git (WASM) menu item opens the wasm-from-git dialog", async () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      fireEvent.click(screen.getByText("fromWasmGit"))
      expect(await screen.findByTestId("wasm-git-dialog")).toBeInTheDocument()
    })

    it("disables the VSIX and Git items in web mode instead of hiding them", () => {
      canUseTauriInvokeMock.mockReturnValue(false)
      render(<PluginPanelToolbar />)
      expect(screen.getByTestId("plugin-install-from-vsix")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
      expect(screen.getByTestId("plugin-install-from-wasm-git")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
      expect(screen.getByTestId("plugin-install-from-github")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    it("offers GitHub, and nothing else that needs the disk, through a paired Host", () => {
      canUseTauriInvokeMock.mockReturnValue(false)
      mockGithubRoute.mockReturnValue({ route: { kind: "host" }, blockedText: null })
      render(<PluginPanelToolbar />)
      expect(screen.getByTestId("plugin-install-from-github")).not.toHaveAttribute(
        "aria-disabled",
        "true"
      )
      expect(screen.getByTestId("plugin-install-load-unpacked")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    it("says under the item why GitHub is not available", () => {
      canUseTauriInvokeMock.mockReturnValue(false)
      mockGithubRoute.mockReturnValue({
        route: { kind: "blocked", reason: "hostOffline" },
        blockedText: "The connected Host is offline.",
      })
      render(<PluginPanelToolbar />)
      expect(screen.getByTestId("plugin-install-from-github")).toHaveTextContent(
        "The connected Host is offline."
      )
    })

    it("leaves the desktop-only items enabled in the desktop shell", () => {
      canUseTauriInvokeMock.mockReturnValue(true)
      render(<PluginPanelToolbar />)
      for (const id of [
        "plugin-install-from-github",
        "plugin-install-load-unpacked",
        "plugin-install-from-vsix",
        "plugin-install-from-local-wasm",
        "plugin-install-from-signed-url",
        "plugin-install-from-wasm-git",
      ]) {
        expect(screen.getByTestId(id)).not.toHaveAttribute("aria-disabled", "true")
      }
      expect(screen.queryByTestId("plugin-install-desktop-only-hint")).toBeNull()
    })
  })

  it("renders manifest group label always", () => {
    render(<PluginPanelToolbar />)
    expect(screen.getByText("groupManifest")).toBeInTheDocument()
  })

  // The header measures itself (`@container/feature-header`); a viewport
  // `lg:` rule showed the label while the header was too narrow for it.
  it("shows the Check for updates label from the header's own width", () => {
    render(<PluginPanelToolbar onCheckUpdates={() => {}} onSyncRegistry={() => {}} />)
    const checkLabel = screen.getByText("checkUpdates")
    expect(checkLabel.className).toContain("hidden")
    expect(checkLabel.className).toContain("@2xl/feature-header:inline")
  })

  it("carries the pending update count on Check for updates", () => {
    updateAvailable = 3
    try {
      render(<PluginPanelToolbar layout="header" onCheckUpdates={() => {}} />)
      const check = screen.getByTestId("plugin-check-updates")
      expect(screen.getByTestId("plugin-check-updates-count")).toHaveTextContent("3")
      expect(check).toHaveAttribute("aria-label", 'checkUpdatesWithCount:{"count":3}')
    } finally {
      updateAvailable = 0
    }
  })

  it("hides the count and names the action plainly when nothing is waiting", () => {
    render(<PluginPanelToolbar layout="header" onCheckUpdates={() => {}} />)
    expect(screen.queryByTestId("plugin-check-updates-count")).toBeNull()
    expect(screen.getByTestId("plugin-check-updates")).toHaveAttribute("aria-label", "checkUpdates")
  })

  it("leaves the Cognia CLI status to the rail's Devtools entry", () => {
    render(<PluginPanelToolbar layout="header" onCheckUpdates={() => {}} />)
    expect(screen.queryByTestId("cli-status-chip")).toBeNull()
  })

  it("names the Install menu and marks it as a menu with a chevron", () => {
    render(<PluginPanelToolbar layout="header" />)
    const install = screen.getByTestId("plugin-install-trigger")
    expect(install).toHaveAttribute("aria-label", "installHint")
    expect(install.querySelector("svg.lucide-chevron-down")).not.toBeNull()
  })
})

it("opens plugin conversion from the Install menu", () => {
  canUseTauriInvokeMock.mockReturnValue(true)
  render(<PluginPanelToolbar />)
  expect(screen.getByText("groupConvert")).toBeInTheDocument()
  fireEvent.click(screen.getByTestId("plugin-install-convert"))
  expect(screen.getByLabelText("conversion-dialog")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "close-conversion" }))
  expect(screen.queryByLabelText("conversion-dialog")).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId("plugin-install-convert"))
  expect(screen.getByLabelText("conversion-dialog")).toBeInTheDocument()
})

it("shows conversion disabled with the desktop requirement in web", () => {
  canUseTauriInvokeMock.mockReturnValue(false)
  render(<PluginPanelToolbar />)
  const item = screen.getByTestId("plugin-install-convert")
  expect(item).toBeDisabled()
  expect(screen.getAllByText("desktopOnlyHint").length).toBeGreaterThan(0)
  expect(screen.queryByLabelText("conversion-dialog")).not.toBeInTheDocument()
})
