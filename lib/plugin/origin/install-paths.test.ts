/**
 * Every install path records where the plugin came from (ADR-0209).
 *
 * An install that forgets exports as embedded, which is safe but silently turns
 * a reproducible plugin into a copy of whatever is on disk. This pins the rule
 * at the only place it can be pinned without running every installer: each
 * host command that puts plugin files on disk is invoked from a known module,
 * and each of those modules records an origin (or hands the install to one
 * that does). A new command, or a new caller of an existing one, fails here
 * until it is added, with its recording, to the table below.
 *
 * Only calls count. Command names in type tables, allow lists and `case`
 * labels move no files, so they are read from the syntax tree and ignored.
 */

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"

const ROOT = join(__dirname, "..", "..", "..")

const LOCAL_REPLACEMENT = "lib/plugin/local/install-from-directory.ts"
const MANAGER = "lib/plugin/core/manager.ts"
const VSCODE_INSTALL = "lib/plugin/vscode-shim/install-vscode-extension.ts"

const GITHUB_RECORD = "lib/plugin/origin/github-install-record.ts"

/** A call that writes the origin down, itself or through the shared GitHub record. */
const RECORDS = /\b(?:recordInstallOrigin|recordOrigin|recordGithubInstall)\(/

/**
 * Host install command → the modules allowed to invoke it, and the module that
 * records the origin for that call. A wrapper that stages for the manager
 * (`deferCommit`) is recorded by the manager method that commits it.
 */
const INSTALL_COMMANDS: Record<string, Record<string, string>> = {
  plugin_install_from_github: {
    [MANAGER]: GITHUB_RECORD,
    "lib/plugin/lifecycle/host-package-change.ts": GITHUB_RECORD,
    // Asks the paired Host, which records in the module above.
    "lib/plugin/lifecycle/paired-host-packages.ts": GITHUB_RECORD,
    // Stages an update; the updater records its origin once it committed.
    "lib/plugin/package/github-updates.ts": "lib/plugin/lifecycle/updater.ts",
  },
  plugin_stage_from_directory: { [MANAGER]: MANAGER },
  plugin_stage_version: {
    "lib/plugin/package/marketplace.ts": "lib/plugin/package/marketplace.ts",
  },
  plugin_install_from_directory: {
    [LOCAL_REPLACEMENT]: LOCAL_REPLACEMENT,
    "lib/plugin/distribution/seed-bundled-plugins.ts":
      "lib/plugin/distribution/seed-bundled-plugins.ts",
  },
  plugin_wasm_install_from_git: {
    "lib/plugin/package/git-installer.ts": "lib/plugin/package/git-installer.ts",
  },
  plugin_wasm_install_from_url: { "lib/plugin/package/http-installer.ts": MANAGER },
  plugin_bundle_install_from_url: { "lib/plugin/package/http-installer.ts": MANAGER },
  plugin_wasm_install_from_file: { "lib/plugin/package/local-installer.ts": MANAGER },
  plugin_bundle_install_from_file: { "lib/plugin/package/local-installer.ts": MANAGER },
  // The members' origins go through the shared local replacement.
  plugin_install_from_files: { "lib/plugin/cogpack/plugin-tree.ts": LOCAL_REPLACEMENT },
  plugin_cogpack_install_staged: {
    "lib/plugin/cogpack/transfer-install.ts": "lib/plugin/cogpack/transfer-install.ts",
  },
  // Sent to the Host a moved item lands on, which records in the same module.
  plugin_cogpack_transfer_install: {
    "lib/remote-host/migration/plugin-transfer.ts": "lib/plugin/cogpack/transfer-install.ts",
  },
  plugin_vscode_install_vsix: { [VSCODE_INSTALL]: VSCODE_INSTALL },
  plugin_vscode_install_vsix_from_path: { [VSCODE_INSTALL]: VSCODE_INSTALL },
}

/**
 * A host command that puts plugin files on disk, by the names those commands
 * use. The Python ones install the interpreter tooling, not a plugin.
 */
const INSTALL_COMMAND = /^plugin_(?!python_)(?:stage|(?:[a-z]+_)*install)(?:_[a-z_]+)?$/

/** Plugin rows written without any host command at all. */
const ROW_ONLY_INSTALLS = ["components/plugins/dialogs/plugin-import-dialog.tsx"]

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|stories)\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

const files = ["lib", "components", "hooks", "stores", "cli/src"].flatMap((dir) =>
  sourceFiles(join(ROOT, dir)).map((full) => ({
    path: relative(ROOT, full),
    text: readFileSync(full, "utf8"),
  }))
)

/** The command a string literal sends: one passed to a call, or a parameter's default. */
function sentCommand(node: ts.Node): string | undefined {
  if (!ts.isStringLiteral(node) || !INSTALL_COMMAND.test(node.text)) return undefined
  const { parent } = node
  const sent =
    (ts.isCallExpression(parent) && parent.arguments.includes(node)) ||
    (ts.isParameter(parent) && parent.initializer === node)
  return sent ? node.text : undefined
}

function installCallSites(path: string, text: string): string[] {
  const found = new Set<string>()
  const visit = (node: ts.Node): void => {
    const command = sentCommand(node)
    if (command) found.add(command)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true))
  return [...found]
}

/** command → modules that send it, read from the source tree. */
const callers: Record<string, string[]> = {}
for (const file of files) {
  if (!/"plugin_[a-z_]*(?:install|stage)/.test(file.text)) continue
  for (const command of installCallSites(file.path, file.text)) {
    ;(callers[command] ??= []).push(file.path)
  }
}

describe("install origin coverage", () => {
  it("no install command is sent that the table does not know", () => {
    expect(Object.keys(callers).sort()).toEqual(Object.keys(INSTALL_COMMANDS).sort())
  })

  it.each(Object.keys(INSTALL_COMMANDS))("%s is only invoked from known modules", (command) => {
    expect((callers[command] ?? []).sort()).toEqual(Object.keys(INSTALL_COMMANDS[command]).sort())
  })

  it("counts calls and defaults, not type tables, lists or case labels", () => {
    const sites = (text: string) => installCallSites("probe.ts", text)
    expect(sites('invoke<T>("plugin_install", {})')).toEqual(["plugin_install"])
    expect(sites('packages.native("plugin_vscode_install_vsix", {})')).toEqual([
      "plugin_vscode_install_vsix",
    ])
    expect(sites('function f(command = "plugin_wasm_install_from_url") {}')).toEqual([
      "plugin_wasm_install_from_url",
    ])
    expect(sites('type C = "plugin_install" | "other"')).toEqual([])
    expect(sites('const COMMANDS = new Set(["plugin_install"])')).toEqual([])
    expect(sites('switch (c) { case "plugin_install": break }')).toEqual([])
  })

  it("every module that records an origin for an install actually does", () => {
    const recorders = new Set([
      ...Object.values(INSTALL_COMMANDS).flatMap((map) => Object.values(map)),
      ...ROW_ONLY_INSTALLS,
    ])
    for (const path of recorders) {
      const file = files.find((candidate) => candidate.path === path)
      expect({ path, records: RECORDS.test(file?.text ?? "") }).toEqual({
        path,
        records: true,
      })
    }
  })

  it("the manager records an origin in each of its install entry points", () => {
    const manager = files.find((file) => file.path === "lib/plugin/core/manager.ts")!.text
    for (const method of [
      "async installPlugin(",
      "async installPluginFromGithub(",
      "async installWasmPluginFromLocalFile(",
      "async installWasmPluginFromUrl(",
      "async registerDiskPlugin(",
    ]) {
      const start = manager.indexOf(method)
      expect({ method, found: start >= 0 }).toEqual({ method, found: true })
      const next = manager.indexOf("\n  async ", start + method.length)
      const body = manager.slice(start, next === -1 ? undefined : next)
      expect({ method, records: RECORDS.test(body) }).toEqual({
        method,
        records: true,
      })
    }
  })
})
