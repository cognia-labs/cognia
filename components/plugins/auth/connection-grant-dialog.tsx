"use client"

import { useTranslations } from "next-intl"
import { PlugIcon } from "lucide-react"
import type { AuthConnectionMetadata } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import type { ConnectionGrantOperation } from "@/lib/plugin/auth/connection-prompts"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"

export interface ConnectionGrantDialogProps {
  pluginName: string
  connection: AuthConnectionMetadata
  operations: ConnectionGrantOperation[]
  scopes: string[]
  onApprove: () => void
  onDecline: () => void
  onDismiss: () => void
}

export function ConnectionGrantDialog({
  pluginName,
  connection,
  operations,
  scopes,
  onApprove,
  onDecline,
  onDismiss,
}: ConnectionGrantDialogProps) {
  const t = useTranslations("plugins.auth.connections")
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss()
      }}
    >
      <DialogContent showCloseButton={false} className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="info" icon={<PlugIcon />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">
            {t("grantTitle", { plugin: pluginName })}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("grantDescription", { account: connection.accountLabel })}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("accountLabel")}
                value={connection.accountLabel}
                mono={false}
              />
              <DecisionKeyValueRow label={t("issuerLabel")} value={connection.issuer} />
              {connection.tenantLabel && (
                <DecisionKeyValueRow
                  label={t("tenantLabel")}
                  value={connection.tenantLabel}
                  mono={false}
                />
              )}
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          {(["read", "write"] as const).map((group) => {
            const items = operations.filter((operation) =>
              group === "read" ? operation.risk === "read" : operation.risk !== "read"
            )
            const label = t(group === "read" ? "readOperations" : "writeOperations")
            return (
              items.length > 0 && (
                <section key={group} aria-label={label}>
                  <DecisionSurfaceBox label={label}>
                    <ul className="divide-y divide-border/70 px-3 py-1">
                      {items.map((operation) => (
                        <li key={operation.id} className="space-y-0.5 py-2 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium break-words">
                              {t("operation", {
                                integration: operation.integrationLabel,
                                operation: operation.label,
                              })}
                            </span>
                            {operation.risk === "destructive" && (
                              <DecisionPill tone="danger">{t("destructive")}</DecisionPill>
                            )}
                          </div>
                          <span className="block break-all font-mono text-[11px] text-muted-foreground">
                            {operation.id}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </DecisionSurfaceBox>
                </section>
              )
            )
          })}

          <section aria-label={t("scopesLabel")}>
            <DecisionSurfaceBox label={t("scopesLabel")}>
              <p className="break-words px-3 py-2 font-mono text-xs text-muted-foreground">
                {scopes.join(", ") || t("noScopes")}
              </p>
            </DecisionSurfaceBox>
          </section>
        </DecisionDialogBody>

        <DecisionDialogFooter
          leading={
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              {t("dismiss")}
            </Button>
          }
        >
          <Button
            variant="outline"
            className="text-destructive hover:text-destructive"
            onClick={onDecline}
          >
            {t("decline")}
          </Button>
          <Button onClick={onApprove}>{t("approve")}</Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
