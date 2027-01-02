import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { require as loadTypeScript } from "tsx/cjs/api"
import tauri from "../../src-tauri/tauri.conf.json" with { type: "json" }
import { connectTauriPage, expect, TauriDebugTimeoutError } from "../tauri/agent-debug-client.mjs"
import { assertExport, resolveFilePath } from "./serve-out.mjs"
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  isDesktopDocument,
  request,
  warmDevFrontend,
  withFreshAgentSandbox,
} from "../tauri/agent-debug.mjs"

const controller = new AbortController()
const options = { signal: controller.signal }

const ACTION_TIMEOUT_MS = 45_000
const STARTUP_TIMEOUT_MS = 90_000
const routes = ["/", "/settings", "/memory", "/source-control"]
const onboarding = new URL("/onboarding", tauri.build.devUrl)

export async function waitForDesktopShell(page, signal, { firstRun = false } = {}) {
  const deadline = performance.now() + STARTUP_TIMEOUT_MS
  const remaining = () => {
    signal?.throwIfAborted()
    const left = deadline - performance.now()
    if (left <= 0) throw new TauriDebugTimeoutError("Desktop startup exceeded its overall deadline")
    return { signal, timeout: Math.min(ACTION_TIMEOUT_MS, left) }
  }
  let needsSetup = firstRun
  let stage
  try {
    for (;;) {
      stage = await page.waitForFunction(
        (previous) => {
          if (document.querySelector('[data-testid="error-page"]')) return "error"
          if (document.querySelector('[data-testid="onboarding-welcome"]')) return "welcome"
          if (document.body?.dataset.appShell === "true") return "ready"
          const current = document.querySelector('[data-slot="boot-screen"]')?.dataset.milestone
          return current && current !== previous ? current : false
        },
        stage,
        { ...remaining(), polling: 250 }
      )
      if (stage === "ready") {
        if (needsSetup) throw new Error("Fresh desktop bypassed onboarding")
        return
      }
      if (stage === "error") throw new Error("Desktop startup reached the error page")
      if (stage === "welcome") {
        if (!needsSetup) throw new Error("Desktop unexpectedly reached onboarding")
        await page.waitForURL(onboarding.href, remaining())
        await page.getByTestId("onboarding-welcome-customise").click(remaining())
        await page.getByTestId("onboarding-scan").waitFor({ ...remaining(), state: "visible" })
        await page.getByTestId("onboarding-skip").click(remaining())
        await page.waitForURL(new URL("/", tauri.build.devUrl).href, remaining())
        needsSetup = false
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof TauriDebugTimeoutError)) throw error
    throw new Error(`Desktop startup stalled at ${stage ?? "document load"}`, { cause: error })
  }
}

export async function prepareDesktop(page, signal, { firstRun = false } = {}) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(STARTUP_TIMEOUT_MS)])
  for (let index = 0; index < routes.length; index += 2) {
    await Promise.all(
      routes.slice(index, index + 2).map(async (route) => {
        const ready = await warmDevFrontend(new URL(route, tauri.build.devUrl).href, {
          timeout: STARTUP_TIMEOUT_MS,
          signal: deadline,
        })
        deadline.throwIfAborted()
        if (!ready) throw new Error(`Desktop route was not ready in time: ${route}`)
      })
    )
  }
  await openDocument(page, "/", signal, { firstRun })
}

export async function openDocument(
  page,
  route,
  signal = controller.signal,
  { firstRun = false } = {}
) {
  if (route === undefined) {
    await page.reload({ signal })
  } else {
    const target = new URL(route, tauri.build.devUrl)
    const deadline = performance.now() + ACTION_TIMEOUT_MS
    if (route !== "/") {
      signal.throwIfAborted()
      try {
        await page.waitForFunction(
          () => {
            const idle = performance
              .getEntriesByName("cognia:desktop-smoke:writes-idle", "mark")
              .at(-1)
            return !!idle && performance.now() - idle.startTime >= 150
          },
          undefined,
          { signal, polling: 100, timeout: 15_000 }
        )
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof TauriDebugTimeoutError)) throw error
        throw new Error("Desktop database writes did not settle before navigation", {
          cause: error,
        })
      }
    }
    signal.throwIfAborted()
    const timeout = deadline - performance.now()
    if (timeout <= 0) throw new TauriDebugTimeoutError("Desktop navigation deadline expired")
    const landed = new URL((await page.goto(route, { signal, timeout })).url)
    const enteredSetup = firstRun && route === "/" && landed.href === onboarding.href
    if (
      landed.origin !== target.origin ||
      (landed.pathname !== target.pathname && !enteredSetup) ||
      [...target.searchParams].some(([key, value]) => landed.searchParams.get(key) !== value)
    )
      throw new Error(`Desktop navigation did not reach ${target.pathname}`)
  }
  await waitForDesktopShell(page, signal, { firstRun })
}

async function checkMenu(page, enabled) {
  const attach = page.getByTestId("composer-attach-menu")
  const failure = page.getByTestId("error-page")
  await attach.or(failure).waitFor(options)
  if (await failure.isVisible(options)) {
    const category = await failure.getAttribute("data-category", options)
    throw new Error(`Desktop app error before composer opened (${category ?? "unknown"})`)
  }
  await attach.click(options)
  await expect(attach).toHaveAttribute("aria-expanded", "true", options)
  await expect(page.getByRole("button", { name: /^(Upload files|上传文件)$/ })).toBeVisible(options)
  const capabilities = await page.evaluate(
    () => window.__TAURI_INTERNALS__.invoke("region_picker_capabilities"),
    undefined,
    options
  )
  assert.equal(capabilities.platformSupported, true)
  assert.equal(capabilities.rollout.enabled, enabled)
  assert.equal(capabilities.supported, enabled)
  const capture = page.getByRole("button", { name: /^(Capture screen region|框选屏幕区域)$/ })
  if (enabled) await expect(capture).toBeVisible(options)
  else {
    await expect(capture).toHaveCount(0, options)
    await expect(attach).toHaveAttribute("aria-expanded", "true", options)
  }
  await page.keyboard.press("Escape", options)
  await expect(attach).toHaveAttribute("aria-expanded", "false", options)
}

async function checkMemoryPersistence(page) {
  await page.getByRole("button", { name: /^(More|更多)$/ }).click(options)
  await page.getByRole("button", { name: /^(Memory|记忆)$/ }).click(options)
  await page.waitForURL(/\/memory(?:\/|\?|$)/, options)
  const rows = page.getByTestId("memory-row")
  const add = async (text) => {
    await page.getByTestId("memory-add-button").click(options)
    const dialog = page
      .getByRole("dialog", { name: /^(Add memory|新增记忆)$/ })
      .and(page.locator('[data-state="open"]'))
    const input = dialog.getByRole("textbox", { name: /^(Memory|记忆内容)$/ })
    const save = dialog.getByRole("button", { name: /^(Add memory|新增记忆)$/ })
    await expect(save).toBeDisabled(options)
    await input.fill(text, options)
    await save.click(options)
    await expect(dialog).toBeHidden(options)
    const row = rows.filter({ hasText: text })
    await expect(row).toBeVisible(options)
    return row
  }

  const kept = await add("The reference map is in the blue folder")
  await openDocument(page)
  await expect(kept).toBeVisible(options)
  const removed = await add("Draft notices use amber paper")
  await openDocument(page)
  await expect(kept).toBeVisible(options)
  await expect(removed).toBeVisible(options)
  await removed.hover(options)
  await removed.getByTestId("memory-row-more").click(options)
  await page.getByTestId("memory-row-delete").click(options)
  const confirm = page.getByRole("alertdialog").getByRole("button", { name: /^(Delete|删除)$/ })
  await confirm.click(options)
  await expect(removed).toHaveCount(0, options)
  await openDocument(page)
  await expect(kept).toBeVisible(options)
  await expect(removed).toHaveCount(0, options)
}

async function openSettingsSection(page, name, section) {
  await page.getByTestId("guild-open-settings").click(options)
  await page.waitForURL(/\/settings(?:\/|\?|$)/, options)
  await expect(page.getByTestId("settings-back")).toBeVisible(options)
  const item = page.getByRole("button", { name })
  await expect(item).toBeVisible(options)
  await item.click(options)
  await page.waitForURL(section, options)
}

async function checkPetDnd(page) {
  await openSettingsSection(page, /^(Pet|Desktop pet|桌宠)$/, /[?&]section=pet(?:&|$)/)
  await expect(page.getByTestId("pet-pane-body")).toHaveAttribute("data-pane", "pet", options)
  await page.getByRole("button", { name: /^(Do not disturb|勿扰)/ }).click(options)
  await page.waitForURL(/[?&]petPane=dnd(?:&|$)/, options)
  await openDocument(page)
  const start = page.getByTestId("pet-dnd-preset-halfHour")
  const active = page.getByTestId("pet-dnd-active")
  await expect(start).toBeEnabled(options)
  await expect(active).toHaveCount(0, options)
  await start.click(options)
  await expect(active).toBeVisible(options)
  await openDocument(page)
  await active.getByRole("button", { name: /^(End now|立即结束)$/ }).click(options)
  await expect(active).toHaveCount(0, options)
  await openDocument(page)
  await expect(start).toBeEnabled(options)
  await expect(active).toHaveCount(0, options)
}

const { checkDesktopStaging } = loadTypeScript(
  "../../tests/e2e/helpers/source-control-repo.ts",
  import.meta.url
)
const {
  desktopBuildLimits,
  desktopBuildTimeout,
  isolatedDesktopEnvironment,
  lowerLocalTestPriority,
} = loadTypeScript("./playwright-options.ts", import.meta.url)

export async function verifyDesktopExport(
  env,
  out = fileURLToPath(new URL("../../out", import.meta.url))
) {
  if (env.PLAYWRIGHT_STATIC !== "1") return
  assertExport(out)
  for (const route of [...routes, onboarding.pathname]) {
    const file = await resolveFilePath(out, route)
    if (!file) {
      throw new Error(`Missing desktop route ${route} in ${out}. Run pnpm test:e2e:build first.`)
    }
    if (!isDesktopDocument(await readFile(file, "utf8"))) {
      throw new Error(`Invalid desktop route ${route} in ${out}. Run pnpm test:e2e:build first.`)
    }
  }
}

export function desktopSmokeOptions(parent = process.env) {
  return {
    ...options,
    nativeSmoke: true,
    timeout: desktopBuildTimeout(parent, DEFAULT_LAUNCH_TIMEOUT_MS),
    env: {
      ...isolatedDesktopEnvironment(parent),
      ...desktopBuildLimits(parent),
      NEXT_PUBLIC_COGNIA_BOOT_PROFILE: parent.NEXT_PUBLIC_COGNIA_BOOT_PROFILE ?? "eager",
    },
  }
}

async function checkSourceControl(page) {
  const open = async (route) => {
    if (route !== "/") return openDocument(page, route)
    await page.getByRole("button", { name: /^(Conversations|对话)$/ }).click(options)
    await page.waitForURL(new URL("/", tauri.build.devUrl).href, options)
  }
  await checkDesktopStaging(page, { open, reload: () => openDocument(page) }, options)
}

export function assertBackgroundWindows({ windows, backgroundFocusTaken }) {
  assert.equal(backgroundFocusTaken, false, "Background focus check missing or focus was taken")
  assert.ok(
    windows.some((win) => win.label === "main"),
    "Missing background main window"
  )
  for (const win of windows) {
    if (win.visible !== false || win.focused !== false)
      throw new Error(`Desktop window did not stay in the background: ${win.label}`)
  }
}

async function checkDesktop(endpoint, health) {
  assert.equal(health.agentDebug, true)
  assert.equal(health.helper.version, 3)
  const checkWindows = async () => {
    assertBackgroundWindows(await request("/api/dev/agent/windows", { endpoint, ...options }))
  }
  await checkWindows()
  const page = connectTauriPage({ endpoint, defaultTimeout: ACTION_TIMEOUT_MS })
  await prepareDesktop(page, controller.signal, { firstRun: process.env.PLAYWRIGHT_STATIC === "1" })
  await checkWindows()
  const toggle = page.locator("#region-picker-enabled")
  const back = page.getByTestId("settings-back")
  const openSettings = async () => {
    await openSettingsSection(page, /^(Desktop|桌面)$/, /[?&]section=desktop(?:&|$)/)
    await expect(toggle).toBeVisible(options)
  }
  const defaults = page
    .locator('[data-setting-id="region-picker"]')
    .getByRole("button", { name: /^(Use defaults|恢复默认)$/ })

  await checkMenu(page, true)
  const composer = page.getByTestId("welcome-composer").getByRole("textbox")
  const draft = "Check the map before leaving\nBring a compass"
  await expect(composer).toHaveValue("", options)
  await composer.fill(draft, options)
  await expect(composer).toHaveValue(draft, options)
  await openSettings()
  await expect(toggle).toHaveAttribute("aria-checked", "true", options)
  await toggle.click(options)
  await expect(toggle).toHaveAttribute("aria-checked", "false", options)
  await expect(defaults).toBeEnabled(options)
  await back.click(options)
  await checkMenu(page, false)
  await expect(composer).toHaveValue(draft, options)
  await openDocument(page)
  await checkWindows()
  await checkMenu(page, false)
  await expect(composer).toHaveValue(draft, options)
  await composer.fill("", options)
  await expect(composer).toHaveValue("", options)

  await openSettings()
  await expect(toggle).toHaveAttribute("aria-checked", "false", options)
  await defaults.click(options)
  await expect(toggle).toHaveAttribute("aria-checked", "true", options)
  await expect(defaults).toHaveCount(0, options)
  await back.click(options)
  await checkMenu(page, true)
  console.log("Region capture preference restored. Checking saved memories.")
  await checkMemoryPersistence(page)
  console.log("Memory creation and deletion persisted. Checking pet quiet time.")
  await checkPetDnd(page)
  console.log("Checking Git staging across a reload in a disposable repository.")
  await checkSourceControl(page)
  await checkMenu(page, true)
  await expect(composer).toHaveValue("", options)
  await checkWindows()
}

function cancel() {
  controller.abort(new Error("Native desktop smoke interrupted"))
}
if (import.meta.main) {
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  try {
    const launch = desktopSmokeOptions()
    lowerLocalTestPriority(launch.env)
    await verifyDesktopExport(launch.env)
    await withFreshAgentSandbox(checkDesktop, launch)
    controller.signal.throwIfAborted()
    console.log("Native desktop drafts, preferences, memory, pet quiet time and Git checks passed.")
  } finally {
    process.off("SIGINT", cancel)
    process.off("SIGTERM", cancel)
  }
}
