/**
 * A paired device's side of a Host, shared by the compose smoke
 * (`scripts/smoke/compose-smoke.mjs`) and the Host capacity runner
 * (`scripts/load/host-capacity/`, ADR-0259 §11): device keys, the DPoP proof,
 * registration by Owner invitation or by an OIDC bearer, sign-in, the
 * HostState action envelope and the event-socket ticket.
 *
 * Plain JavaScript, so the smoke runs it as is and the load runner imports it
 * from TypeScript. Every request reports its status and body; deciding what a
 * refusal means is the caller's.
 *
 * `@cognia/companion-client` holds the app's own DPoP session, but its
 * extensionless imports do not load in plain Node, so the wire format is
 * repeated here and kept in step by the Host's tests.
 */
import { createHash, randomUUID, webcrypto } from "node:crypto"

/** Refresh an access token this long before it expires (as `@cognia/companion-client`). */
export const TOKEN_REFRESH_MARGIN_MS = 30_000

async function jsonOf(response) {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return text
  }
}

export function spkiPem(buffer) {
  const base64 = Buffer.from(buffer).toString("base64")
  return `-----BEGIN PUBLIC KEY-----\n${base64.match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----\n`
}

/** The ES256 DPoP proof the Host verifies for `method` on `path`. */
export async function deviceProof(privateKey, nonce, method, path) {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "dpop+jwt" })).toString(
    "base64url"
  )
  const payload = Buffer.from(
    JSON.stringify({ nonce, htm: method, htu: path, iat: now, exp: now + 60, jti: randomUUID() })
  ).toString("base64url")
  const signingInput = `${header}.${payload}`
  const signature = await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    Buffer.from(signingInput)
  )
  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`
}

/** The claims of a JWT, unverified: the runner reads its own token's `jti`. */
export function tokenClaims(token) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
}

export async function requestDeviceChallenge(baseUrl, tenantId, fetchImpl = fetch) {
  const response = await fetchImpl(`${baseUrl}/api/auth/device/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenantId }),
  })
  return jsonOf(response)
}

/** A device's auth and signaling key pairs, and the forms registration sends. */
export async function newDeviceKeys() {
  const auth = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])
  const signaling = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )
  return {
    auth,
    signaling,
    publicKeyPem: spkiPem(await webcrypto.subtle.exportKey("spki", auth.publicKey)),
    signalingPublicKey: Buffer.from(
      await webcrypto.subtle.exportKey("raw", signaling.publicKey)
    ).toString("base64url"),
  }
}

/**
 * The pair payload in `cognia-server pair` output: cgnp4 when the Host can
 * reach its relay, cgnp3 when it cannot; both carry the direct fields a
 * device registers against. Null when there is none.
 */
export function parsePairPayload(output) {
  const match = String(output).match(/cgnp[34]\|([A-Za-z0-9_-]+)/)
  if (!match) return null
  return JSON.parse(Buffer.from(match[1], "base64url").toString())
}

/**
 * Register a new device: by Owner `invitation` (a single-user Host's pair
 * payload) or by an OIDC `bearer` (a multi-tenant Host's person).
 *
 * @param {{
 *   baseUrl: string,
 *   tenantId: string,
 *   deviceId: string,
 *   displayName: string,
 *   keys: Awaited<ReturnType<typeof newDeviceKeys>>,
 *   invitation?: string,
 *   bearer?: string,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function registerDevice({
  baseUrl,
  tenantId,
  deviceId,
  displayName,
  keys,
  invitation,
  bearer,
  fetchImpl = fetch,
}) {
  const challenge = await requestDeviceChallenge(baseUrl, tenantId, fetchImpl)
  const response = await fetchImpl(`${baseUrl}/api/auth/device/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      tenantId,
      ...(invitation === undefined ? {} : { invitation }),
      challengeId: challenge?.challengeId,
      challengeNonce: challenge?.nonce,
      deviceId,
      displayName,
      publicKeyPem: keys.publicKeyPem,
      signalingPublicKey: keys.signalingPublicKey,
      proof: await deviceProof(
        keys.auth.privateKey,
        challenge?.nonce,
        "POST",
        "/api/auth/device/register"
      ),
    }),
  })
  return { status: response.status, body: await jsonOf(response) }
}

/**
 * Sign a registered device in. `auth` is what `rpc` callers pass: the token,
 * its `jti` (the nonce of every request proof) and when it expires.
 */
export async function signInDevice({
  baseUrl,
  tenantId,
  deviceId,
  privateKey,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const challenge = await requestDeviceChallenge(baseUrl, tenantId, fetchImpl)
  const response = await fetchImpl(`${baseUrl}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenantId,
      deviceId,
      challengeId: challenge?.challengeId,
      challengeNonce: challenge?.nonce,
      proof: await deviceProof(privateKey, challenge?.nonce, "POST", "/api/auth/token"),
    }),
  })
  const body = await jsonOf(response)
  if (response.status !== 200 || typeof body?.accessToken !== "string") {
    return { status: response.status, body, auth: null }
  }
  return {
    status: response.status,
    body,
    auth: {
      baseUrl,
      privateKey,
      accessToken: body.accessToken,
      accessJti: tokenClaims(body.accessToken).jti,
      expiresAt: now() + (typeof body.expiresIn === "number" ? body.expiresIn : 300) * 1000,
    },
  }
}

/**
 * A signed-in device that renews its access token before it expires, for runs
 * longer than the Host's five-minute tokens. One renewal at a time.
 */
export function createDeviceSession({
  baseUrl,
  tenantId,
  deviceId,
  privateKey,
  auth,
  fetchImpl = fetch,
  now = Date.now,
}) {
  let current = auth ?? null
  let renewing = null
  const renew = async () => {
    const signedIn = await signInDevice({ baseUrl, tenantId, deviceId, privateKey, fetchImpl, now })
    if (!signedIn.auth) {
      throw new Error(
        `device ${deviceId} could not sign in again (${signedIn.status}: ${JSON.stringify(signedIn.body).slice(0, 200)})`
      )
    }
    current = signedIn.auth
    return current
  }
  return {
    deviceId,
    /** The current auth, renewed first when it is about to expire. */
    async auth() {
      if (current && current.expiresAt - now() >= TOKEN_REFRESH_MARGIN_MS) return current
      renewing ??= renew().finally(() => {
        renewing = null
      })
      return renewing
    },
    /** Drop the token: the Host refused it (`invalid_access_token`), e.g. after a restart. */
    invalidate() {
      current = null
    },
  }
}

/** `{ Authorization, DPoP }` for one request of `auth`'s device. */
export async function authorizationHeaders(auth, method, path) {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    DPoP: await deviceProof(auth.privateKey, auth.accessJti, method, path),
  }
}

/** A single-use, path-bound ticket for `/ws/<channel>`. */
export async function socketTicket({ auth, channel = "events", fetchImpl = fetch }) {
  const path = "/api/auth/socket-ticket"
  const response = await fetchImpl(`${auth.baseUrl}${path}`, {
    method: "POST",
    headers: {
      ...(await authorizationHeaders(auth, "POST", path)),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel }),
  })
  const body = await jsonOf(response)
  return {
    status: response.status,
    body,
    ticket: response.ok && typeof body?.ticket === "string" ? body.ticket : null,
  }
}

/**
 * The partition account a Host derives for a person: `pb_` + the first 24 hex
 * of SHA-256(org NUL user) (crates/cognia-companion/src/person_partition.rs).
 */
export function partitionAccountId(orgId, userId) {
  return `pb_${createHash("sha256")
    .update(orgId)
    .update(Buffer.from([0]))
    .update(userId)
    .digest("hex")
    .slice(0, 24)}`
}

/** sessionStateChannel() in packages/agent-config-types/src/host-state.ts */
export function sessionStateChannel(runtimeTargetId, sessionId) {
  return `cognia://target/${encodeURIComponent(runtimeTargetId)}/sessions/${encodeURIComponent(sessionId)}`
}

/**
 * One HostState action envelope, addressed to `sessionId`'s channel.
 * `baseRevision` is the channel revision the action builds on (1 after
 * `session.create`); a stale one is answered `host_state_revision_conflict`.
 */
export function hostStateAction(
  scope,
  status,
  sessionId,
  clientSeq,
  action,
  baseRevision,
  clientId = "compose-smoke-persons"
) {
  return {
    channel: sessionStateChannel(scope.runtimeTargetId, sessionId),
    ...scope,
    hostId: status.hostId,
    hostGeneration: status.hostGeneration,
    sessionId,
    clientId,
    clientSeq,
    actionId: randomUUID(),
    ...(baseRevision === undefined ? {} : { baseRevision }),
    createdAt: Date.now(),
    action,
  }
}
