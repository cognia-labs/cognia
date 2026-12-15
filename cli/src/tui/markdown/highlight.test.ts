/**
 * @jest-environment node
 */
import {
  highlightBlockLines,
  highlightCode,
  highlightLine,
  langFromPath,
  LANG_BY_EXT,
  LANG_BY_FILENAME,
  paletteCodeTheme,
  splitAnsiLines,
  stripAnsi,
  tintAnsi,
} from "./highlight"
import { supportsLanguage } from "cli-highlight"
import { getBuiltinTheme } from "../theme/builtins"

const ESC = String.fromCharCode(27)
const RESET = `${ESC}[39m`

// The highlighter reads `NO_COLOR` from the process environment, so every case
// pins the colour environment itself instead of inheriting the shell's: a
// colour-capable terminal by default, and the no-colour cases opt in below.
const COLOUR_ENV_KEYS = ["NO_COLOR", "TERM"] as const
let savedColourEnv: Partial<Record<(typeof COLOUR_ENV_KEYS)[number], string>>
beforeEach(() => {
  savedColourEnv = {}
  for (const key of COLOUR_ENV_KEYS) {
    if (process.env[key] !== undefined) savedColourEnv[key] = process.env[key]
  }
  delete process.env.NO_COLOR
  process.env.TERM = "xterm-256color"
})
afterEach(() => {
  for (const key of COLOUR_ENV_KEYS) {
    const saved = savedColourEnv[key]
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
})

/** A no-colour terminal, as `NO_COLOR=1 TERM=dumb` describes one. */
function useNoColourEnv() {
  beforeEach(() => {
    process.env.NO_COLOR = "1"
    process.env.TERM = "dumb"
  })
}

/** Load `./highlight` against a highlighter that emits a real keyword colour.
 * The Jest chalk mock is a passthrough, so without this the colour and the
 * no-colour paths would produce the same bytes and prove nothing. */
function withColouringHighlighter(run: (mod: typeof import("./highlight")) => void) {
  const highlight = jest.fn((code: string) => code.replace("const", `${ESC}[34mconst${RESET}`))
  jest.isolateModules(() => {
    jest.doMock("cli-highlight", () => ({ supportsLanguage: () => true, highlight }))
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- isolateModules needs a sync re-require under the mock
    run(require("./highlight") as typeof import("./highlight"))
  })
  jest.dontMock("cli-highlight")
  return highlight
}

describe("highlightCode", () => {
  it("returns '' for empty code", () => {
    expect(highlightCode("")).toBe("")
  })

  it("preserves the code text after stripping color escapes", () => {
    const out = highlightCode("const x = 1", "js")
    expect(stripAnsi(out)).toBe("const x = 1")
  })

  it("falls back to plain text for an unsupported language", () => {
    const out = highlightCode("plain words", "not-a-real-lang")
    expect(stripAnsi(out)).toBe("plain words")
  })

  it("auto-detects when no language is given without throwing", () => {
    expect(() => highlightCode("def f(): pass")).not.toThrow()
  })

  it("emits the highlighter's colours on a colour-capable terminal", () => {
    let out = ""
    const highlight = withColouringHighlighter((mod) => {
      out = mod.highlightCode("const x = 1", "js")
    })
    expect(highlight).toHaveBeenCalledTimes(1)
    expect(out).toBe(`${ESC}[34mconst${RESET} x = 1`)
  })

  describe("with NO_COLOR set", () => {
    useNoColourEnv()

    it("returns the code verbatim without running the highlighter", () => {
      let out = ""
      const highlight = withColouringHighlighter((mod) => {
        out = mod.highlightCode("const x = 1", "js")
      })
      expect(highlight).not.toHaveBeenCalled()
      expect(out).toBe("const x = 1")
    })
  })
})

describe("highlightCode error fallback", () => {
  it("returns the original code when the highlighter throws", () => {
    jest.isolateModules(() => {
      jest.doMock("cli-highlight", () => ({
        supportsLanguage: () => true,
        highlight: () => {
          throw new Error("boom")
        },
      }))
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- isolateModules needs a sync re-require under the mock
      const { highlightCode: hc } = require("./highlight") as typeof import("./highlight")
      expect(hc("const x = 1", "js")).toBe("const x = 1")
    })
    jest.dontMock("cli-highlight")
  })
})

describe("paletteCodeTheme", () => {
  it("returns undefined for the classic (plain-ANSI) palette — keeps default output", () => {
    expect(paletteCodeTheme(getBuiltinTheme("ansi"))).toBeUndefined()
  })

  it("builds a theme for a hex (truecolour) palette", () => {
    const theme = paletteCodeTheme(getBuiltinTheme("dark"))
    expect(theme).toBeDefined()
    expect(typeof theme!.keyword).toBe("function")
    // the chalk fn wraps text in ANSI escapes
    expect(stripAnsi(theme!.string!("x"))).toBe("x")
  })

  it("builds a theme when a code-highlight name is pinned even with ANSI tokens", () => {
    const base = getBuiltinTheme("ansi")
    expect(paletteCodeTheme({ ...base, codeHighlight: "dracula" })).toBeDefined()
  })

  it("applies a themed palette without corrupting the code text", () => {
    const theme = paletteCodeTheme(getBuiltinTheme("dark"))
    expect(stripAnsi(highlightCode("const x = 1", "js", theme))).toBe("const x = 1")
  })
})

describe("highlightLine", () => {
  it("returns the original (falsy) input unchanged", () => {
    expect(highlightLine("")).toBe("")
  })

  it("preserves text and strips any trailing newline", () => {
    const out = highlightLine("const x = 1", "typescript")
    expect(stripAnsi(out)).toBe("const x = 1")
    expect(out.endsWith("\n")).toBe(false)
  })
})

describe("langFromPath", () => {
  it("maps known extensions case-insensitively", () => {
    expect(langFromPath("/a/b.ts")).toBe("typescript")
    expect(langFromPath("/a/b.RS")).toBe("rust")
    expect(langFromPath("C:\\a\\b.py")).toBe("python")
  })

  it("maps the widened language set (C#, Markdown, Dart, Lua, …)", () => {
    expect(langFromPath("/a/Program.cs")).toBe("csharp")
    expect(langFromPath("/a/README.md")).toBe("markdown")
    expect(langFromPath("/a/main.dart")).toBe("dart")
    expect(langFromPath("/a/init.lua")).toBe("lua")
    expect(langFromPath("/a/app.rb")).toBe("ruby")
    expect(langFromPath("/a/build.gradle")).toBe("groovy")
  })

  it("falls back to well-known extensionless filenames", () => {
    expect(langFromPath("/a/Dockerfile")).toBe("dockerfile")
    expect(langFromPath("/a/Makefile")).toBe("makefile")
    expect(langFromPath("/a/GNUmakefile")).toBe("makefile")
    expect(langFromPath("/a/Gemfile")).toBe("ruby")
    expect(langFromPath("/a/Jenkinsfile")).toBe("groovy")
    expect(langFromPath("/a/CMakeLists.txt")).toBe("cmake")
  })

  it("matches Dockerfile/Makefile variant suffixes", () => {
    expect(langFromPath("/a/Dockerfile.dev")).toBe("dockerfile")
    expect(langFromPath("/a/Makefile.inc")).toBe("makefile")
  })

  it("returns undefined for unknown extensions and dotfiles/extensionless names", () => {
    expect(langFromPath("/a/b.unknownext")).toBeUndefined()
    expect(langFromPath("/a/LICENSE")).toBeUndefined()
    expect(langFromPath("/a/.bashrc")).toBeUndefined()
  })
})

describe("language map integrity", () => {
  it("maps every extension to a language cli-highlight supports", () => {
    for (const lang of Object.values(LANG_BY_EXT)) {
      expect(supportsLanguage(lang)).toBe(true)
    }
  })

  it("maps every filename to a language cli-highlight supports", () => {
    for (const lang of Object.values(LANG_BY_FILENAME)) {
      expect(supportsLanguage(lang)).toBe(true)
    }
  })
})

describe("tintAnsi", () => {
  it("opens with a named ANSI foreground and closes with a reset", () => {
    const out = tintAnsi("hi", "green")
    expect(out).toBe(`${ESC}[32mhi${RESET}`)
  })

  it("carries active ANSI SGR state across split lines for multi-line constructs (P19)", () => {
    const multi = `${ESC}[90m/*\n * line 2\n */${RESET}\nplain`
    const lines = splitAnsiLines(multi)
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe(`${ESC}[90m/*${ESC}[0m`)
    expect(lines[1]).toBe(`${ESC}[90m * line 2${ESC}[0m`)
    expect(lines[2]).toBe(`${ESC}[90m */${RESET}`)
    expect(lines[3]).toBe("plain")
    expect(highlightBlockLines("/*\n * c\n */", "typescript")).toHaveLength(3)
  })

  it("emits a truecolour foreground for a hex value", () => {
    const out = tintAnsi("hi", "#ff8800")
    expect(out).toBe(`${ESC}[38;2;255;136;0mhi${RESET}`)
  })

  it("re-asserts the outer colour after each inner default-fg reset (role wins)", () => {
    // highlighted `const` (blue) then plain text — the plain part must regain green.
    const highlighted = `${ESC}[34mconst${RESET} x`
    const out = tintAnsi(highlighted, "green")
    expect(out).toBe(`${ESC}[32m${ESC}[34mconst${RESET}${ESC}[32m x${RESET}`)
    // the inner keyword colour survives …
    expect(out).toContain(`${ESC}[34m`)
    // … and the role colour brackets it.
    expect(out.startsWith(`${ESC}[32m`)).toBe(true)
  })

  it("leaves text untouched for an unknown colour value", () => {
    expect(tintAnsi("hi", "not-a-colour")).toBe("hi")
    expect(tintAnsi("hi", "#xyzxyz")).toBe("hi")
  })

  it("lets an injected environment win over the process environment", () => {
    // The process is colour-capable here; the injected env says otherwise.
    expect(tintAnsi("hi", "green", { NO_COLOR: "1" })).toBe("hi")
    // An empty NO_COLOR does not disable colour (https://no-color.org).
    expect(tintAnsi("hi", "green", { NO_COLOR: "" })).toBe(`${ESC}[32mhi${RESET}`)
  })

  describe("with NO_COLOR set", () => {
    useNoColourEnv()

    it("returns the text verbatim for named, hex and nested colours", () => {
      expect(tintAnsi("hi", "green")).toBe("hi")
      expect(tintAnsi("hi", "#ff8800")).toBe("hi")
      const highlighted = `${ESC}[34mconst${RESET} x`
      // An inner colour already in the text is left as it is; no role colour
      // is added around or inside it.
      expect(tintAnsi(highlighted, "green")).toBe(highlighted)
    })

    it("still colours when the caller injects a colour-capable environment", () => {
      expect(tintAnsi("hi", "green", { TERM: "xterm-256color" })).toBe(`${ESC}[32mhi${RESET}`)
    })
  })
})

describe("stripAnsi", () => {
  it("removes color escape sequences", () => {
    expect(stripAnsi("[31mred[39m")).toBe("red")
  })
})
