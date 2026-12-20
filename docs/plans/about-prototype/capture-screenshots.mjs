import { chromium } from "@playwright/test"
import path from "node:path"
import fs from "node:fs"

const root = process.cwd()
const baseDir = path.join(root, "docs/plans/about-prototype")
const shotDir = path.join(baseDir, "screenshots")
fs.mkdirSync(shotDir, { recursive: true })

const replicaUrl = "file://" + path.join(baseDir, "cognia-about-current-replica.html")
const redesignUrl = "file://" + path.join(baseDir, "cognia-about-redesign-prototype.html")

const browser = await chromium.launch()
const context = await browser.newContext({
  viewport: { width: 1360, height: 920 },
  deviceScaleFactor: 2,
})
const page = await context.newPage()

async function shot(url, statePatch, file, opts = {}) {
  await page.setViewportSize(opts.viewport || { width: 1360, height: 920 })
  await page.goto(url, { waitUntil: "load" })
  await page.evaluate((patch) => window.__PROTO_SET__(patch), statePatch)
  await page.waitForTimeout(150)
  if (opts.scrollY) {
    await page.evaluate((y) => window.scrollTo(0, y), opts.scrollY)
    await page.waitForTimeout(100)
  }
  if (opts.selector) {
    await page
      .locator(opts.selector)
      .first()
      .screenshot({ path: path.join(shotDir, file) })
  } else {
    await page.screenshot({ path: path.join(shotDir, file), fullPage: Boolean(opts.fullPage) })
  }
  console.log("Captured", file)
}

// 1. Desktop About (Top)
await shot(
  replicaUrl,
  { tab: "desktop", desktopOs: "macos", showPins: true, lang: "zh", theme: "light" },
  "before-1-desktop-about.png"
)
await shot(
  redesignUrl,
  { tab: "desktop-mac", showFixPins: true, lang: "zh", theme: "light" },
  "after-1-desktop-about.png"
)

// 2. Desktop About (Lower: What's New + Resources + Legal)
await shot(
  replicaUrl,
  {
    tab: "desktop",
    desktopOs: "macos",
    showPins: true,
    depsOpen: true,
    lang: "zh",
    theme: "light",
  },
  "before-2-desktop-lower.png",
  { scrollY: 1180 }
)
await shot(
  redesignUrl,
  { tab: "desktop-mac", showFixPins: true, depsOpen: true, lang: "zh", theme: "light" },
  "after-2-desktop-lower.png",
  { scrollY: 760 }
)

// 2b. Legal & Open-Source Dependencies
await shot(
  replicaUrl,
  {
    tab: "desktop",
    desktopOs: "macos",
    showPins: true,
    depsOpen: true,
    lang: "zh",
    theme: "light",
  },
  "before-2b-legal.png",
  { scrollY: 1780 }
)
await shot(
  redesignUrl,
  {
    tab: "desktop-mac",
    showFixPins: true,
    depsOpen: true,
    depTab: "rust",
    lang: "zh",
    theme: "light",
  },
  "after-2b-legal.png",
  { scrollY: 1420 }
)

// 3. Web Preview About
await shot(
  replicaUrl,
  { tab: "web", pwaStatus: "installable", showPins: true, lang: "zh", theme: "light" },
  "before-3-web-about.png",
  { scrollY: 660 }
)
await shot(
  redesignUrl,
  { tab: "web", pwaWaiting: true, showFixPins: true, lang: "zh", theme: "light" },
  "after-3-web-about.png",
  { scrollY: 160 }
)

// 4. Diagnostics PII Leak vs Redacted Preview
await shot(
  replicaUrl,
  { tab: "desktop", modalRawDiag: true, showPins: true, lang: "zh", theme: "light" },
  "before-4-pii-leak.png"
)
await shot(
  redesignUrl,
  { tab: "desktop-mac", modalRedacted: true, showFixPins: true, lang: "zh", theme: "light" },
  "after-4-pii-redacted.png"
)

// 5. Update Split vs Unified Win/Linux Dark Mode
await shot(
  replicaUrl,
  { tab: "updates", updateDemo: "available", showPins: true, lang: "zh", theme: "light" },
  "before-5-update-split.png"
)
await shot(
  redesignUrl,
  { tab: "desktop-win", showFixPins: true, lang: "zh", theme: "dark" },
  "after-5-desktop-win-dark.png"
)

// 6. Mobile /me Hub
await shot(
  replicaUrl,
  { tab: "mobile", mobileRoute: "me", showPins: true, lang: "zh", theme: "light" },
  "before-6-mobile-me.png",
  { viewport: { width: 880, height: 860 } }
)
await shot(
  redesignUrl,
  { tab: "mobile", mobileRoute: "me", showFixPins: true, lang: "zh", theme: "light" },
  "after-6-mobile-me.png",
  { viewport: { width: 880, height: 860 } }
)

// 7. Mobile /me/about & /me/help vs Mobile Native About
await shot(
  replicaUrl,
  { tab: "mobile", mobileRoute: "about", showPins: true, lang: "zh", theme: "light" },
  "before-7a-mobile-about.png",
  { viewport: { width: 880, height: 860 } }
)
await shot(
  replicaUrl,
  { tab: "mobile", mobileRoute: "help", showPins: true, lang: "zh", theme: "light" },
  "before-7b-mobile-help-mit.png",
  { viewport: { width: 880, height: 860 } }
)
await shot(
  redesignUrl,
  { tab: "mobile", mobileRoute: "about", showFixPins: true, lang: "zh", theme: "light" },
  "after-7-mobile-about.png",
  { viewport: { width: 880, height: 860 } }
)

// 8. Native Entrypoints & Desktop Duplication
await shot(
  replicaUrl,
  { tab: "native", showPins: true, lang: "zh", theme: "light" },
  "before-8-native-dup.png",
  { viewport: { width: 1240, height: 680 } }
)
await shot(
  redesignUrl,
  { tab: "native", showFixPins: true, lang: "zh", theme: "light" },
  "after-8-native-synced.png",
  { viewport: { width: 1240, height: 640 } }
)

await browser.close()
console.log("All screenshots captured successfully!")
