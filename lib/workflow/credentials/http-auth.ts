/**
 * How an `io.http` step authenticates.
 *
 * The step stores the scheme (`params.auth`) and a reference
 * (`credentialRefs[HTTP_CREDENTIAL_SLOT]`). The key itself stays in the secret
 * store of the machine that runs the workflow, together with the one site it
 * may be sent to (see `lib/credentials/http-credential-store.ts`).
 */

export const HTTP_AUTH_TYPES = ["bearer", "basic", "header"] as const
export type HttpAuthType = (typeof HTTP_AUTH_TYPES)[number]

export function isHttpAuthType(type: unknown): type is HttpAuthType {
  return HTTP_AUTH_TYPES.includes(type as HttpAuthType)
}

export interface HttpStepAuth {
  type: HttpAuthType
  /** Header that carries the key: required for `header`, else `Authorization`. */
  header?: string
}

/** `credentialRefs` slot of an HTTP step. */
export const HTTP_CREDENTIAL_SLOT = "auth"

/**
 * `WorkflowCredentialRef.kind` of the key of a step. A username with a
 * password is stored in another form than a plain key, so a step can only
 * reuse one of its own kind.
 */
export function httpCredentialKind(type: HttpAuthType): string {
  return type === "basic" ? "http-basic" : "http"
}

/** Headers the HTTP client or a proxy owns. */
const RESERVED_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "proxy-authorization",
  "transfer-encoding",
])

export function isAuthHeaderName(name: string): boolean {
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && !RESERVED_HEADERS.has(name.toLowerCase())
}

function base64(text: string): string {
  let binary = ""
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function httpAuthHeader(auth: HttpStepAuth, key: string): { name: string; value: string } {
  const name = auth.header?.trim() || "Authorization"
  if (auth.type === "bearer") return { name, value: `Bearer ${key}` }
  return { name, value: auth.type === "basic" ? `Basic ${base64(key)}` : key }
}

/** The key and every form of it a server could echo back. */
export function httpSecretForms(auth: HttpStepAuth, key: string): string[] {
  const { value } = httpAuthHeader(auth, key)
  const password = auth.type === "basic" ? key.slice(key.indexOf(":") + 1) : ""
  return [value, value.replace(/^(?:Bearer|Basic) /, ""), key, password]
    .filter((form, index, forms) => form.length > 3 && forms.indexOf(form) === index)
    .sort((a, b) => b.length - a.length)
}

/** `value` with every secret replaced, so an echoed key never reaches the run record. */
export function maskSecrets<T>(value: T, secrets: readonly string[]): T {
  const mask = (inner: unknown): unknown => {
    if (typeof inner === "string") {
      return secrets.reduce((text, secret) => text.replaceAll(secret, "***"), inner)
    }
    if (Array.isArray(inner)) return inner.map(mask)
    if (inner && typeof inner === "object") {
      return Object.fromEntries(
        Object.entries(inner).map(([key, item]) => [mask(key) as string, mask(item)])
      )
    }
    return inner
  }
  return mask(value) as T
}
