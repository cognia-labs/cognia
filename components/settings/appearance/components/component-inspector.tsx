"use client"

/**
 * The options of the picked component, or of several at once: a large live
 * preview, then one row per option. A row shows only what the component can
 * use, and its reset appears once it is changed.
 */
import { useState, type ReactNode, type Ref } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { ArrowLeftIcon, RotateCcwIcon } from "lucide-react"
import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { COMPONENT_FILL } from "@/lib/appearance/component-style-css"
import {
  COMPONENT_STYLE_REGISTRY,
  restingOption,
  type ComponentAxis,
  type ComponentStyleEntry,
} from "@/lib/appearance/component-style-registry"
import {
  COMPONENT_AXIS_VALUES,
  RADIUS_SCALE_MAX,
  RADIUS_SCALE_STEP,
  readComponentField,
  resetComponents,
  setComponentField,
  spreadComponentChanges,
  type ComponentField,
  type ComponentFieldValue,
} from "@/lib/appearance/component-styles"
import { resolveRadiusVar } from "@/lib/appearance/radius-applier"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"
import {
  DEFAULT_RADIUS,
  type ComponentStyles,
} from "@cognia/plugin-contract/types/appearance/index"
import { resolveStylePack } from "@cognia/plugin-contract/types/appearance/style-pack"
import { ComponentSample } from "./component-samples"
import { ComponentStage, type StageGround } from "./component-stage"

/** The value of a row whose option is not stored: as the style and the palette have it. */
const FOLLOW = "follow"

/** Every shared option in page order, with "as it comes" where it belongs among the values. */
const AXES: readonly (readonly [ComponentAxis, readonly string[]])[] = [
  ["fill", [FOLLOW, ...COMPONENT_AXIS_VALUES.fill]],
  ["border", [FOLLOW, ...COMPONENT_AXIS_VALUES.border]],
  ["elevation", [FOLLOW, ...COMPONENT_AXIS_VALUES.elevation]],
  ["radiusScale", []],
  ["padding", ["tight", FOLLOW, "loose"]],
  ["tonality", [FOLLOW, ...COMPONENT_AXIS_VALUES.tonality]],
  ["motion", [FOLLOW, ...COMPONENT_AXIS_VALUES.motion]],
  ["scrim", ["none", "light", FOLLOW, "dark", "blur"]],
]

/** Names worth listing. Past this many, how many have the option says more. */
const MAX_NAMED = 2
const MAX_PREVIEWS = 4

export interface ComponentInspectorProps {
  styles: ComponentStyles
  /** The same, or nothing changed while the components are shown as they come. */
  shown: ComponentStyles
  selected: readonly ComponentStyleEntry[]
  ground: StageGround
  onGroundChange: (ground: StageGround) => void
  onDrag: (next: ComponentStyles) => void
  /** `done` says what happened, for a change that goes past the rows on screen. */
  onApply: (next: ComponentStyles, change: string, done?: string) => void
  onOpenWallpaper: () => void
  /** Back to the gallery, where the two do not fit side by side. */
  onBack: () => void
  backRef?: Ref<HTMLButtonElement>
}

export function ComponentInspector({
  styles,
  shown,
  selected,
  ground,
  onGroundChange,
  onDrag,
  onApply,
  onOpenWallpaper,
  onBack,
  backRef,
}: ComponentInspectorProps) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const [played, setPlayed] = useState(0)
  const keys = selected.map(({ key }) => key)
  const one = selected.length === 1 ? selected[0] : null
  const { group } = selected[0]
  const siblings = COMPONENT_STYLE_REGISTRY.filter((entry) => entry.group === group)
  const wholeGroup =
    !one && selected.length === siblings.length && selected.every((e) => e.group === group)
  const title = one
    ? t(`components.${one.key}.name`)
    : wholeGroup
      ? t("wholeGroup", { group: t(`groups.${group}`) })
      : t("several", { count: selected.length })
  const note = one ? t(`components.${one.key}.hint`) : t("severalHint")
  const changed = keys.some((key) => styles[key])
  const spread = one && styles[one.key] ? spreadComponentChanges(styles, one.key, siblings) : null

  const change = (field: ComponentField) => `${keys.join()}:${field.axis ?? field.choice}`
  const withValue = (field: ComponentField, value: ComponentFieldValue | undefined) =>
    setComponentField(styles, keys, field, value)
  const set = (field: ComponentField, value: ComponentFieldValue | undefined) => {
    // Shown where it can be seen: a wallpaper behind it, or the opening again.
    if (field.axis === "tonality") onGroundChange("wallpaper")
    if (field.axis === "motion") setPlayed((count) => count + 1)
    onApply(withValue(field, value), change(field))
  }

  return (
    <section aria-label={t("optionsFor", { name: title })} data-testid="component-inspector">
      <div className="mb-3 flex min-h-8 items-start gap-2">
        <Button
          ref={backRef}
          variant="ghost"
          size="icon-sm"
          className="-ml-1.5 pointer-coarse:size-11 @2xl/appearance-pane:hidden"
          aria-label={t("backToAll")}
          onClick={onBack}
        >
          <ArrowLeftIcon />
        </Button>
        <div className="min-w-0 flex-1 self-center">
          <h3 className="text-sm font-semibold">{title}</h3>
          {note ? <p className="mt-0.5 text-xs text-muted-foreground">{note}</p> : null}
        </div>
        {changed ? (
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground pointer-coarse:h-11"
            onClick={() =>
              onApply(
                resetComponents(styles, keys),
                `reset:${keys.join()}`,
                t("resetDone", { name: title })
              )
            }
          >
            {t("reset")}
          </Button>
        ) : null}
      </div>

      <ComponentStage
        ground={ground}
        onGroundChange={onGroundChange}
        onReplay={one?.axes.includes("motion") ? () => setPlayed((count) => count + 1) : undefined}
      >
        {one ? (
          <ComponentSample
            key={`${one.key}-${played}`}
            id={one.key}
            detail
            animate={played > 0}
            toastPosition={shown.toast?.choices?.position}
          />
        ) : (
          <div className="grid h-full grid-cols-2 grid-rows-2">
            {selected.slice(0, MAX_PREVIEWS).map(({ key }) => (
              <div key={key} className="relative overflow-hidden">
                <ComponentSample id={key} />
              </div>
            ))}
          </div>
        )}
      </ComponentStage>

      <div className="mt-4 space-y-4">
        {one?.choices?.map((choice) => {
          const field = { choice: choice.id }
          const resting = restingOption(choice)
          const value = String(readComponentField(styles[one.key], field) ?? resting)
          const text = `components.${one.key}.choices.${choice.id}`
          return (
            <OptionRow
              key={choice.id}
              label={t(`${text}.title`)}
              onReset={value === resting ? undefined : () => set(field, undefined)}
            >
              <Segments
                label={t(`${text}.title`)}
                value={value}
                options={choice.options.map(({ id }) => ({ value: id, label: t(`${text}.${id}`) }))}
                onChange={(next) => set(field, next)}
              />
            </OptionRow>
          )
        })}
        {AXES.map(([axis, options]) => {
          const having = selected.filter((entry) => entry.axes.includes(axis))
          // Editing several at once, an option only a few of them have is noise.
          if (having.length === 0 || having.length < selected.length / 2) return null
          const field = { axis }
          const values = new Set(having.map(({ key }) => readComponentField(styles[key], field)))
          const mixed = values.size > 1
          const value = mixed ? undefined : [...values][0]
          const controls = selected.every((entry) => entry.group === "controls")
          const text = axis === "padding" && controls ? "axes.size" : `axes.${axis}`
          const label = t(
            axis === "radiusScale" && one?.key === "sidebar"
              ? "axes.radiusScale.rows"
              : `${text}.title`
          )
          const row = {
            label,
            onReset: mixed || value !== undefined ? () => set(field, undefined) : undefined,
            readout: mixed ? t("mixed") : undefined,
            note: <Without axis={axis} selected={selected} having={having} />,
          }
          if (axis === "radiusScale") {
            return (
              <RadiusRow
                key={axis}
                {...row}
                entry={having[0]}
                many={!one}
                mixed={mixed}
                value={value as number | undefined}
                onDrag={(next) => onDrag(withValue(field, next))}
                onCommit={(next) => set(field, next)}
              />
            )
          }
          const choose = (next: string) => set(field, next === FOLLOW ? undefined : next)
          const shownValue = mixed ? null : String(value ?? FOLLOW)
          if (axis === "fill") {
            return (
              <OptionRow key={axis} {...row}>
                <FillPicker
                  label={label}
                  value={shownValue}
                  base={having[0].baseVar}
                  onChange={choose}
                />
              </OptionRow>
            )
          }
          return (
            <OptionRow
              key={axis}
              {...row}
              note={
                <>
                  {row.note}
                  {axis === "tonality" ? <NoWallpaperNote onOpen={onOpenWallpaper} /> : null}
                </>
              }
            >
              <Segments
                label={label}
                value={shownValue}
                options={options.map((id) => ({ value: id, label: t(`${text}.${id}`) }))}
                onChange={choose}
              />
            </OptionRow>
          )
        })}
      </div>

      {spread && spread.changed > 0 ? (
        <Button
          variant="secondary"
          size="sm"
          className="mt-5 w-full pointer-coarse:h-11"
          onClick={() =>
            onApply(spread.styles, `spread:${one?.key}`, t("spreadDone", { count: spread.changed }))
          }
        >
          {t("spread", { group: t(`groups.${group}`) })}
        </Button>
      ) : null}
    </section>
  )
}

interface OptionRowProps {
  label: string
  readout?: string
  /** Given once the option is changed. */
  onReset?: () => void
  note?: ReactNode
  children: ReactNode
}

function OptionRow({ label, readout, onReset, note, children }: OptionRowProps) {
  const t = useTranslations("settings.appearance")
  return (
    <div>
      <div className="mb-1.5 flex min-h-6 items-center gap-2 text-[13px]">
        <span className={cn(onReset && "font-medium")}>{label}</span>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{readout}</span>
        {onReset ? (
          <Button
            variant="ghost"
            size="icon-xs"
            className="-mr-1 text-muted-foreground pointer-coarse:size-11"
            aria-label={t("resetToDefault", { name: label })}
            title={t("resetToDefault", { name: label })}
            onClick={onReset}
          >
            <RotateCcwIcon />
          </Button>
        ) : null}
      </div>
      {children}
      {note}
    </div>
  )
}

const NOTE = "mt-1.5 text-xs text-muted-foreground empty:hidden"

function Segments({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string | null
  options: { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <SegmentedControl<string>
      variant="track"
      aria-label={label}
      value={value}
      onValueChange={onChange}
      options={options}
      className="flex w-full [&>*]:flex-1 [&>*]:px-1"
    />
  )
}

/** Which of the picked components a row leaves alone. */
function Without({
  axis,
  selected,
  having,
}: {
  axis: ComponentAxis
  selected: readonly ComponentStyleEntry[]
  having: readonly ComponentStyleEntry[]
}) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const format = useFormatter()
  const without = selected.filter((entry) => !entry.axes.includes(axis))
  if (without.length === 0) return null
  return (
    <p className={NOTE}>
      {without.length > MAX_NAMED
        ? t("someHave", { count: having.length })
        : t("without", {
            names: format.list(without.map(({ key }) => t(`components.${key}.name`))),
          })}
    </p>
  )
}

function NoWallpaperNote({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const wallpaper = useSettingsStore((s) => s.settings?.background?.enabled)
  if (wallpaper) return null
  return (
    <p className={NOTE}>
      {t.rich("noWallpaper", {
        link: (chunks) => (
          <Button
            variant="link"
            className="h-auto p-0 text-xs font-normal text-foreground underline decoration-foreground/30 underline-offset-3 hover:decoration-current"
            onClick={onOpen}
          >
            {chunks}
          </Button>
        ),
      })}
    </p>
  )
}

/** The corner in pixels, which is what people compare, out of the app's own radius. */
function useCorner() {
  const radius = useSettingsStore((s) => s.settings?.radius)
  const stylePack = useSettingsStore((s) => s.settings?.stylePack)
  const { radiusBaseRem, pillRadiusPx } = resolveStylePack(stylePack)
  const written = resolveRadiusVar(radius, radiusBaseRem)
  const unit = (written ? Number.parseFloat(written) : DEFAULT_RADIUS.base) * 16
  return {
    unit,
    px: (entry: ComponentStyleEntry, scale = entry.restingRadius ?? 0) =>
      scale === "pill" ? pillRadiusPx : Math.round(unit * scale),
  }
}

/** From here up a control of ordinary height has round ends. */
const ROUND_CONTROL_PX = 18

function RadiusRow({
  entry,
  many,
  mixed,
  value,
  onDrag,
  onCommit,
  readout,
  note,
  ...row
}: Omit<OptionRowProps, "children"> & {
  entry: ComponentStyleEntry
  many: boolean
  mixed: boolean
  value: number | undefined
  onDrag: (value: number) => void
  onCommit: (value: number) => void
}) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const { unit, px } = useCorner()
  const pixels = px(entry, value)
  const size =
    entry.group === "controls" && pixels >= ROUND_CONTROL_PX
      ? t("round")
      : t("pixels", { count: pixels })
  const text =
    value !== undefined
      ? size
      : many || entry.restingRadius === undefined
        ? t("axes.radiusScale.follow")
        : t("following", { size })
  // Where the component stands now, for a thumb that starts from there.
  const resting = unit > 0 ? Math.min(RADIUS_SCALE_MAX, px(entry, undefined) / unit) : 0
  return (
    <OptionRow
      {...row}
      readout={readout ?? text}
      note={
        <>
          {note}
          {unit === 0 ? <p className={NOTE}>{t("squareStyle")}</p> : null}
        </>
      }
    >
      <Slider
        aria-label={row.label}
        aria-valuetext={mixed ? readout : text}
        min={0}
        max={RADIUS_SCALE_MAX}
        step={RADIUS_SCALE_STEP}
        value={[value ?? resting]}
        onValueChange={([next]) => onDrag(next)}
        onValueCommit={([next]) => onCommit(next)}
        className="py-1.5 pointer-coarse:py-3"
      />
    </OptionRow>
  )
}

function FillPicker({
  label,
  value,
  base,
  onChange,
}: {
  label: string
  value: string | null
  /** The variable of the colour it has when nothing is chosen. */
  base: string
  onChange: (value: string) => void
}) {
  const t = useTranslations("settings.appearance.componentCustomize.axes.fill")
  const swatches = [FOLLOW, ...COMPONENT_AXIS_VALUES.fill] as const
  return (
    <ToggleGroup
      type="single"
      spacing={1}
      aria-label={label}
      value={value ?? ""}
      onValueChange={(next) => next && onChange(next)}
      className="grid w-full grid-cols-6 gap-1.5"
    >
      {swatches.map((id) => (
        <ToggleGroupItem
          key={id}
          value={id}
          className="group/fill h-auto w-full min-w-0 flex-col gap-1 rounded-md p-0 text-[11px] font-normal text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground"
        >
          <span
            aria-hidden
            className="h-7 w-full rounded-md ring-1 ring-border ring-offset-background group-data-[state=on]/fill:ring-2 group-data-[state=on]/fill:ring-primary group-data-[state=on]/fill:ring-offset-2 pointer-coarse:h-9"
            style={{
              background: id === FOLLOW ? `var(${base})` : COMPONENT_FILL[id],
            }}
          />
          <span className="max-w-full truncate">{t(id)}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
