/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { usePluginsStore } from "@/stores/plugins"
import { PLUGIN_DEVTOOLS_VIEWS } from "../plugin-nav-config"
import { PluginDevtoolsHeader } from "./plugin-devtools-header"

beforeEach(() => {
  usePluginsStore.setState({ devtoolsView: "session" })
})

describe("PluginDevtoolsHeader", () => {
  it("renders one segment per workbench view, every one of them", () => {
    // Views carry no count, so the zero-count rule can never drop one.
    render(<PluginDevtoolsHeader />)
    for (const view of PLUGIN_DEVTOOLS_VIEWS) {
      expect(screen.getByTestId(`plugin-devtools-view-${view.value}`)).toBeInTheDocument()
    }
    expect(screen.getAllByTestId(/^plugin-devtools-view-/)).toHaveLength(
      PLUGIN_DEVTOOLS_VIEWS.length
    )
  })

  it("marks the store's active view as pressed", () => {
    usePluginsStore.setState({ devtoolsView: "managed-ide" })
    render(<PluginDevtoolsHeader />)
    expect(screen.getByTestId("plugin-devtools-view-managed-ide")).toHaveAttribute(
      "data-state",
      "on"
    )
    expect(screen.getByTestId("plugin-devtools-view-session")).toHaveAttribute("data-state", "off")
  })

  it("writes the picked view back to the store", () => {
    render(<PluginDevtoolsHeader />)
    fireEvent.click(screen.getByTestId("plugin-devtools-view-diagnostics"))
    expect(usePluginsStore.getState().devtoolsView).toBe("diagnostics")
  })

  it("keeps the active view when it is clicked again", () => {
    usePluginsStore.setState({ devtoolsView: "manifest" })
    render(<PluginDevtoolsHeader />)
    fireEvent.click(screen.getByTestId("plugin-devtools-view-manifest"))
    expect(usePluginsStore.getState().devtoolsView).toBe("manifest")
  })

  it("forwards the stacked phone layout", () => {
    render(<PluginDevtoolsHeader layout="stacked" />)
    expect(screen.getByTestId("plugin-devtools-toolbar")).toHaveAttribute("data-layout", "stacked")
  })

  it("does not render a search box", () => {
    render(<PluginDevtoolsHeader />)
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument()
  })
})
