"use client"

/**
 * Where a run goes, in words. The settings page and the conversation's card
 * both describe the Host's forecast and its report, so they share one wording.
 */

import { useTranslations } from "next-intl"

import {
  executionHostOriginLabel,
  useExecutionHostTargets,
} from "@/components/devices/execution-host-switcher"
import { usePairedHostName } from "@/hooks/companion/use-paired-host-name"
import {
  FALLBACK_KEYS,
  HOST_FALLBACK_KEYS,
  HOST_NOT_STARTED_KEYS,
  outcomeMessageValues,
  REFUSAL_KEYS,
} from "@/lib/sandbox/environment-outcome-message"
import type { RunForecast } from "@/lib/sandbox/run-forecast"
import type { RunResult } from "@/lib/sandbox/run-result"
import type { TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import type { IsolationTier } from "@cognia/plugin-contract/types/sandbox/environment-spec"

export interface RunHostName {
  /** This device itself. */
  here: boolean
  name: string
}

/** The Host at `origin`; without one, the Host this window's work runs on now. */
export function useRunHostName(origin?: TaskWorkspaceOrigin): RunHostName {
  const t = useTranslations("devices.executionHost")
  const { hosts, origin: active } = useExecutionHostTargets()
  const paired = usePairedHostName()
  const target = origin ?? active
  if (target.kind === "local") return { here: true, name: t("local") }
  const own = target.hostId.startsWith("companion:") ? paired : undefined
  return { here: false, name: own ?? executionHostOriginLabel(target, hosts, t) }
}

/** Where a run goes, as far as its forecast or its report says. */
export type RunWhere =
  | { kind: "process" }
  | { kind: "container" }
  | { kind: "provider"; name: string }
  | { kind: "sandbox" }
  | { kind: "nowhere" }
  | { kind: "starting" }

export function whereOf(run: RunForecast | RunResult): RunWhere {
  switch (run.kind) {
    case "off":
    case "process":
    case "fallback":
      return { kind: "process" }
    case "placed":
      if (!run.target) return { kind: "sandbox" }
      return run.target.kind === "local"
        ? { kind: "container" }
        : { kind: "provider", name: run.provider ?? run.target.providerId }
    case "sandbox":
      return run.provider ? { kind: "provider", name: run.provider } : { kind: "container" }
    case "starting":
      return { kind: "starting" }
    default:
      return { kind: "nowhere" }
  }
}

export interface RunPlaceText {
  /** A few words, for a cell or a row: "Container on mac-mini". */
  place(run: RunForecast | RunResult): string
  /** The same as a sentence, or why it does not run. */
  sentence(run: RunForecast | RunResult): string
  /** Why it does not run, or why it runs without the sandbox that was asked for. */
  reason(run: RunForecast | RunResult): string | undefined
  tier(tier: IsolationTier): string
}

export function useRunPlaceText(host: RunHostName): RunPlaceText {
  const t = useTranslations("projectEnvironment.place")
  const tOutcome = useTranslations("projectEnvironment.outcome")
  const tTier = useTranslations("projectEnvironment.runtime.tier")
  const at = host.here ? "here" : "host"
  const named = { host: host.name }

  const reason = (run: RunForecast | RunResult): string | undefined => {
    switch (run.kind) {
      case "refused": {
        // A Host newer than this app may refuse for a reason it has no words for.
        const key: string | undefined = REFUSAL_KEYS[run.code]
        return key
          ? tOutcome(key, outcomeMessageValues(run.detail))
          : t("refusedOther", { code: run.code })
      }
      case "failed":
        return t("failed", { message: run.message })
      case "fallback":
        return tOutcome(FALLBACK_KEYS[run.code])
      case "process": {
        if (run.fallback === undefined) return undefined
        const key =
          HOST_FALLBACK_KEYS[run.fallback] ??
          (FALLBACK_KEYS as Record<string, string | undefined>)[run.fallback]
        return key ? tOutcome(key) : tOutcome("hostFallback.unknown", { code: run.fallback })
      }
      case "not_started": {
        const key = run.code ? HOST_NOT_STARTED_KEYS[run.code] : undefined
        return key
          ? tOutcome(key)
          : tOutcome("hostNotStarted.unknown", {
              code: run.code ?? "",
              message: run.message ?? "",
            })
      }
      default:
        return undefined
    }
  }

  return {
    reason,
    tier: (tier) => tTier(tier),
    place(run) {
      const where = whereOf(run)
      if (where.kind === "provider") return where.name
      return where.kind === "process" || where.kind === "container"
        ? t(`${where.kind}.${at}`, named)
        : t(where.kind)
    },
    sentence(run) {
      const where = whereOf(run)
      if (where.kind === "nowhere") return reason(run) ?? t("nowhere")
      if (where.kind === "starting") return t("starting")
      const runs =
        where.kind === "provider"
          ? t("runs.provider", { provider: where.name })
          : where.kind === "sandbox"
            ? t("runs.sandbox")
            : t(`runs.${where.kind}.${at}`, named)
      const why = reason(run)
      return why ? t("because", { runs, why }) : runs
    },
  }
}
