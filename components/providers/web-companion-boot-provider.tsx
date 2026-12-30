"use client"

import { useEffect, useState } from "react"

import { usePlatform } from "@/hooks/use-platform"
import { getActiveBrowserVault } from "@/lib/runtime/browser-vault"
import { hasStoredWebPairing, hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { parseHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { classifyWsHost } from "@/lib/connectivity/lan-classify"
import {
  runtimeHostSnapshotFromManifest,
  setRuntimeSnapshot,
  updateRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { registerRuntimeTargetSubscriptionStopper } from "@/lib/runtime/runtime-target-lifecycle"
import { hostSnapshotGrantsNothing } from "@/lib/runtime/operation-availability"
import { assertMirrorAnswered, runStagedSyncDown } from "@/lib/sync/companion-sync"
import {
  describeCompanionCredentialDiagnosis,
  diagnoseCompanionCredential,
} from "@/lib/companion/credential-availability"
// The sentinel this provider PUBLISHES, and `companion-outbound-runner-provider`
// refuses to install as a routing context. Producer and consumer share the
// constant so a rename cannot silently un-guard the consumer.
import { PLACEHOLDER_WEB_COMPANION_TARGET_ID } from "@/lib/runtime/runtime-target"
import {
  hydrateCompanionConfig,
  isCompanionTransportSuspended,
} from "@/lib/tauri/transport-companion"
import { transport } from "@/lib/tauri"
import { loggers } from "@cognia/logging"
import { openHostMirror } from "@/lib/sync/host-mirror"
import {
  notifyWebHostBindingsFailed,
  notifyWebHostBindingsReady,
  registerWebHostBindingOwner,
} from "@/lib/companion/web-host-binding-lifecycle"
import { asPlaneHealthSource, startHostLink } from "@/lib/companion/host-link"
import {
  createWakeableSleep,
  waitForHostManifest,
  type HostRefusal,
} from "@/lib/companion/host-manifest-retry"

const log = loggers.shell

/**
 * Cloud-companion boot for the PLAIN BROWSER (ADR-0059 C1).
 *
 * The web build becomes a thin client of a cognia-server when
 * `hasWebCompanionTarget()` is true (build-time server URL or an existing
 * pairing). This is the browser sibling of `CompanionBootProvider` minus
 * everything Capacitor: no native plugins, no push, no deeplinks, no status
 * bar — just config hydration, an honest runtime snapshot, and the sync
 * installers (which are webview-agnostic).
 *
 * It never navigates. An unusable or absent pairing is published as a
 * `requires-pairing` snapshot and `SurfaceAvailabilityBoundary` offers `/pair`
 * on the surfaces that need a Host.
 *
 * No-op on Tauri (the desktop IS the server) and on Capacitor (the mobile
 * provider owns boot there). Also a no-op on web-standalone — a browser with
 * no server target keeps the BYOK stub behavior.
 */
export function WebCompanionBootProvider({ children }: { children: React.ReactNode }) {
  const platform = usePlatform()
  const [configRevision, setConfigRevision] = useState(0)

  useEffect(() => {
    if (platform !== "web") return
    const unregisterOwner = registerWebHostBindingOwner()
    const onConfigChanged = () => setConfigRevision((revision) => revision + 1)
    window.addEventListener("cognia:companion-config-changed", onConfigChanged)
    return () => {
      window.removeEventListener("cognia:companion-config-changed", onConfigChanged)
      unregisterOwner()
    }
  }, [platform])

  useEffect(() => {
    if (platform !== "web") return
    if (isCompanionTransportSuspended()) {
      notifyWebHostBindingsFailed(new Error("Web Host transport is suspended."))
      return
    }

    const companionConfigured = hasWebCompanionTarget()
    // A build-time `NEXT_PUBLIC_COGNIA_SERVER_URL` makes this browser a thin
    // client, but it is NOT a credential: without a stored pairing there is
    // nothing to connect with. Tracked separately so the opening snapshot can
    // say "offline, needs pairing" instead of spinning on "connecting" — the
    // state that used to read as paired everywhere the snapshot is consumed.
    const storedPairing = hasStoredWebPairing()
    const vaultUnlocked = Boolean(getActiveBrowserVault())
    if (!companionConfigured) {
      setRuntimeSnapshot({
        target: { id: "web-standalone", kind: "standalone", platform: "web" },
        vaultState: vaultUnlocked ? "unlocked" : "locked",
        connectionState: "online",
      })
      notifyWebHostBindingsFailed(new Error("No Web Host companion target is configured."))
      return
    }

    // `unavailable` is the credential axis, not the Vault axis: it is what
    // `resolveSurfaceAvailability` reads as `requires-pairing`, and therefore
    // the only state that offers `/pair` as the recovery. An unlocked Vault
    // with no pairing used to report `unlocked` + `offline`, which resolved to
    // a bare "you are offline" screen with no way to pair from it.
    const unpairedVaultState = vaultUnlocked ? "unavailable" : "locked"
    setRuntimeSnapshot({
      target: {
        id: "web-companion",
        kind: "companion",
        platform: "web",
        hostKind: "cloud",
      },
      vaultState: storedPairing ? (vaultUnlocked ? "unlocked" : "locked") : unpairedVaultState,
      connectionState: storedPairing ? "connecting" : "offline",
    })

    let cancelled = false
    const cleanup: Array<() => void> = []
    let disposed = false
    const disposeSubscriptions = () => {
      if (disposed) return
      disposed = true
      cancelled = true
      for (const dispose of cleanup) {
        try {
          dispose()
        } catch {
          // teardown is best-effort
        }
      }
    }
    const unregisterSubscriptionStopper =
      registerRuntimeTargetSubscriptionStopper(disposeSubscriptions)

    void (async () => {
      const config = await hydrateCompanionConfig()
      if (cancelled) return

      if (!config) {
        // `load()` collapses four unrelated causes into one null. Re-derive
        // which one it was before naming it, or the pairing panel reports
        // "credential is unavailable" for a locked Vault, an unpaired client
        // and a half-written record alike — and every remedy it then offers is
        // a guess. Read-only, so it is safe on this failure path.
        const diagnosis = await diagnoseCompanionCredential()
        // The diagnosis is a second await, and `disposeSubscriptions` (which
        // `restartWebHostBindings` calls) can land inside it. Publishing after
        // that clobbers the snapshot the newer boot just wrote, pinning the UI
        // on "requires pairing" for a pairing that succeeded.
        if (cancelled) return
        notifyWebHostBindingsFailed(
          new Error(
            `The selected Web Host credential is unavailable: ${describeCompanionCredentialDiagnosis(diagnosis)}.`
          )
        )
        updateRuntimeSnapshot({
          vaultState: getActiveBrowserVault() ? "unavailable" : "locked",
          connectionState: "offline",
          host: undefined,
        })
        // Deliberately no navigation. `SurfaceAvailabilityBoundary` resolves
        // this snapshot to `requires-pairing` and offers `/pair` on the
        // surfaces that actually need a Host, which leaves the rest of the app
        // (settings, account, the pair flow itself) reachable. Redirecting from
        // here fought that boundary and hijacked whatever route the user asked
        // for — including the ones that would have let them fix the pairing.
        log.info("web companion: no usable Host credential — surfaces will prompt to pair")
        return
      }

      updateRuntimeSnapshot({
        target: {
          id: config.targetId ?? PLACEHOLDER_WEB_COMPANION_TARGET_ID,
          kind: "companion",
          platform: "web",
          hostKind: classifyWsHost(config.baseUrl) === "ws-lan" ? "desktop" : "cloud",
        },
      })

      // The socket's own state stands in only until the manifest is read. From
      // then on one owner publishes: the host link, or the RPC plane alone for
      // a restricted device (ADR-0245). A socket that drops beside a relay
      // that still delivers is not a lost Host.
      let linkOwned = false
      let manifestGrantsNothing = false

      const statefulTransport = asConnectionStateTransport(transport)
      if (statefulTransport) {
        const applyConnectionState = (state: CompanionConnectionState) => {
          if (linkOwned) return
          updateRuntimeSnapshot({
            connectionState:
              state === "offline" || state === "unauthenticated" ? "offline" : "connecting",
          })
        }
        applyConnectionState(statefulTransport.getConnectionState())
        cleanup.push(statefulTransport.onConnectionStateChange(applyConnectionState))
      }

      const planeTransport = asPlaneHealthSource(transport)
      if (!planeTransport) {
        updateRuntimeSnapshot({
          connectionState: "offline",
          host: { compatible: false, operations: [], grants: [] },
        })
        notifyWebHostBindingsFailed(new Error("The selected Web Host transport is unavailable."))
        return
      }

      let bindingsReady = false
      let mirror: ReturnType<typeof openHostMirror> | undefined
      const stopMirror = () => {
        mirror?.stop()
        mirror = undefined
      }
      cleanup.push(stopMirror)

      const loadManifest = async (isCancelled?: () => boolean): Promise<boolean> => {
        const manifestValue = await transport.call("host_feature_manifest", {})
        if (cancelled || isCancelled?.()) return false
        const manifest = parseHostFeatureManifest(manifestValue)
        if (
          manifest?.schemaVersion !== 2 ||
          manifest.transportCapabilities?.eventStreamReady !== 1
        ) {
          stopMirror()
          updateRuntimeSnapshot({
            connectionState: "offline",
            host: { compatible: false, operations: [], grants: [] },
          })
          notifyWebHostBindingsFailed(
            new Error("The selected Web Host manifest is incompatible with event replay.")
          )
          return false
        }
        const host = runtimeHostSnapshotFromManifest(manifest, { hostStateWriteEnabled: false })
        updateRuntimeSnapshot({ host })
        manifestGrantsNothing = hostSnapshotGrantsNothing(host)
        if (!host.compatible || manifestGrantsNothing) {
          stopMirror()
          return host.compatible
        }
        // The Host declares its own namespace, independently of our pairing ID.
        const scope =
          manifest.features["session.state-sync"]?.version === 1
            ? {
                accountId:
                  manifest.hostStateScope?.accountId ?? config.accountId ?? "local-default",
                runtimeTargetId:
                  manifest.hostStateScope?.runtimeTargetId ??
                  config.targetId ??
                  PLACEHOLDER_WEB_COMPANION_TARGET_ID,
              }
            : undefined
        if (mirror && !mirror.matches(scope)) stopMirror()
        const current = (mirror ??= openHostMirror(transport, planeTransport, scope))
        await current.refresh()
        if (cancelled || current.signal.aborted) return false
        if (scope) updateRuntimeSnapshot({ host: runtimeHostSnapshotFromManifest(manifest) })
        return true
      }

      const reportRefusal = (refusal: HostRefusal) => {
        stopMirror()
        updateRuntimeSnapshot({
          connectionState: "offline",
          host: { compatible: false, operations: [], grants: [] },
        })
        log.warn("web companion: host refused the manifest", {
          code: refusal.code,
          error: refusal.message,
        })
        notifyWebHostBindingsFailed(
          new Error(`The Host refused this client: ${refusal.message} (${refusal.code}).`)
        )
      }

      const waitForManifest = async (): Promise<boolean> => {
        const retryWait = createWakeableSleep()
        cleanup.push(() => retryWait.dispose())
        // Retry policy (backoff, the Host's `retryAfterMs`, stopping on a
        // non-retryable refusal) is shared with the phone's boot.
        const outcome = await waitForHostManifest({
          load: loadManifest,
          isCancelled: () => cancelled,
          onRetry: ({ error }) => {
            updateRuntimeSnapshot({ connectionState: "connecting" })
            log.warn("web companion: host manifest unavailable", {
              error: error instanceof Error ? error.message : String(error),
            })
          },
          sleep: (delay) => retryWait.sleep(delay),
        })
        if (outcome.kind === "refused") {
          reportRefusal(outcome.refusal)
          return false
        }
        return outcome.kind === "loaded" && outcome.value
      }

      if (!(await waitForManifest()) || cancelled) return
      linkOwned = true

      const bindingsAvailable = () => {
        if (cancelled || bindingsReady) return
        bindingsReady = true
        notifyWebHostBindingsReady()
      }

      const link = startHostLink({
        planes: planeTransport,
        requiresEvents: true,
        isGrantScoped: () => manifestGrantsNothing,
        loadManifest,
        // Only the `critical` stage gates "online": preferences, characters,
        // the chat list and its per-conversation state. `interactive` and
        // `background` keep draining on the returned run, each behind an idle
        // wait, so they interleave with the shell instead of preceding it. A
        // table that failed on the way stays behind, says so
        // (`useMirrorCatchUp`) and is pulled again.
        catchUp: async () => {
          if (mirror)
            assertMirrorAnswered(await runStagedSyncDown({ signal: mirror.signal }).critical)
        },
        publish: (connectionState) => {
          updateRuntimeSnapshot({ connectionState })
          if (manifestGrantsNothing && connectionState === "online") bindingsAvailable()
        },
        onOnline: async () => {
          const current = mirror
          if (!current) return
          await current.startBackground()
          if (!current.signal.aborted) bindingsAvailable()
        },
        onRefused: reportRefusal,
        onUnauthenticated: () => {
          stopMirror()
          if (!bindingsReady) {
            notifyWebHostBindingsFailed(new Error("Host authentication is required."))
          }
        },
        onRetry: ({ error, delayMs }) => {
          log.warn("web companion: connection recovery failed", {
            error: error instanceof Error ? error.message : String(error),
            retryInMs: delayMs,
          })
        },
      })
      cleanup.push(() => link.stop())
    })()

    return () => {
      unregisterSubscriptionStopper()
      disposeSubscriptions()
    }
  }, [platform, configRevision])

  return <>{children}</>
}

type CompanionConnectionState = "connected" | "reconnecting" | "offline" | "unauthenticated"

interface ConnectionStateTransport {
  getConnectionState(): CompanionConnectionState
  onConnectionStateChange(handler: (state: CompanionConnectionState) => void): () => void
}

function asConnectionStateTransport(value: unknown): ConnectionStateTransport | null {
  if (
    value &&
    typeof value === "object" &&
    "getConnectionState" in value &&
    typeof value.getConnectionState === "function" &&
    "onConnectionStateChange" in value &&
    typeof value.onConnectionStateChange === "function"
  ) {
    return value as ConnectionStateTransport
  }
  return null
}
