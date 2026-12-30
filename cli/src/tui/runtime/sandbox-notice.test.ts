/**
 * @jest-environment node
 */
import { sandboxPlatformNotice } from "./sandbox-notice"

const on = { enabled: true, tier: "os" as const }

describe("sandboxPlatformNotice", () => {
  it("says what is refused on Windows and how to work without the sandbox, in English", () => {
    const notice = sandboxPlatformNotice(
      { agentBackend: "builtin", locale: "en", sandbox: on },
      "win32"
    )
    expect(notice).toMatch(/^The sandbox is on, but it only partly works on Windows\./)
    expect(notice).toContain("/sandbox off")
    expect(notice).toContain("cognia-agent config set sandbox.enabled false")
  })

  it("says it in Chinese for the zh-CN locale", () => {
    const notice = sandboxPlatformNotice(
      { agentBackend: undefined, locale: "zh-CN", sandbox: on },
      "win32"
    )
    expect(notice).toMatch(/^沙箱已开启，但在 Windows 上只能部分工作/)
    expect(notice).toContain("cognia-agent config set sandbox.enabled false")
  })

  it("says nothing where the sandbox works, is off, or belongs to an external agent", () => {
    const builtin = { agentBackend: "builtin", locale: "en", sandbox: on } as const
    expect(sandboxPlatformNotice(builtin, "darwin")).toBeUndefined()
    expect(sandboxPlatformNotice(builtin, "linux")).toBeUndefined()
    expect(
      sandboxPlatformNotice({ ...builtin, sandbox: { enabled: false } }, "win32")
    ).toBeUndefined()
    expect(sandboxPlatformNotice({ ...builtin, agentBackend: "codex" }, "win32")).toBeUndefined()
  })
})
