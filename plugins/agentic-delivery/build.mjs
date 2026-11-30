import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { runInNewContext } from "node:vm"
import { build } from "esbuild"
import JSZip from "jszip"

const pluginRoot = dirname(fileURLToPath(import.meta.url))

/**
 * The host evaluates an installed entry inside a CommonJS wrapper and hands
 * out its own copies of a closed set of modules
 * (`lib/plugin/core/shared-modules.ts`): the SDK and its subpaths, React and
 * the UI kit. The bundle is CJS with exactly those external. `definePlugin`
 * and `definePluginManifest` are identity seams; this stand-in lets the build
 * read the module's manifest without loading the host.
 */
const SDK_STANDIN = {
  definePlugin: (definition) => definition,
  definePluginManifest: (manifest) => manifest,
}

/** The host-shared modules the bundle may leave external. */
export const SHARED_EXTERNALS = [
  "@cognia/plugin-sdk",
  "@cognia/plugin-sdk/*",
  "@cognia/plugin-ui",
  "react",
  "react/jsx-runtime",
]

/**
 * The UI modules are only touched when a view renders, never while the
 * manifest is read; any property of this stand-in is another stand-in.
 */
function uiStandin() {
  const target = function standin() {}
  return new Proxy(target, {
    get: (_target, property) => (property === "__esModule" ? true : uiStandin()),
    apply: () => uiStandin(),
    construct: () => uiStandin(),
  })
}

function isSharedExternal(id) {
  return SHARED_EXTERNALS.some((name) =>
    name.endsWith("/*") ? id.startsWith(name.slice(0, -1)) : id === name
  )
}

/**
 * Bundle the entry. With `manifestBytes`, the entry's `../plugin.json` import
 * resolves to those bytes instead of the file on disk, so the bundle embeds
 * the manifest this build is about to write.
 */
async function bundle(manifestBytes) {
  const manifestPath = join(pluginRoot, "plugin.json")
  const result = await build({
    // Source-path comments in the bundle are relative to this; pin it so the
    // output does not depend on where the build was launched from.
    absWorkingDir: pluginRoot,
    entryPoints: [join(pluginRoot, "src/index.ts")],
    bundle: true,
    format: "cjs",
    platform: "neutral",
    target: "es2022",
    jsx: "automatic",
    external: SHARED_EXTERNALS,
    write: false,
    plugins: manifestBytes
      ? [
          {
            name: "generated-manifest",
            setup(pluginBuild) {
              // Non-file namespaces preserve their path verbatim in esbuild's
              // output comments. Keep this virtual ID independent of checkout.
              pluginBuild.onResolve({ filter: /^\.\.\/plugin\.json$/ }, (args) =>
                resolve(args.resolveDir, args.path) === manifestPath
                  ? { path: "plugin.json", namespace: "generated-manifest" }
                  : undefined
              )
              pluginBuild.onLoad({ filter: /.*/, namespace: "generated-manifest" }, () => ({
                contents: manifestBytes,
                loader: "json",
              }))
            },
          },
        ]
      : [],
  })
  return result.outputFiles[0].contents
}

/**
 * Evaluate a bundle the way the host does; any dependency outside the shared
 * set fails. `required` collects what the bundle asked for.
 */
export function evaluateBundle(code, required = new Set()) {
  const pluginModule = { exports: {} }
  runInNewContext(Buffer.from(code).toString("utf8"), {
    module: pluginModule,
    exports: pluginModule.exports,
    require: (id) => {
      required.add(id)
      if (id === "@cognia/plugin-sdk") return SDK_STANDIN
      if (isSharedExternal(id)) return uiStandin()
      throw new Error(`Unexpected runtime dependency: ${id}`)
    },
  })
  return pluginModule.exports
}

/**
 * Regenerate `plugin.json` from the module manifest, write `dist/index.js`,
 * and (with `pack`) the deterministic install ZIP.
 *
 * The entry imports `../plugin.json`, so the bundle is built a second time
 * with the regenerated manifest injected: one run is enough for the packaged
 * JSON, the bundled JSON and the module manifest to agree.
 */
export async function buildPlugin({ outputDirectory = pluginRoot, pack = false } = {}) {
  const manifestPath = join(outputDirectory, "plugin.json")
  const first = evaluateBundle(await bundle())
  const manifestBytes = Buffer.from(`${JSON.stringify(first.manifest, null, 2)}\n`)
  const code = await bundle(manifestBytes)
  await mkdir(outputDirectory, { recursive: true })
  await writeFile(manifestPath, manifestBytes)
  const entryPath = join(outputDirectory, "dist/index.js")
  await mkdir(dirname(entryPath), { recursive: true })
  await writeFile(entryPath, code)
  let archivePath
  if (pack) {
    const zip = new JSZip()
    const date = new Date("1980-01-01T00:00:00.000Z")
    zip.file("plugin.json", manifestBytes, { date, createFolders: false })
    zip.file("dist/index.js", code, { date, createFolders: false })
    zip.file("README.md", await readFile(join(pluginRoot, "README.md")), {
      date,
      createFolders: false,
    })
    archivePath = join(outputDirectory, "agentic-delivery.zip")
    await writeFile(
      archivePath,
      await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
    )
  }
  return { manifestPath, entryPath, archivePath }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildPlugin({ pack: process.argv.includes("--pack") })
    .then(({ archivePath, entryPath }) => {
      console.log(`Built ${archivePath ?? entryPath}`)
    })
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
