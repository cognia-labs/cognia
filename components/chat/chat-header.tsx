"use client"

import { WebSessionStatus } from "@/components/shell/web-status"
import { useState } from "react"
import { createPortal } from "react-dom"
import { cn } from "@/lib/utils"
import {
  useTitleBarProjection,
  useTitleBarProjectionScope,
} from "@/components/shell/title-bar-outlets"
import { useTranslations } from "next-intl"
import {
  Columns2Icon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  ScanIcon,
  Share2Icon,
  TextSearchIcon,
} from "lucide-react"
import { toast } from "sonner"
import {
  CollapsedListControls,
  useCollapsedListEdge,
} from "@/components/shell/collapsed-list-controls"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { ArtifactDockToggle } from "@/components/artifacts/artifact-dock-toggle"
import { useShellHasTitleBar } from "@/hooks/shell/use-shell-has-title-bar"
import { useAppShortcutLabel } from "@/hooks/shortcuts/use-app-shortcut-label"
import { useCharacter } from "@/lib/data-hooks/context"
import { avatarColor, avatarGlyph } from "@/lib/ui/avatar"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { SessionSummaryButton } from "@/components/context-workbench/session-summary-card/session-summary-trigger"
import { SingleExportDialog } from "@/components/data/export/single-export-dialog"
import { ConversationProvenancePill } from "@/components/chat/conversation-provenance-pill"
import { dispatchSessionToCodexApp } from "@/lib/chat/dispatch-to-codex-app"
import { getAppRegistration } from "@/lib/shortcuts/app-runtime"
import {
  PlatformConversationHeader,
  PlatformConversationIdentity,
} from "@/components/inbox/platform-conversation-context"
import { PlatformBadge } from "@/components/inbox/platform-badge"
import { isTauri } from "@/lib/tauri"
import { useChatStore } from "@/stores/chat"
import { useUIStore } from "@/stores/ui/ui-store"
import type { ChatSession } from "@cognia/agent-config-types"

/**
 * Every icon button on this row, one tone. The header sits on the title bar
 * (`title-bar-outlets.tsx`) beside the bar's own controls, which are drawn
 * `text-muted-foreground` and brighten on hover — a full-strength glyph among
 * them read as the odd one out (the sidebar and dock toggles were).
 */
const HEADER_ICON_BUTTON = "size-7 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"

interface Props {
  session: ChatSession
  onSplitView?: () => void
  onExitSplit?: () => void
}

/**
 * One title-bar row. A floating action at the pane's top-right opens a
 * lightweight summary; environment, sharing and settings live there, keeping
 * the two pane toggles as the default header's only other controls. Contextual
 * lineage and plugin controls still appear when this conversation needs them.
 *
 * The summary mounts its data readers only when opened and never expands the
 * dock until the user follows a result or chooses View details. Runtime and
 * cost controls remain on the composer's status line.
 */
export function ChatHeader({ session, onSplitView, onExitSplit }: Props) {
  const t = useTranslations("chat.header")
  const tConcurrent = useTranslations("chat.concurrent")
  const tRow = useTranslations("desktop.sessionRow")
  const character = useCharacter(session.characterId)
  const [codexDispatchingSessionId, setCodexDispatchingSessionId] = useState<string | null>(null)
  const [exportSessionId, setExportSessionId] = useState<string | null>(null)

  const codexDispatching = codexDispatchingSessionId === session.id

  const handleOpenInCodexApp = async () => {
    const targetSessionId = session.id
    setCodexDispatchingSessionId(targetSessionId)
    try {
      await dispatchSessionToCodexApp(session)
      toast.success(t("openedInCodexApp"))
    } catch {
      toast.error(t("openInCodexAppFailed"))
    } finally {
      setCodexDispatchingSessionId((current) => (current === targetSessionId ? null : current))
    }
  }

  const characterTooltip = character
    ? character.description
      ? `${character.name} · ${character.description}`
      : character.name
    : undefined

  // Inside the chat workspace this header renders into the title bar's centre
  // outlet (`title-bar-outlets.tsx`): the bar is the one 40px row above the
  // columns and the conversation title belongs on it. Anywhere else — the
  // mobile shell, a host outside the projection scope — it draws its own row.
  const outlet = useTitleBarProjection("center")
  // The `toolbar.*` plugin slots normally live in the title bar's zones. When
  // this header draws inline *inside the workspace scope* — the bar-less web
  // shell (`webTitleBarEnabled` off) — it is the column header that hosts them
  // instead. Outside the scope (inbox detail, Canvas sidechat, mobile Sheet)
  // the header is not the shell's chrome and stays plain.
  const inScope = useTitleBarProjectionScope()
  const hostsToolbarSlots = inScope && !outlet
  const hasTitleBar = useShellHasTitleBar()
  const listEdge = useCollapsedListEdge()
  const focused = useUIStore((state) => state.focusMode !== null)
  const toggleFocusMode = useUIStore((state) => state.toggleFocusMode)
  const focusShortcut = useAppShortcutLabel("shell.focusMode.toggle")
  const activeSessionId = useChatStore((state) => state.activeSessionId)
  const ownsActions = !outlet || !activeSessionId || activeSessionId === session.id
  const actionsOutlet = useTitleBarProjection("actions", { active: ownsActions })
  const sessionActionsOutlet = useTitleBarProjection("sessionActions", { active: ownsActions })
  // Lower-frequency session actions live behind one compact `⋯` trigger so the
  // title bar stays calm (`O1`). Keeping it in `sessionActions` (outside the
  // title's clipped transition snapshot) prevents controls from popping when
  // the conversation column resizes.
  const canOpenInCodex = isTauri()
  const exportOpen = ownsActions && exportSessionId === session.id
  const sessionActions = (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={HEADER_ICON_BUTTON}
            aria-label={t("sessionActions")}
            title={t("sessionActions")}
            data-testid="chat-header-session-menu"
            data-session-id={session.id}
          >
            {codexDispatching ? (
              <Spinner className="size-4" />
            ) : (
              <MoreHorizontalIcon className="size-4" />
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem
            data-testid="chat-header-action-export"
            onSelect={() => {
              // Defer past Radix DropdownMenu close so focus & pointer locks release first.
              const sid = session.id
              setTimeout(() => setExportSessionId(sid), 0)
            }}
          >
            <Share2Icon className="size-4" />
            <span>{tRow("exportShare")}</span>
          </DropdownMenuItem>

          {onSplitView ? (
            <DropdownMenuItem data-testid="chat-header-action-split" onSelect={onSplitView}>
              <Columns2Icon className="size-4" />
              <span>{tConcurrent("splitView")}</span>
            </DropdownMenuItem>
          ) : null}

          {onExitSplit ? (
            <DropdownMenuItem data-testid="chat-header-action-exit-split" onSelect={onExitSplit}>
              <Columns2Icon className="size-4" />
              <span>{tConcurrent("exitSplit")}</span>
            </DropdownMenuItem>
          ) : null}

          <DropdownMenuItem
            data-testid="chat-header-action-find"
            onSelect={() => {
              // Focus this pane and defer past menu close so DropdownMenu's
              // onCloseAutoFocus does not steal focus back from MessageSearchBar.
              const sid = session.id
              setTimeout(() => {
                const store = useChatStore.getState()
                if (store.activeSessionId !== sid) store.setActiveSession(sid)
                getAppRegistration("chat.search.toggle")?.handler(new KeyboardEvent("keydown"))
              }, 0)
            }}
          >
            <TextSearchIcon className="size-4" />
            <span>{t("findInConversation")}</span>
          </DropdownMenuItem>

          {/* A title bar has it in its layout menu, where every panel's
              visibility lives (DESIGN.md); without one this is that place. */}
          {inScope && !hasTitleBar ? (
            <DropdownMenuItem data-testid="chat-header-action-focus" onSelect={toggleFocusMode}>
              <ScanIcon className="size-4" />
              <span>{t(focused ? "exitFocus" : "enterFocus")}</span>
              {focusShortcut.label ? (
                <DropdownMenuShortcut aria-hidden>{focusShortcut.label}</DropdownMenuShortcut>
              ) : null}
            </DropdownMenuItem>
          ) : null}

          {canOpenInCodex ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="chat-header-action-codex"
                disabled={codexDispatching}
                onSelect={() => void handleOpenInCodexApp()}
              >
                <ExternalLinkIcon className="size-4" />
                <span>{t("openInCodexApp")}</span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      {exportOpen ? (
        <SingleExportDialog
          key={session.id}
          session={session}
          open={exportOpen}
          onOpenChange={(next) => {
            if (!next) setExportSessionId(null)
          }}
        />
      ) : null}
    </>
  )
  const paneActions = (
    <>
      {/* The summary opener. Projected, it lands in the title bar's actions
          slot beside the layout toggles, for the focused pane only; inline (an
          embedded chat surface) it sits on this row. Its docked sidebar or
          floating card lives on the pane's stage (`SessionSummaryStageHost`). */}
      <SessionSummaryButton key={session.id} session={session} />
    </>
  )

  const content = (
    <>
      {/* What stands in for the folded conversation list, on the list's edge:
          first here for a list on the left, last for one on the right. */}
      {listEdge === "left" ? <CollapsedListControls /> : null}

      {/* `toolbar.left` — the bar's start-zone slot. Inline it follows the
          folded list's controls, the row's own start chrome. */}
      {hostsToolbarSlots ? (
        <PluginExtensionSlot
          point="toolbar.left"
          className="flex items-center gap-1 empty:hidden"
        />
      ) : null}

      <div className="flex flex-1 items-center gap-2 truncate">
        {character && (
          <Avatar className="size-6 shrink-0" title={characterTooltip}>
            <AvatarFallback
              className="text-2xs text-white"
              style={{ backgroundColor: avatarColor(character) }}
              aria-hidden
            >
              {avatarGlyph(character)}
            </AvatarFallback>
          </Avatar>
        )}
        {/* One line, not two. The character name and description were a second
            row of permanent text that repeated what the avatar already signals
            and pushed the header to 48px; they are the title's tooltip now. */}
        <span
          className="truncate text-sm font-medium"
          title={characterTooltip ? `${session.title} — ${characterTooltip}` : session.title}
        >
          {session.title || t("untitledSession")}
        </span>
        {session.platformBinding && (
          <PlatformBadge platform={session.platformBinding.platform} fullName />
        )}
        {session.platformBinding && <PlatformConversationIdentity session={session} />}
        {/* Self-hiding consolidated provenance pill (`O1`): combines parent
            branch, child branches, imported origin, scheduled origin,
            conversation backlinks, and cited messages into one trigger. */}
        <ConversationProvenancePill key={session.id} session={session} />
      </div>

      {/* `toolbar.center` — in the bar it trails the centre outlet (this
          title); inline it keeps that same position. */}
      {hostsToolbarSlots ? (
        <PluginExtensionSlot
          point="toolbar.center"
          className="flex items-center gap-1 empty:hidden"
        />
      ) : null}

      <PluginExtensionSlot point="chat.header" className="flex items-center gap-1 empty:hidden" />

      {session.platformBinding && (
        <PlatformConversationHeader session={session} showIdentity={false} />
      )}

      {/* `toolbar.right` — in the bar it heads the right chrome, ahead of the
          end-zone items and the actions outlet (the summary controls below). */}
      {hostsToolbarSlots ? (
        <PluginExtensionSlot
          point="toolbar.right"
          className="flex items-center gap-1 empty:hidden"
        />
      ) : null}

      {ownsActions
        ? sessionActionsOutlet
          ? createPortal(sessionActions, sessionActionsOutlet)
          : sessionActions
        : null}

      {ownsActions
        ? actionsOutlet
          ? createPortal(paneActions, actionsOutlet)
          : paneActions
        : null}

      {/* Inline only: the bar's `secondarySidebarToggle` drives the same dock
          and is on every route.
          Pointer-width only — below `md` the dock is a Sheet whose opener lives
          in the mobile shell's own top bar, and this header is suppressed
          there anyway (`showHeader={false}`). */}
      {outlet ? null : (
        <ArtifactDockToggle className={cn(HEADER_ICON_BUTTON, "hidden md:inline-flex")} />
      )}

      <WebSessionStatus host="header" />

      {listEdge === "right" ? <CollapsedListControls /> : null}
    </>
  )

  if (outlet) {
    return createPortal(
      <div data-testid="chat-header" className="flex h-full min-w-0 flex-1 items-center gap-2 px-2">
        {content}
      </div>,
      outlet
    )
  }

  return (
    <header
      data-testid="chat-header"
      // `h-10` is the shared column-header height: the conversation rail's
      // header (`channel-list.tsx`) and the right-hand workbench header
      // (`context-workbench.tsx`) draw the same 40px with the same bottom rule,
      // so the three columns read as one bar rather than three stepped ones.
      // The folded list's controls keep the 8px inset the list's own first row
      // has, so its toggle stays where it was.
      className={cn(
        "flex h-[var(--chrome-h)] shrink-0 items-center gap-2 border-b bg-background/80 px-3 backdrop-blur",
        listEdge === "left" && "pl-2",
        listEdge === "right" && "pr-2"
      )}
      // Opt the bar into the shared wallpaper-aware tonality system
      // (app/globals.css §5), same tier as the conversation rail. Without it
      // the hardcoded `bg-background/80` stayed an opaque slab while the
      // message area a pixel below showed the wallpaper — the seam this header
      // is supposed to sit flush against. `bg-background/80` remains the
      // no-wallpaper fallback; the tonality rules only fire under
      // `body[data-bg-enabled="true"]` and honour prefers-reduced-transparency.
      data-tonality="translucent"
    >
      {content}
    </header>
  )
}
