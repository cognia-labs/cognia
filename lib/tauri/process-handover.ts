"use client"

/**
 * Tells the Host how the app is about to end (ADR-0277).
 *
 * The Host stops the persistent processes of plugins when the app ends. It
 * leaves them running only for a restart that the app announced here, or when
 * the user says so at the quit after an update was opened. The Host does the
 * handing over itself, on its way out.
 */

import { invoke } from "@tauri-apps/api/core"

import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { loggers } from "@cognia/logging"

async function announce(plan: Record<string, unknown>): Promise<void> {
  try {
    await invoke("plugin_persistent_process_plan_handover", { plan })
  } catch (error) {
    // The processes then stop with the app. A restart must not fail for that.
    loggers.app.warn("could not announce how the app ends", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Restart the app. Persistent processes go on, and the next start takes them back. */
export async function relaunchKeepingProcesses(relaunch: () => Promise<void>): Promise<void> {
  await announce({ kind: "restart" })
  try {
    await relaunch()
  } catch (error) {
    // The app is still here, so its next end is an ordinary quit.
    await announce({ kind: "cancelRestart" })
    throw error
  }
}

/**
 * The user has an installer in hand that replaces the app while it is closed.
 * The next quit asks whether running processes are to outlive it.
 */
export async function askAboutProcessesAtQuit(): Promise<void> {
  const t = await getRuntimeTranslator("plugins.persistentProcesses.handover")
  await announce({
    kind: "update",
    question: { title: t("title"), message: t("message"), keep: t("keep"), stop: t("stop") },
  })
}
