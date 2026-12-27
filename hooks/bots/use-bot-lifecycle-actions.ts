"use client"

/**
 * React binding for the installation lifecycle: install, configure, bind,
 * enable, uninstall.
 *
 * Split from `useBotControlActions` because the two answer different
 * availability questions. The three controls there can travel to a paired
 * Host, and none of these can, so `useBotLifecycleReadiness` reads
 * `resolveBotLifecycleWriteAvailability` rather than a per-command route.
 *
 * The readiness is a subscription, not a mount-time read, for the same reason
 * the controls' is: a desktop pairs with a remote Host after this page is
 * already open, and a control that asked once would keep offering a write
 * that now lands nowhere.
 */

import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  BotControlTargetMissingError,
  BotDefinitionMissingError,
  BotCredentialBindingError,
  BotLifecycleUnavailableError,
  BotNotInstallableError,
  BotWorkAffectedError,
  bindBotCredential,
  controlBotAutomation,
  setBotInputSlot,
  resolveBotAutomationAvailability,
  installBotFromCatalog,
  resolveBotLifecycleWriteAvailability,
  setBotExecutionRoute,
  setBotInstallationEnabled,
  setBotOutboundRecipients,
  uninstallBotInstallation,
  updateBotConfig,
  type AffectedBotWork,
  type BotExecutionRouteInput,
  type BotSettingChangeOptions,
  type InstallBotFromCatalogInput,
} from "@/lib/bot/control-writes"
import {
  bindingForCandidate,
  type BotCredentialCandidate,
} from "@/lib/bot/console/credential-candidates"
import type { OperationAvailability } from "@/lib/runtime/operation-availability"
import { subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import type { BotPolicyGrantInput } from "@/lib/bot/control-writes/lifecycle"
import type { OutboundRecipientGrant } from "@cognia/agent-config-types/action-review"

function subscribeRouteInputs(onChange: () => void): () => void {
  const unsubscribeRemote = subscribeActiveRemoteTransport(onChange)
  const unsubscribeSnapshot = subscribeRuntimeSnapshot(onChange)
  const unsubscribeStore = useRemoteHostStore.subscribe(onChange)
  return () => {
    unsubscribeRemote()
    unsubscribeSnapshot()
    unsubscribeStore()
  }
}

export interface BotLifecycleReadiness {
  availability: OperationAvailability
  can: boolean
  canAutomation?: boolean
}

const SERVER_READINESS: BotLifecycleReadiness = {
  availability: { state: "unsupported", reason: "requires-companion" },
  can: false,
}

export function useBotLifecycleReadiness(): BotLifecycleReadiness {
  const getSnapshot = useCallback((): string => {
    const availability = resolveBotLifecycleWriteAvailability()
    // Serialised so `useSyncExternalStore` compares by value. A fresh object
    // per call would re-render on every store tick forever.
    return JSON.stringify({
      availability,
      can: availability.state === "available",
      canAutomation: resolveBotAutomationAvailability().state === "available",
    })
  }, [])
  const getServerSnapshot = useCallback(() => JSON.stringify(SERVER_READINESS), [])
  const serialised = useSyncExternalStore(subscribeRouteInputs, getSnapshot, getServerSnapshot)
  return JSON.parse(serialised) as BotLifecycleReadiness
}

/** A settings change that was not made, because it would drop accepted work. */
export interface AffectingBotChange {
  work: AffectedBotWork
  /** Make the change and drop the work. Settles the question only if it succeeds. */
  confirm: () => Promise<void>
  /** Leave the setting as it is. */
  dismiss: () => void
}

export interface BotLifecycleActions {
  /** Set while a `bindCredential` or `setInputSlot` waits for the person's answer. */
  affecting: AffectingBotChange | null
  /** Keys of the writes in flight, so one row can show its own spinner. */
  pending: ReadonlySet<string>
  /** Resolves to the new installation id, or undefined when it failed. */
  install: (input: InstallBotFromCatalogInput) => Promise<string | undefined>
  saveConfig: (
    installationId: string,
    config: Record<string, unknown>,
    policyGrant?: BotPolicyGrantInput
  ) => Promise<boolean>
  /** Choose the model lane of the installation's external agents; `null` clears it. */
  saveRoute: (installationId: string, route: BotExecutionRouteInput | null) => Promise<boolean>
  /** Replace the recipients the installation's runs may reach unattended (ADR-0239). */
  saveOutboundRecipients: (
    installationId: string,
    recipients: readonly OutboundRecipientGrant[]
  ) => Promise<boolean>
  bindCredential: (
    installationId: string,
    slotId: string,
    candidate: BotCredentialCandidate | null
  ) => Promise<void>
  controlAutomation: (
    installationId: string,
    action: "pause" | "resume" | "cancel",
    deliveryId?: string
  ) => Promise<void>
  setInputSlot: (installationId: string, triggerId: string, slotId: string | null) => Promise<void>
  setEnabled: (installationId: string, enabled: boolean) => Promise<void>
  uninstall: (installationId: string) => Promise<boolean>
}

export function useBotLifecycleActions(): BotLifecycleActions {
  const t = useTranslations("bots")
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [affecting, setAffecting] = useState<AffectingBotChange | null>(null)

  const withPending = useCallback(async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    setPending((current) => new Set(current).add(key))
    try {
      return await run()
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }, [])

  /**
   * One failure message for every lifecycle write.
   *
   * The four cases a user can act on are told apart. Everything else keeps the
   * underlying message rather than collapsing to "something went wrong", which
   * is the sentence that makes a bug report impossible to act on.
   */
  const report = useCallback(
    (error: unknown) => {
      if (error instanceof BotCredentialBindingError) {
        toast.error(t(`automation.error.${error.reason}`))
        return
      }
      if (error instanceof BotLifecycleUnavailableError) {
        toast.error(t("lifecycle.unavailable"), {
          description: t(`write.reason.${error.availability.reason}`),
        })
        return
      }
      if (error instanceof BotNotInstallableError) {
        toast.error(t("lifecycle.notInstallable"))
        return
      }
      if (error instanceof BotDefinitionMissingError) {
        toast.error(t("lifecycle.definitionMissing"))
        return
      }
      if (error instanceof BotControlTargetMissingError) {
        toast.error(t(`write.missing.${error.what}`))
        return
      }
      // The host wants a person to approve this device first (ADR-0224):
      // not a failure, and the code is what they approve.
      if (error instanceof HostConsentRequiredError) {
        toast.info(t("lifecycle.awaitingApproval", { code: error.consentCode ?? "—" }))
        return
      }
      toast.error(t("write.failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    },
    [t]
  )

  const install = useCallback(
    async (input: InstallBotFromCatalogInput) =>
      withPending(`install:${input.entry.definitionId}`, async () => {
        try {
          const row = await installBotFromCatalog(input)
          toast.success(t("lifecycle.installed", { name: input.entry.name }))
          return row.id
        } catch (error) {
          report(error)
          return undefined
        }
      }),
    [report, t, withPending]
  )

  const saveConfig = useCallback(
    async (
      installationId: string,
      config: Record<string, unknown>,
      policyGrant?: BotPolicyGrantInput
    ) =>
      withPending(`config:${installationId}`, async () => {
        try {
          if (policyGrant) await updateBotConfig(installationId, config, policyGrant)
          else await updateBotConfig(installationId, config)
          toast.success(t("lifecycle.configSaved"))
          return true
        } catch (error) {
          report(error)
          return false
        }
      }),
    [report, t, withPending]
  )

  /**
   * A change that can cost accepted work. The write refuses it with the counts
   * the first time; `affecting` puts the question to the person, and the same
   * change goes out again with their answer.
   */
  const changeSetting = useCallback(
    async (
      key: string,
      write: (options: BotSettingChangeOptions) => Promise<unknown>,
      done: string
    ) => {
      const attempt = (options: BotSettingChangeOptions): Promise<void> =>
        withPending(key, async () => {
          try {
            await write(options)
            setAffecting(null)
            toast.success(done)
          } catch (error) {
            if (error instanceof BotWorkAffectedError) {
              setAffecting({
                work: error.work,
                confirm: () => attempt({ cancelAffectedWork: true }),
                dismiss: () => setAffecting(null),
              })
              return
            }
            report(error)
          }
        })
      await attempt({})
    },
    [report, withPending]
  )

  const bindCredential = useCallback(
    (installationId: string, slotId: string, candidate: BotCredentialCandidate | null) =>
      changeSetting(
        `credential:${slotId}`,
        (options) =>
          bindBotCredential(
            installationId,
            slotId,
            candidate ? bindingForCandidate(candidate) : null,
            options
          ),
        candidate ? t("lifecycle.bound") : t("lifecycle.unbound")
      ),
    [changeSetting, t]
  )

  const controlAutomation = useCallback(
    async (installationId: string, action: "pause" | "resume" | "cancel", deliveryId?: string) => {
      await withPending(`automation:${deliveryId ?? installationId}`, async () => {
        try {
          await controlBotAutomation(installationId, action, deliveryId)
          toast.success(t(`automation.${action}Done`))
        } catch (error) {
          report(error)
        }
      })
    },
    [report, t, withPending]
  )
  const setInputSlot = useCallback(
    (installationId: string, triggerId: string, slotId: string | null) =>
      changeSetting(
        `input:${triggerId}`,
        (options) => setBotInputSlot(installationId, triggerId, slotId, options),
        t("automation.inputSaved")
      ),
    [changeSetting, t]
  )

  const setEnabled = useCallback(
    async (installationId: string, enabled: boolean) => {
      await withPending(`enabled:${installationId}`, async () => {
        try {
          const row = await setBotInstallationEnabled(installationId, enabled)
          // The result, not the request. Asking to enable a Bot with an
          // unbound slot answers `needs_setup`, and reporting "enabled" there
          // would be the console telling the user something the row denies.
          toast.success(t(`lifecycle.status.${row.status}`))
        } catch (error) {
          report(error)
        }
      })
    },
    [report, t, withPending]
  )

  const saveRoute = useCallback(
    async (installationId: string, route: BotExecutionRouteInput | null) =>
      withPending(`route:${installationId}`, async () => {
        try {
          await setBotExecutionRoute(installationId, route)
          toast.success(t("lifecycle.routeSaved"))
          return true
        } catch (error) {
          report(error)
          return false
        }
      }),
    [report, t, withPending]
  )

  const saveOutboundRecipients = useCallback(
    async (installationId: string, recipients: readonly OutboundRecipientGrant[]) =>
      withPending(`recipients:${installationId}`, async () => {
        try {
          await setBotOutboundRecipients(installationId, recipients)
          toast.success(t("lifecycle.recipientsSaved"))
          return true
        } catch (error) {
          report(error)
          return false
        }
      }),
    [report, t, withPending]
  )

  const uninstall = useCallback(
    async (installationId: string) =>
      withPending(`uninstall:${installationId}`, async () => {
        try {
          await uninstallBotInstallation(installationId)
          toast.success(t("lifecycle.uninstalled"))
          return true
        } catch (error) {
          report(error)
          return false
        }
      }),
    [report, t, withPending]
  )

  return useMemo(
    () => ({
      pending,
      affecting,
      install,
      saveConfig,
      saveRoute,
      saveOutboundRecipients,
      bindCredential,
      setEnabled,
      controlAutomation,
      setInputSlot,
      uninstall,
    }),
    [
      pending,
      affecting,
      install,
      saveConfig,
      saveRoute,
      saveOutboundRecipients,
      bindCredential,
      setEnabled,
      controlAutomation,
      setInputSlot,
      uninstall,
    ]
  )
}
