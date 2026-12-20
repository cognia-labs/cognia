"use client"

/**
 * Legacy `/me/help` compatibility route.
 *
 * Help links, documentation, source repository, and AGPL-3.0 legal notices now
 * live in one place under `/me/about` (`AboutSection`). Redirects immediately
 * so existing deep links stay valid without maintaining a second contradictory
 * copy of resource/license rows.
 */

import { useEffect } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { ArrowRightIcon } from "lucide-react"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { Button } from "@/components/ui/button"

export default function MobileHelpPage() {
  const router = useRouter()
  const t = useTranslations("mobile.me")
  const tHelp = useTranslations("mobile.me.help")

  useEffect(() => {
    router.replace("/me/about")
  }, [router])

  return (
    <SubPageShell title={t("helpRow")} backAria={t("aboutBackAria")} testid="mobile-help-page">
      <div className="flex flex-col items-start gap-3 py-4">
        <p className="text-sm text-muted-foreground">{tHelp("movedDescription")}</p>
        <Button asChild size="sm" variant="outline" data-testid="help-redirect-about">
          <Link href="/me/about">
            {tHelp("openAbout")}
            <ArrowRightIcon className="ms-1.5 size-4" aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </SubPageShell>
  )
}
