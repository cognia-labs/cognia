"use client"

import { useEffect, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { useExternalServiceRuntimeProfile } from "@/hooks/plugins/use-external-service-runtime-profile"
import { useConnectorIngress } from "@/hooks/use-connector-ingress"
import { listPlugins } from "@/lib/db/plugins"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { ConnectionView } from "@/lib/external-services/connection-view"
import {
  EXTERNAL_SERVICE_RUNTIME_SUPPORT,
  resolveAuthMethodSupport,
  type RuntimeSupportCell,
} from "@/lib/external-services/runtime-support"
import { AuthConnectError, connectProvider } from "@/lib/plugin/auth/connect"
import {
  ConnectionIdentityConflict,
  disconnect,
  getHostConnectionDriver,
  type HostDeviceAuthorization,
} from "@/lib/plugin/auth/connection-manager"
import { revokeConsumerAccess } from "@/lib/plugin/auth/revoke-consumer-access"
import { collectPluginRuntimeProfileDiagnostics } from "@/lib/plugin/core/runtime-compatibility"

const SUPPORT_CELLS = Object.values(EXTERNAL_SERVICE_RUNTIME_SUPPORT).flatMap(Object.values)

const supportForReason = (reason: unknown): RuntimeSupportCell | undefined =>
  SUPPORT_CELLS.find((cell) => cell.reason === reason)

export interface AccountActionFailure {
  kind: "identity-conflict" | "failed"
  /** What this runtime lacks, when that is the reason. */
  support?: RuntimeSupportCell
}

const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const

/** Sign in, sign in again, disconnect and revoke, all asked for by the person at this page. */
export function useAccountActions() {
  const profile = useExternalServiceRuntimeProfile()
  const plugins = useLiveQuery(() => listPlugins(), [], [])
  const ingress = useConnectorIngress()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<AccountActionFailure | null>(null)
  const [authorization, setAuthorization] = useState<HostDeviceAuthorization | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** Whether this device can sign in to a provider, for the providers of plugins. */
  const supportFor = (providerId: string, owner: string | null): RuntimeSupportCell | undefined => {
    const manifest = plugins.find((plugin) => plugin.id === owner)?.manifest as unknown as
      PluginManifest | undefined
    if (!manifest) return undefined
    const blocked = collectPluginRuntimeProfileDiagnostics(manifest, profile.local, profile).find(
      (item) => item.severity === "error" && item.reason
    )
    const reason = supportForReason(blocked?.reason)
    if (reason) return { ...reason, availability: "blocked" }
    const provider = manifest.authProviders?.find((item) => item.id === providerId)
    if (!provider) return undefined
    const methods = (provider.methods ?? ["oauth-pkce"]).map((method) =>
      resolveAuthMethodSupport(method, profile, provider)
    )
    return (
      methods.find((item) => item.availability === "supported") ??
      methods.find((item) => item.availability === "degraded") ??
      methods[0]
    )
  }

  /** Resolves to `undefined` after a failure, which `failure` then describes. */
  const run = async <T>(action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true)
    setFailure(null)
    try {
      return await action()
    } catch (error) {
      const support = error instanceof AuthConnectError && supportForReason(error.reason)
      setFailure({
        kind: error instanceof ConnectionIdentityConflict ? "identity-conflict" : "failed",
        ...(support ? { support: { ...support, recovery: error.details.recovery } } : {}),
      })
      return undefined
    } finally {
      setBusy(false)
    }
  }

  return {
    busy,
    failure,
    supportFor,
    /** A sign-in that waits for a code on another device. */
    authorization,
    closeAuthorization: () => setAuthorization(null),
    connect: (providerId: string) =>
      run(() => connectProvider({ providerId, scopes: [], credentialContext })),
    reconnect: ({ connection }: ConnectionView) =>
      run(async () => {
        const driver =
          connection.ownerPluginId === null
            ? getHostConnectionDriver(connection.providerId)
            : undefined
        if (!driver?.reauthorize) {
          await connectProvider({
            providerId: connection.providerId,
            reconnect: connection.id,
            scopes: [...connection.scopes],
            credentialContext,
          })
          return
        }
        const result = await driver.reauthorize(connection.id, {
          ingressBase: ingress.base,
          credentialContext,
        })
        if (!result) return
        if (mounted.current) setAuthorization(result)
        else await result.cancel()
      }),
    disconnect: ({ connection }: ConnectionView) =>
      run(() => disconnect(connection.id, { revoke: true, credentialContext })),
    revokeConsumer: ({ connection }: ConnectionView, pluginId: string) =>
      run(() => revokeConsumerAccess(connection.id, pluginId)),
  }
}
