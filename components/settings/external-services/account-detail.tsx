"use client"

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"

import { DeviceAuthorizationDialog } from "@/components/plugins/auth/device-authorization-dialog"
import { RuntimeSupportNotice } from "@/components/plugins/auth/runtime-support-notice"
import { ConfirmActionDialog } from "@/components/shared/confirm-action-dialog"
import { ActionList } from "@/components/surface/action-list"
import { FactList, FactRow } from "@/components/surface/fact-list"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useAccountActions } from "@/hooks/external-services/use-account-actions"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import type { ConnectionView, ConsumerGrantView } from "@/lib/external-services/connection-view"
import {
  ServiceDetailFrame,
  ServiceError,
  ServiceNote,
  ServiceSection,
  ServiceStatusChip,
} from "./service-detail-frame"

/** One signed-in account: who issued it, which plugins use it, and how to end that. */
export function AccountDetail({ entry }: { entry: Extract<ServiceEntry, { kind: "account" }> }) {
  const t = useTranslations("settings.externalServices")
  const actions = useAccountActions()
  const [leaving, setLeaving] = useState(false)
  const { view } = entry
  const { connection } = view
  const support = actions.supportFor(connection.providerId, connection.ownerPluginId)
  return (
    <ServiceDetailFrame
      entry={entry}
      testId={`account-${connection.id}`}
      actions={
        <>
          {view.canReconnect && (
            <Button
              size="sm"
              disabled={actions.busy || support?.availability === "blocked"}
              onClick={() => void actions.reconnect(view)}
            >
              {t("connections.reconnect")}
            </Button>
          )}
          {view.managedAt ? (
            <Button asChild size="sm" variant="outline">
              <Link href={view.managedAt}>{t("connections.manage")}</Link>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={actions.busy}
              onClick={() => setLeaving(true)}
            >
              {t("connections.disconnect")}
            </Button>
          )}
        </>
      }
    >
      <AccountFailure actions={actions} />
      {(connection.status === "needs-reauth" || connection.status === "provider-unavailable") && (
        <ServiceNote tone="attention">{t(`connections.hint.${connection.status}`)}</ServiceNote>
      )}
      {support && support.availability !== "supported" && (
        <ServiceNote tone={support.availability === "blocked" ? "attention" : "idle"}>
          <RuntimeSupportNotice support={support} />
        </ServiceNote>
      )}

      <ServiceSection
        id="account-consumers"
        title={t("connections.consumers")}
        meta={view.consumers.length || undefined}
      >
        {view.consumers.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("connections.noConsumers")}</p>
        ) : (
          <ActionList>
            {view.consumers.map((consumer) => (
              <Consumer
                key={consumer.pluginId}
                consumer={consumer}
                busy={actions.busy}
                onRevoke={
                  view.managedAt
                    ? undefined
                    : () => void actions.revokeConsumer(view, consumer.pluginId)
                }
              />
            ))}
          </ActionList>
        )}
      </ServiceSection>

      <ServiceSection id="account-facts" title={t("detail.facts")}>
        <FactList>
          <FactRow label={t("connections.issuer")} mono>
            {connection.issuer}
          </FactRow>
          {(connection.tenantLabel || connection.tenantId) && (
            <FactRow label={t("connections.tenant")}>
              {connection.tenantLabel ?? connection.tenantId}
            </FactRow>
          )}
          <FactRow label={t("connections.principal")}>
            {t(`connections.principalKind.${connection.principalKind}`)}
          </FactRow>
          <FactRow label={t("connections.scopes")}>
            {connection.scopes.join(", ") || t("connections.none")}
          </FactRow>
        </FactList>
      </ServiceSection>

      <ConfirmActionDialog
        open={leaving}
        onOpenChange={setLeaving}
        title={t("connections.disconnectTitle", { account: connection.accountLabel })}
        description={t("connections.disconnectDescription")}
        confirmLabel={t("connections.disconnectConfirm")}
        cancelLabel={t("actions.cancel")}
        onConfirm={() => void actions.disconnect(view)}
      />
      {actions.authorization && (
        <DeviceAuthorizationDialog
          authorization={actions.authorization}
          onClose={actions.closeAuthorization}
        />
      )}
    </ServiceDetailFrame>
  )
}

/** What went wrong with an account action, and what this device lacks for it. */
export function AccountFailure({
  actions: { failure },
}: {
  actions: Pick<ReturnType<typeof useAccountActions>, "failure">
}) {
  const t = useTranslations("settings.externalServices.connections")
  if (!failure) return null
  return (
    <div className="space-y-2">
      <ServiceError>
        {t(failure.kind === "identity-conflict" ? "identityConflict" : "failed")}
      </ServiceError>
      {failure.support && <RuntimeSupportNotice support={failure.support} />}
    </div>
  )
}

function Consumer({
  consumer,
  busy,
  onRevoke,
}: {
  consumer: ConnectionView["consumers"][number]
  busy: boolean
  /** Absent where the account is managed on a page of its own. */
  onRevoke?: () => void
}) {
  const t = useTranslations("settings.externalServices.connections")
  const reads = operationsOf(consumer.grants, "readOperations")
  const writes = operationsOf(consumer.grants, "writeOperations")
  return (
    <Collapsible asChild>
      <li className="px-3 py-2">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h4 className="truncate text-sm">{consumer.name}</h4>
              {consumer.grants.some((grant) => grant.needsReapproval) && (
                <ServiceStatusChip tone="attention">{t("needsReapproval")}</ServiceStatusChip>
              )}
            </div>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="group -ml-1.5 h-6 gap-1 px-1.5 text-xs font-normal text-muted-foreground"
              >
                {t("operations", { read: reads.length, write: writes.length })}
                <ChevronDownIcon
                  aria-hidden
                  className="size-3 transition-transform group-data-[state=open]:rotate-180"
                />
              </Button>
            </CollapsibleTrigger>
          </div>
          {onRevoke && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label={t("revokeConsumer", { plugin: consumer.name })}
              onClick={onRevoke}
            >
              {t("revoke")}
            </Button>
          )}
        </div>
        <CollapsibleContent>
          <dl className="space-y-1.5 pt-1.5 pb-1 text-xs">
            {(
              [
                ["readOperations", reads],
                ["writeOperations", writes],
              ] as const
            ).map(
              ([label, operations]) =>
                operations.length > 0 && (
                  <div key={label}>
                    <dt className="font-medium">{t(label)}</dt>
                    <dd className="break-words font-mono text-[11px] text-muted-foreground">
                      {operations.join(", ")}
                    </dd>
                  </div>
                )
            )}
          </dl>
        </CollapsibleContent>
      </li>
    </Collapsible>
  )
}

const operationsOf = (
  grants: readonly ConsumerGrantView[],
  kind: "readOperations" | "writeOperations"
) => [...new Set(grants.flatMap((grant) => grant[kind]))]
