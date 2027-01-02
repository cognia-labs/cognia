"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { LocalChromiumInstall } from "@/components/browser/local-chromium-install"
import { Button } from "@/components/ui/button"
import { useLocalBrowser } from "@/hooks/browser/use-local-browser"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import { useWebsites } from "@/hooks/external-services/use-websites"
import type { BrowserProfileRow } from "@/lib/db/browser-profiles"
import { deleteKeptBrowserData } from "@/lib/external-services/providers/browser"
import { WebsiteCard } from "./website-card"

/** The websites a person connected, and the browser data that removed ones left. */
export function WebsitesPanel() {
  const t = useTranslations("settings.externalServices.website")
  const { websites, kept } = useWebsites()
  const local = useLocalBrowser()
  if (websites.length === 0 && kept.length === 0) return null
  return (
    <section className="space-y-3" aria-labelledby="websites-heading">
      <div className="space-y-0.5">
        <h3 id="websites-heading" className="text-sm font-semibold">
          {t("section")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("sectionHint")}</p>
      </div>
      {local.supported && local.status && !local.status.installed && (
        // Chats on this computer open a website only in Cognia's own Chromium.
        <div className="space-y-2 rounded-lg border p-3">
          <p className="text-xs text-muted-foreground">{t("needsChromium")}</p>
          <LocalChromiumInstall local={local} />
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {websites.map((website) => (
          <WebsiteCard key={website.site.id} website={website} />
        ))}
      </div>
      {kept.length > 0 && <KeptBrowserData kept={kept} />}
    </section>
  )
}

function KeptBrowserData({ kept }: { kept: BrowserProfileRow[] }) {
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
    <div className="space-y-2">
      <div className="space-y-0.5">
        <h4 className="text-xs font-medium">{t("title")}</h4>
        <p className="text-xs text-muted-foreground">{t("hint")}</p>
      </div>
      <ul className="space-y-1">
        {kept.map((profile) => (
          <li
            key={profile.id}
            className="flex min-w-0 items-center justify-between gap-2 rounded border px-2 py-1"
          >
            <span className="min-w-0 truncate text-xs">{profile.name}</span>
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
      </ul>
    </div>
  )
}
