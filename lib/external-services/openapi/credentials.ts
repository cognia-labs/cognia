/**
 * Sign-in for imported APIs: where the secrets live and how one is added to a
 * request.
 *
 * The secrets of an import are one entry in the store MCP credentials use (the
 * OS keyring, or the account's device-wrapped vault in a browser), keyed by the
 * import. Nothing of them reaches a database row; a row only says whether the
 * connection still needs them.
 */

import { createMcpCredentialStore } from "@/lib/mcp/credentials"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import {
  isCallable,
  usableSecurity,
  type CompiledOpenApiOperation,
  type CompiledOpenApiProvider,
  type CompiledOpenApiSecurityScheme,
} from "./compiler"
import type { OpenApiRequest } from "./runtime"

/** The secret of one security scheme. `username` belongs to HTTP basic. */
export interface OpenApiCredential {
  secret: string
  username?: string
}

/** A sign-in that was not accepted, for a page that says why in the person's language. */
export class OpenApiCredentialError extends Error {
  constructor(
    readonly code: "not-stored" | "colon-in-user-name",
    message: string
  ) {
    super(message)
    this.name = "OpenApiCredentialError"
  }
}

/** By security scheme id. */
export type OpenApiCredentials = Record<string, OpenApiCredential>

/** What a person changed about a sign-in, by scheme; `null` removes the stored secret. */
export type OpenApiCredentialChanges = Readonly<Record<string, OpenApiCredential | null>>

export interface OpenApiCredentialStore {
  load(importId: string): Promise<OpenApiCredentials>
  save(importId: string, credentials: OpenApiCredentials): Promise<void>
  delete(importId: string): Promise<void>
}

const keyFor = (importId: string) => `openapi/${importId}`

function parseCredentials(value: string): OpenApiCredentials {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, OpenApiCredential] =>
        typeof (entry[1] as OpenApiCredential | null)?.secret === "string"
    )
  )
}

/** The credential store of imported APIs, over the host's secret store. */
export function createOpenApiCredentialStore(
  open: () => KeyringStore = createMcpCredentialStore
): OpenApiCredentialStore {
  const remove = (importId: string) => open().delete(keyFor(importId))
  return {
    async load(importId) {
      const value = await open().load(keyFor(importId))
      return value ? parseCredentials(value) : {}
    },
    async save(importId, credentials) {
      if (Object.keys(credentials).length === 0) return remove(importId)
      const value = JSON.stringify(credentials)
      await open().save(keyFor(importId), value)
      // A second store reads past any in-memory copy: a locked keyring must
      // not look connected until the next start.
      if ((await open().load(keyFor(importId))) !== value) {
        throw new OpenApiCredentialError("not-stored", "The sign-in could not be stored")
      }
    },
    delete: remove,
  }
}

/** Trim what people paste, and drop entries that were left empty. */
export function cleanOpenApiCredentials(
  schemes: readonly CompiledOpenApiSecurityScheme[],
  credentials: OpenApiCredentials
): OpenApiCredentials {
  return Object.fromEntries(
    schemes.flatMap((scheme): [string, OpenApiCredential][] => {
      const given = credentials[scheme.id]
      if (!scheme.supported || !given) return []
      if (scheme.scheme === "basic") {
        const username = given.username?.trim() ?? ""
        // RFC 7617: a colon would end the user name early.
        if (username.includes(":")) {
          throw new OpenApiCredentialError(
            "colon-in-user-name",
            "The user name cannot contain a colon"
          )
        }
        return username || given.secret ? [[scheme.id, { username, secret: given.secret }]] : []
      }
      const secret = given.secret.trim()
      return secret ? [[scheme.id, { secret }]] : []
    })
  )
}

/** The stored sign-in with the changes applied. A change without a secret keeps the stored one. */
export function mergeOpenApiCredentials(
  stored: OpenApiCredentials,
  changes: OpenApiCredentialChanges
): OpenApiCredentials {
  const next = { ...stored }
  for (const [id, change] of Object.entries(changes)) {
    if (change === null) delete next[id]
    else next[id] = { ...change, secret: change.secret || (stored[id]?.secret ?? "") }
  }
  return next
}

/** The first sign-in alternative the stored secrets can meet; `[]` needs none. */
export function selectOpenApiSignIn(
  provider: Pick<CompiledOpenApiProvider, "securitySchemes">,
  operation: Pick<CompiledOpenApiOperation, "security">,
  credentials: OpenApiCredentials
): string[] | null {
  const met = usableSecurity(provider, operation).filter((ids) =>
    ids.every((id) => Object.hasOwn(credentials, id))
  )
  // A document may list "no sign-in" beside a scheme. With a secret at hand,
  // the signed-in alternative is the one the person set up.
  return met.find((ids) => ids.length > 0) ?? met[0] ?? null
}

/** The schemes an import can use, in the document's order. */
export function requiredOpenApiSchemes(
  provider: Pick<CompiledOpenApiProvider, "securitySchemes" | "operations">
): CompiledOpenApiSecurityScheme[] {
  const used = new Set(
    provider.operations
      .filter(isCallable)
      .flatMap((operation) => usableSecurity(provider, operation).flat())
  )
  return provider.securitySchemes.filter((scheme) => used.has(scheme.id))
}

/** Whether any callable operation can be reached with these secrets. */
export function isOpenApiSignedIn(
  provider: Pick<CompiledOpenApiProvider, "securitySchemes" | "operations">,
  credentials: OpenApiCredentials
): boolean {
  const callable = provider.operations.filter(isCallable)
  return (
    callable.length === 0 ||
    callable.some((operation) => selectOpenApiSignIn(provider, operation, credentials) !== null)
  )
}

function base64Utf8(value: string): string {
  return btoa(
    Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join("")
  )
}

/**
 * The request with the chosen schemes' secrets added, and every value an
 * answer could repeat, for the echo mask.
 */
export function signOpenApiRequest(
  request: OpenApiRequest,
  provider: Pick<CompiledOpenApiProvider, "securitySchemes">,
  schemeIds: readonly string[],
  credentials: OpenApiCredentials
): { request: OpenApiRequest; secrets: string[] } {
  const headers = { ...request.init.headers }
  const url = new URL(request.url)
  const query: string[] = []
  const cookies: string[] = []
  const secrets: string[] = []
  for (const id of schemeIds) {
    const scheme = provider.securitySchemes.find((entry) => entry.id === id)
    const credential = credentials[id]
    if (!scheme?.supported || !credential) throw new Error(`OpenAPI sign-in "${id}" is missing`)
    secrets.push(credential.secret)
    if (scheme.type === "http") {
      const value =
        scheme.scheme === "basic"
          ? `Basic ${base64Utf8(`${credential.username ?? ""}:${credential.secret}`)}`
          : `Bearer ${credential.secret}`
      headers.authorization = value
      secrets.push(value, value.slice(value.indexOf(" ") + 1))
      continue
    }
    const name = scheme.name as string
    if (scheme.location === "header") headers[name.toLowerCase()] = credential.secret
    else if (scheme.location === "query") {
      query.push(`${encodeURIComponent(name)}=${encodeURIComponent(credential.secret)}`)
    } else cookies.push(`${name}=${credential.secret}`)
  }
  if (query.length > 0) {
    url.search = [url.search.replace(/^\?/, ""), ...query].filter(Boolean).join("&")
  }
  if (cookies.length > 0) {
    headers.cookie = [headers.cookie, ...cookies].filter(Boolean).join("; ")
  }
  return {
    request: { url: url.href, init: { ...request.init, headers } },
    secrets: secrets.filter(Boolean),
  }
}
