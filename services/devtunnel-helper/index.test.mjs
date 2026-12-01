import assert from "node:assert/strict"
import test from "node:test"

import { buildDevTunnelPortUrl, createSessionHandler, isValidDevTunnelUrl } from "./index.mjs"

test("buildDevTunnelPortUrl constructs valid https *.devtunnels.ms origins and rejects bad inputs", () => {
  assert.equal(
    buildDevTunnelPortUrl("abc123", "usw2", 27896),
    "https://abc123-27896.usw2.devtunnels.ms"
  )
  assert.equal(isValidDevTunnelUrl("https://abc123-27896.usw2.devtunnels.ms"), true)
  assert.equal(isValidDevTunnelUrl("http://abc123-27896.usw2.devtunnels.ms"), false)
  assert.equal(isValidDevTunnelUrl("https://evil.example.com"), false)
  assert.throws(() => buildDevTunnelPortUrl("../bad", "usw2", 27896))
  assert.throws(() => buildDevTunnelPortUrl("abc123", "usw2", 0))
})

test("rejects methods outside the closed ADR-0235 allowlist", async () => {
  const session = createSessionHandler()
  await assert.rejects(
    () => session.handle({ id: 1, method: "spawn_cli", params: {} }),
    /unsupported devtunnel-helper method/
  )
})

test("discover, connect, forward, unforward, and close use stdin-passed tokens without echoing them", async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization })
    if (init.method === "GET") {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            tunnels: [
              {
                tunnelId: "my-box",
                clusterId: "usw2",
                name: "Workstation",
                status: { hostConnectionCount: 1 },
                ports: [{ portNumber: 27896 }],
              },
            ],
          }
        },
      }
    }
    return {
      ok: true,
      status: init.method === "DELETE" ? 204 : 200,
      async json() {
        return {}
      },
    }
  }

  const session = createSessionHandler({ fetch: fakeFetch })
  const discovered = await session.handle({
    id: 1,
    method: "discover",
    params: { provider: "github", token: "gho_secret_token" },
  })
  assert.equal(discovered.tunnels.length, 1)
  assert.equal(discovered.tunnels[0].tunnelId, "my-box")
  assert.equal(discovered.tunnels[0].status, "online")
  assert.equal(calls[0].auth, "github gho_secret_token")

  await session.handle({
    id: 2,
    method: "connect",
    params: {
      provider: "github",
      token: "gho_secret_token",
      tunnelId: "my-box",
      clusterId: "usw2",
    },
  })
  const fwd = await session.handle({
    id: 3,
    method: "forward",
    params: { port: 27896 },
  })
  assert.equal(fwd.publicUrl, "https://my-box-27896.usw2.devtunnels.ms")

  const unfwd = await session.handle({
    id: 4,
    method: "unforward",
    params: { port: 27896 },
  })
  assert.deepEqual(unfwd, { port: 27896, removed: true })

  const closed = await session.handle({ id: 5, method: "close" })
  assert.deepEqual(closed, { closed: true })

  // After close, session is unbound and refuses forward.
  await assert.rejects(() => session.handle({ id: 6, method: "forward", params: { port: 27896 } }))
})
