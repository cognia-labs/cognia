/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { UsePiPackagesResult } from "@/hooks/plugins/use-pi-packages"
import { parseAgentExtensionInventory } from "@/lib/pi-packages/hosts/bridge"
import { computePiContextBudget } from "@/lib/pi-packages/budget"
import { detectPiOverlaps, piDiscouragedPackages } from "@/lib/pi-packages/conflicts"
import type { PiPackagesSnapshot } from "@/lib/pi-packages/host"
import { resolvePiPackages } from "@/lib/pi-packages/resolve"
import type { PiPackageSource } from "@/lib/pi-packages/types"
import messages from "@/i18n/messages/en.json"
import {
  __resetContributedPiPackagesForTesting,
  registerContributedPiPackage,
} from "@/lib/plugin/pi-packages/registry"
import { AgentPackagesPane } from "./agent-packages-pane"

jest.mock("@/hooks/plugins", () => ({ usePiPackages: () => mockResult }))
const mockContributionInstall = jest.fn()
const mockContributionPrepare = jest.fn()
jest.mock("@/lib/plugin/pi-packages/operations", () => ({
  ...jest.requireActual("@/lib/plugin/pi-packages/operations"),
  installPiPackage: (...args: unknown[]) => mockContributionInstall(...args),
  preparePiPackage: (...args: unknown[]) => mockContributionPrepare(...args),
}))

// The global next/navigation mock returns empty params; override it so the
// deep-link path (`?piInstall=<spec>`) can be exercised.
const routerReplace = jest.fn()
let mockSearchParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: routerReplace, push: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/plugins",
  useSearchParams: () => mockSearchParams,
}))

jest.mock("@xyflow/react", () => ({
  ReactFlow: () => <div data-testid="rf-canvas" />,
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
}))

jest.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  BarChart: () => <div data-testid="rc-chart" />,
  Bar: () => null,
  Cell: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
}))

jest.mock("@monaco-editor/react", () => ({ __esModule: true, default: () => <div /> }))
jest.mock("@/lib/canvas/monaco-loader", () => ({ configureMonacoLoader: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
const toastMock = jest.requireMock("sonner").toast as { success: jest.Mock; error: jest.Mock }

let mockWorkspaceRoot: string | null = "/repo"
jest.mock("@/hooks/plugins/use-workspace-root", () => ({
  useWorkspaceRoot: () => mockWorkspaceRoot,
}))
const mockCopy = jest.fn(async (_text: string) => undefined)
jest.mock("@/lib/tauri/clipboard", () => ({ writeClipboardText: (text: string) => mockCopy(text) }))
const mockInventory = jest.fn()
jest.mock("@/lib/pi-packages/hosts/bridge", () => ({
  ...jest.requireActual("@/lib/pi-packages/hosts/bridge"),
  readAgentExtensionInventory: (root: string | null) => mockInventory(root),
}))
jest.mock("@/lib/ai/agent/external/config/installed-runtimes", () => ({
  detectInstalledRuntimes: async () => [],
}))

let mockResult: UsePiPackagesResult

interface Options {
  loading?: boolean
  user?: readonly PiPackageSource[]
  project?: readonly PiPackageSource[]
  cliAvailable?: boolean
  piMissing?: boolean
  warnings?: string[]
  projectCwd?: string | null
  mutate?: jest.Mock
  setEnabled?: jest.Mock
}

async function setup(options: Options = {}) {
  const user = options.user ?? []
  const project = options.project ?? []
  const resolved = resolvePiPackages(user, project)
  const specs = resolved.map((entry) => entry.pkg)
  const mutate = options.mutate ?? jest.fn(async () => ({ ok: true, plan: { strategy: "pi-cli" } }))
  const setEnabled = options.setEnabled ?? jest.fn(async () => ({ ok: true }))

  const snapshot: PiPackagesSnapshot = {
    user: {
      packages: [...user],
      unparseable: false,
      missing: options.piMissing ?? false,
      warnings: [],
    },
    project: { packages: [...project], unparseable: false, missing: false, warnings: [] },
    cli:
      options.cliAvailable === false
        ? { available: false }
        : { available: true, version: "0.84.1" },
    projectCwd: options.projectCwd === undefined ? "/repo" : options.projectCwd,
    userBaseDir: "/home/u/.pi/agent",
  }

  mockWorkspaceRoot = snapshot.projectCwd
  mockResult = {
    loading: options.loading ?? false,
    snapshot: options.loading ? null : snapshot,
    resolved,
    budget: computePiContextBudget(specs),
    overlaps: detectPiOverlaps(specs),
    discouraged: piDiscouragedPackages(specs),
    piMissing: options.piMissing ?? false,
    warnings: options.warnings ?? [],
    projectPath: snapshot.projectCwd ? `${snapshot.projectCwd}/.pi/settings.json` : null,
    reload: jest.fn(async () => undefined),
    mutate: mutate as unknown as UsePiPackagesResult["mutate"],
    setEnabled: setEnabled as unknown as UsePiPackagesResult["setEnabled"],
  }

  const pane = () => (
    <NextIntlClientProvider locale="en" messages={messages}>
      <TooltipProvider>
        <AgentPackagesPane />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  const { rerender, unmount } = await act(async () => render(pane()))
  const navigate = (query: string) => {
    mockSearchParams = new URLSearchParams(query)
    rerender(pane())
  }
  return { mutate, setEnabled, navigate, unmount, snapshot }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockContributionInstall.mockReset()
  mockContributionPrepare.mockReset()
  mockInventory.mockResolvedValue({ ok: false, reason: "desktop-required" })
  mockSearchParams = new URLSearchParams()
})

describe("AgentPackagesPane", () => {
  afterEach(async () => {
    await act(async () => {
      __resetContributedPiPackagesForTesting()
    })
  })

  it("filters a read-only host without exposing Pi actions and reloads both inventories", async () => {
    mockInventory.mockResolvedValue({
      ok: true,
      inventory: parseAgentExtensionInventory({
        hosts: [
          {
            host: "claude-code",
            status: "ok",
            error: null,
            manifestKind: "plugin.json",
            configPaths: [],
            warnings: [],
            packages: [
              {
                id: "review",
                name: "Review Kit",
                scope: "user",
                version: "1.0",
                enabled: true,
                path: "/plugins/review",
                source: { kind: "local", spec: "/plugins/review", marketplace: null },
                contextText: "",
                contextChars: 0,
                contributes: {
                  commands: ["review"],
                  hooks: [],
                  tools: [],
                  agents: [],
                  skills: [],
                  mcpServers: [],
                },
              },
            ],
          },
        ],
      }),
    })
    const { mutate } = await setup({ cliAvailable: false })
    const grid = within(await screen.findByRole("group", { name: "Filter packages by host" }))
    expect(mockInventory).toHaveBeenCalledWith("/repo")
    await userEvent.click(grid.getByRole("button", { name: /Claude Code .*Read only/ }))
    expect(screen.getByText("Review Kit")).toBeVisible()
    expect(screen.queryByTestId("pi-cli-missing")).toBeNull()
    expect(screen.getByRole("button", { name: "Convert plugin" })).toBeVisible()
    await userEvent.click(screen.getByText("Install command"))
    await userEvent.click(screen.getByRole("button", { name: "Copy command" }))
    expect(mockCopy).toHaveBeenCalledWith(expect.stringMatching(/^claude plugin install .*review/))
    await userEvent.click(grid.getByRole("button", { name: /Pi .*Managed by Cognia/ }))
    expect(screen.queryByText("Review Kit")).toBeNull()
    expect(screen.getByTestId("pi-cli-missing")).toBeVisible()
    await userEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(mockInventory).toHaveBeenCalledTimes(2))
    expect(mockResult.reload).toHaveBeenCalledTimes(1)
    expect(mutate).not.toHaveBeenCalled()
  })

  it("lists Pi packages from enabled Cognia plugins in their own group", async () => {
    registerContributedPiPackage(
      {
        id: "latex",
        name: "LaTeX workbench",
        path: "pi",
        hostedSession: { extensions: ["pi/latex.ts"] },
      },
      { pluginId: "latex-workbench", installRoot: "/p/latex-workbench" }
    )
    await setup()
    const group = screen.getByTestId("pi-contributed-group")
    expect(group).toHaveTextContent("From Cognia plugins")
    expect(
      await within(group).findByTestId("contributed-pi-package-latex-workbench-latex")
    ).toHaveTextContent("LaTeX workbench")
  })

  it("omits the plugin group when no plugin contributes a package", async () => {
    await setup()
    expect(screen.queryByTestId("pi-contributed-group")).not.toBeInTheDocument()
  })

  it("shows a loading line and no panels while reading", async () => {
    await setup({ loading: true })
    expect(screen.getByText(/Reading Pi's settings/i)).toBeInTheDocument()
    expect(screen.queryByTestId("pi-context-budget")).not.toBeInTheDocument()
  })

  it("renders the budget, overlap, installed and catalog panels once loaded", async () => {
    await setup({ user: ["npm:pi-memory@0.4.2"] })
    expect(screen.getByTestId("pi-context-budget")).toBeInTheDocument()
    expect(screen.getByTestId("pi-overlap-graph")).toBeInTheDocument()
    expect(screen.getByTestId("pi-installed-list")).toBeInTheDocument()
    expect(screen.getByTestId("pi-catalog-list")).toBeInTheDocument()
  })

  it("shows the detected Pi version", async () => {
    await setup()
    expect(screen.getByText(/Pi 0\.84\.1 on PATH/i)).toBeInTheDocument()
    expect(screen.queryByTestId("pi-cli-missing")).not.toBeInTheDocument()
  })

  /** The fallback works, so this is a notice about weaker behaviour, not an error. */
  it("explains the degraded path when Pi's CLI is missing", async () => {
    await setup({ cliAvailable: false })
    expect(screen.getByTestId("pi-cli-missing")).toHaveTextContent(/does not download anything/i)
  })

  it("tells the user Pi is not set up when the settings file is absent", async () => {
    await setup({ piMissing: true })
    expect(screen.getByTestId("pi-missing")).toBeInTheDocument()
  })

  it("surfaces parse warnings from either scope", async () => {
    await setup({ warnings: ['Entry "npm:x" has fields Pi 0.84.1 does not define: enabled.'] })
    expect(screen.getByTestId("pi-warnings")).toHaveTextContent(/does not define: enabled/i)
  })

  it("calls out installed packages the review discourages", async () => {
    await setup({ user: ["npm:pi-finish-notification@1.0.4"] })
    expect(screen.getByTestId("pi-discouraged")).toHaveTextContent("pi-finish-notification")
  })

  it("says project scope is unavailable with no workspace open", async () => {
    await setup({ projectCwd: null })
    expect(screen.getByText(/Open a workspace folder/i)).toBeInTheDocument()
  })

  /** Install must pass the gate; clicking a catalog row only opens the dialog. */
  it("opens the pre-install dialog instead of installing straight away", async () => {
    const { mutate } = await setup()
    await userEvent.click(screen.getByTestId("pi-catalog-install-pi-memory"))
    expect(screen.getByTestId("pi-install-dialog")).toBeInTheDocument()
    expect(mutate).not.toHaveBeenCalled()
  })

  it("installs at user scope after the dialog is confirmed", async () => {
    const { mutate } = await setup()
    await userEvent.click(screen.getByTestId("pi-catalog-install-pi-memory"))
    await userEvent.click(screen.getByTestId("pi-install-confirm"))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith({
        kind: "install",
        spec: "npm:pi-memory@0.4.2",
        scope: "user",
      })
    )
    expect(toastMock.success).toHaveBeenCalledWith("Installed pi-memory")
  })

  it("does not mutate when the dialog is cancelled", async () => {
    const { mutate } = await setup()
    await userEvent.click(screen.getByTestId("pi-catalog-install-pi-memory"))
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(mutate).not.toHaveBeenCalled()
    expect(screen.queryByTestId("pi-install-dialog")).not.toBeInTheDocument()
  })

  it("reports a failed install as an error", async () => {
    const mutate = jest.fn(async () => ({
      ok: false,
      plan: { strategy: "pi-cli" as const },
      error: "exited 1",
    }))
    await setup({ mutate })
    await userEvent.click(screen.getByTestId("pi-catalog-install-pi-memory"))
    await userEvent.click(screen.getByTestId("pi-install-confirm"))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("says a failed install gave no reason instead of ending on an empty colon", async () => {
    const mutate = jest.fn(async () => ({ ok: false, plan: { strategy: "pi-cli" as const } }))
    await setup({ mutate })
    await userEvent.click(screen.getByTestId("pi-catalog-install-pi-memory"))
    await userEvent.click(screen.getByTestId("pi-install-confirm"))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    const message = String(toastMock.error.mock.calls[0][0])
    expect(message).toContain("Pi reported no reason")
    expect(message).not.toMatch(/:\s*$/)
  })

  it("removes a package through the hook", async () => {
    const { mutate } = await setup({ user: ["npm:pi-memory@0.4.2"] })
    await userEvent.click(screen.getByRole("button", { name: /remove/i }))
    expect(mutate).not.toHaveBeenCalled()
    const review = screen.getByRole("alertdialog")
    expect(review).toHaveTextContent("/home/u/.pi/agent/settings.json")
    await userEvent.click(within(review).getByRole("button", { name: "Remove" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith({
        kind: "remove",
        spec: "npm:pi-memory@0.4.2",
        scope: "user",
      })
    )
  })

  it("discards a project removal when the workspace changes", async () => {
    const { mutate, navigate, snapshot } = await setup({ project: ["npm:pi-memory@0.4.2"] })
    await userEvent.click(screen.getByRole("button", { name: "Remove" }))
    expect(screen.getByRole("alertdialog")).toHaveTextContent("/repo/.pi/settings.json")
    mockWorkspaceRoot = "/elsewhere"
    mockResult = { ...mockResult, snapshot: { ...snapshot, projectCwd: mockWorkspaceRoot } }
    navigate("")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(mutate).not.toHaveBeenCalled()
  })

  it("reports a failed settings write with its details and no installation claim", async () => {
    const mutate = jest.fn(async () => ({
      ok: false,
      plan: { strategy: "settings-edit" },
      error: "read-only file",
    }))
    mockSearchParams = new URLSearchParams("piInstall=npm%3Api-memory%400.4.2")
    await setup({ cliAvailable: false, mutate })
    await userEvent.click(screen.getByRole("button", { name: "Save to settings" }))
    expect(toastMock.error).toHaveBeenCalledWith("Could not save pi-memory to Pi settings.", {
      description: "read-only file",
    })
  })

  it("excludes inert packages from overlap warnings without adding them back to a preset", async () => {
    await setup({
      user: [
        { source: "npm:@gotgenes/pi-permission-system@25.0.0", autoload: false },
        { source: "npm:@narumitw/pi-statusline@0.51.10", autoload: false },
      ],
    })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent("npm:@aliou/pi-guardrails@0.24.1")
    expect(dialog).not.toHaveTextContent("pi-statusline")
    expect(dialog).not.toHaveTextContent("This overlaps something you already have.")
  })

  it.each(["installed", "contributed", "reload"])(
    "serializes pane actions while a %s request is pending",
    async (owner) => {
      registerContributedPiPackage(
        { id: "latex", name: "LaTeX workbench", path: "pi" },
        { pluginId: "latex-workbench", installRoot: "/p/latex-workbench" }
      )
      const finished = Promise.withResolvers<void>()
      const setEnabled = jest.fn(async () => {
        await finished.promise
        return { ok: true }
      })
      mockContributionInstall.mockImplementation(async () => {
        await finished.promise
        return { ok: true }
      })
      const { mutate } = await setup({
        user: ["npm:pi-memory@0.4.2", "npm:pi-atelier@0.8.1"],
        setEnabled,
      })
      const contributed = within(screen.getByTestId("pi-contributed-group"))
      const install = (await contributed.findAllByRole("button", { name: "Install" }))[0]!
      const [first, second] = screen.getAllByRole("switch")
      const remove = screen.getAllByRole("button", { name: "Remove" })[0]!
      const reload = screen.getByRole("button", { name: "Reload" })
      const preset = screen.getByTestId("pi-preset-apply-starter")
      if (owner === "reload") {
        jest.mocked(mockResult.reload).mockReturnValueOnce(finished.promise)
        await userEvent.click(reload)
      } else await userEvent.click(owner === "installed" ? first! : install)
      try {
        expect(second).toBeDisabled()
        expect(remove).toBeDisabled()
        expect(install).toBeDisabled()
        expect(reload).toBeDisabled()
        expect(preset).toBeDisabled()
        await userEvent.click(second!)
        await userEvent.click(install)
        expect(setEnabled).toHaveBeenCalledTimes(owner === "installed" ? 1 : 0)
        expect(mockContributionInstall).toHaveBeenCalledTimes(owner === "contributed" ? 1 : 0)
        expect(mutate).not.toHaveBeenCalled()
      } finally {
        await act(async () => finished.resolve())
      }
      expect(second).toBeEnabled()
      expect(reload).toBeEnabled()
      expect(preset).toBeEnabled()
      expect(install).toBeEnabled()
    }
  )

  it("toggles a package to inert through the hook", async () => {
    const { setEnabled } = await setup({ user: ["npm:pi-memory@0.4.2"] })
    await userEvent.click(screen.getByRole("switch"))
    await waitFor(() =>
      expect(setEnabled).toHaveBeenCalledWith("npm:pi-memory@0.4.2", "user", false)
    )
  })

  it("releases the rest of the pane as soon as a contributed prepare prompt is declined", async () => {
    registerContributedPiPackage(
      {
        id: "latex",
        name: "LaTeX workbench",
        path: "pi",
        prepare: { program: "npm", args: ["ci"] },
      },
      { pluginId: "latex-workbench", installRoot: "/p/latex-workbench" }
    )
    const decision = jest.fn()
    mockContributionPrepare.mockImplementationOnce(async (_ref, { confirm }) => {
      const approved = await confirm({
        pluginId: "latex-workbench",
        commandLine: "npm ci",
        cwd: "/p/latex-workbench/pi",
        timeoutMs: 300000,
      })
      decision(approved)
      return { ok: false, code: "declined" }
    })
    const { setEnabled } = await setup({ user: ["npm:pi-memory@0.4.2"] })
    const toggle = screen.getByRole("switch")
    const reload = screen.getByRole("button", { name: "Reload" })
    await userEvent.click(await screen.findByRole("button", { name: "Prepare" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(toggle).toBeDisabled()
    expect(reload).toBeDisabled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(decision).toHaveBeenCalledTimes(1)
    expect(decision).toHaveBeenCalledWith(false)
    expect(mockContributionInstall).not.toHaveBeenCalled()
    expect(toggle).toBeEnabled()
    expect(reload).toBeEnabled()
    await userEvent.click(toggle)
    expect(setEnabled).toHaveBeenCalledTimes(1)
  })

  it("retains ownership while a preset writes its second entry and reloads", async () => {
    const second = Promise.withResolvers<void>()
    const reloaded = Promise.withResolvers<void>()
    const mutate = jest
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockImplementationOnce(async () => {
        await second.promise
        return { ok: true }
      })
    await setup({ mutate, user: ["npm:pi-memory@0.4.2"] })
    jest.mocked(mockResult.reload).mockReturnValueOnce(reloaded.promise)
    const toggle = screen.getByRole("switch")
    const reload = screen.getByRole("button", { name: "Reload" })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    await userEvent.click(screen.getByRole("button", { name: "Install" }))
    expect(mutate).toHaveBeenCalledTimes(2)
    expect(toggle).toBeDisabled()
    expect(reload).toBeDisabled()
    await act(async () => second.resolve())
    expect(mockResult.reload).toHaveBeenCalledTimes(1)
    expect(toggle).toBeDisabled()
    expect(reload).toBeDisabled()
    await act(async () => reloaded.resolve())
    expect(toggle).toBeEnabled()
    expect(reload).toBeEnabled()
  })

  it("drops a manual preset when its workspace changes during review", async () => {
    const { mutate, snapshot, navigate } = await setup()
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    expect(screen.getByRole("dialog")).toBeVisible()
    mockWorkspaceRoot = "/another-repo"
    mockResult = { ...mockResult, snapshot: { ...snapshot, projectCwd: mockWorkspaceRoot } }
    navigate("")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(mutate).not.toHaveBeenCalled()
  })

  it("keeps a failed read distinct from a missing CLI and allows retrying the active link", async () => {
    const link = "section=agent-packages&piInstall=npm%3Api-a"
    mockSearchParams = new URLSearchParams(link)
    const { mutate, snapshot, navigate } = await setup({ loading: true })
    mockResult = { ...mockResult, loading: false }
    navigate(link)
    expect(screen.getByRole("alert")).toHaveTextContent("Could not read packages")
    expect(screen.queryByTestId("pi-cli-missing")).not.toBeInTheDocument()
    expect(screen.queryByTestId("pi-stack-presets")).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(routerReplace).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(mockResult.reload).toHaveBeenCalledTimes(1)
    mockResult = { ...mockResult, snapshot }
    navigate(link)
    expect(screen.getByRole("dialog")).toHaveTextContent("npm:pi-a")
    expect(mutate).not.toHaveBeenCalled()
  })

  it("shows every planned command and can cancel a preset without starting any operation", async () => {
    const { mutate } = await setup()
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    expect(mutate).not.toHaveBeenCalled()
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent("npm:@aliou/pi-guardrails@0.24.1")
    expect(dialog).toHaveTextContent("npm:@narumitw/pi-statusline@0.51.10")
    expect(within(dialog).getAllByText(/pi install/)).toHaveLength(2)
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(mutate).not.toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("explains the settings-only preset and refreshes its snapshot just once", async () => {
    const mutate = jest.fn(async () => ({ ok: true, plan: { strategy: "settings-edit" } }))
    await setup({ cliAvailable: false, mutate })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    expect(mutate).not.toHaveBeenCalled()
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent("/home/u/.pi/agent/settings.json")
    expect(dialog).toHaveTextContent(/does not download anything/)
    await userEvent.click(within(dialog).getByRole("button", { name: "Save to settings" }))
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2))
    expect(mockResult.reload).toHaveBeenCalledTimes(1)
    expect(toastMock.success).toHaveBeenCalledWith(expect.stringMatching(/Recorded 2 packages/))
  })

  it("reports partial settings-only results without claiming an install", async () => {
    const mutate = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, plan: { strategy: "settings-edit" } })
      .mockResolvedValueOnce({ ok: true, plan: { strategy: "settings-edit" } })
    await setup({ cliAvailable: false, mutate })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    await userEvent.click(screen.getByRole("button", { name: "Save to settings" }))
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(expect.stringMatching(/Recorded 1 of 2/))
    )
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(mockResult.reload).toHaveBeenCalledTimes(1)
  })

  /**
   * Each `pi install` rewrites the same `settings.json`, so running a preset in
   * parallel would race and lose entries. The calls must be sequential.
   */
  it("applies a preset one package at a time", async () => {
    const order: string[] = []
    const mutate = jest.fn(async (request: { spec: string }) => {
      order.push(`start:${request.spec}`)
      await Promise.resolve()
      order.push(`end:${request.spec}`)
      return { ok: true, plan: { strategy: "pi-cli" as const } }
    })
    await setup({ mutate })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    expect(mutate).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Install" }))
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2))
    for (let i = 0; i < order.length; i += 2) {
      expect(order[i].replace("start:", "")).toBe(order[i + 1].replace("end:", ""))
    }
  })

  /** A partial result is reported as partial, never as success. */
  it("reports a partially-applied preset as an error", async () => {
    let calls = 0
    const mutate = jest.fn(async () => {
      calls += 1
      return { ok: calls === 1, plan: { strategy: "pi-cli" as const }, error: "boom" }
    })
    await setup({ mutate })
    await userEvent.click(screen.getByTestId("pi-preset-apply-starter"))
    expect(mutate).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Install" }))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  /**
   * ⌘K and the external-agent settings entry both land here with the spec in
   * the URL. The deep link chooses a package; it must never install one.
   */
  it("opens the pre-install gate for a spec staged in the URL", async () => {
    mockSearchParams = new URLSearchParams(
      "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
    )
    const { mutate } = await setup()
    expect(screen.getByTestId("pi-install-dialog")).toBeInTheDocument()
    expect(screen.getByText("npm:pi-memory@0.4.2")).toBeInTheDocument()
    expect(mutate).not.toHaveBeenCalled()
  })

  it("ignores a blank piInstall param", async () => {
    mockSearchParams = new URLSearchParams("piInstall=")
    await setup()
    expect(screen.queryByTestId("pi-install-dialog")).not.toBeInTheDocument()
  })

  it("keeps a cold install link staged until Pi has reported its CLI", async () => {
    const link = "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
    mockSearchParams = new URLSearchParams(link)
    const { navigate, mutate, snapshot } = await setup({ loading: true })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(routerReplace).not.toHaveBeenCalled()
    mockResult = { ...mockResult, snapshot, loading: false }
    navigate(link)
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent(/pi install/)
    expect(dialog).not.toHaveTextContent(/does not download anything/i)
    expect(mutate).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Install" }))
    expect(mutate).toHaveBeenCalledWith({
      kind: "install",
      scope: "user",
      spec: "npm:pi-memory@0.4.2",
    })
  })

  it("waits for the new workspace before offering a settings-only install for a newer link", async () => {
    mockSearchParams = new URLSearchParams("section=agent-packages&piInstall=npm%3Api-a")
    const mutate = jest.fn(async () => ({ ok: true, plan: { strategy: "settings-edit" } }))
    const { navigate, snapshot } = await setup({ mutate })
    expect(screen.getByRole("dialog")).toHaveTextContent(/pi install/)
    mockWorkspaceRoot = "/second"
    mockResult = { ...mockResult, loading: true }
    const link = "section=agent-packages&piInstall=npm%3Api-b"
    navigate(link)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(routerReplace).not.toHaveBeenCalled()
    mockResult = {
      ...mockResult,
      loading: false,
      snapshot: { ...snapshot, projectCwd: mockWorkspaceRoot, cli: { available: false } },
    }
    navigate(link)
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent("npm:pi-b")
    expect(dialog).toHaveTextContent(/does not download anything/i)
    expect(dialog).not.toHaveTextContent(/pi install/)
    expect(mutate).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Save to settings" }))
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ kind: "install", scope: "user", spec: "npm:pi-b" })
    expect(toastMock.success).toHaveBeenCalledWith(
      expect.stringContaining("Recorded pi-b in Pi's settings (User)")
    )
  })

  /** Otherwise a reload, or Back into this route, reopens what was dismissed. */
  it("strips the param and closes when the staged install is cancelled", async () => {
    mockSearchParams = new URLSearchParams(
      "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
    )
    await setup()
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByTestId("pi-install-dialog")).not.toBeInTheDocument()
    expect(routerReplace).toHaveBeenCalledWith("/plugins?section=agent-packages", { scroll: false })
  })

  it("strips the param after a staged install is confirmed", async () => {
    mockSearchParams = new URLSearchParams("piInstall=npm%3Api-memory%400.4.2")
    const { mutate } = await setup()
    await userEvent.click(screen.getByTestId("pi-install-confirm"))
    await waitFor(() => expect(mutate).toHaveBeenCalled())
    expect(routerReplace).toHaveBeenCalledWith("/plugins", { scroll: false })
    expect(screen.queryByTestId("pi-install-dialog")).not.toBeInTheDocument()
  })

  it("reopens the same install link after the dismissed URL has been cleaned", async () => {
    const link = "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
    mockSearchParams = new URLSearchParams(link)
    const { mutate, navigate } = await setup()
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    navigate(link)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    navigate("section=agent-packages")
    navigate(link)
    expect(screen.getByRole("dialog")).toHaveTextContent("npm:pi-memory@0.4.2")
    expect(mutate).not.toHaveBeenCalled()
    expect(routerReplace).toHaveBeenCalledTimes(1)
  })

  it("preserves other query changes when the active request finishes", async () => {
    const link = "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
    mockSearchParams = new URLSearchParams(link)
    const install = Promise.withResolvers<{ ok: true; plan: { strategy: "pi-cli" } }>()
    const { mutate, navigate } = await setup({ mutate: jest.fn(() => install.promise) })
    await userEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Install" })
    )
    navigate(`${link}&q=other`)
    expect(routerReplace).not.toHaveBeenCalled()
    await act(async () => install.resolve({ ok: true, plan: { strategy: "pi-cli" } }))
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(routerReplace).toHaveBeenCalledTimes(1)
    expect(routerReplace).toHaveBeenCalledWith("/plugins?section=agent-packages&q=other", {
      scroll: false,
    })
  })

  it.each(["new package", "same package again", "departure"])(
    "leaves a later navigation alone when an install finishes after %s",
    async (destination) => {
      const link = "section=agent-packages&piInstall=npm%3Api-memory%400.4.2"
      mockSearchParams = new URLSearchParams(link)
      const install = Promise.withResolvers<{ ok: true; plan: { strategy: "pi-cli" } }>()
      const { mutate, navigate, unmount } = await setup({ mutate: jest.fn(() => install.promise) })
      await userEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Install" })
      )
      expect(mutate).toHaveBeenCalledWith({
        kind: "install",
        spec: "npm:pi-memory@0.4.2",
        scope: "user",
      })
      if (destination === "departure") unmount()
      else if (destination === "same package again") {
        navigate("section=agent-packages")
        navigate(link)
      } else navigate("section=agent-packages&piInstall=npm%3Api-other")

      await act(async () => install.resolve({ ok: true, plan: { strategy: "pi-cli" } }))
      expect(toastMock.success).toHaveBeenCalledTimes(1)
      expect(mutate).toHaveBeenCalledTimes(1)
      expect(routerReplace).not.toHaveBeenCalled()
      if (destination !== "departure") {
        const dialog = screen.getByRole("dialog")
        expect(dialog).toHaveTextContent(
          destination === "new package" ? "npm:pi-other" : "npm:pi-memory@0.4.2"
        )
        expect(within(dialog).getByRole("button", { name: "Install" })).toBeEnabled()
      }
    }
  )

  it("opens the config editor for a package with reviewed defaults", async () => {
    await setup({ user: ["npm:@narumitw/pi-statusline@0.49.6"] })
    await userEvent.click(screen.getByRole("button", { name: /configure/i }))
    expect(screen.getByTestId("pi-config-editor")).toBeInTheDocument()
  })
})
