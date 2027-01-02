/// <reference lib="webworker" />
/**
 * Serwist service worker (Wave 4 / ADR-0026).
 *
 * Compiled by `@serwist/next` at build time. The `swSrc` config in
 * `next.config.ts` points here; `swDest` is `public/sw.js`. Disabled for
 * Capacitor mobile builds (the iOS WKWebView's `capacitor://localhost`
 * scheme rejects SW registration). The shared export emits it for the web
 * PWA only; Tauri loads packaged assets and must not register this worker.
 *
 * Runtime caching strategy:
 * Precache: the offline shell only (`offline.html`, its image, the manifest
 * icons; scripts/build/sw-precache-policy.mjs). Everything else is cached on
 * use, so installing the PWA does not download the whole app.
 *
 *   - **CacheFirst** for content-addressed build output (`/_next/static/`):
 *     a chunk's URL changes with its bytes, so a cached copy is never stale.
 *     This is what keeps a visited route working offline, and it is sized for
 *     the few hundred chunks the app shell loads (Serwist's default keeps 64).
 *   - **NetworkFirst** for `/api/_rpc/sync_pull` — the sync orchestrator
 *     is the canonical source; the SW only serves cached responses if the
 *     network times out (4s) so users see SOMETHING instead of a blank
 *     screen when the desktop server is unreachable.
 *   - **NetworkFirst** for the app's own pages, in a cache of their own with
 *     one copy per route (`lib/pwa/page-documents.ts`).
 *   - **CacheFirst** for content-addressed built-in plugin files (the URL
 *     carries the SHA-256), **NetworkFirst** for the rest of
 *     `/_cognia/builtin-plugins/`, whose URLs survive a release.
 *   - **StaleWhileRevalidate** for images so avatars / OCR previews load
 *     instantly on repeat visits.
 *   - **NetworkOnly** for every other request to another origin
 *     (`lib/pwa/cross-origin-requests.ts`), and for the model catalog, which
 *     the database keeps.
 *   - **defaultCache** handles the remaining static assets (unhashed
 *     JS/CSS, fonts and RSC payloads) with Serwist's runtime rules.
 *
 * Skip rules:
 *   - `companion://*` schemes (Tauri IPC) — never cache.
 *   - Cross-origin requests other than images.
 *   - `Range`-header requests (Monaco worker chunks).
 */

import {
  deleteStoredCrossOriginAnswers,
  isUncachedCrossOriginRequest,
} from "../lib/pwa/cross-origin-requests"
import {
  isModelCatalogShard,
  isPageDocument,
  pageDocumentPlugin,
  PageNetworkFirst,
} from "../lib/pwa/page-documents"
import { defaultCache } from "@serwist/next/worker"
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist"
import { ExpirationPlugin, NetworkFirst, NetworkOnly, Serwist, StaleWhileRevalidate } from "serwist"
import { ScriptCacheFirst } from "../lib/pwa/script-cache-first"

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined
  }
}

declare const self: ServiceWorkerGlobalScope & {
  __SW_MANIFEST: (PrecacheEntry | string)[] | undefined
}

/**
 * A built-in plugin file whose URL names its content's SHA-256: an entry
 * (`<id>/<sha256>.cjs`) or a shared asset (`_shared/<name>.<sha256>.<ext>`).
 * Only these are served cache-first. Everything else under the prefix keeps
 * its URL across releases (`<id>/resources/**`, lazy chunks named by their
 * source path), and the loader rejects a cached copy whose digest the new
 * release no longer publishes, so those go to the network first.
 */
/** Content-addressed build output: the URL names the bytes. */
const NEXT_BUILD_OUTPUT_PREFIX = "/_next/static/"

const CONTENT_ADDRESSED_BUILTIN_PLUGIN_ASSET =
  /^\/_cognia\/builtin-plugins\/[^/]+\/(?:[^/]+\.)?[0-9a-f]{64}\.[a-z]+$/

const serwist = new Serwist({
  // `__SW_MANIFEST` is injected at build time and already covers `public/`
  // files — including `offline.html` with a content-hash revision. Adding it
  // manually here would throw `add-to-cache-list-conflicting-entries` during
  // script evaluation (same URL, different revision) and kill registration.
  precacheEntries: self.__SW_MANIFEST,
  // Defer activation so a newly deployed worker never pulls the rug out from
  // open tabs still running the previous HTML/chunk tree (HU-01). The shell
  // prompts the user and sends `{ type: "SKIP_WAITING" }` at a safe point.
  skipWaiting: false,
  clientsClaim: false,
  navigationPreload: true,
  // A navigation the runtime caches can't answer (offline first visit to a
  // route, or a post-deploy chunk-mismatch on a cached page) gets the static
  // offline shell instead of a browser error page — which for a
  // `standalone` PWA window is a white screen with no way back.
  fallbacks: {
    entries: [
      {
        url: "/offline.html",
        // Document requests only — a failed image/script must never get HTML.
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
  runtimeCaching: [
    { matcher: isUncachedCrossOriginRequest, handler: new NetworkOnly() },
    {
      // A Range request (media seeking) gets a partial response the Cache API
      // refuses to store; let it through to the network.
      matcher: ({ request, sameOrigin, url }) =>
        sameOrigin &&
        url.pathname.startsWith(NEXT_BUILD_OUTPUT_PREFIX) &&
        !request.headers.has("range"),
      handler: new ScriptCacheFirst({
        cacheName: "next-build-output",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 1000,
            maxAgeSeconds: 30 * 24 * 60 * 60,
            maxAgeFrom: "last-used",
            purgeOnQuotaError: true,
          }),
        ],
      }),
    },
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/_rpc/sync_pull"),
      handler: new NetworkFirst({
        cacheName: "sync-pull",
        networkTimeoutSeconds: 4,
        plugins: [new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 60 * 60 })],
      }),
    },
    {
      matcher: ({ url }) => CONTENT_ADDRESSED_BUILTIN_PLUGIN_ASSET.test(url.pathname),
      handler: new ScriptCacheFirst({
        cacheName: "builtin-plugin-assets",
        plugins: [new ExpirationPlugin({ maxEntries: 300, maxAgeSeconds: 30 * 24 * 60 * 60 })],
      }),
    },
    {
      matcher: ({ url }) => url.pathname.startsWith("/_cognia/builtin-plugins/"),
      handler: new NetworkFirst({
        cacheName: "builtin-plugin-resources",
        networkTimeoutSeconds: 4,
        plugins: [new ExpirationPlugin({ maxEntries: 300, maxAgeSeconds: 30 * 24 * 60 * 60 })],
      }),
    },
    {
      matcher: ({ url }) =>
        url.pathname.startsWith("/_cognia/plugin-icons/") || url.pathname.startsWith("/plugins/"),
      handler: new StaleWhileRevalidate({
        cacheName: "plugin-media",
        plugins: [new ExpirationPlugin({ maxEntries: 250, maxAgeSeconds: 30 * 24 * 60 * 60 })],
      }),
    },
    {
      matcher: ({ request }) => request.destination === "image",
      handler: new StaleWhileRevalidate({
        cacheName: "images",
        plugins: [new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 })],
      }),
    },
    {
      // A replayed status snapshot would reset the freshness clock while offline.
      matcher: ({ request, url }) =>
        request.cache === "no-store" && url.pathname.endsWith("/snapshot"),
      handler: new NetworkOnly(),
    },
    {
      matcher: isPageDocument,
      handler: new PageNetworkFirst({
        cacheName: "page-documents",
        plugins: [
          pageDocumentPlugin,
          new ExpirationPlugin({
            maxEntries: 100,
            // As long as the scripts the page needs.
            maxAgeSeconds: 30 * 24 * 60 * 60,
            maxAgeFrom: "last-used",
            purgeOnQuotaError: true,
          }),
        ],
      }),
    },
    { matcher: isModelCatalogShard, handler: new NetworkOnly() },
    ...defaultCache,
  ],
})

serwist.addEventListeners()

self.addEventListener("activate", (event) => {
  event.waitUntil(deleteStoredCrossOriginAnswers())
})

self.addEventListener("message", (event) => {
  if ((event.data as { type?: unknown } | null)?.type === "SKIP_WAITING") {
    void self.skipWaiting()
  }
})
