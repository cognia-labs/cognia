"use client"

/**
 * Scaffold a new plugin with `cognia plugin new`.
 *
 * The CLI owns the templates, so this card only collects what the command
 * needs on its line (the plugin id and the template kind) plus the folder to
 * create it in, and runs the command there in a terminal dock tab. The wizard
 * asks the rest (description, author, signing key) in that terminal, where
 * the developer answers it.
 *
 * The id is checked against the CLI's own rule before anything runs, which is
 * also what makes it safe to put on a shell line unquoted: the kind comes from
 * a closed list, and the folder is the spawn's working directory rather than a
 * shell argument.
 *
 * Because the id and the folder are known here, so is where the project lands
 * (`<folder>/<id>`). Whether the wizard finished is not: it runs in the
 * terminal. So "Open project" reads the manifest there when the developer asks
 * and says so when it is not there yet, instead of assuming success.
 *
 * Off the desktop app there is no terminal to run it in. The command is still
 * shown and copyable, for a developer's own terminal.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { CopyIcon, FolderOpenIcon, Loader2Icon, PlayIcon, SparklesIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Surface } from "@/components/surface/surface"
import { useDirectoryPicker } from "@/hooks/files/use-directory-picker"
import { useCogniaCliStatus } from "@/hooks/plugins/use-cognia-cli-status"
import { isValidPluginId } from "@/lib/plugin/core/basic-validation"
import { previewLocalManifest } from "@/lib/plugin/local/install-from-directory"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { launchCognia } from "@/lib/terminal/run-cognia"
import { cn } from "@/lib/utils"
import { usePluginsStore } from "@/stores/plugins"
import { useDevProjectStore } from "@/stores/plugins/dev-project-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

import { CogniaCliInstallDialog } from "./cognia-cli-install-dialog"

/** The template kinds `cognia plugin new --kind` accepts, in the wizard's order. */
export const SCAFFOLD_KINDS = [
  "ts",
  "glance",
  "library",
  "wasm",
  "python",
  "hybrid",
  "vscode-extension",
] as const

export type ScaffoldKind = (typeof SCAFFOLD_KINDS)[number]

/** The CLI's `validate_name` caps the id lower than a manifest does. */
export const SCAFFOLD_ID_MAX_LENGTH = 64

/**
 * The CLI's plugin-name rule (`crates/cognia-cli/src/commands/new.rs`
 * `validate_name`): the manifest id rule, at most 64 characters.
 */
export function isValidScaffoldId(id: string): boolean {
  return id.length <= SCAFFOLD_ID_MAX_LENGTH && isValidPluginId(id)
}

/** The argv after `cognia`. Only call with an id `isValidScaffoldId` accepted. */
export function scaffoldCommand(id: string, kind: ScaffoldKind): string {
  return `plugin new ${id} --kind ${kind}`
}

export function PluginScaffoldCard({ className }: { className?: string }) {
  const t = useTranslations("plugins.devtools.scaffold")
  const status = useCogniaCliStatus()
  const directoryPicker = useDirectoryPicker({ title: t("pickFolderTitle") })
  const setProject = useDevProjectStore((s) => s.setProject)
  const setDevtoolsView = usePluginsStore((s) => s.setDevtoolsView)
  const [id, setId] = useState("")
  const [kind, setKind] = useState<ScaffoldKind>("ts")
  const [folder, setFolder] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [installOpen, setInstallOpen] = useState(false)
  /** The project the last launched command creates, once it has been started. */
  const [launched, setLaunched] = useState<{ folder: string; id: string } | null>(null)
  const [opening, setOpening] = useState(false)

  const trimmedId = id.trim()
  const idValid = isValidScaffoldId(trimmedId)
  const showIdError = trimmedId.length > 0 && !idValid
  const command = `cognia ${scaffoldCommand(idValid ? trimmedId : t("idPlaceholder"), kind)}`
  const canRun = status.supported && status.installed && idValid && folder !== null && !busy

  async function pickFolder(): Promise<void> {
    const picked = await directoryPicker.browse()
    if (picked) setFolder(picked)
  }

  async function copyCommand(): Promise<void> {
    try {
      await writeClipboardText(command)
      toast.success(t("copied"))
    } catch (error) {
      toast.error(
        t("copyFailed", { message: error instanceof Error ? error.message : String(error) })
      )
    }
  }

  async function run(): Promise<void> {
    if (!canRun || folder === null) return
    setBusy(true)
    try {
      const outcome = await launchCognia({
        command: scaffoldCommand(trimmedId, kind),
        cwd: folder,
        store: useTerminalStore.getState(),
      })
      if (outcome.kind === "error") {
        toast.error(t("launchFailed", { message: outcome.message }))
      } else if (outcome.kind === "denied") {
        toast.error(t("launchDenied"))
      } else {
        setLaunched({ folder, id: trimmedId })
      }
    } finally {
      setBusy(false)
    }
  }

  async function openProject(): Promise<void> {
    if (!launched) return
    setOpening(true)
    let projectDir = launched.folder
    try {
      const { join } = await import("@tauri-apps/api/path")
      projectDir = await join(launched.folder, launched.id)
      const manifest = await previewLocalManifest(projectDir)
      setProject(projectDir, manifest.name ?? null)
      toast.success(t("projectOpened", { name: manifest.name ?? launched.id }))
      // The next step is the dev loop, which lives in the session view.
      setDevtoolsView("session")
    } catch {
      toast.error(t("projectMissing", { path: projectDir }))
    } finally {
      setOpening(false)
    }
  }

  return (
    <Card
      className={cn("@container gap-0 overflow-hidden border-border/70 py-0", className)}
      data-testid="plugin-scaffold-card"
    >
      <div className="flex flex-col gap-4 p-4">
        <div className="flex min-w-0 items-start gap-3">
          <Surface
            layer="raised"
            className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-transparent bg-muted/50"
          >
            <SparklesIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          </Surface>
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-semibold tracking-tight">{t("title")}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("description")}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 @md:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="plugin-scaffold-id" className="text-xs">
              {t("idLabel")}
            </Label>
            <Input
              id="plugin-scaffold-id"
              value={id}
              onChange={(event) => setId(event.target.value)}
              placeholder={t("idPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={showIdError || undefined}
              aria-describedby={showIdError ? "plugin-scaffold-id-error" : undefined}
              className="h-8 font-mono text-xs"
              data-testid="plugin-scaffold-id"
            />
            {showIdError && (
              <p
                id="plugin-scaffold-id-error"
                className="text-xs text-destructive"
                data-testid="plugin-scaffold-id-error"
              >
                {t("idInvalid", { max: SCAFFOLD_ID_MAX_LENGTH })}
              </p>
            )}
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="plugin-scaffold-kind" className="text-xs">
              {t("kindLabel")}
            </Label>
            <Select value={kind} onValueChange={(value) => setKind(value as ScaffoldKind)}>
              <SelectTrigger
                id="plugin-scaffold-kind"
                className="h-8 w-full text-xs"
                data-testid="plugin-scaffold-kind"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SCAFFOLD_KINDS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`kinds.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {status.supported && (
          <div className="min-w-0 space-y-1.5">
            <p className="text-xs font-medium">{t("folderLabel")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => void pickFolder()}
                disabled={!directoryPicker.available || directoryPicker.busy}
                data-testid="plugin-scaffold-pick-folder"
              >
                <FolderOpenIcon aria-hidden="true" />
                {t("pickFolder")}
              </Button>
              <span
                className="min-w-0 break-all font-mono text-xs text-muted-foreground"
                data-testid="plugin-scaffold-folder"
              >
                {folder ?? t("noFolder")}
              </span>
            </div>
          </div>
        )}

        <Surface
          layer="raised"
          className="flex min-w-0 items-center gap-2 rounded-md border px-3 py-2"
        >
          <code
            className="min-w-0 flex-1 break-all font-mono text-xs"
            data-testid="plugin-scaffold-command"
          >
            <span aria-hidden="true" className="text-muted-foreground">
              ${" "}
            </span>
            {command}
          </code>
          <Button
            size="icon-sm"
            variant="ghost"
            className="shrink-0"
            onClick={() => void copyCommand()}
            disabled={!idValid}
            aria-label={t("copy")}
            title={t("copy")}
            data-testid="plugin-scaffold-copy"
          >
            <CopyIcon aria-hidden="true" />
          </Button>
        </Surface>

        {!status.supported ? (
          <p className="text-xs text-muted-foreground" data-testid="plugin-scaffold-desktop-only">
            {t("desktopOnly")}
          </p>
        ) : status.loading ? (
          <p
            className="flex items-center gap-2 text-xs text-muted-foreground"
            data-testid="plugin-scaffold-probing"
          >
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            {t("probing")}
          </p>
        ) : !status.installed ? (
          <div
            className="flex flex-wrap items-center gap-2"
            role="status"
            data-testid="plugin-scaffold-cli-missing"
          >
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("cliMissing")}</p>
            <Button size="sm" onClick={() => setInstallOpen(true)}>
              {t("installCli")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() => void run()}
              disabled={!canRun}
              data-testid="plugin-scaffold-run"
            >
              {busy ? (
                <Loader2Icon className="animate-spin" aria-hidden="true" />
              ) : (
                <PlayIcon aria-hidden="true" />
              )}
              {t("run")}
            </Button>
          </div>
        )}

        {launched && (
          <div
            className="flex flex-wrap items-center gap-2 border-t pt-3"
            role="status"
            data-testid="plugin-scaffold-launched"
          >
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {t("launched", { id: launched.id })}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void openProject()}
              disabled={opening}
              data-testid="plugin-scaffold-open-project"
            >
              {opening ? (
                <Loader2Icon className="animate-spin" aria-hidden="true" />
              ) : (
                <FolderOpenIcon aria-hidden="true" />
              )}
              {t("openProject")}
            </Button>
          </div>
        )}
      </div>

      {status.supported && (
        <CogniaCliInstallDialog
          open={installOpen}
          onOpenChange={setInstallOpen}
          onInstalled={status.refresh}
        />
      )}
    </Card>
  )
}
