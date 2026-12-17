import type { AbstractIntlMessages } from "next-intl"
import { defaultLocale, type Locale } from "./config"
import { startupMessages } from "./messages"
import enError from "./messages/en/errorPage.json"
import zhError from "./messages/zh-CN/errorPage.json"
import enNotFound from "./messages/en/notFound.json"
import zhNotFound from "./messages/zh-CN/notFound.json"
import enAuth from "./messages/en/plugins/auth.json"
import zhAuth from "./messages/zh-CN/plugins/auth.json"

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
 *   namespaces, so only those kinds load the full catalog after decryption.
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
  | "publicDocument"
  | "publicStatus"
  | "logtoCallback"
  | "pluginAuthCallback"
  | "publicShare"
  | "overlayRegionPicker"
  | "overlaySelectionToolbar"
  | "overlayPet"
  | "overlayIsland"
  | "overlayTrayPanel"
  | "overlayRecorder"
  | "overlayUsageDock"
  | "overlayChatCopilot"

type Loader = () => Promise<AbstractIntlMessages>

/**
 * What every scoped document can show besides its own copy: the startup
 * namespaces, and the error and not-found pages, which the public group's
 * error boundary (`app/(public)/error.tsx`) renders inside the route's scope.
 */
// OAuth handoff must work even when the next chunk request hangs. The
// shared error copy and callback strings travel with the frame itself.
const DOCUMENT_BASE = {
  en: { ...startupMessages.en, errorPage: enError, notFound: enNotFound },
  "zh-CN": { ...startupMessages["zh-CN"], errorPage: zhError, notFound: zhNotFound },
}

/** Each scope's own namespaces, merged over {@link DOCUMENT_BASE}. */
const SCOPE_LOADERS: Record<RouteMessageScope, Record<Locale, Loader>> = {
  // Base public document (e.g. web root 404): only DOCUMENT_BASE (startup + errorPage + notFound).
  publicDocument: {
    en: () => Promise.resolve({}),
    "zh-CN": () => Promise.resolve({}),
  },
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
    en: () => Promise.resolve({ plugins: { auth: enAuth } }),
    "zh-CN": () => Promise.resolve({ plugins: { auth: zhAuth } }),
  },
  publicShare: {
    en: () => import("./messages/en/share.json").then((m) => ({ share: m.default })),
    "zh-CN": () => import("./messages/zh-CN/share.json").then((m) => ({ share: m.default })),
  },
  // Secondary Tauri overlay windows: keep lightweight WebViews off the 3.6 MB
  // full message catalog by loading only the namespaces each overlay reads.
  overlayRegionPicker: {
    en: () => import("./messages/en/regionPicker.json").then((m) => ({ regionPicker: m.default })),
    "zh-CN": () =>
      import("./messages/zh-CN/regionPicker.json").then((m) => ({ regionPicker: m.default })),
  },
  overlaySelectionToolbar: {
    en: () =>
      Promise.all([
        import("./messages/en/selectionToolbar.json"),
        import("./messages/en/plugins/consent.json"),
      ]).then(([selectionToolbar, consent]) => ({
        selectionToolbar: selectionToolbar.default,
        plugins: { consent: consent.default },
      })),
    "zh-CN": () =>
      Promise.all([
        import("./messages/zh-CN/selectionToolbar.json"),
        import("./messages/zh-CN/plugins/consent.json"),
      ]).then(([selectionToolbar, consent]) => ({
        selectionToolbar: selectionToolbar.default,
        plugins: { consent: consent.default },
      })),
  },
  overlayPet: {
    en: () =>
      import("./messages/en/pet.json").then(
        (m) => ({ pet: m.default }) as unknown as AbstractIntlMessages
      ),
    "zh-CN": () =>
      import("./messages/zh-CN/pet.json").then(
        (m) => ({ pet: m.default }) as unknown as AbstractIntlMessages
      ),
  },
  overlayIsland: {
    en: () =>
      Promise.all([import("./messages/en/chat.json"), import("./messages/en/fleet.json")]).then(
        ([chat, fleet]) =>
          ({ chat: chat.default, fleet: fleet.default }) as unknown as AbstractIntlMessages
      ),
    "zh-CN": () =>
      Promise.all([
        import("./messages/zh-CN/chat.json"),
        import("./messages/zh-CN/fleet.json"),
      ]).then(
        ([chat, fleet]) =>
          ({ chat: chat.default, fleet: fleet.default }) as unknown as AbstractIntlMessages
      ),
  },
  overlayTrayPanel: {
    en: () =>
      Promise.all([
        import("./messages/en/desktop.json"),
        import("./messages/en/fleet.json"),
        import("./messages/en/functionalToast.json"),
        import("./messages/en/glance.json"),
        import("./messages/en/scheduler.json"),
        import("./messages/en/tray.json"),
        import("./messages/en/trayPanel.json"),
      ]).then(([desktop, fleet, functionalToast, glance, scheduler, tray, trayPanel]) => ({
        desktop: desktop.default,
        fleet: fleet.default,
        functionalToast: functionalToast.default,
        glance: glance.default,
        scheduler: scheduler.default,
        tray: tray.default,
        trayPanel: trayPanel.default,
      })),
    "zh-CN": () =>
      Promise.all([
        import("./messages/zh-CN/desktop.json"),
        import("./messages/zh-CN/fleet.json"),
        import("./messages/zh-CN/functionalToast.json"),
        import("./messages/zh-CN/glance.json"),
        import("./messages/zh-CN/scheduler.json"),
        import("./messages/zh-CN/tray.json"),
        import("./messages/zh-CN/trayPanel.json"),
      ]).then(([desktop, fleet, functionalToast, glance, scheduler, tray, trayPanel]) => ({
        desktop: desktop.default,
        fleet: fleet.default,
        functionalToast: functionalToast.default,
        glance: glance.default,
        scheduler: scheduler.default,
        tray: tray.default,
        trayPanel: trayPanel.default,
      })),
  },
  overlayRecorder: {
    en: () => import("./messages/en/skills.json").then((m) => ({ skills: m.default })),
    "zh-CN": () => import("./messages/zh-CN/skills.json").then((m) => ({ skills: m.default })),
  },
  // Quota rows resolve subscription.providers.<id> through the root translator.
  overlayUsageDock: {
    en: () =>
      Promise.all([
        import("./messages/en/usageDock.json"),
        import("./messages/en/subscription.json"),
      ]).then(([dock, subscription]) => ({
        usageDock: dock.default,
        subscription: { providers: subscription.default.providers },
      })),
    "zh-CN": () =>
      Promise.all([
        import("./messages/zh-CN/usageDock.json"),
        import("./messages/zh-CN/subscription.json"),
      ]).then(([dock, subscription]) => ({
        usageDock: dock.default,
        subscription: { providers: subscription.default.providers },
      })),
  },
  overlayChatCopilot: {
    en: () =>
      Promise.all([
        import("./messages/en/chatCopilot.json"),
        import("./messages/en/replyCopilot.json"),
      ]).then(([chat, reply]) => ({ chatCopilot: chat.default, replyCopilot: reply.default })),
    "zh-CN": () =>
      Promise.all([
        import("./messages/zh-CN/chatCopilot.json"),
        import("./messages/zh-CN/replyCopilot.json"),
      ]).then(([chat, reply]) => ({ chatCopilot: chat.default, replyCopilot: reply.default })),
  },
}

/** The route each scope belongs to, matched with its export spellings. */
const ROUTE_SCOPES: ReadonlyArray<readonly [route: string, scope: RouteMessageScope]> = [
  ["/status", "publicStatus"],
  ["/logto/callback", "logtoCallback"],
  ["/plugin-auth/callback", "pluginAuthCallback"],
  ["/share/view", "publicShare"],
  // More specific prefix before `/selection-toolbar`.
  ["/selection-toolbar/region-picker", "overlayRegionPicker"],
  ["/selection-toolbar", "overlaySelectionToolbar"],
  ["/pet-overlay", "overlayPet"],
  ["/pet-popup", "overlayPet"],
  ["/island", "overlayIsland"],
  ["/tray-panel", "overlayTrayPanel"],
  ["/recorder-controller", "overlayRecorder"],
  ["/usage-dock", "overlayUsageDock"],
  ["/chat-copilot", "overlayChatCopilot"],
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
  return pick(SCOPE_LOADERS[scope])().then((own) => ({
    ...(DOCUMENT_BASE[locale] ?? DOCUMENT_BASE[defaultLocale]),
    ...own,
  }))
}
