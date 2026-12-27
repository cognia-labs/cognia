"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { isIntegrationAccountRemovalPending, updateIntegrationAccount } from "@/lib/db/integrations"
import { countIntegrationAccountConsumers } from "@/lib/integrations/account-consumers"
import { IntegrationAccountRemovalDialog } from "./account-removal-dialog"
import { IntegrationAccountWebhookDialog } from "./account-webhook-dialog"

export interface IntegrationAccountControlsProps {
  account: IntegrationAccountRow
  /** Integrations run on this device, so its webhook listener can be changed here. */
  runsHere: boolean
}

/** Pause, change the webhook, remove; and what the first of them stops. */
export function IntegrationAccountControls({ account, runsHere }: IntegrationAccountControlsProps) {
  const t = useTranslations("integrations.accounts")
  const removing = useLiveQuery(() => isIntegrationAccountRemovalPending(account.id), [account.id])
  const consumers = useLiveQuery(
    () =>
      countIntegrationAccountConsumers({
        id: account.id,
        pluginId: account.pluginId,
        integrationId: account.integrationId,
      }).catch(() => undefined),
    [account.id, account.pluginId, account.integrationId]
  )
  const [dialog, setDialog] = useState<"webhook" | "removal">()
  const [notice, setNotice] = useState<string>()

  if (removing) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("removal.continuing")}
      </p>
    )
  }

  const named = { account: account.label }
  const setEnabled = (enabled: boolean) => {
    setNotice(undefined)
    updateIntegrationAccount(account.pluginId, account.id, { enabled }).catch(() =>
      setNotice(t("switchFailed"))
    )
  }
  const idle = consumers && consumers.inbox + consumers.workflows + consumers.bots === 0

  return (
    <div className="space-y-2 border-t pt-2">
      {consumers && (
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>
            {!account.enabled
              ? t("effect.paused", { ...consumers })
              : idle
                ? t("effect.idle")
                : t("effect.feeds", { ...consumers })}
          </p>
          {consumers.inbox > 0 && <p>{t("effect.subscription")}</p>}
        </div>
      )}
      {notice && (
        <p role="status" className="text-xs">
          {notice}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-label={t(account.enabled ? "pauseTarget" : "resumeTarget", named)}
          onClick={() => setEnabled(!account.enabled)}
        >
          {account.enabled ? t("pause") : t("resume")}
        </Button>
        {account.ingressEndpoint && runsHere && (
          <Button
            size="sm"
            variant="outline"
            aria-label={t("webhook.changeTarget", named)}
            onClick={() => {
              setNotice(undefined)
              setDialog("webhook")
            }}
          >
            {t("webhook.change")}
          </Button>
        )}
        <Button
          size="sm"
          variant="destructive"
          aria-label={t("removal.target", named)}
          onClick={() => setDialog("removal")}
        >
          {t("removal.confirm")}
        </Button>
      </div>
      {dialog === "webhook" && (
        <IntegrationAccountWebhookDialog
          account={account}
          onClose={() => setDialog(undefined)}
          onChanged={setNotice}
        />
      )}
      {dialog === "removal" && (
        <IntegrationAccountRemovalDialog
          account={account}
          onClose={() => setDialog(undefined)}
          onPause={account.enabled ? () => setEnabled(false) : undefined}
        />
      )}
    </div>
  )
}
