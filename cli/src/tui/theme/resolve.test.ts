import { resolveTheme, THEME_CHOICES } from "./resolve"
import { getBuiltinTheme } from "./builtins"
import type { ResolvedConfig } from "../../config/schema"

function cfg(theme?: string): ResolvedConfig {
  return {
    provider: "anthropic",
    permissionMode: "default",
    builtinTools: {},
    providers: {},
    cwd: "/w",
    ...(theme ? { theme } : {}),
  } as ResolvedConfig
}

function reader(files: Record<string, string>) {
  return (p: string) => {
    const norm = p.replace(/\\/g, "/")
    for (const [k, v] of Object.entries(files)) if (norm.endsWith(k)) return v
    return null
  }
}

const deps = (files: Record<string, string> = {}) => ({
  osHome: "/home/u",
  cogniaHome: "/home/u/.cognia",
  read: reader(files),
})

// `resolveTheme` falls back to `process.env` for `NO_COLOR` / `COLORFGBG` when
// no env is injected, so every case pins the colour environment instead of
// inheriting the shell's: a colour-capable dark terminal by default.
const COLOUR_ENV_KEYS = ["NO_COLOR", "TERM", "COLORFGBG"] as const
let savedColourEnv: Partial<Record<(typeof COLOUR_ENV_KEYS)[number], string>>
beforeEach(() => {
  savedColourEnv = {}
  for (const key of COLOUR_ENV_KEYS) {
    if (process.env[key] !== undefined) savedColourEnv[key] = process.env[key]
  }
  delete process.env.NO_COLOR
  delete process.env.COLORFGBG
  process.env.TERM = "xterm-256color"
})
afterEach(() => {
  for (const key of COLOUR_ENV_KEYS) {
    const saved = savedColourEnv[key]
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
})

describe("resolveTheme from the process environment", () => {
  it("resolves the configured theme on a colour-capable terminal", () => {
    expect(resolveTheme(cfg("dark"), deps())).toEqual(getBuiltinTheme("dark"))
    expect(resolveTheme(cfg(), deps())).toEqual(getBuiltinTheme("cognia"))
  })

  it("reads a light background from COLORFGBG for the auto theme", () => {
    process.env.COLORFGBG = "0;15"
    expect(resolveTheme(cfg("auto"), deps()).text?.toLowerCase()).toBe("#1f2328")
    process.env.COLORFGBG = "15;0"
    expect(resolveTheme(cfg("auto"), deps()).text?.toLowerCase()).toBe("#e6e6e6")
  })

  describe("with NO_COLOR set", () => {
    beforeEach(() => {
      process.env.NO_COLOR = "1"
      process.env.TERM = "dumb"
    })

    it.each([undefined, "dark", "auto", "claude-code", "codex", "custom:neon"])(
      "uses the monochrome palette whatever the configured theme (%s)",
      (theme) => {
        const read = jest.fn(() => JSON.stringify({ theme: "dark" }))
        const palette = resolveTheme(cfg(theme), { ...deps(), read })
        expect(palette).toEqual(getBuiltinTheme("mono"))
        // NO_COLOR short-circuits before any theme file is consulted.
        expect(read).not.toHaveBeenCalled()
      }
    )

    it("lets an injected environment win over the process environment", () => {
      expect(resolveTheme(cfg("dark"), { ...deps(), env: {} })).toEqual(getBuiltinTheme("dark"))
      // An empty NO_COLOR does not disable colour (https://no-color.org).
      expect(resolveTheme(cfg("dark"), { ...deps(), env: { NO_COLOR: "" } })).toEqual(
        getBuiltinTheme("dark")
      )
    })
  })
})

describe("resolveTheme", () => {
  it("defaults to the cognia theme when no theme is set", () => {
    expect(resolveTheme(cfg(), deps())).toEqual(getBuiltinTheme("cognia"))
  })

  it("resolves a built-in theme by name", () => {
    expect(resolveTheme(cfg("dark"), deps())).toEqual(getBuiltinTheme("dark"))
  })

  it("treats the retired `classic` name as unknown", () => {
    expect(resolveTheme(cfg("classic"), deps())).toEqual(getBuiltinTheme(undefined))
  })

  it("falls back to the default theme for an unknown theme name", () => {
    expect(resolveTheme(cfg("totally-made-up"), deps())).toEqual(getBuiltinTheme("cognia"))
  })

  it("reuses the Claude Code theme when theme = claude-code", () => {
    const p = resolveTheme(
      cfg("claude-code"),
      deps({ ".claude/settings.json": JSON.stringify({ theme: "dark" }) })
    )
    expect(p.accent.toLowerCase()).toBe("#d77757")
  })

  it("falls back to the default theme when claude-code is selected but Claude has no theme", () => {
    expect(resolveTheme(cfg("claude-code"), deps())).toEqual(getBuiltinTheme("cognia"))
  })

  it("reuses ONLY the code-block colours from Codex (UI stays raw-ANSI)", () => {
    const p = resolveTheme(cfg("codex"), deps({ ".codex/config.toml": '[tui]\ntheme = "dracula"' }))
    const ansi = getBuiltinTheme("ansi")
    // UI untouched (terminal-neutral ANSI chrome)
    expect(p.accent).toBe(ansi.accent)
    expect(p.border).toBe(ansi.border)
    expect(p.heading1).toBe(ansi.heading1)
    // code blocks recoloured + name recorded
    expect(p.codeKeyword.toLowerCase()).toBe("#ff79c6")
    expect(p.codeHighlight).toBe("dracula")
  })

  it("uses Codex's own default (catppuccin-mocha on ansi UI) when Codex isn't configured", () => {
    // "codex" reuse must RESEMBLE Codex even with no `tui.theme` pinned — Codex
    // auto-selects catppuccin-mocha for dark terminals — not fall back to our
    // warm `cognia` default (which looks nothing like Codex).
    const p = resolveTheme(cfg("codex"), deps())
    const ansi = getBuiltinTheme("ansi")
    expect(p.accent).toBe(ansi.accent)
    expect(p.border).toBe(ansi.border)
    expect(p.codeHighlight).toBe("catppuccin-mocha")
    // codeKeyword derives from the theme's `secondary` (catppuccin-mocha pink).
    expect(p.codeKeyword.toLowerCase()).toBe("#f5c2e7")
    // NOT the cognia default
    expect(p.accent).not.toBe(getBuiltinTheme("cognia").accent)
  })

  it("resolves our own custom theme from <cogniaHome>/themes/<slug>.json", () => {
    const p = resolveTheme(
      cfg("custom:neon"),
      deps({
        ".cognia/themes/neon.json": JSON.stringify({
          base: "dark",
          overrides: { accent: "#00ffcc", border: "ansi:cyanBright" },
        }),
      })
    )
    expect(p.accent.toLowerCase()).toBe("#00ffcc")
    expect(p.border).toBe("cyanBright")
    // untouched token keeps the base 'dark' value
    expect(p.success).toBe(getBuiltinTheme("dark").success)
  })

  it("falls back to the default theme when a custom theme file is missing", () => {
    expect(resolveTheme(cfg("custom:gone"), deps())).toEqual(getBuiltinTheme("cognia"))
  })

  it("expands a custom theme whose base is a BaseColors object (edits cascade)", () => {
    const p = resolveTheme(
      cfg("custom:mine"),
      deps({
        ".cognia/themes/mine.json": JSON.stringify({
          base: {
            accent: "#112233",
            secondary: "#222222",
            info: "#333333",
            success: "#444444",
            warning: "#555555",
            danger: "#666666",
            muted: "#777777",
            text: "#888888",
          },
        }),
      })
    )
    // The accent edit cascades to every accent-derived token via expandPalette.
    expect(p.accent.toLowerCase()).toBe("#112233")
    expect(p.border.toLowerCase()).toBe("#112233")
    expect(p.heading1.toLowerCase()).toBe("#112233")
    expect(p.selected.toLowerCase()).toBe("#112233")
    expect(p.text?.toLowerCase()).toBe("#888888")
  })

  it("normalizes base-object colours and falls back to classic for invalid roles", () => {
    const p = resolveTheme(
      cfg("custom:mixed"),
      deps({
        ".cognia/themes/mixed.json": JSON.stringify({
          base: { accent: "rgb(0,255,0)", muted: "not-a-color" },
          overrides: { heading2: "ansi:blueBright" },
        }),
      })
    )
    expect(p.accent.toLowerCase()).toBe("#00ff00")
    // invalid role → classic fallback
    expect(p.muted).toBe(getBuiltinTheme("ansi").muted)
    // overrides still layer on top of the expanded base
    expect(p.heading2).toBe("blueBright")
  })

  it("exposes selectable theme choices including the reuse entries", () => {
    expect(THEME_CHOICES).toContain("cognia")
    expect(THEME_CHOICES).toContain("ansi")
    expect(THEME_CHOICES).toContain("dark")
    expect(THEME_CHOICES).toContain("claude-code")
    expect(THEME_CHOICES).toContain("codex")
    // legacy `classic` is a back-compat alias, not a picker choice
    expect(THEME_CHOICES).not.toContain("classic")
  })

  it.each([
    "custom:../credentials",
    "custom:../../a/b",
    "custom:a..\\b",
    "custom:/etc/passwd",
    "custom:.hidden",
    "custom:",
  ])("rejects path-traversal custom theme %s without reading any file", (malicious) => {
    const read = jest.fn(() => JSON.stringify({ overrides: { accent: "#ff0000" } }))
    const palette = resolveTheme(cfg(malicious), {
      osHome: "/home/u",
      cogniaHome: "/home/u/.cognia",
      read,
    })
    expect(read).not.toHaveBeenCalled()
    expect(palette).toEqual(getBuiltinTheme("cognia"))
  })

  it("supports auto light/dark, NO_COLOR, inlineCodeBg override, and blocks prototype keys (P37)", () => {
    const light = resolveTheme(cfg("auto"), { ...deps(), env: { COLORFGBG: "0;15" } })
    expect(light.text?.toLowerCase()).toBe("#1f2328")
    const dark = resolveTheme(cfg("auto"), { ...deps(), env: { COLORFGBG: "15;0" } })
    expect(dark.text?.toLowerCase()).toBe("#e6e6e6")
    const noColor = resolveTheme(cfg("dark"), { ...deps(), env: { NO_COLOR: "1" } })
    expect(noColor).toEqual(getBuiltinTheme("mono"))
    const custom = resolveTheme(
      cfg("custom:bg"),
      deps({
        ".cognia/themes/bg.json": JSON.stringify({
          base: "dark",
          overrides: { inlineCodeBg: "#112233", __proto__: "#ff0000", constructor: "#ff0000" },
        }),
      })
    )
    expect(custom.inlineCodeBg).toBe("#112233")
    expect(Object.hasOwn(custom, "constructor")).toBe(false)
  })
})
