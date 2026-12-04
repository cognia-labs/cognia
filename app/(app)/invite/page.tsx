"use client"

/**
 * Invitation landing: `/invite?token=…`.
 *
 * In a browser it also offers to hand the token to the installed app
 * (`cognia://invite?token=…`, F41): the invitation dialog mints a web link,
 * and a phone app cannot claim every deployment's web origin.
 *
 * Reachable before anybody is signed in, which is the whole point. The token
 * is kept for the tab and the person is sent to the root, where the cloud
 * gate redeems it the moment there is a session to redeem it with. Nothing
 * here talks to a server: a page that redeemed on arrival would spend a
 * one-time token on a person who has not proven who they are yet.
 */

import { Suspense, useEffect, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { MailIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { inviteAppLink } from "@/lib/identity/invitation-link"
import { rememberPendingInvitation } from "@/lib/identity/pending-invitation"
import { isCapacitor, isTauri } from "@/lib/platform/detect"

/**
 * `useSearchParams` must sit under a Suspense boundary or the static export
 * refuses to prerender the route. Same split every other query-reading page
 * in `app/` makes.
 */
export default function InvitePage() {
  return (
    <Suspense fallback={null}>
      <InviteLanding />
    </Suspense>
  )
}

function InviteLanding() {
  const t = useTranslations("account.invite")
  const router = useRouter()
  const params = useSearchParams()
  const [state, setState] = useState<"pending" | "kept" | "invalid">("pending")
  // The token handed on to the installed app (F41), shown only in a browser:
  // inside the app this page IS the app. Unknown (and hidden) until mounted,
  // so the static export's HTML never offers it.
  const [appLink, setAppLink] = useState<string | null>(null)

  useEffect(() => {
    const token = params.get("token") ?? ""
    // Deferred so the verdict is not set synchronously inside the effect.
    queueMicrotask(() => {
      const kept = rememberPendingInvitation(token)
      setState(kept ? "kept" : "invalid")
      setAppLink(kept && !isTauri() && !isCapacitor() ? inviteAppLink(token) : null)
    })
  }, [params])

  return (
    <main
      // `w-full flex-1` because this renders in the platform shell's content
      // slot, which is a flex ROW. Without them the "full screen, centred"
      // landing page shrank to its own `max-w-sm` content and sat against the
      // left edge: measured 336px of a 1440px window. `min-h-full` rather than
      // `min-h-dvh` for the same reason, the slot is already short of the
      // viewport by the chrome above it, so `dvh` overflowed it by 40px.
      className="flex min-h-full w-full flex-1 items-center justify-center bg-background px-4 text-foreground"
      data-testid="invite-page"
      data-state={state}
    >
      <section className="flex w-full max-w-sm flex-col gap-4">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <MailIcon className="size-5" aria-hidden />
          </div>
          <h1 className="text-lg font-semibold">{t("title")}</h1>
        </div>
        {state === "invalid" ? (
          <p role="alert" className="text-sm text-destructive">
            {t("invalid")}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{t("received")}</p>
        )}
        <Button
          type="button"
          disabled={state === "pending"}
          onClick={() => router.replace("/")}
          data-testid="invite-continue"
        >
          {t("continue")}
        </Button>
        {appLink ? (
          <div className="flex flex-col gap-1.5">
            <Button asChild variant="outline">
              <a href={appLink} data-testid="invite-open-in-app">
                {t("openInApp")}
              </a>
            </Button>
            <p className="text-xs text-muted-foreground">{t("openInAppHint")}</p>
          </div>
        ) : null}
      </section>
    </main>
  )
}
