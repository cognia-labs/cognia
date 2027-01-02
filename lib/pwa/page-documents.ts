import { NetworkFirst, type SerwistPlugin, type StrategyHandler } from "serwist"

export class PageNetworkFirst extends NetworkFirst {
  override async _handle(request: Request, handler: StrategyHandler): Promise<Response> {
    const response = await super._handle(request, handler)
    // Firefox can resolve an offline navigation preload with Response.error().
    // NetworkFirst only consults the cache when the fetch rejects or returns nothing.
    if (response.type === "error") return (await handler.cacheMatch(request)) ?? response
    return response
  }
}

/**
 * The HTML of the app's own pages, which the service worker keeps apart from
 * everything else.
 *
 * Serwist's default rules put it into one cache with every other file, 32 in
 * all and for one day. Setting up an account loads more files than that, so a
 * page was gone before it could be opened offline, and the next day it had
 * expired while the scripts it needs were still there.
 */

/** True for a page of the app itself. Its API may answer a navigation too. */
export function isPageDocument({
  request,
  sameOrigin,
  url,
}: {
  request: Pick<Request, "destination">
  sameOrigin: boolean
  url: URL
}): boolean {
  return sameOrigin && request.destination === "document" && !url.pathname.startsWith("/api/")
}

/**
 * True for a file of the bundled model catalog. A first run fetches a few
 * hundred of them in a row and saves the result in the database, so a copy here
 * is never read and only pushes other files out.
 */
export function isModelCatalogShard({
  sameOrigin,
  url,
}: {
  sameOrigin: boolean
  url: URL
}): boolean {
  return sameOrigin && url.pathname.startsWith("/catalog/models-dev/providers/")
}

export const pageDocumentPlugin: SerwistPlugin = {
  /**
   * One copy per route. The static export answers every query with the same
   * file, so `/workflows/run?id=a` is also right for `?id=b`, and what a query
   * carries does not end up in Cache Storage.
   */
  cacheKeyWillBeUsed: async ({ request }) => {
    const { origin, pathname } = new URL(request.url)
    return origin + pathname
  },
  /**
   * Pages only. Serwist also stores redirects, and one kept under a route
   * without its query would send every later visit to the first one's target.
   */
  cacheWillUpdate: async ({ response }) => (response.status === 200 ? response : null),
}
