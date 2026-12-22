/**
 * @jest-environment jsdom
 */

import type { ComponentProps } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

jest.mock("@/lib/plugin/core/vscode-loader", () => ({ isVscodeHostAvailable: () => false }))
const mockGetPlugin = jest.fn()
jest.mock("@/lib/plugin/package/marketplace", () => ({
  getPluginMarketplace: () => ({ getPlugin: mockGetPlugin }),
}))

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { PluginMarketplaceFavorites } from "./plugin-marketplace-favorites"

const entry = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `Name ${id}`, version: "1.0.0", type: "plugin", ...over }) as PluginMarketplaceEntry

type Props = ComponentProps<typeof PluginMarketplaceFavorites>
const onClearQuery = jest.fn()
const onClose = jest.fn()

async function renderView(over: Partial<Props> = {}) {
  render(
      <PluginMarketplaceFavorites
        held={[]}
        sources={{ sources: [], syncingIds: new Set() }}
        installed={[]}
        query=""
        origin="all"
        rankedKeys={null}
        renderEntry={(item) => <article>{item.name}</article>}
        onClearQuery={onClearQuery}
        onClose={onClose}
        {...over}
      />
  )
  await act(async () => undefined)
}
const favorite = (...entries: PluginMarketplaceEntry[]) =>
  entries.forEach((item) => usePluginMarketplaceStore.getState().toggleFavorite(item))

beforeEach(() => {
  jest.clearAllMocks()
  mockGetPlugin.mockResolvedValue(null)
  usePluginMarketplaceStore.getState().reset()
})

it("draws a live favorite with the caller's card", async () => {
  favorite(entry("pdf"))
  await renderView({ held: [entry("pdf")] })
  expect(screen.getByRole("article")).toHaveTextContent("Name pdf")
  expect(screen.queryByTestId("plugin-favorite-stand-in")).toBeNull()
})

it("says what became of each favorite it cannot show live, and where it was from", async () => {
  mockGetPlugin.mockImplementation(async (id: string) => {
    if (id === "down") throw new Error("offline")
    return null
  })
  favorite(
    entry("gone", { description: "Used to read PDF" }),
    entry("down"),
    entry("acme.lint", { type: "vscode-extension" }),
    entry("tool", { github: { owner: "acme", repo: "store" } })
  )
  await renderView()
  const cardOf = (name: string) =>
    screen.getByText(name).closest("[data-testid='plugin-favorite-stand-in']")
  expect(cardOf("Name gone")).toHaveTextContent(/Used to read PDF.*Unavailable.*Cognia registry/)
  expect(cardOf("Name down")).toHaveTextContent(/Couldn't check.*Refresh to try again/)
  expect(cardOf("Name acme.lint")).toHaveTextContent(/Can't run here.*Open VSX/)
  expect(cardOf("Name tool")).toHaveTextContent(/Unavailable.*acme\/store/)
})

it("removes an unavailable favorite", async () => {
  favorite(entry("gone"))
  await renderView()
  expect(screen.getByText("Unavailable")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Favorite Name gone", pressed: true }))
  expect(usePluginMarketplaceStore.getState().favorites).toEqual({})
  fireEvent.click(screen.getByRole("button", { name: "Show all plugins" }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it("says which empty it is", async () => {
  favorite(entry("pdf"))
  await renderView({ query: "zzz" })
  expect(screen.getByText("No plugins match “zzz”.")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
  expect(onClearQuery).toHaveBeenCalledTimes(1)
  await renderView({ origin: "builtin" })
  expect(screen.getByTestId("plugin-favorites-empty-source")).toBeInTheDocument()
})
