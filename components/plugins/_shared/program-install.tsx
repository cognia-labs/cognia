"use client"

// What a missing program shows besides its name: for which part of a plugin it
// is needed, and the command that installs it. The command is shown in full
// before it runs, and runs in a terminal inside the same view, because an
// installer may ask for a password.

import dynamic from "next/dynamic"
import { useLocale, useTranslations } from "next-intl"
import { DownloadIcon, Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { UseProgramInstall } from "@/hooks/plugins/use-program-install"
import { detectDesktopOsFamily } from "@/lib/platform/os"
import { resolvePluginI18nText } from "@/lib/plugin/i18n/config-schema-text"
import type {
  PluginBinaryRequirement,
  PluginManifest,
} from "@cognia/plugin-contract/types/plugin/index"

const TerminalInstance = dynamic(
  () => import("@/components/terminal/terminal-instance").then((mod) => mod.TerminalInstance),
  { ssr: false }
)

/** When the program is needed, for one that is not simply required. */
export function ProgramCondition({
  program,
  manifest,
}: {
  program: PluginBinaryRequirement
  manifest: Pick<PluginManifest, "requires" | "i18n">
}) {
  const t = useTranslations("plugins.programs")
  const locale = useLocale()
  const alternatives = program.anyOf
    ? (manifest.requires?.binaries ?? [])
        .filter(({ anyOf }) => anyOf === program.anyOf)
        .map(({ name }) => name)
    : []
  const features = (manifest.requires?.features ?? [])
    .filter(({ id }) => program.features?.includes(id))
    .map(({ label, labelKey }) => resolvePluginI18nText(label, labelKey, manifest.i18n, locale))
  if (alternatives.length < 2 && features.length === 0) return null
  return (
    <p className="text-xs text-muted-foreground">
      {alternatives.length > 1 && t("anyOf", { programs: alternatives.join(", ") })}
      {alternatives.length > 1 && features.length > 0 && " "}
      {features.length > 0 && t("onlyFor", { features: features.join(", ") })}
    </p>
  )
}

/** The install command of `program`, and the button that runs it. */
export function ProgramInstallAction({
  program,
  setup,
}: {
  program: string
  setup: UseProgramInstall
}) {
  const t = useTranslations("plugins.programs")
  const command = setup.commands[program]?.command
  if (!command) return null
  const running = setup.waiting && setup.run?.program === program
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
      <code className="min-w-0 break-all rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
        {command}
      </code>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        disabled={setup.waiting}
        onClick={() => void setup.install(program)}
        aria-label={t("installAria", { program })}
        data-testid={`program-install-${program}`}
      >
        {running ? (
          <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden="true" />
        ) : (
          <DownloadIcon className="mr-1 size-3" aria-hidden="true" />
        )}
        {t(running ? "installing" : "install")}
      </Button>
    </div>
  )
}

/** The terminal of the last install that was started, until the view closes. */
export function ProgramInstallTerminal({ setup }: { setup: UseProgramInstall }) {
  const t = useTranslations("plugins.programs")
  if (setup.failed) {
    return (
      <p className="text-xs text-destructive" role="alert">
        {t("startFailed")}
      </p>
    )
  }
  if (!setup.run) return null
  // There an installer changes the search path, which a running app keeps.
  const restartNeeded = detectDesktopOsFamily() === "windows"
  return (
    <div className="space-y-1.5">
      {setup.waiting && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-xs text-muted-foreground" role="status">
            {t("waiting", { program: setup.run.program })}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            onClick={setup.stop}
            data-testid="program-install-stop-waiting"
          >
            {t("stopWaiting")}
          </Button>
        </div>
      )}
      {setup.notFound && (
        <p className="text-xs text-destructive" role="alert">
          {t(restartNeeded ? "notFoundRestart" : "notFound", { program: setup.run.program })}
        </p>
      )}
      <div
        className="h-48 min-w-0 overflow-hidden rounded-md border"
        data-program-terminal=""
        data-testid="program-install-terminal"
      >
        <TerminalInstance key={setup.run.sessionId} sessionId={setup.run.sessionId} />
      </div>
    </div>
  )
}

/** For a dialog: Escape belongs to the terminal while the user types in it. */
export function keepEscapeInTerminal(event: KeyboardEvent): void {
  if (event.target instanceof Element && event.target.closest("[data-program-terminal]")) {
    event.preventDefault()
  }
}
