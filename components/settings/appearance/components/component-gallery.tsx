"use client"

/** Every component as a picture of itself. Picking one opens its options beside it. */
import { useDeferredValue, useId, useState, type MouseEvent } from "react"
import { useTranslations } from "next-intl"
import { SearchIcon } from "lucide-react"
import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  COMPONENT_STYLE_GROUPS,
  COMPONENT_STYLE_REGISTRY,
  type ComponentStyleEntry,
  type ComponentStyleGroup,
} from "@/lib/appearance/component-style-registry"
import { changedFields } from "@/lib/appearance/component-styles"
import { cn } from "@/lib/utils"
import type {
  ComponentStyleKey,
  ComponentStyles,
} from "@cognia/plugin-contract/types/appearance/index"
import { ComponentSample } from "./component-samples"
import { stageProps, type StageGround } from "./component-stage"

type Filter = ComponentStyleGroup | "all" | "changed"

export interface ComponentGalleryProps {
  styles: ComponentStyles
  ground: StageGround
  selected: readonly ComponentStyleKey[]
  onSelect: (keys: ComponentStyleKey[]) => void
  onOpenStyle: () => void
  onOpenConversation: () => void
}

const TEXT_LINK =
  "h-auto p-0 text-xs font-normal text-foreground underline decoration-foreground/30 underline-offset-3 hover:decoration-current pointer-coarse:py-1.5 pointer-coarse:text-[13px]"

export function ComponentGallery({
  styles,
  ground,
  selected,
  onSelect,
  onOpenStyle,
  onOpenConversation,
}: ComponentGalleryProps) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const [filter, setFilter] = useState<Filter>("all")
  const [query, setQuery] = useState("")
  const needle = useDeferredValue(query.trim().toLowerCase())

  const changedCount = COMPONENT_STYLE_REGISTRY.filter(({ key }) => styles[key]).length
  const matches = (entry: ComponentStyleEntry) => {
    if (filter === "changed" ? !styles[entry.key] : filter !== "all" && filter !== entry.group) {
      return false
    }
    // The key too, so "dialog" finds it whatever the language.
    const words = [t(`components.${entry.key}.name`), t(`components.${entry.key}.hint`), entry.key]
    return !needle || words.join(" ").toLowerCase().includes(needle)
  }
  const sections = COMPONENT_STYLE_GROUPS.map((group) => ({
    group,
    entries: COMPONENT_STYLE_REGISTRY.filter((entry) => entry.group === group && matches(entry)),
  })).filter(({ entries }) => entries.length > 0)

  const pick = (key: ComponentStyleKey, event: MouseEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey) return onSelect([key])
    if (!selected.includes(key)) return onSelect([...selected, key])
    if (selected.length > 1) onSelect(selected.filter((other) => other !== key))
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2">
        <div className="-ml-2.5 max-w-[calc(100%+0.625rem)] overflow-x-auto">
          <SegmentedControl<Filter>
            variant="chips"
            aria-label={t("filterLabel")}
            value={filter}
            onValueChange={setFilter}
            className="max-w-none"
            options={[
              { value: "all", label: t("all") },
              ...COMPONENT_STYLE_GROUPS.map((group) => ({
                value: group,
                label: t(`groups.${group}`),
              })),
              { value: "changed", label: t("changed", { count: changedCount }) },
            ]}
          />
        </div>
        <div className="relative w-full @sm/appearance-pane:w-36">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("search")}
            aria-label={t("searchAria")}
            className="h-8 pl-8 pointer-coarse:h-10"
          />
        </div>
      </div>
      <p className="mt-2.5 text-xs text-muted-foreground">
        {t.rich("intro", {
          link: (chunks) => (
            <Button variant="link" className={TEXT_LINK} onClick={onOpenStyle}>
              {chunks}
            </Button>
          ),
        })}
      </p>

      {sections.map(({ group, entries }) => {
        const keys = entries.map(({ key }) => key)
        const whole = keys.every((key) => selected.includes(key)) && selected.length === keys.length
        return (
          <section key={group} className="mt-5" aria-label={t(`groups.${group}`)}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3">
              <h3 className="text-xs font-medium text-muted-foreground">{t(`groups.${group}`)}</h3>
              {filter === "changed" || needle ? null : (
                <Button
                  variant="link"
                  aria-pressed={whole}
                  className={cn(
                    TEXT_LINK,
                    "aria-pressed:text-muted-foreground aria-pressed:no-underline"
                  )}
                  onClick={() => onSelect(keys)}
                >
                  {t("editGroup")}
                </Button>
              )}
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-x-3 gap-y-3.5 @4xl/appearance-pane:grid-cols-[repeat(auto-fill,minmax(158px,1fr))] @6xl/appearance-pane:grid-cols-[repeat(auto-fill,minmax(176px,1fr))]">
              {entries.map(({ key }) => (
                <ComponentTile
                  key={key}
                  id={key}
                  ground={ground}
                  changes={changedFields(styles[key]).length}
                  selected={selected.includes(key)}
                  onPick={(event) => pick(key, event)}
                />
              ))}
            </div>
            {group === "chat" && filter !== "changed" && !needle ? (
              <p className="mt-3 text-xs text-muted-foreground">
                {t.rich("composerNote", {
                  link: (chunks) => (
                    <Button variant="link" className={TEXT_LINK} onClick={onOpenConversation}>
                      {chunks}
                    </Button>
                  ),
                })}
              </p>
            ) : null}
          </section>
        )
      })}

      {sections.length === 0 ? (
        <div className="py-10 text-sm text-muted-foreground">
          {needle ? (
            <p>{t("noMatch", { query: query.trim() })}</p>
          ) : (
            <>
              <p className="text-foreground">{t("changedEmpty")}</p>
              <p className="mt-1 text-xs">{t("changedEmptyHint")}</p>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

function ComponentTile({
  id,
  ground,
  changes,
  selected,
  onPick,
}: {
  id: ComponentStyleKey
  ground: StageGround
  changes: number
  selected: boolean
  onPick: (event: MouseEvent) => void
}) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const nameId = useId()
  return (
    <div className="group/tile relative" data-testid={`component-tile-${id}`}>
      <div
        inert
        {...stageProps(ground)}
        className={cn(
          "relative h-27 overflow-hidden rounded-lg ring-1 ring-border ring-offset-background transition-shadow @6xl/appearance-pane:h-30",
          selected ? "ring-2 ring-primary ring-offset-2" : "group-hover/tile:ring-ring"
        )}
      >
        <ComponentSample id={id} />
      </div>
      <p
        id={nameId}
        className="mt-1.5 flex h-5.5 items-center justify-between gap-1.5 px-0.5 text-[13px]"
      >
        <span className={cn("truncate", selected && "font-medium")}>
          {t(`components.${id}.name`)}
        </span>
        {changes > 0 ? (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {t("changes", { count: changes })}
          </span>
        ) : null}
      </p>
      {/* Over the picture, not around it: the picture has buttons of its own. */}
      <Button
        variant="ghost"
        aria-pressed={selected}
        aria-labelledby={nameId}
        data-component-tile={id}
        onClick={onPick}
        className="absolute inset-0 h-auto rounded-lg p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background dark:hover:bg-transparent"
      />
    </div>
  )
}
