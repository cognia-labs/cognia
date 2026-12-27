"use client"

/**
 * Whether a plugin's unsandboxed code is trusted to run, and the way to change
 * it. The trust belongs to the Host that runs the plugin: this process on the
 * desktop, the paired Host on a phone or a web page, which this asks.
 */

import { useCallback, useEffect, useState } from "react"

import { usePluginErrorMessage } from "@/hooks/plugins/use-plugin-error-message"
import { usePluginPackageRoute } from "@/hooks/plugins/use-plugin-package-route"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import {
  readFrontendTrustOnHost,
  setFrontendTrustOnHost,
} from "@/lib/plugin/lifecycle/paired-host-packages"

export interface UsePluginFrontendTrust {
  /** Null while the paired Host has not said. */
  trusted: boolean | null
  /** The paired Host decides, not this device. */
  onHost: boolean
  /** A change is on its way to the Host, which may be waiting for an approval. */
  pending: boolean
  /** Localized reason this device cannot change it, otherwise null. */
  blockedText: string | null
  /** Localized reason the last read or change failed, otherwise null. */
  error: string | null
  setTrusted: (next: boolean) => void
}

/** `applicable` is false for a plugin that needs no trust; nothing is read then. */
export function usePluginFrontendTrust(
  pluginId: string,
  applicable: boolean
): UsePluginFrontendTrust {
  const onHost = isMirroredPluginClient()
  const { route, blockedText } = usePluginPackageRoute("trust")
  const describe = usePluginErrorMessage()
  // Each names its plugin: the page may show another one before an answer comes.
  const [answer, setAnswer] = useState<{ pluginId: string; trusted: boolean } | null>(null)
  const [failure, setFailure] = useState<{ pluginId: string; cause: unknown } | null>(null)
  const [pendingFor, setPendingFor] = useState<string | null>(null)

  // A device that may not administer the Host may still see what it trusts.
  const readable =
    applicable &&
    onHost &&
    (route.kind === "host" || (route.kind === "blocked" && route.reason === "notAllowed"))
  useEffect(() => {
    if (!readable) return
    let current = true
    readFrontendTrustOnHost(pluginId).then(
      (trusted) => {
        if (!current) return
        setAnswer({ pluginId, trusted })
        setFailure(null)
      },
      (cause: unknown) => {
        if (current) setFailure({ pluginId, cause })
      }
    )
    return () => {
      current = false
    }
  }, [pluginId, readable])

  const setTrusted = useCallback(
    (next: boolean) => {
      if (!onHost) {
        // Fire-and-forget: withdrawing it also disables a running plugin behind
        // the manager's lifecycle lock; the trust itself holds at once.
        void getPluginManager().setFrontendTrust(pluginId, next)
        setAnswer({ pluginId, trusted: next })
        return
      }
      setPendingFor(pluginId)
      setFailure(null)
      void setFrontendTrustOnHost(pluginId, next)
        .then(
          (trusted) => setAnswer({ pluginId, trusted }),
          (cause: unknown) => {
            if (!(cause instanceof PluginInstallCancelledError)) setFailure({ pluginId, cause })
          }
        )
        .finally(() => setPendingFor((held) => (held === pluginId ? null : held)))
    },
    [onHost, pluginId]
  )

  let trusted: boolean | null = null
  if (answer?.pluginId === pluginId) trusted = answer.trusted
  else if (applicable && !onHost) trusted = getPluginManager().isFrontendTrusted(pluginId)

  return {
    trusted,
    onHost,
    pending: pendingFor === pluginId,
    blockedText: onHost ? blockedText : null,
    error: failure?.pluginId === pluginId ? describe(failure.cause) : null,
    setTrusted,
  }
}
