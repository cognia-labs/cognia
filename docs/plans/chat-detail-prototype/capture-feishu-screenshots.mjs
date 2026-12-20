import { chromium } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const outDir = path.join(root, "docs/plans/chat-detail-prototype")
const shotDir = path.join(outDir, "screenshots")
fs.mkdirSync(shotDir, { recursive: true })

const compareUrl = "file://" + path.join(outDir, "cognia-chat-detail-compare.html")
const replicaUrl = "file://" + path.join(outDir, "cognia-chat-detail-current-replica.html")

const browser = await chromium.launch()
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
})
const page = await context.newPage()

async function hideStudioBar() {
  await page.evaluate(() => {
    const h = document.querySelector(".cmp-header")
    if (h) h.style.display = "none"
    const p = document.querySelector(".proto-bar")
    if (p) p.style.display = "none"
  })
}

async function setCmp(patch, hideBar = true) {
  await page.goto(compareUrl, { waitUntil: "load" })
  await page.evaluate((p) => window.__CMP_SET__(p), patch)
  await page.waitForTimeout(180)
  if (hideBar) await hideStudioBar()
  await page.waitForTimeout(80)
}

// 1. Desktop Tauri Full Main Chat (O1 + O3 + O5 + O6) — Before vs After (Workbench Open)
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: null,
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
  expandedIds: { "fold-m-2": true, "group-m-2": false, "sources-m-2": false },
})
await page.screenshot({ path: path.join(shotDir, "before-01-desktop-full.png") })

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: null,
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
})
await page.screenshot({ path: path.join(shotDir, "after-01-desktop-full.png") })

// 2. Desktop Tauri Top Chrome Close-up (O1 + O5 + O6)
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O1",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
  expandedIds: { "fold-m-2": true, "group-m-2": false },
})
await page.screenshot({
  path: path.join(shotDir, "before-02-chrome-zoom.png"),
  clip: { x: 0, y: 0, width: 1440, height: 320 },
})

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O1",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
})
await page.screenshot({
  path: path.join(shotDir, "after-02-chrome-zoom.png"),
  clip: { x: 0, y: 0, width: 1440, height: 320 },
})

// 2b. Web Browser Shell Top Bar & 3-Column Inline Headers (Before vs After!)
await setCmp({
  viewMode: "before",
  shell: "web",
  scenario: "direct",
  focusedOpt: "O1",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
  expandedIds: { "fold-m-2": true, "group-m-2": false },
})
await page.screenshot({
  path: path.join(shotDir, "before-web-topbar.png"),
  clip: { x: 0, y: 0, width: 1440, height: 360 },
})

await setCmp({
  viewMode: "after",
  shell: "web",
  scenario: "direct",
  focusedOpt: "O1",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: false,
})
await page.screenshot({
  path: path.join(shotDir, "after-web-topbar.png"),
  clip: { x: 0, y: 0, width: 1440, height: 360 },
})

// 3. O2 Streaming + Tool Approval Stack
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "streaming",
  focusedOpt: "O2",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  summaryOpen: false,
})
await page.screenshot({
  path: path.join(shotDir, "before-03-streaming-approval.png"),
  clip: { x: 310, y: 40, width: 1130, height: 836 },
})

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "streaming",
  focusedOpt: "O2",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  afterSummaryDockOpen: false,
})
await page.screenshot({
  path: path.join(shotDir, "after-03-streaming-approval.png"),
  clip: { x: 310, y: 40, width: 1130, height: 836 },
})

// 4. O3 Process Trace + Thinking Markdown vs Compact Process Summary Bar
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O3",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
  expandedIds: { "fold-m-2": true, "reason-m-2": true, "group-m-2": true },
})
await page.screenshot({
  path: path.join(shotDir, "before-04-process-trace.png"),
  clip: { x: 312, y: 40, width: 708, height: 836 },
})

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O3",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: true,
})
await page.screenshot({
  path: path.join(shotDir, "after-04-process-trace.png"),
  clip: { x: 312, y: 40, width: 708, height: 836 },
})

// 5. O4 Adaptive Two-State Summary: Before Floating Overlap vs After Codex-Style 280px Right Sidebar!
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O4",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  summaryOpen: true,
  expandedIds: { "fold-m-2": true, "group-m-2": false },
})
await page.screenshot({ path: path.join(shotDir, "before-05-summary-overlap.png") })

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O4",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  afterSummaryDockOpen: true,
})
await page.screenshot({ path: path.join(shotDir, "after-05-codex-summary-sidebar.png") })

// 5b. O4 State B: When Workbench IS Expanded -> Summary falls back cleanly to Popover Card (NOT a horizontal strip!)
await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: null,
  showPins: false,
  inspectorOpen: false,
  workbenchOpen: true,
  summaryOpen: true,
})
await page.screenshot({ path: path.join(shotDir, "after-05b-workbench-summary-card.png") })

// 6. O8 Sources Citations: Heavy Box vs Codex-Style Citation Pills + Quote Popover
await setCmp({
  viewMode: "before",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O8",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  summaryOpen: false,
  expandedIds: { "fold-m-2": false, "sources-m-2": true },
})
await page.evaluate(() => {
  const el = document.querySelector(".sources-block")
  if (el) el.scrollIntoView({ block: "center" })
})
await page.waitForTimeout(120)
await page.screenshot({
  path: path.join(shotDir, "before-06-sources-heavy.png"),
  clip: { x: 312, y: 40, width: 1128, height: 660 },
})

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  focusedOpt: "O8",
  showPins: true,
  inspectorOpen: false,
  workbenchOpen: false,
  afterSummaryDockOpen: false,
  openPopover: "toolbar-src-m-2",
})
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="after-msg-actions-m-2"]')
  const sc = el?.closest(".message-scroller")
  if (el && sc) {
    const scRect = sc.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    sc.scrollTop += elRect.bottom - scRect.top - Math.round(scRect.height * 0.72)
  }
})
await page.waitForTimeout(120)
await page.screenshot({
  path: path.join(shotDir, "after-06-sources-codex.png"),
  clip: { x: 312, y: 40, width: 1128, height: 660 },
})

// 7. O7 Mobile 390px Dual Phone Frame
await setCmp({
  viewMode: "before",
  scenario: "mobile",
  focusedOpt: "O7",
  showPins: true,
  inspectorOpen: false,
})
await page
  .locator('[data-testid="mobile-shell"]')
  .screenshot({ path: path.join(shotDir, "before-07-mobile.png") })

await setCmp({
  viewMode: "after",
  scenario: "mobile",
  focusedOpt: "O7",
  showPins: true,
  inspectorOpen: false,
})
await page
  .locator('[data-testid="after-mobile-shell"]')
  .screenshot({ path: path.join(shotDir, "after-07-mobile.png") })

// 8. Dark Mode: Ultracode Effort Slider & Clean Codex-Style Summary Dark Full View
await page.goto(replicaUrl, { waitUntil: "load" })
await page.evaluate(() =>
  window.__PROTO_SET__({
    theme: "dark",
    openPopover: "primary:effort-picker",
    protoBarCollapsed: true,
  })
)
await page.waitForTimeout(150)
await page.evaluate(() => {
  const p = document.querySelector(".proto-restore-pill")
  if (p) p.style.display = "none"
})
await page.screenshot({ path: path.join(shotDir, "after-08-dark-effort.png") })

await setCmp({
  viewMode: "after",
  shell: "tauri",
  scenario: "direct",
  theme: "dark",
  focusedOpt: null,
  showPins: false,
  inspectorOpen: false,
  workbenchOpen: false,
  afterSummaryDockOpen: true,
})
await page.screenshot({ path: path.join(shotDir, "after-09-dark-clean.png") })

await browser.close()
console.log("Captured all 19 updated Feishu screenshots cleanly!")
