"use client"

/**
 * The welcome's missing-model card (ADR-0270 §8).
 *
 * When nothing on this device can reach a model — the `model` gap
 * `deriveSetupGaps` reports, read live through `useLiveModelAccess` — the
 * welcome says so where the user is about to type, instead of letting the
 * first send fail. It applies to everyone, not only to people who skipped
 * setup; the shells pair it with a send button held off until a model is
 * connected, while the box stays writable so a draft is not lost.
 *
 * Its action is the same door the finish-setup bar and the Settings status
 * block use for this gap: the setup flow, focused on the model step. The bar
 * itself no longer names this gap (the welcome owns it).
 */

import { ArrowRightIcon } from "lucide-react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"

import { GuideCallout } from "@/components/guide/guide-callout"
import { Button } from "@/components/ui/button"
import { onboardingHref } from "@/lib/onboarding/route"
import { focusForGap } from "@/lib/onboarding/setup-status"

import { SETUP_GAP_ICON } from "./finish-setup-bar"

export interface WelcomeNoModelCardProps {
  className?: string
}

export function WelcomeNoModelCard({ className }: WelcomeNoModelCardProps) {
  const t = useTranslations("onboarding.welcomeModel")
  const router = useRouter()
  return (
    <GuideCallout
      variant="card"
      tone="brand"
      icon={SETUP_GAP_ICON.model}
      title={t("title")}
      description={t("description")}
      testId="welcome-no-model"
      className={className}
      actions={
        <Button
          size="sm"
          variant="outline"
          className="h-7 bg-background text-xs"
          onClick={() => router.push(onboardingHref(focusForGap("model")))}
          data-testid="welcome-no-model-connect"
        >
          {t("cta")}
          <ArrowRightIcon className="size-3" aria-hidden />
        </Button>
      }
    />
  )
}
