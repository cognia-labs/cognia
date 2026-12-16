import {
  ONBOARDING_ROUTE,
  connectWayOpensKeyPanel,
  isOnboardingRoute,
  onboardingHref,
  readOnboardingConnectWay,
  readOnboardingFocus,
} from "./route"

describe("isOnboardingRoute", () => {
  it("matches the route itself and its static-export .html twin", () => {
    expect(isOnboardingRoute(ONBOARDING_ROUTE)).toBe(true)
    expect(isOnboardingRoute(`${ONBOARDING_ROUTE}.html`)).toBe(true)
  })

  it("matches nested steps under the takeover", () => {
    expect(isOnboardingRoute(`${ONBOARDING_ROUTE}/profile`)).toBe(true)
    expect(isOnboardingRoute(`${ONBOARDING_ROUTE}/`)).toBe(true)
  })

  it("tolerates a null or undefined pathname (the App Router hook can return null)", () => {
    expect(isOnboardingRoute(null)).toBe(false)
    expect(isOnboardingRoute(undefined)).toBe(false)
    expect(isOnboardingRoute("")).toBe(false)
  })

  it("does not match a sibling route that merely shares the prefix", () => {
    // The chrome suppression hangs off this predicate, so a false positive
    // would strip the title bar and rail from an unrelated page.
    expect(isOnboardingRoute("/onboarding-report")).toBe(false)
    expect(isOnboardingRoute("/settings/onboarding")).toBe(false)
    expect(isOnboardingRoute("/onboardings")).toBe(false)
  })

  it("pins the constant the gate, the page and the settings entry all share", () => {
    expect(ONBOARDING_ROUTE).toBe("/onboarding")
  })
})

describe("onboardingHref", () => {
  it("is the bare route when nothing in particular is missing", () => {
    expect(onboardingHref()).toBe(ONBOARDING_ROUTE)
  })

  it("carries the focus as a query param the flow reads on mount", () => {
    expect(onboardingHref("model")).toBe(`${ONBOARDING_ROUTE}?focus=model`)
    expect(onboardingHref("task")).toBe(`${ONBOARDING_ROUTE}?focus=task`)
  })

  it("stays inside the takeover, so the desktop chrome is still suppressed", () => {
    expect(isOnboardingRoute(onboardingHref("task").split("?")[0])).toBe(true)
  })

  it("adds the way to connect to a model focus", () => {
    expect(onboardingHref("model", "key")).toBe(`${ONBOARDING_ROUTE}?focus=model&way=key`)
    expect(onboardingHref("model", "local")).toBe(`${ONBOARDING_ROUTE}?focus=model&way=local`)
    expect(onboardingHref("model", "subscription")).toBe(
      `${ONBOARDING_ROUTE}?focus=model&way=subscription`
    )
  })

  it("drops a way that has no model focus to belong to", () => {
    expect(onboardingHref("task", "key")).toBe(`${ONBOARDING_ROUTE}?focus=task`)
    expect(onboardingHref(undefined, "key")).toBe(ONBOARDING_ROUTE)
  })
})

describe("readOnboardingFocus", () => {
  it("round-trips what onboardingHref writes", () => {
    expect(readOnboardingFocus(`?${onboardingHref("model").split("?")[1]}`)).toBe("model")
    expect(readOnboardingFocus("?focus=task")).toBe("task")
  })

  it("ignores values it does not know rather than trusting the URL", () => {
    expect(readOnboardingFocus("?focus=provider")).toBeNull()
    expect(readOnboardingFocus("?focus=")).toBeNull()
    expect(readOnboardingFocus("?other=task")).toBeNull()
  })

  it("tolerates an empty or missing query string", () => {
    expect(readOnboardingFocus("")).toBeNull()
    expect(readOnboardingFocus(null)).toBeNull()
    expect(readOnboardingFocus(undefined)).toBeNull()
  })
})

describe("readOnboardingConnectWay", () => {
  it("round-trips what onboardingHref writes", () => {
    for (const way of ["subscription", "key", "local"] as const) {
      expect(readOnboardingConnectWay(`?${onboardingHref("model", way).split("?")[1]}`)).toBe(way)
    }
  })

  it("reads a way only alongside the model focus", () => {
    expect(readOnboardingConnectWay("?way=key")).toBeNull()
    expect(readOnboardingConnectWay("?focus=task&way=key")).toBeNull()
  })

  it("ignores values it does not know rather than trusting the URL", () => {
    expect(readOnboardingConnectWay("?focus=model&way=oauth")).toBeNull()
    expect(readOnboardingConnectWay("?focus=model&way=")).toBeNull()
    expect(readOnboardingConnectWay("?focus=model")).toBeNull()
  })

  it("tolerates an empty or missing query string", () => {
    expect(readOnboardingConnectWay("")).toBeNull()
    expect(readOnboardingConnectWay(null)).toBeNull()
    expect(readOnboardingConnectWay(undefined)).toBeNull()
  })
})

describe("connectWayOpensKeyPanel", () => {
  it("opens the key panel for a key or a local server, the chooser otherwise", () => {
    expect(connectWayOpensKeyPanel("key")).toBe(true)
    expect(connectWayOpensKeyPanel("local")).toBe(true)
    expect(connectWayOpensKeyPanel("subscription")).toBe(false)
    expect(connectWayOpensKeyPanel(null)).toBe(false)
    expect(connectWayOpensKeyPanel(undefined)).toBe(false)
  })
})
