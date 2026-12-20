import { hostNativeCommand } from "./commands"
import type { HostPackage } from "./types"

type CommandPackage = Pick<HostPackage, "id" | "name" | "scope" | "source">

const claude: CommandPackage = {
  id: "review@acme",
  name: "review",
  scope: "user",
  source: {
    kind: "marketplace",
    spec: "review@acme",
    marketplace: { kind: "github", spec: "acme/plugins" },
  },
}

describe("hostNativeCommand", () => {
  it("spells Claude Code's plugin commands with the package scope", () => {
    expect(hostNativeCommand("claude-code", claude, "install")).toBe(
      "claude plugin marketplace add acme/plugins && claude plugin install review@acme -s user"
    )
    expect(hostNativeCommand("claude-code", { ...claude, scope: "project" }, "disable")).toBe(
      "claude plugin disable review@acme -s project"
    )
    expect(hostNativeCommand("claude-code", claude, "uninstall")).toBe(
      "claude plugin uninstall review@acme -s user"
    )
    expect(hostNativeCommand("claude-code", claude, "enable")).toBe(
      "claude plugin enable review@acme -s user"
    )
    expect(hostNativeCommand("claude-code", claude, "update")).toBe(
      "claude plugin update review@acme -s user"
    )
    const local = {
      ...claude,
      source: { ...claude.source, marketplace: { kind: "local", spec: "/m" } },
    }
    expect(hostNativeCommand("claude-code", local, "install")).toBe(
      "claude plugin install review@acme -s user"
    )
  })

  it("has no Codex enable/disable and upgrades through the marketplace", () => {
    const codex: CommandPackage = {
      id: "pdf@team",
      name: "PDF",
      scope: "user",
      source: {
        kind: "marketplace",
        spec: "pdf@team",
        marketplace: { kind: "git", spec: "https://github.com/acme/p.git" },
      },
    }
    expect(hostNativeCommand("codex", codex, "install")).toBe(
      "codex plugin marketplace add https://github.com/acme/p.git && codex plugin add pdf@team"
    )
    expect(hostNativeCommand("codex", codex, "uninstall")).toBe("codex plugin remove pdf@team")
    expect(hostNativeCommand("codex", codex, "update")).toBe(
      "codex plugin marketplace upgrade team"
    )
    expect(hostNativeCommand("codex", codex, "enable")).toBeNull()
    expect(hostNativeCommand("codex", codex, "disable")).toBeNull()
    expect(
      hostNativeCommand(
        "codex",
        { ...codex, source: { kind: "unknown", spec: "", marketplace: null }, id: "x" },
        "update"
      )
    ).toBeNull()
  })

  it("maps Gemini CLI scopes to user/workspace", () => {
    const gemini: CommandPackage = {
      id: "gcp",
      name: "gcp",
      scope: "project",
      source: { kind: "git", spec: "https://github.com/acme/gcp", marketplace: null },
    }
    expect(hostNativeCommand("gemini-cli", gemini, "install")).toBe(
      "gemini extensions install https://github.com/acme/gcp"
    )
    expect(hostNativeCommand("gemini-cli", gemini, "enable")).toBe(
      "gemini extensions enable --scope workspace gcp"
    )
    expect(hostNativeCommand("gemini-cli", { ...gemini, scope: "user" }, "disable")).toBe(
      "gemini extensions disable --scope user gcp"
    )
    expect(hostNativeCommand("gemini-cli", gemini, "uninstall")).toBe(
      "gemini extensions uninstall gcp"
    )
    expect(hostNativeCommand("gemini-cli", gemini, "update")).toBe("gemini extensions update gcp")
    expect(
      hostNativeCommand(
        "gemini-cli",
        { ...gemini, source: { kind: "unknown", spec: "", marketplace: null } },
        "install"
      )
    ).toBeNull()
  })

  it("only manages OpenCode's global config from its CLI", () => {
    const opencode: CommandPackage = {
      id: "opencode-wakatime",
      name: "opencode-wakatime",
      scope: "user",
      source: { kind: "npm", spec: "opencode-wakatime@1.2.0", marketplace: null },
    }
    expect(hostNativeCommand("opencode", opencode, "install")).toBe(
      "opencode plugin add opencode-wakatime@1.2.0"
    )
    expect(hostNativeCommand("opencode", opencode, "uninstall")).toBe(
      "opencode plugin remove opencode-wakatime@1.2.0"
    )
    expect(hostNativeCommand("opencode", opencode, "update")).toBe(
      "opencode plugin update opencode-wakatime"
    )
    expect(hostNativeCommand("opencode", opencode, "disable")).toBeNull()
    expect(hostNativeCommand("opencode", { ...opencode, scope: "project" }, "install")).toBeNull()
    expect(
      hostNativeCommand(
        "opencode",
        { ...opencode, source: { kind: "local", spec: "", marketplace: null } },
        "update"
      )
    ).toBeNull()
  })

  it("has no Cursor CLI and quotes for the target shell", () => {
    expect(hostNativeCommand("cursor", claude, "install")).toBeNull()
    const pi: CommandPackage = {
      id: "npm:pi-memory",
      name: "pi-memory",
      scope: "project",
      source: { kind: "local", spec: "./my ext", marketplace: null },
    }
    expect(hostNativeCommand("pi", pi, "install")).toBe("pi install './my ext' -l --approve")
    expect(hostNativeCommand("pi", pi, "install", "windows")).toBe(
      'pi install "./my ext" -l --approve'
    )
    expect(hostNativeCommand("pi", { ...pi, scope: "user" }, "uninstall")).toBe(
      "pi remove './my ext'"
    )
    expect(hostNativeCommand("pi", pi, "update")).toBe("pi update --extension './my ext' --approve")
    expect(
      hostNativeCommand(
        "pi",
        {
          id: "npm:pi-memory",
          name: "pi-memory",
          scope: "project",
          source: { kind: "npm", spec: "npm:pi-memory@0.5.0", marketplace: null },
        },
        "update"
      )
    ).toBe("pi install npm:pi-memory@0.5.0 -l --approve")
    expect(hostNativeCommand("pi", pi, "enable")).toBeNull()
  })
})
