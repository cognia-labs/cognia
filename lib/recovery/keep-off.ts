import type { RecoverySubsystem } from "@cognia/logging"

/**
 * What "keep off" in the diagnostics shell does for each subsystem
 * (ADR-0102 §4, ADR-0260 ledger D9). The shell's one native action
 * (`keep-disabled`) always records the subsystem in `disabledSubsystems` and
 * stops probing it; whether anything then stays off depends on who reads that
 * list:
 *
 * - `held`: the subsystem really stays off until its check is retried. The
 *   recovery controller turns kept-off plugins into a startup decision that
 *   holds every user plugin, and the sidecar supervisors refuse to start a
 *   kept-off sidecar.
 * - `checkSkipped`: nothing reads it. Only the check is skipped and the
 *   subsystem still starts, so the shell names the action "Skip this check"
 *   and never "Keep off". Intentionally dormant until those runtimes honour
 *   the list (ledger X6).
 * - `unavailable`: there is no app without it, so only Retry is offered.
 */
export type KeepOffEffect = "held" | "checkSkipped" | "unavailable"

export const KEEP_OFF_EFFECT: Readonly<Record<RecoverySubsystem, KeepOffEffect>> = {
  database: "unavailable",
  plugins: "held",
  sidecar: "held",
  connectors: "checkSkipped",
  workflow: "checkSkipped",
  "external-agent": "checkSkipped",
}
