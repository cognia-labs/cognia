"use client"

/**
 * Disconnect this device from one desktop Host: the mobile profile screen's
 * "Disconnect {Host}" control. It is not a sign-out. The Cognia Cloud sign-in
 * (managed on `/me/cloud-account`), the other saved Hosts and the model
 * subscription credential are all left alone.
 *
 * `plan` names the Host the control would disconnect, the other saved Hosts
 * (one of which takes over when the active Host goes) and the routing-context
 * revision it was read against. It follows the active Host, except after a
 * failed attempt left the requested Host paired: then it stays on that Host,
 * so a retry can only name it and never whichever Host took over meanwhile.
 *
 * `signOut(request)` disconnects exactly `request.hostId`:
 *   1. it refuses while another attempt is in flight, when the routing context
 *      moved since the plan was read (every set or clear advances the
 *      revision, so A → B → A is caught where a scope key would repeat), and
 *      when the Host or the chosen successor is no longer paired;
 *   2. it gates on `verify()` while `biometricRequiredFor.signOut` is on;
 *   3. it re-checks cancellation and the revision after the prompt;
 *   4. it submits `removeCompanionHost`: the Host revokes the device first,
 *      then that Host's record, credential, mirrors, cursors and outbound
 *      queue are erased on this device.
 * Until step 4, `cancel()` aborts with nothing changed. From step 4 on the
 * removal is with the Host and cannot be called back; `cancel()` says so.
 *
 * A failure after submission re-reads the credential book and the routed
 * target and reports what actually holds: nothing changed, the successor took
 * over while the Host stays paired, or the Host is gone and a later local step
 * failed. The write is never retried automatically.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"

import { verify } from "@/lib/capacitor/biometric"
import { DEFAULT_LOCAL_ACCOUNT_ID } from "@/lib/accounts/active-account-id"
import { companionCredentialBook, type CompanionHostRecord } from "@/lib/companion/credential-book"
import { removeCompanionHost } from "@/lib/companion/host-removal"
import {
  getActiveRuntimeTargetContext,
  getRuntimeTargetContextRevision,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { usePlatform } from "@/hooks/use-platform"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_BIOMETRIC_GUARD } from "@cognia/agent-config-types"

export interface CompanionHostSummary {
  hostId: string
  /** User-facing name; the host id when the record carries no label. */
  label: string
}

export interface DisconnectPlan {
  /** The local profile whose pairing book holds the Host. */
  localAccountId: string
  /** The Host this plan disconnects. */
  host: CompanionHostSummary
  /** `host` is the Host this device currently talks to. */
  active: boolean
  /** The Host this device talks to when that is not `host`. */
  activeHost: CompanionHostSummary | null
  /** Every other saved Host. When `host` is active, one of them must take over. */
  alternatives: CompanionHostSummary[]
  /** Routing-context revision the plan was read against. */
  revision: number
}

export interface SignOutRequest {
  /** The Host to disconnect. Never defaulted: a retry names it again. */
  hostId: string
  /** The saved Host that takes over when `hostId` is the active one. */
  fallbackHostId?: string
  /** `DisconnectPlan.revision` of the plan the person confirmed. */
  revision: number
}

/**
 * `idle`: nothing in flight. `verifying`: reading the book and waiting on the
 * biometric prompt; cancelling changes nothing. `removing`: the removal is
 * submitted and only its final result ends it.
 */
export type SignOutPhase = "idle" | "verifying" | "removing"

/**
 * Why nothing was disconnected. `no_host`: the requested Host (or, for an
 * unpaired device, any Host) is not paired. `scope_changed`: the account or
 * routed Host changed since the plan was read. `fallback_invalid`: the Host
 * must hand over to a saved successor and none valid was chosen.
 * `in_flight`: another attempt from this control has not settled yet.
 */
export type SignOutBlockedReason =
  | "no_host"
  | "cancelled"
  | "lockout"
  | "error"
  | "scope_changed"
  | "account_missing"
  | "fallback_invalid"
  | "in_flight"

/**
 * What a failed, already submitted removal left behind, re-read afterwards.
 * `unchanged`: the Host is still paired and nothing moved. `switched`: the
 * device moved off the Host (to `activeHost`, or to none) but the Host is still
 * paired. `removed`: the pairing is gone but a later local step failed.
 * `unknown`: the re-read itself failed.
 */
export type SignOutFailureState = "unchanged" | "switched" | "removed" | "unknown"

export interface SignOutFailure {
  kind: "failed"
  host: CompanionHostSummary
  state: SignOutFailureState
  /** The Host this device talks to after the failure, when known. */
  activeHost: CompanionHostSummary | null
  message: string
  /** A fresh plan that disconnects exactly `host` again; null when there is none. */
  retry: DisconnectPlan | null
}

export type SignOutOutcome =
  | {
      kind: "ok"
      host: CompanionHostSummary
      /** The Host this device talks to afterwards; null when it is unpaired. */
      activeHost: CompanionHostSummary | null
    }
  | { kind: "blocked"; reason: SignOutBlockedReason; message?: string }
  | SignOutFailure

export interface BiometricPromptCopy {
  reason: string
  title?: string
  description?: string
}

export interface UseCompanionSignOutOptions {
  /** Localised biometric prompt copy for the Host being disconnected. */
  prompt: (host: CompanionHostSummary) => BiometricPromptCopy
  /** Where to send the user once the only pairing is removed. */
  redirectTo?: string
}

export interface UseCompanionSignOutResult {
  /** What this control would disconnect; null when no Host is paired. */
  plan: DisconnectPlan | null
  loading: boolean
  /** The last read of the paired Hosts failed; `reload` retries it. */
  loadError: string | null
  reload: () => Promise<void>
  signOut: (request: SignOutRequest) => Promise<SignOutOutcome>
  /**
   * Abort the attempt in flight before its removal is submitted. Returns
   * false once the removal is submitted: it cannot be undone from here.
   */
  cancel: () => boolean
  /** Follow the active Host again after a failed attempt was dismissed. */
  resetTarget: () => void
  pending: boolean
  phase: SignOutPhase
}

interface PlanView {
  plan: DisconnectPlan | null
  loading: boolean
  loadError: string | null
}

interface Run {
  controller: AbortController
  submitted: boolean
}

const CANCELLED: SignOutOutcome = { kind: "blocked", reason: "cancelled" }
const SCOPE_CHANGED: SignOutOutcome = { kind: "blocked", reason: "scope_changed" }

export function useCompanionSignOut(opts: UseCompanionSignOutOptions): UseCompanionSignOutResult {
  const { prompt, redirectTo = "/pair" } = opts
  const router = useRouter()
  const platform = usePlatform()
  const policy = useSettingsStore(
    (s) => s.settings?.biometricRequiredFor ?? DEFAULT_BIOMETRIC_GUARD
  )
  const [view, setView] = useState<PlanView>({ plan: null, loading: true, loadError: null })
  const [phase, setPhase] = useState<SignOutPhase>("idle")
  const mountedRef = useRef(false)
  const pendingRef = useRef(false)
  const runRef = useRef<Run | null>(null)
  /** Host a failed attempt left paired; null follows the active Host. */
  const targetRef = useRef<string | null>(null)
  const loadSeqRef = useRef(0)

  const localAccountIdOf = useCallback(
    (): string | null =>
      getActiveRuntimeTargetContext()?.accountId ??
      (platform === "mobile" ? DEFAULT_LOCAL_ACCOUNT_ID : null),
    [platform]
  )

  const reload = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const localAccountId = localAccountIdOf()
    let plan: DisconnectPlan | null = null
    let loadError: string | null = null
    try {
      if (localAccountId) {
        const pinned = targetRef.current
        if (pinned) plan = await readDisconnectPlan(localAccountId, pinned)
        if (!plan) {
          // The Host a failed attempt was pinned to is gone (or nothing was
          // pinned): follow whichever Host is active now.
          if (pinned && seq === loadSeqRef.current) targetRef.current = null
          plan = await readDisconnectPlan(localAccountId)
        }
      }
    } catch (cause) {
      loadError = messageOf(cause)
    }
    if (!mountedRef.current || seq !== loadSeqRef.current) return
    setView({ plan, loading: false, loadError })
  }, [localAccountIdOf])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // Leaving the screen withdraws a confirmation that was not submitted
      // yet. A submitted removal keeps going: it cannot be called back.
      const run = runRef.current
      if (run && !run.submitted) run.controller.abort()
    }
  }, [])

  useEffect(() => {
    void reload()
    return subscribeRuntimeTargetContext(() => {
      void reload()
    })
  }, [reload])

  const cancel = useCallback((): boolean => {
    const run = runRef.current
    if (!run) return true
    if (run.submitted) return false
    run.controller.abort()
    return true
  }, [])

  const resetTarget = useCallback(() => {
    if (targetRef.current === null) return
    targetRef.current = null
    void reload()
  }, [reload])

  const signOut = useCallback(
    async (request: SignOutRequest): Promise<SignOutOutcome> => {
      if (pendingRef.current) return { kind: "blocked", reason: "in_flight" }
      pendingRef.current = true
      const run: Run = { controller: new AbortController(), submitted: false }
      runRef.current = run
      const { signal } = run.controller
      const moved = () => getRuntimeTargetContextRevision() !== request.revision
      if (mountedRef.current) setPhase("verifying")
      try {
        if (moved()) return SCOPE_CHANGED
        const localAccountId = localAccountIdOf()
        if (!localAccountId) return { kind: "blocked", reason: "account_missing" }

        // 1. The Host must still be paired, and the successor the person saw
        //    must still be a valid one, before anything is asked.
        let current: DisconnectPlan | null
        try {
          current = await readDisconnectPlan(localAccountId, request.hostId)
        } catch (cause) {
          if (signal.aborted) return CANCELLED
          return { kind: "blocked", reason: "error", message: messageOf(cause) }
        }
        if (signal.aborted) return CANCELLED
        if (moved()) return SCOPE_CHANGED
        if (!current) return { kind: "blocked", reason: "no_host" }
        let fallbackHost: CompanionHostSummary | null = null
        if (current.active) {
          const chosen = request.fallbackHostId
          fallbackHost = current.alternatives.find((host) => host.hostId === chosen) ?? null
          // A successor is required when others are saved; a chosen successor
          // that vanished must not turn into "go unpaired", which nobody saw.
          if ((current.alternatives.length > 0 || chosen !== undefined) && !fallbackHost) {
            return { kind: "blocked", reason: "fallback_invalid" }
          }
        }

        // 2. Biometric gate — skipped when the policy is off, or when the
        //    platform reports no biometric hardware or no enrollment.
        if (policy.signOut) {
          const outcome = await verify(prompt(current.host))
          if (signal.aborted) return CANCELLED
          if (outcome.kind === "cancelled") return CANCELLED
          if (outcome.kind === "lockout") return { kind: "blocked", reason: "lockout" }
          if (outcome.kind === "error") {
            return { kind: "blocked", reason: "error", message: outcome.message }
          }
          if (
            outcome.kind === "unavailable" &&
            outcome.reason !== "unsupported" &&
            outcome.reason !== "not_enrolled"
          ) {
            return { kind: "blocked", reason: "error" }
          }
        }

        // 3. The prompt can stay open across a switch. A late confirmation
        //    belongs to the routing context it was given in, and a switch away
        //    and back is a different context even though it looks the same.
        if (signal.aborted) return CANCELLED
        if (moved()) return SCOPE_CHANGED

        // 4. Submit. From here only the final result ends the attempt.
        const routedBefore = routedTargetId(localAccountId)
        const bookActiveBefore = current.active
          ? current.host.hostId
          : (current.activeHost?.hostId ?? null)
        run.submitted = true
        if (mountedRef.current) setPhase("removing")
        try {
          await removeCompanionHost({
            localAccountId,
            hostId: current.host.hostId,
            platform: platform === "web" ? "web" : "mobile",
            ...(fallbackHost ? { fallbackHostId: fallbackHost.hostId } : {}),
          })
        } catch (cause) {
          const failure = await settleFailure({
            localAccountId,
            host: current.host,
            routedBefore,
            bookActiveBefore,
            cause,
          })
          // Keep the control on the Host that is still paired: a second
          // press must not default to whichever Host took over.
          targetRef.current = failure.retry ? failure.host.hostId : null
          loadSeqRef.current += 1
          if (failure.retry && mountedRef.current) {
            setView({ plan: failure.retry, loading: false, loadError: null })
          }
          return failure
        }

        targetRef.current = null
        if (current.active) router.replace(fallbackHost ? "/" : redirectTo)
        return {
          kind: "ok",
          host: current.host,
          activeHost: current.active ? fallbackHost : current.activeHost,
        }
      } finally {
        pendingRef.current = false
        if (runRef.current === run) runRef.current = null
        if (mountedRef.current) {
          setPhase("idle")
          void reload()
        }
      }
    },
    [localAccountIdOf, platform, policy.signOut, prompt, redirectTo, reload, router]
  )

  return {
    plan: view.plan,
    loading: view.loading,
    loadError: view.loadError,
    reload,
    signOut,
    cancel,
    resetTarget,
    pending: phase !== "idle",
    phase,
  }
}

/**
 * Read what disconnecting one Host (default: the active one) would involve.
 * The revision is taken before the reads, so a switch while they run makes the
 * plan stale rather than silently current.
 */
async function readDisconnectPlan(
  localAccountId: string,
  hostId?: string
): Promise<DisconnectPlan | null> {
  const revision = getRuntimeTargetContextRevision()
  const book = companionCredentialBook()
  const [active, hosts] = await Promise.all([
    book.getActive(localAccountId),
    book.list(localAccountId),
  ])
  const target =
    hostId === undefined ? active : (hosts.find((host) => host.hostId === hostId) ?? null)
  if (!target) return null
  const isActive = active?.hostId === target.hostId
  return {
    localAccountId,
    host: summarize(target),
    active: isActive,
    activeHost: active && !isActive ? summarize(active) : null,
    alternatives: hosts.filter((host) => host.hostId !== target.hostId).map(summarize),
    revision,
  }
}

/**
 * Re-read the book and the routed target after a submitted removal failed, so
 * the person learns what actually holds instead of a bare error. Switching to
 * the successor happens before revocation, so "now on B, A still paired" is a
 * real outcome of an unreachable or timed-out Host.
 */
async function settleFailure(input: {
  localAccountId: string
  host: CompanionHostSummary
  routedBefore: string | null
  bookActiveBefore: string | null
  cause: unknown
}): Promise<SignOutFailure> {
  const message = messageOf(input.cause)
  try {
    const book = companionCredentialBook()
    const [bookActive, hosts] = await Promise.all([
      book.getActive(input.localAccountId),
      book.list(input.localAccountId),
    ])
    const routedAfter = routedTargetId(input.localAccountId)
    const routedChanged = routedAfter !== input.routedBefore
    const routedHost =
      routedAfter === null ? null : (hosts.find((host) => host.hostId === routedAfter) ?? null)
    // A routed target that is not a paired Host (Web's standalone target, or
    // no target at all) means the device is on no Host.
    const nowOn = routedChanged ? routedHost : bookActive
    const activeHost = nowOn && nowOn.hostId !== input.host.hostId ? summarize(nowOn) : null
    if (!hosts.some((host) => host.hostId === input.host.hostId)) {
      return {
        kind: "failed",
        host: input.host,
        state: "removed",
        activeHost,
        message,
        retry: null,
      }
    }
    const state: SignOutFailureState =
      routedChanged || (bookActive?.hostId ?? null) !== input.bookActiveBefore
        ? "switched"
        : "unchanged"
    const retry = await readDisconnectPlan(input.localAccountId, input.host.hostId)
    return { kind: "failed", host: input.host, state, activeHost, message, retry }
  } catch {
    return {
      kind: "failed",
      host: input.host,
      state: "unknown",
      activeHost: null,
      message,
      retry: null,
    }
  }
}

function routedTargetId(localAccountId: string): string | null {
  const scope = getActiveRuntimeTargetContext()
  return scope?.accountId === localAccountId ? scope.targetId : null
}

function summarize(record: CompanionHostRecord): CompanionHostSummary {
  return { hostId: record.hostId, label: record.label.trim() || record.hostId }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
