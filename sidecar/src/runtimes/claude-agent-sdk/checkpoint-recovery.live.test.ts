import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMockAnthropic, spawnSidecar } from "../../../test-support/live-harness.ts"

test("completed Claude turn can preview its real file checkpoint and settles idle compact", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "claude-checkpoint-"))
  const env = { HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, ".claude") }
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  const mock = startMockAnthropic({ chunks: ["OK"] })
  await mock.listen()
  const host = spawnSidecar({ baseUrl: mock.baseUrl, extraEnv: env })
  const sessionId = "recovery"
  try {
    await host.waitFor((e) => e.type === "ready")
    host.send({
      type: "send",
      sessionId,
      prompt: "one turn",
      options: { cwd, env, claudeAgentSdk: { version: 1, enableFileCheckpointing: true } },
    })
    const replay = await host.waitFor(
      (e) =>
        e.type === "event" &&
        e.event?.type === "user" &&
        (e.event as { isReplay?: boolean })?.isReplay === true
    )
    await host.waitFor((e) => e.type === "turn_settled")
    const calls = mock.messagesCalls.length
    host.send({
      type: "control",
      sessionId,
      requestId: "preview",
      method: "rewindFiles",
      params: { userMessageId: (replay.event as { uuid: string }).uuid, options: { dryRun: true } },
    })
    const response = await host.waitFor((e) => e.requestId === "preview")
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(mock.messagesCalls.length, calls)
    host.send({ type: "compact", sessionId })
    const outcome = await host.waitFor(
      (e) =>
        e.type === "event" &&
        (e.event as { compact_outcome?: string })?.compact_outcome !== undefined,
      { timeoutMs: 3000 }
    )
    assert.equal((outcome.event as { compact_outcome?: string })?.compact_outcome, "failed")
    const sinceIndex = host.events.length
    host.send({
      type: "send",
      sessionId,
      prompt: "/compact",
      options: {
        cwd,
        env,
        resumeSessionId: (replay.event as { session_id: string }).session_id,
        claudeAgentSdk: { version: 1, enableFileCheckpointing: true },
      },
    })
    await host.waitFor(
      (e) =>
        e.type === "event" &&
        e.event?.type === "system" &&
        (e.event as { subtype?: string }).subtype === "compact_boundary",
      { sinceIndex, label: "resumed manual compaction" }
    )
    await host.waitFor((e) => e.type === "turn_settled", { sinceIndex })
    host.send({ type: "close", sessionId })
    host.send({
      type: "control",
      sessionId,
      requestId: "closed",
      method: "rewindFiles",
      params: { userMessageId: (replay.event as { uuid: string }).uuid, options: { dryRun: true } },
    })
    assert.equal((await host.waitFor((e) => e.requestId === "closed")).error, "no_active_session")
  } finally {
    await host.close()
    await mock.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})
