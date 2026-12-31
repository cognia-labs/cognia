"use client"

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"

import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { processesStillRunning } from "@/lib/task-workspace/processes-still-running"
import { WorkspaceOperationUnavailableError } from "@/lib/task-workspace/user-action"
import { AVAILABILITY_MESSAGE_KEY } from "@/lib/workspace/availability-messages"
import { useCapabilityGrantLabel } from "@/hooks/devices/use-capability-grant-label"

function rawDetail(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "detail" in cause) {
    const detail = (cause as { detail?: unknown }).detail
    if (typeof detail === "string") return detail
  }
  return String(cause)
}

interface ActionError {
  message: string
  /** The action a process that may still run kept from finishing. */
  blocked?: { key: string; operation: () => Promise<unknown> }
}

/** Shared pending/error lifecycle for workspace inventory and session actions. */
export function useWorkspaceActionController() {
  const t = useTranslations("workspace.actionErrors")
  // The switch to flip ("Remote control"), not the capability id the host
  // reports ("git.write"), which the device console never shows.
  const grantLabel = useCapabilityGrantLabel()
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [error, setActionError] = useState<ActionError | null>(null)
  const setError = useCallback(
    (message: string | null) => setActionError(message === null ? null : { message }),
    []
  )
  const clearError = useCallback(() => setActionError(null), [])

  /**
   * Turn a thrown cause into something the user can act on.
   *
   * The cases worth naming are the ones the raw message handles worst.
   * A consent refusal reads as a permission error when the real answer is
   * "approve it on the host, here is the code", and an unavailability refusal
   * arrives as a state name with no indication of which grant is missing. A
   * process whose end nobody could confirm arrives as a code with JSON.
   */
  const describe = useCallback(
    (cause: unknown): string => {
      if (cause instanceof HostConsentRequiredError) {
        return cause.consentCode
          ? t("consentRequired", { code: cause.consentCode })
          : t("consentRequiredNoCode")
      }
      if (cause instanceof WorkspaceOperationUnavailableError) {
        const { state, requiredGrant } = cause.availability
        return t(AVAILABILITY_MESSAGE_KEY[state], { grant: grantLabel(requiredGrant) })
      }
      const detail = rawDetail(cause)
      const processes = processesStillRunning(detail)
      if (!processes) return detail
      return t("processesStillRunning", {
        count: processes.length,
        processes: processes
          .map(({ label, pid }) =>
            pid === undefined ? label : t("processWithPid", { label, pid: String(pid) })
          )
          .join(t("processSeparator")),
      })
    },
    [t, grantLabel]
  )

  const run = useCallback(
    async <T>(key: string, operation: () => Promise<T>) => {
      setPendingKey(key)
      setActionError(null)
      try {
        return await operation()
      } catch (cause) {
        setActionError({
          message: describe(cause),
          ...(processesStillRunning(rawDetail(cause)) ? { blocked: { key, operation } } : {}),
        })
        return undefined
      } finally {
        setPendingKey(null)
      }
    },
    [describe]
  )

  const blocked = error?.blocked
  return {
    pendingKey,
    busy: pendingKey !== null,
    error: error?.message ?? null,
    /**
     * Set when a process that may still run kept the last action from
     * finishing. The Host stops before it deletes, so this is that action again.
     */
    stopAgain: blocked ? () => run(blocked.key, blocked.operation) : null,
    setError,
    clearError,
    describe,
    run,
  }
}
