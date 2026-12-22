/** @jest-environment jsdom */
import { usePluginStore } from "@/stores/plugin-runtime"
import { useSettingsStore } from "@/stores/settings"
import { subscribePluginHostState } from "./host-state"

let notifyReferences: () => void = () => undefined
const unsubscribeReferences = jest.fn()
jest.mock("@/lib/plugin/core/config-references", () => ({
  ...jest.requireActual("@/lib/plugin/core/config-references"),
  subscribePluginConfigReferences: (listener: () => void) => {
    notifyReferences = listener
    return unsubscribeReferences
  },
}))

const row = (config: object) => ({ manifest: { id: "p" }, status: "enabled", config })

it("fires for this plugin's config, its references and the locale, and for nothing else", () => {
  usePluginStore.setState({ plugins: { p: row({ a: 1 }), other: row({}) } } as never)
  const seen: unknown[] = []
  const stop = subscribePluginHostState("p", () =>
    // Read while the store is being written: the new value is already there.
    seen.push(usePluginStore.getState().plugins.p.config)
  )
  usePluginStore.getState().setPluginConfig("p", { a: 2 })
  expect(seen).toEqual([{ a: 2 }])
  usePluginStore.getState().setPluginConfig("other", { b: 1 })
  usePluginStore.getState().setPluginStatus("p", "suspended")
  expect(seen).toHaveLength(1)
  notifyReferences()
  expect(seen).toHaveLength(2)
  const language = useSettingsStore.getState().language
  useSettingsStore.setState({ language: language === "en" ? "zh-CN" : "en" })
  expect(seen).toHaveLength(3)

  stop()
  usePluginStore.getState().setPluginConfig("p", { a: 3 })
  useSettingsStore.setState({ language })
  expect(seen).toHaveLength(3)
  expect(unsubscribeReferences).toHaveBeenCalledTimes(1)
})
