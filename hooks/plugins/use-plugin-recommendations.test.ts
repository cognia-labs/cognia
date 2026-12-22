/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

const mockUsage = jest.fn()
jest.mock("@/lib/plugin/telemetry/query", () => ({
  listPluginUsageSummaries: (range: string) => mockUsage(range),
}))
let mockProfile = "tauri"
jest.mock("./use-plugin-runtime-profile", () => ({ usePluginRuntimeProfile: () => mockProfile }))

import type { PluginRow } from "@/lib/db/plugin-types"
import { useAccountStore } from "@/stores/account/account-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import type { PluginMarketplaceEntry } from "./use-plugin-marketplace"
import { MAX_RECOMMENDATIONS, usePluginRecommendations } from "./use-plugin-recommendations"

const entry = (id: string, manifest: Record<string, unknown> = {}, capabilities = ["media"]) =>
  ({
    id,
    name: id,
    version: "1.0.0",
    type: "plugin",
    manifest: { id, type: "frontend", capabilities, ...manifest },
  }) as unknown as PluginMarketplaceEntry
const row = (id: string, capabilities = ["media"]) =>
  ({ id, name: `Row ${id}`, capabilities, manifest: {} }) as unknown as PluginRow
const usage = (pluginId: string, tool: number) => ({
  pluginId,
  calls: tool,
  failures: 0,
  byChannel: { tool, api: 0, command: 0 },
  lastActiveHour: 0,
})

const INSTALLED = [row("used")]

beforeEach(() => {
  mockProfile = "tauri"
  mockUsage.mockReset().mockResolvedValue([usage("used", 40)])
  usePluginMarketplaceStore.getState().reset()
  act(() => useAccountStore.setState({ unlockedAccountId: "alice" }))
})

const render = (entries: PluginMarketplaceEntry[], installed: PluginRow[] | undefined = INSTALLED) =>
  renderHook((props) => usePluginRecommendations(props), {
    initialProps: { entries, installed } as Parameters<typeof usePluginRecommendations>[0],
  })
const ids = (view: ReturnType<typeof render>) =>
  view.result.current.recommended.map(({ entry }) => entry.id)

it("suggests entries at hand once, with the used plugin behind them", async () => {
  const photo = entry("photo")
  const view = render([photo, entry("chat", {}, ["themes"]), photo])
  await waitFor(() => expect(ids(view)).toEqual(["photo"]))
  expect(mockUsage).toHaveBeenCalledWith("30d")
  expect(view.result.current.recommended[0]).toMatchObject({
    recommendation: { capability: "media", usedRuns: 40 },
    usedPlugin: { id: "used", name: "Row used" },
  })
})

it("shows nothing without history, while plugins load, or when usage cannot be read", async () => {
  mockUsage.mockResolvedValue([])
  const view = render([entry("photo")])
  await act(async () => undefined)
  expect(view.result.current).toEqual({ recommended: [], hiddenKeys: [] })

  mockUsage.mockResolvedValue([usage("used", 40)])
  const loading = renderHook(() =>
    usePluginRecommendations({ entries: [entry("photo")], installed: undefined })
  )
  await act(async () => undefined)
  expect(loading.result.current.recommended).toEqual([])

  mockUsage.mockRejectedValue(new Error("closed"))
  const failed = render([entry("photo")])
  await act(async () => undefined)
  expect(failed.result.current.recommended).toEqual([])
})

it("leaves out a plugin this platform cannot run", async () => {
  mockProfile = "browser"
  const view = render([
    entry("desktop-only"),
    entry("blocked", { runtimeCompatibility: { browser: { availability: "blocked" } } }),
    entry("anywhere", { runtimeCompatibility: { browser: { availability: "supported" } } }),
  ])
  await waitFor(() => expect(ids(view)).toEqual(["anywhere"]))
})

it("drops a plugin as soon as it is installed", async () => {
  const entries = [entry("photo"), entry("video")]
  const view = render(entries)
  await waitFor(() => expect(ids(view)).toEqual(["photo", "video"]))
  view.rerender({ entries, installed: [...INSTALLED, row("photo")] })
  expect(ids(view)).toEqual(["video"])
})

it("replaces a hidden suggestion with the next one, and brings it back", async () => {
  const entries = ["a", "b", "c", "d"].map((id) => entry(id))
  const view = render(entries)
  await waitFor(() => expect(ids(view)).toHaveLength(MAX_RECOMMENDATIONS))
  act(() => usePluginMarketplaceStore.getState().dismissRecommendation("registry|a"))
  expect(ids(view)).toEqual(["b", "c", "d"])
  expect(view.result.current.hiddenKeys).toEqual(["registry|a"])
  act(() => usePluginMarketplaceStore.getState().restoreRecommendations(["registry|a"]))
  expect(ids(view)).toEqual(["a", "b", "c"])
})

it("never ranks one account's suggestions by another's usage", async () => {
  const view = render([entry("photo")])
  await waitFor(() => expect(ids(view)).toEqual(["photo"]))
  let answer: (rows: unknown[]) => void = () => undefined
  mockUsage.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  act(() => useAccountStore.setState({ unlockedAccountId: "bob" }))
  expect(ids(view)).toEqual([])
  await act(async () => answer([]))
  expect(ids(view)).toEqual([])
})
