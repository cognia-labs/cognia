import test from "node:test"
import assert from "node:assert/strict"

import {
  ENV_ALLOWLIST,
  ENV_STRIP_PATTERNS,
  isStrippedName,
  parseSandboxLauncher,
  SANDBOX_LAUNCHER_ENV,
} from "./env.ts"

test("the host launcher keeps its argv boundaries and is not inherited by child processes", () => {
  const argv = ["/usr/bin/sandbox-exec", "-f", "/profile with spaces.sb"]
  assert.deepEqual(parseSandboxLauncher(JSON.stringify(argv)), argv)
  assert.equal(SANDBOX_LAUNCHER_ENV, "COGNIA_CODE_SANDBOX_LAUNCHER")
  assert.equal(ENV_ALLOWLIST.has(SANDBOX_LAUNCHER_ENV), false)
})

test("isStrippedName classifies the documented dangerous classes", () => {
  for (const name of [
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_ENTRYPOINT",
    "OPENAI_BASE_URL",
    "AZURE_OPENAI_ENDPOINT",
    "GEMINI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "OPENROUTER_API_KEY",
    "AWS_SESSION_TOKEN",
    "NO_PROXY",
    "SOME_VENDOR_SECRET",
    "GH_TOKEN",
  ]) {
    assert.equal(isStrippedName(name), true, name)
  }
  for (const name of ["PATH", "HOME", "MY_FEATURE_FLAG"]) {
    assert.equal(isStrippedName(name), false, name)
  }
})

test("no allowlisted runtime variable falls in a strip class", () => {
  for (const name of ENV_ALLOWLIST) assert.equal(isStrippedName(name), false, name)
  assert.ok(ENV_STRIP_PATTERNS.length > 0)
})
