import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Import a TypeScript module, with everything it imports, into a Node script.
 *
 * Node strips types on its own, but it does not resolve the extensionless
 * imports the sources use, so the module is bundled first.
 *
 * @param {string} file absolute path of the module
 * @returns {Promise<Record<string, any>>} its exports
 */
export async function importTsModule(file) {
  const esbuild = await import("esbuild")
  const directory = mkdtempSync(path.join(tmpdir(), "import-ts-module-"))
  const outfile = path.join(directory, "module.mjs")
  try {
    await esbuild.build({
      entryPoints: [file],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile,
      logLevel: "silent",
    })
    return await import(pathToFileURL(outfile).href)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
