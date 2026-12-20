"use client"

/**
 * The rich welcome overview's layout editor (ADR-0270 amendment A3): the same
 * `GlanceLayoutEditor` and presets as the tray and the phone, over the
 * welcome's own layout, plus copying the tray's or the phone's. Every change
 * is saved at once, as in the tray's settings.
 */

import { useId, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { CopyIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { UseWelcomeGlanceResult } from "@/hooks/glance/use-welcome-glance"
import { GLANCE_HOME_MODULES, homeEntriesFrom } from "@/lib/glance/home-layout"
import { withEditedHomeEntries, withHomePreset } from "@/lib/glance/layout-edit"
import type { GlanceHomeSettings } from "@cognia/plugin-contract/types/glance/layout"

import { GlanceLayoutEditor } from "./glance-layout-editor"
import { GlancePresetMenu } from "./glance-preset-menu"

export interface WelcomeGlanceEditorProps {
  glance: Pick<
    UseWelcomeGlanceResult,
    "settings" | "save" | "pluginCatalog" | "trayEntries" | "phoneEntries"
  >
}

export function WelcomeGlanceEditor({ glance }: WelcomeGlanceEditorProps) {
  const t = useTranslations("glance.welcome.editor")
  const tGlance = useTranslations("glance")
  const phoneHintId = useId()
  const { settings, save, pluginCatalog, trayEntries, phoneEntries } = glance
  // Optimistic draft scoped to the current `settings` reference so consecutive
  // edits before React commits the saved store row render and chain on the
  // latest edited preset/entries rather than stale props.
  const [draft, setDraft] = useState<{
    base: GlanceHomeSettings
    value: GlanceHomeSettings
    seq: number
  } | null>(null)
  const commitSeqRef = useRef(0)
  const current = draft && draft.base === settings ? draft.value : settings

  const commit = (apply: (latest: GlanceHomeSettings) => GlanceHomeSettings, done?: string) => {
    const next = apply(current)
    const seq = ++commitSeqRef.current
    setDraft({ base: settings, value: next, seq })
    void save(next).then((errorKey) => {
      if (errorKey) {
        setDraft((prev) => (prev?.seq === seq ? null : prev))
        toast.error(tGlance(errorKey))
      } else if (done) {
        toast.success(done)
      }
    })
  }

  return (
    <div className="space-y-5" data-testid="welcome-glance-editor">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">{t("preset")}</span>
        <GlancePresetMenu
          preset={current.preset}
          onApply={(preset) => commit((latest) => withHomePreset(latest, preset))}
          className="h-8 border px-2.5 text-sm"
        />
        <div className="ms-auto flex flex-wrap items-center gap-2">
          {trayEntries ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() =>
                commit(
                  (latest) => withEditedHomeEntries(latest, homeEntriesFrom(trayEntries)),
                  t("copiedTray")
                )
              }
              data-testid="welcome-glance-copy-tray"
            >
              <CopyIcon aria-hidden className="size-3.5" />
              {t("copyTray")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={!phoneEntries}
            aria-describedby={phoneEntries ? undefined : phoneHintId}
            onClick={() => {
              if (!phoneEntries) return
              commit(
                (latest) => withEditedHomeEntries(latest, homeEntriesFrom(phoneEntries)),
                t("copiedPhone")
              )
            }}
            data-testid="welcome-glance-copy-phone"
          >
            <CopyIcon aria-hidden className="size-3.5" />
            {t("copyPhone")}
          </Button>
        </div>
      </div>
      {phoneEntries ? null : (
        <p
          id={phoneHintId}
          className="-mt-3 text-end text-xs text-muted-foreground"
          data-testid="welcome-glance-copy-phone-hint"
        >
          {t("copyPhoneNone")}
        </p>
      )}

      <GlanceLayoutEditor
        entries={current.entries}
        onChange={(entries) => commit((latest) => withEditedHomeEntries(latest, entries))}
        available={GLANCE_HOME_MODULES}
        plugins={pluginCatalog}
      />
      <p className="text-xs text-muted-foreground">{t("quietHint")}</p>
    </div>
  )
}

export interface WelcomeGlanceEditorDialogProps extends WelcomeGlanceEditorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** The editor in a dialog, opened by the overview's Customize button. */
export function WelcomeGlanceEditorDialog({
  open,
  onOpenChange,
  glance,
}: WelcomeGlanceEditorDialogProps) {
  const t = useTranslations("glance.welcome.editor")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <WelcomeGlanceEditor glance={glance} />
      </DialogContent>
    </Dialog>
  )
}
