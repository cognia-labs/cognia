// Node-only entry points need their own staged closure: the renderer must never
// import an SDK, and an external SDK import must still work outside this repo.
import { createHash } from "node:crypto"
import fs from "node:fs"
import { isBuiltin } from "node:module"
import os from "node:os"
import path from "node:path"
import { buildSync, version as esbuildVersion } from "esbuild"
import { findInstalledPackage } from "./copy-runtime-closure.mjs"

export const NATIVE_AGENT_BRIDGES = Object.freeze({
  codebuff: { source: "packages/agent-codebuff/src/node-bridge.ts", args: ["--cognia-codebuff-bridge"] },
  "crush-http": { source: "packages/agent-crush/src/node-bridge.ts", args: ["--cognia-crush-bridge"] },
  "hermes-probe": { source: "packages/agent-acp/src/hermes-gateway-probe.ts", args: ["--hermes-gateway-probe"] },
  "hermes-acp": { source: "packages/agent-acp/src/hermes-acp-bridge.ts", args: ["--cognia-hermes-acp"] },
})
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
const json = (value) => JSON.stringify(value, null, 2) + "\n"

// Plain Node Host archives sign Mach-O helpers after copying the brain.
// Keep these pins in the entry itself, at a fixed location independent of
// esbuild's output syntax. Signing can then bind the final helper digest.
export function nativeBridgePinsHeader(pins) {
  return `const __cogniaNativePins=${JSON.stringify(pins)};\n`
}

export const nativeBridgePinsPlugin = {
  name: "native-bridge-pins",
  setup(build) {
    build.onLoad({ filter: /sidecar[\\/]native-agents[\\/]pins\.json$/ }, () => ({
      contents:
        "export default (typeof __cogniaNativePins !== 'undefined' ? __cogniaNativePins : globalThis.__cogniaNativePins)",
      loader: "js",
    }))
  },
}

function inventory(dir, prefix = "") {
  const files = {}
  for (const name of fs.readdirSync(dir).sort()) {
    const relative = prefix + name
    const file = path.join(dir, name)
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) throw new Error(`native bridge staging refuses symlink: ${relative}`)
    if (stat.isDirectory()) Object.assign(files, inventory(file, relative + "/"))
    else if (stat.isFile()) files[relative] = digest(fs.readFileSync(file))
    else throw new Error(`native bridge staging refuses non-file: ${relative}`)
  }
  return files
}

// Keep the SDK's dynamic import boundary: the child installs its network and
// subprocess policy before evaluating this module. Only its ESM entry is used.
function stageCodebuff(sdkRoot, scratch, platform, arch) {
  const dest = path.join(scratch, "node_modules/@codebuff/sdk")
  fs.mkdirSync(path.join(dest, "dist"), { recursive: true })
  fs.copyFileSync(path.join(sdkRoot, "package.json"), path.join(dest, "package.json"))
  const bundle = buildSync({
    absWorkingDir: sdkRoot, entryPoints: ["dist/index.mjs"], bundle: true, write: false,
    platform: "node", format: "esm", target: "node26", minifyWhitespace: true, minifyIdentifiers: true,
    banner: { js: 'import {createRequire as __cr} from "node:module"; const require=__cr(import.meta.url);' },
    external: ["web-tree-sitter"],
  })
  fs.writeFileSync(path.join(dest, "dist/index.mjs"), bundle.outputFiles[0].contents)
  fs.cpSync(path.join(sdkRoot, "dist/wasm"), path.join(dest, "dist/wasm"), { recursive: true })
  // The parser uses both import and require.resolve to locate its WASM.
  const parser = findInstalledPackage("web-tree-sitter", sdkRoot)
  const parserDest = path.join(scratch, "node_modules/web-tree-sitter")
  fs.mkdirSync(parserDest)
  for (const file of ["package.json", "tree-sitter.js", "tree-sitter.cjs", "tree-sitter.wasm", "LICENSE"])
    fs.copyFileSync(path.join(parser, file), path.join(parserDest, file))

  // One portable trust anchor for every build host. Only Codebuff can spawn
  // rg and it requires the macOS/Linux network-off sandbox.
  const platformFiles = {}
  for (const target of ["arm64-darwin", "x64-darwin", "arm64-linux", "x64-linux"]) {
    const file = `dist/vendor/ripgrep/${target}/rg`
    const source = path.join(sdkRoot, file)
    const selected = target === `${arch}-${platform}`
    if (selected) {
      fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true })
      fs.copyFileSync(source, path.join(dest, file))
    }
    platformFiles[target] = {
      [`node_modules/@codebuff/sdk/${file}`]: digest(fs.readFileSync(selected ? path.join(dest, file) : source)),
    }
  }
  return platformFiles
}

/** Build in isolation, then replace the owned native-agents folder.
 * `pin` is an explicit maintainer operation; ordinary staging never updates pins.
 * Pins are embedded into each host binary, independently of adjacent metadata.
 *
 * `omitUnusable` leaves the dependency closure out where nothing can load it:
 * only Codebuff does, and it runs only on a platform with a pinned search
 * helper. For a host that embeds the returned manifest, not the checked-in pins.
 */
export function stageNativeAgentBridges({
  root, sidecarOutDir, pin = false, platform = process.platform, arch = process.arch, signHelper, omitUnusable = false,
} = {}) {
  if (!root || !sidecarOutDir) throw new Error("native bridge staging requires root and sidecarOutDir")
  root = fs.realpathSync(root)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-native-bridges-"))
  try {
    const sources = {}
    const bridges = {}
    const addSource = (relative) => {
      if (relative.startsWith("../") || path.isAbsolute(relative)) throw new Error(`source escapes repository: ${relative}`)
      const file = path.join(root, relative)
      if (fs.lstatSync(file).isSymbolicLink() || !fs.realpathSync(file).startsWith(root + path.sep))
        throw new Error(`source path escapes repository: ${relative}`)
      sources[relative] = digest(fs.readFileSync(file))
    }
    for (const [id, spec] of Object.entries(NATIVE_AGENT_BRIDGES)) {
      addSource(spec.source)
      const file = `${id}.cjs`
      const result = buildSync({
        absWorkingDir: root, entryPoints: [spec.source], outfile: file,
        bundle: true, write: false, metafile: true, platform: "node", format: "cjs",
        target: "node26", external: ["@codebuff/sdk"], logLevel: "silent",
      })
      const bytes = result.outputFiles[0].contents
      for (const entry of Object.values(result.metafile.outputs)[0].imports) {
        if (!isBuiltin(entry.path) && !(id === "codebuff" && entry.path === "@codebuff/sdk"))
          throw new Error(`unverified external dependency for ${id}: ${entry.path}`)
      }
      fs.writeFileSync(path.join(scratch, file), bytes)
      bridges[id] = { file, args: spec.args, sha256: digest(bytes) }
      for (const input of Object.keys(result.metafile.inputs)) addSource(input)
    }
    const sdkFrom = path.join(root, "packages/agent-codebuff")
    const sdkRoot = findInstalledPackage("@codebuff/sdk", sdkFrom)
    const pinned = JSON.parse(fs.readFileSync(path.join(sdkFrom, "package.json"), "utf8")).dependencies["@codebuff/sdk"]
    if (!sdkRoot) throw new Error(`missing installed @codebuff/sdk@${pinned}; install the pinned workspace lockfile`)
    const sdk = JSON.parse(fs.readFileSync(path.join(sdkRoot, "package.json"), "utf8"))
    if (sdk.version !== pinned) throw new Error(`expected installed @codebuff/sdk@${pinned}, found ${sdk.version}`)
    const platformFiles = stageCodebuff(sdkRoot, scratch, platform, arch)
    // Pin actual bridge inputs and every runtime dependency byte below. The
    // workspace lockfile also covers unrelated applications: changing one of
    // those dependencies must not invalidate an identical verified closure.
    for (const input of ["packages/agent-codebuff/package.json", "scripts/build/lib/stage-native-agent-bridges.mjs", "scripts/build/lib/copy-runtime-closure.mjs"])
      if (fs.existsSync(path.join(root, input))) addSource(input)
    const files = inventory(scratch)
    const selected = platformFiles[`${arch}-${platform}`] ?? {}
    const dependencyFiles = Object.fromEntries(Object.entries(files).filter(([file]) => file.startsWith("node_modules/") && !Object.hasOwn(selected, file)))
    const manifest = {
      schemaVersion: 2, esbuildVersion, sdk: { name: "@codebuff/sdk", version: sdk.version },
      sources: Object.fromEntries(Object.entries(sources).sort(([a], [b]) => a.localeCompare(b, "en"))),
      bridges, dependencyFiles, platformFiles,
    }
    const pinsPath = path.join(root, "sidecar/native-agents/pins.json")
    if (!pin) {
      let expected
      try { expected = JSON.parse(fs.readFileSync(pinsPath, "utf8")) } catch { throw new Error("native bridge pins missing; run build-native-agent-bridges.mjs --pin after reviewing sources") }
      if (json(expected) !== json(manifest)) throw new Error("native bridge source, compiled output, or dependency inventory differs from embedded pins; review and explicitly --pin")
      // A compiled Bun host cannot change its pins after compilation. Apply
      // the release signature to the isolated copy and return its final pins.
      if (signHelper) {
        for (const file of Object.keys(selected)) {
          const staged = path.join(scratch, file)
          signHelper(staged)
          selected[file] = digest(fs.readFileSync(staged))
        }
      }
      if (omitUnusable && !Object.hasOwn(platformFiles, `${arch}-${platform}`)) {
        fs.rmSync(path.join(scratch, "node_modules"), { recursive: true })
        manifest.dependencyFiles = {}
      }
    }
    const stagedFiles = Object.keys(inventory(scratch))
    fs.writeFileSync(path.join(scratch, "integrity.json"), json(manifest))
    const destination = path.join(sidecarOutDir, "native-agents")
    fs.mkdirSync(sidecarOutDir, { recursive: true })
    if (fs.existsSync(destination) && fs.lstatSync(destination).isSymbolicLink()) throw new Error("native bridge destination is a symlink")
    // Keep checked-in pins when staging into the source sidecar directory.
    fs.writeFileSync(path.join(scratch, "pins.json"), json(manifest))
    // Do not churn thousands of watched dependency files on every predev. Verify
    // the entire closure before reusing it; extra/tampered files still replace it.
    if (!fs.existsSync(destination) || json(inventory(destination)) !== json(inventory(scratch))) {
      fs.rmSync(destination, { recursive: true, force: true })
      fs.cpSync(scratch, destination, { recursive: true })
    }
    if (pin && (!fs.existsSync(pinsPath) || fs.readFileSync(pinsPath, "utf8") !== json(manifest))) {
      fs.mkdirSync(path.dirname(pinsPath), { recursive: true })
      fs.writeFileSync(pinsPath, json(manifest))
    }
    return { dir: destination, manifest, files: stagedFiles }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
