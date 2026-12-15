/**
 * Logto login + token-refresh client (ADR-0059 cloud/headless — Logto).
 *
 * Runtime-agnostic: the caller injects `openUrl` / `waitForCode` (a CLI
 * loopback callback server — see `cli/src/mcp/oauth-callback-server.ts` — or a
 * web popup listening on the `app/(public)/plugin-auth/callback` channel) and,
 * optionally, `fetch`. All PKCE mechanics are reused from
 * `runPkceAuthFlow` (`lib/plugin/auth/auth-pkce-flow.ts`); this module only
 * layers the Logto specifics: OIDC discovery and the RFC-8707 `resource` +
 * `organization_id` indicators so the issued access token is a JWT whose
 * `aud` = the API resource (and, for org logins, carries an `organization_id`
 * claim). Those are exactly what the Rust gateway validates
 * (`crates/cognia-companion-security/src/oidc.rs`).
 *
 * # Not only Logto (ADR-0215 §2)
 *
 * Everything above is plain OIDC except a handful of Logto parameters:
 * `prompt=consent`, `direct_sign_in`, the organizations scope and
 * `organization_id`. They are sent only when the issuer is Logto
 * (`issuerKind`, absent meaning Logto, so every existing deployment behaves as
 * before). A generic issuer such as the official Better Auth account gets none
 * of them: Better Auth answers `prompt=consent` with a consent page even for
 * the first-party client and issues the refresh token without it.
 */

import { runPkceAuthFlow } from "@/lib/plugin/auth/auth-pkce-flow"

import { discoverLogtoEndpoints, type LogtoEndpoints } from "./discovery"

/** Base OIDC scopes: `openid` for an ID token, `offline_access` for a refresh token. */
const BASE_SCOPES = ["openid", "offline_access"] as const

/**
 * What kind of issuer a deployment signs people in with. `logto` is the
 * self-hosted reference and the default; `oidc` is any other standards-only
 * issuer (ADR-0215's official account on Better Auth).
 */
export type OidcIssuerKind = "logto" | "oidc"

export const OIDC_ISSUER_KINDS: readonly OidcIssuerKind[] = ["logto", "oidc"]

export interface LogtoClientConfig {
  /** Logto OIDC issuer, e.g. `https://logto.example.com/oidc`. */
  issuer: string
  /** The Logto "native" application id for this app. */
  clientId: string
  /** Loopback (CLI/desktop) or web redirect URI registered with the app. */
  redirectUri: string
  /** API resource indicator (the gateway audience) to bind the token to. */
  resource: string
  /** Extra scopes beyond `openid` / `offline_access` (e.g. `brain:rpc`). */
  scopes?: string[]
  /** Optional Logto organization to scope the token to (→ cognia tenant). */
  organizationId?: string
  /**
   * Logto's `direct_sign_in` parameter, e.g. `social:github` or
   * `social:feishu`: skip the universal sign-in page and start with that
   * connector. The value comes from `GET /api/auth/config` discovery, never
   * from a hard-coded connector id, because the identity-provider name is
   * whatever the operator configured in the Logto console. When the connector
   * is missing or disabled, Logto falls back to its standard page.
   */
  directSignIn?: string
  /** Absent means `logto`. Decides which Logto-only parameters are sent. */
  issuerKind?: OidcIssuerKind
  /**
   * The official account's provider hint (`provider=<id>` on the authorize
   * request): its hosted sign-in page goes straight to that provider. The
   * counterpart of Logto's `directSignIn`; sent only to a non-Logto issuer.
   * It also sends `prompt=login`: the person chose this provider, and an
   * issuer session left by another one must not answer for them.
   */
  socialProvider?: string
  /**
   * Ask the person to sign in again even when the issuer still has a session
   * (`prompt=login`, `max_age=0`), so the ID token's `auth_time` is fresh.
   * Account deletion needs this proof (ADR-0215 §10). Non-Logto issuers only.
   */
  freshLogin?: boolean
  /** Official issuer only. Require explicit passkey setup for this subject. */
  enrollPasskeyFor?: string
  /** Cancel discovery, interactive wait, and token exchange. */
  signal?: AbortSignal
}

/** Logto only mints organization tokens for a session that asked for this. */
export const ORGANIZATIONS_SCOPE = "urn:logto:scope:organizations"

/**
 * The redirect URI registered on the native Logto application. The desktop
 * and the Capacitor shells both land here, and each resolves the wait from
 * the deep link its OS delivers.
 */
export const LOGTO_NATIVE_CALLBACK_URI = "cognia://logto/callback"

/**
 * The native redirect URI for every other issuer: an RFC 8252 §7.1 private-use
 * URI, a reverse-domain scheme (`cognia.cn` reversed) with no authority.
 * Better Auth refuses `cognia://…` callbacks. Both schemes are registered with
 * the OS and parsed by `lib/navigation/cognia-deeplink.ts`.
 */
export const OIDC_NATIVE_CALLBACK_URI = "cn.cognia.app:/auth/callback"

/**
 * The native redirect URI to send for an issuer. Logto keeps its registered
 * callback so no self-hosted deployment has to change its application.
 */
export function nativeCallbackUriFor(issuerKind: OidcIssuerKind | undefined): string {
  return issuerKind === "oidc" ? OIDC_NATIVE_CALLBACK_URI : LOGTO_NATIVE_CALLBACK_URI
}

function isLogto(config: Pick<LogtoClientConfig, "issuerKind">): boolean {
  return (config.issuerKind ?? "logto") === "logto"
}

export interface LogtoDrivers {
  /** Open the authorize URL (window.open / shell open / CLI browser). */
  openUrl: (url: string) => void | Promise<void>
  /** Await the redirect and return `code`+`state`. */
  waitForCode: (params: {
    redirectUri: string
    state: string
    /** The request's PKCE verifier; always given by the sign-in flow. */
    codeVerifier?: string
  }) => Promise<{ code: string; state: string }>
  /** Injectable fetch (defaults to global). */
  fetchImpl?: typeof fetch
  /**
   * Release whatever the drivers hold for a sign-in that will not reach, or
   * did not get past, `openUrl` (the web popup's reserved window). Idempotent.
   */
  abandon?: () => void
}

export interface LogtoSession {
  issuer: string
  clientId: string
  resource: string
  organizationId?: string
  accessToken: string
  refreshToken?: string
  idToken?: string
  /** Access-token expiry (epoch ms), if the server returned `expires_in`. */
  expiresAt?: number
  /** Granted scopes, from the token response's `scope` claim. */
  scopes: string[]
  /**
   * Set only for a non-Logto issuer (the official account), so a stored
   * session refreshes with the parameters its issuer understands. Absent
   * means Logto, which every session stored before this field was.
   */
  issuerKind?: "oidc"
}

/**
 * The non-secret half of a session: everything the UI may show about a login
 * that is no longer usable (expired, revoked, or unreachable) without holding
 * on to a token nothing should present again.
 */
export interface LogtoSessionMetadata {
  issuer: string
  clientId: string
  resource: string
  organizationId?: string
  expiresAt?: number
  scopes: string[]
  issuerKind?: "oidc"
}

export function toLogtoSessionMetadata(session: LogtoSession): LogtoSessionMetadata {
  const metadata: LogtoSessionMetadata = {
    issuer: session.issuer,
    clientId: session.clientId,
    resource: session.resource,
    scopes: [...session.scopes],
  }
  if (session.organizationId) metadata.organizationId = session.organizationId
  if (session.expiresAt !== undefined) metadata.expiresAt = session.expiresAt
  if (session.issuerKind) metadata.issuerKind = session.issuerKind
  return metadata
}

/**
 * The client configuration that refreshes a stored session: the issuer,
 * client, resource, organization and issuer kind it was minted with. The
 * redirect URI is unused by the refresh grant.
 */
export function refreshConfigFor(
  session: Pick<LogtoSession, "issuer" | "clientId" | "resource" | "organizationId" | "issuerKind">
): LogtoClientConfig {
  return {
    issuer: session.issuer,
    clientId: session.clientId,
    resource: session.resource,
    redirectUri: "",
    ...(session.organizationId ? { organizationId: session.organizationId } : {}),
    ...(session.issuerKind ? { issuerKind: session.issuerKind } : {}),
  }
}

/**
 * Why a refresh failed, in the terms a caller has to act on.
 *
 * - `invalid_grant`: the refresh token is spent, expired or revoked. Permanent.
 *   Nothing but a new interactive sign-in produces a usable token, so the
 *   stored material must be cleared.
 * - `rejected`: the issuer refused the request for another reason
 *   (`invalid_client`, a wrong `resource`, and so on). A configuration fault,
 *   not a revocation. The material is kept for a retry after the operator
 *   fixes it, and the state is an error.
 * - `server`: the issuer answered 5xx. Transient, keep the material.
 * - `network`: the issuer could not be reached. Transient, keep the material.
 *   The session is offline rather than gone.
 * - `malformed`: the issuer answered 200 with a body missing the token.
 */
export type LogtoRefreshFailureKind =
  "invalid_grant" | "rejected" | "server" | "network" | "malformed"

export class LogtoRefreshError extends Error {
  readonly kind: LogtoRefreshFailureKind
  readonly status?: number
  /** The OAuth `error` code from the response body, when there was one. */
  readonly oauthError?: string
  readonly oauthErrorDescription?: string

  constructor(
    kind: LogtoRefreshFailureKind,
    message: string,
    detail: {
      status?: number
      oauthError?: string
      oauthErrorDescription?: string
      cause?: unknown
    } = {}
  ) {
    super(message, detail.cause !== undefined ? { cause: detail.cause } : undefined)
    this.name = "LogtoRefreshError"
    this.kind = kind
    if (detail.status !== undefined) this.status = detail.status
    if (detail.oauthError) this.oauthError = detail.oauthError
    if (detail.oauthErrorDescription) this.oauthErrorDescription = detail.oauthErrorDescription
  }

  /** True when no retry can succeed and the stored refresh material is dead. */
  get permanent(): boolean {
    return this.kind === "invalid_grant"
  }

  /** True when the issuer was unreachable or unwell. The material is kept. */
  get transient(): boolean {
    return this.kind === "network" || this.kind === "server"
  }

  /**
   * The reason a permanent failure should be reported as. Logto answers
   * `invalid_grant` for both a lapsed and a revoked refresh token. The
   * description is the only place it says which.
   */
  get reauthReason(): "expired" | "revoked" {
    return /expired|exp\b/i.test(this.oauthErrorDescription ?? "") ? "expired" : "revoked"
  }
}

export function isLogtoRefreshError(error: unknown): error is LogtoRefreshError {
  return error instanceof LogtoRefreshError
}

function mergeScopes(extra: string[] | undefined, logto: boolean): string[] {
  const set = new Set<string>([...BASE_SCOPES, ...(extra ?? [])])
  // A scope only Logto defines is an `invalid_scope` anywhere else.
  if (!logto) set.delete(ORGANIZATIONS_SCOPE)
  return [...set]
}

function grantedScopes(raw: Record<string, unknown>, fallback: string[]): string[] {
  return typeof raw.scope === "string" ? raw.scope.split(/\s+/).filter(Boolean) : fallback
}

/** Interactive authorization-code + PKCE login against Logto. */
export async function loginToLogto(
  config: LogtoClientConfig,
  drivers: LogtoDrivers
): Promise<LogtoSession> {
  try {
    return await runLogin(config, drivers)
  } catch (cause) {
    drivers.abandon?.()
    throw cause
  }
}

async function runLogin(config: LogtoClientConfig, drivers: LogtoDrivers): Promise<LogtoSession> {
  config.signal?.throwIfAborted()
  const fetchImpl = drivers.fetchImpl ?? fetch
  const endpoints = await discoverLogtoEndpoints(config.issuer, fetchImpl, config.signal)
  config.signal?.throwIfAborted()
  const logto = isLogto(config)
  const scopes = mergeScopes(config.scopes, logto)

  const extraTokenParams: Record<string, string> = { resource: config.resource }
  const extraAuthParams: Record<string, string> = { resource: config.resource }
  if (logto) {
    if (config.organizationId) extraTokenParams.organization_id = config.organizationId
    // OIDC requires consent for offline_access; without it Logto drops the
    // scope and Native clients receive no refresh token for organization adoption.
    extraAuthParams.prompt = "consent"
    if (config.directSignIn) extraAuthParams.direct_sign_in = config.directSignIn
  } else {
    if (config.socialProvider) {
      extraAuthParams.provider = config.socialProvider
      extraAuthParams.prompt = "login"
    }
    if (config.enrollPasskeyFor) {
      extraAuthParams.provider = "passkey-setup"
      extraAuthParams.prompt = "login consent"
      extraAuthParams.login_hint = config.enrollPasskeyFor
      extraAuthParams.max_age = "0"
    } else if (config.freshLogin) {
      extraAuthParams.prompt = "login"
      extraAuthParams.max_age = "0"
    }
  }

  const result = await runPkceAuthFlow({
    authorizeUrl: endpoints.authorizationEndpoint,
    tokenUrl: endpoints.tokenEndpoint,
    clientId: config.clientId,
    scopes,
    redirectUri: config.redirectUri,
    openUrl: async (url) => {
      config.signal?.throwIfAborted()
      await drivers.openUrl(url)
    },
    waitForCode: async (params) => {
      config.signal?.throwIfAborted()
      const delivered = await drivers.waitForCode(params)
      config.signal?.throwIfAborted()
      return delivered
    },
    fetchImpl,
    signal: config.signal,
    extraAuthParams,
    extraTokenParams,
  })

  return {
    issuer: endpoints.issuer,
    clientId: config.clientId,
    resource: config.resource,
    organizationId: logto ? config.organizationId : undefined,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    idToken: typeof result.raw.id_token === "string" ? result.raw.id_token : undefined,
    expiresAt: result.expiresAt,
    scopes: grantedScopes(result.raw, scopes),
    ...(logto ? {} : { issuerKind: "oidc" as const }),
  }
}

// ── Device authorization (RFC 8628) ─────────────────────────────────────────

/** The grant type a device-code token request names. */
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"
/** RFC 8628 §3.2: poll every 5 s unless the issuer says otherwise. */
const DEFAULT_DEVICE_POLL_INTERVAL_S = 5
/** RFC 8628 §3.5: a `slow_down` adds 5 s to the interval. */
const DEVICE_SLOW_DOWN_S = 5

/** What the person is shown: where to go and what to type there. */
export interface LogtoDeviceCode {
  userCode: string
  verificationUri: string
  /** The same page with the code filled in, when the issuer offers it. */
  verificationUriComplete?: string
  /** When the code stops working (epoch ms). */
  expiresAt: number
}

export interface LogtoDeviceDrivers {
  /** Show the code; the sign-in then finishes on another device. */
  showCode: (code: LogtoDeviceCode) => void | Promise<void>
  /** Wait between polls (injected so tests need not). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  fetchImpl?: typeof fetch
  now?: () => number
}

export type LogtoDeviceFlowFailure =
  /** The issuer advertises no device authorization endpoint. */
  | "unsupported"
  /** The person declined on the other device. */
  | "denied"
  /** The code expired before anyone approved it. */
  | "expired"
  /** The issuer refused the request (wrong client type, unknown client, …). */
  | "rejected"

export class LogtoDeviceFlowError extends Error {
  constructor(
    readonly kind: LogtoDeviceFlowFailure,
    message: string,
    readonly oauthError?: string
  ) {
    super(message)
    this.name = "LogtoDeviceFlowError"
  }
}

function defaultDeviceSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function readForm(res: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = (await res.json()) as unknown
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Whether an access token is a JWT issued for `resource` (its `aud`). */
function isResourceJwt(token: string, resource: string): boolean {
  const payload = token.split(".")[1]
  if (!payload) return false
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
    const claims = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))
    ) as { aud?: unknown }
    return Array.isArray(claims.aud) ? claims.aud.includes(resource) : claims.aud === resource
  } catch {
    return false
  }
}

/**
 * Sign in on a machine with no browser (RFC 8628): the person opens the
 * verification page on any other device and types the code shown here, while
 * this polls the token endpoint. `redirectUri` is unused.
 *
 * The resource and, for Logto, the organization are asked for the way the
 * redirect flow asks: the device request names the resource, and when the
 * first access token is not a JWT for it (or an organization token is
 * wanted) one refresh with the resource and `organization_id` mints it, as
 * Logto's device-flow guide describes.
 */
export async function loginToLogtoWithDeviceCode(
  config: LogtoClientConfig,
  drivers: LogtoDeviceDrivers
): Promise<LogtoSession> {
  config.signal?.throwIfAborted()
  const fetchImpl = drivers.fetchImpl ?? fetch
  const now = drivers.now ?? Date.now
  const sleep = drivers.sleep ?? defaultDeviceSleep
  const endpoints = await discoverLogtoEndpoints(config.issuer, fetchImpl, config.signal)
  if (!endpoints.deviceAuthorizationEndpoint) {
    throw new LogtoDeviceFlowError(
      "unsupported",
      "this issuer offers no device sign-in (Logto 1.38 or later, with an " +
        '"Input-limited app / CLI" application)'
    )
  }
  const logto = isLogto(config)
  const scopes = mergeScopes(config.scopes, logto)
  const form = (fields: Record<string, string>) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(fields).toString(),
    ...(config.signal ? { signal: config.signal } : {}),
  })

  const authorization = await fetchImpl(
    endpoints.deviceAuthorizationEndpoint,
    form({ client_id: config.clientId, scope: scopes.join(" "), resource: config.resource })
  )
  const granted = await readForm(authorization)
  if (!authorization.ok) {
    const error = typeof granted.error === "string" ? granted.error : undefined
    const description =
      typeof granted.error_description === "string" ? `: ${granted.error_description}` : ""
    throw new LogtoDeviceFlowError(
      "rejected",
      `device sign-in was refused (${authorization.status}${error ? ` ${error}` : ""})${description}`,
      error
    )
  }
  const deviceCode = granted.device_code
  const userCode = granted.user_code
  const verificationUri = granted.verification_uri ?? granted.verification_url
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    typeof verificationUri !== "string"
  ) {
    throw new LogtoDeviceFlowError(
      "rejected",
      "the device authorization response lacks device_code, user_code or verification_uri"
    )
  }
  const expiresIn = typeof granted.expires_in === "number" ? granted.expires_in : 600
  const expiresAt = now() + expiresIn * 1000
  let interval =
    typeof granted.interval === "number" && granted.interval > 0
      ? granted.interval
      : DEFAULT_DEVICE_POLL_INTERVAL_S
  await drivers.showCode({
    userCode,
    verificationUri,
    ...(typeof granted.verification_uri_complete === "string"
      ? { verificationUriComplete: granted.verification_uri_complete }
      : {}),
    expiresAt,
  })

  for (;;) {
    if (now() >= expiresAt) {
      throw new LogtoDeviceFlowError("expired", "the sign-in code expired before it was approved")
    }
    await sleep(interval * 1000, config.signal)
    config.signal?.throwIfAborted()
    const res = await fetchImpl(
      endpoints.tokenEndpoint,
      form({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        device_code: deviceCode,
        client_id: config.clientId,
      })
    )
    const body = await readForm(res)
    if (res.ok && typeof body.access_token === "string") {
      let session: LogtoSession = {
        issuer: endpoints.issuer,
        clientId: config.clientId,
        resource: config.resource,
        organizationId: logto ? config.organizationId : undefined,
        accessToken: body.access_token,
        refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
        idToken: typeof body.id_token === "string" ? body.id_token : undefined,
        expiresAt: typeof body.expires_in === "number" ? now() + body.expires_in * 1000 : undefined,
        scopes: grantedScopes(body, scopes),
        ...(logto ? {} : { issuerKind: "oidc" as const }),
      }
      const needsResourceToken =
        (logto && Boolean(config.organizationId)) ||
        !isResourceJwt(session.accessToken, config.resource)
      if (needsResourceToken && session.refreshToken) {
        const refreshed = await refreshLogtoToken(config, session.refreshToken, fetchImpl)
        session = {
          ...refreshed,
          idToken: refreshed.idToken ?? session.idToken,
          scopes: refreshed.scopes.length ? refreshed.scopes : session.scopes,
        }
      }
      return session
    }
    const error = typeof body.error === "string" ? body.error : undefined
    if (error === "authorization_pending") continue
    if (error === "slow_down") {
      interval += DEVICE_SLOW_DOWN_S
      continue
    }
    if (error === "access_denied") {
      throw new LogtoDeviceFlowError(
        "denied",
        "the sign-in was declined on the other device",
        error
      )
    }
    if (error === "expired_token") {
      throw new LogtoDeviceFlowError(
        "expired",
        "the sign-in code expired before it was approved",
        error
      )
    }
    const description =
      typeof body.error_description === "string" ? `: ${body.error_description}` : ""
    throw new LogtoDeviceFlowError(
      "rejected",
      `device sign-in failed (${res.status}${error ? ` ${error}` : ""})${description}`,
      error
    )
  }
}

/**
 * Exchange a refresh token for a fresh access token. The response often omits
 * a new `refresh_token`; in that case the supplied one is preserved.
 *
 * Every failure is a {@link LogtoRefreshError} whose `kind` says whether the
 * stored material is dead (`invalid_grant`) or merely unusable right now. An
 * untyped throw here used to make "the network is down" and "your login was
 * revoked" the same event, and the caller had to guess which one it was.
 */
export async function refreshLogtoToken(
  config: LogtoClientConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<LogtoSession> {
  let endpoints: LogtoEndpoints
  try {
    endpoints = await discoverLogtoEndpoints(config.issuer, fetchImpl)
  } catch (error) {
    throw classifyTransportFailure(error, "Logto OIDC discovery failed")
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
    resource: config.resource,
  })
  if (config.organizationId && isLogto(config)) body.set("organization_id", config.organizationId)

  let res: Response
  try {
    res = await fetchImpl(endpoints.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    })
  } catch (error) {
    throw classifyTransportFailure(error, "Logto token refresh failed")
  }
  if (!res.ok) {
    throw await classifyRefreshRejection(res)
  }
  let json: Record<string, unknown>
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch (error) {
    throw new LogtoRefreshError("malformed", "Logto refresh response is not JSON", {
      status: res.status,
      cause: error,
    })
  }
  const accessToken = json.access_token
  if (typeof accessToken !== "string") {
    throw new LogtoRefreshError("malformed", "Logto refresh response missing access_token", {
      status: res.status,
    })
  }
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : undefined

  return {
    issuer: endpoints.issuer,
    clientId: config.clientId,
    resource: config.resource,
    organizationId: isLogto(config) ? config.organizationId : undefined,
    accessToken,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : refreshToken,
    idToken: typeof json.id_token === "string" ? json.id_token : undefined,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
    scopes: grantedScopes(json, []),
    ...(isLogto(config) ? {} : { issuerKind: "oidc" as const }),
  }
}

/** A thrown `fetch` is the network. Anything else on the way is the server. */
function classifyTransportFailure(error: unknown, prefix: string): LogtoRefreshError {
  const message = error instanceof Error ? error.message : String(error)
  // `discoverLogtoEndpoints` turns a non-2xx discovery answer into an Error
  // that names the status. That is the issuer misbehaving, not the network.
  const kind: LogtoRefreshFailureKind = /discovery failed: \d{3}/.test(message)
    ? "server"
    : "network"
  return new LogtoRefreshError(kind, `${prefix}: ${message}`, { cause: error })
}

async function classifyRefreshRejection(res: Response): Promise<LogtoRefreshError> {
  let oauthError: string | undefined
  let oauthErrorDescription: string | undefined
  try {
    const parsed = (await res.json()) as Record<string, unknown>
    if (typeof parsed.error === "string") oauthError = parsed.error
    if (typeof parsed.error_description === "string") {
      oauthErrorDescription = parsed.error_description
    }
  } catch {
    // A non-JSON error body is still an error. The status carries the class.
  }
  const detail = { status: res.status, oauthError, oauthErrorDescription }
  const summary = `Logto token refresh failed: ${res.status} ${res.statusText}${
    oauthError ? ` (${oauthError})` : ""
  }`
  if (res.status >= 500) return new LogtoRefreshError("server", summary, detail)
  if (oauthError === "invalid_grant") return new LogtoRefreshError("invalid_grant", summary, detail)
  return new LogtoRefreshError("rejected", summary, detail)
}

export type LogtoRevocationOutcome =
  /** The issuer accepted the revocation (RFC 7009 answers 200 even for a token it never issued). */
  | { status: "revoked" }
  /** The issuer advertises no revocation endpoint, so there is nothing to call. */
  | { status: "unsupported" }
  /**
   * The issuer cannot revoke this kind of token (RFC 7009
   * `unsupported_token_type`): a self-contained JWT access token, which simply
   * expires. Not a failure; the refresh token is what ends the session.
   */
  | { status: "self-expiring" }
  /** The call did not go through. The token may still be live at the issuer. */
  | { status: "failed"; reason: string }

/**
 * Revoke a token at the issuer (RFC 7009).
 *
 * Never throws: a sign-out has to finish clearing local material whether or
 * not the issuer could be reached, and the outcome is reported so the caller
 * can say "signed out here, but the issuer may still hold a session".
 */
export async function revokeLogtoToken(
  config: Pick<LogtoClientConfig, "issuer" | "clientId">,
  token: string,
  tokenTypeHint: "refresh_token" | "access_token",
  fetchImpl: typeof fetch = fetch
): Promise<LogtoRevocationOutcome> {
  let endpoints: LogtoEndpoints
  try {
    endpoints = await discoverLogtoEndpoints(config.issuer, fetchImpl)
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) }
  }
  if (!endpoints.revocationEndpoint) return { status: "unsupported" }

  const body = new URLSearchParams({
    token,
    token_type_hint: tokenTypeHint,
    client_id: config.clientId,
  })
  try {
    const res = await fetchImpl(endpoints.revocationEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    })
    if (!res.ok) {
      const error = (await res
        .clone()
        .json()
        .catch(() => null)) as { error?: unknown } | null
      if (res.status === 400 && error?.error === "unsupported_token_type") {
        return { status: "self-expiring" }
      }
      return {
        status: "failed",
        reason: `Logto revocation failed: ${res.status} ${res.statusText}`,
      }
    }
    return { status: "revoked" }
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The RP-initiated logout URL for a session, or `null` when the issuer has no
 * `end_session_endpoint`. Opening it in a browser ends the issuer's own login
 * cookie, which token revocation alone does not. The next authorize call
 * would otherwise sign the same person straight back in without asking.
 */
export function buildLogtoEndSessionUrl(
  endpoints: Pick<LogtoEndpoints, "endSessionEndpoint">,
  input: { idToken?: string; clientId: string; postLogoutRedirectUri?: string }
): string | null {
  if (!endpoints.endSessionEndpoint) return null
  const url = new URL(endpoints.endSessionEndpoint)
  url.searchParams.set("client_id", input.clientId)
  if (input.idToken) url.searchParams.set("id_token_hint", input.idToken)
  if (input.postLogoutRedirectUri) {
    url.searchParams.set("post_logout_redirect_uri", input.postLogoutRedirectUri)
  }
  return url.toString()
}
