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
 * The startup namespaces (`loading`, `common`, `account`, ...) are already in
 * the main bundle and stay available to anything mounted around the page.
 * Each loader is a static `import()` of one split source file, so the bundler
 * emits one small chunk per locale. Every other route returns `null` and keeps
 * the full catalog.
 */

export type RouteMessageScope =
  "publicStatus" | "logtoCallback" | "pluginAuthCallback" | "publicShare"

const ROUTE_LOADERS: Record<
  RouteMessageScope,
  Record<Locale, () => Promise<AbstractIntlMessages>>
> = {
  publicStatus: {
    en: () =>
      import("./messages/en/publicStatus.json").then((m) => ({
        ...startupMessages.en,
        publicStatus: m.default,
      })),
    "zh-CN": () =>
      import("./messages/zh-CN/publicStatus.json").then((m) => ({
        ...startupMessages["zh-CN"],
        publicStatus: m.default,
      })),
  },
  logtoCallback: {
    en: () => Promise.resolve(startupMessages.en),
    "zh-CN": () => Promise.resolve(startupMessages["zh-CN"]),
  },
  pluginAuthCallback: {
    en: () =>
      import("./messages/en/plugins/auth.json").then((m) => ({
        ...startupMessages.en,
        plugins: { auth: m.default },
      })),
    "zh-CN": () =>
      import("./messages/zh-CN/plugins/auth.json").then((m) => ({
        ...startupMessages["zh-CN"],
        plugins: { auth: m.default },
      })),
  },
  publicShare: {
    en: () =>
      import("./messages/en/share.json").then((m) => ({
        ...startupMessages.en,
        share: m.default,
      })),
    "zh-CN": () =>
      import("./messages/zh-CN/share.json").then((m) => ({
        ...startupMessages["zh-CN"],
        share: m.default,
      })),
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
  const loaders = ROUTE_LOADERS[scope]
  return (loaders[locale] ?? loaders[defaultLocale])()
}
