/**
 * Keeps the benchmark inside the provider's calls per minute. Every call goes
 * through here and waits for its turn; one the provider still turns away as
 * too many waits and is sent again. Without it the runs that make the most
 * calls are the ones that hit the limit, and setting those aside would favour
 * the cheap ones.
 */
import http from "node:http"
import https from "node:https"

const MINUTE_MS = 60_000

/** Resolves when one more call fits into the last minute, in the order asked. */
export function createTurnstile(perMinute, minuteMs = MINUTE_MS) {
  const passed = []
  let queue = Promise.resolve()
  return () =>
    (queue = queue.then(async () => {
      while (passed.length > 0 && passed[0] <= Date.now() - minuteMs) passed.shift()
      if (passed.length >= perMinute)
        await new Promise((resolve) => setTimeout(resolve, passed.shift() + minuteMs - Date.now()))
      passed.push(Date.now())
    }))
}

const readAll = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function send(target, request, body) {
  const { request: open } = target.protocol === "https:" ? https : http
  return new Promise((resolve, reject) => {
    const upstream = open(
      target,
      { method: request.method, headers: { ...request.headers, host: target.host } },
      resolve
    )
    upstream.on("error", reject)
    upstream.end(body)
  })
}

/** Serves `/v1/...` for `baseURL`; `stats` counts the calls and how long they waited. */
export async function startPace({ baseURL, perMinute, port = 0, retryMs = 5_000, minuteMs }) {
  const turn = createTurnstile(perMinute, minuteMs)
  const stats = { calls: 0, turnedAway: 0, waitedMs: 0 }
  const server = http.createServer(async (request, response) => {
    try {
      const body = await readAll(request)
      const target = new URL(baseURL + request.url.replace(/^\/v1/, ""))
      stats.calls += 1
      let since = Date.now()
      let answer
      for (;;) {
        await turn()
        stats.waitedMs += Date.now() - since
        if (response.destroyed) return
        answer = await send(target, request, body)
        if (answer.statusCode !== 429) break
        answer.resume()
        stats.turnedAway += 1
        since = Date.now()
        await new Promise((resolve) => setTimeout(resolve, retryMs))
      }
      response.writeHead(answer.statusCode, answer.headers)
      response.on("close", () => answer.destroy())
      answer.pipe(response)
    } catch {
      response.destroy()
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    stats,
    close() {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}
