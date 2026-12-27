jest.mock("@/lib/i18n/plugin-i18n-registry", () => ({
  lookupPluginMessage: (locale: string, key: string) =>
    locale === "zh-CN" && key === "plugin.acme.summarize" ? "\u603b\u7ed3" : undefined,
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: () => ({ plugins: { acme: { manifest: { name: "Acme Tools" } } } }) },
}))

import type { QuickActionEntry } from "@/lib/plugin/registries/quick-action-registry"
import { describePluginActions, pluginActionTitle, pluginDisplayName } from "./plugin-catalog"

const entry: QuickActionEntry = {
  id: "summarize",
  fullId: "acme:summarize",
  pluginId: "acme",
  commandId: "_qa:acme:summarize",
  title: "Summarize",
  labelKey: "summarize",
  icon: "sparkles" as never,
  accelerator: "alt+shift+s",
  surfaces: ["selection"],
  selection: { input: "text", output: "preview", maxChars: 500, contentTypes: ["code"] },
}

it("titles an action in the user's language and falls back to its own title", () => {
  expect(pluginActionTitle(entry, "zh-CN")).toBe("\u603b\u7ed3")
  expect(pluginActionTitle(entry, "en")).toBe("Summarize")
  expect(pluginActionTitle({ ...entry, labelKey: undefined }, "zh-CN")).toBe("Summarize")
})

it("names the plugin instead of printing its id", () => {
  expect(pluginDisplayName("acme")).toBe("Acme Tools")
  expect(pluginDisplayName("ghost")).toBe("ghost")
})

it("sends the rules the toolbar needs and nothing that runs", () => {
  const [described, ...rest] = describePluginActions(
    [
      { ...entry, run: () => {} },
      { ...entry, fullId: "acme:palette", selection: undefined },
    ],
    "en"
  )
  expect(rest).toEqual([])
  expect(described).toEqual({
    id: "acme:summarize",
    title: "Summarize",
    attribution: "Acme Tools",
    icon: "sparkles",
    accelerator: "alt+shift+s",
    input: "text",
    output: "preview",
    maxChars: 500,
    contentTypes: ["code"],
  })
})
