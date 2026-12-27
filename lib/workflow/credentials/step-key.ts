/**
 * How a step gets the key bound to one of its `credentialRefs` slots, and how
 * it keeps the key on its site once a client library sends the request.
 */

import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

import { httpOrigin } from "@/lib/credentials/http-credential"
import { platformStreamingFetch } from "@/lib/network/platform-streaming-fetch"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"

/** The slot of an AI step. */
export const AI_KEY_SLOT = "apiKey"

/** The key in `slot`, for a request to `url`. Fails before anything is sent. */
export async function requireStepKey(
  ctx: Pick<StepExecutionContext, "credentialRefs" | "resolveSecret">,
  slot: string,
  url: string | undefined
): Promise<string> {
  const ref = ctx.credentialRefs?.[slot]
  if (ref && !url) {
    throw nonRetryable(
      "The address this step calls is not known, so its saved key is not sent. Enter the base URL, or choose another provider."
    )
  }
  const key = ref && url ? await ctx.resolveSecret(ref, url) : undefined
  if (!key) {
    throw nonRetryable(
      `This step has no key (${slot}) on the machine that runs the workflow. Enter it in the step.`
    )
  }
  return key
}

/**
 * A `fetch` for a client that holds a key for the site of `url`. It refuses any
 * other site, and every redirect: a native client forwards a header such as
 * `x-api-key` to whichever host the server names.
 */
export function siteBoundFetch(
  url: string,
  send: typeof globalThis.fetch = platformStreamingFetch
): typeof globalThis.fetch {
  const origin = httpOrigin(url)
  return async (input, init) => {
    const target = input instanceof Request ? input.url : String(input)
    if (!origin || httpOrigin(target) !== origin) {
      throw nonRetryable(`The key of this step may only be sent to ${origin ?? "its own site"}.`)
    }
    const response = await send(input, { ...init, redirect: "manual" })
    if (response.type === "opaqueredirect" || [301, 302, 303, 307, 308].includes(response.status)) {
      throw nonRetryable(
        `The server redirects. The key of this step was only sent to ${origin}. Enter the final address in the step.`
      )
    }
    return response
  }
}
