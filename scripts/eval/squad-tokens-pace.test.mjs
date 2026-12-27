import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"

import { createTurnstile, startPace } from "./squad-tokens-pace.mjs"

test("lets calls through in order and holds the one that is too many", async () => {
  const turn = createTurnstile(2, 200)
  const startedAt = Date.now()
  const passed = []
  await Promise.all(
    ["a", "b", "c"].map((name) =>
      turn().then(() => passed.push([name, Date.now() - startedAt >= 150]))
    )
  )
  assert.deepEqual(passed, [
    ["a", false],
    ["b", false],
    ["c", true],
  ])
})

test("sends a call again that the provider turned away, and passes everything else on", async () => {
  const seen = []
  const provider = http.createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      seen.push([request.url, request.headers.authorization, body])
      response.writeHead(seen.length === 1 ? 429 : body === "bad" ? 400 : 200, { "x-from": "p" })
      response.end(`answer ${seen.length}`)
    })
  })
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve))
  const pace = await startPace({
    baseURL: `http://127.0.0.1:${provider.address().port}/v1`,
    perMinute: 100,
    retryMs: 5,
  })
  const ask = (body) =>
    fetch(`${pace.baseURL}/chat/completions?a=1`, {
      method: "POST",
      headers: { authorization: "Bearer k" },
      body,
    })
  try {
    const answer = await ask("hello")
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get("x-from"), "p")
    assert.equal(await answer.text(), "answer 2")
    assert.deepEqual(seen[1], ["/v1/chat/completions?a=1", "Bearer k", "hello"])
    assert.equal((await ask("bad")).status, 400)
    assert.equal(pace.stats.calls, 2)
    assert.equal(pace.stats.turnedAway, 1)
  } finally {
    await pace.close()
    provider.close()
  }
})
