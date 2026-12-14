"use client"

/**
 * What the UI shows about a lightweight SSH workspace's trust (ADR-0082 D1.2):
 * the state the Host's trust file gives the folder now, and the two changes a
 * person can make to it.
 *
 * Display only. The facade (`lib/terminal/lightweight-ssh-workspace.ts`) asks
 * the trust file again at every write and every command, so what this hook
 * last read never decides anything; it decides what the person is offered.
 * It re-reads when a trust entry changes anywhere in this app
 * (`onRemoteTrustChange`), when the binding or the saved host changes, and
 * when the window regains focus, because a host key re-trusted in a terminal
 * tab changes the key the folder is trusted under without any trust write.
 */

import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react"

import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { isLocalSshHostScope, type SshHostProfile } from "@/lib/terminal/ssh-profiles"
import {
  DEFAULT_SSH_WORKSPACE_TRUST_DEPS,
  resolveRemoteWorkspaceTrust,
  revokeRemoteWorkspaceTrust,
  trustRemoteWorkspace,
  type RemoteWorkspaceTrust,
  type SshWorkspaceTrustDeps,
} from "@/lib/terminal/ssh-workspace-trust"
import { onRemoteTrustChange } from "@/lib/workspace/remote-trust"

export type SshWorkspaceProfileProblem = "missing" | "remote-scope"

export interface SshWorkspaceTrustView {
  /** The saved host the binding names, when it is still saved and dialed from here. */
  profile: SshHostProfile | null
  /** Why there is no usable profile. */
  profileProblem: SshWorkspaceProfileProblem | null
  /** The last answer; `null` until the first one arrives (or without a profile). */
  trust: RemoteWorkspaceTrust | null
  /** A read or a change is in flight. */
  pending: boolean
  /** The last change's failure, as a sentence from the trust layer. */
  error: string | null
  refresh: () => void
  /** Trust the folder (and everything below it) under the host keys pinned now. */
  trustFolder: () => Promise<boolean>
  /** Withdraw trust from the folder. */
  revokeFolder: () => Promise<boolean>
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function useSshWorkspaceTrust(
  binding: Pick<SessionSshWorkspaceBinding, "profileId" | "remoteRoot"> | null,
  deps: SshWorkspaceTrustDeps = DEFAULT_SSH_WORKSPACE_TRUST_DEPS
): SshWorkspaceTrustView {
  const hosts = useSavedSshHosts()
  const profileId = binding?.profileId ?? null
  const remoteRoot = binding?.remoteRoot ?? null
  const found = profileId ? hosts.find((host) => host.id === profileId) : undefined
  const profileProblem: SshWorkspaceProfileProblem | null = !binding
    ? null
    : !found
      ? "missing"
      : !isLocalSshHostScope(found.hostScope)
        ? "remote-scope"
        : null
  const profile = found && !profileProblem ? found : null

  const [trust, setTrust] = useState<RemoteWorkspaceTrust | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const depsRef = useRef(deps)
  // Committed in the earliest effect phase, so the effects and handlers below
  // read the latest deps without re-running when a caller passes a fresh object.
  useInsertionEffect(() => {
    depsRef.current = deps
  })

  const refresh = useCallback(() => setTick((value) => value + 1), [])

  // The profile's identity for the key: id, host and port. A rename does not
  // change the key; a new address does.
  const profileKey = profile ? `${profile.id}\u0000${profile.host}\u0000${profile.port}` : null

  // Read through a ref so a fresh settings object with the same address does
  // not re-ask the Host: the effect below keys on `profileKey`.
  const profileRef = useRef(profile)
  useInsertionEffect(() => {
    profileRef.current = profile
  })

  useEffect(() => {
    const current = profileRef.current
    if (!profileKey || !current || !remoteRoot) {
      setTrust(null)
      return
    }
    let cancelled = false
    setPending(true)
    void resolveRemoteWorkspaceTrust(current, remoteRoot, depsRef.current)
      .then((next) => {
        if (!cancelled) setTrust(next)
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setTrust({ state: "unavailable", key: null, fingerprints: [], error: message(cause) })
        }
      })
      .finally(() => {
        if (!cancelled) setPending(false)
      })
    return () => {
      cancelled = true
    }
  }, [profileKey, remoteRoot, tick])

  useEffect(() => {
    if (!profileKey) return
    const stop = onRemoteTrustChange(refresh)
    const onFocus = () => refresh()
    window.addEventListener("focus", onFocus)
    return () => {
      stop()
      window.removeEventListener("focus", onFocus)
    }
  }, [profileKey, refresh])

  const change = useCallback(
    async (kind: "grant" | "revoke"): Promise<boolean> => {
      if (!profile || !remoteRoot) return false
      setPending(true)
      setError(null)
      try {
        if (kind === "grant") {
          const next = await trustRemoteWorkspace(profile, remoteRoot, depsRef.current)
          setTrust(next)
          if (next.error) {
            setError(next.error)
            return false
          }
          return next.state === "trusted"
        }
        await revokeRemoteWorkspaceTrust(profile, remoteRoot, depsRef.current)
        setTrust(await resolveRemoteWorkspaceTrust(profile, remoteRoot, depsRef.current))
        return true
      } catch (cause) {
        setError(message(cause))
        return false
      } finally {
        setPending(false)
      }
    },
    [profile, remoteRoot]
  )

  const trustFolder = useCallback(() => change("grant"), [change])
  const revokeFolder = useCallback(() => change("revoke"), [change])

  return useMemo(
    () => ({
      profile,
      profileProblem,
      trust: profile ? trust : null,
      pending,
      error,
      refresh,
      trustFolder,
      revokeFolder,
    }),
    [profile, profileProblem, trust, pending, error, refresh, trustFolder, revokeFolder]
  )
}
