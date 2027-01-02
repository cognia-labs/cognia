"use client"

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import { browserSiteName, type BrowserSite } from "@/lib/db/browser-sites"
import { removeBrowserSite } from "@/lib/external-services/providers/browser"

const CHOICES = ["erase", "keep"] as const

/** Remove a website, with the choice about the browser data that holds its sign-in. */
export function WebsiteRemoveDialog({ site, onClose }: { site: BrowserSite; onClose: () => void }) {
  const t = useTranslations("settings.externalServices")
  const describe = useWebsiteError()
  const id = useId()
  const name = browserSiteName(site)
  const [choice, setChoice] = useState<string>("erase")
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const remove = async () => {
    setRemoving(true)
    setError(null)
    try {
      await removeBrowserSite(site.id, { keepData: choice === "keep" })
      toast.success(t("website.remove.done", { name }))
      onClose()
    } catch (cause) {
      setError(describe(cause))
      setRemoving(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !removing && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("website.remove.title", { name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("website.remove.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <RadioGroup
          value={choice}
          onValueChange={setChoice}
          disabled={removing}
          aria-label={t("website.remove.choice")}
        >
          {CHOICES.map((value) => (
            <div key={value} className="flex items-start gap-2">
              <RadioGroupItem
                id={`${id}-${value}`}
                value={value}
                className="mt-0.5"
                aria-describedby={`${id}-${value}-hint`}
              />
              <div>
                <Label htmlFor={`${id}-${value}`}>{t(`website.remove.${value}`)}</Label>
                <p id={`${id}-${value}-hint`} className="text-xs text-muted-foreground">
                  {t(`website.remove.${value}Hint`)}
                </p>
              </div>
            </div>
          ))}
        </RadioGroup>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>{t("actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={removing}
            onClick={(event) => {
              // The dialog stays until the browser has answered.
              event.preventDefault()
              void remove()
            }}
          >
            {t("website.remove.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
