"use client"

/**
 * An Artifact App's icon as the OS entry will show it (ADR-0261 §6), and the
 * picker that chooses it: one glyph on a palette colour, or an uploaded
 * image. The PNG the OS entry gets is drawn by `renderIconPng` from the same
 * value.
 */

import { useId, useRef } from "react"
import { useTranslations } from "next-intl"
import { ImageUp, Palette } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import { ICON_TILE_COLORS, firstGlyph, iconFromUpload } from "@/lib/artifact-app/icon"
import type { ArtifactAppIcon } from "@/types/artifact-app/install"

export function AppIcon({
  icon,
  size = 48,
  className,
}: {
  icon: ArtifactAppIcon
  size?: number
  className?: string
}) {
  // The macOS grid: the artwork fills about 80% of the tile with rounded corners.
  const radius = Math.round(size * 0.225)
  if (icon.kind === "image") {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- a data URL, never optimisable
      <img
        src={icon.dataUrl}
        alt=""
        width={size}
        height={size}
        className={cn("shrink-0 object-cover", className)}
        style={{ borderRadius: radius }}
      />
    )
  }
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-semibold text-white",
        className
      )}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: icon.background,
        fontSize: Math.round(size * 0.55),
        lineHeight: 1,
      }}
    >
      {icon.glyph}
    </span>
  )
}

export function AppIconPicker({
  value,
  onChange,
  onUploadError,
}: {
  value: ArtifactAppIcon
  onChange: (icon: ArtifactAppIcon) => void
  onUploadError: (key: "uploadTooLarge" | "uploadFailed") => void
}) {
  const t = useTranslations("artifactApp.install")
  const glyphId = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const tile =
    value.kind === "tile"
      ? value
      : { kind: "tile" as const, glyph: "A", background: ICON_TILE_COLORS[0] }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <AppIcon icon={value} size={56} />
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
          >
            <ImageUp className="size-4" aria-hidden />
            {t("upload")}
          </Button>
          {value.kind === "image" ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange(tile)}>
              <Palette className="size-4" aria-hidden />
              {t("useTile")}
            </Button>
          ) : null}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          data-testid="artifact-app-icon-upload"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (!file) return
            iconFromUpload(file).then(onChange, (error: unknown) =>
              onUploadError(
                error instanceof Error && error.message === "icon_too_large"
                  ? "uploadTooLarge"
                  : "uploadFailed"
              )
            )
          }}
        />
      </div>
      {value.kind === "tile" ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Label htmlFor={glyphId} className="shrink-0 text-xs text-muted-foreground">
              {t("glyphLabel")}
            </Label>
            <Input
              id={glyphId}
              value={value.glyph}
              className="h-8 w-16 text-center"
              onChange={(event) => {
                const next = event.target.value.trim()
                if (next) onChange({ ...value, glyph: firstGlyph(next) })
              }}
            />
          </div>
          <div role="radiogroup" className="flex flex-wrap gap-1.5">
            {ICON_TILE_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                role="radio"
                aria-checked={value.background === color}
                aria-label={t("colorLabel", { color })}
                className={cn(
                  "size-6 rounded-full outline-offset-2",
                  value.background === color && "outline outline-2 outline-ring"
                )}
                style={{ background: color }}
                onClick={() => onChange({ ...value, background: color })}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
