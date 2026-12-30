import { act, render, screen } from "@testing-library/react"
import { createContext } from "react"
import { registerPluginI18n, unregisterPluginI18n } from "@/lib/i18n/plugin-i18n-registry"
import Fixture from "./fixture"

const mockMessages = createContext<{
  plugin?: { "ui-surface-reference"?: { surfaces: { composerAction: string } } }
}>({})

jest.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTimeZone: () => "UTC",
  useTranslations: () => (key: string) => key,
  NextIntlClientProvider: ({
    messages,
    children,
  }: {
    messages: object
    children: React.ReactNode
  }) => <mockMessages.Provider value={messages}>{children}</mockMessages.Provider>,
}))
jest.mock("next/navigation", () => ({ usePathname: () => "/e2e/plugin-ui-surfaces" }))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (select: (state: { loaded: boolean }) => unknown) => select({ loaded: true }),
}))
jest.mock("@/i18n/messages", () => ({
  ...jest.requireActual("@/i18n/messages"),
  loadMessages: async () => ({}),
}))
jest.mock("@/components/ui/loading-states", () => ({ PageLoading: () => null }))
jest.mock("@/components/plugins/dialogs/plugin-modal-root", () => ({ PluginModalRoot: () => null }))
jest.mock("@/components/providers/initializers/plugin-runtime-initializer", () => ({
  PluginRuntimeInitializer: () => null,
}))
jest.mock("./plugin-surface-reference-harness", () => ({
  PluginSurfaceReferenceHarness: () => (
    <mockMessages.Consumer>
      {({ plugin }) =>
        plugin?.["ui-surface-reference"]?.surfaces.composerAction ?? "Composer action"
      }
    </mockMessages.Consumer>
  ),
}))

afterEach(() => {
  unregisterPluginI18n("ui-surface-reference")
})

it("delivers plugin messages registered after the lightweight window mounts", async () => {
  render(<Fixture />)
  expect(await screen.findByText("Composer action")).toBeVisible()
  act(() => {
    registerPluginI18n({
      pluginId: "ui-surface-reference",
      messages: {
        "zh-CN": { "plugin.ui-surface-reference.surfaces.composerAction": "输入操作" },
      },
    })
  })
  expect(screen.getByText("输入操作")).toBeVisible()
  act(() => {
    unregisterPluginI18n("ui-surface-reference")
  })
  expect(screen.getByText("Composer action")).toBeVisible()
})
