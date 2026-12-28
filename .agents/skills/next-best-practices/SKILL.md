---
name: next-best-practices
description: >-
  Apply Cognia's Next.js App Router conventions. Use when creating or reviewing
  routes, layouts, client/server boundaries, metadata, images, fonts,
  hydration, Suspense, or bundling in the main app or the docs app, which are
  both static exports.
---

# Next.js in Cognia

Read the guide for the installed version before writing framework code. It ships
in `node_modules/next/dist/docs/01-app/`: `02-guides/` for how-tos and
`03-api-reference/` for exact signatures. Do not work from memory. The
`next-devtools` MCP server searches the same documentation and can inspect a
running dev server.

This file covers only what the guides cannot know: Cognia's constraints.

## Both apps are static exports

The main app exports to `out/`, which the browser, Tauri and Capacitor load. The
docs app exports to `docs/out/`. Neither has a Next.js server at runtime, so
these are unavailable: `app/api` and any handler that reads the request, Server
Actions, `cookies()` / `headers()`, `proxy.ts` (formerly `middleware.ts`),
rewrites and redirects, ISR, draft mode, intercepting routes, and the image
optimizer. `02-guides/static-exports.md` has the full list.

`next.config.ts` leaves `output` unset in development, so **a route can work in
`pnpm dev` and still fail the export.** Only `pnpm build` proves it.

## Rules

1. **Put runtime ids in the query string.** The main app has no dynamic segments.
   A page that needs an id reads it with `useSearchParams` inside `<Suspense>`.
   The docs app does use dynamic segments, each with `generateStaticParams`.
2. **Put privileged work behind an existing seam.** Desktop work belongs in a
   Tauri command or the sidecar. HTTP services belong in Rust/axum.
3. **Keep Node out of the client bundle.** `pnpm lint:static-export` fails on a
   Node import in bundled code. A third-party package that needs a Node built-in
   gets it stubbed through `NODE_ONLY_MODULES` in `next.config.ts`. List both the
   bare and the `node:` form, because Turbopack matches them literally.
4. **Keep the client boundary small.** Add `"use client"` at the smallest
   interactive component, pass serializable props, and never write an async
   client component.
5. **Prerender without browser state.** Pages are rendered at build time. Reading
   `window`, storage, the clock, a random value or the locale during render
   causes a hydration mismatch. Read it in an effect or behind a mounted check.
6. **Keep the root layout lean and `app/(public)/` separate.** Public pages must
   not pull in the app runtime. `pnpm audit:root-loading` and
   `pnpm audit:public-entry` check this.
7. **Read `next.config.ts` before touching images, fonts, aliases, transpiled
   packages or the service worker.** Images are unoptimized and fonts are local.
   Development and `pnpm build` use Rspack and mobile uses Webpack, both through
   `webpack()`. An alias or stub for `next dev --turbopack` also goes in `turbopack`.
8. **Check all three shells** when you change navigation, storage, safe areas or
   a browser API.

## Verification

Run the focused tests, `pnpm typecheck`, `pnpm lint` and
`pnpm lint:static-export`. For a new route, a config change or a new dependency,
also run `pnpm build` and the `static-export-auditor`. For the docs app, run
`pnpm docs:build`.
