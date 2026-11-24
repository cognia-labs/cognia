import assert from "node:assert/strict"
import { webcrypto } from "node:crypto"
import { test } from "node:test"

import {
  TOKEN_REFRESH_MARGIN_MS,
  createDeviceSession,
  deviceProof,
  hostStateAction,
  newDeviceKeys,
  parsePairPayload,
  partitionAccountId,
  registerDevice,
  sessionStateChannel,
  signInDevice,
  socketTicket,
  tokenClaims,
} from "./host-device.mjs"

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "ES256" })}.${part(claims)}.sig`
}

/** A Host's auth endpoints, recording what each request carried. */
function fakeHost({ tokenStatus = 200, expiresIn = 300 } = {}) {
  const requests = []
  let tokens = 0
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, headers: init.headers, body })
    if (path === "/api/auth/device/challenge") {
      return Response.json({ challengeId: `c${requests.length}`, nonce: `n${requests.length}` })
    }
    if (path === "/api/auth/device/register") {
      return Response.json({
        signaling: { roomDescriptor: { mobileSigningKey: body.signalingPublicKey } },
      })
    }
    if (path === "/api/auth/token") {
      tokens += 1
      if (tokenStatus !== 200) return Response.json({ code: "nope" }, { status: tokenStatus })
      return Response.json({ accessToken: jwt({ jti: `jti-${tokens}` }), expiresIn })
    }
    if (path === "/api/auth/socket-ticket") return Response.json({ ticket: "t-1" })
    return new Response("not found", { status: 404 })
  }
  return { fetchImpl, requests, tokens: () => tokens }
}

test("a proof is an ES256 JWT over the method, path and nonce, signed by the device key", async () => {
  const keys = await newDeviceKeys()
  const proof = await deviceProof(keys.auth.privateKey, "nonce-1", "POST", "/api/_rpc/x")
  const [header, payload, signature] = proof.split(".")
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "ES256", typ: "dpop+jwt" })
  const claims = JSON.parse(Buffer.from(payload, "base64url"))
  assert.equal(claims.nonce, "nonce-1")
  assert.equal(claims.htm, "POST")
  assert.equal(claims.htu, "/api/_rpc/x")
  assert.equal(claims.exp - claims.iat, 60)
  assert.ok(
    await webcrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      keys.auth.publicKey,
      Buffer.from(signature, "base64url"),
      Buffer.from(`${header}.${payload}`)
    )
  )
  assert.match(
    keys.publicKeyPem,
    /^-----BEGIN PUBLIC KEY-----\n[\s\S]+\n-----END PUBLIC KEY-----\n$/
  )
})

test("the pair payload is read from cgnp3 and cgnp4 output, and nothing else", () => {
  const payload = { mode: "owner-invitation", tenant: "t", host: "h", invitation: "i" }
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
  assert.deepEqual(parsePairPayload(`scan this:\ncgnp4|${encoded}\n`), payload)
  assert.deepEqual(parsePairPayload(`cgnp3|${encoded}`), payload)
  assert.equal(parsePairPayload("no payload here"), null)
  assert.equal(parsePairPayload(`cgnp2|${encoded}`), null)
})

test("registration by invitation and by bearer, then sign-in, carry what the Host checks", async () => {
  const host = fakeHost()
  const keys = await newDeviceKeys()
  const byInvitation = await registerDevice({
    baseUrl: "https://host.test",
    tenantId: "tenant-a",
    invitation: "invite-1",
    deviceId: "device-1",
    displayName: "load-1",
    keys,
    fetchImpl: host.fetchImpl,
  })
  assert.equal(byInvitation.status, 200)
  const [challenge, register] = host.requests
  assert.deepEqual(challenge.body, { tenantId: "tenant-a" })
  assert.equal(register.body.invitation, "invite-1")
  assert.equal(register.body.challengeId, "c1")
  assert.equal(register.body.challengeNonce, "n1")
  assert.equal(register.body.publicKeyPem, keys.publicKeyPem)
  assert.equal(register.headers.Authorization, undefined)
  assert.equal(JSON.parse(Buffer.from(register.body.proof.split(".")[1], "base64url")).nonce, "n1")

  await registerDevice({
    baseUrl: "https://host.test",
    tenantId: "org",
    bearer: "oidc-token",
    deviceId: "device-2",
    displayName: "smoke-ada",
    keys,
    fetchImpl: host.fetchImpl,
  })
  const byBearer = host.requests.at(-1)
  assert.equal(byBearer.headers.Authorization, "Bearer oidc-token")
  assert.equal("invitation" in byBearer.body, false)

  const signedIn = await signInDevice({
    baseUrl: "https://host.test",
    tenantId: "tenant-a",
    deviceId: "device-1",
    privateKey: keys.auth.privateKey,
    fetchImpl: host.fetchImpl,
    now: () => 1_000,
  })
  assert.equal(signedIn.status, 200)
  assert.equal(signedIn.auth.accessJti, "jti-1")
  assert.equal(signedIn.auth.expiresAt, 1_000 + 300_000)
  assert.equal(signedIn.auth.baseUrl, "https://host.test")
  assert.equal(tokenClaims(signedIn.auth.accessToken).jti, "jti-1")

  const ticket = await socketTicket({ auth: signedIn.auth, fetchImpl: host.fetchImpl })
  assert.equal(ticket.ticket, "t-1")
  const ticketRequest = host.requests.at(-1)
  assert.deepEqual(ticketRequest.body, { channel: "events" })
  assert.equal(ticketRequest.headers.Authorization, `Bearer ${signedIn.auth.accessToken}`)
  assert.equal(
    JSON.parse(Buffer.from(ticketRequest.headers.DPoP.split(".")[1], "base64url")).nonce,
    "jti-1"
  )
})

test("a refused sign-in gives no auth", async () => {
  const host = fakeHost({ tokenStatus: 401 })
  const keys = await newDeviceKeys()
  const signedIn = await signInDevice({
    baseUrl: "https://host.test",
    tenantId: "t",
    deviceId: "d",
    privateKey: keys.auth.privateKey,
    fetchImpl: host.fetchImpl,
  })
  assert.equal(signedIn.status, 401)
  assert.equal(signedIn.auth, null)
})

test("a session renews its token before it expires, once for concurrent callers", async () => {
  const host = fakeHost({ expiresIn: 300 })
  const keys = await newDeviceKeys()
  let clock = 0
  const session = createDeviceSession({
    baseUrl: "https://host.test",
    tenantId: "t",
    deviceId: "d",
    privateKey: keys.auth.privateKey,
    fetchImpl: host.fetchImpl,
    now: () => clock,
  })
  const [first, again] = await Promise.all([session.auth(), session.auth()])
  assert.equal(host.tokens(), 1)
  assert.equal(first, again)
  clock = 300_000 - TOKEN_REFRESH_MARGIN_MS - 1
  assert.equal((await session.auth()).accessJti, "jti-1")
  clock = 300_000 - TOKEN_REFRESH_MARGIN_MS + 1
  assert.equal((await session.auth()).accessJti, "jti-2")
  session.invalidate()
  assert.equal((await session.auth()).accessJti, "jti-3")
  const refused = createDeviceSession({
    baseUrl: "https://host.test",
    tenantId: "t",
    deviceId: "d",
    privateKey: keys.auth.privateKey,
    fetchImpl: fakeHost({ tokenStatus: 403 }).fetchImpl,
  })
  await assert.rejects(refused.auth(), /could not sign in again \(403/)
})

test("partition ids, channels and HostState envelopes match the Host's", () => {
  // The vector pinned by p5_partition_identity_and_task_local_are_not_caller_args.
  assert.equal(partitionAccountId("org", "user"), "pb_693259bd42dbe0fbdd073e21")
  assert.equal(sessionStateChannel("target/1", "s 1"), "cognia://target/target%2F1/sessions/s%201")
  const scope = { accountId: "pb_1", runtimeTargetId: "target/1" }
  const action = hostStateAction(
    scope,
    { hostId: "h", hostGeneration: 3 },
    "s",
    7,
    { kind: "x" },
    1,
    "load-a"
  )
  assert.equal(action.clientId, "load-a")
  assert.equal(action.clientSeq, 7)
  assert.equal(action.baseRevision, 1)
  assert.equal(
    hostStateAction(scope, { hostId: "h", hostGeneration: 3 }, "s", 1, {}).clientId,
    "compose-smoke-persons"
  )
})
