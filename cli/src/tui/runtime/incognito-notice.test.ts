/**
 * @jest-environment node
 */
jest.mock("@/lib/ai/agent/external/config/presets", () => ({
  getPresetConfig: (id: string) => (id === "codex" ? { name: "Codex CLI" } : null),
}))

import { incognitoBackendNotice } from "./incognito-notice"

describe("incognitoBackendNotice", () => {
  it("warns an incognito chat that an external agent keeps its own history, in English", () => {
    const notice = incognitoBackendNotice({ agentBackend: "codex", locale: "en" }, true)
    expect(notice).toMatch(/^Incognito:/)
    expect(notice).toContain("Codex CLI saves its own session history on disk")
    expect(notice).toContain("Cognia cannot turn that off")
  })

  it("warns in Chinese for the zh-CN locale", () => {
    const notice = incognitoBackendNotice({ agentBackend: "codex", locale: "zh-CN" }, true)
    expect(notice).toMatch(/^无痕模式：/)
    expect(notice).toContain("Codex CLI 会在磁盘上保存它自己的会话记录")
  })

  it("names an agent without a preset by its id rather than dropping the warning", () => {
    expect(incognitoBackendNotice({ agentBackend: "my-agent", locale: "en" }, true)).toContain(
      "my-agent saves its own session history"
    )
  })

  it("says nothing for the built-in agent or a chat that is not incognito", () => {
    expect(incognitoBackendNotice({ agentBackend: "builtin", locale: "en" }, true)).toBeUndefined()
    expect(incognitoBackendNotice({ agentBackend: undefined, locale: "en" }, true)).toBeUndefined()
    expect(incognitoBackendNotice({ agentBackend: "codex", locale: "en" }, false)).toBeUndefined()
  })
})
