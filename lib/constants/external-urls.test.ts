import {
  CHANGELOG_URL,
  COMMUNITY_URL,
  DOCS_COMPANION_SETUP_URL,
  DOCS_URL,
  GITHUB_URL,
  ISSUES_URL,
  LICENSE_URL,
  PRIVACY_URL,
  RELEASES_URL,
  TERMS_URL,
  WEBSITE_URL,
  privacyUrl,
  releaseChangelogUrl,
  releaseTagUrl,
  termsUrl,
  websiteChangelogUrl,
} from "./external-urls"

describe("external-urls", () => {
  it("points the repo at the real source (not anthropics/claude-code)", () => {
    expect(GITHUB_URL).toBe("https://github.com/cognia-labs/cognia")
  })

  it("points the product website at the public site unless a build names another", () => {
    // Unset in the test environment, so this is the default the public share
    // deployment links its visitors to.
    expect(process.env.NEXT_PUBLIC_WEB_SITE_URL).toBeUndefined()
    expect(WEBSITE_URL).toBe("https://cognia.cn")
  })

  // Legal pages and the in-app docs link hang off this host.
  it("points the docs at the site cognia-docs publishes", () => {
    expect(DOCS_URL).toBe("https://docs.cognia.cn")
    expect(PRIVACY_URL).toBe("https://docs.cognia.cn/en/docs/privacy")
  })

  it("derives sub-URLs from the repo root and public website changelog (A02)", () => {
    expect(ISSUES_URL).toBe(`${GITHUB_URL}/issues`)
    expect(RELEASES_URL).toBe(`${GITHUB_URL}/releases`)
    expect(CHANGELOG_URL).toBe(`${WEBSITE_URL}/changelog`)
    expect(websiteChangelogUrl("en")).toBe(`${WEBSITE_URL}/changelog`)
    expect(websiteChangelogUrl("zh-CN")).toBe(`${WEBSITE_URL}/zh/changelog`)
    expect(releaseChangelogUrl("1.2.0", "en")).toBe(`${WEBSITE_URL}/changelog/v1.2.0`)
    expect(releaseChangelogUrl("v1.2.0", "zh-CN")).toBe(`${WEBSITE_URL}/zh/changelog/v1.2.0`)
    expect(releaseTagUrl("1.2.0")).toBe(`${RELEASES_URL}/tag/v1.2.0`)
    expect(LICENSE_URL).toBe(`${GITHUB_URL}/blob/dev/LICENSE`)
    expect(COMMUNITY_URL).toBe(`${GITHUB_URL}/discussions`)
  })

  it("derives docs-hosted URLs from the docs root with locale awareness", () => {
    expect(PRIVACY_URL).toBe(`${DOCS_URL}/en/docs/privacy`)
    expect(TERMS_URL).toBe(`${DOCS_URL}/en/docs/terms`)
    expect(privacyUrl("zh-CN")).toBe(`${DOCS_URL}/zh/docs/privacy`)
    expect(privacyUrl("en")).toBe(`${DOCS_URL}/en/docs/privacy`)
    expect(termsUrl("zh")).toBe(`${DOCS_URL}/zh/docs/terms`)
    expect(termsUrl("en-US")).toBe(`${DOCS_URL}/en/docs/terms`)
    expect(DOCS_COMPANION_SETUP_URL.startsWith(DOCS_URL)).toBe(true)
  })

  it("uses absolute https URLs everywhere", () => {
    for (const url of [
      DOCS_URL,
      GITHUB_URL,
      ISSUES_URL,
      RELEASES_URL,
      CHANGELOG_URL,
      LICENSE_URL,
      COMMUNITY_URL,
      PRIVACY_URL,
      TERMS_URL,
      DOCS_COMPANION_SETUP_URL,
    ]) {
      expect(url).toMatch(/^https:\/\//)
    }
  })
})
