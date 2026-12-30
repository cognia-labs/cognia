"use client"

import { useTranslations } from "next-intl"
import Link from "next/link"

import { Button } from "@/components/ui/button"

import { ServiceList } from "./connect-sheet"
import type { IntegrationEntry } from "./integration-labels"

export interface IntegrationsEmptyProps {
  entries: readonly IntegrationEntry[]
  onConnect: (entry: IntegrationEntry) => void
  /** What there is to say although nothing is connected. */
  children?: React.ReactNode
}

/** The page before anything is connected: what it is for, and the services to start with. */
export function IntegrationsEmpty({ entries, onConnect, children }: IntegrationsEmptyProps) {
  const t = useTranslations("integrations.empty")
  return (
    <div className="grid min-h-full place-items-center overflow-y-auto p-6 sm:p-8">
      <div className="group/empty w-full max-w-[35rem]">
        <Plug />
        <h2 className="text-[1.375rem] leading-snug font-semibold tracking-tight">{t("title")}</h2>
        <p className="mt-1.5 mb-5 max-w-[46ch] text-sm leading-relaxed text-pretty text-muted-foreground">
          {t(entries.length ? "description" : "noServices")}
        </p>
        <ServiceList label={t("title")} entries={entries} onChoose={onConnect} />
        <Button
          asChild
          variant="link"
          size="sm"
          className="mt-2 h-auto p-0 text-[13px] font-normal text-muted-foreground"
        >
          <Link href="/plugins?section=discover">{t("moreServices")}</Link>
        </Button>
        {children}
      </div>
    </div>
  )
}

const HALF = "transition-transform duration-(--duration-spring-pop) ease-spring-pop"

/** Two halves of a plug that come together over a service. */
function Plug() {
  return (
    <svg
      viewBox="0 0 560 128"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="mb-6 block max-h-32 w-full"
    >
      <g
        className={`${HALF} group-has-[button:focus-visible]/empty:translate-x-[18px] group-has-[button:hover]/empty:translate-x-[18px]`}
      >
        <path d="M0 92C70 92 92 64 150 64H190" />
        <path d="M190 46h34a10 10 0 0 1 10 10v16a10 10 0 0 1-10 10h-34z" className="fill-card" />
        <path d="M234 56h20M234 72h20M200 56v16M208 56v16" />
      </g>
      <g
        className={`${HALF} group-has-[button:focus-visible]/empty:-translate-x-[18px] group-has-[button:hover]/empty:-translate-x-[18px]`}
      >
        <path d="M560 36C490 36 468 64 410 64H370" />
        <path d="M370 42h-36a10 10 0 0 0-10 10v24a10 10 0 0 0 10 10h36z" className="fill-card" />
        <path d="M324 56h-7M324 72h-7" />
      </g>
    </svg>
  )
}
