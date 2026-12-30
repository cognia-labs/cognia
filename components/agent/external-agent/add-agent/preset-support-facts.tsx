"use client"

/**
 * Where a preset can be used, before anyone adds it: where it runs, which
 * version is installed and whether Cognia has tested it, whether it continues
 * a closed session, and which of Cognia's surfaces can use it.
 *
 * The answers come from `lib/agent-ecosystem/preset-support`, which asks each
 * surface's own rule. An answer nobody has given is drawn as not known, never
 * as support. What each reason means is only worded here.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { Check, CircleHelp, X } from "lucide-react"

import type { InstalledAgentRuntimes } from "@/hooks/agent/use-installed-agent-runtimes"
import {
  presetSupport,
  type PresetSandboxVerdict,
  type PresetSupport,
  type PresetVerdict,
} from "@/lib/agent-ecosystem/preset-support"
import {
  assessRuntimeVersion,
  versionVerdictKey,
} from "@/lib/ai/agent/external/config/runtime-version"
import type { InstalledRuntime } from "@/lib/ai/agent/external/config/installed-runtimes"
import { cn } from "@/lib/utils"

// Product names, the same in every language.
const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
}

const STATES = {
  yes: { Icon: Check, tone: "text-emerald-600 dark:text-emerald-400" },
  no: { Icon: X, tone: "text-muted-foreground" },
  unknown: { Icon: CircleHelp, tone: "text-amber-600 dark:text-amber-400" },
} as const

type Translate = ReturnType<typeof useTranslations>

function Fact({ label, children, note }: { label: string; children: string; note?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 min-w-0 break-words">
        {children}
        {note ? <span className="block text-muted-foreground">{note}</span> : null}
      </dd>
    </div>
  )
}

function Answer({
  surface,
  state,
  children,
}: {
  surface: "picker" | "cli" | "subtask" | "sandbox" | "history"
  state: PresetVerdict<string>["state"]
  children: string
}) {
  const t = useTranslations("externalAgent.support")
  const { Icon, tone } = STATES[state]
  return (
    <div
      className="flex min-w-0 items-start gap-2"
      data-testid={`support-${surface}`}
      data-state={state}
    >
      <Icon className={cn("mt-0.5 size-3.5 shrink-0", tone)} aria-hidden />
      <div className="min-w-0">
        <dt className="font-medium">
          {t(`${surface}.label`)}
          <span className="sr-only">{` ${t(`state.${state}`)}`}</span>
        </dt>
        <dd className="break-words text-muted-foreground">{children}</dd>
      </div>
    </div>
  )
}

function installedText(
  t: Translate,
  tAgent: Translate,
  tRuntimes: Translate,
  runtime: InstalledRuntime | undefined,
  support: PresetSupport
): string {
  if (!runtime) return t("installedUnknown")
  if (runtime.resolution === "missing") return tRuntimes("verdict.missing")
  if (runtime.resolution === "package-runner") return tAgent("detectionPackageRunner")
  if (runtime.resolution === "not-local") return tAgent("detectionNotLocal")
  if (!runtime.version) return t("installedNoVersion")
  const assessment = assessRuntimeVersion(
    {
      runtimeId: runtime.runtimeId,
      certifiedVersions: support.testedVersions,
      supportedRange: support.supportedRange,
    },
    { output: runtime.version, parser: "semver-anywhere", checkedAt: "" }
  )
  return `${runtime.version} · ${tRuntimes(`verdict.${versionVerdictKey(assessment)}`)}`
}

function sandboxText(t: Translate, tRuntimes: Translate, sandbox: PresetSandboxVerdict): string {
  if (sandbox.state !== "yes") return t(`sandbox.${sandbox.reason}`)
  const version = sandbox.version ?? ""
  const included = sandbox.libc?.includes("musl")
    ? t("sandbox.bundled", { version })
    : t("sandbox.bundledNoAlpine", { version })
  const verdict = sandbox.tested ? "certified" : "supportedUncertified"
  return `${included} · ${tRuntimes(`verdict.${verdict}`)}`
}

export interface PresetSupportFactsProps {
  presetId: string
  detection: Pick<InstalledAgentRuntimes, "forPreset">
  className?: string
}

export function PresetSupportFacts({ presetId, detection, className }: PresetSupportFactsProps) {
  const t = useTranslations("externalAgent.support")
  const tAgent = useTranslations("externalAgent")
  const tRuntimes = useTranslations("externalAgent.runtimes")
  const support = useMemo(() => presetSupport(presetId), [presetId])
  if (!support) return null

  // The platforms are the engine's. For a server somewhere they say nothing.
  const local = support.place === "host" || support.place === "managed"
  const platforms = local
    ? support.platforms?.map((id) => PLATFORM_NAMES[id] ?? id).join(", ")
    : undefined
  const listed = support.platforms !== undefined

  return (
    <div
      className={cn("@container/preset-support space-y-3 text-xs leading-snug", className)}
      data-testid={`preset-support-${presetId}`}
    >
      <dl className="grid gap-x-5 gap-y-2 @sm/preset-support:grid-cols-2">
        <Fact label={t("placeLabel")} note={platforms ? t("platforms", { platforms }) : undefined}>
          {t(`place.${support.place}`)}
        </Fact>
        <Fact label={tRuntimes("detectedVersion")}>
          {installedText(t, tAgent, tRuntimes, detection.forPreset(presetId), support)}
        </Fact>
        <Fact
          label={t("testedLabel")}
          note={
            support.supportedRange
              ? t("supportedRange", { range: support.supportedRange })
              : undefined
          }
        >
          {support.testedVersions.join(", ") || t(listed ? "testedNone" : "testedUnlisted")}
        </Fact>
        <Fact label={tRuntimes("resumeLabel")}>
          {tRuntimes(`resume.${support.resume ?? "negotiated"}`)}
        </Fact>
      </dl>
      <dl className="grid gap-x-5 gap-y-2 @sm/preset-support:grid-cols-2">
        <Answer surface="picker" state={support.picker.state}>
          {t(`picker.${support.picker.reason}`)}
        </Answer>
        <Answer surface="cli" state={support.cli.state}>
          {t(`cli.${support.cli.reason}`)}
        </Answer>
        <Answer surface="subtask" state={support.subtask.state}>
          {t(`subtask.${support.subtask.reason}`)}
        </Answer>
        <Answer surface="sandbox" state={support.sandbox.state}>
          {sandboxText(t, tRuntimes, support.sandbox)}
        </Answer>
        <Answer surface="history" state={support.history.state}>
          {t(`history.${support.history.reason}`)}
        </Answer>
      </dl>
    </div>
  )
}
