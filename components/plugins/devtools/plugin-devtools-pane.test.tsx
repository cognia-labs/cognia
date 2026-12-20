/**
 * @jest-environment jsdom
 */

import { act, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("./plugin-dev-session-workbench", () => ({
  PluginDevSessionWorkbench: () => <div data-testid="plugin-dev-session-workbench-stub" />,
}))
jest.mock("./manifest-validator", () => ({
  ManifestValidator: () => <div data-testid="manifest-validator-stub" />,
}))
jest.mock("./plugin-scaffold-card", () => ({
  PluginScaffoldCard: () => <div data-testid="plugin-scaffold-card-stub" />,
}))
jest.mock("./local-plugin-dropzone", () => ({
  LocalPluginDropzone: () => <div data-testid="local-plugin-dropzone-stub" />,
}))
jest.mock("./managed-ide/managed-ide-dev-mode-card", () => ({
  ManagedIdeDevModeCard: () => <div data-testid="managed-ide-dev-mode-card-stub" />,
}))
jest.mock("./api-audit-pane", () => ({
  ApiAuditPane: () => <div data-testid="api-audit-pane-stub" />,
}))
jest.mock("./lifecycle-pane", () => ({
  LifecyclePane: () => <div data-testid="lifecycle-pane-stub" />,
}))
jest.mock("./triggers-pane", () => ({
  TriggersPane: () => <div data-testid="triggers-pane-stub" />,
}))
jest.mock("../plugin-point-diagnostics-panel", () => ({
  PluginPointDiagnosticsPanel: () => <div data-testid="plugin-point-diagnostics-stub" />,
}))

import type { PluginDevtoolsView } from "@/stores/plugins"
import { usePluginsStore } from "@/stores/plugins"
import { PluginDevtoolsPane } from "./plugin-devtools-pane"

const ALL_STUBS = [
  "plugin-dev-session-workbench-stub",
  "manifest-validator-stub",
  "plugin-scaffold-card-stub",
  "local-plugin-dropzone-stub",
  "managed-ide-dev-mode-card-stub",
  "api-audit-pane-stub",
  "lifecycle-pane-stub",
  "triggers-pane-stub",
  "plugin-point-diagnostics-stub",
]

// Each surface has no other mount in the app: the file watcher and the
// hot-reload history ride inside the session workbench, Managed IDE Dev Mode
// holds the host switch, and the API audit reader is the only unsampled view
// of the audit ring. A view that drops one makes that tool unreachable.
const VIEW_STUBS: Record<PluginDevtoolsView, string[]> = {
  session: ["plugin-dev-session-workbench-stub"],
  manifest: ["manifest-validator-stub", "plugin-scaffold-card-stub", "local-plugin-dropzone-stub"],
  "managed-ide": ["managed-ide-dev-mode-card-stub"],
  diagnostics: [
    "api-audit-pane-stub",
    "lifecycle-pane-stub",
    "triggers-pane-stub",
    "plugin-point-diagnostics-stub",
  ],
}

beforeEach(() => {
  usePluginsStore.setState({ devtoolsView: "session" })
})

describe("PluginDevtoolsPane", () => {
  it.each(Object.entries(VIEW_STUBS))("renders exactly the %s view's tools", (view, expected) => {
    usePluginsStore.setState({ devtoolsView: view as PluginDevtoolsView })
    render(<PluginDevtoolsPane />)
    const pane = screen.getByTestId("plugin-devtools-pane")
    expect(pane).toHaveAttribute("data-view", view)
    for (const stub of ALL_STUBS) {
      if (expected.includes(stub)) expect(screen.getByTestId(stub)).toBeInTheDocument()
      else expect(screen.queryByTestId(stub)).not.toBeInTheDocument()
    }
  })

  it("puts every tool in some view", () => {
    const covered = new Set(Object.values(VIEW_STUBS).flat())
    expect([...covered].sort()).toEqual([...ALL_STUBS].sort())
  })

  it("names the region after the active view", () => {
    usePluginsStore.setState({ devtoolsView: "managed-ide" })
    render(<PluginDevtoolsPane />)
    expect(screen.getByRole("region", { name: "managed-ide" })).toBeInTheDocument()
  })

  it("lays the views out by the pane's own width, not the viewport's", () => {
    render(<PluginDevtoolsPane />)
    expect(screen.getByTestId("plugin-devtools-pane").className).toContain("@container")
  })

  it("follows a view change from the header", () => {
    render(<PluginDevtoolsPane />)
    expect(screen.getByTestId("plugin-dev-session-workbench-stub")).toBeInTheDocument()
    act(() => usePluginsStore.setState({ devtoolsView: "diagnostics" }))
    expect(screen.queryByTestId("plugin-dev-session-workbench-stub")).not.toBeInTheDocument()
    expect(screen.getByTestId("api-audit-pane-stub")).toBeInTheDocument()
  })
})
