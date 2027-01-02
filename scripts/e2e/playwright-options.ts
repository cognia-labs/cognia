import { constants, devNull, getPriority, setPriority } from "node:os"
import type { FullConfig } from "@playwright/test"

const isCI = Boolean(process.env.CI)

export const prioritySetup = "./scripts/e2e/playwright-options.ts"

export default function configureLocalRunner(config: FullConfig) {
  if (!config.filteredProjects.some(({ use }) => use.headless === false)) {
    lowerLocalTestPriority()
  }
}

export function lowerLocalTestPriority(env: NodeJS.ProcessEnv = process.env) {
  if (
    env.CI ||
    (env.PWDEBUG && env.PWDEBUG !== "0" && env.PWDEBUG !== "false") ||
    env.CHAT_PERF_BENCH === "1" ||
    env.PLAYWRIGHT_KEEP_PRIORITY === "1"
  ) {
    return
  }
  try {
    const priority = constants.priority.PRIORITY_BELOW_NORMAL
    if (getPriority() < priority) setPriority(0, priority)
  } catch (error) {
    console.warn("[e2e] Could not lower local test priority", error)
  }
}

export function testServerPort(env: NodeJS.ProcessEnv = process.env) {
  return Number(env.PLAYWRIGHT_PORT ?? (env.PLAYWRIGHT_STATIC === "1" ? 3317 : 3000))
}

const desktopOverrides = new Set([
  "COGNIA_DEV_KEYCHAIN",
  "COGNIA_MASTER_KEY",
  "COGNIA_MASTER_KEY_FILE",
  "COGNIA_MASTER_KEY_DIR",
  "COGNIA_MASTER_KEY_SOURCE",
  "ANTHROPIC_AUTH_TOKEN",
  "E2E_ANTHROPIC_CONTROL_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
])

export function isolatedDesktopEnvironment(
  parent: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env = { ...parent }
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase()
    if (name.startsWith("GIT_") || desktopOverrides.has(name)) delete env[key]
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  }
}

export function desktopBuildLimits(env: NodeJS.ProcessEnv) {
  if (env.CI) return {}
  return {
    CARGO_BUILD_JOBS: env.CARGO_BUILD_JOBS ?? "1",
    RAYON_NUM_THREADS: env.RAYON_NUM_THREADS ?? "2",
  }
}

export function desktopBuildTimeout(env: NodeJS.ProcessEnv, fallback: number) {
  const timeout = Number(env.PLAYWRIGHT_TAURI_BUILD_TIMEOUT ?? fallback)
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error("PLAYWRIGHT_TAURI_BUILD_TIMEOUT must be between 1 and 2147483647 milliseconds")
  }
  return timeout
}

export const failureCapture = {
  headless: true,
  screenshot: "only-on-failure",
  trace: isCI || process.env.PLAYWRIGHT_FULL_TRACE === "1" ? "retain-on-failure" : "off",
} as const

export const failureVideo =
  isCI || process.env.PLAYWRIGHT_VIDEO === "1" ? "retain-on-failure" : "off"
