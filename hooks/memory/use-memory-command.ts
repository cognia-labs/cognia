"use client"

/**
 * Run a memory command from a component, through the authority-routed door
 * (`runMemoryCommand`), with the feedback every caller owes the user.
 *
 * A rejected command (`{ ok: false, reason }`) surfaces as a toast instead of
 * failing silently, a `piiRedacted` result says the stored text was rewritten,
 * and a thrown error is a generic failure rather than an unhandled rejection.
 * The returned boolean is "did it land (or get queued for the host)", so a
 * dialog can stay open on failure.
 *
 * `authority` re-renders when the routing can change (taking over a remote
 * host, pairing a web companion), so a surface can label host-only details —
 * a mirror's health or vector coverage — without polling.
 */

import { useCallback, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { ManageMemoryCommand } from "@/lib/memory/control-plane/manage"
import {
  memoryWriteAuthority,
  runMemoryCommand,
  subscribeMemoryWriteAuthority,
  type MemoryWriteAuthority,
  type RoutedMemoryResult,
} from "@/lib/memory/control-plane/routed-manage"

export type MemoryCommandOutcome = RoutedMemoryResult | { ok: false; reason: "mutation_failed" }

export interface UseMemoryCommandResult {
  run: (command: ManageMemoryCommand) => Promise<boolean>
  /**
   * The same door without the toasts, for a caller that sends many commands and
   * reports on them together. Never rejects.
   */
  send: (command: ManageMemoryCommand) => Promise<MemoryCommandOutcome>
  authority: MemoryWriteAuthority
}

export function useMemoryCommand(): UseMemoryCommandResult {
  const t = useTranslations("memory.panel")
  const tErrors = useTranslations("memory.errors")
  const tQueue = useTranslations("memory.queue")
  const authority = useSyncExternalStore(
    subscribeMemoryWriteAuthority,
    memoryWriteAuthority,
    () => "local" as const
  )

  const send = useCallback(
    async (command: ManageMemoryCommand): Promise<MemoryCommandOutcome> => {
      try {
        return await runMemoryCommand(command, { authority, label: tQueue(command.kind) })
      } catch {
        return { ok: false, reason: "mutation_failed" }
      }
    },
    [authority, tQueue]
  )

  const run = useCallback(
    async (command: ManageMemoryCommand): Promise<boolean> => {
      const result = await send(command)
      if (!result.ok) {
        toast.error(tErrors(result.reason))
        return false
      }
      // The control plane rewrites text that trips the PII gate. Saying so is
      // the difference between "saved" and "saved something slightly
      // different from what you typed".
      if ("piiRedacted" in result && result.piiRedacted) toast.warning(t("piiRedacted"))
      return true
    },
    [send, t, tErrors]
  )

  return { run, send, authority }
}
