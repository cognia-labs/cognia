"use client"

/**
 * Every palette as a picture of the app in it, in the mode being chosen for.
 * Click one and the whole app changes.
 */
import { useDeferredValue, useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  MoonIcon,
  PencilIcon,
  PowerIcon,
  SearchIcon,
  SunIcon,
  Trash2Icon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  SegmentedControl,
  type SegmentedOption,
} from "@/components/settings/common/segmented-control"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { sameThemeChoice } from "@/lib/appearance/theme-pointers"
import { cn } from "@/lib/utils"
import type { ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  THEME_GROUPS,
  themeEntryColors,
  themeEntryNote,
  type ThemeEntry,
  type ThemeGroup,
} from "../theme-library"
import type { ThemeLibrary } from "../use-theme-library"
import { ThemeScene } from "./theme-scene"

export interface PaletteActions {
  onPick: (entry: ThemeEntry) => void
  /** Open a saved palette in the editor, or any other as a copy to change. */
  onEdit: (entry: ThemeEntry) => void
  onDuplicate: (entry: ThemeEntry) => void
  onExport: (entry: ThemeEntry) => void
  onDelete: (entry: ThemeEntry) => void
  onDisablePlugin: (entry: ThemeEntry) => void
}

export interface PaletteGalleryProps extends PaletteActions {
  library: ThemeLibrary
  /** Which mode a pick is for while light and dark each have their own. */
  slot: ThemeMode
  onSlotChange: (slot: ThemeMode) => void
  onPairedChange: (paired: boolean) => void
  onCreate: () => void
}

export function PaletteGallery({
  library,
  slot,
  onSlotChange,
  onPairedChange,
  onCreate,
  ...actions
}: PaletteGalleryProps) {
  const t = useTranslations("settings.appearance.palettes")
  const headingId = useId()
  const pairId = useId()
  const [group, setGroup] = useState<ThemeGroup | "all">("all")
  const [query, setQuery] = useState("")
  const needle = useDeferredValue(query.trim().toLowerCase())
  const { entries, paired, mode, choices, nameOf, colorTheme } = library
  const shownMode = paired ? slot : mode

  // "Mine" stays on offer while empty, because it says how to fill it.
  const groups = useMemo(
    () => THEME_GROUPS.filter((id) => id === "mine" || entries.some((entry) => entry.group === id)),
    [entries]
  )
  const shownGroup = group !== "all" && groups.includes(group) ? group : "all"
  const sections = useMemo(
    () =>
      (shownGroup === "all" ? groups : [shownGroup])
        .map((id) => ({
          id,
          entries: entries.filter(
            (entry) =>
              entry.group === id &&
              // The id as well, so "nord" finds Nord whatever the language.
              (!needle || `${entry.name} ${entry.choice.id}`.toLowerCase().includes(needle))
          ),
        }))
        .filter((section) => section.entries.length > 0),
    [shownGroup, groups, entries, needle]
  )

  const slotOption = (value: ThemeMode): SegmentedOption<ThemeMode> => ({
    value,
    label: nameOf(choices[value]),
    ariaLabel: t(`slot.${value}`, { name: nameOf(choices[value]) }),
    icon: value === "light" ? <SunIcon aria-hidden /> : <MoonIcon aria-hidden />,
  })

  return (
    <section aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h3 id={headingId} className="text-sm font-semibold">
          {t("title")}
        </h3>
        <div className="flex items-center gap-2">
          <Switch
            id={pairId}
            checked={paired}
            onCheckedChange={onPairedChange}
            data-testid="palette-pair-switch"
          />
          <Label htmlFor={pairId} className="text-[13px] font-normal text-muted-foreground">
            {t("pair")}
          </Label>
        </div>
        {paired ? (
          <SegmentedControl<ThemeMode>
            variant="track"
            aria-label={t("slot.label")}
            value={slot}
            onValueChange={onSlotChange}
            options={[slotOption("light"), slotOption("dark")]}
          />
        ) : null}
        <div
          className={cn(
            "flex w-full flex-wrap items-center justify-between gap-x-2.5 gap-y-2",
            // Beside the title once the row has room for it all.
            paired
              ? "@6xl/appearance-pane:ml-auto @6xl/appearance-pane:w-auto"
              : "@4xl/appearance-pane:ml-auto @4xl/appearance-pane:w-auto"
          )}
        >
          <div className="-ml-2.5 max-w-[calc(100%+0.625rem)] overflow-x-auto">
            <SegmentedControl<ThemeGroup | "all">
              variant="chips"
              aria-label={t("groupsLabel")}
              value={shownGroup}
              onValueChange={setGroup}
              className="max-w-none"
              options={(["all", ...groups] as const).map((id) => ({
                value: id,
                label: t(`groups.${id}`),
              }))}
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
      </div>

      {sections.map((section) => (
        <div key={section.id} className="mt-4">
          {shownGroup === "all" ? (
            <h4 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(`groups.${section.id}`)}
              <span className="ml-1.5 tabular-nums opacity-80">{section.entries.length}</span>
            </h4>
          ) : null}
          <div
            className="grid grid-cols-[repeat(auto-fill,minmax(146px,1fr))] gap-x-3 gap-y-3.5"
            data-testid={`palette-group-${section.id}`}
          >
            {section.entries.map((entry) => (
              <PaletteCard
                key={entry.key}
                entry={entry}
                mode={shownMode}
                colors={themeEntryColors(entry, shownMode, colorTheme)}
                selected={isSelected(entry.choice, library, slot)}
                {...actions}
              />
            ))}
          </div>
        </div>
      ))}

      {sections.length === 0 ? (
        <div className="flex flex-col items-start gap-3 py-8 text-sm text-muted-foreground">
          {needle ? (
            <p>{t("noMatch", { query: query.trim() })}</p>
          ) : (
            <>
              <p>{t("mineEmpty")}</p>
              <Button size="sm" variant="secondary" onClick={onCreate}>
                {t("create")}
              </Button>
            </>
          )}
        </div>
      ) : null}
    </section>
  )
}

function isSelected(
  choice: ThemeChoice,
  { paired, choices }: ThemeLibrary,
  slot: ThemeMode
): boolean {
  return sameThemeChoice(choice, choices[paired ? slot : "light"])
}

interface PaletteCardProps extends PaletteActions {
  entry: ThemeEntry
  mode: ThemeMode
  colors: Parameters<typeof ThemeScene>[0]["colors"]
  selected: boolean
}

function PaletteCard({
  entry,
  mode,
  colors,
  selected,
  onPick,
  onEdit,
  onDuplicate,
  onExport,
  onDelete,
  onDisablePlugin,
}: PaletteCardProps) {
  const t = useTranslations("settings.appearance.palettes")
  const note = themeEntryNote(entry, mode)
  const side = note ? t(`note.${note}.${mode}`) : entry.fresh ? t("fresh") : null
  return (
    <div className="group/palette relative" data-testid={`palette-${entry.key}`}>
      <Button
        variant="ghost"
        aria-pressed={selected}
        onClick={() => (selected ? undefined : onPick(entry))}
        className="block h-auto w-full rounded-lg p-0 text-left font-normal hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background dark:hover:bg-transparent"
      >
        <span
          className={cn(
            "block overflow-hidden rounded-lg ring-1 ring-border ring-offset-background transition-shadow",
            selected ? "ring-2 ring-primary ring-offset-2" : "group-hover/palette:ring-ring"
          )}
        >
          <ThemeScene colors={colors} />
        </span>
        <span className="mt-1.5 flex h-5.5 items-center gap-1.5 px-0.5 text-[13px] pointer-coarse:mt-0 pointer-coarse:h-11 pointer-coarse:pr-10">
          <span className={cn("truncate", selected && "font-medium")}>{entry.name}</span>
          {side ? (
            <span className="shrink-0 text-[11px] text-muted-foreground" data-note={note}>
              {side}
            </span>
          ) : null}
          {selected ? (
            <CheckIcon className="ml-auto size-3.5 shrink-0 text-primary" aria-hidden />
          ) : null}
        </span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("menu.label", { name: entry.name })}
            className={cn(
              "absolute top-1.5 right-1.5 bg-popover text-popover-foreground opacity-0 shadow-sm hover:bg-popover",
              "group-hover/palette:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100",
              // Without a hovering pointer it sits beside the name, always there.
              "pointer-coarse:top-auto pointer-coarse:right-0 pointer-coarse:bottom-0 pointer-coarse:size-11 pointer-coarse:bg-transparent pointer-coarse:text-muted-foreground pointer-coarse:opacity-100 pointer-coarse:shadow-none"
            )}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => onEdit(entry)}>
            <PencilIcon />
            {t(entry.saved ? "menu.edit" : "menu.copyToEdit")}
          </DropdownMenuItem>
          {entry.saved ? (
            <DropdownMenuItem onSelect={() => onDuplicate(entry)}>
              <CopyIcon />
              {t("menu.duplicate")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => onExport(entry)}>
            <DownloadIcon />
            {t("menu.export")}
          </DropdownMenuItem>
          {entry.plugin ? (
            <DropdownMenuItem onSelect={() => onDisablePlugin(entry)}>
              <PowerIcon />
              {t("menu.disablePlugin")}
            </DropdownMenuItem>
          ) : null}
          {entry.saved ? (
            <DropdownMenuItem variant="destructive" onSelect={() => onDelete(entry)}>
              <Trash2Icon />
              {t("menu.delete")}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
