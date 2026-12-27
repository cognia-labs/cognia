/**
 * Send one HTTP step request with its stored key.
 *
 * The key is added after the egress guard has checked the rest of the request,
 * and only for the site it is bound to. Redirects are followed here rather than
 * by the client: a native client forwards a custom header to whichever host the
 * server names.
 */

import { proxyFetch } from "@/lib/network/proxy-fetch"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"

import { httpOrigin, type HttpCredential } from "@/lib/credentials/http-credential"
import {
  HTTP_CREDENTIAL_SLOT,
  httpAuthHeader,
  httpSecretForms,
  isAuthHeaderName,
  isHttpAuthType,
  maskSecrets,
  type HttpStepAuth,
} from "./http-auth"
import { requireStepKey } from "./step-key"

const MAX_REDIRECTS = 5

type RequestOptions = Omit<NonNullable<Parameters<typeof proxyFetch>[1]>, "headers" | "method"> & {
  method: string
  headers: Record<string, string>
}

/** The key for a request to `url`. Fails before anything is sent. */
export async function requireHttpCredential(
  auth: HttpStepAuth,
  ctx: Parameters<typeof requireStepKey>[0],
  url: string
): Promise<HttpCredential> {
  if (!isHttpAuthType(auth.type)) {
    throw nonRetryable("io.http: unknown authentication type")
  }
  if (auth.type === "header" || auth.header) {
    if (!auth.header || !isAuthHeaderName(auth.header.trim())) {
      throw nonRetryable("io.http: the authentication header has no valid name")
    }
  }
  const value = await requireStepKey(ctx, HTTP_CREDENTIAL_SLOT, url)
  return { value, origin: new URL(url).origin }
}

/** Fetch rules for the request after a redirect. */
function redirected(status: number, options: RequestOptions): RequestOptions {
  const { method } = options
  const keepsMethod =
    status === 307 || status === 308 || method === "GET" || (status !== 303 && method !== "POST")
  if (keepsMethod) return options
  const headers = Object.fromEntries(
    Object.entries(options.headers).filter(([name]) => name.toLowerCase() !== "content-type")
  )
  return { ...options, method: "GET", headers, body: undefined }
}

/** Some clients quote the header they refuse, and the error is stored with the run. */
async function sendMasked(
  target: string,
  request: RequestOptions,
  secrets: readonly string[]
): Promise<Response> {
  try {
    return await proxyFetch(target, request)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const masked = maskSecrets(message, secrets)
    throw masked === message ? error : nonRetryable(`io.http: ${masked}`)
  }
}

export async function fetchWithHttpCredential(
  url: string,
  options: RequestOptions,
  auth: HttpStepAuth,
  credential: HttpCredential
): Promise<Response> {
  const header = httpAuthHeader(auth, credential.value)
  const secrets = httpSecretForms(auth, credential.value)
  const follow = options.redirect !== "manual"
  let target = url
  let request: RequestOptions = {
    ...options,
    redirect: "manual",
    headers: {
      ...Object.fromEntries(
        Object.entries(options.headers).filter(
          ([name]) => name.toLowerCase() !== header.name.toLowerCase()
        )
      ),
      [header.name]: header.value,
    },
  }
  for (let hop = 0; ; hop += 1) {
    const response = await sendMasked(target, request, secrets)
    // A browser hides where a redirect leads, so it cannot be followed there.
    if (response.type === "opaqueredirect") {
      throw nonRetryable("io.http: the server redirects, and a browser cannot follow with a key")
    }
    const location = response.headers.get("location")
    if (!follow || !location || ![301, 302, 303, 307, 308].includes(response.status)) {
      return response
    }
    const next = new URL(location, target).href
    if (httpOrigin(next) !== credential.origin) {
      throw nonRetryable(
        `io.http: the server redirects to another site. The key was only sent to ${credential.origin}`
      )
    }
    if (hop >= MAX_REDIRECTS) throw nonRetryable("io.http: too many redirects")
    request = redirected(response.status, request)
    target = next
  }
}
