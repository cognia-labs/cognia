"use client"

/**
 * The phone welcome's missing-model notice (ADR-0270 §8, amendment A1/A2).
 *
 * The same source the desktop workspace mounts: it reports the notice to the
 * welcome's queue and renders nothing. It lives in the mobile shell because
 * the app shell sits below the shells and reaches onboarding through it, as it
 * reaches the rest of the phone's chrome.
 */

export { WelcomeModelNoticeSource as MobileWelcomeModelNotice } from "@/components/onboarding/welcome-model-notice-source"
