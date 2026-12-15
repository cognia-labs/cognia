// Live: an in-memory Claude Agent SDK conversation (`sessionStore.backend:
// "memory"`, the store behind `cognia-agent chat --no-session`) keeps working
// across turns and leaves nothing on disk.
//
// Drives the REAL sidecar, SDK and Claude Code CLI against the mock Messages
// API. Turn 2 resumes from the memory store alone (the SDK materializes it into
// its own temporary directory), and turn 3 proves the resumed turn was mirrored
// back. After every turn the account's config directory has no `projects/`,
// HOME has no `.claude/`, and the temp directory holds neither the query's
// private config home nor the SDK's resume directory. Finally the session API
// deletes the conversation the way a closing CLI session does.
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  startMockAnthropic,
  spawnSidecar,
  assistantText,
} from "../../../test-support/live-harness.ts"
import { PRIVATE_CONFIG_HOME_PREFIX } from "./private-config-home.ts"

test("an in-memory conversation resumes across turns without writing a session file", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "cognia-memory-store-live-"))
  const dirs = {
    home: path.join(root, "home"),
    configDir: path.join(root, "claude-config"),
    sidecarTemp: path.join(root, "tmp"),
    // The CLI's working directory; on macOS behind the /var symlink, as a
    // user's cwd can be.
    project: path.join(root, "project"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  // What the CLI sends for an incognito session (`sdkOptionsForStorage`).
  const claudeAgentSdk = {
    version: 1,
    persistSession: true,
    sessionStore: { backend: "memory", workspace: dirs.project },
  }
  const MEMORY_STORE = { cwd: dirs.project, claudeAgentSdk }

  const flat = (body: Record<string, unknown>) => JSON.stringify(body?.messages ?? [])
  const mock = startMockAnthropic({
    replyFor: (body) => {
      if (flat(body).includes("Third question.")) return ["third-reply"]
      if (flat(body).includes("Second question.")) return ["second-reply"]
      if (flat(body).includes("First question.")) return ["first-reply"]
      return ["aux-reply"]
    },
  })
  await mock.listen()
  const sidecar = spawnSidecar({
    baseUrl: mock.baseUrl,
    extraEnv: { HOME: dirs.home, TMPDIR: dirs.sidecarTemp, CLAUDE_CONFIG_DIR: dirs.configDir },
  })

  const leftovers = (prefix: string) =>
    readdirSync(dirs.sidecarTemp).filter((name) => name.startsWith(prefix))
  const assertNothingOnDisk = async (turn: string) => {
    assert.equal(
      existsSync(path.join(dirs.configDir, "projects")),
      false,
      `${turn}: no session file under the account's config directory`
    )
    assert.equal(existsSync(path.join(dirs.home, ".claude")), false, `${turn}: no ~/.claude`)
    // Ours is removed before the turn settles.
    assert.deepEqual(leftovers(PRIVATE_CONFIG_HOME_PREFIX), [], `${turn}: private home removed`)
    // The SDK removes its resume directory itself once the CLI has exited
    // (fire-and-forget after `waitForExit`), so give it a bounded moment.
    const deadline = Date.now() + 5_000
    while (leftovers("claude-resume-").length > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(leftovers("claude-resume-"), [], `${turn}: SDK resume directory removed`)
  }

  const runTurn = async (prompt: string, options: Record<string, unknown>) => {
    const since = sidecar.mark()
    sidecar.send({ type: "send", sessionId: "memory-1", prompt, options })
    const sid = await sidecar.waitFor((m) => m.type === "sdk_session_id", {
      label: `sdk_session_id (${prompt})`,
      sinceIndex: since,
    })
    const assistant = await sidecar.waitFor(
      (m) => m.type === "event" && m.event?.type === "assistant",
      { label: `assistant (${prompt})`, sinceIndex: since }
    )
    const result = await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: `result (${prompt})`,
      sinceIndex: since,
    })
    assert.equal((result.event as Record<string, unknown>).subtype, "success")
    // The pump removes the private home after the CLI exits, then settles.
    await sidecar.waitFor((m) => m.type === "turn_settled", {
      label: `turn_settled (${prompt})`,
      sinceIndex: since,
    })
    return { sdkSessionId: String(sid.sdkSessionId), text: assistantText(assistant) }
  }

  const upstream = (prompt: string) => {
    const call = mock.messagesCalls.find((body) => flat(body).includes(prompt))
    assert.ok(call, `the turn asking "${prompt}" reached the model`)
    return JSON.stringify(call.messages)
  }

  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })

    const first = await runTurn("First question.", MEMORY_STORE)
    assert.match(first.text, /first-reply/)
    await assertNothingOnDisk("turn 1")

    const second = await runTurn("Second question.", {
      ...MEMORY_STORE,
      resumeSessionId: first.sdkSessionId,
    })
    assert.match(second.text, /second-reply/)
    assert.equal(second.sdkSessionId, first.sdkSessionId)
    // Resumed from the memory store alone: turn 1 is in the request.
    assert.match(upstream("Second question."), /First question\.[\s\S]*first-reply/)
    await assertNothingOnDisk("turn 2")

    const third = await runTurn("Third question.", {
      ...MEMORY_STORE,
      resumeSessionId: second.sdkSessionId,
    })
    assert.match(third.text, /third-reply/)
    // The resumed turn ran in the SDK's materialized directory and was still
    // mirrored back into memory.
    assert.match(upstream("Third question."), /Second question\.[\s\S]*second-reply/)
    await assertNothingOnDisk("turn 3")

    // Closing the CLI session deletes the conversation through the session
    // API, addressed exactly as the CLI addresses it.
    const sessionApi = async (requestId: string, method: string) => {
      const since = sidecar.mark()
      sidecar.send({
        type: "session_api",
        requestId,
        method,
        params: { sessionId: first.sdkSessionId, dir: dirs.project },
        sendOptions: { cwd: dirs.project, execution: { hostRef: "live-harness" }, claudeAgentSdk },
      })
      return sidecar.waitFor(
        (m) => m.type === "session_api_response" && m.requestId === requestId,
        {
          label: `session_api ${method}`,
          sinceIndex: since,
        }
      )
    }
    const before = await sessionApi("read-1", "getSessionMessages")
    assert.equal(before.ok, true)
    assert.ok(Array.isArray(before.result) && before.result.length >= 6, "three turns in memory")
    const deleted = await sessionApi("delete-1", "deleteSession")
    assert.equal(deleted.ok, true, String(deleted.error))
    const after = await sessionApi("read-2", "getSessionMessages")
    assert.ok(
      after.ok === false || (Array.isArray(after.result) && after.result.length === 0),
      "the conversation is gone from memory"
    )
    await assertNothingOnDisk("after delete")
  } finally {
    await sidecar.close()
    await mock.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
