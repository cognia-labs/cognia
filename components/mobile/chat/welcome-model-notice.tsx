"use client"

/**
 * The phone welcome's missing-model state (ADR-0270 §8): the onboarding card
 * that says no model is connected, and whether the welcome holds its send.
 *
 * The same rule as the desktop welcome. It lives in the mobile shell because
 * the app shell sits below the shells and reaches onboarding's card through
 * it, as it reaches the rest of the phone's chrome.
 */

import type { ReactNode } from "react"

import { WelcomeNoModelCard } from "@/components/onboarding/welcome-no-model-card"
import { useLiveModelAccess } from "@/hooks/onboarding/use-setup-status"

export interface WelcomeModelNotice {
  /** The card to show on the welcome, or nothing while a model is reachable or unknown. */
  notice: ReactNode | undefined
  /** True only when no model is reachable; an unknown answer never holds a send. */
  sendBlocked: boolean
}

export function useWelcomeModelNotice(): WelcomeModelNotice {
  const noModel = useLiveModelAccess() === false
  return { notice: noModel ? <WelcomeNoModelCard /> : undefined, sendBlocked: noModel }
}
