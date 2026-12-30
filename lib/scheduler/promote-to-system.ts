/**
 * Promote an app-level scheduled task to the OS scheduler
 * (Windows Task Scheduler / launchd / systemd) — "wake + delegate" semantics
 * (spec `docs/superpowers/specs/2026-08-16-scheduler-host-neutral-design.md`, C).
 *
 * The OS timer never runs the task's payload itself. It fires an `open_url`
 * action for the app's deep link
 *
 *   cognia://scheduler/task/<taskId>?run=<token>
 *
 * which launches (or focuses) the Cognia desktop app; the deep-link handler
 * verifies `token` against the task's stored promotion record and runs the
 * task through the normal scheduler execution path. That makes EVERY task
 * type promotable with one uniform behaviour, instead of the previous
 * per-type mapping onto CLI subcommands that did not exist.
 *
 * Still not promotable:
 *   - `event` triggers (no OS equivalent) — and deprecated task types;
 *   - cron grammar the OS backend cannot express (seconds field, macros,
 *     `L`/`#`, and on launchd steps/ranges/lists) — rejected with a reason,
 *     never approximated (ADR-0079 §6).
 *
 * The token is a per-promotion secret so an arbitrary web page linking to
 * `cognia://scheduler/task/<id>` can only navigate, never execute.
 */

import type { ScheduledTask } from "@/types/scheduler"
import type {
  CreateSystemTaskInput,
  SystemTask,
  SystemTaskTrigger,
  SystemTaskAction,
} from "@cognia/plugin-contract/types/scheduler/system-scheduler"
import { validateCronExpression } from "./cron-parser"
import { calculateNextRunTime } from "./lifecycle-plan"
import { parseSchedulerTaskLink } from "./page-query"
import { isDeprecatedTaskType } from "./host-support"
import { isValidTimezone } from "./trigger-normalizer"

/** Trigger types that can be mapped to system triggers */
export const PROMOTABLE_TRIGGER_TYPES: ReadonlySet<string> = new Set(["cron", "interval", "once"])

/** Tag every promoted OS task carries so the unified list can link it back. */
export const PROMOTED_TASK_TAG = "cognia-promoted"
const APP_TASK_TAG = "cognia-task:"

export function normalizedSystemTaskId(id: string): string {
  return /^\\?cognia_/i.test(id) ? id.replace(/^\\/, "").toLowerCase() : id
}

export function promotedAppTaskId(task: Pick<SystemTask, "tags">): string | undefined {
  if (!task.tags.includes(PROMOTED_TASK_TAG)) return undefined
  return (
    task.tags.find((tag) => tag.startsWith(APP_TASK_TAG))?.slice(APP_TASK_TAG.length) || undefined
  )
}

export interface PromoteResult {
  promotable: boolean
  reason?: string
  input?: CreateSystemTaskInput
  /** The wake-up token embedded in `input.action.url` (store it on the task). */
  token?: string
}

/** Deep link the OS timer opens; the desktop handler runs the task iff `token` matches. */
export function buildPromotionWakeUrl(taskId: string, token: string): string {
  return `cognia://scheduler/task/${encodeURIComponent(taskId)}?run=${encodeURIComponent(token)}`
}

/** 32 random bytes as base64url — URL-safe, no padding. */
export function generatePromotionToken(rng: (bytes: Uint8Array) => void = fillRandom): string {
  const bytes = new Uint8Array(32)
  rng(bytes)
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  const base64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64")
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

function fillRandom(bytes: Uint8Array): void {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes)
    return
  }
  throw new Error("secure random source unavailable; cannot mint a promotion token")
}

/**
 * Constant-time-ish comparison of the deep-link token against the stored one
 * (lengths compared first, then every byte XORed) so timing does not leak.
 */
export function promotionTokenMatches(
  stored: string | undefined,
  presented: string | undefined
): boolean {
  if (!stored || !presented || stored.length !== presented.length) return false
  let diff = 0
  for (let i = 0; i < stored.length; i += 1) diff |= stored.charCodeAt(i) ^ presented.charCodeAt(i)
  return diff === 0
}

export function matchesPromotionAction(
  taskId: string,
  token: string,
  action: SystemTaskAction
): boolean {
  const urls =
    action.type === "open_url"
      ? [action.url]
      : action.type === "run_command"
        ? (action.args ?? [])
        : []
  const wakes = urls.map(parseSchedulerTaskLink).filter((link) => link?.runToken)
  return (
    wakes.length === 1 &&
    wakes[0]?.taskId === taskId &&
    promotionTokenMatches(token, wakes[0].runToken)
  )
}

export type MirrorIdentity = Pick<
  NonNullable<ScheduledTask["promotion"]>,
  "systemTaskId" | "token" | "registrationIdentity"
>

export function sameMirrorIdentity(a?: MirrorIdentity, b?: MirrorIdentity) {
  return (
    a?.systemTaskId === b?.systemTaskId &&
    a?.token === b?.token &&
    a?.registrationIdentity === b?.registrationIdentity
  )
}

export type SystemSchedulerPlatform = "macos" | "windows" | "linux" | "unknown"

export function promotionRoundingMs(
  task: ScheduledTask,
  platform: SystemSchedulerPlatform = detectSystemSchedulerPlatform()
): number {
  if (platform === "unknown") return 0
  const { trigger } = task
  const first =
    trigger.type === "once" && trigger.runAt
      ? new Date(trigger.runAt)
      : trigger.type === "interval" && platform === "windows"
        ? (task.nextRunAt ?? calculateNextRunTime(task))
        : undefined
  if (!first) return 0
  const precision = platform === "macos" ? 60_000 : 1000
  const at = first.getTime()
  return Math.ceil(at / precision) * precision - at
}

export function promotionWindowConflict(
  task: ScheduledTask,
  platform: SystemSchedulerPlatform = detectSystemSchedulerPlatform(task.promotion?.backend)
): string | undefined {
  const windowMs = task.config.catchupWindowMs
  if (!windowMs || windowMs <= 0) return
  const delay = promotionRoundingMs(task, platform)
  if (delay > windowMs) {
    return `The OS would delay wake-up by ${delay} ms, beyond the ${windowMs} ms catch-up window.`
  }
}

/**
 * Attempt to promote an app-level task to a system-level task.
 *
 * @param task - The app-level ScheduledTask to promote
 * @returns PromoteResult indicating whether promotion is possible and the mapped input
 */
export function promoteToSystemTask(
  task: ScheduledTask,
  platform: SystemSchedulerPlatform = detectSystemSchedulerPlatform(),
  options: { token?: string } = {}
): PromoteResult {
  // Deprecated types have no executor — waking the app for them is pointless.
  if (isDeprecatedTaskType(task.type)) {
    return {
      promotable: false,
      reason: `Task type "${task.type}" is deprecated and cannot be promoted.`,
    }
  }

  if (!PROMOTABLE_TRIGGER_TYPES.has(task.trigger.type)) {
    return {
      promotable: false,
      reason: `Trigger type "${task.trigger.type}" cannot be mapped to a system trigger. Only cron, interval, and once triggers are supported.`,
    }
  }

  // Guard cron grammar: OS schedulers (schtasks / launchd / systemd) express
  // only classic 5-field cron. The app now supports richer OCPS grammar
  // (seconds, macros, `L` last-day, `#` nth-weekday) that cannot be promoted
  // without silently losing semantics — reject explicitly with a clear reason
  // rather than letting the Rust backend fail with an opaque "exactly 5 fields"
  // message.
  if (task.trigger.nextRunOverride) {
    return {
      promotable: false,
      reason: "Wait for the rescheduled occurrence before moving this task to the OS.",
    }
  }
  if (task.trigger.jitterMs) {
    return { promotable: false, reason: "The OS scheduler cannot reproduce app jitter." }
  }
  let trigger: SystemTaskTrigger
  if (task.trigger.type === "interval") {
    const ms = task.trigger.intervalMs
    if (!ms || ms < 0 || ms % 1000 !== 0) {
      return {
        promotable: false,
        reason: "OS intervals require a positive whole number of seconds.",
      }
    }
    if (platform === "windows" && (ms % 60_000 !== 0 || ms > 31 * 86_400_000)) {
      return {
        promotable: false,
        reason: "Windows intervals require whole minutes from one minute to 31 days.",
      }
    }
    const first = task.nextRunAt ?? calculateNextRunTime(task)
    if (!first) return { promotable: false, reason: "Interval has no scheduled occurrence." }
    if (platform === "linux" && 86_400_000 % ms !== 0) {
      return {
        promotable: false,
        reason: "An anchored systemd interval must divide a UTC day evenly.",
      }
    }
    if (platform === "macos" && (ms % 60_000 || 3_600_000 % ms || first.getTime() % 60_000)) {
      return {
        promotable: false,
        reason: "launchd requires a whole-minute start and an interval dividing one hour.",
      }
    }
    trigger = { type: "interval", seconds: ms / 1000, start_at: first.toISOString() }
  } else if (task.trigger.type === "cron") {
    const timezone = task.trigger.timezone
    if (timezone) {
      if (!isValidTimezone(timezone)) return { promotable: false, reason: "Invalid cron timezone." }
      if (
        platform !== "linux" &&
        Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone !==
          Intl.DateTimeFormat().resolvedOptions().timeZone
      ) {
        return { promotable: false, reason: "This OS scheduler only supports the host timezone." }
      }
    }
    const expression = task.trigger.cronExpression ?? ""
    const guard = checkOsCronCompatibility(expression, platform)
    if (!guard.ok) {
      return { promotable: false, reason: guard.reason }
    }
    trigger = { type: "cron", expression, timezone }
  } else if (task.trigger.type === "once" && task.trigger.runAt) {
    const { runAt } = task.trigger
    trigger = { type: "once", run_at: runAt instanceof Date ? runAt.toISOString() : String(runAt) }
  } else {
    return {
      promotable: false,
      reason: "Failed to map task trigger to system trigger.",
    }
  }

  const conflict = promotionWindowConflict(task, platform)
  if (conflict) return { promotable: false, reason: conflict }

  // Action: wake the app through its deep link; the app runs the task.
  const token = options.token ?? generatePromotionToken()
  const action: SystemTaskAction = { type: "open_url", url: buildPromotionWakeUrl(task.id, token) }

  return {
    promotable: true,
    token,
    input: {
      name: `Cognia: ${task.name}`,
      enabled: task.status === "active",
      description: task.description || `Promoted from app task: ${task.name}`,
      trigger,
      action,
      run_level: "user",
      tags: [PROMOTED_TASK_TAG, `${APP_TASK_TAG}${task.id}`, ...(task.tags || [])],
    },
  }
}

/**
 * Verify a cron expression can be expressed by the OS scheduler backends, which
 * only support classic 5-field cron. Returns a specific reason on rejection.
 */
function checkOsCronCompatibility(
  expression: string,
  platform: SystemSchedulerPlatform
): { ok: true } | { ok: false; reason: string } {
  const validation = validateCronExpression(expression)
  if (!validation.valid) {
    return {
      ok: false,
      reason: `Invalid cron expression: ${validation.error ?? "unparseable"}.`,
    }
  }

  const trimmed = expression.trim()
  if (trimmed.startsWith("@")) {
    return {
      ok: false,
      reason: `Cron macros (e.g. "${trimmed}") cannot be promoted to a system service. Use an explicit 5-field expression.`,
    }
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length > 5) {
    return {
      ok: false,
      reason:
        "Seconds-level (6-field) cron expressions are not supported by the OS scheduler. Use a 5-field expression (minute hour day month weekday).",
    }
  }
  if (fields.length !== 5)
    return { ok: false, reason: "OS schedules require exactly five cron fields." }
  if (/[L#]/i.test(fields[2]) || /[L#]/i.test(fields[4])) {
    return {
      ok: false,
      reason:
        "Advanced cron modifiers (L for last-day, # for nth-weekday) are not supported by the OS scheduler. Use a plain 5-field expression.",
    }
  }
  if (platform === "windows") {
    const step = /^\*\/(\d+)\s/.exec(trimmed)
    if (step && 60 % Number(step[1]) !== 0) {
      return { ok: false, reason: "Windows cannot preserve this cron step's hourly phase." }
    }
  }
  if (platform !== "macos") return { ok: true }

  const stepped = fields.find((field) => field.includes("/"))
  if (stepped) {
    return {
      ok: false,
      reason:
        'Step cron field "' +
        stepped +
        '" cannot be promoted because launchd requires a wildcard or one fixed value.',
    }
  }
  const ranged = fields.find((field) => field.includes("-"))
  if (ranged) {
    return {
      ok: false,
      reason:
        'Range cron field "' +
        ranged +
        '" cannot be promoted because launchd requires a wildcard or one fixed value.',
    }
  }
  const listed = fields.find((field) => field.includes(","))
  if (listed) {
    return {
      ok: false,
      reason:
        'List cron field "' +
        listed +
        '" cannot be promoted because launchd requires a wildcard or one fixed value.',
    }
  }
  if (fields.some((field) => field !== "*" && !/^\d+$/.test(field))) {
    return { ok: false, reason: "launchd requires numeric cron fields or wildcards." }
  }
  return { ok: true }
}

export function detectSystemSchedulerPlatform(backend?: string): SystemSchedulerPlatform {
  if (backend === "Task Scheduler") return "windows"
  if (backend === "systemd") return "linux"
  if (backend === "launchd") return "macos"
  if (typeof navigator !== "undefined") {
    const userAgent = navigator.userAgent.toLowerCase()
    if (userAgent.includes("mac")) return "macos"
    if (userAgent.includes("win")) return "windows"
    if (userAgent.includes("linux")) return "linux"
  }
  if (typeof process !== "undefined") {
    if (process.platform === "darwin") return "macos"
    if (process.platform === "win32") return "windows"
    if (process.platform === "linux") return "linux"
  }
  return "unknown"
}
