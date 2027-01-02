/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))
const request = jest.fn()
const retry = jest.fn()
jest.mock("./use-cogset-switch", () => ({
  useCogsetSwitch: () => ({ request, retry, element: null }),
}))
jest.mock("./cogset-editor-dialog", () => ({
  CogsetEditorDialog: ({ mode }: { mode: { kind: string } | null }) =>
    mode ? <div data-testid="editor">{mode.kind}</div> : null,
}))
jest.mock("./cogset-manager-dialog", () => ({
  CogsetManagerDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="manager" /> : null,
}))
jest.mock("./cogset-delete-dialog", () => ({ CogsetDeleteDialog: () => null }))
const cogpackPick = jest.fn()
jest.mock("@/components/plugins/cogpacks/use-cogpack-import", () => ({
  useCogpackImport: () => ({ pick: cogpackPick, element: null }),
}))
jest.mock("@/components/plugins/cogpacks/cogpack-export-dialog", () => ({
  CogpackExportDialog: ({ cogset }: { cogset: { id: string } | null }) =>
    cogset ? <div data-testid="export-dialog">{cogset.id}</div> : null,
}))

import type { CogsetsView } from "@/hooks/plugins/use-cogsets"
import type { CogsetRow } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

const writing: CogsetRow = {
  id: "w",
  name: "Writing",
  members: [{ pluginId: "a" }],
  source: { kind: "manual" },
  createdAt: 1,
  updatedAt: 1,
}
const dev: CogsetRow = {
  id: "d",
  name: "Dev",
  members: [],
  source: { kind: "manual" },
  lastApplied: { status: "partial", at: 1, outcomes: [] },
  createdAt: 1,
  updatedAt: 1,
}
let view: CogsetsView
let lifecycles: Record<string, string> = {}
jest.mock("@/hooks/plugins/use-cogsets", () => ({
  useCogsets: () => view,
  useCogsetDisplayName: () => (c: { name: string }) => c.name,
  useInstalledPluginSummaries: () => ({
    plugins: [],
    byId: new Map(
      Object.entries(lifecycles).map(([id, actual]) => [
        id,
        { name: id, row: { lifecycle: { actual } } },
      ])
    ),
    loading: false,
  }),
}))

import { fireEvent, render as rtlRender, screen } from "@testing-library/react"
import type { ReactElement } from "react"
import { TooltipProvider } from "@/components/ui/tooltip"

import { CogsetSwitcher } from "./cogset-switcher"

// The trigger carries a tooltip; the app mounts one provider at the runtime.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

function open() {
  fireEvent.pointerDown(screen.getByTestId("cogset-switcher"), { button: 0, ctrlKey: false })
}

beforeEach(() => {
  jest.clearAllMocks()
  lifecycles = {}
  view = {
    cogsets: [dev, writing],
    state: { id: "host", alwaysOn: [], appliedCogsetId: "d", globalCogsetId: "d", updatedAt: 1 },
    applied: dev,
    effective: { cogset: dev, source: "global" },
    workspaceCogset: undefined,
    activeWorkspaceId: null,
    mirrored: false,
    loading: false,
  }
})

describe("CogsetSwitcher", () => {
  it("shows the effective cogset and a partial badge", () => {
    render(<CogsetSwitcher />)
    const trigger = screen.getByTestId("cogset-switcher")
    expect(trigger.textContent).toContain("Dev")
    expect(trigger.textContent).toContain("partial")
    expect(trigger.getAttribute("aria-label")).toBe('aria:{"name":"Dev"}')
  })

  it("marks a cogset whose plugins wait for a service until they start (C02)", () => {
    const waiting: CogsetRow = {
      ...dev,
      lastApplied: {
        status: "partial",
        at: 1,
        outcomes: [
          { pluginId: "m", action: "enable", ok: false, reason: "waiting-for-service", serviceId: "s" },
        ],
      },
    }
    view = { ...view, applied: waiting, effective: { cogset: waiting, source: "global" } }
    lifecycles = { m: "waiting" }
    const { rerender } = render(<CogsetSwitcher />)
    const badges = () => screen.getByTestId("cogset-switcher").textContent
    expect(badges()).toContain("waiting")
    expect(badges()).not.toContain("partial")
    lifecycles = { m: "active" }
    rerender(<CogsetSwitcher />)
    expect(badges()).not.toContain("waiting")
    expect(badges()).not.toContain("partial")
  })

  it("shows how many plugins the running cogset holds and draws a menu chevron", () => {
    render(<CogsetSwitcher />)
    const trigger = screen.getByTestId("cogset-switcher")
    expect(screen.getByTestId("cogset-switcher-count")).toHaveTextContent(
      String(view.effective!.cogset.members.length)
    )
    expect(trigger.querySelector("svg.lucide-chevron-down")).not.toBeNull()
    // The noun only shows where the header has room for it.
    expect(screen.getByTestId("cogset-switcher-noun").className).toContain(
      "@2xl/feature-header:inline"
    )
  })

  it("marks a session override and a workspace binding", () => {
    view = { ...view, effective: { cogset: writing, source: "session" } }
    const { rerender } = render(<CogsetSwitcher />)
    expect(screen.getByTestId("cogset-switcher").textContent).toContain("scopeSession")
    view = { ...view, effective: { cogset: writing, source: "workspace" } }
    rerender(<CogsetSwitcher />)
    expect(screen.getByTestId("cogset-switcher").textContent).toContain("scopeWorkspace")
  })

  it("switches to another cogset and ignores the one already running", () => {
    render(<CogsetSwitcher />)
    open()
    fireEvent.click(screen.getByTestId("cogset-option-d"))
    expect(request).not.toHaveBeenCalled()
    open()
    fireEvent.click(screen.getByTestId("cogset-option-w"))
    expect(request).toHaveBeenCalledWith(writing)
  })

  it("opens the editor and the manager, and shows a pending switch", () => {
    view = {
      ...view,
      state: { ...view.state!, pending: { cogsetId: "w", reason: "runs-in-flight", since: 1 } },
    }
    render(<CogsetSwitcher />)
    expect(screen.getByTestId("cogset-switcher").textContent).toContain(
      'pending:{"name":"Writing"}'
    )
    open()
    expect(screen.getByTestId("cogset-pending").textContent).toBe(
      'pendingDetail:{"name":"Writing"}'
    )
    fireEvent.click(screen.getByText("new"))
    expect(screen.getByTestId("editor").textContent).toBe("create")
    open()
    fireEvent.click(screen.getByText("saveCurrent"))
    expect(screen.getByTestId("editor").textContent).toBe("save-current")
    open()
    fireEvent.click(screen.getByTestId("cogset-manage"))
    expect(screen.getByTestId("manager")).toBeTruthy()
  })

  it("imports a cogpack and exports the effective cogset", () => {
    render(<CogsetSwitcher />)
    open()
    fireEvent.click(screen.getByTestId("cogpack-import-item"))
    expect(cogpackPick).toHaveBeenCalled()
    open()
    fireEvent.click(screen.getByTestId("cogpack-export-item"))
    expect(screen.getByTestId("export-dialog").textContent).toBe("d")
  })

  it("offers switching only on a mirrored client", () => {
    view = { ...view, mirrored: true }
    render(<CogsetSwitcher />)
    open()
    expect(screen.queryByText("new")).toBeNull()
    expect(screen.getByText("mirroredHint")).toBeTruthy()
    expect(screen.queryByTestId("cogpack-import-item")).toBeNull()
  })
})
