"use client"

/**
 * The window `/pair` renders into — the shared guide shell (ADR-0193).
 *
 * # Opaque viewport surface
 *
 * `/pair` is a shell-bypass route (`lib/shell/bypass-routes.ts`), so nothing
 * paints behind it. `GuideShell` owns the viewport with an opaque background
 * so `body[data-bg-enabled="true"]::before` (the fixed full-window wallpaper
 * layer in `globals.css`) does not bleed through under the body text.
 *
 * # Shared layout with `/onboarding`
 *
 * `/pair` and `/onboarding` share the `components/guide/` primitives: the
 * window bar (including the brand mark), the narrative panel (scene headline,
 * one-line subtitle, and stepper), and a step body opening with
 * `GuideHeading`.
 *
 * # Narrative-only panel across phone and browser
 *
 * Both mobile and web clients use the same height-capped narrative band so
 * narrow viewports keep the active form above the fold. Step-specific helper
 * content (such as invitation instructions) belongs in the step body, where
 * the coordinator mounts it only on the relevant step.
 *
 * # Definite viewport height
 *
 * `h-[100dvh]` relies on `MobileShellWrapper` giving `/pair` the same
 * `flex h-[100dvh] flex-col overflow-hidden` container as `/onboarding`;
 * `GuideShell`'s `flex-1 min-h-0` lets one class list serve both that column
 * and bare desktop/web mounts.
 */

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"

import { GuideHeading } from "@/components/guide/guide-heading"
import { GuideNarrativePanel } from "@/components/guide/guide-narrative-panel"
import { GuideShell } from "@/components/guide/guide-shell"
import { GuideWindowBar, type GuideWindowBarBack } from "@/components/guide/guide-window-bar"

import { PairScene, type PairSceneState } from "./pair-scene"
import { PairStepper, type PairStep } from "./pair-stepper"

export interface PairShellProps {
  /** Which client to draw, and which copy register to use. */
  client: "web" | "mobile"
  /** Drives the scene and the panel's one line of narration. */
  sceneState: PairSceneState
  step: PairStep
  /** Steps to show in the row. The web flow has no Discover step. */
  steps?: readonly PairStep[]
  /** The step's page heading, rendered at the top of the body. */
  heading?: { title: string; description?: string }
  /** A live line about the far end (the loopback probe's verdict on web). */
  status?: ReactNode
  /** Recovery / mode context, rendered above the step body. */
  notice?: ReactNode
  /** Keys the body's entrance so only it replays on a step change. */
  bodyKey: string
  /** Leave the flow. Omitted where there is nowhere to go (a first-run gate). */
  back?: GuideWindowBarBack
  /** A pairing request is in flight; disables Back. */
  busy?: boolean
  children: ReactNode
}

export function PairShell({
  client,
  sceneState,
  step,
  steps,
  heading,
  status,
  notice,
  bodyKey,
  back,
  busy,
  children,
}: PairShellProps) {
  const t = useTranslations("mobile.pair")

  return (
    <GuideShell
      testIdPrefix="pair"
      bodyKey={bodyKey}
      dataAttributes={{ "data-client": client, "data-scene-state": sceneState }}
      windowBar={
        <GuideWindowBar wordmark={t("brandMark")} back={back} busy={busy} testIdPrefix="pair" />
      }
      panel={
        <GuideNarrativePanel
          testIdPrefix="pair"
          sceneKey={sceneState}
          scene={<PairScene state={sceneState} client={client} />}
          headline={client === "web" ? t("web.title") : t("title")}
          body={t(`narration.${sceneState}`)}
          copyKey={sceneState}
          status={status}
          stepper={<PairStepper current={step} steps={steps} />}
        />
      }
    >
      <div className="flex flex-col gap-4">
        {heading && (
          <GuideHeading title={heading.title} description={heading.description} className="mb-2" />
        )}
        {notice}
        {children}
      </div>
    </GuideShell>
  )
}
