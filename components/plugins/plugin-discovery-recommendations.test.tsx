/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen } from "@testing-library/react"

jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  canUseTauriInvoke: () => true,
}))
jest.mock("@/hooks/plugins/use-plugin-runtime-profile", () => ({
  usePluginRuntimeProfile: () => "tauri",
}))
const mockUsage = jest.fn()
jest.mock("@/lib/plugin/telemetry/query", () => ({
  listPluginUsageSummaries: () => mockUsage(),
}))
const mockToast = jest.fn()
jest.mock("sonner", () => ({ toast: { message: (...args: unknown[]) => mockToast(...args) } }))

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import type { PluginRow } from "@/lib/db/plugin-types"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { PluginDiscoveryRecommendations } from "./plugin-discovery-recommendations"

const entry = (id: string, name: string) =>
  ({
    id,
    name,
    version: "1.0.0",
    type: "plugin",
    manifest: { id, capabilities: ["themes"] },
  }) as unknown as PluginMarketplaceEntry
const ENTRIES = [entry("dawn", "Dawn"), entry("dusk", "Dusk")]
const INSTALLED = [
  {
    id: "paint",
    name: "Paint",
    capabilities: ["themes"],
    manifest: {},
  },
] as unknown as PluginRow[]

const callbacks = { onView: jest.fn(), onInstall: jest.fn() }

async function renderStrip() {
  const view = render(
    <PluginDiscoveryRecommendations
      entries={ENTRIES}
      installed={INSTALLED}
      installingId={null}
      {...callbacks}
    />
  )
  await act(async () => undefined)
  return view
}

beforeEach(() => {
  jest.clearAllMocks()
  usePluginMarketplaceStore.getState().reset()
  mockUsage.mockResolvedValue([{ pluginId: "paint", byChannel: { tool: 0, api: 0, command: 12 } }])
})

it("gives each suggestion a reason a person can read", async () => {
  await renderStrip()
  expect(screen.getByRole("region", { name: "Suggested from your usage" })).toBeInTheDocument()
  expect(
    screen.getAllByText(
      "Provides Themes, like Paint, which ran 12 times in the last 30 days."
    )
  ).toHaveLength(2)
})

it("renders nothing without usage to go by", async () => {
  mockUsage.mockResolvedValue([])
  const { container } = await renderStrip()
  expect(container).toBeEmptyDOMElement()
})

it("opens and installs the suggested entry", async () => {
  await renderStrip()
  fireEvent.click(screen.getByRole("button", { name: "Dusk" }))
  expect(callbacks.onView).toHaveBeenCalledWith(ENTRIES[1])
  fireEvent.click(screen.getAllByRole("button", { name: "Install" })[0])
  expect(callbacks.onInstall).toHaveBeenCalledWith(ENTRIES[0])
})

it("hides a suggestion, undoes it from the toast, and later from the strip", async () => {
  await renderStrip()
  const hideDawn = () =>
    fireEvent.click(screen.getByRole("button", { name: "Not interested in Dawn" }))
  hideDawn()
  expect(screen.queryByText("Dawn")).toBeNull()
  expect(screen.getByText("1 suggestion hidden")).toBeInTheDocument()

  const [message, options] = mockToast.mock.calls[0]
  expect(message).toBe("Dawn won't be suggested again.")
  expect(options.action.label).toBe("Undo")
  act(() => options.action.onClick())
  expect(screen.getByText("Dawn")).toBeInTheDocument()
  expect(screen.queryByText("1 suggestion hidden")).toBeNull()

  hideDawn()
  fireEvent.click(screen.getByRole("button", { name: "Not interested in Dusk" }))
  // The way back stays when every suggestion is hidden.
  expect(screen.getByText("2 suggestions hidden")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Show again" }))
  expect(screen.getByText("Dawn")).toBeInTheDocument()
  expect(screen.getByText("Dusk")).toBeInTheDocument()
})
