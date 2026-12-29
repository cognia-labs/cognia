"use client"

// The composer's `+` — everything you can bring to a turn, behind one trigger.
//
// Three groups, because the entries answer three different questions:
//
//   ADD        what goes INTO this message (files, a folder, a screenshot, a
//              cloud document, a record from the workspace)
//   THIS TURN  how the turn RUNS (plan mode, a goal, skills, the recorder)
//   EXTEND     what else can be reached (slash commands, external services)
//
// Two of those groups end in a submenu, and the submenus DRILL DOWN inside the
// same popover rather than flying out of it. A flyout would mean a second
// Radix layer over a panel that already composes with the folder-confirm
// dialog and with plugin UI that owns its own overlays; the drill-down keeps
// one layer and one dismiss path, and it is the only shape that works
// unchanged on touch.
//
// The turn-capability rows (web search, skills, room target) are injected by
// the composer as `capabilities` and land in THIS TURN; the mobile composer
// injects the same node into `ComposerPlusMenu`, so placement stays consistent
// across platforms. Each renders itself as a CapabilityRow — the same anatomy
// as PanelItem — so they mount bare, with no wrapping strip.
//
// A Popover, not a DropdownMenu, so the panel composes with the nested dialogs
// the attach branches raise (the large-folder confirm) without fighting Radix's
// DismissableLayer stack.
//
// Files and screenshots go through the inline attachment model; a folder goes
// through the native directory dialog into `referencedPaths` (reference model —
// the agent reads on demand). Team files (ADR-0262 S6) are picked in the team
// files module's dialog, reached through its port, and staged for the Host to
// fetch into the working folder. Large folders prompt a confirm first (warn +
// confirm, never silently pull a huge tree). Off desktop there is no real
// filesystem path to reference and no screen to capture, so those branches drop
// out.

import { useDocsProvidersRevision } from "@/hooks/chat/use-docs-providers"
import { useCallback, useMemo, useState } from "react"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  AtSignIcon,
  AppWindowIcon,
  CameraIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CloudIcon,
  FilePlusIcon,
  FolderPlusIcon,
  LightbulbIcon,
  PlugIcon,
  PlusIcon,
  ScanIcon,
  ScanTextIcon,
  SlashIcon,
  SquareDashedMousePointerIcon,
  TargetIcon,
  UsersIcon,
  XIcon,
} from "lucide-react"
import { useChatStore, useComposerPermissionMode } from "@/stores/chat"
import { usePlatform } from "@/hooks/use-platform"
import { captureScreenshot } from "@/lib/ui/screenshot"
import type { WindowScope } from "@/lib/automation/client"
import { canUseBackgroundWindowChat } from "@/lib/automation/window-chat"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession } from "@/lib/db/sessions"
import { useSessionSandboxSettings } from "@/hooks/automation/use-session-sandbox-desktop"
import {
  BackgroundWindowPicker,
  useBackgroundWindowAvailable,
  useBackgroundWindowTargets,
} from "@/components/automation/background-window-picker"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Spinner } from "@/components/ui/spinner"
import { loggers } from "@cognia/logging"
import {
  pickFolder,
  summarizeFolder,
  folderReference,
  type FolderSummary,
} from "@/lib/chat/folder-context"
import { cn } from "@/lib/utils"
import { listAvailableDocsProviders } from "@/lib/docs-providers/registry"
import { listEntityMentionSources } from "@/lib/chat/mentions/entity-sources"
import { listExternalCapabilities } from "@/lib/external-services/catalog"
import { openRecorder } from "@/stores/skills/recorder-store"
import { useRecorderAvailable } from "@/hooks/skills/use-skill-recorder"
import { usePort } from "@/hooks/modules/use-port"
import { TEAM_FILE_INPUTS_MAX } from "@/lib/chat/team-file-inputs"
import {
  useComposerTeamInputs,
  useComposerTeamInputsStore,
} from "@/stores/chat/composer-team-inputs-store"
import { useRegionPickerCapabilities } from "@/hooks/chat/use-region-picker-capabilities"
import { startRegionPicker } from "@/lib/tauri/region-picker"
import { useComposerSessionId } from "./composer-session-context"
import { ComposerMenuCloseProvider } from "./composer-menu-context"

export interface ComposerAttachMenuProps {
  disabled?: boolean
  /** Opens the composer's hidden `<input type="file">`. */
  onPickFiles: () => void
  /**
   * Stage files through the composer's one intake gate — type, size, count
   * and the conversation they were captured for. A capture made here (the
   * screenshot) must not skip it.
   */
  onAcceptFiles: (files: File[]) => Promise<File[]>
  /** Turn capabilities colocated under the same `+` trigger. */
  capabilities?: React.ReactNode
  /** Capture the currently focused desktop app as image + accessibility context. */
  onSmartSnapshot?: () => void
  smartSnapshotPending?: boolean
  /**
   * Type something into the composer on the user's behalf.
   *
   * Every namespace entry below routes through this rather than owning a picker
   * of its own: `@lark:` and `@issue:` already open their panels from the
   * composer's own trigger detection, so the menu's job is to put the user in
   * front of that panel, not to reimplement it. Absent ⇒ those entries hide,
   * because an entry that cannot reach its panel is worse than no entry.
   */
  onInsert?: (text: string) => void
  /**
   * Open the external-services settings. The menu only ever COUNTS what this
   * turn can reach and sends the user where it can be changed — the
   * capabilities themselves are agent-facing tools with no per-turn action to
   * offer. Absent ⇒ the row hides.
   */
  onOpenExternalServices?: () => void
  className?: string
}

/** Which panel the popover is showing. The submenus drill down in place. */
type MenuView = "root" | "docs" | "records"

// The focused pane may belong to another session. Use the same eligibility
// policy as the tools and discard a stale live query during a pane switch.
function useWindowOwner(desktop: boolean, sessionId: string | null | undefined) {
  const available = useBackgroundWindowAvailable(desktop && !!sessionId)
  const context = useClientLiveQuery(
    async () => {
      if (!available || !sessionId) return undefined
      const session = await getSession(sessionId).catch(() => undefined)
      if (!session?.characterId) return undefined
      const character = await resolveCharacterById(session.characterId).catch(() => undefined)
      return { session, character }
    },
    [available, sessionId],
    undefined
  )
  const sandboxSettings = useSessionSandboxSettings()
  const branch = useChatStore((s) => {
    const selected = sessionId ? s.sessions[sessionId]?.activeBranchByGroup : undefined
    return selected && Object.keys(selected).length ? selected : undefined
  })
  const characterId =
    available &&
    context &&
    context.session.id === sessionId &&
    canUseBackgroundWindowChat(context.session, context.character, sandboxSettings)
      ? context.character?.id
      : undefined
  return useMemo(
    () =>
      sessionId && characterId
        ? { scope: { source: "chat", sessionId } satisfies WindowScope, branch, characterId }
        : undefined,
    [sessionId, characterId, branch]
  )
}

export function ComposerAttachMenu({
  disabled,
  onPickFiles,
  onAcceptFiles,
  capabilities,
  onSmartSnapshot,
  smartSnapshotPending = false,
  onInsert,
  onOpenExternalServices,
  className,
}: ComposerAttachMenuProps) {
  const t = useTranslations("chat.composer")
  const tEntities = useTranslations("chat.composer.popover.entityKinds")
  const tDocs = useTranslations("docsProviders")
  const tRegion = useTranslations("regionPicker")
  const isDesktop = usePlatform() === "tauri"
  // Hidden on non-desktop shells (web, mobile) and headless Linux.
  const regionPicker = useRegionPickerCapabilities(isDesktop)
  const addReferencedPath = useChatStore((s) => s.addReferencedPath)
  const setPermissionMode = useChatStore((s) => s.setPermissionMode)
  const composerSessionId = useComposerSessionId()
  const tWindow = useTranslations("automation.backgroundWindow")
  const windowOwner = useWindowOwner(isDesktop, composerSessionId)
  const [windowPicker, setWindowPicker] = useState<typeof windowOwner>()
  const windows = useBackgroundWindowTargets(windowOwner?.scope)
  const single = windows.targets.length === 1 ? windows.targets[0] : undefined
  const boundLabel = single && windows.display(single)
  // THIS composer's conversation, matching the `setPermissionMode` write below.
  // The store-level `permissionMode` is a live mirror of the ACTIVE session, so
  // in a background pane it would light the row for someone else's plan mode
  // and then toggle away from a state this conversation was never in.
  const permissionMode = useComposerPermissionMode(composerSessionId)
  const recorderAvailable = useRecorderAvailable()
  const [pending, setPending] = useState<FolderSummary | null>(null)
  const [open, setOpen] = useState(false)
  // Team files (ADR-0262 S6): absent while the team files module is off.
  const teamFiles = usePort("team-files")
  const stagedTeamFiles = useComposerTeamInputs(composerSessionId)
  const addTeamFiles = useComposerTeamInputsStore((state) => state.add)
  const [pickingTeamFiles, setPickingTeamFiles] = useState(false)
  const teamFilesFree = TEAM_FILE_INPUTS_MAX - stagedTeamFiles.length
  const [view, setView] = useState<MenuView>("root")

  // Read at render, not at module load: all three registries are populated by
  // initializers and by plugins, so a snapshot taken once would leave a menu
  // that never grows a provider the user just connected.
  // HOST-filtered, not the raw registry: both built-in providers are
  // `hosts: ["tauri"]`, so in a plain browser the raw list would offer a
  // submenu whose every entry opens a panel that can only explain that this
  // host cannot run it. Typing `@lark:` still reaches that explanation for
  // anyone who knows the syntax — the menu is for what you can do HERE.
  useDocsProvidersRevision()
  const docsProviders = listAvailableDocsProviders()
  const entitySources = listEntityMentionSources()
  const chatServices = listExternalCapabilities({ surface: "chat" })

  /** Close, and put the panel back on the root for the next open. */
  const closeMenu = useCallback(() => {
    setOpen(false)
    setView("root")
  }, [])

  const insertAndClose = useCallback(
    (text: string) => {
      closeMenu()
      onInsert?.(text)
    },
    [closeMenu, onInsert]
  )

  const attachSlotContext = useMemo(
    () => ({
      sessionId: composerSessionId ?? undefined,
      disabled: Boolean(disabled),
      closeMenu,
      ...(onInsert ? { insertText: insertAndClose } : {}),
    }),
    [closeMenu, composerSessionId, disabled, insertAndClose, onInsert]
  )

  // 32px like every other icon button on the box's action row (the voice
  // controls beside it); the send button is the one 36px control, because it
  // is the primary action. A 36px paperclip made the left end of the row read
  // as a different scale from the rest of it.
  const triggerClassName = cn(
    "touch-hit size-8 text-muted-foreground hover:bg-muted/60 hover:text-foreground dark:hover:bg-muted/60",
    className
  )

  const add = (summary: FolderSummary) =>
    addReferencedPath(folderReference(summary), composerSessionId)

  const onPickFolder = async () => {
    try {
      const dir = await pickFolder()
      if (!dir) return
      const summary = await summarizeFolder(dir)
      if (summary.needsConfirm) {
        setPending(summary)
        return
      }
      add(summary)
    } catch (err) {
      loggers.chat.error("folder pick failed", err)
    }
  }

  // `getDisplayMedia` needs a real screen, so this branch is desktop-only —
  // asking a browser user to share their screen for a chat attachment is noise.
  const onScreenshot = async () => {
    try {
      const file = await captureScreenshot()
      if (!file) return
      // The intake gate explains its own refusals (count, size, type), and
      // drops a capture whose conversation the user left meanwhile.
      await onAcceptFiles([file])
    } catch (err) {
      loggers.chat.warn("screenshot capture failed", {
        err: err instanceof Error ? err.message : String(err),
      })
      toast.error(err instanceof Error ? err.message : t("screenshot.captureFailed"))
    }
  }

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setView("root")
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                aria-label={t("attachMenu.trigger")}
                className={triggerClassName}
                data-testid="composer-attach-menu"
                disabled={disabled}
                size="icon"
                type="button"
                variant="ghost"
              >
                <PlusIcon className="size-4" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("attachMenu.trigger")}</TooltipContent>
        </Tooltip>
        <PopoverContent
          align="start"
          side="top"
          className="w-64 p-1"
          onCloseAutoFocus={(event) => {
            if (windowOwner && windowPicker === windowOwner) event.preventDefault()
          }}
        >
          {view === "docs" ? (
            <SubPanel title={t("attachMenu.cloudDocs")} onBack={() => setView("root")}>
              {docsProviders.map((provider) => (
                <PanelItem
                  key={provider.id}
                  icon={<CloudIcon className="size-4" />}
                  // Keyed by provider id so a newly registered provider needs
                  // one message, not a branch here. `lint:i18n` cannot check a
                  // template key, so `docs-providers.i18n.test.ts` pins the
                  // catalogue against the registry instead.
                  label={provider.label ?? tDocs(`name.${provider.id}` as "name.lark")}
                  onSelect={() => insertAndClose(`@${provider.mentionPrefix}`)}
                />
              ))}
            </SubPanel>
          ) : view === "records" ? (
            <SubPanel title={t("attachMenu.records")} onBack={() => setView("root")}>
              {entitySources.map((source) => (
                <PanelItem
                  key={source.entityKind}
                  icon={<AtSignIcon className="size-4" />}
                  label={tEntities(source.entityKind as "issue")}
                  onSelect={() => insertAndClose(`@${source.prefix}`)}
                />
              ))}
            </SubPanel>
          ) : (
            <>
              <PanelLabel>{t("attachMenu.attachGroup")}</PanelLabel>
              <PanelItem
                icon={<FilePlusIcon className="size-4" />}
                label={t("attachMenu.file")}
                onSelect={() => {
                  closeMenu()
                  onPickFiles()
                }}
              />
              {isDesktop && (
                <>
                  <PanelItem
                    icon={<FolderPlusIcon className="size-4" />}
                    label={t("attachMenu.folder")}
                    onSelect={() => {
                      closeMenu()
                      void onPickFolder()
                    }}
                  />
                  <PanelItem
                    icon={<CameraIcon className="size-4" />}
                    label={t("screenshot.captureTooltip")}
                    onSelect={() => {
                      closeMenu()
                      void onScreenshot()
                    }}
                  />
                  {onSmartSnapshot ? (
                    <PanelItem
                      icon={
                        smartSnapshotPending ? (
                          <Spinner className="size-4" />
                        ) : (
                          <ScanTextIcon className="size-4" />
                        )
                      }
                      label={t("smartSnapshot.captureTooltip")}
                      onSelect={() => {
                        closeMenu()
                        onSmartSnapshot()
                      }}
                      disabled={smartSnapshotPending}
                    />
                  ) : null}
                  {windowOwner && windows.next && (
                    <PanelItem
                      icon={<AppWindowIcon className="size-4" />}
                      label={windows.targets.length ? tWindow("addWindow") : tWindow("title")}
                      onSelect={() => {
                        closeMenu()
                        setWindowPicker(windowOwner)
                      }}
                    />
                  )}
                  {single && !single.expired && windows.canFrame && (
                    <PanelItem
                      icon={<ScanIcon className="size-4" />}
                      label={tWindow("frameArea")}
                      onSelect={() => {
                        closeMenu()
                        void windows.frame(single.scope)
                      }}
                    />
                  )}
                  {regionPicker?.supported ? (
                    <PanelItem
                      icon={<SquareDashedMousePointerIcon className="size-4" />}
                      label={tRegion("entry.attach")}
                      onSelect={() => {
                        closeMenu()
                        // This window steps aside while the user selects; a
                        // refusal comes back as the host's end notice, which
                        // `RegionCaptureInitializer` explains.
                        void startRegionPicker("composer").catch(() => {})
                      }}
                    />
                  ) : null}
                </>
              )}
              {teamFiles ? (
                <PanelItem
                  icon={<UsersIcon className="size-4" />}
                  label={t("attachMenu.teamFiles")}
                  disabled={teamFilesFree <= 0}
                  onSelect={() => {
                    closeMenu()
                    setPickingTeamFiles(true)
                  }}
                />
              ) : null}
              {/* Both namespaces are reached by typing, so both entries just
                  type. Hidden without a way to type, and without a registered
                  provider / source — an empty submenu teaches nothing. */}
              {onInsert && docsProviders.length > 0 ? (
                <PanelItem
                  icon={<CloudIcon className="size-4" />}
                  label={t("attachMenu.cloudDocs")}
                  onSelect={() => setView("docs")}
                  chevron
                />
              ) : null}
              {onInsert && entitySources.length > 0 ? (
                <PanelItem
                  icon={<AtSignIcon className="size-4" />}
                  label={t("attachMenu.records")}
                  onSelect={() => setView("records")}
                  chevron
                />
              ) : null}

              <PanelLabel className="mt-1 border-t border-border pt-2">
                {t("attachMenu.turnGroup")}
              </PanelLabel>
              {/* Plan mode already has a chip on the status row; this is a
                  second ENTRANCE to the same session state, not a second copy
                  of it — the chip stays the place you read it at a glance. */}
              <PanelItem
                icon={<LightbulbIcon className="size-4" />}
                label={t("attachMenu.planMode")}
                active={permissionMode === "plan"}
                onSelect={() => {
                  setPermissionMode(
                    permissionMode === "plan" ? "default" : "plan",
                    composerSessionId
                  )
                  closeMenu()
                }}
              />
              {onInsert ? (
                <PanelItem
                  icon={<TargetIcon className="size-4" />}
                  label={t("attachMenu.goal")}
                  onSelect={() => insertAndClose("/goal ")}
                />
              ) : null}
              {/* Desktop-only and plugin-gated: `useRecorderAvailable` is false
                  wherever the recorder plugin is not running, and an entry that
                  opens a sheet nothing can fill is worse than no entry. */}
              {recorderAvailable ? (
                <PanelItem
                  icon={<CircleDotIcon className="size-4" />}
                  label={t("attachMenu.recordSkill")}
                  onSelect={() => {
                    closeMenu()
                    openRecorder("toolbar")
                  }}
                />
              ) : null}
              {/* Injected capability rows that LEAVE the menu (web search's
                  unconfigured state goes to Settings) close it through this —
                  their own render site cannot reach `closeMenu`. */}
              <ComposerMenuCloseProvider value={closeMenu}>
                {capabilities}
              </ComposerMenuCloseProvider>

              <PanelLabel className="mt-1 border-t border-border pt-2">
                {t("attachMenu.extendGroup")}
              </PanelLabel>
              {onInsert ? (
                <PanelItem
                  icon={<SlashIcon className="size-4" />}
                  label={t("attachMenu.slashCommands")}
                  onSelect={() => insertAndClose("/")}
                />
              ) : null}
              {/* One row, not a submenu: a service capability is a TOOL the
                  agent may call, so there is no per-turn action to put behind a
                  chevron — a list of them would be a list of dead rows. The
                  count is the useful part (what this turn can reach), and the
                  row goes where you can change it. */}
              {onOpenExternalServices && chatServices.length > 0 ? (
                <PanelItem
                  icon={<PlugIcon className="size-4" />}
                  label={t("attachMenu.externalServices", { count: chatServices.length })}
                  onSelect={() => {
                    closeMenu()
                    onOpenExternalServices()
                  }}
                />
              ) : null}
              <PluginExtensionSlot
                point="chat.input.attach"
                limit={5}
                context={attachSlotContext}
                className="mt-1 border-t border-border/60 pt-1 empty:hidden"
              />
            </>
          )}
        </PopoverContent>
      </Popover>

      {single && boundLabel && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="max-w-36 min-w-0"
          aria-label={tWindow("disconnect", { window: boundLabel })}
          title={tWindow("disconnect", { window: boundLabel })}
          onClick={() => windows.disconnect(single.scope)}
        >
          <AppWindowIcon className="size-4 shrink-0" />
          <span className="truncate">{boundLabel}</span>
          <XIcon className="size-3 shrink-0" />
        </Button>
      )}
      {windowOwner && windows.targets.length > 1 && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="max-w-48 min-w-0"
          aria-label={tWindow("manage", { count: windows.targets.length })}
          aria-haspopup="dialog"
          title={windows.targets.map(windows.display).join("\n")}
          onClick={() => setWindowPicker(windowOwner)}
        >
          <AppWindowIcon className="size-4 shrink-0" />
          <span className="truncate font-mono text-xs">
            {windows.targets
              .map(({ scope, expired }) => {
                const window = tWindow("slot", { slot: scope.slot ?? 1 })
                return expired ? tWindow("expired", { window }) : window
              })
              .join(" ")}
          </span>
        </Button>
      )}
      {windowOwner && windowPicker === windowOwner && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) setWindowPicker(undefined)
          }}
        >
          <DialogContent className="max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{tWindow("title")}</DialogTitle>
              <DialogDescription>
                {windows.limit > 1
                  ? tWindow("multiPrompt", { limit: windows.limit })
                  : tWindow("prompt")}
              </DialogDescription>
            </DialogHeader>
            {windows.targets.length > 0 && (
              <ul aria-label={tWindow("targets")} className="min-w-0 divide-y">
                {windows.targets.map((target) => {
                  const label = windows.display(target)
                  return (
                    <li key={target.scope.slot ?? 1} className="flex items-center gap-2 py-1">
                      <span className="min-w-0 flex-1 break-all text-sm">{label}</span>
                      {windows.canFrame && !target.expired && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={tWindow("frameAreaIn", { window: label })}
                          title={tWindow("frameAreaIn", { window: label })}
                          onClick={() => void windows.frame(target.scope)}
                        >
                          <ScanIcon />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={tWindow("disconnect", { window: label })}
                        onClick={() => windows.disconnect(target.scope)}
                      >
                        <XIcon />
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
            {windows.next && (
              <>
                {windows.limit > 1 && (
                  <p className="text-sm font-medium">
                    {tWindow("bindSlot", { slot: windows.next.slot ?? 1 })}
                  </p>
                )}
                <BackgroundWindowPicker
                  scope={windows.next}
                  onBound={(_, label) => {
                    windows.add(label)
                    setWindowPicker(undefined)
                  }}
                />
              </>
            )}
          </DialogContent>
        </Dialog>
      )}

      {teamFiles ? (
        <teamFiles.PickInputsDialog
          open={pickingTeamFiles}
          onOpenChange={setPickingTeamFiles}
          limit={Math.max(0, teamFilesFree)}
          onPick={(inputs) => {
            const skipped = addTeamFiles(composerSessionId, inputs)
            if (skipped > 0) toast.error(t("teamFiles.tooMany", { max: TEAM_FILE_INPUTS_MAX }))
          }}
        />
      ) : null}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(next) => {
          if (!next) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("folder.confirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("folder.confirmBody", {
                count: pending?.fileCount ?? 0,
                name: pending?.relative ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPending(null)}>
              {t("folder.confirmCancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pending) add(pending)
                setPending(null)
              }}
            >
              {t("folder.confirmAdd")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function PanelLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p
      className={cn(
        "px-2 py-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground",
        className
      )}
    >
      {children}
    </p>
  )
}

/**
 * A drill-down panel: one back row, then the submenu's own items.
 *
 * The back row is a real button rather than a header with an icon in it, so the
 * only way out is also the largest target — the same reason the root rows are
 * full-width buttons.
 */
function SubPanel({
  title,
  onBack,
  children,
}: {
  title: string
  onBack: () => void
  children: React.ReactNode
}) {
  return (
    <>
      <button
        type="button"
        onClick={onBack}
        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
      >
        <ChevronLeftIcon className="size-4 text-muted-foreground" />
        <span className="flex-1 font-medium">{title}</span>
      </button>
      <div className="mt-1 border-t border-border pt-1">{children}</div>
    </>
  )
}

function PanelItem({
  icon,
  label,
  onSelect,
  active,
  disabled,
  chevron,
}: {
  icon: React.ReactNode
  label: string
  onSelect: () => void
  active?: boolean
  disabled?: boolean
  /** Renders the "opens a submenu" affordance. */
  chevron?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      className={cn(
        "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50",
        active && "text-foreground"
      )}
    >
      <span className="text-muted-foreground">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {active && <span aria-hidden className="size-1.5 rounded-full bg-primary" />}
      {chevron && <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />}
    </button>
  )
}
