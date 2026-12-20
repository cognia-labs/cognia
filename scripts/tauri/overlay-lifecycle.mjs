#!/usr/bin/env node
// Run against a fresh, fully loaded agent-debug --sandbox --no-watch session.
// No captures, provider requests, or real user preferences.
import assert from "node:assert/strict"
import { readFile, realpath } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { connectTauriPage } from "./agent-debug-client.mjs"
import { loadEndpoint, reconcileDebugSession, request } from "./agent-debug.mjs"

const session = JSON.parse(await readFile(".cache/tauri-agent-debug/session.json", "utf8"))
assert.ok(session.sessionId && session.sandbox && !session.nativeSmoke, "requires --sandbox")
const endpoint = loadEndpoint()
const health = await request("/api/dev/agent/health", { endpoint })
reconcileDebugSession(session, health, endpoint, await realpath("."))
assert.ok(!health.sharedMode, "requires a dedicated session")
const main = connectTauriPage({ endpoint })
assert.equal((await main.capabilities()).apiVersion, 3)

const invoke = (command, args = {}, page = main) =>
  page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), {
    command,
    args,
  })
const visible = (label) =>
  main.waitForWindow((window) => window.label === label && window.visible, { timeout: 30000 })
const listed = async (label) => (await main.listWindows()).find((window) => window.label === label)
async function removed(label, timeout = 3000) {
  const start = Date.now()
  while (await listed(label)) {
    assert.ok(Date.now() - start < timeout, label + " was retained")
    await sleep(200)
  }
  console.log(label, "removed after", Date.now() - start, "ms")
}

for (const label of ["island", "usage-dock", "chat-copilot", "tray-panel"]) {
  assert.equal(await listed(label), undefined, "requires a fresh sandbox")
}
assert.ok((await listed("pet"))?.visible, "requires the default desktop pet")
const initial = (await main.snapshot()).documentId

// A disabled picker should leave no prewarmed renderer. Restore the exact
// preference override, including the distinction between unset and true.
const picker = await invoke("region_picker_capabilities")
if (await listed("region-picker")) {
  const preferences = picker.rollout.preferences
  try {
    await invoke("region_picker_set_preferences", {
      preferences: { ...preferences, enabled: false },
    })
    await removed("region-picker")
  } finally {
    await invoke("region_picker_set_preferences", { preferences })
  }
  await main.waitForWindow((w) => w.label === "region-picker" && !w.visible, { timeout: 15000 })
}

for (const label of ["usage-dock", "chat-copilot"]) {
  const prefix = label.replace("-", "_")
  for (let round = 0; round < 2; round++) {
    const start = Date.now()
    try {
      await invoke(prefix + "_open", label === "chat-copilot" ? { anchor: null } : {})
      const page = await visible(label)
      await page.waitForFunction(
        () => Boolean(document.documentElement.dataset.petOverlay),
        undefined,
        {
          timeout: 15000,
        }
      )
      console.log(label, "renderer ready after", Date.now() - start, "ms")
    } finally {
      await invoke(prefix + "_close")
    }
    await removed(label)
  }
}

await invoke("open_island_window", { opts: null })
const island = await visible("island")
try {
  await invoke("island_set_reply_pending", { pending: true }, island)
  await invoke("close_island_window")
  await sleep(3000)
  assert.equal((await listed("island"))?.visible, false, "draft lost")
} finally {
  await invoke("island_set_reply_pending", { pending: false }, island)
}
await removed("island", 6000)

// The tray panel releases its hidden window after a 30 s grace. Reopen and
// dismiss it again to create overlapping timers. Blur can hide a visible
// panel at any time, so assert the document outlives the first timer while
// hidden and disappears only after the second one expires.
await invoke("open_tray_panel")
const trayPanelId = (await (await visible("tray-panel")).snapshot()).documentId
await invoke("close_tray_panel")
await sleep(10000)
await invoke("open_tray_panel")
assert.equal((await (await visible("tray-panel")).snapshot()).documentId, trayPanelId)
await invoke("close_tray_panel")
await sleep(21500)
assert.equal((await listed("tray-panel"))?.visible, false, "first hide retired the newer panel")
assert.equal((await main.window("tray-panel").snapshot()).documentId, trayPanelId)
await removed("tray-panel", 35000)
assert.equal((await main.snapshot()).documentId, initial, "main reloaded during the check")
console.log("Overlay lifecycle checks passed")
