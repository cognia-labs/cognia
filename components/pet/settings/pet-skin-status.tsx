"use client"

import { useTranslations } from "next-intl"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { PetAssetDiagnostic, PetSkinId } from "@cognia/plugin-contract/types/pet/index"

export interface PetSkinStatusProps {
  requestedSkinId: string
  effectiveSkinId: PetSkinId
  previewSkinId?: PetSkinId
  overlaySkinId?: PetSkinId
  diagnostics: readonly PetAssetDiagnostic[]
  onRetry?: () => void
  onConfigure?: () => void
}

/** Explicitly explains governed skin fallback instead of silently drawing SVG. */
export function PetSkinStatus({
  requestedSkinId,
  effectiveSkinId,
  previewSkinId,
  overlaySkinId,
  diagnostics,
  onRetry,
  onConfigure,
}: PetSkinStatusProps) {
  const t = useTranslations("settings.pet.skinStatus")
  const isFallback =
    requestedSkinId !== effectiveSkinId ||
    (previewSkinId !== undefined && previewSkinId !== effectiveSkinId) ||
    (overlaySkinId !== undefined && overlaySkinId !== effectiveSkinId)
  if (!isFallback && diagnostics.length === 0) return null

  const skinName = (id: string) =>
    id === "svg" || id === "live2d" || id === "sprite-v2" || id === "media" ? t(`skins.${id}`) : id

  return (
    <Alert>
      <AlertTitle>
        {isFallback ? t("fallback") : t("effective", { skin: skinName(effectiveSkinId) })}
      </AlertTitle>
      <AlertDescription className="space-y-2">
        <div className="grid gap-1 text-xs">
          <p>{t("requested", { skin: skinName(requestedSkinId) })}</p>
          <p>{t("effective", { skin: skinName(effectiveSkinId) })}</p>
          {previewSkinId && <p>{t("preview", { skin: skinName(previewSkinId) })}</p>}
          {overlaySkinId && <p>{t("overlay", { skin: skinName(overlaySkinId) })}</p>}
        </div>

        {diagnostics.length > 0 && (
          <ul role="status" className="space-y-1 text-xs text-muted-foreground">
            {diagnostics.map((diagnostic, index) => (
              <li key={`${diagnostic.code}:${diagnostic.path ?? ""}:${index}`}>
                {t(`diagnostics.${diagnostic.code}`, {
                  path:
                    diagnostic.path ??
                    (diagnostic.code === "assetMissing" || diagnostic.code === "unknownSkin"
                      ? diagnostic.detail
                      : undefined) ??
                    t("unknownResource"),
                })}
              </li>
            ))}
          </ul>
        )}

        {(onRetry || onConfigure) && (
          <div className="flex flex-wrap gap-2">
            {onRetry && diagnostics.some((diagnostic) => diagnostic.recoverable) && (
              <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                {t("retry")}
              </Button>
            )}
            {onConfigure && (
              <Button type="button" size="sm" variant="outline" onClick={onConfigure}>
                {t("configure")}
              </Button>
            )}
          </div>
        )}
      </AlertDescription>
    </Alert>
  )
}
