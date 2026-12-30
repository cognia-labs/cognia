import assert from "node:assert/strict"
import { test } from "node:test"

import { checkRuntimeVersions, checkTauriPackageVersions } from "./check-runtime-versions.mjs"

const pinned = {
  agentSdkVersion: "1.2.3",
  claudeCodeVersion: "4.5.6",
  gatewayCrateVersion: "0.1.0",
  certificationSuiteVersion: "3",
}

function check({ declared = "1.2.3", installed = "1.2.3", claudeCode = "4.5.6", ...options } = {}) {
  const files = {
    "sidecar/package.json": JSON.stringify({
      dependencies: { "@anthropic-ai/claude-agent-sdk": declared },
    }),
    "sidecar/node_modules/@anthropic-ai/claude-agent-sdk/package.json": JSON.stringify({
      version: installed,
      claudeCodeVersion: claudeCode,
    }),
    "crates/cognia-gateway/Cargo.toml":
      options.cargo ?? "[dependencies]\nserde = '1'\n\n[package]\nversion = '0.1.0'\n",
  }
  return checkRuntimeVersions({
    read: (path) => files[path],
    pinned,
    suiteVersion: options.suiteVersion ?? "3",
  })
}

test("the repository's own versions agree", () => {
  assert.deepEqual(checkRuntimeVersions(), [])
  assert.deepEqual(checkTauriPackageVersions(), [])
})

test("versions that agree pass, however the files are written", () => {
  assert.deepEqual(check(), [])
})

test("each version that differs is named", () => {
  for (const [options, expected] of [
    [{ declared: "1.2.4" }, /agentSdkVersion .*sidecar\/package\.json pins 1\.2\.4/],
    [{ declared: "^1.2.3" }, /agentSdkVersion .*sidecar\/package\.json pins \^1\.2\.3/],
    [{ installed: "1.2.4" }, /agentSdkVersion .*sidecar\/node_modules has 1\.2\.4/],
    [{ claudeCode: "4.5.7" }, /claudeCodeVersion .*declares 4\.5\.7/],
    [{ cargo: '[package]\nversion = "0.2.0"\n' }, /gatewayCrateVersion .*Cargo\.toml says 0\.2\.0/],
    [{ suiteVersion: "4" }, /certificationSuiteVersion .*suite-manifest\.mjs says 4/],
  ]) {
    const errors = check(options)
    assert.equal(errors.length, 1, errors.join("\n"))
    assert.match(errors[0], expected)
  }
})

function checkTauri(crates, packages) {
  const files = {
    "Cargo.lock": Object.entries(crates)
      .map(([name, version]) => `[[package]]\nname = "${name}"\nversion = "${version}"\n`)
      .join("\n"),
    "package.json": JSON.stringify({ dependencies: { react: "19", ...packages } }),
  }
  for (const [name, version] of Object.entries(packages)) {
    files[`node_modules/${name}/package.json`] = JSON.stringify({ version })
  }
  return checkTauriPackageVersions({ read: (path) => files[path] })
}

test("a Tauri package may differ from its crate by a patch, never by a minor release", () => {
  assert.deepEqual(
    checkTauri(
      { tauri: "2.12.2", "tauri-plugin-dialog": "2.8.3" },
      { "@tauri-apps/api": "2.12.4", "@tauri-apps/plugin-dialog": "2.8.4" }
    ),
    []
  )
  assert.deepEqual(
    checkTauri(
      { "tauri-plugin-notification": "2.7.0" },
      { "@tauri-apps/plugin-notification": "2.8.0" }
    ),
    [
      "tauri-plugin-notification is 2.7.0 in Cargo.lock but @tauri-apps/plugin-notification is 2.8.0; move both to one minor release",
    ]
  )
  assert.deepEqual(checkTauri({ tauri: "2.12.2" }, { "@tauri-apps/plugin-os": "2.4.0" }), [
    "@tauri-apps/plugin-os 2.4.0 is installed without its crate tauri-plugin-os",
  ])
})
