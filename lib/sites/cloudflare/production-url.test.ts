import { productionUrlFor } from "./production-url"

const workersDevUrl = "https://docs.team.workers.dev"

describe("productionUrlFor (D03, S18)", () => {
  it("prefers a Custom Domain over everything else", () => {
    expect(
      productionUrlFor({
        hostnames: ["docs.example.com"],
        routePatterns: ["example.com/*"],
        workersDevUrl,
      })
    ).toBe("https://docs.example.com")
  })

  it("prefers a route that covers a whole host over workers.dev", () => {
    expect(
      productionUrlFor({ hostnames: [], routePatterns: ["docs.example.com/*"], workersDevUrl })
    ).toBe("https://docs.example.com")
  })

  it("prefers workers.dev over a route below the root", () => {
    expect(
      productionUrlFor({ hostnames: [], routePatterns: ["example.com/api/*"], workersDevUrl })
    ).toBe(workersDevUrl)
  })

  it("names the route when it is the only entry open", () => {
    expect(productionUrlFor({ hostnames: [], routePatterns: ["example.com/api/*"] })).toBe(
      "https://example.com/api/"
    )
  })

  it("has no address for a wildcard host", () => {
    expect(productionUrlFor({ hostnames: [], routePatterns: ["*.example.com/*"] })).toBeUndefined()
    expect(productionUrlFor({ hostnames: [], routePatterns: [] })).toBeUndefined()
  })
})
