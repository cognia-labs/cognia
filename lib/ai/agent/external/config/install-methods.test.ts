/** @jest-environment node */
import { execFileSync } from "node:child_process"

import { EXTERNAL_AGENT_RUNTIMES, installMethodsFor } from "./install-catalog"
import { installMethodOf, pickInstallMethod } from "./install-methods"

describe("installMethodOf", () => {
  it.each([
    [{ kind: "npm", package: "@example/agent@1.2.3" }, "npm install -g @example/agent@1.2.3"],
    [{ kind: "brew", formula: "example/tap/agent" }, "brew install example/tap/agent"],
    [{ kind: "brew", formula: "agent", cask: true }, "brew install --cask agent"],
    [
      { kind: "uv", package: "agent==1.0", args: ["--python", "python3.12"] },
      "uv tool install --python python3.12 agent==1.0",
    ],
  ] as const)("starts for %j exactly the command it shows", (source, display) => {
    const method = installMethodOf(source as Parameters<typeof installMethodOf>[0])
    expect(method.display).toBe(display)
    expect([method.command, ...method.args].join(" ")).toBe(display)
    expect(method.requires).toEqual([method.command])
  })

  it("quotes a Python extra where it is shown, because zsh reads brackets as a pattern", () => {
    const method = installMethodOf({ kind: "uv", package: "agent[acp]" })
    expect(method.display).toBe("uv tool install 'agent[acp]'")
    expect(method.args).toEqual(["tool", "install", "agent[acp]"])
  })

  it("pipes a vendor script into its shell, with the variables it needs", () => {
    const url = "https://example.test/install"
    const bash = installMethodOf({ kind: "script", url, shell: "bash", env: { QUIET: "1" } })
    expect(bash.display).toBe(`curl -fsSL ${url} | QUIET=1 bash`)
    expect(bash.args).toEqual(["-o", "pipefail", "-c", bash.display])
    expect(bash.requires).toEqual(["curl", "bash"])
    expect(installMethodOf({ kind: "script", url, shell: "sh" }).display).toBe(
      `curl -fsSL ${url} | sh`
    )
  })

  it.each(["sh", "bash"] as const)("reports a %s script that did not download", (shell) => {
    const { command, args } = installMethodOf({
      kind: "script",
      // Nothing listens there, so curl fails and the shell gets an empty script.
      url: "https://127.0.0.1:1/install",
      shell,
    })
    expect(() => execFileSync(command, args, { stdio: "ignore" })).toThrow()
  })
})

describe("pickInstallMethod", () => {
  const methods = installMethodsFor("codex-app-server")

  it("takes the first method whose programs are present", async () => {
    await expect(pickInstallMethod(methods, async () => true)).resolves.toBe(methods[0])
    await expect(pickInstallMethod(methods, async (p) => p === "brew")).resolves.toBe(methods[1])
    await expect(pickInstallMethod(methods, async () => false)).resolves.toBeUndefined()
  })

  it("needs every program of a script, not just curl", async () => {
    const script = installMethodsFor("droid")
    await expect(pickInstallMethod(script, async (p) => p === "curl")).resolves.toBeUndefined()
    await expect(pickInstallMethod(script, async () => true)).resolves.toBe(script[0])
  })
})

describe("the catalog's install methods", () => {
  it("lists them for the engines that document a command, and for no other", () => {
    const without = EXTERNAL_AGENT_RUNTIMES.filter(
      (entry) => entry.ownership === "system" && !entry.install
    ).map((entry) => entry.runtimeId)
    // Their vendors document no command that runs without a person signing in,
    // unpacking an archive or adding a package source.
    expect(without.sort()).toEqual([
      "antigravity-acp",
      "codebuff",
      "crush",
      "kiro-cli",
      "mimo-code",
      "muse",
      "rovo-dev",
    ])
    expect(installMethodsFor("unknown")).toEqual([])
  })

  it("installs a different OpenCode for each of the two that share a program", () => {
    expect(installMethodsFor("opencode")[0].display).toBe("npm install -g opencode-ai@1")
    expect(installMethodsFor("opencode-acp")[0].display).toBe("npm install -g @opencode/cli")
  })
})
