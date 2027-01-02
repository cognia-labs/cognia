"use client"

/**
 * A few pieces of a conversation, for the pages whose settings cannot be seen
 * on the page itself: corner style, fonts and density, per-component looks.
 *
 * It reads no settings. Everything here is a real control painted through the
 * live tokens, so a change shows as soon as it is made. Nothing in it does
 * anything, hence `inert`.
 */
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"

export function AppearancePreview({ className }: { className?: string }) {
  const t = useTranslations("settings.appearance.preview")
  return (
    <Surface
      layer="raised"
      radius="stage"
      inert
      role="img"
      aria-label={t("label")}
      data-testid="appearance-preview"
      className={cn("flex flex-col gap-2.5 border px-4 py-3.5 text-sm", className)}
    >
      <p className="max-w-[80%] self-end rounded-lg bg-muted px-3 py-1.5">{t("question")}</p>
      <p>
        {t.rich("answer", {
          link: (chunks) => (
            <span className="text-(--link) underline decoration-(--link)/45 underline-offset-3">
              {chunks}
            </span>
          ),
          code: (chunks) => (
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]">{chunks}</code>
          ),
        })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm">{t("send")}</Button>
        <Button size="sm" variant="secondary">
          {t("copy")}
        </Button>
        <Badge variant="secondary">{t("done")}</Badge>
        <Switch checked aria-hidden />
        <Input
          readOnly
          placeholder={t("placeholder")}
          className="h-8 min-w-28 flex-1"
          aria-hidden
        />
      </div>
    </Surface>
  )
}
