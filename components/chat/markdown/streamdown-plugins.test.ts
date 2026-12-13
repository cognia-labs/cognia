import { CHAT_CODE_THEME } from "@/lib/chat/code-theme"
import { chatCodeThemeInputs } from "@/lib/shiki/chat-code-themes"

import { selectStreamdownPlugins, streamdownPlugins } from "./streamdown-plugins"

/** `@streamdown/code` is stubbed under Jest; the stub records its options. */
const codeThemes = (plugins: { code?: unknown }) =>
  (plugins.code as { options: { themes: unknown[] } }).options.themes

describe("streamdownPlugins", () => {
  it("is the full set, its code plugin on the chat's default theme pair", () => {
    expect(Object.keys(streamdownPlugins).sort()).toEqual(["cjk", "code", "math", "mermaid"])
    expect(codeThemes(streamdownPlugins)).toEqual(chatCodeThemeInputs(CHAT_CODE_THEME))
  })
})

describe("selectStreamdownPlugins", () => {
  it("answers the shared default set for the default knobs", () => {
    expect(selectStreamdownPlugins()).toBe(streamdownPlugins)
    expect(selectStreamdownPlugins({ math: true, mermaid: true, codeTheme: "one" })).toBe(
      streamdownPlugins
    )
  })

  it("leaves math and mermaid out when their knobs are off, keeping one set per combination", () => {
    const none = selectStreamdownPlugins({ math: false, mermaid: false })
    expect(Object.keys(none).sort()).toEqual(["cjk", "code"])
    expect(none.code).toBe(streamdownPlugins.code)
    expect(selectStreamdownPlugins({ math: false, mermaid: false })).toBe(none)
  })

  it("builds the code plugin for another theme pair once and shares it across toggles", () => {
    const github = selectStreamdownPlugins({ codeTheme: "github" })
    expect(codeThemes(github)).toEqual(
      chatCodeThemeInputs({ light: "github-light-default", dark: "github-dark-default" })
    )
    expect(selectStreamdownPlugins({ codeTheme: "github", mermaid: false }).code).toBe(github.code)
  })
})
