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

const isEntry = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())
if (isEntry) {
  const errors = checkRuntimeVersions()
  if (errors.length > 0) {
    console.error("[check-runtime-versions] staleness inputs drifted:")
    for (const error of errors) console.error(`  ${error}`)
    process.exit(1)
  }
  console.log("[check-runtime-versions] OK — pinned runtime versions match the sources")
}
