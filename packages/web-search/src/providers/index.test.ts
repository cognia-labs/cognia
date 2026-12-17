import * as providers from "./index"

describe("search providers barrel", () => {
  it("re-exports all 12 active providers' public symbols", () => {
    for (const expected of [
      "searchWithTavily",
      "searchWithPerplexity",
      "searchWithExa",
      "searchWithSearchAPI",
      "searchWithSerpAPI",
      "searchWithSerper",
      "searchWithGoogle",
      "searchWithGoogleAI",
      "searchWithBrave",
      "searchWithDeepSeek",
      "searchWithTinyFish",
      "searchWithSearXNG",
    ]) {
      expect(providers).toHaveProperty(expected)
    }
  })

  it("does not re-export retired bing or playwright-scraper", () => {
    expect(Object.keys(providers)).not.toContain("searchWithBing")
    expect(Object.keys(providers)).not.toContain("searchWithPlaywrightScraper")
  })
})
