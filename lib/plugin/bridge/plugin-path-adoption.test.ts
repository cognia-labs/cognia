import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  __resetDeclaredModalsForTesting,
  openDeclaredModal,
} from "@cognia/plugin-contract/stores/plugin-runtime/plugin-modal-store"
import { registerModalMountsForPlugin } from "./modal-mount-bridge"

const CONTRACT_BRIDGES = join(__dirname, "../../../packages/plugin-contract/src/lib/plugin/bridge")
const CONTRACT_IMPORT = "@cognia/plugin-contract/lib/plugin/bridge/"

interface InstallRootUse {
  /** Joined to an entry through `resolvePluginPath`. */
  resolved: number
  /** Handed on unchanged to another function. */
  forwarded: number
  /** Anything else: a template, a concatenation, a `join`. */
  raw: string[]
}

/** How a bridge uses the `installRoot` it is given. */
function installRootUse(file: string, text: string): InstallRootUse {
  const use: InstallRootUse = { resolved: 0, forwarded: 0, raw: [] }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "installRoot") {
      const { parent } = node
      if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
        const callee = parent.expression.getText()
        if (callee === "resolvePluginPath" && parent.arguments[0] === node) use.resolved += 1
        else if (/(?:^|\.)(?:join|resolve|concat)$/.test(callee)) use.raw.push(parent.getText())
        else use.forwarded += 1
      } else if (
        !ts.isParameter(parent) &&
        !ts.isPropertySignature(parent) &&
        !ts.isPropertyAssignment(parent) &&
        !ts.isShorthandPropertyAssignment(parent) &&
        !ts.isBindingElement(parent)
      ) {
        use.raw.push(parent.getText())
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
  return use
}

const bridges = [__dirname, CONTRACT_BRIDGES].flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => {
      const text = readFileSync(join(dir, name), "utf8")
      return { name, dir, text, use: installRootUse(name, text) }
    })
    .filter(({ use }) => use.resolved + use.forwarded + use.raw.length > 0)
)

describe("plugin path resolver adoption", () => {
  it("finds the bridges on both sides of the contract package", () => {
    expect(bridges.filter(({ dir }) => dir === __dirname).length).toBeGreaterThanOrEqual(18)
    expect(bridges.filter(({ dir }) => dir === CONTRACT_BRIDGES).map(({ name }) => name)).toEqual([
      "modal-mount-bridge.ts",
    ])
  })

  it.each(
    bridges.map((bridge) => [bridge.dir === __dirname ? "host" : "contract", bridge] as const)
  )("%s $name resolves every entry through resolvePluginPath", (_side, { name, text, use }) => {
    expect(use.raw).toEqual([])
    if (use.resolved > 0) return
    // A wrapper that only forwards is as safe as the contract bridge it wraps,
    // which this suite checks on its own.
    expect(text).toContain(`from "${CONTRACT_IMPORT}${name.replace(/\.tsx?$/, "")}"`)
    expect(existsSync(join(CONTRACT_BRIDGES, name))).toBe(true)
  })

  it("reports an install root joined without the resolver", () => {
    expect(installRootUse("x.ts", "importer(`${installRoot}/${def.entry}`)").raw).toHaveLength(1)
    expect(installRootUse("x.ts", 'importer(installRoot + "/" + def.entry)').raw).toHaveLength(1)
    expect(installRootUse("x.ts", "importer(path.join(installRoot, def.entry))").raw).toHaveLength(
      1
    )
    expect(installRootUse("x.ts", "importer(resolvePluginPath(installRoot, e))")).toEqual({
      resolved: 1,
      forwarded: 0,
      raw: [],
    })
  })
})

describe("modal mounts through the Host wrapper", () => {
  const manifest = (entry: string) =>
    ({
      id: "demo",
      modalMounts: [{ id: "wizard", label: "Wizard", entry, export: "Modal" }],
    }) as PluginManifest

  beforeEach(() => __resetDeclaredModalsForTesting())

  it("imports the entry inside the plugin's own directory", async () => {
    const importer = jest.fn(async () => ({ Modal: () => null }))
    await registerModalMountsForPlugin(manifest("./dist//m.js"), "/p/demo/", { importer })
    await openDeclaredModal("demo", "wizard")
    expect(importer).toHaveBeenCalledWith("/p/demo/dist/m.js")
  })

  it.each(["../other/m.js", "/etc/m.js", "https://example.com/m.js"])(
    "never imports %s",
    async (entry) => {
      const importer = jest.fn(async () => ({ Modal: () => null }))
      await expect(
        registerModalMountsForPlugin(manifest(entry), "/p/demo", { importer })
      ).rejects.toThrow("Unsafe plugin-relative path")
      expect(await openDeclaredModal("demo", "wizard")).toBeNull()
      expect(importer).not.toHaveBeenCalled()
    }
  )
})
