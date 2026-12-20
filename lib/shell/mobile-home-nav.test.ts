import {
  getMobileQuickActionCatalog,
  resolveMobileShortcuts,
  MOBILE_QUICK_ACTION_ICONS,
} from "./mobile-home-nav"
import { MOBILE_QUICK_ACTION_CATALOG } from "@cognia/plugin-contract/types/shell/mobile-home"
import { DEFAULT_GLANCE_MOBILE_SHORTCUTS } from "@/lib/glance/mobile-layout"
import { resolveLucideIcon } from "@/lib/icons/lucide-catalog"
import { buildNavCatalog, navCatalog } from "@/lib/shell/nav-catalog"
import type { ModuleNavEntry } from "@/lib/modules/manifest-types"
import { SIDEBAR_NAV_META } from "@cognia/plugin-contract/types/shell/sidebar"
import enMessages from "@/i18n/messages/en.json"
import zhCnMessages from "@/i18n/messages/zh-CN.json"

function moduleCatalog(nav: ModuleNavEntry[]) {
  return buildNavCatalog(SIDEBAR_NAV_META, [{ id: "demo", nav }])
}

function destination(id: string, over: Partial<ModuleNavEntry> = {}): ModuleNavEntry {
  return {
    id,
    route: `/${id}`,
    label: `demo.nav.${id}`,
    icon: "Users",
    spotIcon: "fleet",
    group: "feature",
    category: "agents",
    ...over,
  }
}

describe("mobile-home-nav", () => {
  it("uses distinct matching illustrations for infrastructure and template shortcuts", () => {
    const catalog = getMobileQuickActionCatalog()
    for (const id of ["inbox", "templates", "fleet", "servers", "devices"]) {
      expect(catalog.find((item) => item.id === id)?.spotIcon).toBe(id)
    }
  })
  it("attaches an icon to every catalog id", () => {
    const catalog = getMobileQuickActionCatalog()
    const moduleShortcuts = navCatalog().filter((entry) => entry.module && entry.mobileShortcut)
    expect(catalog).toHaveLength(MOBILE_QUICK_ACTION_CATALOG.length + moduleShortcuts.length)
    for (const item of catalog) {
      const destination = moduleShortcuts.find((entry) => entry.id === item.id)
      expect(item.Icon).toBe(
        destination?.iconName
          ? resolveLucideIcon(destination.iconName)
          : MOBILE_QUICK_ACTION_ICONS[item.id]
      )
    }
  })

  it("places a module shortcut after its anchor, under the destination's label", () => {
    const catalog = getMobileQuickActionCatalog(
      moduleCatalog([
        destination("alpha", {
          mobileShortcut: { after: "twin" },
        }),
        destination("omega", { mobileShortcut: {} }),
        // A destination without a shortcut stays off the grid.
        destination("rail-only"),
      ])
    )
    const ids = catalog.map((item) => item.id)
    expect(ids[ids.indexOf("twin") + 1]).toBe("alpha")
    expect(ids.at(-1)).toBe("omega")
    expect(ids).not.toContain("rail-only")
    expect(catalog.find((item) => item.id === "alpha")).toMatchObject({
      kind: "route",
      route: "/alpha",
      labelKey: "demo.nav.alpha",
      spotIcon: "fleet",
    })
  })

  it("refuses a shortcut anchor or id the catalog does not allow", () => {
    expect(() =>
      getMobileQuickActionCatalog(
        moduleCatalog([
          destination("alpha", {
            mobileShortcut: { after: "x" },
          }),
        ])
      )
    ).toThrow('lib/demo/module.ts: mobile shortcut "alpha" follows "x"')
    expect(() =>
      getMobileQuickActionCatalog(
        moduleCatalog([
          destination("search", {
            route: "/search-page",
            mobileShortcut: {},
          }),
        ])
      )
    ).toThrow("reuses an id")
  })

  it("resolves active in stored order and available as the remainder", () => {
    const catalog = getMobileQuickActionCatalog()
    const { active, available } = resolveMobileShortcuts(catalog, ["discover", "newChat"])
    expect(active.map((i) => i.id)).toEqual(["discover", "newChat"])
    // Everything else stays in catalog order.
    expect(available.map((i) => i.id)).toEqual(
      catalog.map((i) => i.id).filter((id) => id !== "discover" && id !== "newChat")
    )
  })

  it("dedupes and drops unknown ids", () => {
    const catalog = getMobileQuickActionCatalog()
    const { active } = resolveMobileShortcuts(catalog, [
      "newChat",
      "newChat",
      "does-not-exist",
      "search",
    ])
    expect(active.map((i) => i.id)).toEqual(["newChat", "search"])
  })

  /**
   * `/templates` had a full phone body and no way in: no quick action, no `/me`
   * row, no tab-bar prefix. A catalog reachable only by typing the URL is a
   * feature that shipped switched off.
   */
  it("offers the template catalog as a quick action", () => {
    const templates = getMobileQuickActionCatalog().find((item) => item.id === "templates")
    expect(templates).toMatchObject({
      kind: "route",
      route: "/templates",
      labelKey: "mobile.home.actions.templates",
    })
    expect(templates?.Icon).toBeDefined()
    expect(templates?.spotIcon).toBe("templates")
  })

  it("the default shortcut list resolves to four active actions", () => {
    const catalog = getMobileQuickActionCatalog()
    const { active } = resolveMobileShortcuts(catalog, DEFAULT_GLANCE_MOBILE_SHORTCUTS)
    expect(active.map((i) => i.id)).toEqual(DEFAULT_GLANCE_MOBILE_SHORTCUTS)
  })
})

it("drops a stored id the catalog no longer has", () => {
  const { active } = resolveMobileShortcuts(getMobileQuickActionCatalog(), ["agentTeams", "squads"])
  expect(active.map((item) => item.id)).toEqual(["squads"])
})

it("keeps the Squads fallback ordinary and supplies its separate anime artwork", () => {
  // Squads names both in its module manifest (`lib/squads/module.ts`).
  const squads = getMobileQuickActionCatalog().find((item) => item.id === "squads")
  expect(squads?.Icon).toBe(resolveLucideIcon("Users"))
  expect(squads?.spotIcon).toBe("agent-teams")
  expect(squads?.labelKey).toBe("squads.nav.label")
})

/**
 * The shortcut labels are looked up DYNAMICALLY: the quick module and the
 * shortcut editor render `tActions(item.i18nKey)` over the catalog.
 * `lint:i18n` only follows literal keys, so the gate does not check them, and
 * every suite that renders those components stubs `useTranslations` to echo
 * its argument. A missing key would therefore ship as a `MISSING_MESSAGE` on
 * screen with every gate green.
 *
 * This is the catalogue-coverage guard that closes that hole, modelled on
 * the sidebar nav meta suite in `./nav-catalog.test.ts`, which does the same job for the desktop rail.
 */
describe("mobile home catalog", () => {
  it("has unique quick-action ids", () => {
    const ids = MOBILE_QUICK_ACTION_CATALOG.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("gives every route-kind action a route, and no other kind one", () => {
    for (const item of MOBILE_QUICK_ACTION_CATALOG) {
      if (item.kind === "route") expect(item.route?.startsWith("/")).toBe(true)
      else expect(item.route).toBeUndefined()
    }
  })

  it("defaults to actions that exist in the catalog", () => {
    const ids = new Set(getMobileQuickActionCatalog().map((m) => m.id))
    for (const id of DEFAULT_GLANCE_MOBILE_SHORTCUTS) expect(ids.has(id)).toBe(true)
  })

  it.each([
    ["en", enMessages],
    ["zh-CN", zhCnMessages],
  ])("defines every dynamic quick-action label in %s", (_locale, messages) => {
    const labels = messages.mobile.home.actions as Record<string, unknown>
    for (const item of MOBILE_QUICK_ACTION_CATALOG) {
      expect(labels[item.i18nKey]).toEqual(expect.any(String))
    }
  })
})
