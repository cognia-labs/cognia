/**
 * Source Verification Module
 *
 * Domain-based heuristic verification and user-configured domain policy
 * (blockedDomains, trustedDomains, optional low-credibility filtering).
 *
 * Importantly, heuristic scores are advisory badges and optional thresholds —
 * they NEVER override the search engine's relevance ordering.
 */

import type { CredibilityLevel, SearchResult, SourceType, SourceVerificationMode } from "./types"
import { domainWithin, extractNormalizedHost, normalizeSearchDomain } from "./search-constants"

export type { CredibilityLevel, SourceType }

export interface SourceVerificationResult {
  url: string
  domain: string
  credibilityLevel: CredibilityLevel
  credibilityScore: number
  sourceType: SourceType
  isHttps: boolean
  userTrusted?: boolean
  trustIndicators: string[]
  warningIndicators: string[]
}

export interface VerifySourceOptions {
  trustedDomains?: readonly string[]
}

const TRUSTED_DOMAINS: Record<SourceType, string[]> = {
  government: [
    "gov",
    "gov.uk",
    "gov.cn",
    "gov.au",
    "gov.ca",
    "gov.in",
    "europa.eu",
    "un.org",
    "who.int",
    "cdc.gov",
    "nih.gov",
    "fda.gov",
    "nasa.gov",
    "noaa.gov",
    "state.gov",
  ],
  academic: [
    "edu",
    "ac.uk",
    "edu.cn",
    "edu.au",
    "edu.sg",
    "arxiv.org",
    "pubmed.gov",
    "scholar.google.com",
    "jstor.org",
    "nature.com",
    "science.org",
    "ieee.org",
    "springer.com",
    "wiley.com",
    "elsevier.com",
    "researchgate.net",
    "academia.edu",
  ],
  news: [
    "reuters.com",
    "apnews.com",
    "bbc.com",
    "bbc.co.uk",
    "nytimes.com",
    "washingtonpost.com",
    "theguardian.com",
    "economist.com",
    "wsj.com",
    "ft.com",
    "bloomberg.com",
    "cnn.com",
    "npr.org",
    "pbs.org",
    "abc.net.au",
    "dw.com",
    "france24.com",
    "aljazeera.com",
  ],
  encyclopedia: ["wikipedia.org", "britannica.com", "encyclopedia.com", "scholarpedia.org"],
  official: [
    "microsoft.com",
    "apple.com",
    "google.com",
    "github.com",
    "gitlab.com",
    "mozilla.org",
    "linux.org",
    "python.org",
    "nodejs.org",
    "rust-lang.org",
    "golang.org",
  ],
  social: [
    "twitter.com",
    "x.com",
    "facebook.com",
    "instagram.com",
    "linkedin.com",
    "tiktok.com",
    "youtube.com",
  ],
  blog: ["medium.com", "substack.com", "wordpress.com", "blogger.com", "dev.to", "hashnode.dev"],
  forum: ["reddit.com", "stackoverflow.com", "stackexchange.com", "quora.com", "discourse.org"],
  ecommerce: ["amazon.com", "ebay.com", "alibaba.com", "aliexpress.com", "shopify.com", "etsy.com"],
  unknown: [],
}

const WELL_KNOWN_DOMAINS = [
  "github.com",
  "stackoverflow.com",
  "wikipedia.org",
  "mozilla.org",
  "w3.org",
  "ietf.org",
]

const SUSPICIOUS_PATTERNS: RegExp[] = [
  /\d{5,}/,
  /free.*download/i,
  /download.*free/i,
  /click.*here/i,
  /best.*deals/i,
  /cheap.*online/i,
  /-{3,}/,
  /\.(tk|ml|ga|cf|gq)$/i,
]

// Match only real TLD / country-code SLD endings — never arbitrary substrings
// like `fake.gov.attacker.com` or `evil.edu.phishing.xyz`.
const GOV_TLD_RE = /(?:^|\.)gov(?:\.[a-z]{2})?$/
const EDU_TLD_RE = /(?:^|\.)(?:edu(?:\.[a-z]{2})?|ac\.[a-z]{2})$/

export function extractDomain(url: string): string {
  return (
    extractNormalizedHost(url) ??
    url
      .trim()
      .toLowerCase()
      .replace(/^www\./, "")
      .replace(/\.+$/, "")
  )
}

export function getRootDomain(domain: string): string {
  const clean = domain.trim().toLowerCase().replace(/\.+$/, "")
  const parts = clean.split(".")
  if (parts.length <= 2) return clean

  const specialTLDs = ["co", "gov", "ac", "org", "edu", "net", "com"]
  if (parts.length >= 3 && specialTLDs.includes(parts[parts.length - 2])) {
    return parts.slice(-3).join(".")
  }

  return parts.slice(-2).join(".")
}

export function determineSourceType(domain: string): SourceType {
  const clean = domain.trim().toLowerCase().replace(/\.+$/, "")
  const rootDomain = getRootDomain(clean)

  for (const [type, domains] of Object.entries(TRUSTED_DOMAINS) as [SourceType, string[]][]) {
    for (const trustedDomain of domains) {
      if (
        clean === trustedDomain ||
        clean.endsWith(`.${trustedDomain}`) ||
        rootDomain === trustedDomain ||
        rootDomain.endsWith(`.${trustedDomain}`)
      ) {
        return type
      }
    }
  }

  if (GOV_TLD_RE.test(clean)) return "government"
  if (EDU_TLD_RE.test(clean)) return "academic"

  return "unknown"
}

export function calculateCredibilityScore(
  domain: string,
  sourceType: SourceType,
  isHttps: boolean
): number {
  let score = 50

  const typeScores: Record<SourceType, number> = {
    government: 30,
    academic: 28,
    news: 20,
    encyclopedia: 25,
    official: 22,
    social: -5,
    blog: 5,
    forum: 10,
    ecommerce: 0,
    unknown: 0,
  }

  score += typeScores[sourceType]

  if (isHttps) {
    score += 10
  } else {
    score -= 20
  }

  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(domain)) {
      score -= 15
    }
  }

  if (domain.length > 30) score -= 5
  if (domain.length > 50) score -= 10

  const subdomainCount = domain.split(".").length - 2
  if (subdomainCount > 2) {
    score -= subdomainCount * 3
  }

  return Math.max(0, Math.min(100, score))
}

export function getCredibilityLevel(score: number): CredibilityLevel {
  if (score >= 75) return "high"
  if (score >= 50) return "medium"
  if (score >= 25) return "low"
  return "unknown"
}

export function getTrustIndicators(
  domain: string,
  sourceType: SourceType,
  isHttps: boolean
): string[] {
  const indicators: string[] = []

  if (isHttps) indicators.push("Secure HTTPS connection")

  if (sourceType === "government") {
    indicators.push("Official government source")
  } else if (sourceType === "academic") {
    indicators.push("Academic/research institution")
  } else if (sourceType === "news") {
    indicators.push("Established news organization")
  } else if (sourceType === "encyclopedia") {
    indicators.push("Reference/encyclopedia source")
  } else if (sourceType === "official") {
    indicators.push("Official organization website")
  }

  if (domainWithin(domain, WELL_KNOWN_DOMAINS)) {
    indicators.push("Well-established platform")
  }

  return indicators
}

export function getWarningIndicators(
  domain: string,
  sourceType: SourceType,
  isHttps: boolean
): string[] {
  const warnings: string[] = []

  if (!isHttps) warnings.push("Not using secure HTTPS connection")
  if (sourceType === "unknown") warnings.push("Unknown or unverified source type")
  if (sourceType === "social") warnings.push("Social media content - verify independently")
  if (sourceType === "blog") warnings.push("Personal blog - may contain opinions")
  if (sourceType === "forum") warnings.push("Forum content - verify with official sources")

  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(domain)) {
      warnings.push("Domain contains suspicious patterns")
      break
    }
  }

  if (domain.split(".").length > 4) {
    warnings.push("Unusually complex domain structure")
  }

  return warnings
}

export function verifySource(
  url: string,
  options: VerifySourceOptions = {}
): SourceVerificationResult {
  const domain = extractDomain(url)
  const isHttps = url.toLowerCase().startsWith("https://")
  const sourceType = determineSourceType(domain)
  const trustedList = options.trustedDomains ?? []
  const userTrusted = trustedList.length > 0 && domainWithin(domain, trustedList)
  const credibilityScore = userTrusted
    ? 100
    : calculateCredibilityScore(domain, sourceType, isHttps)
  const trustIndicators = getTrustIndicators(domain, sourceType, isHttps)
  if (userTrusted) trustIndicators.unshift("User-trusted domain")

  return {
    url,
    domain,
    credibilityLevel: getCredibilityLevel(credibilityScore),
    credibilityScore,
    sourceType,
    isHttps,
    ...(userTrusted ? { userTrusted: true } : {}),
    trustIndicators,
    warningIndicators: userTrusted ? [] : getWarningIndicators(domain, sourceType, isHttps),
  }
}

export function verifySearchResults(
  results: SearchResult[],
  options: VerifySourceOptions = {}
): SourceVerificationResult[] {
  return results.map((result) => verifySource(result.url, options))
}

export interface SourceVerificationPolicy {
  enabled: boolean
  /** Legacy persisted field: `"disabled"` turns filtering off even if `enabled` is true. */
  mode?: SourceVerificationMode
  trustedDomains?: string[]
  blockedDomains?: string[]
  minimumCredibilityScore?: number
  autoFilterLowCredibility?: boolean
}

/**
 * Apply the host-configurable source policy through one framework-agnostic
 * seam while preserving the search provider's relevance ordering.
 *
 * UI settings use a 0-1 minimum score; legacy callers using 0-100 are
 * accepted as-is. User-trusted domains are always retained when
 * `autoFilterLowCredibility` is enabled (unless explicitly blocked).
 */
export function applySourceVerificationPolicy(
  results: SearchResult[],
  policy: SourceVerificationPolicy | undefined
): SearchResult[] {
  if (!policy?.enabled || policy.mode === "disabled" || results.length === 0) return results

  const blockedDomains = (policy.blockedDomains ?? [])
    .map(normalizeSearchDomain)
    .filter((domain): domain is string => domain !== null)
  const trustedDomains = (policy.trustedDomains ?? [])
    .map(normalizeSearchDomain)
    .filter((domain): domain is string => domain !== null)

  let filtered =
    blockedDomains.length === 0
      ? results
      : results.filter((result) => !domainWithin(extractDomain(result.url), blockedDomains))

  if (policy.autoFilterLowCredibility) {
    const configuredMinimum = policy.minimumCredibilityScore ?? 0
    const minimumScore = configuredMinimum <= 1 ? configuredMinimum * 100 : configuredMinimum
    filtered = filtered.filter(
      (result) => verifySource(result.url, { trustedDomains }).credibilityScore >= minimumScore
    )
  }

  return filtered
}
