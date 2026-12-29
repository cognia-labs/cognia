"use client"

/**
 * The confirmation strip next to a region picker selection: add the image, or
 * use the area of a background window, add the snapped window or control as a
 * reference, reselect, or cancel.
 *
 * Presentation only: `RegionPickerStage` decides which actions apply and runs
 * them. Shares the selection toolbar's glass so the two read as one tool.
 */

import { forwardRef } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  CrosshairIcon,
  ImagePlusIcon,
  Loader2Icon,
  RotateCcwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { RegionPickErrorCode } from "@/lib/tauri/region-picker"
import { cn } from "@/lib/utils"

import { SELECTION_GLASS, SELECTION_GLASS_TINT, SelectionDivider } from "../selection-surface"
import type { TargetKind } from "./region-picker-machine"

export type RegionPickerToolbarAction = "image" | "elementRef" | "area" | "reselect" | "cancel"

export interface RegionPickerToolbarProps {
  style?: React.CSSProperties
  /** What confirming hands over: the picture, or only where it is. */
  primary: "image" | "area"
  /** What the selection snapped to, when "add as reference" applies. */
  referenceTarget: TargetKind | null
  busy: RegionPickerToolbarAction | null
  error: RegionPickErrorCode | null
  onAction: (action: RegionPickerToolbarAction) => void
}

const ERROR_KEYS: Partial<Record<RegionPickErrorCode, string>> = {
  targetChanged: "errors.targetChanged",
  tooLarge: "errors.tooLarge",
  noTarget: "errors.noTarget",
  selectionTooSmall: "errors.selectionTooSmall",
  busy: "errors.busy",
}

export const RegionPickerToolbar = forwardRef<HTMLDivElement, RegionPickerToolbarProps>(
  function RegionPickerToolbar({ style, primary, referenceTarget, busy, error, onAction }, ref) {
    const t = useTranslations("regionPicker")
    const disabled = busy !== null
    const spinner = (action: RegionPickerToolbarAction) =>
      busy === action ? <Loader2Icon className="size-4 animate-spin" aria-hidden /> : null

    return (
      <div
        ref={ref}
        className="absolute flex flex-col items-end gap-1.5"
        style={style}
        // A press on the strip is not a press on the frozen display: it must
        // not start a new selection underneath.
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        {error ? (
          <Surface
            layer="overlay"
            radius="panel"
            elevation={2}
            className={cn(SELECTION_GLASS, "flex max-w-sm items-center gap-2 px-3 py-1.5 text-xs")}
            style={SELECTION_GLASS_TINT}
            role="alert"
          >
            <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
            <span>{t(ERROR_KEYS[error] ?? "errors.generic")}</span>
          </Surface>
        ) : null}
        <Surface
          layer="overlay"
          radius="pill"
          elevation={3}
          role="toolbar"
          aria-label={t("toolbar.label")}
          className={cn(SELECTION_GLASS, "flex items-center gap-1 p-1")}
          style={SELECTION_GLASS_TINT}
        >
          <Button
            type="button"
            size="sm"
            className="rounded-full"
            disabled={disabled}
            onClick={() => onAction(primary)}
          >
            {spinner(primary) ??
              (primary === "area" ? (
                <CheckIcon className="size-4" aria-hidden />
              ) : (
                <ImagePlusIcon className="size-4" aria-hidden />
              ))}
            {t(primary === "area" ? "toolbar.useArea" : "toolbar.addImage")}
          </Button>
          {referenceTarget ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="rounded-full"
              disabled={disabled}
              onClick={() => onAction("elementRef")}
            >
              {spinner("elementRef") ?? <CrosshairIcon className="size-4" aria-hidden />}
              {referenceTarget === "window"
                ? t("toolbar.addWindowReference")
                : t("toolbar.addElementReference")}
            </Button>
          ) : null}
          <SelectionDivider />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="rounded-full"
            disabled={disabled}
            aria-label={t("toolbar.reselect")}
            title={t("toolbar.reselect")}
            onClick={() => onAction("reselect")}
          >
            <RotateCcwIcon className="size-4" aria-hidden />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="rounded-full"
            aria-label={t("toolbar.cancel")}
            title={t("toolbar.cancel")}
            onClick={() => onAction("cancel")}
          >
            <XIcon className="size-4" aria-hidden />
          </Button>
        </Surface>
      </div>
    )
  }
)
