/** @jest-environment node */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

import {
  bindPluginRootInShellCommand,
  hostHookCommandShell,
  replacePluginRootTokens,
} from "./plugin-root-tokens"

describe("replacePluginRootTokens", () => {
  it.each([
    "${COGNIA_PLUGIN_ROOT}",
    "${CLAUDE_PLUGIN_ROOT}",
    "${CODEX_PLUGIN_ROOT}",
    "${extensionPath}",
  ])("binds %s to the installed plugin directory", (token) => {
    expect(replacePluginRootTokens(`${token}/bin/server`, "/plugins/acme")).toBe(
      "/plugins/acme/bin/server"
    )
  })

  it("recursively binds tokens without mutating the source object", () => {
    const source = {
      command: "${COGNIA_PLUGIN_ROOT}/server",
      args: ["--config", "${CLAUDE_PLUGIN_ROOT}/config.json"],
      nested: { cwd: "${extensionPath}" },
    }

    expect(replacePluginRootTokens(source, "/plugins/acme")).toEqual({
      command: "/plugins/acme/server",
      args: ["--config", "/plugins/acme/config.json"],
      nested: { cwd: "/plugins/acme" },
    })
    expect(source.command).toBe("${COGNIA_PLUGIN_ROOT}/server")
  })

  it("preserves identity when the install root is unavailable", () => {
    const source = { command: "${COGNIA_PLUGIN_ROOT}/server" }
    expect(replacePluginRootTokens(source, "")).toBe(source)
  })
})

// `hooks/plugin-root-binding.json` is read by this suite and by
// `crates/cognia-plugin-runtime/src/command_hooks.rs`, so both collectors bind
// a plugin root into command text the same way (ADR-0040, Q2).
interface BindingTable {
  posixRoot: string
  windowsRoot: string
  cases: { name: string; args: string; argv: string[]; posix: string; windows: string }[]
}

const BINDING = JSON.parse(
  readFileSync(path.join(__dirname, "..", "..", "..", "hooks", "plugin-root-binding.json"), "utf8")
) as BindingTable

describe("bindPluginRootInShellCommand", () => {
  const cases = BINDING.cases.map((c) => [c.name, c] as const)

  it.each(cases)("%s: the text sh runs", (_name, c) => {
    expect(bindPluginRootInShellCommand(c.args, BINDING.posixRoot, "posix")).toBe(c.posix)
  })

  it.each(cases)("%s: the text cmd runs", (_name, c) => {
    expect(bindPluginRootInShellCommand(c.args, BINDING.windowsRoot, "cmd")).toBe(c.windows)
  })

  const posixOnly = process.platform === "win32" ? it.skip : it
  posixOnly.each(cases)("%s: the arguments sh produces", (_name, c) => {
    const bound = bindPluginRootInShellCommand(
      `printf '%s\\n' ${c.args}`,
      BINDING.posixRoot,
      "posix"
    )
    const printed = execFileSync("sh", ["-c", bound], { encoding: "utf8" })
    expect(printed.split("\n").slice(0, -1)).toEqual(
      c.argv.map((arg) => arg.replaceAll("{root}", BINDING.posixRoot))
    )
  })

  it("leaves the command alone without an install root", () => {
    expect(bindPluginRootInShellCommand("node ${CLAUDE_PLUGIN_ROOT}/x", "", "posix")).toBe(
      "node ${CLAUDE_PLUGIN_ROOT}/x"
    )
  })

  it("picks cmd on Windows and sh everywhere else", () => {
    expect(hostHookCommandShell("win32")).toBe("cmd")
    expect(hostHookCommandShell("darwin")).toBe("posix")
    expect(hostHookCommandShell("linux")).toBe("posix")
  })
})
