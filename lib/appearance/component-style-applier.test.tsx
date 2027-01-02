import { act, render } from "@testing-library/react"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"
import {
  ComponentStyleApplier,
  __INTERNALS__,
  applyComponentStyleCss,
  previewComponentStyles,
} from "./component-style-applier"

const sheet = () => document.getElementById(__INTERNALS__.STYLE_ELEMENT_ID)

function setComponentStyles(componentStyles: ComponentStyles | undefined) {
  useSettingsStore.setState({
    settings: {
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
      componentStyles,
    },
  })
}

afterEach(() => {
  act(() => previewComponentStyles(null))
  sheet()?.remove()
  useSettingsStore.setState({ settings: null })
})

describe("applyComponentStyleCss", () => {
  it("creates, updates and removes the one style tag", () => {
    applyComponentStyleCss("a{}")
    const tag = sheet()
    applyComponentStyleCss("b{}")
    expect(sheet()).toBe(tag)
    expect(tag?.textContent).toBe("b{}")
    applyComponentStyleCss("  ")
    expect(sheet()).toBeNull()
  })
})

describe("ComponentStyleApplier", () => {
  it("follows the setting and cleans up after itself", () => {
    setComponentStyles({ card: { elevation: "2" } })
    const { unmount } = render(<ComponentStyleApplier />)
    expect(sheet()?.textContent).toContain("--card-shadow")
    act(() => setComponentStyles({ dialog: { scrim: "dark" } }))
    expect(sheet()?.textContent).not.toContain("--card-shadow")
    expect(sheet()?.textContent).toContain("dialog-overlay")
    act(() => setComponentStyles({}))
    expect(sheet()).toBeNull()
    act(() => setComponentStyles({ card: { elevation: "2" } }))
    unmount()
    expect(sheet()).toBeNull()
  })

  it("shows what the settings page previews, and goes back to the setting", () => {
    setComponentStyles({ card: { elevation: "2" } })
    render(<ComponentStyleApplier />)
    act(() => previewComponentStyles({}))
    expect(sheet()).toBeNull()
    act(() => previewComponentStyles(null))
    expect(sheet()?.textContent).toContain("--card-shadow")
  })
})
