"use client"

/**
 * The one way the UI opens a saved SSH host.
 *
 * Four surfaces connect a host: the settings editor, the dock's shell picker,
 * the device console and the phone's terminal screen. Each carried its own
 * copy of the same twenty lines and each copy had drifted:
 *
 *  - only settings recognised a missing ssh-agent, the others printed the
 *    native string;
 *  - only the device console translated `ssh_profile_not_on_host`, the other
 *    three showed the marker itself;
 *  - the dock's host-mediated success toast read a key from the wrong
 *    namespace, so a phone connecting through its host saw the raw key path;
 *  - the device console never opened the dock, so a successful Connect there
 *    produced a tab nobody could see and no word that it existed;
 *  - none of them looked at the bastions, so a password bastion with nothing
 *    in the keyring passed every check and failed natively, naming nobody;
 *  - a "set a password first" refusal named Settings → Terminal and offered no
 *    way to get there.
 *
 * So the flow is here and the surfaces mount it. A caller that wants the
 * failure inline (the device console draws it under the card it belongs to)
 * passes `onFailure`; everyone else gets a toast that carries the action that
 * fixes it.
 *
 * After the user re-trusts a changed host key the connection is retried
 * automatically. `useSshHostKeyChange` has offered `onForgotten` for exactly
 * this since it was written and nothing passed it, so re-trusting a rebuilt
 * server was followed by the user clicking Connect a second time.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useSshHostKeyChange } from "@/hooks/terminal/use-ssh-host-key-change"
import { readSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { killFromDock } from "@/lib/terminal/spawn-orchestrator"
import {
  connectSshFromDock,
  resolveSshHostLaunch,
  SSH_PROFILE_NOT_ON_HOST,
  type SshConnectOutcome,
} from "@/lib/terminal/ssh-connect"
import {
  parseHostKeyChange,
  parseHostKeyUnknown,
  parseKeyboardInteractiveChallenge,
  type SshKeyboardInteractiveChallenge,
} from "@/lib/terminal/ssh-host-key"
import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"
import { sshHostSettingsHref } from "@/lib/terminal/terminal-settings-link"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

/** Geometry for a session opened before any pane has measured itself. */
const DEFAULT_ROWS = 24
const DEFAULT_COLS = 80

const INVALID_PROFILE_PREFIX = "invalid SSH host profile: "

export interface SshConnectInput {
  hostId: string
  /**
   * Locked SSH profile snapshot captured when the session originally opened
   * (A06: ensures Restart reconnects to the original target instead of
   * re-resolving a mutable profile id from local settings).
   */
  lockedProfile?: SshHostProfile
  /**
   * The profile set to resolve against. Defaults to the saved settings. The
   * editor passes its in-flight list so a just-typed port or bastion is used
   * for this connection rather than the copy still being debounced to disk.
   */
  profiles?: readonly SshHostProfile[]
  projectId?: string
  rows?: number
  cols?: number
  /** Exact SHA-256 fingerprint explicitly approved by the user for pre-auth first-time trust. */
  acceptHostKeyFingerprint?: string
  /** Optional one-time 2FA/OTP response for keyboard-interactive retries. */
  otpCode?: string
  /**
   * Restart semantics: once the new connection is up, close this session. The
   * old tab is closed only after the new one exists, so a refused reconnect (a
   * changed host key, a dead bastion) leaves the user where they were rather
   * than with no tab at all.
   */
  replacesSessionId?: string
}

export interface UseSshConnectOptions {
  /**
   * Render failures inline instead of toasting them. Receives the translated
   * sentence, never a raw marker. A changed host key is never routed here: it
   * opens the adjudication dialog, which is the only answer to it.
   */
  onFailure?: (message: string) => void
  /** Reveal the terminal dock on success. Off for surfaces that ARE the terminal. */
  revealDock?: boolean
  /** Called with the new session id once connected. */
  onConnected?: (sessionId: string) => void
  /** Test seam. Defaults to the real dock launcher. */
  connectImpl?: typeof connectSshFromDock
}

export interface UseSshConnectResult {
  connect: (input: SshConnectInput) => Promise<SshConnectOutcome | null>
  /** The host currently being connected, for a per-row busy state. */
  pendingHostId: string | null
  /** Mount this: the changed-host-key dialog. Renders nothing until needed. */
  dialog: React.ReactNode
}

export function useSshConnect(options: UseSshConnectOptions = {}): UseSshConnectResult {
  const t = useTranslations("terminal.sshConnect")
  const router = useRouter()
  const { onFailure, revealDock = true, onConnected, connectImpl = connectSshFromDock } = options
  const [pendingHostId, setPendingHostId] = useState<string | null>(null)
  const [otpChallenge, setOtpChallenge] = useState<{
    host: string
    port: number
    challenge: SshKeyboardInteractiveChallenge
    requestInput: SshConnectInput
  } | null>(null)
  const [otpValue, setOtpValue] = useState("")
  const retryRef = useRef<((input: SshConnectInput) => Promise<unknown>) | null>(null)
  const pendingInputByEndpoint = useRef<Map<string, SshConnectInput>>(new Map())
  const latestCapturedInput = useRef<SshConnectInput | null>(null)

  const clearCachedInput = (
    boundInput: SshConnectInput | undefined,
    host?: string,
    port?: number
  ): void => {
    const endpointKey = host && typeof port === "number" ? `${host}:${port}` : null
    const target =
      boundInput ?? (endpointKey ? pendingInputByEndpoint.current.get(endpointKey) : undefined)
    if (endpointKey) {
      pendingInputByEndpoint.current.delete(endpointKey)
    }
    if (target) {
      for (const [k, v] of pendingInputByEndpoint.current.entries()) {
        if (v === target) pendingInputByEndpoint.current.delete(k)
      }
      if (latestCapturedInput.current === target) {
        latestCapturedInput.current = null
      }
    }
  }

  const resolveBoundInput = (
    boundInput: SshConnectInput | undefined,
    host?: string,
    port?: number
  ): SshConnectInput | null => {
    if (boundInput) {
      clearCachedInput(boundInput, host, port)
      return boundInput
    }
    if (host && typeof port === "number") {
      const key = `${host}:${port}`
      const matched = pendingInputByEndpoint.current.get(key)
      if (matched) {
        clearCachedInput(matched, host, port)
        return matched
      }
    }
    const fallback = latestCapturedInput.current
    if (fallback) clearCachedInput(fallback, host, port)
    return fallback
  }

  const hostKeyGuard = useSshHostKeyChange<SshConnectInput>({
    onForgotten: (forgotten, boundInput) => {
      // C06: retry the exact request that triggered this host-key dialog, never
      // a shared ref that a concurrent connection may have overwritten.
      const input = resolveBoundInput(boundInput, forgotten.host, forgotten.port)
      if (input && retryRef.current) {
        void retryRef.current({
          ...input,
          acceptHostKeyFingerprint: forgotten.presentedFingerprint,
        })
      }
    },
    onAcceptedUnknown: (unknown, boundInput) => {
      const input = resolveBoundInput(boundInput, unknown.host, unknown.port)
      if (input && retryRef.current) {
        void retryRef.current({
          ...input,
          acceptHostKeyFingerprint: unknown.presentedFingerprint,
        })
      }
    },
    onDismiss: (dismissed, boundInput) => {
      clearCachedInput(boundInput, dismissed.host, dismissed.port)
    },
  })
  const { capture } = hostKeyGuard

  const fail = useCallback(
    (message: string, action?: { hostId: string; label: string }, description?: string) => {
      if (onFailure) {
        onFailure(description ? `${message} ${description}` : message)
        return
      }
      toast.error(message, {
        description,
        action: action
          ? {
              label: action.label,
              onClick: () => router.push(sshHostSettingsHref(action.hostId)),
            }
          : undefined,
      })
    },
    [onFailure, router]
  )

  const connect = useCallback(
    async (input: SshConnectInput): Promise<SshConnectOutcome | null> => {
      const baseProfiles = input.profiles ?? readSavedSshHosts()
      // A06: always override any same-id entry with `lockedProfile` so an edited
      // settings profile with the same id can never hijack an SSH Restart.
      const effectiveProfiles = input.lockedProfile
        ? [input.lockedProfile, ...baseProfiles.filter((p) => p.id !== input.lockedProfile!.id)]
        : baseProfiles
      const launch = resolveSshHostLaunch(
        input.lockedProfile?.id ?? input.hostId,
        effectiveProfiles
      )
      if (launch.kind === "unknownHost") {
        fail(t("unknownHost"))
        return null
      }
      if (launch.kind === "credentialRequired") {
        fail(
          launch.bastion
            ? t("credentialRequiredBastion", { name: launch.name, bastion: launch.bastion.name })
            : t("credentialRequired", { name: launch.name }),
          { hostId: launch.hostId, label: t("actions.addPassword") }
        )
        return null
      }
      if (launch.kind === "chainBroken") {
        fail(t("chainBroken", { name: launch.name }), {
          hostId: launch.hostId,
          label: t("actions.editHost"),
        })
        return null
      }

      const profile = launch.profile
      const name = profile.name.trim() || `${profile.username}@${profile.host}`
      setPendingHostId(profile.id)
      let outcome: SshConnectOutcome
      try {
        outcome = await connectImpl({
          profile,
          allProfiles: effectiveProfiles,
          rows: input.rows ?? DEFAULT_ROWS,
          cols: input.cols ?? DEFAULT_COLS,
          projectId: input.projectId,
          ...(input.acceptHostKeyFingerprint
            ? { acceptHostKeyFingerprint: input.acceptHostKeyFingerprint }
            : {}),
          ...(input.otpCode ? { otpCode: input.otpCode } : {}),
          // Read at call time: subscribing the whole store here would re-render
          // every consumer on each keystroke in any terminal.
          store: useTerminalStore.getState(),
        })
      } catch (error) {
        outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) }
      } finally {
        setPendingHostId(null)
      }

      if (outcome.kind === "error") {
        // A changed server key is refused before anything else can happen, and
        // it is the one failure the user must adjudicate rather than retry.
        if (capture(outcome.message, input)) {
          // C06: key by the actual failing endpoint (target OR bastion hop) so
          // bastion dismissals and fallbacks match and never leak entries.
          const parsed = parseHostKeyChange(outcome.message) ?? parseHostKeyUnknown(outcome.message)
          const endpointKey = parsed
            ? `${parsed.host}:${parsed.port}`
            : `${profile.host}:${profile.port}`
          pendingInputByEndpoint.current.set(endpointKey, input)
          latestCapturedInput.current = input
          return outcome
        }
        const challenge = parseKeyboardInteractiveChallenge(outcome.message)
        if (challenge) {
          setOtpValue("")
          setOtpChallenge({
            host: profile.host,
            port: profile.port,
            challenge,
            requestInput: input,
          })
          return outcome
        }
        if (outcome.message.startsWith(`${SSH_PROFILE_NOT_ON_HOST}:`)) {
          fail(t("notOnHost", { name: outcome.message.slice(SSH_PROFILE_NOT_ON_HOST.length + 1) }))
          return outcome
        }
        if (outcome.message.startsWith(INVALID_PROFILE_PREFIX)) {
          fail(
            t("invalidProfile", { name }),
            { hostId: profile.id, label: t("actions.editHost") },
            t(`invalidField.${invalidField(outcome.message)}`)
          )
          return outcome
        }
        // A missing or empty agent is the common first-run stumble, and the
        // generic failure title buries it. The native side reports both cases
        // as "SSH agent …", and the exact reason still rides in the body.
        if (profile.authMethod === "agent" && /\bssh agent\b/i.test(outcome.message)) {
          fail(t("agentUnavailable", { name }), undefined, outcome.message)
          return outcome
        }
        fail(
          t("failed", { name }),
          { hostId: profile.id, label: t("actions.editHost") },
          outcome.message
        )
        return outcome
      }

      if (input.replacesSessionId) {
        const store = useTerminalStore.getState()
        store.adoptReplacedSessionMeta?.(input.replacesSessionId, outcome.sessionId)
        // A06: use strict kill so a refused/failed stop is surfaced instead of
        // silently dropping the tab while leaving an orphan SSH session alive.
        await killFromDock(input.replacesSessionId, store, undefined, { strict: true }).catch(
          (error) => {
            console.warn("use-ssh-connect: closing the replaced session failed", error)
            toast.error(t("failed", { name }), {
              description: error instanceof Error ? error.message : String(error),
            })
          }
        )
      }
      if (revealDock) useTerminalStore.getState().setPanelOpen(true)
      /**
       * A null verdict is not a missing one. It means the host made the
       * connection and the `/ws/terminal` frames carry no host-key fields, so
       * the key was verified somewhere we cannot read.
       */
      if (outcome.hostKeyStatus === null) {
        toast.success(t("connected.viaHost", { name }))
      } else {
        toast.success(t(`connected.${outcome.hostKeyStatus}`, { name }), {
          description: outcome.hostKeyFingerprint ?? undefined,
        })
      }
      onConnected?.(outcome.sessionId)
      return outcome
    },
    [capture, connectImpl, fail, onConnected, revealDock, t]
  )
  // Assigned after render, not during it: the retry runs from the dialog's
  // trust handler, long after this render committed.
  useEffect(() => {
    retryRef.current = connect
  }, [connect])

  const submitOtp = useCallback(() => {
    const input = otpChallenge?.requestInput ?? null
    const code = otpValue
    setOtpChallenge(null)
    setOtpValue("")
    if (input && retryRef.current && code.trim().length > 0) {
      void retryRef.current({ ...input, otpCode: code })
    }
  }, [otpChallenge, otpValue])

  const otpDialog = otpChallenge ? (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          setOtpChallenge(null)
          setOtpValue("")
        }
      }}
    >
      <AlertDialogContent data-testid="ssh-otp-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("otp.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("otp.body", { host: otpChallenge.host, port: otpChallenge.port })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2 py-1">
          {otpChallenge.challenge.instructions ? (
            <p className="text-xs text-muted-foreground">{otpChallenge.challenge.instructions}</p>
          ) : null}
          <Label htmlFor="ssh-otp-input" className="text-xs">
            {otpChallenge.challenge.prompts[0]?.trim() || t("otp.promptLabel")}
          </Label>
          <Input
            id="ssh-otp-input"
            type="password"
            autoComplete="one-time-code"
            value={otpValue}
            onChange={(event) => setOtpValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                submitOtp()
              }
            }}
            placeholder={t("otp.placeholder")}
            data-testid="ssh-otp-input"
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("otp.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault()
              submitOtp()
            }}
            disabled={otpValue.trim().length === 0}
            data-testid="ssh-otp-submit"
          >
            {t("otp.submit")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ) : null

  return {
    connect,
    pendingHostId,
    dialog: (
      <>
        {hostKeyGuard.dialog}
        {otpDialog}
      </>
    ),
  }
}

/** The field `buildForwardedConnectRequest` named, or `profile` when unknown. */
function invalidField(message: string): InvalidField {
  const reason = message.slice(INVALID_PROFILE_PREFIX.length).trim()
  return (INVALID_FIELDS as readonly string[]).includes(reason)
    ? (reason as InvalidField)
    : "profile"
}

const INVALID_FIELDS = [
  "name",
  "host",
  "port",
  "username",
  "privateKeyPath",
  "profile",
  "jumpChain",
  "localForward",
  "remoteForward",
  "dynamicForward",
  "proxyCommand",
] as const

type InvalidField = (typeof INVALID_FIELDS)[number]
