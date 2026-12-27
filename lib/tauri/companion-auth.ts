import {
  CompanionApiError,
  companionErrorCode,
  createDeviceProof as createSharedDeviceProof,
  problemRetryAfterMs,
  signerFromCryptoKey,
} from "@cognia/companion-client"
import { pinnedFetch, type PinnedFetchInit } from "./pinned-fetch"
import type { CompanionConfig } from "./companion-storage"
import {
  generatePersistableSigningIdentity,
  isJoinableRoom,
  type RoomDescriptor,
} from "@/lib/signaling/crypto"
import { APP_VERSION } from "@/lib/app-version"
import { requireJwtPayload } from "@/lib/security/jwt-payload"
import { isLoopbackHostname } from "@/lib/connectivity/loopback-hostname"
import { parseProblem } from "./companion-problem"
import {
  recordHostAllowedRequestHeaders,
  recordHostBrain,
  recordHostContract,
} from "./companion-contract"
import { OIDC_ISSUER_KINDS, type OidcIssuerKind } from "@/lib/logto/client"

/** A social sign-in method the deployment enabled at Logto. */
export interface CompanionAuthSocialProvider {
  /** The Logto connector's identity-provider name, e.g. `github`, `feishu`. */
  provider: string
  /** The `direct_sign_in` value for the authorize request, e.g. `social:github`. */
  directSignIn: string
}

export type CompanionAuthCallbackMode = "web-popup" | "native-loopback" | "deep-link"

export interface CompanionAuthConfig {
  /**
   * Version 1 servers omit it. Every later version only ADDS fields, so a
   * client reads whatever is present and never branches on the number.
   */
  configVersion?: number
  deploymentMode: "single-user" | "multi-tenant"
  /** Version 6. Older Hosts omit execution availability. */
  execution?: "available" | "unavailable"
  hostId: string
  tenantId?: string
  oidc?: {
    issuer: string
    audience: string
    webClientId: string
    /** The Logto "native" application (desktop + CLI). Version 2. */
    nativeClientId?: string
    scopes: string[]
    /** Version 2. Absent or empty means the universal Logto page only. */
    socialProviders?: CompanionAuthSocialProvider[]
    /** Version 2. */
    callbackModes?: CompanionAuthCallbackMode[]
    /**
     * Version 4. What kind of issuer `issuer` is. Absent means `logto`, which
     * every earlier deployment is; read it through `authConfigIssuerKind`.
     */
    issuerKind?: OidcIssuerKind
  }
  signaling: {
    url: string
    iceServers: RTCIceServer[]
  }
  /**
   * Version 5. The Host's own name (operator-set, else its machine name), so
   * a client need not name it by an address it may not even dial directly.
   */
  hostName?: string
  /** Version 2. Present when the deployment enrols accounts on a collaboration server. */
  collaboration?: {
    serviceUrl: string
    registrationPolicy: "bootstrap-then-invite"
    /**
     * Version 3. The origin the web app is served from, for invitation links
     * minted on a shell whose own origin opens nothing elsewhere.
     */
    webOrigin?: string
  }
}

/** A config whose deployment signs people in: multi-tenant, with an issuer. */
export type MultiTenantAuthConfig = CompanionAuthConfig & {
  deploymentMode: "multi-tenant"
  oidc: NonNullable<CompanionAuthConfig["oidc"]>
}

/**
 * Whether a config's deployment signs people in through an OIDC issuer: the
 * one multi-tenant predicate (ADR-0253). A multi-tenant config without an
 * issuer has nothing to sign in with, so it is not one.
 */
export function isMultiTenantAuthConfig(
  config: CompanionAuthConfig
): config is MultiTenantAuthConfig {
  return config.deploymentMode === "multi-tenant" && Boolean(config.oidc)
}

/**
 * The issuer kind a config announces. Anything other than a known kind reads
 * as `logto`: the default keeps Logto's parameters flowing to the deployments
 * that need them, and a generic issuer only has to say so once.
 */
export function authConfigIssuerKind(config: Pick<CompanionAuthConfig, "oidc">): OidcIssuerKind {
  const raw = config.oidc?.issuerKind
  return typeof raw === "string" && (OIDC_ISSUER_KINDS as readonly string[]).includes(raw)
    ? (raw as OidcIssuerKind)
    : "logto"
}

/**
 * The social providers a config advertises, with anything malformed dropped.
 *
 * Defensive on purpose: a version-2 server is trusted for the shape, but a
 * proxy or a hand-edited mock is not, and one bad row must not hide the good
 * ones or crash the sign-in screen.
 */
export function authConfigSocialProviders(
  config: Pick<CompanionAuthConfig, "oidc">
): CompanionAuthSocialProvider[] {
  const raw = config.oidc?.socialProviders
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const providers: CompanionAuthSocialProvider[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const { provider, directSignIn } = entry as Partial<CompanionAuthSocialProvider>
    if (typeof provider !== "string" || typeof directSignIn !== "string") continue
    const name = provider.trim().toLowerCase()
    if (!name || seen.has(name) || !/^[a-z0-9_-]+:[a-z0-9_.-]+$/i.test(directSignIn)) continue
    seen.add(name)
    providers.push({ provider: name, directSignIn: directSignIn.trim() })
  }
  return providers
}

/** The collaboration service a config names, or `null` when it names none. */
export function authConfigCollaborationServiceUrl(
  config: Pick<CompanionAuthConfig, "collaboration">
): string | null {
  const url = config.collaboration?.serviceUrl
  if (typeof url !== "string" || !url.trim()) return null
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    return parsed.toString().replace(/\/$/, "")
  } catch {
    return null
  }
}

/**
 * The web app's public origin a config names, or `null`. An origin and
 * nothing more: a value with a path is refused rather than trimmed, because
 * it means the operator meant something this field does not carry.
 */
export function authConfigWebOrigin(
  config: Pick<CompanionAuthConfig, "collaboration">
): string | null {
  const raw = config.collaboration?.webOrigin
  if (typeof raw !== "string" || !raw.trim()) return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null
    return parsed.origin
  } catch {
    return null
  }
}

export interface PairOidcSession {
  issuer: string
  clientId: string
  resource: string
  organizationId?: string
  accessToken: string
}

export interface DeviceIdentity {
  deviceId: string
  privateKeyJwk: JsonWebKey
  publicKeyPem: string
  thumbprint: string
}

interface Challenge {
  challengeId: string
  nonce: string
  expiresAt: number
}

interface TokenState {
  accessToken: string
  jti: string
  expiresAt: number
}

export type AuthFetcher = (url: string, init: PinnedFetchInit) => Promise<Response>
export type SocketTicketRequest =
  | { channel: "events" | "terminal" | "acp" | "worker" }
  | { channel: "browser"; sessionId: string }
  /** One remote desktop viewer stream (ADR-0234). */
  | { channel: "remote-desktop"; sessionId: string }
const tokens = new Map<string, TokenState>()
/** Single-flight deduplication for concurrent token refreshes per device. */
const inFlightRefreshes = new Map<string, Promise<TokenState>>()
/** Cached imported ECDSA P-256 CryptoKeys so every RPC avoids re-running SubtleCrypto.importKey. */
const importedKeyCache = new Map<string, Promise<CryptoKey>>()
const IMPORTED_KEY_CACHE_MAX = 32
const DEFAULT_AUTH_TIMEOUT_MS = 15_000

function jwkCacheKey(jwk: JsonWebKey): string | null {
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string" || typeof jwk.d !== "string") {
    return null
  }
  return `${jwk.crv ?? "P-256"}:${jwk.x}:${jwk.y}:${jwk.d}`
}

function importSigningKeyCached(privateKeyJwk: JsonWebKey): Promise<CryptoKey> {
  const cacheKey = jwkCacheKey(privateKeyJwk)
  if (!cacheKey) {
    return crypto.subtle.importKey(
      "jwk",
      privateKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"]
    )
  }
  const existing = importedKeyCache.get(cacheKey)
  if (existing) return existing
  const pending = crypto.subtle
    .importKey("jwk", privateKeyJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
    .catch((err) => {
      importedKeyCache.delete(cacheKey)
      throw err
    })
  if (importedKeyCache.size >= IMPORTED_KEY_CACHE_MAX) {
    const oldest = importedKeyCache.keys().next().value
    if (oldest !== undefined) importedKeyCache.delete(oldest)
  }
  importedKeyCache.set(cacheKey, pending)
  return pending
}

export async function generateDeviceIdentity(): Promise<DeviceIdentity> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  const [privateKeyJwk, spki] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.privateKey),
    crypto.subtle.exportKey("spki", pair.publicKey),
  ])
  const publicKeyPem = spkiToPem(spki)
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(publicKeyPem))
  return {
    deviceId: crypto.randomUUID(),
    privateKeyJwk,
    publicKeyPem,
    thumbprint: bytesToHex(new Uint8Array(digest)),
  }
}

/**
 * The paired-device platform label this client reports at registration —
 * the same vocabulary `lib/companion/event-bridge.ts` normalises on receipt
 * (`ios` | `android` | `web` | `desktop` | `unknown`). The desktop app says
 * `desktop` (ADR-0224): a host listing the desktops that manage it used to
 * show them as an unknown platform.
 */
export function devicePlatformLabel(): "ios" | "android" | "web" | "desktop" | "unknown" {
  if (typeof window === "undefined") return "unknown"
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  const native = typeof cap?.getPlatform === "function" ? cap.getPlatform() : null
  if (native === "ios" || native === "android") return native
  if (native === "web" || !("__TAURI_INTERNALS__" in window)) return "web"
  return "desktop"
}

export async function registerCompanionDevice(
  input: {
    baseUrl: string
    tunnelBaseUrl?: string
    mode: "owner-invitation" | "oidc"
    invitation?: string
    hostId: string
    tenantId: string
    displayName: string
    serverVersion: string
    serverFingerprint?: string
    oidc?: PairOidcSession
  },
  fetcher: AuthFetcher = pinnedFetch
): Promise<CompanionConfig> {
  const authConfig = await fetchCompanionAuthConfig(
    input.baseUrl,
    input.serverFingerprint,
    fetcher,
    {
      tunnelBaseUrl: input.tunnelBaseUrl,
    }
  )
  validateRegistrationContext(input, authConfig)
  const identity = await generateDeviceIdentity()
  const signalingIdentity = await generatePersistableSigningIdentity()
  const challenge = await requestChallenge(
    input.baseUrl,
    input.tenantId,
    input.serverFingerprint,
    fetcher,
    { tunnelBaseUrl: input.tunnelBaseUrl }
  )
  const proof = await createDeviceProof(
    identity.privateKeyJwk,
    challenge.nonce,
    "POST",
    "/api/auth/device/register"
  )
  const registration = await expectJson(
    fetcher(`${trimSlash(input.baseUrl)}/api/auth/device/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(input.mode === "oidc" ? { Authorization: `Bearer ${input.oidc!.accessToken}` } : {}),
      },
      body: JSON.stringify({
        tenantId: input.tenantId,
        ...(input.mode === "owner-invitation" ? { invitation: input.invitation } : {}),
        challengeId: challenge.challengeId,
        challengeNonce: challenge.nonce,
        deviceId: identity.deviceId,
        displayName: input.displayName,
        publicKeyPem: identity.publicKeyPem,
        signalingPublicKey: signalingIdentity.encodedPublicKey,
        proof,
        // ADR-0127: self-reported so the host's `companion://device-paired`
        // event (consumed by every other paired client) can label the device.
        // Older hosts ignore unknown fields.
        platform: devicePlatformLabel(),
        appVersion: APP_VERSION,
      }),
      serverFingerprint: input.serverFingerprint,
      ...(input.tunnelBaseUrl ? { tunnelBaseUrl: input.tunnelBaseUrl } : {}),
      timeoutMs: DEFAULT_AUTH_TIMEOUT_MS,
    })
  )
  const signaling = parseSignalingRegistration(registration, signalingIdentity.encodedPublicKey)
  if (registration.deviceId !== identity.deviceId || registration.tenantId !== input.tenantId) {
    throw new Error("device registration response does not match the requested identity")
  }
  const config: CompanionConfig = {
    baseUrl: trimSlash(input.baseUrl),
    ...(input.tunnelBaseUrl ? { tunnelBaseUrl: trimSlash(input.tunnelBaseUrl) } : {}),
    deviceId: identity.deviceId,
    devicePrivateKeyJwk: identity.privateKeyJwk,
    deviceKeyThumbprint: identity.thumbprint,
    tenantId: registration.tenantId,
    serverVersion:
      typeof registration.serverVersion === "string"
        ? registration.serverVersion
        : input.serverVersion,
    serverFingerprint: input.serverFingerprint,
    rendezvousId: signaling.rendezvousId,
    signalingRoomDescriptor: signaling.roomDescriptor,
    signalingPrivateKeyJwk: signalingIdentity.privateKeyJwk,
    signalingUrl: authConfig.signaling.url,
    iceServers: authConfig.signaling.iceServers,
  }
  const hostName = reportedHostName(authConfig.hostName)
  if (hostName) config.hostName = hostName
  await refreshAccessToken(config, fetcher)
  return config
}

/** Longest Host name kept, in characters. The Host already caps it; a peer might not. */
const HOST_NAME_MAX_CHARS = 64

/**
 * The Host's self-reported name as one short printable line, or undefined.
 * It is a label the Host chose, so it is cleaned the way any remote text
 * shown in the device list is: no control characters, no line breaks.
 */
export function reportedHostName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const line = value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim()
  const name = Array.from(line).slice(0, HOST_NAME_MAX_CHARS).join("").trim()
  return name || undefined
}

/** Register a least-privilege execution worker from a one-time Owner-issued enrollment. */
export async function registerCompanionWorker(
  input: {
    baseUrl: string
    tunnelBaseUrl?: string
    tenantId: string
    enrollment: string
    displayName: string
    serverFingerprint?: string
  },
  fetcher: AuthFetcher = pinnedFetch
): Promise<CompanionConfig> {
  const identity = await generateDeviceIdentity()
  const challenge = await requestChallenge(
    input.baseUrl,
    input.tenantId,
    input.serverFingerprint,
    fetcher,
    { tunnelBaseUrl: input.tunnelBaseUrl }
  )
  const path = "/api/auth/worker/register"
  const proof = await createDeviceProof(identity.privateKeyJwk, challenge.nonce, "POST", path)
  const registration = await expectJson(
    fetcher(`${trimSlash(input.baseUrl)}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: input.tenantId,
        enrollment: input.enrollment,
        challengeId: challenge.challengeId,
        challengeNonce: challenge.nonce,
        deviceId: identity.deviceId,
        displayName: input.displayName,
        publicKeyPem: identity.publicKeyPem,
        proof,
      }),
      serverFingerprint: input.serverFingerprint,
      ...(input.tunnelBaseUrl ? { tunnelBaseUrl: input.tunnelBaseUrl } : {}),
      timeoutMs: DEFAULT_AUTH_TIMEOUT_MS,
    })
  )
  if (
    registration.deviceId !== identity.deviceId ||
    registration.tenantId !== input.tenantId ||
    registration.role !== "member" ||
    !Array.isArray(registration.capabilities) ||
    registration.capabilities.length !== 1 ||
    registration.capabilities[0] !== "agent.worker"
  ) {
    throw new Error("worker registration response is malformed or over-privileged")
  }
  const config: CompanionConfig = {
    baseUrl: trimSlash(input.baseUrl),
    ...(input.tunnelBaseUrl ? { tunnelBaseUrl: trimSlash(input.tunnelBaseUrl) } : {}),
    deviceId: identity.deviceId,
    devicePrivateKeyJwk: identity.privateKeyJwk,
    deviceKeyThumbprint: identity.thumbprint,
    tenantId: input.tenantId,
    serverVersion:
      typeof registration.serverVersion === "string" ? registration.serverVersion : "unknown",
    serverFingerprint: input.serverFingerprint,
  }
  await refreshAccessToken(config, fetcher)
  return config
}

export async function fetchCompanionAuthConfig(
  baseUrl: string,
  serverFingerprint: string | undefined,
  fetcher: AuthFetcher = pinnedFetch,
  options: { signal?: AbortSignal; tunnelBaseUrl?: string; timeoutMs?: number } = {}
): Promise<CompanionAuthConfig> {
  const body = await expectJson(
    fetcher(`${trimSlash(baseUrl)}/api/auth/config`, {
      method: "GET",
      headers: { Accept: "application/json" },
      serverFingerprint,
      ...(options.tunnelBaseUrl ? { tunnelBaseUrl: options.tunnelBaseUrl } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  )
  return parseCompanionAuthConfig(body)
}

/**
 * Check a `/api/auth/config` body, however it was read: over HTTP, or from the
 * desktop's own server in-process (`companion_local_auth_config`).
 */
export function parseCompanionAuthConfig(body: unknown): CompanionAuthConfig {
  const record = (body ?? {}) as Record<string, unknown>
  if (
    typeof body !== "object" ||
    body === null ||
    (record.deploymentMode !== "single-user" && record.deploymentMode !== "multi-tenant") ||
    typeof record.hostId !== "string" ||
    (record.execution !== undefined &&
      record.execution !== "available" &&
      record.execution !== "unavailable") ||
    !isSignalingConfig(record.signaling)
  ) {
    throw new Error("companion auth config response is malformed")
  }
  return body as CompanionAuthConfig
}

function validateRegistrationContext(
  input: {
    mode: "owner-invitation" | "oidc"
    invitation?: string
    hostId: string
    tenantId: string
    oidc?: PairOidcSession
  },
  config: CompanionAuthConfig
): void {
  if (config.hostId !== input.hostId) throw new Error("pairing payload Host does not match server")
  if (input.mode === "owner-invitation") {
    if (config.deploymentMode !== "single-user" || !input.invitation) {
      throw new Error("server does not accept Owner invitation pairing")
    }
    if (config.tenantId !== input.tenantId)
      throw new Error("pairing payload tenant does not match server")
    return
  }
  if (!isMultiTenantAuthConfig(config) || !input.oidc) {
    throw new Error("an active OIDC session is required for this pairing")
  }
  // The web app signs in as the announced web client; the desktop and the
  // CLI as its native one (config v2). Either is the deployment's own client.
  const announcedClients = [config.oidc.webClientId, config.oidc.nativeClientId]
  if (
    input.oidc.issuer !== config.oidc.issuer ||
    input.oidc.resource !== config.oidc.audience ||
    !announcedClients.includes(input.oidc.clientId)
  ) {
    throw new Error("OIDC session issuer, resource, or client does not match server config")
  }
  if (input.oidc.organizationId !== input.tenantId) {
    throw new Error("OIDC organization does not match pairing tenant")
  }
}

function isSignalingConfig(value: unknown): value is CompanionAuthConfig["signaling"] {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.url === "string" &&
    isUsableSignalingUrl(record.url) &&
    Array.isArray(record.iceServers)
  )
}

/**
 * `wss://` anywhere, or `ws://` on this machine.
 *
 * A `^wss://` prefix test used to be the whole rule, which made the entire
 * auth-config response "malformed" the moment the Host answered honestly about
 * its plaintext loopback listener — the one plane a browser tab can reach it
 * on. The failure landed on `fetchCompanionAuthConfig`, so it read as "the
 * Host is broken" during pairing rather than "signaling is not available over
 * this transport".
 *
 * Cleartext signaling aimed off this machine stays refused: the rendezvous
 * carries the room descriptor, and that must not cross a shared network in the
 * clear. Same rule the Host's own `is_secure_or_loopback` applies.
 */
function isUsableSignalingUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol === "wss:") return true
  return url.protocol === "ws:" && isLoopbackHostname(url.hostname)
}

function parseSignalingRegistration(
  body: Record<string, unknown>,
  clientPublicKey: string
): { rendezvousId: string; roomDescriptor: RoomDescriptor } {
  const signaling = body.signaling as Record<string, unknown> | undefined
  const descriptor = signaling?.roomDescriptor as RoomDescriptor | undefined
  if (
    typeof signaling?.rendezvousId !== "string" ||
    !descriptor ||
    !isJoinableRoom(descriptor) ||
    descriptor.roomId !== signaling.rendezvousId ||
    descriptor.mobileSigningKey !== clientPublicKey ||
    descriptor.notAfter <= Date.now()
  ) {
    throw new Error("device registration signaling response is malformed")
  }
  return { rendezvousId: signaling.rendezvousId, roomDescriptor: descriptor }
}

export async function companionAuthorizationHeaders(
  config: CompanionConfig,
  method: string,
  path: string,
  fetcher: AuthFetcher = pinnedFetch,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<Record<string, string>> {
  if (!config.devicePrivateKeyJwk) {
    if (config.serviceToken) return { Authorization: `Bearer ${config.serviceToken}` }
    throw new Error("companion device identity is unavailable; pair this device again")
  }
  let token = tokens.get(config.deviceId)
  if (!token || token.expiresAt - Date.now() < 30_000) {
    token = await refreshAccessTokenSingleFlight(config, fetcher, options)
  }
  return {
    Authorization: `Bearer ${token.accessToken}`,
    DPoP: await createDeviceProof(config.devicePrivateKeyJwk, token.jti, method, path),
  }
}

/**
 * Sends one signed request, and once more with a new access token when the Host
 * refuses the cached one. A restarted Host signs with a new key, so it refuses
 * every token it issued before, however long they still had to live.
 *
 * A second refusal is the answer. So is the first when the Host will not issue
 * this device a token either: it says why, such as `device_revoked`.
 */
export async function sendWithCompanionAuthorization(
  config: CompanionConfig,
  method: string,
  path: string,
  send: (headers: Record<string, string>) => Promise<Response>,
  authorize: (
    config: CompanionConfig,
    method: string,
    path: string
  ) => Promise<Record<string, string>> = companionAuthorizationHeaders
): Promise<Response> {
  const headers = await authorize(config, method, path)
  const response = await send(headers)
  if (response.status !== 401 || !config.devicePrivateKeyJwk) return response
  invalidateCompanionAccessToken(config.deviceId, headers.Authorization)
  let renewed: Record<string, string>
  try {
    renewed = await authorize(config, method, path)
  } catch (error) {
    if (error instanceof CompanionApiError && [401, 403].includes(error.status)) return response
    throw error
  }
  return send(renewed)
}

export async function issueSocketTicket(
  config: CompanionConfig,
  request: SocketTicketRequest | "events" | "terminal" | "acp" | "worker",
  fetcher: AuthFetcher = pinnedFetch,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<{ ticket: string; expiresAt: number }> {
  const payload: SocketTicketRequest = typeof request === "string" ? { channel: request } : request
  if (payload.channel === "browser" && payload.sessionId.trim() === "") {
    throw new Error("browser socket tickets require a sessionId")
  }
  if (payload.channel === "remote-desktop" && payload.sessionId.trim() === "") {
    throw new Error("remote desktop socket tickets require a sessionId")
  }
  const path = "/api/auth/socket-ticket"
  const body = await expectJson(
    sendWithCompanionAuthorization(
      config,
      "POST",
      path,
      (headers) =>
        fetcher(`${trimSlash(config.baseUrl)}${path}`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          serverFingerprint: config.serverFingerprint,
          ...(config.tunnelBaseUrl ? { tunnelBaseUrl: config.tunnelBaseUrl } : {}),
          timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      (...request) => companionAuthorizationHeaders(...request, fetcher, options)
    )
  )
  const ticket = body.ticket
  const expiresIn = body.expiresIn
  if (typeof ticket !== "string" || typeof expiresIn !== "number") {
    throw new Error("socket ticket response is malformed")
  }
  return { ticket, expiresAt: Date.now() + expiresIn * 1_000 }
}

export function clearCompanionAccessTokens(): void {
  tokens.clear()
  inFlightRefreshes.clear()
}

/**
 * Forgets the access token the Host refused, given as the `Authorization` it
 * was sent in. One request may learn of the refusal after another has renewed
 * the token; the new one, and a renewal under way, stay.
 */
export function invalidateCompanionAccessToken(
  deviceId: string,
  refusedAuthorization: string | undefined
): void {
  const token = tokens.get(deviceId)
  if (token && refusedAuthorization === `Bearer ${token.accessToken}`) tokens.delete(deviceId)
}

function refreshAccessTokenSingleFlight(
  config: CompanionConfig,
  fetcher: AuthFetcher,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<TokenState> {
  const existing = inFlightRefreshes.get(config.deviceId)
  if (existing) {
    if (!options.signal) return existing
    if (options.signal.aborted) {
      return Promise.reject(
        options.signal.reason ?? new DOMException("Request aborted", "AbortError")
      )
    }
    return new Promise<TokenState>((resolve, reject) => {
      const onAbort = () =>
        reject(options.signal?.reason ?? new DOMException("Request aborted", "AbortError"))
      options.signal!.addEventListener("abort", onAbort, { once: true })
      existing.then(
        (value) => {
          options.signal?.removeEventListener("abort", onAbort)
          resolve(value)
        },
        (error) => {
          options.signal?.removeEventListener("abort", onAbort)
          reject(error)
        }
      )
    })
  }
  // Do not pass a single caller's AbortSignal into the shared refresh fetch
  // so cancelling one waiter does not abort the refresh for sibling callers.
  const shared = refreshAccessToken(config, fetcher, { timeoutMs: options.timeoutMs }).finally(
    () => {
      if (inFlightRefreshes.get(config.deviceId) === shared) {
        inFlightRefreshes.delete(config.deviceId)
      }
    }
  )
  inFlightRefreshes.set(config.deviceId, shared)
  return refreshAccessTokenSingleFlight(config, fetcher, options)
}

async function refreshAccessToken(
  config: CompanionConfig,
  fetcher: AuthFetcher,
  options: { timeoutMs?: number } = {}
): Promise<TokenState> {
  if (!config.devicePrivateKeyJwk) throw new Error("device private key is unavailable")
  const tenantId = config.tenantId ?? config.accountId ?? "local_acct_a"
  const challenge = await requestChallenge(
    config.baseUrl,
    tenantId,
    config.serverFingerprint,
    fetcher,
    {
      tunnelBaseUrl: config.tunnelBaseUrl,
      timeoutMs: options.timeoutMs,
    }
  )
  const proof = await createDeviceProof(
    config.devicePrivateKeyJwk,
    challenge.nonce,
    "POST",
    "/api/auth/token"
  )
  const body = await expectJson(
    fetcher(`${trimSlash(config.baseUrl)}/api/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId,
        deviceId: config.deviceId,
        challengeId: challenge.challengeId,
        challengeNonce: challenge.nonce,
        proof,
      }),
      serverFingerprint: config.serverFingerprint,
      ...(config.tunnelBaseUrl ? { tunnelBaseUrl: config.tunnelBaseUrl } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    })
  )
  if (typeof body.accessToken !== "string" || typeof body.expiresIn !== "number") {
    throw new Error("access token response is malformed")
  }
  const claims = requireJwtPayload(body.accessToken, "access token is malformed")
  if (typeof claims.jti !== "string") throw new Error("access token is missing jti")
  // The token is the device handshake (ADR-0175). The Host names the contract
  // it serves here, and a Host that names none is an older Host. The transport
  // reads this verdict before every dispatch.
  recordHostContract(config.deviceId, body)
  // The Host also says here whether its own server refused its brain: the two
  // come from different builds and the Host needs updating (ADR-0224).
  recordHostBrain(config.deviceId, body.brainRefusal)
  // And which request headers its CORS preflight allows, so a cross-origin
  // call carries `traceparent` only to a Host that will not refuse it.
  recordHostAllowedRequestHeaders(config.deviceId, body.allowedRequestHeaders)
  const state = {
    accessToken: body.accessToken,
    jti: claims.jti,
    expiresAt: Date.now() + body.expiresIn * 1_000,
  }
  tokens.set(config.deviceId, state)
  return state
}

async function requestChallenge(
  baseUrl: string,
  tenantId: string,
  serverFingerprint: string | undefined,
  fetcher: AuthFetcher,
  options: { tunnelBaseUrl?: string; timeoutMs?: number } = {}
): Promise<Challenge> {
  const body = await expectJson(
    fetcher(`${trimSlash(baseUrl)}/api/auth/device/challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId }),
      serverFingerprint,
      ...(options.tunnelBaseUrl ? { tunnelBaseUrl: options.tunnelBaseUrl } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    })
  )
  if (
    typeof body.challengeId !== "string" ||
    typeof body.nonce !== "string" ||
    typeof body.expiresAt !== "number"
  ) {
    throw new Error("device challenge response is malformed")
  }
  return body as unknown as Challenge
}

async function createDeviceProof(
  privateKeyJwk: JsonWebKey,
  nonce: string,
  method: string,
  path: string
): Promise<string> {
  const key = await importSigningKeyCached(privateKeyJwk)
  return createSharedDeviceProof({
    signer: signerFromCryptoKey("", key),
    nonce,
    method,
    path,
  })
}

export { CompanionApiError, companionErrorCode }

async function expectJson(responsePromise: Promise<Response>): Promise<Record<string, unknown>> {
  const response = await responsePromise
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok) {
    const problem = parseProblem(body, response.status)
    // Older envelopes omit retryable. The shared parser guesses from status,
    // but a ticket rate limit or timeout still needs the constructor's fallback.
    const candidate =
      body?.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : body
    const retryAfterMs = problem ? problemRetryAfterMs(problem) : null
    const explicitRetryable =
      typeof candidate?.retryable === "boolean" ? candidate.retryable : undefined
    throw new CompanionApiError(
      problem && problem.detail.length > 0 ? problem.detail : `HTTP ${response.status}`,
      problem?.code ?? "",
      response.status,
      retryAfterMs,
      explicitRetryable
    )
  }
  return body ?? {}
}

function spkiToPem(spki: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(spki)))
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----\n`
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "")
}
