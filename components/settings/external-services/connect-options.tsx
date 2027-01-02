"use client"

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { BracesIcon, GlobeIcon } from "lucide-react"

import { RuntimeSupportNotice } from "@/components/plugins/auth/runtime-support-notice"
import { BrandIcon } from "@/components/icons/brand-icon"
import { ActionList, ActionNote, ActionRow, ActionSection } from "@/components/surface/action-list"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useAccountActions } from "@/hooks/external-services/use-account-actions"
import type { useServiceEntries } from "@/hooks/external-services/use-service-entries"
import { AccountFailure } from "./account-detail"

export interface ConnectOptionsProps {
  providers: ReturnType<typeof useServiceEntries>["authProviders"]
  onApi: () => void
  onWebsite: () => void
  /** An account was signed in to, or the same account once more. */
  onAccount: (connectionId: string) => void
}

/** Every way to connect something: an account, an API, a website, or a plugin that brings one. */
export function ConnectOptions({ providers, onApi, onWebsite, onAccount }: ConnectOptionsProps) {
  const t = useTranslations("settings.externalServices")
  const actions = useAccountActions()
  const [signingIn, setSigningIn] = useState<string>()

  const signIn = async (providerId: string) => {
    setSigningIn(providerId)
    const connectionId = await actions.connect(providerId)
    setSigningIn(undefined)
    if (connectionId) onAccount(connectionId)
  }

  const own = (
    <ActionList>
      <ActionRow
        icon={<BracesIcon />}
        label={t("connect.api")}
        description={t("connect.apiHint")}
        onClick={onApi}
      />
      <ActionRow
        icon={<GlobeIcon />}
        label={t("connect.website")}
        description={t("connect.websiteHint")}
        onClick={onWebsite}
      />
    </ActionList>
  )

  return (
    <div className="min-w-0 space-y-4">
      <AccountFailure actions={actions} />
      {providers.length > 0 && (
        <ActionSection title={t("connect.accounts")}>
          <ActionList>
            {providers.map((provider) => {
              const support = actions.supportFor(provider.id, provider.pluginId)
              return [
                <ActionRow
                  key={provider.id}
                  icon={<BrandIcon id={provider.id} label={provider.label} size={16} />}
                  label={t("connections.signIn", { provider: provider.label })}
                  meta={signingIn === provider.id ? <Spinner className="size-3.5" /> : undefined}
                  disabled={actions.busy || support?.availability === "blocked"}
                  onClick={() => void signIn(provider.id)}
                />,
                support && support.availability !== "supported" && (
                  <ActionNote key={`${provider.id}-support`}>
                    <RuntimeSupportNotice support={support} />
                  </ActionNote>
                ),
              ]
            })}
          </ActionList>
        </ActionSection>
      )}
      {providers.length > 0 ? <ActionSection title={t("connect.own")}>{own}</ActionSection> : own}
      <p className="px-3 text-xs text-muted-foreground">
        {t("connect.plugins")}{" "}
        <Link href="/plugins" className="text-foreground underline underline-offset-4">
          {t("connect.browsePlugins")}
        </Link>
      </p>
    </div>
  )
}

export function ConnectDialog({
  onClose,
  ...options
}: ConnectOptionsProps & { onClose: () => void }) {
  const t = useTranslations("settings.externalServices.connect")
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <ConnectOptions {...options} />
      </DialogContent>
    </Dialog>
  )
}
