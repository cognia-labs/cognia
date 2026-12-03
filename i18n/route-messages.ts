import type { AbstractIntlMessages } from "next-intl"
import { defaultLocale, type Locale } from "./config"
import { startupMessages } from "./messages"

/**
 * Route-scoped message catalogs.
 *
 * `FullMessagesGate` normally loads a locale's complete catalog (every
 * namespace of the app, ~2 MB for zh-CN). A route that is a standalone
 * document and renders only its own namespace declares a scoped catalog here
 * instead, so a visitor downloads just those strings:
 *
 * - `/status`, the public status page served alone on status.cognia.cn
 *   (ADR-0211), reads only `publicStatus`;
 * - `/logto/callback`, the web sign-in popup, reads `account.cloud.callback`,
 *   which the startup namespaces already carry;
 * - `/plugin-auth/callback`, the plugin OAuth return, reads
 *   `plugins.auth.callback`;
 * - `/share/view`, the public share viewer, reads `share` until a payload is
 *   ready; the payload renderers read the chat, A2UI, workflow and template
 *   namespaces, so `ShareView` frames them with the full catalog, which it
 *   starts downloading while the envelope is in flight.
 *
 * Every scope also carries the startup namespaces (`loading`, `common`,
 * `account`, ...), which are already in the main bundle, and `errorPage` and
 * `notFound`, which the public group's error boundary renders. Each loader is
 * a static `import()` of split source files, so the bundler emits small chunks
 * per locale. Every other route returns `null` and keeps the full catalog.
 * `route-scope-coverage.test.ts` checks that each scope holds every namespace
 * its route's static imports ask for.
 */

export type RouteMessageScope =
  "publicStatus" | "logtoCallback" | "pluginAuthCallback" | "publicShare"

type Loader = () => Promise<AbstractIntlMessages>

/**
 * What every scoped document can show besides its own copy: the startup
 * namespaces, and the error and not-found pages, which the public group's
 * error boundary (`app/(public)/error.tsx`) renders inside the route's scope.
 */
const DOCUMENT_BASE: Record<Locale, Loader> = {
  en: () =>
    Promise.all([
      import("./messages/en/errorPage.json"),
      import("./messages/en/notFound.json"),
    ]).then(([errorPage, notFound]) => ({
      ...startupMessages.en,
      errorPage: errorPage.default,
      notFound: notFound.default,
    })),
  "zh-CN": () =>
    Promise.all([
      import("./messages/zh-CN/errorPage.json"),
      import("./messages/zh-CN/notFound.json"),
    ]).then(([errorPage, notFound]) => ({
      ...startupMessages["zh-CN"],
      errorPage: errorPage.default,
      notFound: notFound.default,
    })),
}

/** Each scope's own namespaces, merged over {@link DOCUMENT_BASE}. */
const SCOPE_LOADERS: Record<RouteMessageScope, Record<Locale, Loader>> = {
  publicStatus: {
    en: () => import("./messages/en/publicStatus.json").then((m) => ({ publicStatus: m.default })),
    "zh-CN": () =>
      import("./messages/zh-CN/publicStatus.json").then((m) => ({ publicStatus: m.default })),
  },
  // The sign-in return reads `account.cloud.callback`, a startup namespace.
  logtoCallback: {
    en: () => Promise.resolve({}),
    "zh-CN": () => Promise.resolve({}),
  },
  pluginAuthCallback: {
    en: () =>
      import("./messages/en/plugins/auth.json").then((m) => ({ plugins: { auth: m.default } })),
    "zh-CN": () =>
      import("./messages/zh-CN/plugins/auth.json").then((m) => ({ plugins: { auth: m.default } })),
  },
  publicShare: {
    en: () => import("./messages/en/share.json").then((m) => ({ share: m.default })),
    "zh-CN": () => import("./messages/zh-CN/share.json").then((m) => ({ share: m.default })),
  },
}

/** The route each scope belongs to, matched with its export spellings. */
const ROUTE_SCOPES: ReadonlyArray<readonly [route: string, scope: RouteMessageScope]> = [
  ["/status", "publicStatus"],
  ["/logto/callback", "logtoCallback"],
  ["/plugin-auth/callback", "pluginAuthCallback"],
  ["/share/view", "publicShare"],
]

/** The scoped catalog a pathname renders with, or null for the full catalog. */
export function routeMessageScope(pathname: string | null | undefined): RouteMessageScope | null {
  if (!pathname) return null
  for (const [route, scope] of ROUTE_SCOPES) {
    if (
      pathname === route ||
      pathname === `${route}.html` ||
      pathname === `${route}/` ||
      pathname.startsWith(`${route}/`)
    ) {
      return scope
    }
  }
  return null
}

export function loadRouteMessages(
  scope: RouteMessageScope,
  locale: Locale
): Promise<AbstractIntlMessages> {
  const pick = (loaders: Record<Locale, Loader>) => loaders[locale] ?? loaders[defaultLocale]
  return Promise.all([pick(DOCUMENT_BASE)(), pick(SCOPE_LOADERS[scope])()]).then(([base, own]) => ({
    ...base,
    ...own,
  }))
}
