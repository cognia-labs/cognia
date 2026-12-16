"use client"

/**
 * The welcome's missing-model notice (ADR-0270 §8, amendment A1/A2).
 *
 * When nothing on this device can reach a model — the `model` gap
 * `deriveSetupGaps` reports, read live through `useLiveModelAccess` — this
 * source puts a notice in the welcome's queue, at the highest priority. It
 * holds the send (the box stays writable, so a draft is not lost), replaces
 * the model chip, and offers the ways to connect: subscription sign-in, an API
 * key, or a model running on this machine. Each opens the setup flow at the
 * model step with that way chosen.
 *
 * On a first run — the setup flow has never reached a first real output on
 * this device — the notice takes the starter row and lays the ways out as
 * cards, since no starter could be sent anyway. After a first run it is the
 * one-line strip on the composer.
 *
 * The shells mount it (onboarding is a shell, so the chat kernel cannot read
 * the setup status itself). It renders nothing. An unknown answer (`null`:
 * settings not hydrated, or a paired phone borrowing the desktop's
 * credentials) never holds a send.
 */

import { useMemo } from "react"
import { KeyRoundIcon, MonitorIcon, UserRoundIcon } from "lucide-react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"

import { useReportWelcomeNotice } from "@/hooks/chat/use-welcome-notice"
import { useLiveModelAccess, useSetupCompleted } from "@/hooks/onboarding/use-setup-status"
import {
  WELCOME_NOTICE_PRIORITY,
  type WelcomeNotice,
  type WelcomeNoticeChoice,
} from "@/lib/chat/welcome-notice"
import { onboardingHref, type OnboardingConnectWay } from "@/lib/onboarding/route"
import { isStandaloneChatMode, useMobileRuntimeMode } from "@/lib/runtime/standalone-mode"

const SOURCE = { id: "model", priority: WELCOME_NOTICE_PRIORITY.model } as const

const WAY_ICONS = {
  subscription: UserRoundIcon,
  key: KeyRoundIcon,
  local: MonitorIcon,
} as const satisfies Record<OnboardingConnectWay, unknown>

export function WelcomeModelNoticeSource() {
  const t = useTranslations("onboarding.welcomeModel")
  const router = useRouter()
  const modelAccess = useLiveModelAccess()
  const firstRun = !useSetupCompleted()
  // Subscriptions sign in through the OS keyring, which a standalone shell (a
  // browser with no Companion, a phone in BYOK mode) has no transport for, so
  // it is not offered there. Re-read when the phone's mode changes.
  useMobileRuntimeMode()
  const standalone = isStandaloneChatMode()

  const notice = useMemo<WelcomeNotice | null>(() => {
    if (modelAccess !== false) return null
    const ways: readonly OnboardingConnectWay[] = standalone
      ? ["key", "local"]
      : ["subscription", "key", "local"]
    const choices: WelcomeNoticeChoice[] = ways.map((way) => ({
      id: way,
      icon: WAY_ICONS[way],
      title: t(`ways.${way}.title`),
      description: t(`ways.${way}.description`),
      onSelect: () => router.push(onboardingHref("model", way)),
    }))
    return {
      icon: KeyRoundIcon,
      title: firstRun ? t("firstRunTitle") : t("title"),
      ...(firstRun ? {} : { description: t("description") }),
      blocksSend: true,
      sendHint: t("sendHint"),
      action: { kind: "choices", label: t("cta"), heading: t("waysHeading"), choices },
      model: { chipLabel: t("chipLabel") },
      placement: firstRun ? "starters" : "strip",
    }
  }, [modelAccess, firstRun, standalone, t, router])

  useReportWelcomeNotice(SOURCE, notice)
  return null
}
