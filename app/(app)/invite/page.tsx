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
import { ArrowRightIcon, ExternalLinkIcon, MailCheckIcon, MailWarningIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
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
  // The token handed on to the installed app, shown only in a browser:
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

  const isInvalid = state === "invalid"

  return (
    <main
      // `w-full flex-1` because this renders in the platform shell's content
      // slot, which is a flex ROW. Without them the "full screen, centred"
      // landing page shrank to its own `max-w-sm` content and sat against the
      // left edge: measured 336px of a 1440px window. `min-h-full` rather than
      // `min-h-dvh` for the same reason, the slot is already short of the
      // viewport by the chrome above it, so `dvh` overflowed it by 40px.
      className="flex min-h-full w-full flex-1 items-center justify-center bg-background px-4 py-6 text-foreground"
      data-testid="invite-page"
      data-state={state}
    >
      <section className="flex w-full max-w-[440px] flex-col gap-3.5">
        <div className="flex items-center justify-center gap-2 select-none" aria-hidden="true">
          <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-xs font-bold text-primary-foreground shadow-xs">
            C
          </span>
          {/* i18n-exempt: product brand name, identical in every locale */}
          <span className="text-[15px] font-semibold tracking-tight text-foreground">Cognia</span>
        </div>

        <Surface
          layer="raised"
          radius="stage"
          elevation={1}
          className="flex flex-col gap-4 rounded-2xl border border-border/80 p-5 shadow-sm sm:p-6"
        >
          <div className="flex items-center gap-2.5">
            <div
              className={
                isInvalid
                  ? "flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive"
                  : "flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
              }
            >
              {isInvalid ? (
                <MailWarningIcon className="size-4" aria-hidden />
              ) : (
                <MailCheckIcon className="size-4" aria-hidden />
              )}
            </div>
            <h1 className="text-base font-semibold tracking-tight">{t("title")}</h1>
          </div>

          {isInvalid ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {t("invalid")}
            </p>
          ) : (
            <p className="text-sm leading-relaxed text-muted-foreground">{t("received")}</p>
          )}

          <div className="flex flex-col gap-2 pt-1">
            <Button
              type="button"
              disabled={state === "pending"}
              onClick={() => router.replace("/")}
              data-testid="invite-continue"
              className="h-10 gap-1.5"
            >
              {t("continue")}
              <ArrowRightIcon className="size-4" aria-hidden />
            </Button>

            {appLink ? (
              <div className="flex flex-col gap-1.5 pt-1">
                <Button asChild variant="outline" className="h-10 gap-1.5">
                  <a href={appLink} data-testid="invite-open-in-app">
                    <ExternalLinkIcon className="size-4" aria-hidden />
                    {t("openInApp")}
                  </a>
                </Button>
                <p className="text-xs text-muted-foreground">{t("openInAppHint")}</p>
              </div>
            ) : null}
          </div>
        </Surface>
      </section>
    </main>
  )
}
