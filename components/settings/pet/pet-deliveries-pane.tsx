"use client"

/**
 * Settings → Pet → Deliveries (ADR-0273 §10, §13): the sources whose messages
 * the person stopped, and letting one back. Stopping happens on a message.
 */

import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { InboxIcon } from "lucide-react"

import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { Button } from "@/components/ui/button"
import { getPetState } from "@/lib/db/pet"
import { restoreDeliverySource } from "@/lib/pet/delivery/live"

/** The kind half of a `<kind>:<id>` key, when this build knows it. */
function kindOf(key: string): "plugin" | "workflow" | "agent" | null {
  const kind = key.slice(0, key.indexOf(":"))
  return kind === "plugin" || kind === "workflow" || kind === "agent" ? kind : null
}

export function PetDeliveriesPane() {
  const t = useTranslations("settings.pet.deliveries")
  const stopped = useLiveQuery(async () => (await getPetState()).stoppedSources, [])

  return (
    <div data-testid="pet-deliveries-pane">
      <SettingsStack>
        <SettingsBlock
          settingId="pet-deliveries-stopped"
          icon={<InboxIcon />}
          title={t("title")}
          description={t("description")}
        >
          {stopped && stopped.length > 0 ? (
            <ul className="divide-y divide-border/60 rounded-md border">
              {stopped.map(({ key, name }) => {
                const kind = kindOf(key)
                return (
                  <li key={key} className="flex items-center justify-between gap-3 px-3 py-1.5">
                    <span className="min-w-0">
                      <span className="block truncate text-sm">{name}</span>
                      {kind ? (
                        <span className="text-xs text-muted-foreground">{t(`kinds.${kind}`)}</span>
                      ) : null}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void restoreDeliverySource(key).catch(() => toast.error(t("failed")))
                      }
                    >
                      {t("restore", { name })}
                    </Button>
                  </li>
                )
              })}
            </ul>
          ) : stopped ? (
            <p className="text-xs text-muted-foreground">{t("empty")}</p>
          ) : null}
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}
