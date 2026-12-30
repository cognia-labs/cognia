#!/usr/bin/env node
// ADR-0090 Phase 5 gate: the staleness inputs in
// packages/agent-config-types/src/runtime-versions.ts must match the actual
// pins. Drift here silently breaks certification staleness, so it fails CI.

import { readFileSync } from "node:fs"
import { parse } from "smol-toml"

import { PINNED_RUNTIME_VERSIONS } from "../../packages/agent-config-types/src/runtime-versions.ts"
import { SUITE_VERSION } from "../../tests/conformance/suite-manifest.mjs"

export function checkRuntimeVersions({
  read = (p) => readFileSync(p, "utf8"),
  pinned = PINNED_RUNTIME_VERSIONS,
  suiteVersion = SUITE_VERSION,
} = {}) {
  const errors = []

  const sidecarPkg = JSON.parse(read("sidecar/package.json"))
  const sdkActual = sidecarPkg.dependencies?.["@anthropic-ai/claude-agent-sdk"]
  if (!sdkActual) {
    errors.push("sidecar/package.json: @anthropic-ai/claude-agent-sdk dependency not found")
  } else if (sdkActual !== pinned.agentSdkVersion) {
    errors.push(
      `agentSdkVersion drift: runtime-versions.ts says ${pinned.agentSdkVersion}, sidecar/package.json pins ${sdkActual}`
    )
  }
  const sdkPackage = JSON.parse(
    read("sidecar/node_modules/@anthropic-ai/claude-agent-sdk/package.json")
  )
  if (sdkPackage.version !== pinned.agentSdkVersion) {
    errors.push(
      `agentSdkVersion drift: runtime-versions.ts says ${pinned.agentSdkVersion}, sidecar/node_modules has ${sdkPackage.version}`
    )
  }
  if (sdkPackage.claudeCodeVersion !== pinned.claudeCodeVersion) {
    errors.push(
      `claudeCodeVersion drift: runtime-versions.ts says ${pinned.claudeCodeVersion}, installed Agent SDK declares ${sdkPackage.claudeCodeVersion}`
    )
  }

  const gatewayActual = parse(read("crates/cognia-gateway/Cargo.toml")).package?.version
  if (gatewayActual !== pinned.gatewayCrateVersion) {
    errors.push(
      `gatewayCrateVersion drift: runtime-versions.ts says ${pinned.gatewayCrateVersion}, Cargo.toml says ${gatewayActual}`
    )
  }

  if (suiteVersion !== pinned.certificationSuiteVersion) {
    errors.push(
      `certificationSuiteVersion drift: runtime-versions.ts says ${pinned.certificationSuiteVersion}, suite-manifest.mjs says ${suiteVersion}`
    )
  }

  return errors
}

const release = (version) => version.split(".").slice(0, 2).join(".")

/**
 * `tauri build` refuses to start when a package's Rust and JavaScript halves are
 * on different minor releases, and a dependency refresh moves only one of them.
 * `tauri dev` does not look, so without this the first to notice is a release.
 */
export function checkTauriPackageVersions({ read = (p) => readFileSync(p, "utf8") } = {}) {
  const crates = new Map(
    parse(read("Cargo.lock")).package.map(({ name, version }) => [name, version])
  )
  const errors = []
  for (const name of Object.keys(JSON.parse(read("package.json")).dependencies)) {
    if (!name.startsWith("@tauri-apps/")) continue
    const crate =
      name === "@tauri-apps/api" ? "tauri" : `tauri-${name.slice("@tauri-apps/".length)}`
    const rust = crates.get(crate)
    const js = JSON.parse(read(`node_modules/${name}/package.json`)).version
    if (!rust) errors.push(`${name} ${js} is installed without its crate ${crate}`)
    else if (release(rust) !== release(js)) {
      errors.push(
        `${crate} is ${rust} in Cargo.lock but ${name} is ${js}; move both to one minor release`
      )
    }
  }
  return errors
}

if (import.meta.main) {
  const errors = [...checkRuntimeVersions(), ...checkTauriPackageVersions()]
  if (errors.length > 0) {
    console.error("[check-runtime-versions] versions that must agree do not:")
    for (const error of errors) console.error(`  ${error}`)
    process.exit(1)
  }
  console.log(
    "[check-runtime-versions] OK — pinned runtime versions match the sources, and Tauri packages their crates"
  )
}
