"use client"

/**
 * Settings → Pet on a paired phone or browser (ADR-0219 as amended by
 * ADR-0273 §12): the DESKTOP's pet. It draws the figure the desktop shows (its
 * SVG look: skin files stay on the desktop), says whether the figure is open,
 * carries do not disturb, and opens the pet's conversation, which the paired
 * chats hold as an ordinary conversation. Everything comes from the live
 * `pet_get` snapshot; a write is `pet_dnd_set`, then a fresh snapshot.
 */

import { useCallback, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { MessageCircleIcon, MonitorSmartphoneIcon, MoonIcon, RefreshCwIcon } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { PetRenderer } from "@/components/pet/pet-renderer"
import { PetDndControls, type PetDndWriteOutcome } from "@/components/pet/settings/pet-dnd-controls"
import { usePetDnd } from "@/hooks/pet/use-pet-dnd"
import {
  petRemoteDndEnd,
  usePetRemoteSnapshot,
  type UsePetRemoteSnapshotDeps,
} from "@/hooks/pet/use-pet-remote-snapshot"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import type { PetRemoteClient } from "@/lib/pet/remote/client"
import { livePetRemoteClient } from "@/lib/pet/remote/live-transport"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

export interface PetRemotePaneProps {
  /** Injected in tests; the live client routes through the installed transport. */
  getClient?: () => PetRemoteClient
  now?: () => number
}

const systemNow = () => Date.now()

export function PetRemotePane({
  getClient = livePetRemoteClient,
  now = systemNow,
}: PetRemotePaneProps = {}) {
  const t = useTranslations("settings.pet.remote")
  const router = useRouter()
  const hostId = useRemoteHostStore((state) => state.activeHostId)
  const [deps] = useState<UsePetRemoteSnapshotDeps>(() => ({ getClient, now }))
  const { snapshot, fetchedAt, error, refresh } = usePetRemoteSnapshot(true, { ...deps, hostId })

  const until = petRemoteDndEnd(snapshot, fetchedAt)
  // The figure rests while do not disturb runs, and wakes when it runs out
  // even before the next snapshot arrives.
  const resting = usePetDnd(until).active

  const write = useCallback(
    async (durationMs: number | null): Promise<PetDndWriteOutcome> => {
      const result = await getClient().setDnd(durationMs)
      if (!result.ok) return { ok: false, reason: "refused" }
      const fresh = await refresh()
      const at = now()
      if (fresh) return { ok: true, until: petRemoteDndEnd(fresh, at) }
      // The write landed but the read did not: the desktop's own answer says
      // whether a stretch runs, and its length is what was asked for.
      return {
        ok: true,
        until: result.dndUntil === null || durationMs === null ? null : at + durationMs,
      }
    },
    [getClient, refresh, now]
  )

  if (!snapshot) {
    return (
      <div data-testid="pet-remote-pane" data-state={error ? "error" : "loading"}>
        {error ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MonitorSmartphoneIcon />
              </EmptyMedia>
              <EmptyDescription>{t(error)}</EmptyDescription>
            </EmptyHeader>
            <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
              <RefreshCwIcon aria-hidden />
              {t("retry")}
            </Button>
          </Empty>
        ) : (
          <div role="status" aria-busy="true" className="flex flex-col gap-3">
            <span className="sr-only">{t("loading")}</span>
            <Skeleton className="mx-auto size-40 rounded-xl" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        )}
      </div>
    )
  }

  const unavailable = snapshot.availability.available ? null : snapshot.availability.reason
  const figure = snapshot.figure

  return (
    <div data-testid="pet-remote-pane" data-state="ready">
      <SettingsStack>
        <SettingsBlock
          icon={<MonitorSmartphoneIcon />}
          title={t("figure.title")}
          description={t("figure.description")}
        >
          {error ? (
            <Alert data-testid="pet-remote-stale">
              <AlertDescription>{t(`stale.${error}`)}</AlertDescription>
            </Alert>
          ) : null}
          {unavailable ? (
            <Alert data-testid="pet-remote-unavailable">
              <AlertDescription>{t(`unavailable.${unavailable}`)}</AlertDescription>
            </Alert>
          ) : null}
          <div className="flex flex-col items-center gap-2 rounded-xl bg-muted/30 p-5">
            {figure ? (
              <PetRenderer
                bones={figure.bones}
                state={resting ? "sleeping" : "idle"}
                size={160}
                selection={{ skinId: "svg" }}
                renderPriority="configuration"
              />
            ) : null}
            <p data-testid="pet-remote-figure" className="text-sm text-muted-foreground">
              {figure ? t(figure.visible ? "figure.visible" : "figure.hidden") : t("figure.none")}
            </p>
          </div>
          {snapshot.conversationId ? (
            <div className="flex flex-col items-start gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="pet-remote-open-conversation"
                onClick={() => router.push(`/${buildSessionHref(snapshot.conversationId!)}`)}
              >
                <MessageCircleIcon aria-hidden />
                {t("openConversation")}
              </Button>
              <p className="text-xs text-muted-foreground">{t("openConversationHint")}</p>
            </div>
          ) : null}
        </SettingsBlock>

        <SettingsBlock
          icon={<MoonIcon />}
          title={t("dnd.title")}
          description={t("dnd.description")}
        >
          <PetDndControls
            until={until}
            disabled={unavailable === "headless-host"}
            onStart={(durationMs) => write(durationMs)}
            onEnd={() => write(null)}
          />
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}
