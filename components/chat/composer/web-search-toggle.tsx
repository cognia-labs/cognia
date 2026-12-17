"use client"

// Per-message "use web search" toggle. It lives as a row in the composer's
// `+` menu (THIS TURN group). When enabled, the composer's submit handler runs
// the user's prompt through the configured search provider before forwarding
// to the SDK, then injects the formatted results as a prefix block in the
// outgoing message.
//
// When the toggle cannot run — the web-tools kill switch, the master search
// switch, or no configured provider — the row stays a switch in name only:
// clicking it opens a small card that names the blocker and offers a button
// to the settings section that can fix it (the host menu closes behind the
// jump). The jump is a choice, not a surprise — same convention as the
// external-services row, but with the "why" said first. From the desktop
// attach menu the card is a flyout; the mobile `+` sheet drills in to it
// instead of floating it over itself (see `ComposerMenuPanel`).

/** The id the setup card goes by in a host sheet. */
export const WEB_SEARCH_SETUP_MENU_PANEL_ID = "web-search-setup"

import { useTranslations } from "next-intl"
import { GlobeIcon } from "lucide-react"
import { useChatStore, useComposerWebSearchOn } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import type { ChatSession } from "@cognia/agent-config-types"
import { SEARCH_PROVIDERS, type SearchProviderType } from "@cognia/web-search/types"
import { externalAgentNativeWebSearch, resolveTurnWebAccess } from "@/lib/chat/web-access"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { getExternalAgentManager } from "@/lib/ai/agent/external/manager"
import { buildDeclaredCapabilityProfile } from "@/lib/ai/agent/external/capability/capability-profile"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import { useOptionalCharacter } from "@/lib/data-hooks/context"
import {
  useComposerCharacterId,
  useNewChatDraftModelFields,
} from "@/stores/chat/new-chat-draft-store"
import type { SettingsTab } from "@/lib/slash-commands/builtin"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useComposerSessionId } from "./composer-session-context"
import {
  ComposerMenuPanel,
  useComposerMenuClose,
  useComposerMenuPanels,
} from "./composer-menu-context"
import { CapabilityRow } from "./capability-row"
import { useFlyoutPlacement } from "./use-flyout-placement"
import { cn } from "@/lib/utils"

interface WebSearchToggleProps {
  /** Active conversation row, used to resolve the real turn's provider and runtime route. */
  session?: ChatSession | null
  /** Disable the toggle externally (e.g. while a turn is streaming). */
  disabled?: boolean
  /**
   * Opens a settings section. Required for the unconfigured state to offer a
   * way out — without it the row has nowhere to send the user and stays
   * plainly disabled.
   */
  onOpenSettings?: (tab: SettingsTab) => void
}

export function WebSearchToggle({
  session,
  disabled: streamingDisabled,
  onOpenSettings,
}: WebSearchToggleProps = {}) {
  const t = useTranslations("webSearchToggle")
  const tComposer = useTranslations("chat.composer")

  const composerSessionId = useComposerSessionId()
  // This pane's conversation, matching the `setOn` write below.
  const on = useComposerWebSearchOn(composerSessionId)
  const setOn = useChatStore((s) => s.setWebSearchOnForNextSend)
  // The setup card's jump button goes through the host menu's close — the
  // popover/drawer stays open otherwise.
  const closeMenu = useComposerMenuClose()
  const { className: flyoutClassName, ...placement } = useFlyoutPlacement()
  const panels = useComposerMenuPanels()

  const settings = useSettingsStore((s) => s.settings)

  const activeSessionId = session?.id ?? composerSessionId ?? undefined
  const runtimeRef = useRuntimeRefForSession(activeSessionId)
  const externalAgentId = runtimeRef.kind === "external" ? runtimeRef.agentId : undefined
  // Subscribe so the routing summary updates when an external agent connects or changes capabilities.
  const externalConnection = useExternalAgentStore((s) =>
    externalAgentId ? s.connectionStatus[externalAgentId] : undefined
  )
  const externalAgent = useExternalAgentStore((s) =>
    externalAgentId ? s.agents[externalAgentId] : undefined
  )
  void externalConnection

  let externalNativeSearch = false
  if (externalAgentId) {
    try {
      const profile =
        getExternalAgentManager().getAgentCapabilityProfile(externalAgentId) ??
        (externalAgent
          ? buildDeclaredCapabilityProfile({
              protocol: externalAgent.protocol,
              userDeclared: externalAgent.declaredCapabilities,
            })
          : undefined)
      externalNativeSearch = externalAgentNativeWebSearch(profile)
    } catch {
      externalNativeSearch = false
    }
  }

  // One runtime-aware resolution, shared with the turn builder (`lib/claude/build-options.ts`).
  // `preSearch` stays governed solely by `webTools.enabled`, `searchEnabled` and
  // configured renderer providers, while `search` and `fetch` reflect the real
  // turn's native-vs-Cognia routing (including Anthropic native WebFetch).
  // With no conversation, the welcome draft's character and model (ADR-0270 §7)
  // are the ones the first send starts on.
  const character = useOptionalCharacter(useComposerCharacterId(session))
  const draftModel = useNewChatDraftModelFields()
  const providerId = resolveEffectiveBuiltInModelSelection({
    session: session ?? draftModel,
    character,
    appSettings: settings,
  }).provider
  const toolFilter = session?.toolFilter ?? character?.toolFilter ?? settings?.toolFilter
  const surfaceNarrowed = Boolean(
    character?.allowedTools?.length || (toolFilter?.mode === "allow" && toolFilter.tools?.length)
  )
  const webAccess = resolveTurnWebAccess(
    {
      providerId,
      engine: runtimeRef.kind === "builtin" ? runtimeRef.engine : undefined,
      standalone: isStandaloneChatMode(),
      externalRuntime: runtimeRef.kind !== "builtin",
      externalNativeSearch,
      externalNativeFetch: false,
      surfaceNarrowed,
    },
    settings
  )

  // Three settings states end at `preSearch === false`, each owned by a
  // different control: the web-tools capability switch (Settings → Tools),
  // the master search switch (Settings → Web search), and provider config
  // (same place). The setup card names the one that applies and links to
  // its tab.
  const webToolsOff = settings?.webTools?.enabled === false
  // `searchEnabled` defaults OFF (the resolver reads `?? false`), so anything
  // but an explicit true means the master switch is the thing to flip. When
  // the runtime already provides native WebSearch, show an informative note
  // rather than a misleading "no search provider" error.
  const searchOff = settings?.searchEnabled !== true
  const unavailable = !webAccess.preSearch
  const setupKey = webToolsOff
    ? "setupToolsOff"
    : webAccess.mode === "native" && !webAccess.searchProviderId
      ? "setupNativePreSearch"
      : searchOff
        ? "setupSwitchOff"
        : "setupNoProvider"
  // The settings tab the setup card offers — null when the row behaves as a
  // real toggle (or has nowhere to send the user).
  const setupTab: SettingsTab | null =
    unavailable && onOpenSettings !== undefined ? (webToolsOff ? "tools" : "search") : null
  const disabled = setupTab === null && (streamingDisabled || unavailable)

  // `searchProviderId` is carried as a plain string (the resolver is provider
  // agnostic); every value it can produce came out of `searchProviders`, so it
  // is a `SearchProviderType` in practice and the lookup below tolerates a miss.
  const activeProvider = (webAccess.searchProviderId ??
    settings?.defaultSearchProvider ??
    "tavily") as SearchProviderType

  const tooltip =
    setupTab !== null
      ? t(setupKey)
      : on
        ? t("tooltipOn", { provider: SEARCH_PROVIDERS[activeProvider]?.name ?? activeProvider })
        : t("tooltipOff")
  const routingSummary = t("operationRoutes", {
    search: t(`route.${webAccess.search}`),
    fetch: t(`route.${webAccess.fetch}`),
  })

  const row = (props: React.ButtonHTMLAttributes<HTMLButtonElement> = {}) => (
    <CapabilityRow
      icon={<GlobeIcon className="size-4" />}
      label={tComposer("webLabel")}
      // A row that opens the setup card is not a toggle: no checkbox role,
      // no armed dot. The chevron is the "this row opens a nested panel" cue.
      checkable={setupTab === null}
      active={setupTab === null && on}
      chevron={setupTab !== null}
      aria-label={tComposer("ariaToggleWebSearch")}
      aria-description={routingSummary}
      disabled={disabled}
      // No hover on touch — the mobile sheet reads the reason off the row.
      hint={setupTab !== null ? `${t(setupKey)} ${routingSummary}` : routingSummary}
      // In setup state the PopoverTrigger (or the sheet's drill-in) owns the click.
      onClick={setupTab === null ? () => setOn(!on, composerSessionId) : undefined}
      tooltip={
        <>
          <p>{tooltip}</p>
          <p>{routingSummary}</p>
        </>
      }
      {...props}
    />
  )
  if (setupTab === null) return row()

  const goToSettings = () => {
    closeMenu()
    onOpenSettings?.(setupTab)
  }

  if (panels) {
    return (
      <>
        {row({
          "aria-haspopup": "dialog",
          "aria-expanded": panels.activePanelId === WEB_SEARCH_SETUP_MENU_PANEL_ID,
          onClick: () => panels.openPanel(WEB_SEARCH_SETUP_MENU_PANEL_ID, tComposer("webLabel")),
        })}
        <ComposerMenuPanel id={WEB_SEARCH_SETUP_MENU_PANEL_ID}>
          <div className="px-2 py-2" data-testid="web-search-setup-panel">
            <p className="text-sm text-muted-foreground">{t(setupKey)}</p>
            <p className="mt-1 text-xs text-muted-foreground">{routingSummary}</p>
            <Button type="button" className="touch-target mt-3 w-full" onClick={goToSettings}>
              {t("goToSettings")}
            </Button>
          </div>
        </ComposerMenuPanel>
      </>
    )
  }

  return (
    <Popover>
      <PopoverTrigger asChild>{row()}</PopoverTrigger>
      <PopoverContent
        {...placement}
        className={cn("w-64 p-3", flyoutClassName)}
        data-testid="web-search-setup-flyout"
      >
        <p className="text-sm text-muted-foreground">{t(setupKey)}</p>
        <p className="mt-1 text-xs text-muted-foreground">{routingSummary}</p>
        <Button type="button" size="sm" className="mt-2 w-full" onClick={goToSettings}>
          {t("goToSettings")}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
