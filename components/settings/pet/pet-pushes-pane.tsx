"use client"

/**
 * Settings → Pet → Pushes (ADR-0273 §9, §13): which messages the pet may start
 * itself, when it keeps quiet, and the topics it watches for news.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { BellIcon, MoonStarIcon, NewspaperIcon, XIcon } from "lucide-react"

import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { getPetState } from "@/lib/db/pet"
import {
  addWatchTopic,
  removeWatchTopic,
  RESEARCH_PER_DAY,
  TOPIC_MAX_CHARS,
  WATCH_LIST_LIMIT,
} from "@/lib/pet/push/watch-list"
import { usePetSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { DEFAULT_PET_PUSH, type PetPushSettings } from "@cognia/plugin-contract/types/pet/index"

const SOURCES = ["greeting", "brief", "reminder"] as const

function savePush(change: (latest: PetPushSettings) => PetPushSettings): void {
  void updatePetSettings((latest) => ({
    ...latest,
    push: change(latest.push ?? DEFAULT_PET_PUSH),
  })).catch((error: unknown) => console.warn("the pet's push settings were not saved", error))
}

export function PetPushesPane() {
  const t = useTranslations("settings.pet.pushes")
  const push = usePetSettingsView((s) => s?.petSettings?.push) ?? DEFAULT_PET_PUSH
  const { quietHours } = push
  const setQuiet = (patch: Partial<PetPushSettings["quietHours"]>) =>
    savePush((latest) => ({ ...latest, quietHours: { ...latest.quietHours, ...patch } }))

  return (
    <div data-testid="pet-pushes-pane">
      <SettingsStack>
        <SettingsBlock
          settingId="pet-pushes-sources"
          icon={<BellIcon />}
          title={t("sources.title")}
          description={t("sources.description")}
        >
          <ul className="space-y-3">
            {SOURCES.map((source) => (
              <li key={source} className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-0.5">
                  <Label htmlFor={`pet-push-${source}`}>{t(`sources.${source}.label`)}</Label>
                  <p className="text-xs text-pretty text-muted-foreground">
                    {t(`sources.${source}.description`)}
                  </p>
                </div>
                <Switch
                  id={`pet-push-${source}`}
                  checked={push[source]}
                  onCheckedChange={(on) => savePush((latest) => ({ ...latest, [source]: on }))}
                />
              </li>
            ))}
          </ul>
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-pushes-quiet"
          icon={<MoonStarIcon />}
          title={t("quiet.title")}
          description={t("quiet.description")}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Switch
              id="pet-push-quiet"
              aria-label={t("quiet.title")}
              checked={quietHours.enabled}
              onCheckedChange={(enabled) => setQuiet({ enabled })}
            />
            {(["start", "end"] as const).map((edge) => (
              <Label key={edge} className="flex items-center gap-2 text-xs font-normal">
                {t(`quiet.${edge}`)}
                <Input
                  type="time"
                  className="h-8 w-28"
                  value={quietHours[edge]}
                  disabled={!quietHours.enabled}
                  onChange={(event) => {
                    // Cleared halfway through typing: keep the last whole time.
                    if (event.target.value) setQuiet({ [edge]: event.target.value })
                  }}
                />
              </Label>
            ))}
          </div>
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-pushes-watch"
          icon={<NewspaperIcon />}
          title={t("watch.title")}
          description={t("watch.description", { max: WATCH_LIST_LIMIT, perDay: RESEARCH_PER_DAY })}
        >
          <WatchList />
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}

function WatchList() {
  const t = useTranslations("settings.pet.pushes.watch")
  const format = useFormatter()
  const topics = useLiveQuery(async () => (await getPetState()).watchList, [])
  const [draft, setDraft] = useState("")

  const add = async () => {
    const result = await addWatchTopic(draft)
    if (result === "added") setDraft("")
    else if (result !== "empty") toast.warning(t(result, { max: WATCH_LIST_LIMIT }))
  }

  return (
    <div className="space-y-3">
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void add().catch(() => toast.error(t("failed")))
        }}
      >
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={TOPIC_MAX_CHARS}
          placeholder={t("placeholder")}
          aria-label={t("add")}
        />
        <Button type="submit" variant="outline" disabled={!draft.trim()}>
          {t("add")}
        </Button>
      </form>
      {topics && topics.length > 0 ? (
        <ul className="divide-y divide-border/60 rounded-md border" data-testid="pet-watch-list">
          {topics.map((entry) => (
            <li key={entry.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm" title={entry.topic}>
                  {entry.topic}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {entry.lastResearchedAt === null
                    ? t("unchecked")
                    : t("checked", {
                        when: format.dateTime(new Date(entry.lastResearchedAt), {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        }),
                      })}
                </span>
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 shrink-0"
                aria-label={t("remove", { topic: entry.topic })}
                onClick={() =>
                  void removeWatchTopic(entry.id).catch(() => toast.error(t("failed")))
                }
              >
                <XIcon className="size-3.5" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : topics ? (
        <p className="text-xs text-muted-foreground">{t("empty")}</p>
      ) : null}
    </div>
  )
}
