"use client"

/**
 * How to get an engine that is missing, next to the place that says so.
 *
 * On the computer that runs the agents, the command is shown in full and starts
 * on the user's click, in a terminal in the same view. On a phone or a paired
 * browser it is only shown, because the engine belongs on another computer.
 *
 * Mount it while the engine is on screen, not only while it is missing: the
 * terminal stays after the engine is found, with what the installer printed.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { ExternalLink, RefreshCw } from "lucide-react"

import { Snippet, SnippetCopyButton, SnippetInput } from "@/components/ai-elements/snippet"
import {
  ProgramInstallAction,
  ProgramInstallTerminal,
} from "@/components/plugins/_shared/program-install"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/sonner"
import { canRunProgramInstall } from "@/hooks/plugins/run-program-install"
import { useProgramInstall } from "@/hooks/plugins/use-program-install"
import { runsExternalAgentProcessesLocally } from "@/lib/ai/agent/external/agent-transport"
import {
  findRuntimeById,
  installMethodsFor,
  runtimeSupportsPlatform,
} from "@/lib/ai/agent/external/config/install-catalog"
import {
  pickInstallMethod,
  type InstallMethod,
} from "@/lib/ai/agent/external/config/install-methods"
import { forgetInstalledRuntimes } from "@/lib/ai/agent/external/config/installed-runtimes"
import { detectCli, forgetDetectedCli } from "@/lib/cli-bridge/detect-cli"
import { detectDesktopOsFamily } from "@/lib/platform/os"
import { cn } from "@/lib/utils"
import type { ExternalAgentRuntimeStatus } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"

export async function inspectEngine(runtimeId: string): Promise<ExternalAgentRuntimeStatus> {
  const { getExternalAgentLifecycleService } =
    await import("@/lib/ai/agent/external/lifecycle/service")
  return (await getExternalAgentLifecycleService()).inspectRuntime(runtimeId)
}

export interface EngineInstallProps {
  runtimeId: string
  /** The computer that runs the agents was asked, and does not have it. */
  missing: boolean
  /** Ask that computer again. */
  recheck: () => void
  className?: string
}

/** Only for an engine that the user installs with their own tools. */
export function EngineInstall(props: EngineInstallProps) {
  if (findRuntimeById(props.runtimeId)?.ownership !== "system") return null
  if (!runsExternalAgentProcessesLocally() || !canRunProgramInstall()) {
    return props.missing ? <InstallElsewhere {...props} /> : null
  }
  // Keyed, so that the terminal of one engine is not shown under another.
  return <InstallHere key={props.runtimeId} {...props} />
}

function InstallElsewhere({ runtimeId, recheck, className }: EngineInstallProps) {
  const t = useTranslations("externalAgent.install")
  const methods = installMethodsFor(runtimeId)
  return (
    <div className={cn("space-y-2 text-xs", className)} data-testid="engine-install">
      {methods.length > 0 ? (
        <>
          <p className="text-muted-foreground">{t("elsewhere", { count: methods.length })}</p>
          <InstallCommands methods={methods} />
        </>
      ) : (
        <NoCommand runtimeId={runtimeId} />
      )}
      <CheckAgain onClick={recheck} />
    </div>
  )
}

function InstallHere({ runtimeId, missing, recheck, className }: EngineInstallProps) {
  const t = useTranslations("externalAgent.install")
  const entry = findRuntimeById(runtimeId)!
  // This computer has it now, and whoever passes `missing` is still asking.
  const [found, setFound] = useState(false)
  if (found && !missing) setFound(false)
  const [method, setMethod] = useState<InstallMethod | null>()
  const [checking, setChecking] = useState(false)

  const check = useCallback(async () => {
    const { verdict } = (await inspectEngine(runtimeId)).assessment
    if (verdict === "missing" || verdict === "not-checked") return
    setFound(true)
    forgetInstalledRuntimes()
    recheck()
  }, [recheck, runtimeId])

  const findInstall = useCallback(async () => {
    const picked = await pickInstallMethod(
      installMethodsFor(runtimeId),
      async (program) => (await detectCli(program)).available
    )
    setMethod(picked ?? null)
    return picked ? { command: picked.display } : null
  }, [runtimeId])

  const name = entry.displayName
  const absent = missing && !found
  const setup = useProgramInstall(absent ? [{ name }] : [], check, findInstall)
  if (!runtimeSupportsPlatform(entry, detectDesktopOsFamily())) return null
  if (!absent && !setup.run) return null

  const methods = installMethodsFor(runtimeId)
  const tools = [...new Set(methods.flatMap(({ requires }) => requires))]
  const checkAgain = async () => {
    setChecking(true)
    // Also sees a tool that was installed a moment ago.
    await Promise.all(tools.map(forgetDetectedCli))
    await setup.checkNow().catch(() => undefined)
    setChecking(false)
  }
  return (
    <div className={cn("space-y-2 text-xs", className)} data-testid="engine-install">
      {!absent ? null : methods.length === 0 ? (
        <NoCommand runtimeId={runtimeId} />
      ) : method === null ? (
        <>
          <p className="text-muted-foreground">{t("noTool", { tools: tools.join(", ") })}</p>
          <InstallCommands methods={methods} />
        </>
      ) : method ? (
        <>
          <ProgramInstallAction program={name} setup={setup} />
          {method.kind === "script" ? (
            <p className="text-muted-foreground">
              {t("script", { host: scriptHost(method.display) })}
            </p>
          ) : null}
        </>
      ) : null}
      <ProgramInstallTerminal setup={setup} />
      {absent && !setup.waiting ? (
        <CheckAgain onClick={() => void checkAgain()} busy={checking} />
      ) : null}
    </div>
  )
}

function scriptHost(command: string): string {
  return /https:\/\/([^/\s]+)/.exec(command)?.[1] ?? ""
}

function InstallCommands({ methods }: { methods: readonly InstallMethod[] }) {
  const t = useTranslations("externalAgent.install")
  return (
    <div className="space-y-1.5">
      {methods.map(({ kind, label, display }) => (
        <Snippet key={kind} code={display} className="min-w-0">
          <SnippetInput aria-label={t("commandAria", { method: label })} className="text-xs" />
          <SnippetCopyButton
            aria-label={t("copyAria", { method: label })}
            title={t("copy")}
            onCopy={() => toast.success(t("copied"))}
            onError={() => toast.error(t("copyFailed"))}
          />
        </Snippet>
      ))}
    </div>
  )
}

function NoCommand({ runtimeId }: { runtimeId: string }) {
  const t = useTranslations("externalAgent.install")
  const docsUrl = findRuntimeById(runtimeId)?.docsUrl
  return (
    <p className="text-muted-foreground">
      {t("noCommand")}{" "}
      {docsUrl ? (
        <a
          href={docsUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
        >
          <ExternalLink className="size-3" aria-hidden="true" />
          {t("guide")}
        </a>
      ) : null}
    </p>
  )
}

function CheckAgain({ onClick, busy = false }: { onClick: () => void; busy?: boolean }) {
  const t = useTranslations("externalAgent.install")
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-ml-2 h-7 text-xs"
      onClick={onClick}
      disabled={busy}
      data-testid="engine-install-check"
    >
      <RefreshCw className={cn("mr-1 size-3", busy && "animate-spin")} aria-hidden="true" />
      {t("checkAgain")}
    </Button>
  )
}
