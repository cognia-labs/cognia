import { LucideIcons } from "./resolve-icon"
import { Bot, Code2 } from "lucide-react"
import {
  AVAILABLE_MODE_ICONS,
  MODE_TEMPLATES,
  TOOL_CATEGORIES,
} from "@/stores/agent/custom-mode-store/definitions"

describe("LucideIcons", () => {
  it("resolves known mode and preset icons by name to the exact lucide-react components", () => {
    expect(LucideIcons.Bot).toBe(Bot)
    expect(LucideIcons.Code2).toBe(Code2)
  })

  it("covers all shipping mode, template, and tool-category icons that exist in lucide-react", () => {
    const expected = new Set<string>([
      ...AVAILABLE_MODE_ICONS.filter((name) => name !== "Tree"),
      ...MODE_TEMPLATES.map((t) => t.icon),
      ...Object.values(TOOL_CATEGORIES).map((c) => c.icon),
    ])
    const missing = [...expected].filter((name) => !LucideIcons[name])
    expect(missing).toEqual([])
  })

  it("returns undefined for an unknown icon name", () => {
    expect(LucideIcons["DefinitelyNotARealIcon"]).toBeUndefined()
  })
})
