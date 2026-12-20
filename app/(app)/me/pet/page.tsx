"use client"

/**
 * `/me/pet`: Settings → Pet on the phone (ADR-0273 §12).
 *
 * A paired phone shows its desktop's pet from here: the figure and do not
 * disturb. It renders the same section component the desktop's Settings page
 * does, under the Me sub-page chrome, because a phone's `/settings` is an
 * ordinary scrolling route that would collapse the section's own scrolling
 * pane, while `/me/*` gets a definite height
 * (`lib/shell/full-viewport-routes.ts`).
 *
 * The section explains an unpaired phone and a desktop too old to share its
 * pet itself; the Me row is offered only while the paired host advertises
 * `pet_get` (`components/mobile/me/me-entries.ts`).
 */

import { useTranslations } from "next-intl"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { PetSection } from "@/components/settings/pet/pet-section"

export default function MobilePetPage() {
  const t = useTranslations("mobile.me")
  return (
    <SubPageShell
      settingsPanel
      title={t("petRow")}
      backAria={t("appearanceBackAria")}
      width="wide"
      testid="mobile-pet-page"
      // The section owns its scroll; the inset only keeps its edges off the
      // screen edge.
      bodyClassName="flex min-h-0 flex-1 flex-col px-3 pt-2 pb-0"
    >
      <PetSection />
    </SubPageShell>
  )
}
