import { CacheFirst, type StrategyHandler } from "serwist"

/**
 * Cache-first for files a page runs as scripts.
 *
 * Chromium can abort a cached script although every byte of it arrived.
 * Inside a fetch event `caches.match()`, which Serwist's `CacheFirst` uses,
 * answers with a body the worker streams to the page. When the entry also
 * carries V8's code cache, the page waits for that after the body has ended,
 * and reads the stream's callback pipe closing meanwhile as a failure. A
 * garbage collection in the worker closes that pipe, so the script fails with
 * `net::ERR_ABORTED` and the app shows its chunk-load error page.
 *
 * `Cache.matchAll()` returns the same entry backed by a blob, which has no
 * such pipe and keeps the code cache.
 *
 * Chromium 161 fixed this: `OnBodyReadingComplete` in
 * `service_worker_subresource_loader.cc` drops `stream_waiter_`. Use plain
 * `CacheFirst` again once no supported Chromium is older than that.
 */
export class ScriptCacheFirst extends CacheFirst {
  override async _handle(request: Request, handler: StrategyHandler): Promise<Response> {
    const { cacheName, matchOptions } = this
    const cacheKey = await handler.getCacheKey(request, "read")
    const cache = await caches.open(cacheName)
    let cachedResponse: Response | undefined = (await cache.matchAll(cacheKey, matchOptions))[0]
    for (const callback of handler.iterateCallbacks("cachedResponseWillBeUsed")) {
      cachedResponse =
        (await callback({
          cacheName,
          matchOptions,
          cachedResponse,
          request: cacheKey,
          event: handler.event,
        })) || undefined
    }
    return cachedResponse ?? super._handle(request, handler)
  }
}
