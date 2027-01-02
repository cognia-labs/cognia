"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { ActionList } from "@/components/surface/action-list"
import { Button } from "@/components/ui/button"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import type { BrowserProfileRow } from "@/lib/db/browser-profiles"
import { deleteKeptBrowserData } from "@/lib/external-services/providers/browser"
import { ServiceDetailFrame, ServiceNote } from "./service-detail-frame"

/** The browser data that removed websites left, to be deleted. */
export function KeptBrowserData({ entry }: { entry: Extract<ServiceEntry, { kind: "kept" }> }) {
  const t = useTranslations("settings.externalServices.website.kept")
  const describe = useWebsiteError()
  const [deleting, setDeleting] = useState<string | null>(null)
  const remove = async (profile: BrowserProfileRow) => {
    setDeleting(profile.id)
    try {
      await deleteKeptBrowserData(profile.id)
      toast.success(t("deleted", { name: profile.name }))
    } catch (error) {
      toast.error(describe(error))
    } finally {
      setDeleting(null)
    }
  }
  return (
    <ServiceDetailFrame entry={entry} testId="kept-browser-data">
      <ServiceNote>{t("hint")}</ServiceNote>
      <ActionList>
        {entry.kept.map((profile) => (
          <li
            key={profile.id}
            className="flex min-w-0 items-center justify-between gap-3 px-3 py-2"
          >
            <span className="min-w-0 truncate text-sm">{profile.name}</span>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={deleting !== null}
              aria-label={t("delete", { name: profile.name })}
              onClick={() => void remove(profile)}
            >
              <Trash2Icon aria-hidden />
            </Button>
          </li>
        ))}
      </ActionList>
    </ServiceDetailFrame>
  )
}
