/**
 * @jest-environment jsdom
 *
 * The suggestions and favorites as a Chinese reader sees them. The shared Jest
 * setup answers `next-intl` in English only, so this file reads the zh-CN
 * bundle itself.
 */

import { act, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => {
  const messages = jest.requireActual<Record<string, unknown>>("@/i18n/messages/zh-CN.json")
  return {
    useLocale: () => "zh-CN",
    useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
      const message = `${namespace}.${key}`
        .split(".")
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messages)
      if (typeof message !== "string") throw new Error(`No zh-CN message: ${namespace}.${key}`)
      return message.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]))
    },
  }
})
jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  canUseTauriInvoke: () => true,
}))
jest.mock("@/hooks/plugins/use-plugin-runtime-profile", () => ({
  usePluginRuntimeProfile: () => "tauri",
}))
jest.mock("@/lib/plugin/telemetry/query", () => ({
  listPluginUsageSummaries: async () => [
    { pluginId: "paint", byChannel: { tool: 0, api: 0, command: 12 } },
  ],
}))

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import type { PluginRow } from "@/lib/db/plugin-types"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { PluginMarketplaceFavorites } from "./marketplace/plugin-marketplace-favorites"
import { PluginDiscoveryRecommendations } from "./plugin-discovery-recommendations"

const entry = (id: string, name: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    name,
    version: "1.0.0",
    type: "plugin",
    manifest: { id, capabilities: ["themes"] },
    ...over,
  }) as unknown as PluginMarketplaceEntry

beforeEach(() => usePluginMarketplaceStore.getState().reset())

it("words the reason with the capability and the used plugin's Chinese name", async () => {
  const paint = {
    id: "paint",
    name: "Paint",
    capabilities: ["themes"],
    manifest: { nameKey: "name", i18n: { locales: { "zh-CN": { name: "画笔" } } } },
  } as unknown as PluginRow
  usePluginMarketplaceStore.getState().dismissRecommendation("registry|dusk")
  render(
    <PluginDiscoveryRecommendations
      entries={[entry("dawn", "Dawn"), entry("dusk", "Dusk")]}
      installed={[paint]}
      installingId={null}
      onView={jest.fn()}
      onInstall={jest.fn()}
    />
  )
  await act(async () => undefined)
  expect(screen.getByRole("region", { name: "根据你的使用推荐" })).toBeInTheDocument()
  expect(
    screen.getByText("与 画笔 一样提供「主题」能力，后者最近 30 天运行了 12 次。")
  ).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "对 Dawn 不感兴趣" })).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "收藏 Dawn", pressed: false })).toBeInTheDocument()
  expect(screen.getByText("已隐藏 1 条推荐")).toBeInTheDocument()
})

it("words an unavailable favorite and the empty view", async () => {
  usePluginMarketplaceStore
    .getState()
    .toggleFavorite(entry("notes", "Notes", { source: "builtin" }))
  render(
    <PluginMarketplaceFavorites
      held={[]}
      sources={{ sources: [], syncingIds: new Set() }}
      installed={[]}
      query=""
      origin="all"
      rankedKeys={null}
      renderEntry={() => null}
      onClearQuery={jest.fn()}
      onClose={jest.fn()}
    />
  )
  expect(screen.getByTestId("plugin-favorite-stand-in")).toHaveTextContent(
    /已不可用.*来源中已没有这个插件。.*内置/
  )
  act(() => usePluginMarketplaceStore.getState().removeFavorite("builtin|notes"))
  expect(screen.getByText("还没有收藏")).toBeInTheDocument()
})
