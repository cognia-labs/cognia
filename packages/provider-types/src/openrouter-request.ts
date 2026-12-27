/**
 * What the OpenRouter settings add to a request: which of OpenRouter's
 * providers may answer it, and the app it is counted for. Both are for
 * OpenRouter alone, so neither is sent to any other address.
 *
 * @see https://openrouter.ai/docs/guides/routing/provider-selection
 * @see https://openrouter.ai/docs/app-attribution
 */

import type { OpenRouterProviderSettings } from "./provider"

const OPENROUTER_ORIGIN = "https://openrouter.ai"

function isOpenRouter(address: string | undefined): boolean {
  try {
    return new URL(address ?? "").origin === OPENROUTER_ORIGIN
  } catch {
    return false
  }
}

/** Whether a header can carry the text. Any other character fails the whole request. */
export function isHeaderText(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text)
}

/** The headers that name the user's app, for a request to `baseURL`. */
export function openRouterHeaders(
  settings: OpenRouterProviderSettings | undefined,
  baseURL: string | undefined
): Record<string, string> {
  if (!isOpenRouter(baseURL)) return {}
  const named = { "HTTP-Referer": settings?.siteUrl, "X-Title": settings?.siteName }
  return Object.fromEntries(
    Object.entries(named).flatMap(([name, value]) => {
      const text = value?.trim()
      return text && isHeaderText(text) ? [[name, text]] : []
    })
  )
}

/** Request fields that only OpenRouter knows. */
export interface OpenRouterBody {
  provider: { order?: string[]; allow_fallbacks: boolean }
}

/**
 * The provider order of the settings. It travels as `providerOptions.openrouter`
 * and joins the request in {@link withOpenRouterBody}.
 */
export function openRouterBody(
  settings: OpenRouterProviderSettings | undefined
): OpenRouterBody | undefined {
  const { enabled, order = [], allowFallbacks = true } = settings?.providerOrdering ?? {}
  if (!enabled || (order.length === 0 && allowFallbacks)) return undefined
  return { provider: { ...(order.length > 0 ? { order } : {}), allow_fallbacks: allowFallbacks } }
}

/**
 * A fetch that adds `fields` to every JSON request for OpenRouter. The AI SDK's
 * OpenAI client leaves out options it does not know, so they join on the way.
 */
export function withOpenRouterBody(
  fields: Record<string, unknown> | undefined,
  fetchImpl: typeof fetch = globalThis.fetch
): typeof fetch {
  if (!fields) return fetchImpl
  return (input, init) => {
    const address = input instanceof Request ? input.url : String(input)
    return typeof init?.body === "string" && isOpenRouter(address)
      ? fetchImpl(input, {
          ...init,
          body: JSON.stringify({ ...JSON.parse(init.body), ...fields }),
        })
      : fetchImpl(input, init)
  }
}
