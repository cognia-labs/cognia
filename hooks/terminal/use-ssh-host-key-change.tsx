"use client"

/**
 * The one place a changed SSH host key is adjudicated.
 *
 * TOFU fails closed, which is correct, but the refusal arrives as the string
 * `ssh_host_key_changed:{…}` on a failed spawn, and only one of the three
 * places that spawn an SSH session knew what to do with it. Settings decoded
 * it, showed both fingerprints and offered a deliberate re-trust. The device
 * console printed the raw JSON into an error paragraph, and the terminal dock
 * put it in a toast. From either of those, a user whose server had been
 * rebuilt had no way forward at all, and no indication that a way existed
 * somewhere else in the app.
 *
 * So the flow lives here. Its one consumer is `useSshConnect`, which every
 * surface that opens a saved host mounts, and which passes `onForgotten` to
 * retry the connection once the old key is gone.
 *
 * The hook hands back the dialog itself rather than the state to build one.
 * Mounting is the step that was missing, and returning an element is the shape
 * where it cannot be forgotten.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { SshHostKeyDialog } from "@/components/settings/terminal/ssh-host-key-dialog"
import { isTauri } from "@/lib/platform/detect"
import {
  forgetSshHostKey,
  parseHostKeyChange,
  parseHostKeyUnknown,
  type SshHostKeyChange,
  type SshHostKeyUnknown,
} from "@/lib/terminal/ssh-host-key"

export interface UseSshHostKeyChangeResult<TContext = unknown> {
  /**
   * Offer a failed connection's message to the guard, optionally binding the
   * originating request `context` so retry stays pinned to that exact attempt (C06).
   */
  capture: (message: unknown, context?: TContext) => boolean
  /** Mount this. It renders nothing until something is captured. */
  dialog: React.ReactNode
  /** The pending mismatch, for a caller that wants to suppress other UI. */
  change: SshHostKeyChange | null
  /** The pending first-connection fingerprint awaiting pre-auth confirmation. */
  unknown: SshHostKeyUnknown | null
}

export interface UseSshHostKeyChangeOptions<TContext = unknown> {
  /** Run after the old key is forgotten, typically to retry the connection. */
  onForgotten?: (change: SshHostKeyChange, context?: TContext) => void
  /** Run after the user approves a first-connection host key, to retry with that fingerprint. */
  onAcceptedUnknown?: (unknown: SshHostKeyUnknown, context?: TContext) => void
  /** Run when the user dismisses the active host-key dialog without retrying (C06). */
  onDismiss?: (entry: SshHostKeyChange | SshHostKeyUnknown, context?: TContext) => void
}

type HostKeyQueueEntry<TContext> =
  | { kind: "change"; value: SshHostKeyChange; context?: TContext }
  | { kind: "unknown"; value: SshHostKeyUnknown; context?: TContext }

function hostKeyEntryKey<TContext>(entry: HostKeyQueueEntry<TContext>): string {
  return `${entry.kind}:${entry.value.host}:${entry.value.port}:${entry.value.presentedFingerprint}`
}

export function useSshHostKeyChange<TContext = unknown>(
  options: UseSshHostKeyChangeOptions<TContext> = {}
): UseSshHostKeyChangeResult<TContext> {
  const t = useTranslations("settings.terminal.ssh")
  // C06: queue concurrent host-key prompts rather than letting a second
  // connection overwrite the active dialog and drop the first prompt's context.
  const [queue, setQueue] = useState<Array<HostKeyQueueEntry<TContext>>>([])
  const active = queue[0] ?? null
  const change = active?.kind === "change" ? active.value : null
  const unknown = active?.kind === "unknown" ? active.value : null
  const { onForgotten, onAcceptedUnknown, onDismiss } = options

  /**
   * `isTauri()` is the right question here, and one of the few places it is.
   *
   * `ssh_forget_host_key` is `target: "client"` with `transports: ["internal"]`,
   * so `transport.call` refuses it with `command_transport_forbidden` from a
   * companion rather than forwarding it to the host. The mismatch is still
   * worth showing everywhere, because both fingerprints are exactly what the
   * user needs in order to go and check. Only the decision is desktop-bound.
   */
  const canTrust = isTauri()

  const capture = useCallback((message: unknown, context?: TContext) => {
    const parsedChange = parseHostKeyChange(message)
    if (parsedChange) {
      const nextEntry: HostKeyQueueEntry<TContext> = {
        kind: "change",
        value: parsedChange,
        context,
      }
      setQueue((prev) => {
        const key = hostKeyEntryKey(nextEntry)
        if (prev.some((item) => hostKeyEntryKey(item) === key)) return prev
        return [...prev, nextEntry]
      })
      return true
    }
    const parsedUnknown = parseHostKeyUnknown(message)
    if (parsedUnknown) {
      const nextEntry: HostKeyQueueEntry<TContext> = {
        kind: "unknown",
        value: parsedUnknown,
        context,
      }
      setQueue((prev) => {
        const key = hostKeyEntryKey(nextEntry)
        if (prev.some((item) => hostKeyEntryKey(item) === key)) return prev
        return [...prev, nextEntry]
      })
      return true
    }
    return false
  }, [])

  const dialog = useMemo(
    () => (
      <SshHostKeyDialog
        change={change}
        unknown={unknown}
        canTrust={canTrust}
        unavailableReason={canTrust ? undefined : t("hostKeyChanged.desktopOnly")}
        onDismiss={() => {
          if (active) {
            if (active.context !== undefined) onDismiss?.(active.value, active.context)
            else onDismiss?.(active.value)
          }
          setQueue((prev) => prev.slice(1))
        }}
        onTrust={async (pending) => {
          const boundContext = active?.kind === "change" ? active.context : undefined
          try {
            // C06: bind key removal to the specific mismatched fingerprint
            // shown in the dialog rather than wiping every key on host:port.
            await forgetSshHostKey(
              pending.host,
              pending.port,
              pending.knownFingerprint ?? undefined
            )
            setQueue((prev) => prev.slice(1))
            toast.success(t("toasts.hostKeyForgotten"))
            if (boundContext !== undefined) onForgotten?.(pending, boundContext)
            else onForgotten?.(pending)
          } catch (error) {
            toast.error(t("toasts.hostKeyForgetFailed"), {
              description: error instanceof Error ? error.message : String(error),
            })
          }
        }}
        onAcceptUnknown={
          onAcceptedUnknown
            ? (pending) => {
                const boundContext = active?.kind === "unknown" ? active.context : undefined
                setQueue((prev) => prev.slice(1))
                if (boundContext !== undefined) onAcceptedUnknown(pending, boundContext)
                else onAcceptedUnknown(pending)
              }
            : undefined
        }
      />
    ),
    [active, canTrust, change, onAcceptedUnknown, onDismiss, onForgotten, t, unknown]
  )

  return { capture, dialog, change, unknown }
}
