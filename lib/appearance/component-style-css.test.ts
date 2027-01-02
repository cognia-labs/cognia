/** @jest-environment jsdom */
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"
import { COMPONENT_STYLE_REGISTRY } from "./component-style-registry"
import { COMPONENT_AXIS_VALUES } from "./component-styles"
import { resolveComponentStyleCss, resolveWallpaperStageCss } from "./component-style-css"

/** Every change any component offers, one at a time. */
const everyChange: [string, ComponentStyles][] = COMPONENT_STYLE_REGISTRY.flatMap((entry) => [
  ...entry.axes.flatMap((axis) =>
    (axis === "radiusScale" ? [0, 1.5] : COMPONENT_AXIS_VALUES[axis]).map(
      (value): [string, ComponentStyles] => [
        `${entry.key} ${axis}=${value}`,
        { [entry.key]: { [axis]: value } },
      ]
    )
  ),
  ...(entry.choices ?? []).flatMap((choice) =>
    choice.options
      .filter(({ css }) => css)
      .map(({ id }): [string, ComponentStyles] => [
        `${entry.key} ${choice.id}=${id}`,
        { [entry.key]: { choices: { [choice.id]: id } } },
      ])
  ),
])

/** The declarations of the first rule whose selector has `part`. */
const ruleFor = (css: string, part: string) =>
  css
    .split(/(?<=\})/)
    .find((rule) => rule.split("{")[0].includes(part))
    ?.split("{")[1]

describe("resolveComponentStyleCss", () => {
  it("is empty when nothing is changed", () => {
    expect(resolveComponentStyleCss(undefined)).toBe("")
    expect(resolveComponentStyleCss({ card: {} })).toBe("")
  })

  it("makes rules a browser can read out of every change on offer", () => {
    const sheet = document.createElement("style")
    document.head.append(sheet)
    const broken = everyChange.filter(([, styles]) => {
      const css = resolveComponentStyleCss(styles)
      sheet.textContent = css
      const written = css.match(/\{/g)?.length ?? 0
      // No placeholder left either, and nothing from an option that is not set.
      return !written || sheet.sheet?.cssRules.length !== written || /[&@]|undefined/.test(css)
    })
    sheet.remove()
    expect(broken.map(([name]) => name)).toEqual([])
    expect(everyChange.length).toBeGreaterThan(100)
  })

  it("keeps a caller's own class in charge by setting hooks on the component", () => {
    const css = resolveComponentStyleCss({
      popover: { radiusScale: 1.5, padding: "tight", border: "accent", fill: "muted" },
    })
    expect(css).toContain("--cs-radius:calc(var(--radius) * 1.5)")
    expect(css).toContain("--cs-pad:0.7")
    expect(css).toContain("--cs-line:var(--theme-primary)")
    expect(css).toContain("--popover:var(--theme-muted)")
    expect(css).not.toMatch(/[;{](border-radius|padding|border-color|background-color):/)
  })

  it("fills through the palette's second name, so a token never reads itself", () => {
    const css = resolveComponentStyleCss({ card: { fill: "card" } })
    expect(css).toContain("--card:var(--theme-card)")
    expect(css).not.toContain("--card:var(--card)")
  })

  it("trades an overlay's hairline for the chosen border and keeps its depth", () => {
    expect(resolveComponentStyleCss({ dialog: { border: "thin" } })).toContain(
      "--overlay-shadow:0 0 #0000,var(--overlay-drop)"
    )
    const deeper = resolveComponentStyleCss({ dialog: { elevation: "3" } })
    expect(deeper).toContain("--overlay-shadow:var(--overlay-ring),0 18px 44px")
    expect(deeper).toContain("--cs-shadow:var(--overlay-ring),0 18px 44px")
  })

  it("does not ask for a shadow under a shadowless style when only the border changed", () => {
    expect(resolveComponentStyleCss({ dialog: { border: "thin" } })).not.toContain("--cs-shadow")
  })

  it("scales a control as a whole and leaves what is inside it at its own size", () => {
    const css = resolveComponentStyleCss({
      button: { padding: "loose" },
      input: { padding: "tight" },
    })
    expect(css).toContain("--spacing:calc(0.25rem * 1.125)")
    // Every reset before every size: a button in a field is sized by its own rule.
    expect(css.lastIndexOf("--spacing:0.25rem")).toBeLessThan(css.indexOf("--spacing:calc"))
  })

  it("keeps menu rows visible on a filled menu", () => {
    expect(resolveComponentStyleCss({ dropdownMenu: { fill: "muted" } })).toContain(
      "--accent:var(--control-fill-hover)"
    )
  })

  it("rounds a menu's rows along with the menu", () => {
    const css = resolveComponentStyleCss({ dropdownMenu: { radiusScale: 2 } })
    expect(ruleFor(css, "dropdown-menu-item")).toContain("calc(var(--radius) * 1.5)")
  })

  it("leaves the command palette out of the dialogs, and the dialogs out of it", () => {
    expect(resolveComponentStyleCss({ dialog: { border: "thin" } })).toContain(
      '[data-slot="dialog-content"]:not(:has(>[data-slot="command"]))'
    )
    expect(resolveComponentStyleCss({ command: { border: "thin" } })).toContain(
      '[data-slot="dialog-content"]:has(>[data-slot="command"])'
    )
  })

  it("shows a chosen border on a chat block even where the line around blocks is off", () => {
    // `[data-block-border="off"] [data-rich-block]` carries two attributes.
    for (const key of ["aiCodeBlock", "table"] as const) {
      const css = resolveComponentStyleCss({ [key]: { border: "accent" } })
      const rule = css.split(/(?<=\})/).find((each) => /border(-color)?:/.test(each))!
      expect(rule).toMatch(/^body:not\(#_\) /)
      expect(rule).toContain("var(--theme-primary)")
    }
  })

  it("reaches what an answer draws, finished or still being written", () => {
    const css = resolveComponentStyleCss({
      aiCodeBlock: { padding: "tight" },
      table: { choices: { rules: "none" } },
    })
    expect(css).toContain('[data-rich-block="code"]')
    expect(css).toContain('[data-streamdown="code-block-body"]')
    expect(css).toContain('[data-rich-block="table"] :is(th,td)')
  })

  it("inks a main-coloured message for both utilities and prose", () => {
    const css = resolveComponentStyleCss({ aiMessage: { choices: { look: "primary" } } })
    const [bubble, inset] = css.split(/(?<=\})/)
    for (const name of ["--foreground", "--color-foreground"]) {
      expect(bubble).toContain(`${name}:var(--theme-primary-foreground)`)
      expect(inset).toContain(`${name}:var(--theme-foreground)`)
    }
  })

  it("draws a side panel's border on the edge that faces the page", () => {
    const css = resolveComponentStyleCss({ sheet: { border: "thin" } })
    expect(ruleFor(css, '[data-side="right"]')).toContain("border-left-width:1px")
    expect(ruleFor(css, '[data-side="bottom"]')).toContain("border-top-width:1px")
  })

  it("darkens the page behind a dialog even where a wallpaper sets its own", () => {
    expect(resolveComponentStyleCss({ dialog: { scrim: "blur" } })).toMatch(
      /^body:not\(#_\) :is\(\[data-slot="dialog-overlay"\].*blur\(4px\)/
    )
  })

  it("thins an inline surface only where the wallpaper is behind it", () => {
    const css = resolveComponentStyleCss({ card: { tonality: "glass" } })
    expect(css).toContain('[data-bg-scope="chat"] [data-bg-target="chat"] ')
    expect(css).toContain(
      '[data-bg-scope="global"] [data-bg-target]:not([data-bg-target="sidebar"]) '
    )
    expect(css).toContain("var(--cs-fill,var(--card)) var(--surface-tonality-glass)")
    expect(css).toContain("blur(var(--surface-blur-regular))")
  })

  it("thins an overlay only when the wallpaper fills the window", () => {
    const css = resolveComponentStyleCss({ popover: { tonality: "translucent" } })
    expect(css).toContain('[data-bg-scope="all"] ')
    expect(css).not.toContain("data-bg-target")
  })

  it("turns the blur off for a solid surface", () => {
    expect(resolveComponentStyleCss({ dialog: { tonality: "solid" } })).toContain(
      "background-color:var(--cs-fill,var(--popover));-webkit-backdrop-filter:none"
    )
  })

  it("matches the previews of the settings page, parts included", () => {
    const css = resolveComponentStyleCss({ dropdownMenu: { padding: "loose" } })
    expect(css).toContain('[data-component-sample="dropdownMenu"]')
    expect(css).toContain('[data-sample-part="dropdownMenu.row"]')
  })
})

describe("resolveWallpaperStageCss", () => {
  it("shows each component as it rests over a wallpaper until the user says otherwise", () => {
    const css = resolveWallpaperStageCss({ card: { tonality: "solid" } })
    expect(ruleFor(css, '[data-component-sample="card"]')).toContain(
      "background-color:var(--cs-fill,var(--card))"
    )
    expect(ruleFor(css, '[data-component-sample="dialog"]')).toContain("--surface-tonality-modal")
  })

  it("stays inside the preview", () => {
    for (const rule of resolveWallpaperStageCss(undefined).split("\n")) {
      expect(rule).toMatch(/^\[data-component-stage="wallpaper"\] /)
    }
  })
})
