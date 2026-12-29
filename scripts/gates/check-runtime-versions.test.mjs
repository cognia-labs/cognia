import assert from "node:assert/strict"
import { test } from "node:test"

import { checkRuntimeVersions } from "./check-runtime-versions.mjs"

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
