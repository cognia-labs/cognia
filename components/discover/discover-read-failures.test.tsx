/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import type { HeldPluginCatalog } from "@/hooks/discover/use-held-plugin-catalogs"
import { GITHUB_RATE_LIMIT_MESSAGE } from "@/lib/plugin/package/github-source"

import { DiscoverReadFailures } from "./discover-read-failures"

const source = (over: Partial<HeldPluginCatalog> = {}): HeldPluginCatalog => ({
  id: "acme/hub",
  repoRef: "acme/hub",
  name: "Acme",
  error: "GitHub API 500",
  reading: false,
  ...over,
})

describe("<DiscoverReadFailures />", () => {
  it("renders nothing when everything was read", () => {
    const { container } = render(<DiscoverReadFailures categories={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("names every failed part with its reason", () => {
    render(
      <DiscoverReadFailures
        categories={[{ category: "mcpTools", reason: "table is corrupt" }]}
        sources={[source()]}
        sourcesFailure="sources are locked"
      />
    )
    expect(screen.getByText("MCP tools: table is corrupt")).toBeInTheDocument()
    expect(screen.getByText("Saved plugin sources: sources are locked")).toBeInTheDocument()
    expect(screen.getByText("acme/hub: GitHub API 500")).toBeInTheDocument()
  })

  it("words a known source failure and says when its last list is still shown", () => {
    render(
      <DiscoverReadFailures
        categories={[]}
        sources={[source({ error: GITHUB_RATE_LIMIT_MESSAGE, catalog: { entries: [] } as never })]}
      />
    )
    const item = screen.getByRole("listitem")
    expect(item).toHaveTextContent("hourly request limit")
    expect(item).toHaveTextContent("What it listed before is still shown.")
  })

  it("offers to read failed sources again, but not a category or while reading", () => {
    const onRetrySources = jest.fn()
    const { rerender } = render(
      <DiscoverReadFailures
        categories={[{ category: "skills", reason: "x" }]}
        onRetrySources={onRetrySources}
      />
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()

    rerender(
      <DiscoverReadFailures categories={[]} sources={[source()]} onRetrySources={onRetrySources} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Read these sources again" }))
    expect(onRetrySources).toHaveBeenCalledTimes(1)

    rerender(
      <DiscoverReadFailures
        categories={[]}
        sources={[source({ reading: true })]}
        onRetrySources={onRetrySources}
      />
    )
    expect(screen.getByRole("button")).toBeDisabled()
  })
})
