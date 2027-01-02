// Exercise the HTTP contracts and process shutdown without Docker or Tauri.
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import Module from "node:module"
import { createConnection } from "node:net"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import ts from "typescript"
import {
  TOOL_TURN_MARKER,
  TOOL_TURN_ID,
  toolTurnResponse,
} from "../real-e2e/scenarios/tool-turn.mjs"

async function startComposeFixture(t, name) {
  const child = fork(new URL(`../real-e2e/${name}-fixture.mjs`, import.meta.url), {
    env: { ...process.env, PORT: "0", E2E_FIXTURE_HOST: "127.0.0.1" },
  })
  const exited = once(child, "exit")
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill(child.killed ? "SIGKILL" : "SIGTERM")
    const force = setTimeout(() => child.kill("SIGKILL"), 2_000)
    try {
      await exited
    } finally {
      clearTimeout(force)
    }
  })
  const [ready] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(5_000) }),
    exited.then(([code, signal]) => {
      throw new Error(`${name} fixture exited before listening (${signal ?? code})`)
    }),
  ])
  const url = `http://127.0.0.1:${ready.port}`
  assert.equal((await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2_000) })).status, 204)
  return { child, url, port: ready.port }
}

test(
  "the identity fixture records organization creation, membership and assigned roles",
  {
    timeout: 15_000,
  },
  async (t) => {
    const { url } = await startComposeFixture(t, "oidc")
    const send = (path, options = {}) =>
      fetch(url + path, { ...options, signal: AbortSignal.timeout(3000) })
    const token = await send("/oidc/token", {
      method: "POST",
      headers: {
        authorization: "Basic " + Buffer.from("fixture-collab:fixture-only").toString("base64"),
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "all",
        resource: "https://default.logto.app/api",
      }),
    })
    assert.equal(token.status, 200)
    const grant = await token.json()
    assert.equal(grant.token_type, "Bearer")
    assert.ok(grant.expires_in > 60)
    const headers = {
      authorization: "Bearer " + grant.access_token,
      "content-type": "application/json",
    }
    const write = (path, body) =>
      send(path, { method: "POST", headers, body: JSON.stringify(body) })
    const org = await write("/api/organizations", { name: "Team" })
    assert.equal(org.status, 201)
    const { id } = await org.json()
    const members = "/api/organizations/" + id + "/users"
    const assign = () => write(members + "/e2e-owner/roles", { organizationRoleNames: ["owner"] })
    assert.equal((await assign()).status, 404)
    for (let i = 0; i < 2; i++) {
      assert.equal((await write(members, { userIds: ["e2e-owner"] })).status, 201)
      assert.equal((await assign()).status, 201)
    }
    assert.equal((await write(members, { userIds: ["unknown"] })).status, 400)
    assert.equal((await send("/api/users/e2e-owner")).status, 401)
    const user = await (await send("/api/users/e2e-owner", { headers })).json()
    assert.equal(user.primaryEmail, "ada@e2e.cognia.localhost")
    assert.deepEqual(await (await send("/e2e/organizations")).json(), [
      { id, name: "Team", members: { "e2e-owner": "owner" } },
    ])
  }
)

for (const name of ["anthropic", "oidc"]) {
  test(
    `${name} fixture exits during an unfinished HTTP request`,
    { timeout: 10_000 },
    async (t) => {
      const { child, port } = await startComposeFixture(t, name)
      const socket = createConnection(port, "127.0.0.1")
      t.after(() => socket.destroy())
      await once(socket, "connect")
      socket.write(
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\nGET /healthz HTTP/1.1\r\nHost: local"
      )
      const [response] = await once(socket, "data")
      assert.match(response.toString(), /204 No Content/)
      const stopped = once(child, "exit", { signal: AbortSignal.timeout(2_000) })
      child.kill("SIGTERM")
      const [code, signal] = await stopped
      if (process.platform === "win32") assert.equal(signal, "SIGTERM")
      else assert.equal(code, 0)
    }
  )
}

async function exercise(baseURL) {
  const prompt = { role: "user", content: TOOL_TURN_MARKER }
  const auxiliary = await fetch(`${baseURL}/v1/messages`, {
    signal: AbortSignal.timeout(5_000),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-e2e", max_tokens: 256, messages: [prompt] }),
  })
  assert.equal(auxiliary.status, 200)
  assert.doesNotMatch(await auxiliary.text(), /toolu_dual_host_1|tool turn complete/)
  const result = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: TOOL_TURN_ID, content: "No files found" }],
  }
  for (const stream of [false, true]) {
    const failed = { role: "user", content: [{ ...result.content[0], is_error: true }] }
    for (const messages of [[prompt], [prompt, result], [prompt, failed]]) {
      const request = {
        model: "claude-e2e",
        max_tokens: 256,
        messages,
        stream,
        tools: [{ name: "Glob" }],
      }
      const response = await fetch(`${baseURL}/v1/messages?beta=true`, {
        signal: AbortSignal.timeout(5_000),
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      })
      assert.equal(response.status, 200)
      const text = await response.text()
      if (messages.at(-1) === failed) assert.match(text, /tool turn failed/)
      const expected = toolTurnResponse(request)
      if (stream) {
        assert.match(response.headers.get("content-type"), /text\/event-stream/)
        assert.equal(text, expected.sse)
      } else {
        assert.deepEqual(JSON.parse(text), expected.message)
      }
    }
  }
}

test(
  "Compose fixture serves the tool turn and retains its existing text and auxiliary routes",
  { timeout: 15_000 },
  async (t) => {
    const { url } = await startComposeFixture(t, "anthropic")
    await exercise(url)
    const ordinary = await fetch(`${url}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    })
    assert.equal(
      (await ordinary.json()).content[0].text,
      "[web-headless-e2e] deterministic assistant reply"
    )
    assert.equal((await fetch(`${url}/v1/models`)).status, 200)
    const count = await fetch(`${url}/v1/messages/count_tokens?beta=true`, {
      method: "POST",
      body: "{}",
    })
    assert.deepEqual(await count.json(), { input_tokens: 1 })
    assert.equal((await fetch(`${url}/v1/messages`, { method: "POST", body: "{" })).status, 400)
  }
)

test(
  "Tauri mock serves the identical wire scenario and keeps scenario/control semantics",
  { timeout: 15_000 },
  async (t) => {
    // Its production runner is Playwright's TS transform. For this standalone
    // HTTP smoke use TypeScript's JS-only transform to load the same source.
    const filename = fileURLToPath(new URL("../e2e/mocks/anthropic/server.ts", import.meta.url))
    const compiled = new Module(filename)
    compiled.filename = filename
    compiled.paths = Module._nodeModulePaths(dirname(filename))
    compiled._compile(
      ts.transpileModule(readFileSync(filename, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        fileName: filename,
      }).outputText,
      filename
    )
    const server = compiled.exports.createMockAnthropicServer()
    await server.start()
    t.after(() => server.stop())
    await exercise(server.baseUrl)
    assert.equal(server.messagesCalls.length, 7)
    server.setMessagesScenario({ kind: "canned", text: "existing canned reply" })
    const ordinary = await fetch(`${server.baseUrl}/v1/messages`, {
      signal: AbortSignal.timeout(5_000),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "model", messages: [{ role: "user", content: "hello" }] }),
    })
    assert.equal((await ordinary.json()).content[0].text, "existing canned reply")
    server.setMessagesScenario({ kind: "auth-error" })
    const denied = await fetch(`${server.baseUrl}/v1/messages`, {
      signal: AbortSignal.timeout(5_000),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "model", messages: [{ role: "user", content: "hello" }] }),
    })
    assert.equal(denied.status, 401)
    await denied.text()
    server.reset()
    assert.equal(server.messagesCalls.length, 0)
  }
)
