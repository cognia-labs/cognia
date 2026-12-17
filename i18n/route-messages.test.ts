import en from "./messages/en.json"
import zh from "./messages/zh-CN.json"
import { startupMessages } from "./messages"
import { loadRouteMessages, routeMessageScope } from "./route-messages"

/** What every scope carries besides its own namespaces. */
const DOCUMENT_BASE = ["errorPage", "notFound"]

function keyPaths(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    keyPaths(child, prefix ? `${prefix}.${key}` : key)
  )
}

describe("routeMessageScope", () => {
  it("scopes the public status document", () => {
    for (const pathname of ["/status", "/status/", "/status.html", "/status/index.html"]) {
      expect(routeMessageScope(pathname)).toBe("publicStatus")
    }
  })

  it("scopes both OAuth callbacks in every export spelling", () => {
    for (const pathname of ["/logto/callback", "/logto/callback/", "/logto/callback.html"]) {
      expect(routeMessageScope(pathname)).toBe("logtoCallback")
    }
    for (const pathname of [
      "/plugin-auth/callback",
      "/plugin-auth/callback/",
      "/plugin-auth/callback.html",
    ]) {
      expect(routeMessageScope(pathname)).toBe("pluginAuthCallback")
    }
  })

  it("scopes the public share viewer, and not the app's copy", () => {
    for (const pathname of ["/share/view", "/share/view/", "/share/view.html"]) {
      expect(routeMessageScope(pathname)).toBe("publicShare")
    }
    for (const pathname of ["/share/import", "/share/import.html", "/share", "/share/views"]) {
      expect(routeMessageScope(pathname)).toBeNull()
    }
  })

  it("scopes secondary Tauri overlay routes instead of loading the full catalog", () => {
    expect(routeMessageScope("/selection-toolbar/region-picker")).toBe("overlayRegionPicker")
    expect(routeMessageScope("/selection-toolbar/region-picker.html")).toBe("overlayRegionPicker")
    expect(routeMessageScope("/selection-toolbar")).toBe("overlaySelectionToolbar")
    expect(routeMessageScope("/pet-overlay")).toBe("overlayPet")
    expect(routeMessageScope("/pet-popup")).toBe("overlayPet")
    expect(routeMessageScope("/island")).toBe("overlayIsland")
    expect(routeMessageScope("/tray-panel")).toBe("overlayTrayPanel")
    expect(routeMessageScope("/recorder-controller")).toBe("overlayRecorder")
  })

  it.each([
    ["/usage-dock", "overlayUsageDock"],
    ["/chat-copilot", "overlayChatCopilot"],
  ])("scopes %s in every export spelling", (route, scope) => {
    for (const suffix of ["", "/", ".html", "/index.html"]) {
      expect(routeMessageScope(route + suffix)).toBe(scope)
    }
    expect(routeMessageScope(`${route}-settings`)).toBeNull()
  })

  it("keeps every other route on the full catalog", () => {
    for (const pathname of [
      null,
      undefined,
      "",
      "/",
      "/statuses",
      "/settings",
      "/logto",
      "/logto/callback-settings",
      "/plugin-auth/callback-settings",
    ]) {
      expect(routeMessageScope(pathname)).toBeNull()
    }
  })
})

describe("loadRouteMessages", () => {
  it.each(["en", "zh-CN"] as const)(
    "loads %s publicStatus plus the document base, nothing else",
    async (locale) => {
      const messages = await loadRouteMessages("publicStatus", locale)
      const full = locale === "en" ? en : zh
      expect(messages.publicStatus).toEqual(full.publicStatus)
      expect(Object.keys(messages).sort()).toEqual(
        [...Object.keys(startupMessages[locale]), ...DOCUMENT_BASE, "publicStatus"].sort()
      )
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "gives the %s sign-in callback its copy from the document base alone",
    async (locale) => {
      const messages = await loadRouteMessages("logtoCallback", locale)
      const full = locale === "en" ? en : zh
      expect(messages).toEqual({
        ...startupMessages[locale],
        errorPage: full.errorPage,
        notFound: full.notFound,
      })
      expect((messages.account as typeof full.account).cloud.callback).toEqual(
        full.account.cloud.callback
      )
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "loads %s plugins.auth for the plugin OAuth callback, nothing else",
    async (locale) => {
      const messages = await loadRouteMessages("pluginAuthCallback", locale)
      const full = locale === "en" ? en : zh
      expect(messages.plugins).toEqual({ auth: full.plugins.auth })
      expect(Object.keys(messages).sort()).toEqual(
        [...Object.keys(startupMessages[locale]), ...DOCUMENT_BASE, "plugins"].sort()
      )
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "loads %s share plus the document base for the public viewer, nothing else",
    async (locale) => {
      const messages = await loadRouteMessages("publicShare", locale)
      const full = locale === "en" ? en : zh
      expect(messages.share).toEqual(full.share)
      expect(Object.keys(messages).sort()).toEqual(
        [...Object.keys(startupMessages[locale]), ...DOCUMENT_BASE, "share"].sort()
      )
    }
  )

  // The public group's error boundary renders `ErrorPage` inside the route's
  // scope; without these it would print message keys.
  it.each([
    "publicDocument",
    "publicStatus",
    "logtoCallback",
    "pluginAuthCallback",
    "publicShare",
  ] as const)("gives %s the error and not-found pages in both locales", async (scope) => {
    for (const [locale, full] of [
      ["en", en],
      ["zh-CN", zh],
    ] as const) {
      const messages = await loadRouteMessages(scope, locale)
      expect(messages.errorPage).toEqual(full.errorPage)
      expect(messages.notFound).toEqual(full.notFound)
    }
  })

  it.each(["en", "zh-CN"] as const)(
    "loads only startup, errorPage and notFound for publicDocument (%s)",
    async (locale) => {
      const messages = await loadRouteMessages("publicDocument", locale)
      expect(Object.keys(messages).sort()).toEqual(
        [...Object.keys(startupMessages[locale]), ...DOCUMENT_BASE].sort()
      )
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "loads %s overlayRegionPicker with only regionPicker plus document base",
    async (locale) => {
      const messages = await loadRouteMessages("overlayRegionPicker", locale)
      const full = locale === "en" ? en : zh
      expect(messages.regionPicker).toEqual(full.regionPicker)
      expect(Object.keys(messages).sort()).toEqual(
        [...Object.keys(startupMessages[locale]), ...DOCUMENT_BASE, "regionPicker"].sort()
      )
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "loads %s overlayPet and overlaySelectionToolbar with their declared namespaces",
    async (locale) => {
      const full = locale === "en" ? en : zh
      const pet = await loadRouteMessages("overlayPet", locale)
      expect(pet.pet).toEqual(full.pet)

      const toolbar = await loadRouteMessages("overlaySelectionToolbar", locale)
      expect(toolbar.selectionToolbar).toEqual(full.selectionToolbar)
      expect(toolbar.plugins).toEqual({ consent: full.plugins.consent })
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "gives the %s usage dock only its own copy and dynamic quota provider names",
    async (locale) => {
      const full = locale === "en" ? en : zh
      const dock = await loadRouteMessages("overlayUsageDock", locale)
      expect(dock).toEqual({
        ...startupMessages[locale],
        errorPage: full.errorPage,
        notFound: full.notFound,
        usageDock: full.usageDock,
        subscription: { providers: full.subscription.providers },
      })
    }
  )

  it.each(["en", "zh-CN"] as const)(
    "gives the %s chat overlay its consent, capture errors and reply result copy",
    async (locale) => {
      const full = locale === "en" ? en : zh
      const copilot = await loadRouteMessages("overlayChatCopilot", locale)
      expect(copilot).toEqual({
        ...startupMessages[locale],
        errorPage: full.errorPage,
        notFound: full.notFound,
        chatCopilot: full.chatCopilot,
        replyCopilot: full.replyCopilot,
      })
    }
  )

  it("ships the same publicStatus keys in every locale", async () => {
    const english = await loadRouteMessages("publicStatus", "en")
    const chinese = await loadRouteMessages("publicStatus", "zh-CN")
    expect(keyPaths(chinese.publicStatus).sort()).toEqual(keyPaths(english.publicStatus).sort())
  })
})
