/**
 * Watch a host's automation engine, and stop it.
 *
 * Every read here goes through `transport`, so it resolves over Tauri IPC on
 * the desktop and over the companion RPC plane from a paired phone or browser.
 * That second path only started working when `automation_settings_get`,
 * `automation_kill_switch_engaged`, `automation_audit_snapshot` and
 * `automation_kill_switch` were promoted off `transports: ["internal"]`.
 *
 * The audit rows come from the Rust in-memory ring rather than Dexie. The
 * Dexie mirror is written by the desktop renderer's own event listener, so it
 * does not exist on a phone. The ring is the only history a remote supervisor
 * can see, and it is capped host-side.
 *
 * The engine's state and the history are two reads on purpose: a history that is
 * slow or refused must not keep a supervisor from seeing the state, or from
 * stopping the engine.
 *
 * Deliberately absent: anything that drives the machine, and anything that
 * reconfigures the gate. Those keep their desktop-local commands. A supervisor
 * watches and halts.
 */

import { desktop, type AuditDecision, type AuditEntry, type Tier } from "@/lib/automation/client"

export interface AutomationActivityCounts {
  total: number
  allow: number
  deny: number
  consent: number
}

export interface AutomationEngineState {
  /** The operator's master switch. False means the gate refuses everything. */
  enabled: boolean
  /** Engaged means a halt is in force and in-flight calls were rejected. */
  killSwitchEngaged: boolean
  defaultTier: Tier
}

export interface AutomationHistory {
  /** Newest first. */
  entries: AuditEntry[]
  /** Counts over `entries`, so the two never speak about different calls. */
  counts: AutomationActivityCounts
}

export function countDecisions(entries: readonly AuditEntry[]): AutomationActivityCounts {
  const counts: AutomationActivityCounts = { total: entries.length, allow: 0, deny: 0, consent: 0 }
  for (const entry of entries) {
    const decision: AuditDecision = entry.decision
    if (decision === "allow") counts.allow += 1
    else if (decision === "deny") counts.deny += 1
    else if (decision === "consent") counts.consent += 1
  }
  return counts
}

export async function readAutomationEngine(): Promise<AutomationEngineState> {
  const [settings, killSwitchEngaged] = await Promise.all([
    desktop.settingsGet(),
    desktop.killSwitchEngaged(),
  ])
  return { enabled: settings.enabled, killSwitchEngaged, defaultTier: settings.defaultTier }
}

/** The host's latest `limit` calls. */
export async function readAutomationHistory(limit: number): Promise<AutomationHistory> {
  // Oldest first from the host.
  const entries = [...(await desktop.auditSnapshot(limit))].sort((a, b) => b.ts - a.ts)
  return { entries, counts: countDecisions(entries) }
}

/**
 * Halt every automation surface on the host.
 *
 * The host clears session consent grants as part of engaging, so a halt is not
 * just a pause. Previously granted "don't ask again" windows are gone and the
 * next call prompts again. Remote callers need the remote-control capability,
 * the same one the consent reply needs, and get a 403 without it.
 *
 * Resolves with the reason when the stop could not be saved: it is in force,
 * and automation may be on again after the host restarts.
 */
export async function haltAutomation(): Promise<string | undefined> {
  return (await desktop.killSwitch())?.saveError
}
