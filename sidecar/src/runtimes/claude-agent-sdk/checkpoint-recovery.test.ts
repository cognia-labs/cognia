import assert from "node:assert/strict"
import { test } from "node:test"

import { buildCheckpointRecoveryOptions, checkpointLocation } from "./checkpoint-recovery.ts"

test("checkpointLocation keeps only transcript identity and config home", () => {
  const location = checkpointLocation("sdk-1", {
    cwd: "/work/repo",
    env: {
      HOME: "/users/alice",
      CLAUDE_CONFIG_DIR: "/users/alice/.claude-alt",
      ANTHROPIC_API_KEY: "sk-ant-secret",
    },
  })
  assert.deepEqual(location, {
    resume: "sdk-1",
    cwd: "/work/repo",
    HOME: "/users/alice",
    CLAUDE_CONFIG_DIR: "/users/alice/.claude-alt",
  })
})

test("buildCheckpointRecoveryOptions delivers settings via initialize and strips ambient secrets", () => {
  const priorKey = process.env.ANTHROPIC_API_KEY
  const priorBase = process.env.ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-leak"
  process.env.ANTHROPIC_BASE_URL = "https://ambient.example.test"
  try {
    const controller = new AbortController()
    const options = buildCheckpointRecoveryOptions(
      {
        resume: "sdk-2",
        cwd: "/work/repo",
        HOME: "/users/alice",
        CLAUDE_CONFIG_DIR: "/users/alice/.claude-custom",
      },
      controller
    )
    assert.equal(options.resume, "sdk-2")
    assert.equal(options.cwd, "/work/repo")
    assert.equal(options.enableFileCheckpointing, true)
    assert.equal(options.settingsDelivery, "initialize")
    assert.equal(options.strictMcpConfig, true)
    assert.deepEqual(options.tools, [])
    assert.deepEqual(options.settingSources, [])
    assert.equal(options.env?.HOME, "/users/alice")
    assert.equal(options.env?.CLAUDE_CONFIG_DIR, "/users/alice/.claude-custom")
    assert.equal(options.env?.ANTHROPIC_API_KEY, undefined)
    assert.equal(options.env?.ANTHROPIC_BASE_URL, undefined)
  } finally {
    if (priorKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = priorKey
    if (priorBase === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = priorBase
  }
})
