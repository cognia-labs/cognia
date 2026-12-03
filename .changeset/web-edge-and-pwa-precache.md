---
"cognia-next": patch
---

The self-hosted Web front door now returns a real 404 for a missing file instead of caching the home page in its place for a year, revalidates every page and RSC payload however its URL is spelled, and redirects `/route/` to `/route` with its query. The installed web app (PWA) precaches only its offline page and icons and caches the rest as you use it, instead of downloading the whole app on install, and a build can no longer ship a service worker from a different build.
