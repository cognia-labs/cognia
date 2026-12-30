/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import type { ContributedPiPackageView } from "@/hooks/plugins/use-contributed-pi-packages"
import type { UsePiPackagesResult } from "@/hooks/plugins/use-pi-packages"
import type { PiPackagesSnapshot } from "@/lib/pi-packages/host"
import { PiPackageResolutionError } from "@/lib/plugin/pi-packages/resolve"
import type { ResolvedContributedPiPackage } from "@/lib/plugin/pi-packages/resolve"
import type { PluginPiPackageDef } from "@cognia/plugin-contract/types/plugin/plugin-pi-package"
import messages from "@/i18n/messages/en.json"
import { ContributedPiPackageList } from "./contributed-pi-package-list"

let mockViews: ContributedPiPackageView[] = []
const mockRefresh = jest.fn()
jest.mock("@/hooks/plugins/use-contributed-pi-packages", () => ({
  useContributedPiPackages: () => ({ packages: mockViews, loading: false, refresh: mockRefresh }),
}))

const mockInstall = jest.fn()
const mockRemove = jest.fn()
const mockPrepare = jest.fn()
jest.mock("@/lib/plugin/pi-packages/operations", () => {
  const actual = jest.requireActual("@/lib/plugin/pi-packages/operations")
  return {
    ...actual,
    installPiPackage: (...args: unknown[]) => mockInstall(...args),
    removePiPackage: (...args: unknown[]) => mockRemove(...args),
    preparePiPackage: (...args: unknown[]) => mockPrepare(...args),
  }
})
jest.mock("@/hooks/plugins/use-plugin-display-name", () => ({
  usePluginDisplayName: (id: string | null) =>
    id === "latex-workbench" ? "Pi LaTeX Workbench" : (id ?? ""),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
const toastMock = jest.requireMock("sonner").toast as { success: jest.Mock; error: jest.Mock }

const ROOT = "/p/latex-workbench"
const DIR = `${ROOT}/pi`
const REF = "latex-workbench/latex" as const
const TEST_ID = "contributed-pi-package-latex-workbench-latex"

const DEF: PluginPiPackageDef = {
  id: "latex",
  name: "LaTeX workbench",
  description: "Compile LaTeX",
  path: "pi",
  minPiVersion: "0.85.1",
  prepare: { program: "npm", args: ["ci"], marker: "pi/m" },
  hostedSession: {
    extensions: ["pi/latex.ts"],
    tools: ["latex_compile"],
    controlsSession: true,
  },
}

function view(
  overrides: Partial<ResolvedContributedPiPackage> = {},
  def: PluginPiPackageDef = DEF
): ContributedPiPackageView {
  return {
    entry: { def, installRoot: ROOT, pluginId: "latex-workbench", ref: REF },
    resolved: {
      ref: REF,
      pluginId: "latex-workbench",
      def,
      pluginRoot: ROOT,
      packageDir: DIR,
      markerPath: `${ROOT}/pi/m`,
      prepareState: "prepared",
      hosted: Boolean(def.hostedSession),
      extensions: [`${ROOT}/pi/latex.ts`],
      env: {},
      tools: def.hostedSession?.tools ?? [],
      controlsSession: def.hostedSession?.controlsSession === true,
      minPiVersion: def.minPiVersion,
      ...overrides,
    },
    error: null,
  }
}

function pi(
  options: { cli?: boolean; version?: string; user?: string[]; cwd?: string | null } = {}
) {
  const snapshot: PiPackagesSnapshot = {
    user: { packages: options.user ?? [], unparseable: false, missing: false, warnings: [] },
    project: { packages: [], unparseable: false, missing: false, warnings: [] },
    cli: { available: options.cli ?? true, version: options.version ?? "0.85.1" },
    projectCwd: options.cwd === undefined ? "/work" : options.cwd,
    userBaseDir: "/home/me/.pi/agent",
  }
  const reload = jest.fn(async () => undefined)
  return {
    loading: false,
    snapshot,
    resolved: [],
    budget: { total: 0, measured: 0, unmeasured: 0, items: [] },
    overlaps: [],
    discouraged: [],
    piMissing: false,
    warnings: [],
    projectPath: null,
    reload,
    mutate: jest.fn(),
    setEnabled: jest.fn(),
  } as unknown as UsePiPackagesResult
}

function renderList(piResult: UsePiPackagesResult, pluginId?: string) {
  const list = (result: UsePiPackagesResult) => (
    <NextIntlClientProvider locale="en" messages={messages}>
      <ContributedPiPackageList pi={result} pluginId={pluginId} />
    </NextIntlClientProvider>
  )
  const rendered = render(list(piResult))
  return { ...rendered, update: (result: UsePiPackagesResult) => rendered.rerender(list(result)) }
}

const preparePlan = {
  ref: REF,
  pluginId: "latex-workbench",
  packageId: "latex",
  program: "npm",
  args: ["ci"],
  cwd: DIR,
  timeoutMs: 300_000,
  commandLine: "npm ci",
}

beforeEach(() => {
  mockViews = [view()]
  mockInstall.mockReset()
  mockRemove.mockReset()
  mockPrepare.mockReset()
  mockRefresh.mockReset()
  toastMock.success.mockReset()
  toastMock.error.mockReset()
})

describe("ContributedPiPackageList", () => {
  it("renders nothing without contributed packages", () => {
    mockViews = []
    const { container } = renderList(pi())
    expect(container).toBeEmptyDOMElement()
  })

  it("shows path, version, prepare state, scopes, hosted tools and the controlsSession warning", () => {
    renderList(pi({ user: [DIR] }))
    const row = screen.getByTestId(TEST_ID)
    expect(within(row).getByText("LaTeX workbench")).toBeInTheDocument()
    expect(within(row).getByText("From Pi LaTeX Workbench")).toBeInTheDocument()
    expect(within(row).getByText(DIR)).toBeInTheDocument()
    expect(screen.getByTestId(`${TEST_ID}-min-version`)).toHaveTextContent("Pi ≥ 0.85.1")
    expect(screen.getByTestId(`${TEST_ID}-prepare-state`)).toHaveTextContent("Prepared")
    // Installed in user scope (matched by Pi identity), not in project scope.
    expect(screen.getByTestId(`${TEST_ID}-remove-user`)).toBeInTheDocument()
    expect(screen.getByTestId(`${TEST_ID}-install-project`)).toBeInTheDocument()
    expect(screen.getByTestId(`${TEST_ID}-hosted`)).toHaveTextContent("latex_compile")
    expect(screen.getByTestId(`${TEST_ID}-controls-session`)).toBeInTheDocument()
  })

  it("hides the plugin badge when narrowed to one plugin", () => {
    renderList(pi(), "latex-workbench")
    expect(screen.queryByText("From Pi LaTeX Workbench")).not.toBeInTheDocument()
  })

  it("offers retry in plugin detail on a failed read and waits for real CLI availability", async () => {
    const user = userEvent.setup()
    const failed = { ...pi(), snapshot: null }
    const { update } = renderList(failed, "latex-workbench")
    expect(screen.queryAllByRole("button", { name: "Install" })).toHaveLength(0)
    expect(screen.queryByText(/Pi isn't reachable/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(failed.reload).toHaveBeenCalledTimes(1)
    update({ ...failed, loading: true })
    expect(screen.getByText("Checking package status…")).toBeVisible()
    expect(screen.queryByRole("button", { name: /prepare/i })).not.toBeInTheDocument()
    expect(mockInstall).not.toHaveBeenCalled()
    update(pi({ cli: false }))
    expect(screen.getByText(/Pi isn't reachable/)).toBeVisible()
    expect(screen.getAllByRole("button", { name: "Install" })[0]).toBeEnabled()
  })

  it.each(["workspace", "reload", "unmount", "unregister", "replacement"])(
    "declines a pending prepare prompt on %s",
    async (change) => {
      const user = userEvent.setup()
      const answer = jest.fn()
      mockPrepare.mockImplementationOnce(async (_ref, { confirm }) => {
        const approved = await confirm(preparePlan)
        answer(approved)
        return approved ? { ok: true } : { ok: false, code: "declined" }
      })
      const current = pi()
      const { update, unmount } = renderList(current)
      await user.click(screen.getByRole("button", { name: "Run prepare again" }))
      expect(await screen.findByRole("alertdialog")).toBeVisible()
      update({ ...current })
      expect(answer).not.toHaveBeenCalled()
      if (change === "unmount") unmount()
      else if (change === "unregister") {
        mockViews = []
        update(current)
      } else if (change === "replacement") {
        mockViews = [view({}, { ...DEF, prepare: { program: "pnpm", args: ["install"] } })]
        update(current)
      } else if (change === "reload") update({ ...current, loading: true, snapshot: null })
      else update(pi({ cwd: "/other" }))
      await act(async () => {})
      expect(answer).toHaveBeenCalledWith(false)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(mockInstall).not.toHaveBeenCalled()
      expect(toastMock.success).not.toHaveBeenCalled()
      if (change === "workspace") {
        expect(screen.getByRole("button", { name: "Run prepare again" })).toBeEnabled()
      }
    }
  )

  it("retains the same pending request when an unrelated registry update recomputes rows", async () => {
    const user = userEvent.setup()
    const answer = jest.fn()
    mockPrepare.mockImplementationOnce(async (_ref, { confirm }) => {
      const approved = await confirm(preparePlan)
      answer(approved)
      return approved ? { ok: true } : { ok: false, code: "declined" }
    })
    const current = pi()
    const { update } = renderList(current)
    await user.click(screen.getByRole("button", { name: "Run prepare again" }))
    expect(await screen.findByRole("alertdialog")).toBeVisible()
    mockViews = [view()]
    update(current)
    await user.click(screen.getByRole("button", { name: "Run" }))
    expect(answer).toHaveBeenCalledWith(true)
    expect(mockPrepare).toHaveBeenCalledTimes(1)
  })

  it("does not open a late prepare prompt after its workspace read has been replaced", async () => {
    const user = userEvent.setup()
    const planned = Promise.withResolvers<void>()
    const answer = jest.fn()
    mockPrepare.mockImplementationOnce(async (_ref, { confirm }) => {
      await planned.promise
      answer(await confirm(preparePlan))
      return { ok: false, code: "declined" }
    })
    const { update } = renderList(pi())
    await user.click(screen.getByRole("button", { name: "Run prepare again" }))
    update(pi())
    await act(async () => planned.resolve())
    expect(answer).toHaveBeenCalledWith(false)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it.each(["workspace", "unmount"])(
    "skips the follow-up install after %s while the approved preparation finishes",
    async (change) => {
      const user = userEvent.setup()
      const finished = Promise.withResolvers<void>()
      mockInstall
        .mockResolvedValueOnce({ ok: false, code: "needs-prepare" })
        .mockResolvedValueOnce({ ok: true })
      mockPrepare.mockImplementationOnce(async (_ref, { confirm }) => {
        if (!(await confirm(preparePlan))) return { ok: false, code: "declined" }
        await finished.promise
        return { ok: true }
      })
      const current = pi()
      const { update, unmount } = renderList(current)
      await user.click(screen.getAllByRole("button", { name: "Install" })[1]!)
      expect(mockInstall).toHaveBeenCalledWith(
        REF,
        "project",
        expect.objectContaining({ cwd: "/work" })
      )
      await user.click(await screen.findByRole("button", { name: "Run" }))
      if (change === "unmount") unmount()
      else update(pi({ cwd: "/other" }))
      await act(async () => finished.resolve())
      expect(mockInstall).toHaveBeenCalledTimes(1)
      expect(current.reload).not.toHaveBeenCalled()
      expect(toastMock.success).not.toHaveBeenCalled()
    }
  )

  it("stops after one approved preparation if the package still needs preparation", async () => {
    const user = userEvent.setup()
    mockInstall.mockResolvedValue({ ok: false, code: "needs-prepare" })
    mockPrepare.mockImplementation(async (_ref, { confirm }) => ({
      ok: await confirm(preparePlan),
    }))
    renderList(pi())
    await user.click(screen.getAllByRole("button", { name: "Install" })[0]!)
    await user.click(await screen.findByRole("button", { name: "Run" }))
    expect(mockInstall).toHaveBeenCalledTimes(2)
    expect(mockPrepare).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(toastMock.error).toHaveBeenCalledWith(
      expect.stringContaining("Run the prepare step first."),
      expect.anything()
    )
  })

  it("flags an unmet minPiVersion and the degraded settings-edit path", () => {
    renderList(pi({ cli: false, version: "0.84.0" }))
    expect(screen.getByTestId(`${TEST_ID}-min-version`)).toHaveTextContent(
      "Needs Pi 0.85.1 or newer"
    )
    expect(screen.getByTestId("contributed-pi-packages-degraded")).toBeInTheDocument()
  })

  it("shows a typed refusal instead of actions", () => {
    mockViews = [
      {
        ...view(),
        resolved: null,
        error: new PiPackageResolutionError("not-on-disk", REF, "builtin"),
      },
    ]
    renderList(pi())
    expect(screen.getByTestId(`${TEST_ID}-error`)).toHaveTextContent(
      "built-in plugins can't ship Pi packages"
    )
    expect(screen.queryByTestId(`${TEST_ID}-install-user`)).not.toBeInTheDocument()
  })

  it("marks an install-only package and disables project scope without a workspace", () => {
    mockViews = [view({}, { ...DEF, hostedSession: undefined })]
    renderList(pi({ cwd: null }))
    expect(screen.getByText("Install only")).toBeInTheDocument()
    expect(screen.getByTestId(`${TEST_ID}-install-project`)).toBeDisabled()
  })

  it("installs with the snapshot's workspace and CLI, then reloads", async () => {
    const user = userEvent.setup()
    const piResult = pi()
    mockInstall.mockResolvedValue({ ok: true, plan: { strategy: "pi-cli" } })
    renderList(piResult)
    await user.click(screen.getByTestId(`${TEST_ID}-install-user`))
    await waitFor(() => expect(piResult.reload).toHaveBeenCalled())
    expect(mockInstall).toHaveBeenCalledWith(REF, "user", {
      cwd: "/work",
      cli: { available: true, version: "0.85.1" },
    })
    expect(toastMock.success).toHaveBeenCalledWith("Installed LaTeX workbench (User)")
  })

  it.each(["install", "remove"])("uses the relocated Pi profile for %s", async (kind) => {
    const user = userEvent.setup()
    const current = pi({ user: kind === "remove" ? [DIR] : [], version: "1.10.0" })
    const agentDir = "/work/relocated Pi profile"
    const mutate = kind === "remove" ? mockRemove : mockInstall
    mutate.mockResolvedValueOnce({ ok: true })
    renderList({ ...current, relocatedAgentDir: agentDir }, "latex-workbench")
    const name = kind === "remove" ? "Remove" : "Install"
    await user.click(screen.getAllByRole("button", { name })[0]!)
    if (kind === "remove") {
      expect(mutate).not.toHaveBeenCalled()
      await user.click(screen.getByRole("button", { name: "Remove" }))
    }
    expect(mutate).toHaveBeenCalledWith(REF, "user", {
      cwd: "/work",
      cli: { available: true, version: "1.10.0" },
      agentDir,
    })
    expect(current.reload).toHaveBeenCalledTimes(1)
  })

  it("says when the install only recorded intent", async () => {
    const user = userEvent.setup()
    mockInstall.mockResolvedValue({ ok: true, degradedReason: "pi-unavailable" })
    renderList(pi({ cli: false }))
    await user.click(screen.getByTestId(`${TEST_ID}-install-user`))
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        expect.stringContaining("Pi loads it on its next launch")
      )
    )
  })

  it("removes from a scope and reports failures with the localized reason", async () => {
    const user = userEvent.setup()
    mockRemove.mockResolvedValue({ ok: false, code: "execution-failed", error: "exit 1" })
    renderList(pi({ user: [DIR] }))
    await user.click(screen.getByTestId(`${TEST_ID}-remove-user`))
    expect(mockRemove).not.toHaveBeenCalled()
    const dialog = screen.getByRole("alertdialog", { name: "Remove LaTeX workbench?" })
    expect(dialog).toHaveTextContent("User")
    expect(dialog).toHaveTextContent(DIR)
    expect(dialog).toHaveTextContent("/home/me/.pi/agent/settings.json")
    await user.click(within(dialog).getByRole("button", { name: "Remove" }))
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Couldn't remove LaTeX workbench: The operation failed.",
        { description: "exit 1" }
      )
    )
    expect(mockRemove).toHaveBeenCalledWith(REF, "user", expect.anything())
  })

  it("drops a filtered project removal after cancellation or switching workspaces", async () => {
    const user = userEvent.setup()
    mockRemove.mockResolvedValue({ ok: true })
    const current = pi()
    current.snapshot!.project.packages = [{ source: DIR, extensions: ["./one.ts"] }]
    const { update } = renderList(current, "latex-workbench")
    await user.click(screen.getByRole("button", { name: "Remove" }))
    const review = screen.getByRole("alertdialog")
    expect(review).toHaveTextContent("/work/.pi/settings.json")
    expect(review).toHaveTextContent("./one.ts")
    await user.click(within(review).getByRole("button", { name: "Cancel" }))
    expect(mockRemove).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Remove" }))
    const changed = pi({ cwd: "/other" })
    changed.snapshot!.project.packages = [DIR]
    update(changed)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(mockRemove).not.toHaveBeenCalled()
  })

  it("labels each scope through one localized message", () => {
    renderList(pi({ user: [DIR] }))
    expect(screen.getByText("User: Installed")).toBeInTheDocument()
    expect(screen.getByText("Project: Not installed")).toBeInTheDocument()
  })

  it("explains a failed prepare with the program and exit code, and shows its output", async () => {
    const user = userEvent.setup()
    mockPrepare.mockResolvedValue({
      ok: false,
      code: "exit-code",
      exitCode: 2,
      output: "npm ERR! missing script",
      error: "`npm ci` exited 2.",
      plan: {
        ref: REF,
        pluginId: "latex-workbench",
        packageId: "latex",
        program: "npm",
        args: ["ci"],
        cwd: DIR,
        timeoutMs: 300_000,
        commandLine: "npm ci",
      },
    })
    renderList(pi())
    await user.click(screen.getByTestId(`${TEST_ID}-prepare`))
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Couldn't prepare LaTeX workbench: The prepare step (npm) exited with code 2.",
        { description: "npm ERR! missing script" }
      )
    )
  })

  it("shows the exact command before preparing, and runs only on confirm", async () => {
    const user = userEvent.setup()
    mockPrepare.mockImplementation(
      async (_ref: string, options: { confirm: (plan: unknown) => Promise<boolean> }) => {
        const approved = await options.confirm({
          ref: REF,
          pluginId: "latex-workbench",
          packageId: "latex",
          program: "npm",
          args: ["ci"],
          cwd: DIR,
          timeoutMs: 300_000,
          commandLine: "npm ci",
        })
        return approved ? { ok: true } : { ok: false, code: "declined" }
      }
    )
    renderList(pi())
    await user.click(screen.getByTestId(`${TEST_ID}-prepare`))
    expect(await screen.findByTestId("pi-package-prepare-command")).toHaveTextContent("npm ci")
    // The plugin is named, not its id.
    expect(screen.getByTestId("pi-package-prepare-dialog")).toHaveTextContent(
      "Pi LaTeX Workbench needs to install"
    )
    expect(
      within(screen.getByTestId("pi-package-prepare-dialog")).getByText(DIR)
    ).toBeInTheDocument()
    await user.click(screen.getByTestId("pi-package-prepare-confirm"))
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Prepared LaTeX workbench"))
    expect(mockRefresh).toHaveBeenCalled()
  })

  it("does nothing further when the prepare dialog is cancelled", async () => {
    const user = userEvent.setup()
    mockPrepare.mockImplementation(
      async (_ref: string, options: { confirm: (plan: unknown) => Promise<boolean> }) => {
        const approved = await options.confirm({
          ref: REF,
          pluginId: "latex-workbench",
          packageId: "latex",
          program: "npm",
          args: ["ci"],
          cwd: DIR,
          timeoutMs: 300_000,
          commandLine: "npm ci",
        })
        return approved ? { ok: true } : { ok: false, code: "declined" }
      }
    )
    renderList(pi())
    await user.click(screen.getByTestId(`${TEST_ID}-prepare`))
    await user.click(await screen.findByText("Cancel"))
    await waitFor(() => expect(mockPrepare).toHaveBeenCalled())
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it("explains an output limit stop and does not resume the pending install", async () => {
    const user = userEvent.setup()
    mockViews = [view({ prepareState: "missing" })]
    mockInstall.mockResolvedValueOnce({ ok: false, code: "needs-prepare", prepareState: "missing" })
    mockPrepare.mockResolvedValueOnce({
      ok: false,
      code: "output-limit",
      plan: { program: "npm" },
      output: "partial",
    })
    renderList(pi())
    await user.click(screen.getByTestId(`${TEST_ID}-install-user`))
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "The prepare step (npm) stopped because its output exceeded the limit."
        ),
        { description: "partial" }
      )
    )
    expect(mockInstall).toHaveBeenCalledTimes(1)
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("offers prepare when install needs it, then finishes the install", async () => {
    const user = userEvent.setup()
    mockViews = [view({ prepareState: "missing" })]
    mockInstall
      .mockResolvedValueOnce({ ok: false, code: "needs-prepare", prepareState: "missing" })
      .mockResolvedValueOnce({ ok: true, plan: { strategy: "pi-cli" } })
    mockPrepare.mockImplementation(
      async (_ref: string, options: { confirm: (plan: unknown) => Promise<boolean> }) => {
        await options.confirm({
          ref: REF,
          pluginId: "latex-workbench",
          packageId: "latex",
          program: "npm",
          args: ["ci"],
          cwd: DIR,
          timeoutMs: 300_000,
          commandLine: "npm ci",
        })
        return { ok: true }
      }
    )
    renderList(pi())
    await user.click(screen.getByTestId(`${TEST_ID}-install-user`))
    expect(
      await screen.findByText("The package is installed into Pi after this step succeeds.")
    ).toBeInTheDocument()
    await user.click(screen.getByTestId("pi-package-prepare-confirm"))
    await waitFor(() => expect(mockInstall).toHaveBeenCalledTimes(2))
    expect(toastMock.success).toHaveBeenCalledWith("Installed LaTeX workbench (User)")
  })
})
