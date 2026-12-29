import { CacheExpiration } from "serwist"

/**
 * What the service worker does with requests to other origins.
 *
 * Serwist's default rules keep a copy of every such answer for an hour, even
 * one sent with `Cache-Control: no-store`, and return it as a success when the
 * network fails. Most of these requests are API calls: a workflow step then
 * reported old data as fresh, and the answers sat in Cache Storage outside the
 * encrypted database. The app bundles its own scripts, styles and fonts, so
 * images are the only thing from another origin worth showing offline.
 */

/** Where Serwist's default rule kept those answers. */
const DEFAULT_CROSS_ORIGIN_CACHE = "cross-origin"

/** True for a request the worker must hand to the network and never store. */
export function isUncachedCrossOriginRequest({
  request,
  sameOrigin,
}: {
  request: Pick<Request, "destination">
  sameOrigin: boolean
}): boolean {
  return !sameOrigin && request.destination !== "image"
}

/**
 * Delete the answers an earlier worker stored on this device, and the list of
 * their URLs that Serwist keeps in IndexedDB to expire them.
 */
export async function deleteStoredCrossOriginAnswers(): Promise<void> {
  await Promise.all([
    caches.delete(DEFAULT_CROSS_ORIGIN_CACHE),
    // The limit is required by the constructor; `delete` ignores it.
    new CacheExpiration(DEFAULT_CROSS_ORIGIN_CACHE, { maxEntries: 1 }).delete(),
  ])
}
