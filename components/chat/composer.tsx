"use client"

/**
 * Primary chat message composer component supporting text input, file and media
 * attachments, slash commands, context mentions, turn routing, and keyboard
 * avoidance across desktop and mobile viewports.
 */
import {
  PromptInputProvider,
  usePromptInputAttachments,
  usePromptInputController,
} from "@/components/ai-elements/prompt-input"
import type { ChatStatus as PromptStatus, UIMessage } from "ai"
import { chatDockColumnClass } from "./chat-column"
import {
  type CSSProperties,
  forwardRef,
  KeyboardEvent as ReactKeyboardEvent,
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import {
  composerReadSlice,
  selectComposerCitedRefs,
  selectVisibleMessages,
  useChatStore,
  useComposerPermissionMode,
  type ChatStatus as StoreChatStatus,
  type PermissionMode,
} from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import type { ContextRef } from "@/lib/chat/mentions/types"
import { externalPanelLink } from "@/lib/chat/engine-session"
import { welcomeNoticeSendHint, type WelcomeNotice } from "@/lib/chat/welcome-notice"
import type { SendContent, ChatSession } from "@cognia/agent-config-types"
import {
  type AttachmentManifestEntry,
  type ExtractedAttachment,
  type SubmittedFile,
} from "@/lib/chat/attachments/dispatch"
import type { NativeVideoVerdict } from "@/lib/chat/attachments/video/delivery-gate"
import { StagedAttachmentsProvider, useStagedAttachments } from "./composer/staged-attachment-store"
import { useBrowserDownloadAttachIntake } from "@/hooks/browser/use-browser-download-attach-intake"
import { attachmentToFiles } from "@/components/mobile/chat/composer-attachment"
import { useAttachmentIntake } from "./composer/hooks/use-attachment-intake"
import { useComposerVideoRoute } from "./composer/hooks/use-composer-video-route"
import {
  useComposerImageInput,
  type ComposerImageInput,
} from "./composer/hooks/use-composer-image-input"
import { ComposerBox, composerCardRadiusPx, composerNoticeVars } from "./composer/composer-box"
import {
  resolveComposerSkin,
  toolbarSitsInBox,
  type ComposerSkinId,
  type ResolvedComposerSkin,
} from "@/lib/chat/composer-skin"
import { DEFAULT_SEASONAL_EFFECTS } from "@cognia/plugin-contract/types/appearance/index"
import { resolveStylePack } from "@cognia/plugin-contract/types/appearance/style-pack"
import {
  ComposerCornerFrost,
  ComposerDecorationLayer,
  useComposerDecorationGlow,
} from "@/components/appearance/composer-decoration-layer"
import {
  getLatestRunModelId,
  getLatestWindowUsage,
  resolveContextWindowUsage,
} from "@/lib/usage/context-usage"
import { useSessionContextSnapshot } from "@/stores/chat/session-context-store"
import { getDocumentAcceptExtensions } from "@cognia/document/support-matrix"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { usePlatform } from "@/hooks/use-platform"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { useSoftKeyboardDevice } from "@/hooks/ui/use-keyboard-insets"
import { useComposerKeyboardAvoidance } from "./composer/use-composer-keyboard-avoidance"
import { useCoarsePointer } from "@/hooks/ui/use-pointer"
import { TooltipProvider } from "@/components/ui/tooltip"
import { type ComposerWorkflowMention } from "./composer-trigger"
import {
  createAttachmentCitations,
  type AttachmentCitations,
} from "@/lib/chat/mentions/attachment-citations"
import { ComposerPopover, type ComposerPopoverHandle } from "./composer-popover"
import { usePluginSlashCommandExecution } from "@/hooks/chat/use-plugin-slash-commands"
import { useEffectiveCwd } from "@/hooks/chat/use-effective-cwd"
import { parseLeadingRoute } from "@/lib/chat/turn-route/parse"
import { type TurnRoute } from "@/lib/chat/turn-route/types"
import { ContextChipBar } from "./composer/context-chip-bar"
import { CommandHintBar } from "./composer/command-hint-bar"
import { ScheduleSuggestion } from "./composer/schedule-suggestion"
import { ComposerCheatsheet } from "./composer/composer-cheatsheet"
import { canEnqueueInboxWrite } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { listPendingForConversation as listPendingDrafts } from "@/lib/db/connector-drafts"
import {
  type SettingsTab,
  type SlashCommand,
  type SlashStagedFiles,
} from "@/lib/slash-commands/builtin"
import {
  DIAGNOSTICS_PART_TYPE,
  type SystemMessageBlock,
  type SlashCommandResultBlock,
} from "@/lib/slash-commands/system-blocks"
import { type ChatTemplateRun } from "@/lib/chat/template/run"
import { TemplateParamPopover } from "./composer/template-param-popover"
import { SaveAsTemplateDialog } from "./composer/save-as-template-dialog"
import { TemplateLaunchDiffBar } from "./template-launch-diff-bar"
import { type CommandError } from "@/lib/slash-commands/run-segments"
import { type ComposerMemoryTarget } from "@/lib/chat/memory-target"
import { useComposerCommandStore } from "@/stores/chat/composer-command-store"
import { useComposerGhostText } from "@/hooks/chat/use-composer-ghost-text"
import { FollowUpSuggestions } from "./follow-up-suggestions"
import {
  followUpChoiceOf,
  followUpDefaultOf,
  liveSteerBlockOf,
  type FollowUpIntent,
} from "@/lib/chat/follow-up-intent"
import { isChatTurnQueued } from "@/lib/execution/chat-lease"
import { PROVIDER_SETTINGS_PARAM } from "@/lib/settings/deep-link"
import { hostStateActionOfferedHere } from "@/lib/sync/host-state-offered-actions"
import { fusionChatTurnActive } from "@/hooks/chat/router-fusion-chat-turn"
import type { InlineCommandInfo } from "@/lib/chat/completion/inline/types"
import { useLatestTextInput } from "./composer/hooks/use-latest-text-input"
import { useInputHistory } from "./composer/hooks/use-input-history"
import { CommandParamForm } from "./composer/command-param-form"
import { useShellContext } from "@/hooks/chat/use-shell-intelligence"
import { useShellJobCopy } from "./shell-job/use-shell-job-copy"
// `rememberFact` is imported lazily at its call site, not here: it pulls in the
// Dexie session schema and the redaction package, which every composer test
// otherwise has to mock just to render the box.
import { useUpdateSession } from "@/lib/data-hooks/context"
import { type DraftAttachmentMeta } from "@/lib/db/chat-drafts"
import {
  useExternalSessionLinkForSession,
  useRuntimeRefForSession,
} from "@/stores/agent/agent-runtime-store"
import { ExternalAgentExtensionUi } from "@/components/agent/external/extension-ui"
import { useSidechatShortcut } from "@/hooks/chat/use-sidechat-shortcut"
import { DraftRestoredAttachments } from "./composer/draft-restored-attachments"
import { OcrResultBubble } from "./composer/ocr-result-bubble"
import { BottomToolbar, type ComposerMoreItem } from "./composer/bottom-toolbar"
import { Collapse } from "./composer/collapse"
import { SkillChipRow } from "./composer/skill-chip-row"
import { HelperHints } from "./composer/helper-hints"
import {
  PluginExtensionSlot,
  usePluginSlotHasExtensions,
} from "@/components/plugins/plugin-extension-slot"
import { EnhanceButton } from "./composer/enhance-button"
import { ComposerSessionProvider } from "./composer/composer-session-context"
import { ComposerAppendBridge } from "./composer/composer-append-bridge"
import { ComposerCapabilityMenu } from "./composer/composer-capability-menu"
import { ComposerStatusBands } from "./composer/composer-status-bands"
import { ComposerPasteReminder, ComposerPastedChips } from "./composer/composer-pasted-chips"
import { WorkSubmissionNotice } from "./work-submission-notice"
import {
  inspectConversationFocus,
  useCanInspectConversationFocus,
} from "@/lib/chat/conversation-focus"
import { useUIStore } from "@/stores/ui/ui-store"
import {
  VoiceTranscriptionBridge,
  WelcomeVoiceTranscription,
} from "./composer/voice-transcription-bridge"
import { DraftReviewDialog } from "./composer/draft-review-dialog"
import {
  OversizeAttachmentDialog,
  type OversizeConfirmRequest,
} from "./composer/oversize-attachment-dialog"
import { PlatformComposerHeader } from "./composer/platform-composer-header"
import { PluginCommandProgress } from "./composer/plugin-command-progress"

interface Props {
  session?: ChatSession | null
  /**
   * Status of the pane that owns this composer. Multi-pane chat passes this
   * explicitly so a background stream does not inherit the focused pane's
   * Send/Stop state.
   */
  status?: StoreChatStatus
  onStartNewSession: () => void | Promise<void>
  onOpenSettings: (tab: SettingsTab, params?: Readonly<Record<string, string>>) => void
  /**
   * Dispatch the turn. `manifest` describes the leading attachment blocks so the
   * transcript can render file cards instead of raw extracted text.
   * Return `false` only when refused before the input reaches the transcript.
   * `true` (including a retained failed row) and legacy `void` clear the draft.
   */
  onSend: (
    content: SendContent,
    manifest?: readonly AttachmentManifestEntry[],
    /**
     * What this turn was written from, when it came from a template with
     * parameters. Recorded on the user message row so the turn can be re-run
     * with different values — the sent text has the values substituted in and
     * no longer says which words were parameters. Optional, so the hosts that
     * do not record it simply ignore the argument.
     */
    templateRun?: ChatTemplateRun | null,
    turnMetadata?: ComposerTurnMetadata
  ) => boolean | void | Promise<boolean | void>
  onStop: () => void | Promise<void>
  /**
   * Stop the running turn and send what is queued now, this message included
   * (the run panel's "Interrupt & send"). Offered in the send menu while a turn
   * runs; omit where the host has no such control.
   */
  onStopAndSend?: () => void | Promise<void>
  /**
   * Silently continue a parked `recovery_required` chat turn (`runResumeInterrupted`).
   * Unified onto the composer's `▷` resume control so recovery and ordinary
   * continuation never surface duplicate Resume buttons.
   */
  onResumeInterrupted?: () => Promise<void> | void
  disabled?: boolean
  /**
   * The welcome's notice (ADR-0270 amendment A1), on the home's composer and
   * an empty conversation's. One that `blocksSend` keeps the box writable but
   * refuses to send, with the notice's reason on the send button; one with
   * `model` replaces the model chip. `disabled` locks the box itself.
   */
  welcomeNotice?: WelcomeNotice | null
  /**
   * Optional missing-model notice surfaced even when `welcomeNotice` is null
   * (e.g., an active conversation with history when all credentials were
   * removed) so `BottomToolbar` renders `ModelUnavailableChip`.
   */
  modelNotice?: WelcomeNotice | null
  /**
   * Override the default placeholder. Useful for the team workspace which
   * needs a different hint text.
   */
  placeholder?: string
  /**
   * Placeholder while `disabled`, when the host knows WHY sends are off. The
   * generic "pick a conversation" copy was wrong over a live transcript whose
   * Host had merely gone offline.
   */
  disabledPlaceholder?: string
  /**
   * Workflow-editor copilot integration. When set, `@` (and `@node:` /
   * `@edge:`) open a picker over the workflow's graph elements; picking one
   * stages a reference chip. Its presence also flips `@` mode to `"workflow"`.
   * Undefined for every non-workflow composer.
   */
  workflowMention?: ComposerWorkflowMention
  /**
   * Whether a leading `@claude` / `@codex` / `@<Squad member>` may address a
   * runtime (`lib/chat/turn-route/`). Defaults to on; the session decides the
   * rest. Only the new-chat composer needs this: it has no session to read,
   * and when its first turn lands in a team room — which routes `@Name`
   * through its own router — the route would otherwise be offered and then
   * silently dropped by the room's send.
   */
  routing?: boolean
  /**
   * Leave the engine (runtime) control off the toolbar. The welcome of a group
   * chat passes it (ADR-0270 §5): a group chat routes each turn by member, so
   * an engine picked there would be offered and then ignored.
   */
  engineHidden?: boolean
  /**
   * Where this composer sits. `"docked"` (default) is the bar pinned under a
   * message list. `"hero"` is the centred box on the welcome screen, which has
   * no list above it to fade from — see the class branch in the wrapper.
   */
  placement?: "docked" | "hero"
  /**
   * Per-surface default skin, used only when the user has NOT picked one
   * (`composerBehavior.skin` still wins, then this, then the style pack's).
   * The welcome hero passes `"dense"`: a first-run page should show the
   * tighter, mono box rather than whatever the pack default happens to be.
   */
  defaultSkin?: ComposerSkinId
  /**
   * Rotating example prompts shown inside the empty box (the welcome hero's
   * hint carousel). Painted as an overlay, never as a real placeholder — so
   * the caret, focus and the chip/ghost layers are untouched, and the first
   * keystroke hides it instantly. Omit for the static placeholder.
   */
  placeholderHints?: readonly string[]
  /**
   * Set on the welcome composer, which has no conversation yet (ADR-0270 §6):
   * the toolbar keeps the engine, model, effort and permission on its row and
   * puts everything else into More, followed by these host rows (the
   * character, IM notify) and this composer's voice controls.
   */
  welcomeMore?: readonly ComposerMoreItem[]
  /**
   * The live run strip (`RunStatusBar`), docked onto the top edge of the input
   * card. Passed in by the host rather than mounted above the composer: only
   * here can it sit flush against the box, inset by the skin's corner radius,
   * instead of floating above the dock's scrim padding as a separate band.
   */
  runStatus?: ReactNode
  /**
   * Active session decision deck (`SessionDecisionDock`) fused onto the top of
   * the input card so approvals and `ask_user` prompts stay anchored above the
   * composer without dimming or blocking the transcript, PiP windows, or split
   * panes. Omit when the session has no pending decision to keep the normal layout.
   */
  decisionDeck?: ReactNode
}

import type { ComposerTurnMetadata } from "@/lib/chat/turn-metadata"
import { useComposerOcr } from "./composer/hooks/use-composer-ocr"
import { useComposerMentionSources } from "./composer/hooks/use-composer-mention-sources"
import { useComposerCustomCommands } from "./composer/hooks/use-composer-custom-commands"
import { useComposerSlashCommands } from "./composer/hooks/use-composer-slash-commands"
import { useComposerTemplates } from "./composer/hooks/use-composer-templates"
import { useComposerShellMode } from "./composer/hooks/use-composer-shell-mode"
import { useComposerSegments } from "./composer/hooks/use-composer-segments"
import { useComposerTrigger } from "./composer/hooks/use-composer-trigger"
import { useComposerPopoverActions } from "./composer/hooks/use-composer-popover-actions"
import { runComposerSubmit, type ComposerSubmitRequest } from "./composer/composer-submit"
import { type ComposerSubmission } from "./composer/composer-submission"
import { handleComposerKeyDown } from "./composer/composer-keydown"
import { useComposerDraftLifecycle } from "./composer/hooks/use-composer-draft-lifecycle"
import {
  runComposerSlashCommand,
  runComposerShellSubmit,
  runComposerMemorySubmit,
  runComposerTurn,
  type ComposerCommandAccess,
} from "./composer/composer-turn-handlers"
import { useComposerSuggestions } from "./composer/hooks/use-composer-suggestions"
import { useComposerPillEditing } from "./composer/hooks/use-composer-pill-editing"
import { useComposerCameraRecovery } from "./composer/hooks/use-composer-camera-recovery"
import { useComposerPermissionModeSync } from "./composer/hooks/use-composer-permission-mode-sync"
import {
  COMPOSER_MAX_HEIGHT_REM,
  useComposerTextarea,
} from "./composer/hooks/use-composer-textarea"
import { useComposerSkillChips } from "./composer/hooks/use-composer-skill-chips"
import { useComposerGhostFeed } from "./composer/hooks/use-composer-ghost-feed"
import { useComposerSendButton } from "./composer/hooks/use-composer-send-button"
import { useUnifiedComposerResume } from "./composer/hooks/use-unified-composer-resume"
import { randomIdPart } from "@/lib/db/row-id"

/**
 * Imperative handle exposed by `<Composer>`. The desktop shell uses it to
 * inject `@CharacterName` mentions at the caret when the user clicks a
 * row in the team member list.
 */
export interface ComposerHandle {
  insertMention: (name: string) => void
  /** Move keyboard focus to the textarea. The chat pane calls this after the
   *  empty→chat layout swap remounts the composer so focus isn't dropped. */
  focus: () => void
  /**
   * Put a picked starter into the box, caret at its end, without sending
   * (ADR-0270 §6). Words the user typed stay, with the starter on a new line
   * after them; a starter picked right after another replaces that one.
   */
  fill: (text: string) => void
  /**
   * Open this composer's model picker, as a click on its chip would (the
   * welcome's quota notice offers it, ADR-0270 amendment A1). False when the
   * row has no enabled model chip to open (a Squad-bound conversation, a
   * running turn).
   */
  openModelPicker: () => boolean
}

// --- Helpers ---------------------------------------------------------------

function supportsQQOriginalFiles(session?: ChatSession | null): boolean {
  const binding = session?.platformBinding
  return (
    binding?.platform === "qq-official" &&
    (binding.conversationRef.scene === "group" || binding.conversationRef.scene === "c2c")
  )
}

// Accept images plus every text/binary document type lib/document can extract
// (pdf, docx, xlsx, pptx, csv, md, code, …). A folder picked from the attach
// menu takes the @-mention reference path instead (absolute path, read on
// demand); only a *dropped* folder is flattened into this attachment input,
// since a drop carries no absolute path.
const ATTACHMENT_ACCEPT = ["image/*", ...getDocumentAcceptExtensions("chat")].join(",")
// Plus videos, which are sampled into frames at staging time. Not offered in a
// model conversation only. Native QQ group/C2C uses original-file intake instead.
const MOTION_ATTACHMENT_ACCEPT = [
  ATTACHMENT_ACCEPT,
  "video/*",
  "audio/*",
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".opus",
  ".flac",
  ".aac",
].join(",")

/** The turn handlers read the live settings through this, not the store. */
const readAppSettings = () => useSettingsStore.getState().settings

// --- Inner box with full state wiring --------------------------------------

/** What `ComposerInner` receives from the `Composer` wrapper (its hooks read these fields). */
export interface ComposerInnerProps {
  externalSessionLink?: { agentId: string; sessionId: string }
  session?: ChatSession | null
  status: PromptStatus
  disabled?: boolean
  /** See the outer `Props.welcomeNotice`. */
  welcomeNotice?: WelcomeNotice | null
  /** The voice controls live in the toolbar's More menu (the welcome). */
  voiceInMore?: boolean
  sharedTextareaRef?: React.RefObject<HTMLTextAreaElement | null>
  /**
   * Submit a turn. Resolves `true` when the turn was handled (the input should
   * be cleared) and `false` when the user cancelled (e.g. declined the oversize
   * confirmation) so the composer keeps the draft + attachments intact.
   *
   * `precomputed` carries the staging-time extraction results (see
   * `staged-attachment-store`). It is threaded through the callback rather than
   * read from a hook because `handleSubmit` lives OUTSIDE `PromptInputProvider`
   * and so cannot reach the store.
   */
  onSubmit: (
    text: string,
    files: SubmittedFile[],
    precomputed?: ReadonlyMap<string, ExtractedAttachment>,
    templateRun?: ChatTemplateRun | null,
    submission?: ComposerSubmission,
    /**
     * The runtime the text's leading `@handle` addresses, read against the
     * targets this composer's `@` panel offered — so a handle the panel
     * disambiguated (`squad-member`) routes exactly as it was picked.
     */
    route?: TurnRoute | null
  ) => boolean | Promise<boolean>
  /**
   * Binds a picked document's citation to the attachment it staged. Owned by
   * the outer `Composer` for the same reason `precomputed` is threaded through
   * `onSubmit`: `handleSubmit` reads it, and cannot reach the provider whose
   * attachment list binds it.
   */
  attachmentCitations: AttachmentCitations
  canResume?: boolean
  onResume?: () => void | Promise<void>
  onStop: () => void | Promise<void>
  /** See the outer `onStopAndSend`. */
  onStopAndSend?: () => void | Promise<void>
  commandRunning?: boolean
  /**
   * Run an action command. `staged` is the composer's attachments at send time;
   * a command that uses one (`/video`'s start frame) consumes it, and the turn
   * sent after the batch leaves consumed files out.
   */
  onCommand: (
    cmd: SlashCommand,
    args: string,
    staged?: SlashStagedFiles,
    composer?: ComposerCommandAccess
  ) => Promise<boolean>
  onSubmitMemory: (target: ComposerMemoryTarget, text: string) => Promise<boolean>
  /**
   * Run a `!shell` line. Lives here (rather than being inferred from the
   * outgoing text in the outer `handleSubmit`) so the `!` mode is decided from
   * the ORIGINAL input: `/clear\n!ls` must not run a shell command just because
   * stripping the command left `!ls` as the outgoing prose.
   */
  onSubmitShell: (command: string) => Promise<boolean>
  /** Open the shortcut cheatsheet (bound to `?` on an empty input). */
  onOpenCheatsheet: () => void
  /** Open a settings tab — the enhance wand's "no model" toast uses it. */
  onOpenSettings: (tab: SettingsTab, params?: Readonly<Record<string, string>>) => void
  /**
   * Drafted replies waiting in this platform conversation. With an empty box
   * the send button offers to review them (`send-button-mode.ts`).
   */
  pendingDraftCount?: number
  /** Open the draft review dialog the outer composer owns. */
  onReviewDrafts?: () => void
  handleRef?: Ref<ComposerHandle>
  placeholder?: string
  /** See the outer `Props.disabledPlaceholder`. */
  disabledPlaceholder?: string
  workflowMention?: ComposerWorkflowMention
  /** See the outer `Props.routing`. */
  routing?: boolean
  /** Rotating hints for the empty box — see `ComposerBoxProps`. */
  placeholderHints?: readonly string[]
  /** Compact mode embeds the model and agent controls into the input surface. */
  compactLayout?: boolean
  /** Resolved by the outer `Composer` so one read feeds the whole tree. */
  skin: ResolvedComposerSkin
  toolbar?: ReactNode
  /** See the outer `Props.runStatus`. */
  runStatus?: ReactNode
  /** Fused upper-deck work submission / recovery notice for this session. */
  workNotice?: ReactNode
  /** True while a durable work submission is parked in `recoveryRequired`. */
  hasWorkRecovery?: boolean
  /** True while the inline side-effect safety confirmation is active. */
  workRecoveryConfirming?: boolean
  /** Dismisses the inline side-effect confirmation (bound to Escape). */
  onCancelWorkRecoveryConfirm?: () => void
  /** See the outer `Props.decisionDeck`. */
  decisionDeck?: ReactNode
  /**
   * Whether this conversation could take an original video file. Resolved by
   * the outer `Composer`, whose `handleSubmit` reads the same verdict.
   */
  videoRoute: NativeVideoVerdict
  /** Whether staged images reach the model (`useComposerImageInput`). */
  imageInput: ComposerImageInput
}

function ComposerInner(props: ComposerInnerProps) {
  const t = useTranslations("chat.composer")
  const tAttach = useTranslations("chat.composer.attachments")
  const tCommands = useTranslations("chat.composer.commands")
  const tMemory = useTranslations("chat.composer.memory")
  const tTemplateParams = useTranslations("chat.composer.templateParams")
  const tSendRecovery = useTranslations("chat.composer.sendRecovery")
  const tSkill = useTranslations("chat.composer.skills")
  const platform = usePlatform()
  const isDesktop = platform === "tauri"
  // Three different questions, kept apart (see `hooks/ui/use-compact-layout.ts`):
  //
  //  - `nativeMobile`: the Capacitor shell — native camera / album pickers,
  //    haptics, the native keyboard plugin.
  //  - `isMobile`: the PHONE-SHAPED layout — textarea on top, one action row
  //    underneath, touch-sized controls — regardless of container width. A
  //    375px browser renders the same `AppShellMobile` the native shell does,
  //    and used to get the desktop composer inside it.
  //  - `softKeyboard`: a keyboard that covers the reply after a send. True in
  //    the native shell and in a narrow touch browser; a narrow DESKTOP window
  //    keeps its hardware keyboard, and blurring the box there would only cost
  //    the user a click before the follow-up.
  const nativeMobile = platform === "mobile"
  const compactShell = useCompactLayout()
  const coarsePointer = useCoarsePointer()
  const isMobile = nativeMobile || compactShell
  const softKeyboard = nativeMobile || (compactShell && coarsePointer)
  /** Keyboard hints (`Tab`, `Esc`, the manual-completion key) need a keyboard. */
  const touchInput = nativeMobile || coarsePointer
  const inboxReadiness = useInboxWriteReadiness()
  // Every reason the box may be written in but not sent from: a platform
  // conversation this shell cannot deliver to, or a welcome notice that holds
  // the send (a missing model).
  const outboundBlocked =
    !!props.welcomeNotice?.blocksSend ||
    (!!props.session?.platformBinding &&
      (inboxReadiness.route === "unavailable" ||
        !canEnqueueInboxWrite(inboxReadiness.availability)))
  // Non-LLM composer behavior toggles (AppSettings.composerBehavior). Each
  // defaults ON via `!== false` so an absent block preserves prior behavior.
  const composerBehavior = useSettingsStore((s) => s.settings?.composerBehavior)
  // Opt-out (`!== false`), like every other composer-assistance switch.
  const enhanceEnabled = useSettingsStore(
    (s) => s.settings?.composerAssistance?.enhance?.enabled !== false
  )
  const compactLayout = props.compactLayout === true
  const sendOnEnter = composerBehavior?.sendOnEnter !== false
  const clearAfterSendEnabled = composerBehavior?.clearAfterSend !== false
  const inputHistoryRecall = composerBehavior?.inputHistoryRecall !== false
  const persistDrafts = composerBehavior?.persistDrafts !== false
  const followUpDefault = followUpDefaultOf(composerBehavior)
  const controller = usePromptInputController()
  // The draft, two ways. `textValue` is the text THIS render is drawing —
  // memos over the draft and the JSX read it, and it is what re-renders them.
  // `textInput` is a stable handle whose `value` is always the latest text:
  // callbacks and effects go through it, so a keystroke no longer rebuilds
  // `submit`, `onKeyDown`, the popover pick, the imperative handle and the
  // attachment intake, or re-runs the draft hydration and the template re-run
  // subscription. See `useLatestTextInput`.
  const textValue = controller.textInput.value
  const textInput = useLatestTextInput(controller.textInput)
  const attachments = usePromptInputAttachments()
  // Extraction results / chip order / OCR opt-in for the staged attachments.
  const staged = useStagedAttachments()
  const { attachmentCitations } = props
  // Binds each newly staged file to the citation announced for it, and notices
  // removed chips. Declared ahead of the draft-persist effect on purpose:
  // effects run in declaration order, so a save in the same commit as a new
  // chip already sees its citation.
  useEffect(() => {
    attachmentCitations.observe(attachments.files)
  }, [attachmentCitations, attachments.files])
  const {
    setOcrBubbleOpen,
    openOcrBubble,
    ocrBubbleOpen,
    ocrBubbleResult,
    ocrBubbleImageSrc,
    handleExtractImageText,
    handleRunOcrForPanel,
    ocr,
    handleExtractOcrToInput,
  } = useComposerOcr({ textInput, attachments, staged })
  // Memoized so the `+` menus that receive it (a prop of the box) are handed
  // the same element between keystrokes.
  const capabilityMenu = useMemo(
    () =>
      props.session?.kind === "workflow-editor" ? null : (
        <ComposerCapabilityMenu
          session={props.session}
          status={props.status}
          disabled={props.disabled}
          onOpenSettings={props.onOpenSettings}
        />
      ),
    [props.session, props.status, props.disabled, props.onOpenSettings]
  )
  const ownTextareaRef = useRef<HTMLTextAreaElement>(null)
  const textareaRef = props.sharedTextareaRef ?? ownTextareaRef

  // Send protection: the chat store only flips to "streaming" once the dispatch
  // pipeline reaches `setSessionStatus`, leaving a window after the click where
  // the button would still read as "send". The in-flight flags are set
  // synchronously the instant a message is dispatched so the button shows the
  // running state immediately and a second submit (a fast Enter / double-click)
  // is rejected. The refs are the synchronous re-entrancy guard; the state
  // drives the render.
  //
  // Two lanes, because `onSubmit` does not settle at the same point for every
  // runtime: an external agent's send awaits the WHOLE run. A single flag held
  // the button on a spinner for the entire turn (no Stop) and rejected every
  // follow-up typed meanwhile. So a fresh turn's dispatch only guards until
  // the turn is live; a follow-up (a submit made while the turn streams, which
  // the controller routes into the steer lane) is tracked on its own.
  const [turnInFlight, setTurnInFlight] = useState(false)
  const [followUpInFlight, setFollowUpInFlight] = useState(false)
  const turnInFlightRef = useRef(false)
  const followUpInFlightRef = useRef(false)
  const chipOverlayRef = useRef<HTMLDivElement>(null)
  const shellDiagnosticOverlayRef = useRef<HTMLDivElement>(null)
  const ghostOverlayRef = useRef<HTMLDivElement>(null)
  // The hint the carousel is currently showing — kept in a ref so Tab-accept
  // in onKeyDown reads it without re-subscribing the keydown handler.
  const activeHintRef = useRef("")
  const noteActiveHint = useCallback((hint: string) => {
    activeHintRef.current = hint
  }, [])
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const popoverRef = useRef<ComposerPopoverHandle | null>(null)

  const [caret, setCaret] = useState(0)
  const [popoverDismissed, setPopoverDismissed] = useState<{
    tokenStart: number
    kind: string
  } | null>(null)
  // When a picked command declares `params`, we open a guided form instead of
  // inserting raw text. The captured token range tells us where to splice the
  // built `/command <args>` chip back in.
  const [paramForm, setParamForm] = useState<{
    command: SlashCommand
    tokenStart: number
    tokenEnd: number
  } | null>(null)
  const [isComposing, setIsComposing] = useState(false)
  const [draftHydratedFor, setDraftHydratedFor] = useState<string | null>(null)
  const predictionAcceptance = useSettingsStore(
    (s) => s.settings?.composerAssistance?.suggestions?.acceptance ?? "draft"
  )
  // Restored draft attachments whose binary did NOT survive (evicted by the
  // draft quota, or saved before binaries were persisted at all). Declared here
  // so `handleSend`'s clear path can reset it. Everything else is re-staged as
  // a real attachment; these are the leftovers that surface as "re-attach"
  // reminder chips above the input.
  const [restoredAttachments, setRestoredAttachments] = useState<DraftAttachmentMeta[]>([])
  // Every path that gets bytes (or a folded text paste) INTO the composer —
  // paperclip, mobile "+", paste, drop, smart snapshot, remote doc pick. They
  // share one size/count/type gate; see `use-attachment-intake`.
  const {
    fileInputRef,
    attachmentPrepareCountRef,
    trackPreparation,
    setPastedBlocks,
    onPlusAttach,
    onPaste,
    onFilePick,
    openFileDialog,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
    isDragging,
    pastedBlocks,
    removePastedBlock,
    isPreparingAttachments,
    preparingImageCount,
    captureSmartSnapshot,
    smartSnapshotPending,
    stageRemoteDoc,
    acceptFiles,
  } = useAttachmentIntake({
    destinationKey: props.session?.id,
    attachments,
    attachmentCitations,
    textInput: textInput,
    textareaRef,
    setCaret,
    isDesktop,
    t,
    tAttach,
    acceptMotion: !props.session?.platformBinding,
    originalFiles: supportsQQOriginalFiles(props.session),
  })
  // Per-command failures from the last multi-command submit. Surfaced as
  // failed-state pills on the command queue bar; cleared when the user edits.
  const [commandErrors, setCommandErrors] = useState<CommandError[]>([])

  const setPermissionMode = useChatStore((s) => s.setPermissionMode)
  // Read the pane's OWN conversation, matching every write below. Reading
  // `s.permissionMode` here read the FOCUSED conversation, so in split view the
  // unfocused composer showed the other pane's mode and Shift+Tab cycled from
  // it — and the mode reaches the model through `resolveSendOptions`.
  const permissionMode = useComposerPermissionMode(props.session?.id ?? null)
  const addReferencedPath = useChatStore((s) => s.addReferencedPath)
  const updateSession = useUpdateSession()
  // Effective cwd (session override → workspace root → character → default) —
  // NOT the raw session.workingDir, so `@` file refs, custom slash commands
  // and the footer chip agree with what a send actually runs in.
  const cwd = useEffectiveCwd(props.session)
  const sessionId = props.session?.id ?? null
  // What a message sent while this conversation's turn runs may do: steer it,
  // or wait as its own next turn (audit F05). The facts are read per render,
  // which a status change triggers; only the verdict is memoised.
  const followUpLive = props.status === "streaming"
  const steerBlock = followUpLive
    ? liveSteerBlockOf({
        room: props.session?.kind === "team",
        turnQueued: sessionId ? isChatTurnQueued(sessionId) : false,
        fusionTurn: sessionId ? fusionChatTurnActive(sessionId) : false,
        hostTakesSteer: hostStateActionOfferedHere("turn.steer"),
      })
    : null
  const followUpChoice = useMemo(
    () => followUpChoiceOf(followUpDefault, steerBlock),
    [followUpDefault, steerBlock]
  )
  // ADR-0201: an agent's `browser_download {action:"attach"}` for this chat
  // lands here as a staged attachment, through the same intake gate.
  useBrowserDownloadAttachIntake({ sessionId, acceptFiles })
  // Pending sends must settle against the draft that is currently mounted,
  // rather than the input/attachments captured before their first await.
  const currentDraftRef = useRef({
    sessionId,
    text: textValue,
    files: attachments.files,
  })
  useEffect(() => {
    currentDraftRef.current = {
      sessionId,
      text: textValue,
      files: attachments.files,
    }
  }, [sessionId, textValue, attachments.files])

  const {
    routes,
    chatAgents,
    teamMembers,
    resolvedMentionMode,
    applyPreset,
    isCombinedMention,
    teamMemberRoleById,
    chatSkills,
    chatPresets,
    entityContext,
  } = useComposerMentionSources({ cwd, props })
  const { customCommands, memoryFilesAccess } = useComposerCustomCommands({ isDesktop, cwd, props })
  useComposerPermissionModeSync({ setPermissionMode, permissionMode, updateSession, props })

  const { commandMap, slashCommands, commandScope } = useComposerSlashCommands({
    customCommands,
    props,
  })
  const {
    overlaySegments,
    isLinkToken,
    foldedLinks,
    setFoldedLinks,
    segments,
    linkFolding,
    routeState,
  } = useComposerSegments({
    composerBehavior,
    textValue,
    textInput,
    textareaRef,
    setCaret,
    routes,
    commandMap,
  })
  const {
    setTemplateBinding,
    setPendingLaunchSpec,
    setActiveParamId,
    paramIds,
    effectiveBinding,
    paramDeclarations,
    paramTokens,
    activeParamId,
    paramTokenAt,
    pendingLaunchSpec,
    launchDifferences,
    launchFieldLabel,
    startSessionFromTemplate,
    paramPillState,
    preview,
    setSaveTemplateOpen,
    saveTemplateOpen,
    currentLaunchSpec,
    saveCurrentAsTemplate,
    searchTemplateResources,
    setParamValue,
    chatTemplates,
  } = useComposerTemplates({
    tTemplateParams,
    textValue,
    textInput,
    textareaRef,
    setCaret,
    cwd,
    sessionId,
    routes,
    chatAgents,
    teamMembers,
    overlaySegments,
    props,
  })

  // Recent / pinned slash commands for the popover's empty-query view.
  const recentCommands = useComposerCommandStore((s) => s.recentCommands)
  const pinnedCommands = useComposerCommandStore((s) => s.pinnedCommands)
  const noteCommandUsed = useComposerCommandStore((s) => s.noteCommandUsed)
  const togglePinnedCommand = useComposerCommandStore((s) => s.togglePin)

  // Shell-style ↑/↓ recall of previously sent messages for this session.
  const history = useInputHistory(sessionId)

  // Inline ghost-text completion. Declared here (rather than beside the other
  // refs above) because it consumes `history` and `slashCommands` — the same
  // per-session history ↑/↓ recalls and the same command list the `/` popover
  // shows, so the ghost can never disagree with either.
  const ghostCommands = useMemo<InlineCommandInfo[]>(
    () => slashCommands.map((c) => ({ name: c.name, description: c.description })),
    [slashCommands]
  )
  const ghost = useComposerGhostText({
    session: props.session,
    history: history.entries,
    commands: ghostCommands,
  })
  const { trigger, hasCommandPrefix, completionTrigger, routeOptionsForTrigger } =
    useComposerTrigger({
      textValue,
      caret,
      popoverDismissed,
      routes,
      resolvedMentionMode,
      slashCommands,
      isLinkToken,
      props,
    })
  const tShellUi = useTranslations("chat.composer.popover")
  const { dismissShell, markShellSubmitted, shellDiagnosticsForOverlay, shell, shellEmptyMessage } =
    useComposerShellMode({ textValue, caret, cwd, trigger, tShellUi, session: props.session })
  const {
    dismissPopover,
    removeCommandSegment,
    handleHighlightElement,
    onPickPopoverItem,
    handleParamFormSubmit,
    handleParamFormCancel,
  } = useComposerPopoverActions({
    tCommands,
    tMemory,
    tSkill,
    textValue,
    textInput,
    textareaRef,
    caret,
    setCaret,
    popoverDismissed,
    setPopoverDismissed,
    setParamForm,
    stageRemoteDoc,
    trackPreparation,
    setCommandErrors,
    addReferencedPath,
    resolvedMentionMode,
    applyPreset,
    memoryFilesAccess,
    isLinkToken,
    setTemplateBinding,
    setPendingLaunchSpec,
    setActiveParamId,
    noteCommandUsed,
    trigger,
    hasCommandPrefix,
    dismissShell,
    props,
  })

  // The route a send is addressed to, read from the text it actually sends
  // (after any leading command ran) with the same parser and targets the
  // pill above was tinted from.
  const routeTargets = routes.targets
  const routeOf = useCallback(
    (outgoing: string): TurnRoute | null =>
      routeTargets.length > 0 ? (parseLeadingRoute(outgoing, routeTargets)?.route ?? null) : null,
    [routeTargets]
  )

  // --- Submit handler ----------------------------------------------------
  const localActionInFlightRef = useRef(false)
  const acceptedPredictionRef = useRef<{ sessionId: string | null; text: string } | null>(null)
  // Text an auto-sending intent staged, held until the input state catches up.
  // This one-shot latch also identifies handoffs that need lossless recovery.
  const pendingAutoSendRef = useRef<{
    text: string
    sessionId: string | null
    onSubmitted?: (sent: boolean) => void
    recoverHandoff?: boolean
    citations?: readonly ContextRef[]
  } | null>(null)
  const submit = useCallback(
    async (request?: ComposerSubmitRequest): Promise<boolean> =>
      runComposerSubmit(
        {
          props,
          tCommands,
          tMemory,
          tTemplateParams,
          tSendRecovery,
          nativeMobile,
          softKeyboard,
          outboundBlocked,
          clearAfterSendEnabled,
          textInput,
          attachments,
          staged,
          textareaRef,
          setTurnInFlight,
          setFollowUpInFlight,
          turnInFlightRef,
          followUpInFlightRef,
          setCaret,
          setRestoredAttachments,
          attachmentPrepareCountRef,
          setPastedBlocks,
          pastedBlocks,
          setCommandErrors,
          sessionId,
          currentDraftRef,
          memoryFilesAccess,
          commandMap,
          foldedLinks,
          setFoldedLinks,
          segments,
          setActiveParamId,
          paramIds,
          effectiveBinding,
          paramDeclarations,
          paramTokens,
          noteCommandUsed,
          history,
          routeOf,
          localActionInFlightRef,
          acceptedPredictionRef,
          pendingAutoSendRef,
          followUpChoice,
        },
        request
      ),
    [
      textInput,
      textareaRef,
      sessionId,
      followUpChoice,
      props,
      outboundBlocked,
      attachmentPrepareCountRef,
      attachments,
      paramIds,
      effectiveBinding,
      paramDeclarations,
      segments,
      nativeMobile,
      staged,
      pastedBlocks,
      foldedLinks,
      paramTokens,
      commandMap,
      tTemplateParams,
      tSendRecovery,
      setActiveParamId,
      setPastedBlocks,
      setFoldedLinks,
      softKeyboard,
      clearAfterSendEnabled,
      history,
      routeOf,
      tMemory,
      memoryFilesAccess,
      noteCommandUsed,
      tCommands,
    ]
  )
  const {
    acceptGhost,
    predictionEligible,
    prediction,
    acceptPrediction,
    selectedSuggestionIndex,
    setSelectedSuggestionIndex,
    cycleSuggestion,
    predictionsDeferred,
    requestDeferredPredictions,
  } = useComposerSuggestions({
    outboundBlocked,
    persistDrafts,
    textValue,
    textInput,
    attachments,
    textareaRef,
    turnInFlight,
    followUpInFlight,
    turnInFlightRef,
    followUpInFlightRef,
    setCaret,
    isComposing,
    draftHydratedFor,
    restoredAttachments,
    attachmentPrepareCountRef,
    sessionId,
    ghost,
    acceptedPredictionRef,
    submit,
    deferPredictions: Boolean(props.hasWorkRecovery || props.decisionDeck),
    props,
  })
  const followUpPresentation = useUIStore((s) => s.followUpPresentation)
  const abovePromptCollapsed = useUIStore((s) => s.abovePromptCollapsed)
  const setAbovePromptCollapsed = useUIStore((s) => s.setAbovePromptCollapsed)
  const hasAbovePromptExtensions = usePluginSlotHasExtensions("chat.input.above")
  const seasonalEffects = useSettingsStore((s) => s.settings?.seasonalEffects)
  const highContrast = useSettingsStore((s) => s.settings?.a11y?.highContrast ?? "off")
  const decorationGlow = useComposerDecorationGlow(seasonalEffects, highContrast)
  const cardRadiusPx = composerCardRadiusPx(props.skin, compactLayout)
  const blockingTakeover = Boolean(props.decisionDeck) || Boolean(props.workRecoveryConfirming)
  // Keyboard shortcuts (`Tab`/`→`/`Alt+]`/`[`) and inline `followUpGhost` activate
  // only once suggestions are loaded (not while deferred or blocked by a takeover).
  const effectivePredictionEligible =
    predictionEligible && !blockingTakeover && !predictionsDeferred
  const showFollowUpSurface = predictionEligible && !blockingTakeover
  const hasDraft = textValue.trim().length > 0
  const pluginSlotContext = useMemo(
    () => ({
      sessionId: props.session?.id,
      disabled: Boolean(props.disabled),
      compact: Boolean(compactLayout),
      hasDraft,
    }),
    [props.session?.id, props.disabled, compactLayout, hasDraft]
  )
  const followUpGhostText =
    followUpPresentation === "ghost" && effectivePredictionEligible
      ? (prediction.suggestions[selectedSuggestionIndex] ?? null)
      : null
  const { stepToParam, deletePillAtCaret } = useComposerPillEditing({
    textInput,
    textareaRef,
    setCaret,
    overlaySegments,
    setActiveParamId,
    paramTokens,
    completionTrigger,
  })

  // Local handles so the key handler depends on the specific props it reads,
  // not the whole `props` object (react-hooks/exhaustive-deps).
  const turnStatus = props.status
  const onStopTurn = props.onStop
  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) =>
      handleComposerKeyDown(
        {
          props,
          sendOnEnter,
          inputHistoryRecall,
          textInput,
          textareaRef,
          activeHintRef,
          popoverRef,
          setCaret,
          isComposing,
          setPermissionMode,
          permissionMode,
          setActiveParamId,
          paramTokens,
          activeParamId,
          history,
          ghost,
          completionTrigger,
          markShellSubmitted,
          dismissPopover,
          submit,
          acceptGhost,
          predictionEligible: effectivePredictionEligible,
          prediction,
          selectedSuggestionIndex,
          cycleSuggestion,
          acceptPrediction,
          workRecoveryConfirming: props.workRecoveryConfirming,
          onCancelWorkRecoveryConfirm: props.onCancelWorkRecoveryConfirm,
          stepToParam,
          deletePillAtCaret,
          turnStatus,
          onStopTurn,
        },
        e
      ),
    [
      isComposing,
      textInput,
      textareaRef,
      effectivePredictionEligible,
      prediction,
      selectedSuggestionIndex,
      cycleSuggestion,
      completionTrigger,
      deletePillAtCaret,
      ghost,
      paramTokens,
      activeParamId,
      turnStatus,
      inputHistoryRecall,
      props,
      permissionMode,
      setPermissionMode,
      acceptPrediction,
      dismissPopover,
      markShellSubmitted,
      submit,
      stepToParam,
      setActiveParamId,
      acceptGhost,
      onStopTurn,
      history,
      sendOnEnter,
    ]
  )

  // ── Per-session draft persistence (Phase 3.2) ─────────────────────────
  useComposerCameraRecovery({
    attachmentToFiles,
    sessionId,
    persistDrafts,
    draftHydratedFor,
    acceptFiles,
  })
  useComposerDraftLifecycle({
    attachmentToFiles,
    tCommands,
    persistDrafts,
    textValue,
    textInput,
    attachments,
    staged,
    attachmentCitations,
    textareaRef,
    turnInFlight,
    followUpInFlight,
    isComposing,
    draftHydratedFor,
    setDraftHydratedFor,
    restoredAttachments,
    setRestoredAttachments,
    pastedBlocks,
    setPastedBlocks,
    acceptFiles,
    sessionId,
    foldedLinks,
    setFoldedLinks,
    setTemplateBinding,
    setPendingLaunchSpec,
    setActiveParamId,
    effectiveBinding,
    pendingAutoSendRef,
    submit,
    props,
  })
  const { onChange, onSelect, onTextareaMouseUp, onBlur } = useComposerTextarea({
    textValue,
    textInput,
    textareaRef,
    chipOverlayRef,
    ghostOverlayRef,
    setCaret,
    isComposing,
    setCommandErrors,
    linkFolding,
    setActiveParamId,
    activeParamId,
    paramTokenAt,
    history,
    acceptedPredictionRef,
    props,
  })
  const { isStreaming, sendButton, sendIconTransition } = useComposerSendButton({
    outboundBlocked,
    textValue,
    attachments,
    turnInFlight,
    followUpInFlight,
    isPreparingAttachments,
    props,
  })
  useComposerGhostFeed({ textValue, caret, ghost, trigger, isStreaming, props })
  const { ephemeralSkillIds, removeEphemeralSkill } = useComposerSkillChips({ props })
  const dismissRestoredAttachments = useCallback(() => setRestoredAttachments([]), [])

  return (
    // Every composer control below writes its draft state through actions that
    // otherwise default to "the focused conversation". In split view that made
    // the unfocused pane edit the pane beside it — including the permission
    // mode, which `resolveSendOptions` reads back, so the mistake reached the
    // model and not just the chrome.
    <ComposerSessionProvider value={props.session?.id ?? null}>
      <div
        ref={setContainerEl}
        style={
          composerNoticeVars(props.skin, compactLayout, {
            isMobile,
            nativeShell: nativeMobile,
          }) as CSSProperties
        }
      >
        {/* Every band stacked above the input card shares one scroll container
          with a height cap. Restored attachments, an active goal, an open loop
          and the plan-mode banner could otherwise push the input off the
          bottom of the screen. Each band still animates its own height inside
          it. (Staged attachments live INSIDE the card — `contextRow`.)
          The cap is a share of the VISIBLE height: with the soft keyboard up,
          `vh` still measures the whole layout viewport, so 40vh could fill most
          of what is left above the keyboard. `--visual-viewport-height` is set
          only while the keyboard is open (`lib/capacitor/keyboard-viewport.ts`)
          and the cap falls back to 40vh otherwise. */}
        <div
          role="region"
          aria-label={t("contextRegion")}
          className="max-h-[calc(var(--visual-viewport-height,100vh)*0.4)] overflow-y-auto overscroll-contain"
        >
          {pendingLaunchSpec ? (
            <TemplateLaunchDiffBar
              differences={launchDifferences}
              templateName={pendingLaunchSpec.templateName}
              labelFor={launchFieldLabel}
              onStartNewSession={() => void startSessionFromTemplate()}
              onDismiss={() => setPendingLaunchSpec(null)}
              className="mb-1"
            />
          ) : null}
          <Collapse>
            <MemoDraftRestoredAttachments
              items={restoredAttachments}
              onDismiss={dismissRestoredAttachments}
            />
          </Collapse>
          <MemoOcrResultBubble
            open={ocrBubbleOpen}
            onOpenChange={setOcrBubbleOpen}
            result={ocrBubbleResult}
            imageSrc={ocrBubbleImageSrc ?? undefined}
            onCopy={copyToClipboard}
            onCopyPage={copyPageToClipboard}
          />
          {!blockingTakeover && hasAbovePromptExtensions ? (
            <div className="mb-1 flex items-center justify-end px-[var(--composer-notice-inset,0.5rem)]">
              <button
                type="button"
                onClick={() => setAbovePromptCollapsed(!abovePromptCollapsed)}
                aria-expanded={!abovePromptCollapsed}
                className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                data-testid="composer-above-prompt-toggle"
              >
                {abovePromptCollapsed ? t("abovePrompt.expand") : t("abovePrompt.collapse")}
              </button>
            </div>
          ) : null}
          {!blockingTakeover && !abovePromptCollapsed ? (
            <PluginExtensionSlot
              point="chat.input.above"
              context={pluginSlotContext}
              className="px-[var(--composer-notice-inset,0.5rem)] empty:hidden"
            />
          ) : null}
          {!blockingTakeover ? (
            <>
              <Collapse>
                <MemoSkillChipRow
                  ids={ephemeralSkillIds}
                  onRemove={removeEphemeralSkill}
                  disabledIds={props.session?.disabledSkillIds}
                />
              </Collapse>
              <Collapse>
                <ComposerPastedChips
                  text={textValue}
                  pastedBlocks={pastedBlocks}
                  onRemove={removePastedBlock}
                />
              </Collapse>
              <Collapse>
                <ComposerPasteReminder text={textValue} pastedBlocks={pastedBlocks} />
              </Collapse>
              <ComposerStatusBands sessionId={sessionId} />
            </>
          ) : null}
          {showFollowUpSurface && (
            <FollowUpSuggestions
              suggestions={prediction.suggestions}
              onAccept={(text) => acceptPrediction(text, predictionAcceptance === "send")}
              onDismiss={prediction.dismiss}
              directSend={predictionAcceptance === "send"}
              presentation={followUpPresentation}
              compact={compactLayout}
              selectedIndex={selectedSuggestionIndex}
              onSelectIndex={setSelectedSuggestionIndex}
              deferred={predictionsDeferred}
              onRequestLoad={requestDeferredPredictions}
              status={prediction.status}
              onRetry={prediction.retry}
              onConfigure={() => props.onOpenSettings("conversation")}
            />
          )}
        </div>
        <ComposerFusedWrapper
          skin={props.skin}
          compactLayout={compactLayout}
          permissionMode={permissionMode}
          sessionId={sessionId}
          modelId={props.session?.model}
          runStatus={props.runStatus}
          workNotice={props.workNotice}
          decisionDeck={props.decisionDeck}
          pluginDeck={
            !props.decisionDeck && !props.workNotice ? (
              <PluginExtensionSlot
                point="chat.input.deck"
                limit={1}
                context={pluginSlotContext}
                className="empty:hidden"
              />
            ) : undefined
          }
        >
          <ComposerBox
            fusedTop={Boolean(props.decisionDeck || props.workNotice)}
            suppressGhostCard={blockingTakeover}
            translucent={!Boolean(props.decisionDeck || props.workNotice)}
            cornerDecoration={
              <ComposerCornerFrost
                seasonalEffects={seasonalEffects}
                highContrast={highContrast}
                radiusPx={cardRadiusPx}
              />
            }
            decorationGlow={decorationGlow}
            followUpGhost={followUpGhostText}
            skin={props.skin}
            compactLayout={compactLayout}
            isMobile={isMobile}
            onReviewDrafts={props.onReviewDrafts}
            pendingDraftCount={props.pendingDraftCount}
            nativeShell={nativeMobile}
            touchInput={touchInput}
            disabled={props.disabled}
            permissionMode={permissionMode}
            placeholder={props.placeholder}
            disabledPlaceholder={props.disabledPlaceholder}
            placeholderHints={props.placeholderHints}
            onActiveHintChange={noteActiveHint}
            textInput={controller.textInput}
            textareaRef={textareaRef}
            chipOverlayRef={chipOverlayRef}
            shellDiagnosticOverlayRef={shellDiagnosticOverlayRef}
            shellDiagnostics={shellDiagnosticsForOverlay}
            shellDiagnosticsLabel={tShellUi("shell.diagnosticsLabel")}
            ghostOverlayRef={ghostOverlayRef}
            overlaySegments={overlaySegments}
            maxHeightRem={COMPOSER_MAX_HEIGHT_REM}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onSelect={onSelect}
            onMouseUp={onTextareaMouseUp}
            paramState={paramPillState}
            commandScope={commandScope}
            routeState={routeState}
            preview={preview}
            saveAsTemplate={textValue.trim().length > 0 ? () => setSaveTemplateOpen(true) : null}
            enhance={
              // Same gate as the bookmark beside it: a wand over an empty box has
              // nothing to rewrite, and `enhancePrompt` would only answer
              // "empty". Off entirely when the user disabled the feature.
              enhanceEnabled && textValue.trim().length > 0 ? (
                <EnhanceButton
                  value={textValue}
                  onApply={(next) => textInput.setInput(next)}
                  session={props.session}
                  disabled={props.disabled || props.status === "streaming"}
                  className="size-6 text-muted-foreground/60 hover:bg-muted hover:text-foreground"
                  onOpenProviderSettings={() => props.onOpenSettings("api-key")}
                />
              ) : null
            }
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            isComposing={isComposing}
            onBlur={onBlur}
            onCopy={linkFolding.onCopy}
            onCut={linkFolding.onCut}
            ghost={ghost}
            acceptGhost={acceptGhost}
            fileInputRef={fileInputRef}
            attachmentAccept={
              supportsQQOriginalFiles(props.session)
                ? "*/*"
                : props.session?.platformBinding
                  ? ATTACHMENT_ACCEPT
                  : MOTION_ATTACHMENT_ACCEPT
            }
            onFilePick={onFilePick}
            openFileDialog={openFileDialog}
            acceptFiles={acceptFiles}
            onPlusAttach={onPlusAttach}
            captureSmartSnapshot={captureSmartSnapshot}
            smartSnapshotPending={smartSnapshotPending}
            capabilityMenu={capabilityMenu}
            // The `+` menu's namespace entries (`@lark:`, `@issue:`, `/goal`)
            // work by TYPING: the composer's own trigger detection is what opens
            // each panel, so the menu puts the caret in front of it rather than
            // owning a second picker. Append, never replace — a half-written
            // message is not the menu's to discard.
            onInsertText={(text) => {
              const current = textInput.value
              const needsSpace = current.length > 0 && !/\s$/.test(current)
              textInput.setInput(`${current}${needsSpace ? " " : ""}${text}`)
              textareaRef.current?.focus()
            }}
            onOpenExternalServices={() => props.onOpenSettings("services")}
            isDragging={isDragging}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            sendButton={sendButton}
            sendBlockedReason={welcomeNoticeSendHint(props.welcomeNotice)}
            sendIconTransition={sendIconTransition}
            isPreparingAttachments={isPreparingAttachments}
            submit={() => void submit()}
            followUp={{
              choice: followUpChoice,
              sendOnEnter,
              send: (intent: FollowUpIntent) => void submit({ followUpIntent: intent }),
              ...(props.onStopAndSend && followUpChoice.steerBlock !== "host"
                ? {
                    stopAndSend: () =>
                      void submit({ followUpIntent: "queue" }).then((sent) => {
                        if (sent) return props.onStopAndSend?.()
                      }),
                  }
                : {}),
            }}
            onStop={() => void props.onStop()}
            toolbar={props.toolbar}
            bridges={
              <>
                {props.voiceInMore ? null : (
                  <VoiceTranscriptionBridge
                    disabled={props.disabled || isComposing}
                    textareaRef={textareaRef}
                    session={props.session}
                    textInput={textInput}
                    destinationKey={sessionId}
                  />
                )}
                <ComposerAppendBridge
                  sessionId={props.session?.id}
                  textInput={textInput}
                  attachments={attachments}
                  // Files handed back from outside (a put-back follow-up) pass the
                  // same size/count/type gate as a drop or a paste.
                  addFiles={acceptFiles}
                  requestSubmit={(text, onSubmitted) => {
                    pendingAutoSendRef.current?.onSubmitted?.(false)
                    pendingAutoSendRef.current = {
                      text,
                      sessionId,
                      onSubmitted,
                      recoverHandoff: true,
                      citations: selectComposerCitedRefs(useChatStore.getState(), sessionId),
                    }
                  }}
                />
              </>
            }
            contextRow={
              // One row, and only for what has no form in the text: attachments,
              // @-references, artifacts — plus any command that FAILED. Commands
              // and links show up in the text itself. Rendered INSIDE the input
              // card so staged media reads as part of the message being written.
              <MemoContextChipBar
                videoRoute={props.videoRoute}
                imageInput={props.imageInput}
                onExtractImageText={handleExtractImageText}
                onRunOcr={handleRunOcrForPanel}
                ocrBusy={ocr.status === "running"}
                onExtractOcrToInput={handleExtractOcrToInput}
                onViewOcrDetail={ocrBubbleResult ? openOcrBubble : undefined}
                preparingImageCount={preparingImageCount}
                // The segments are read ONLY to name the commands that failed.
                // Passed on every keystroke they re-rendered the whole row —
                // attachments, references, artifacts — for a list that is empty
                // unless a command failed.
                segments={commandErrors.length > 0 ? segments : undefined}
                commandErrors={commandErrors}
                onRemoveCommand={removeCommandSegment}
              />
            }
            t={t}
            tAttach={tAttach}
          />
        </ComposerFusedWrapper>

        <CommandHintBar trigger={completionTrigger} commandMap={commandMap} value={textValue} />

        {/* Reads scheduling intent out of what is being typed and offers the
            scheduler's create form pre-filled. Never intercepts the turn —
            Enter still sends. See `components/chat/composer/schedule-suggestion`.

            General direct chat ONLY, on the same `isCombinedMention` condition
            the entity sources use. This one component serves every composer in
            the app, and "turn this into a scheduled task?" is an offer to LEAVE
            for `/scheduler` — which in the workflow editor's chat tab means
            abandoning the graph being authored, and in a team or IM-draft
            composer means walking out of a conversation that is not the user's
            alone. A direct chat is the only place that detour is harmless. */}
        {isCombinedMention ? (
          <ScheduleSuggestion value={textValue} sessionId={props.session?.id} className="mx-1" />
        ) : null}

        <PluginExtensionSlot
          point="chat.input.below"
          context={pluginSlotContext}
          className="px-1 pt-1 empty:hidden"
        />

        {/* Mounted only while open: it takes the draft as its body, so a
            closed dialog rendered again on every keystroke. */}
        {saveTemplateOpen ? (
          <SaveAsTemplateDialog
            open
            body={textValue}
            launchSpec={currentLaunchSpec}
            onOpenChange={setSaveTemplateOpen}
            onSave={saveCurrentAsTemplate}
          />
        ) : null}

        <TemplateParamPopover
          paramId={activeParamId}
          param={
            activeParamId
              ? (paramDeclarations.find((param) => param.id === activeParamId) ?? null)
              : null
          }
          searchResources={searchTemplateResources}
          value={activeParamId ? effectiveBinding?.params[activeParamId] : undefined}
          anchor={containerEl}
          position={
            activeParamId
              ? { index: paramIds.indexOf(activeParamId), total: paramIds.length }
              : undefined
          }
          onChange={(value) => activeParamId && setParamValue(activeParamId, value)}
          onClose={() => setActiveParamId(null)}
        />

        {/* One `@` panel on every surface. A phone's team room used to swap it
            for a members-only bottom sheet, which took `@` away from files,
            agents, skills and the rest of this panel there — the same room on
            desktop could reference a file and the phone could not — and floated
            that sheet by a measured height that left out the toolbar row, so it
            sat on top of the input it was completing. This panel already lists
            the room's members (with their roles) and sizes its rows for a
            finger. */}
        <ComposerPopover
          ref={popoverRef}
          trigger={completionTrigger}
          cwd={cwd}
          slashCommands={slashCommands}
          anchor={containerEl}
          inputRef={textareaRef}
          routeOptions={routeOptionsForTrigger}
          chatAgents={chatAgents}
          teamMembers={teamMembers}
          teamMemberRoleById={teamMemberRoleById}
          chatSkills={chatSkills}
          chatPresets={chatPresets}
          entityContext={entityContext}
          chatTemplates={chatTemplates}
          workflowElements={props.workflowMention?.elements}
          onHighlightElement={props.workflowMention ? handleHighlightElement : undefined}
          recentCommands={recentCommands}
          pinnedCommands={pinnedCommands}
          onTogglePin={togglePinnedCommand}
          onPick={onPickPopoverItem}
          onDismiss={dismissPopover}
          shellCompletions={shell.completions}
          shellEmptyMessage={shellEmptyMessage}
          memoryFilesAccess={memoryFilesAccess}
        />

        <CommandParamForm
          command={paramForm?.command ?? null}
          onSubmit={handleParamFormSubmit}
          onCancel={handleParamFormCancel}
        />
      </div>
    </ComposerSessionProvider>
  )
}

/*
 * Memo boundaries for what renders around the input box.
 *
 * `ComposerInner` re-renders on every keystroke — the draft is its state — and
 * nothing it rendered was memoized, so every band above the box, the chip row
 * inside it and the OCR sheet re-rendered with it. Their props are stable
 * between keystrokes (the handlers above are callbacks, the data changes only
 * when its own source does), so a memo boundary is all it takes for typing to
 * stop reaching them.
 */
const MemoContextChipBar = memo(ContextChipBar)
const MemoSkillChipRow = memo(SkillChipRow)

function ComposerFusedWrapper({
  skin,
  compactLayout,
  permissionMode,
  sessionId,
  modelId,
  runStatus,
  workNotice,
  decisionDeck,
  pluginDeck,
  children,
}: {
  skin: ResolvedComposerSkin
  compactLayout: boolean
  permissionMode?: PermissionMode | null
  sessionId?: string | null
  modelId?: string
  runStatus?: ReactNode
  workNotice?: ReactNode
  decisionDeck?: ReactNode
  pluginDeck?: ReactNode
  children: ReactNode
}) {
  const radiusPx = composerCardRadiusPx(skin, compactLayout)
  const radius = `${radiusPx}px`
  const hasExplicitDeck = Boolean(decisionDeck || workNotice)
  const seasonalEffects = useSettingsStore((s) => s.settings?.seasonalEffects)
  const highContrast = useSettingsStore((s) => s.settings?.a11y?.highContrast ?? "off")
  const saveSettings = useSettingsStore((s) => s.save)
  const decorationGlow = useComposerDecorationGlow(seasonalEffects, highContrast)
  const scaleWithContext = Boolean(
    seasonalEffects?.enabled &&
    seasonalEffects.composerDecorationId &&
    seasonalEffects.scaleSnowdriftWithContext !== false
  )
  const storedContext = useSessionContextSnapshot(scaleWithContext ? sessionId : null)
  const contextFraction = useChatStore((s) => {
    if (!scaleWithContext || !sessionId) return null
    const slice = composerReadSlice(s, sessionId)
    const msgs = slice.messages as UIMessage[]
    const visible =
      typeof selectVisibleMessages === "function"
        ? selectVisibleMessages(msgs, slice.activeBranchByGroup ?? {})
        : msgs
    const usage = getLatestWindowUsage(visible) ?? storedContext?.windowUsage ?? null
    const effectiveModel = modelId || getLatestRunModelId(visible) || storedContext?.modelId
    const resolved = resolveContextWindowUsage(storedContext?.sdkUsage, usage, effectiveModel)
    return resolved.reported ? resolved.fraction : null
  })
  const handleToggleHideSnow = useCallback(
    (nextHidden: boolean) => {
      void saveSettings({
        seasonalEffects: {
          ...DEFAULT_SEASONAL_EFFECTS,
          ...(seasonalEffects ?? {}),
          hideComposerSnow: nextHidden,
        },
      })
    },
    [saveSettings, seasonalEffects]
  )
  // Keep ONE invariant div and keep `children` (`ComposerBox`) in the exact
  // same child position across idle ↔ runStatus ↔ pluginDeck ↔ workNotice ↔ approval
  // so React never unmounts the textarea, IME session, or attachment bindings.
  //
  // Keep `overflow-visible` on the outer shell so `ComposerGhostCard` (which
  // positions itself `absolute bottom-full` above `ComposerBox`) is never
  // clipped. Round and clip ONLY the upper deck's top corners instead.
  //
  // When `runStatus` or `pluginDeck` mounts visible content while
  // `hasExplicitDeck` is false, CSS `:has()` promotes the outer shell to the
  // unified flush card and flattens `ComposerBox`'s top seam without altering
  // `ComposerBox`'s idle classic class string or triggering a remount.
  const shellStyle: CSSProperties = decorationGlow
    ? ({
        borderRadius: radius,
        "--composer-shadow-focus": `0 0 0 1px color-mix(in oklab, var(--composer-edge) var(--composer-edge-focus), transparent), 0 0 24px -6px ${decorationGlow}, var(--elevation-2)`,
      } as CSSProperties)
    : { borderRadius: radius }

  return (
    <div
      data-slot="composer-fused-shell"
      data-composer-skin={skin.id}
      data-fused-active={hasExplicitDeck ? "true" : undefined}
      data-tonality={hasExplicitDeck ? "translucent" : undefined}
      style={shellStyle}
      className={cn(
        "group/composer relative",
        hasExplicitDeck
          ? "border border-transparent bg-popover shadow-(--composer-shadow) ring-1 ring-border transition-[box-shadow] duration-200 focus-within:shadow-(--composer-shadow-focus)"
          : cn(
              "has-[[data-slot='composer-run-status']>*]:border has-[[data-slot='composer-run-status']>*]:border-transparent has-[[data-slot='composer-run-status']>*]:bg-card/85 has-[[data-slot='composer-run-status']>*]:backdrop-blur-sm has-[[data-slot='composer-run-status']>*]:shadow-(--composer-shadow) has-[[data-slot='composer-run-status']>*]:ring-1 has-[[data-slot='composer-run-status']>*]:ring-border has-[[data-slot='composer-run-status']>*]:transition-[box-shadow] has-[[data-slot='composer-run-status']>*]:duration-200 has-[[data-slot='composer-run-status']>*]:focus-within:shadow-(--composer-shadow-focus)",
              "has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:rounded-t-none has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:border-t has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:border-t-border/70 has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:bg-transparent has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:shadow-none has-[[data-slot='composer-run-status']>*]:[&>[data-composer-skin]]:focus-within:shadow-none",
              "has-[[data-slot='composer-plugin-deck']>*]:border has-[[data-slot='composer-plugin-deck']>*]:border-transparent has-[[data-slot='composer-plugin-deck']>*]:bg-card/85 has-[[data-slot='composer-plugin-deck']>*]:backdrop-blur-sm has-[[data-slot='composer-plugin-deck']>*]:shadow-(--composer-shadow) has-[[data-slot='composer-plugin-deck']>*]:ring-1 has-[[data-slot='composer-plugin-deck']>*]:ring-border has-[[data-slot='composer-plugin-deck']>*]:transition-[box-shadow] has-[[data-slot='composer-plugin-deck']>*]:duration-200 has-[[data-slot='composer-plugin-deck']>*]:focus-within:shadow-(--composer-shadow-focus)",
              "has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:rounded-t-none has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:border-t has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:border-t-border/70 has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:bg-transparent has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:shadow-none has-[[data-slot='composer-plugin-deck']>*]:[&>[data-composer-skin]]:focus-within:shadow-none"
            ),
        "has-[[data-testid='session-decision-dock'][data-tone='warning']]:ring-warning/40",
        "has-[[data-testid='session-decision-dock'][data-tone='danger']]:ring-destructive/45",
        "has-[[data-testid='session-decision-dock'][data-tone='info']]:ring-info/35",
        "has-[[data-testid='work-submission-recovery'][data-tone='warning']]:ring-warning/40",
        "has-[[data-testid='work-submission-recovery'][data-tone='danger']]:ring-destructive/45",
        permissionMode === "plan" &&
          (hasExplicitDeck
            ? "[--composer-edge:var(--color-amber-500)] [--composer-edge-focus:70%] [--composer-edge-rest:50%] ring-warning/50"
            : cn(
                "has-[[data-slot='composer-run-status']>*]:[--composer-edge:var(--color-amber-500)] has-[[data-slot='composer-run-status']>*]:[--composer-edge-focus:70%] has-[[data-slot='composer-run-status']>*]:[--composer-edge-rest:50%] has-[[data-slot='composer-run-status']>*]:ring-warning/50",
                "has-[[data-slot='composer-plugin-deck']>*]:[--composer-edge:var(--color-amber-500)] has-[[data-slot='composer-plugin-deck']>*]:[--composer-edge-focus:70%] has-[[data-slot='composer-plugin-deck']>*]:[--composer-edge-rest:50%] has-[[data-slot='composer-plugin-deck']>*]:ring-warning/50"
              ))
      )}
    >
      <div
        className="divide-y divide-border/70 overflow-hidden empty:hidden"
        style={{ borderTopLeftRadius: radius, borderTopRightRadius: radius }}
      >
        {runStatus ? (
          <div data-slot="composer-run-status" className="bg-muted/45 empty:hidden">
            {runStatus}
          </div>
        ) : null}
        {pluginDeck ? (
          <div data-slot="composer-plugin-deck" className="empty:hidden">
            {pluginDeck}
          </div>
        ) : null}
        {workNotice ? (
          <div data-slot="composer-work-notice" className="empty:hidden">
            {workNotice}
          </div>
        ) : null}
        {decisionDeck ? (
          <div data-slot="composer-decision-deck" className={cn(skin.mono && "font-mono")}>
            {decisionDeck}
          </div>
        ) : null}
      </div>
      {children}
      <ComposerDecorationLayer
        seasonalEffects={seasonalEffects}
        highContrast={highContrast}
        onToggleHideSnow={handleToggleHideSnow}
        radiusPx={radiusPx}
        contextFraction={contextFraction}
        suppressTopCap={hasExplicitDeck}
      />
    </div>
  )
}
const MemoDraftRestoredAttachments = memo(DraftRestoredAttachments)
const MemoOcrResultBubble = memo(OcrResultBubble)

/** The OCR sheet's copy actions. Module-level so they keep one identity. */
function copyToClipboard(text: string): void {
  void navigator.clipboard?.writeText(text)
}
function copyPageToClipboard(_page: number, text: string): void {
  void navigator.clipboard?.writeText(text)
}

// --- Outer component ------------------------------------------------------

const ComposerWithRef = forwardRef<ComposerHandle, Props>(function Composer(
  {
    session,
    status: paneStatus,
    onStartNewSession,
    onOpenSettings,
    onSend,
    onStop,
    onStopAndSend,
    onResumeInterrupted,
    disabled,
    welcomeNotice,
    modelNotice: explicitModelNotice,
    placeholder,
    disabledPlaceholder,
    workflowMention,
    routing,
    engineHidden = false,
    placement = "docked",
    defaultSkin,
    placeholderHints,
    welcomeMore,
    runStatus,
    decisionDeck,
  },
  ref
) {
  const runtimeRef = useRuntimeRefForSession(session?.id)
  const liveExternalLink = useExternalSessionLinkForSession(session?.id)
  const retainedLink = liveExternalLink ?? externalPanelLink(session?.engineSession)
  const externalSessionLink =
    runtimeRef.kind === "external" && retainedLink?.agentId === runtimeRef.agentId
      ? retainedLink
      : undefined
  const tCommands = useTranslations("chat.composer.commands")
  const tToolbar = useTranslations("chat.composer.toolbar")
  // The welcome's More menu: the host's rows, then this composer's voice
  // controls, which the menu holds open while a dictation runs.
  const sharedTextareaRef = useRef<HTMLTextAreaElement>(null)
  const [welcomeVoiceListening, setWelcomeVoiceListening] = useState(false)
  // A notice about the model itself replaces the model chip (ADR-0270 A2).
  const modelNotice = explicitModelNotice?.model
    ? explicitModelNotice
    : welcomeNotice?.model
      ? welcomeNotice
      : undefined
  const toolbarWelcomeMore = useMemo<readonly ComposerMoreItem[] | undefined>(
    () =>
      welcomeMore === undefined
        ? undefined
        : [
            ...welcomeMore,
            {
              id: "voice",
              label: tToolbar("moreMenu.voice"),
              activatesControl: false,
              control: (
                <WelcomeVoiceTranscription
                  textareaRef={sharedTextareaRef}
                  disabled={disabled}
                  onListeningChange={setWelcomeVoiceListening}
                />
              ),
            },
          ],
    [welcomeMore, tToolbar, disabled]
  )
  const tShell = useTranslations("chat.composer.shell")
  const shellJobCopy = useShellJobCopy()
  // The shell the `!` line will run under, and whether it can run at all. The
  // completion panel resolves the identical verdict in `ComposerInner`; both go
  // through `useShellContext` so a line can never be completed for one shell
  // and executed under another.
  const shell = useShellContext()
  const tMemory = useTranslations("chat.composer.memory")
  const tAttach = useTranslations("chat.composer.attachments")
  // ADR-0131 relay failures (no paired host / host predates the relay) are
  // reported here rather than thrown at the user as a stack trace.
  const tPlatform = useTranslations("chatPlatformComposer")
  const tPlatformName = useTranslations("inbox.platformBadge.names")
  const tWebSearch = useTranslations("webSearchToggle")
  const tRoute = useTranslations("chat.composer.route")
  const tRouteRuntime = useTranslations("agentTeamsWorkspace.chat.runtime")
  // One prediction for the panel and the send: the controller still re-checks
  // the route the turn actually resolves.
  const { verdict: videoRoute } = useComposerVideoRoute(session)
  const imageInput = useComposerImageInput(session)
  // One per composer, like the attachment provider it follows: ids are minted
  // per provider, and a binding is only ever looked up by one of them.
  const [attachmentCitations] = useState(createAttachmentCitations)
  const composerBehavior = useSettingsStore((s) => s.settings?.composerBehavior)
  const stylePack = useSettingsStore((s) => s.settings?.stylePack)
  // Layout, not runtime: the skin's mobile floors (touch-sized send, the
  // stacked box) belong to every phone-shaped composer, including a 375px
  // browser rendering the same mobile shell — see `useCompactLayout`.
  const compactShell = useCompactLayout()
  const isMobileShell = usePlatform() === "mobile" || compactShell
  // Keyboard avoidance (soft-keyboard devices only): the docked composer glides
  // with the keyboard instead of jumping, the hero one scrolls its whole card
  // (toolbar row included) into view. See `use-composer-keyboard-avoidance.ts`.
  const softKeyboardDevice = useSoftKeyboardDevice()
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  useComposerKeyboardAvoidance({ root: rootEl, placement, enabled: softKeyboardDevice })
  // One resolver owns pack default ← preset ← overrides ← mobile floors, so the
  // box never has to reason about any of it. `classic` (the default under the
  // Soft pack) resolves to today's exact geometry and emits no variables at
  // all. The pack only supplies the DEFAULT: an explicit skin choice still wins
  // (ADR-0148).
  const packSkin = resolveStylePack(stylePack).composerSkin
  const skin = useMemo(
    () =>
      resolveComposerSkin(
        { ...composerBehavior, skin: composerBehavior?.skin ?? defaultSkin },
        { isMobile: isMobileShell, packSkin }
      ),
    [composerBehavior, isMobileShell, packSkin, defaultSkin]
  )
  const compactLayout = skin.compactLayout
  // `compactLayout` (the legacy desktop setting) has always put the row inside
  // the box; a skin can now ask for the same thing without it. `expanded` is
  // NOT in-box despite not being `detached` — it needs the full pane width.
  const toolbarInBox = toolbarSitsInBox(skin.toolbarLayout) || compactLayout
  const focusedStatus = useChatStore((s) => s.status)
  const status = paneStatus ?? focusedStatus
  const unifiedResume = useUnifiedComposerResume({
    session,
    paneStatus,
    onSend,
    onResumeInterrupted,
    disabled,
  })
  const canInspectFocus = useCanInspectConversationFocus()
  const runInspectBehavior = useUIStore((s) => s.runInspectBehavior)
  const activeSessionId = session?.id
  const workStatus = unifiedResume.workStatus
  const workNoticeDeck = useMemo(
    () =>
      activeSessionId && workStatus.state !== "idle" ? (
        <WorkSubmissionNotice
          sessionId={activeSessionId}
          statusOverride={workStatus}
          fused
          compact={compactLayout}
          unifiedResume={unifiedResume.kind === "work-recovery"}
          confirming={unifiedResume.confirming}
          resuming={unifiedResume.resuming}
          onConfirmResume={unifiedResume.confirmResume}
          onCancelConfirm={unifiedResume.cancelConfirm}
          onResume={onResumeInterrupted}
          onInspect={
            canInspectFocus && runInspectBehavior !== "inline"
              ? () => inspectConversationFocus(activeSessionId, { kind: "run-trace" })
              : undefined
          }
        />
      ) : undefined,
    [
      activeSessionId,
      canInspectFocus,
      compactLayout,
      onResumeInterrupted,
      runInspectBehavior,
      unifiedResume.cancelConfirm,
      unifiedResume.confirmResume,
      unifiedResume.confirming,
      unifiedResume.kind,
      unifiedResume.resuming,
      workStatus,
    ]
  )
  const setPermissionMode = useChatStore((s) => s.setPermissionMode)
  // Keyed by THIS composer's session, not by focus: in split view the
  // unfocused pane echoed its slash-command results into the other pane's
  // transcript, and those echoes are persisted messages.
  const appendMessageToSession = useChatStore((s) => s.appendMessageToSession)

  // Same effective-cwd chain the send path uses — a selected workspace must
  // let `!` shell commands and memory appends run without a per-session dir.
  const cwd = useEffectiveCwd(session)

  // ── Platform connector mode ─────────────────────────────────────────────
  const conversationKey = session?.platformBinding?.conversationKey
  const pendingDrafts = useLiveQuery(
    () => (conversationKey ? listPendingDrafts(conversationKey) : Promise.resolve([])),
    [conversationKey],
    []
  )
  const [draftDialogOpen, setDraftDialogOpen] = useState(false)
  const openDraftReview = useCallback(() => setDraftDialogOpen(true), [])
  // Oversize attachment confirmation: handleSubmit parks a resolver here while
  // the dialog below collects the user's choice (send anyway / cancel).
  const [oversizeConfirm, setOversizeConfirm] = useState<OversizeConfirmRequest | null>(null)
  // Shortcut cheatsheet. Owned here (not in `ComposerInner`) because the
  // onboarding chip row that links to it lives at this level, while the `?`
  // shortcut that opens it lives in the inner key handler.
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false)

  const pushSystemMessage = useCallback(
    (payload: string | SystemMessageBlock | SlashCommandResultBlock) => {
      // With no conversation yet (the home composer), an appended message
      // lands in the pre-session projection, which the empty state never
      // renders, so a command's answer (`/template-list`, a plugin's reply)
      // vanished. Say it where the user is looking instead.
      if (!session?.id && typeof payload === "string") {
        toast.message(<div className="max-h-48 overflow-y-auto whitespace-pre-line">{payload}</div>)
        return
      }
      // Strings render as markdown text; any structured block (diagnostics card
      // or slash-result chip) rides the same data part and is dispatched by the
      // message renderer on its `kind`.
      const parts =
        typeof payload === "string"
          ? [{ type: "text", text: payload }]
          : [{ type: DIAGNOSTICS_PART_TYPE, data: payload }]
      appendMessageToSession(session?.id ?? null, {
        id: `sys-${Date.now()}-${randomIdPart()}`,
        role: "system",
        parts: parts as UIMessage["parts"],
      })
    },
    [appendMessageToSession, session?.id]
  )

  const {
    progress: commandProgress,
    run: runPluginCommand,
    cancel: cancelPluginCommand,
  } = usePluginSlashCommandExecution(session?.id ?? null)

  useSidechatShortcut(session?.id, session?.kind === "resource-workbench")

  const openProviderSettings = useCallback(
    (providerId?: string) =>
      providerId
        ? onOpenSettings("ai-connections", { [PROVIDER_SETTINGS_PARAM]: providerId })
        : onOpenSettings("api-key"),
    [onOpenSettings]
  )

  const handleSlashCommand = useCallback(
    async (
      cmd: SlashCommand,
      args: string,
      staged?: SlashStagedFiles,
      composer?: ComposerCommandAccess
    ): Promise<boolean> =>
      runComposerSlashCommand(
        {
          session,
          onStartNewSession,
          onOpenSettings,
          tCommands,
          isMobileShell,
          status,
          setPermissionMode,
          pushSystemMessage,
          runPluginCommand,
        },
        cmd,
        args,
        staged,
        composer
      ),
    [
      session,
      status,
      onStartNewSession,
      onOpenSettings,
      setPermissionMode,
      pushSystemMessage,
      tCommands,
      runPluginCommand,
      isMobileShell,
    ]
  )

  const handleBashSubmit = useCallback(
    async (rawCmd: string): Promise<boolean> =>
      runComposerShellSubmit(
        {
          session,
          tShell,
          shellJobCopy,
          shell: { availability: shell.availability, shell: shell.shell },
          cwd,
          pushSystemMessage,
        },
        rawCmd
      ),
    [cwd, pushSystemMessage, tShell, shellJobCopy, session, shell.shell, shell.availability]
  )

  const handleMemorySubmit = useCallback(
    async (target: ComposerMemoryTarget, text: string): Promise<boolean> =>
      runComposerMemorySubmit(
        { readSettings: readAppSettings, session, tMemory, cwd },
        target,
        text
      ),
    [cwd, tMemory, session]
  )

  const handleSubmit = useCallback(
    async (
      text: string,
      files: SubmittedFile[],
      precomputed?: ReadonlyMap<string, ExtractedAttachment>,
      templateRun?: ChatTemplateRun | null,
      submission?: ComposerSubmission,
      route?: TurnRoute | null
    ) =>
      runComposerTurn(
        {
          readSettings: readAppSettings,
          session,
          onOpenSettings,
          onSend,
          tAttach,
          tPlatform,
          tPlatformName,
          tWebSearch,
          tRoute,
          tRouteRuntime,
          videoRoute: { available: videoRoute.available },
          attachmentCitations,
          setOversizeConfirm,
          pushSystemMessage,
        },
        text,
        files,
        precomputed,
        templateRun,
        submission,
        route
      ),
    [
      onSend,
      pushSystemMessage,
      tAttach,
      tPlatform,
      tPlatformName,
      tWebSearch,
      session,
      videoRoute.available,
      attachmentCitations,
      tRoute,
      tRouteRuntime,
      onOpenSettings,
    ]
  )

  const promptStatus: PromptStatus =
    commandProgress || status === "streaming" || status === "awaiting_approval"
      ? "streaming"
      : status === "error"
        ? "error"
        : "ready"

  return (
    <div
      ref={setRootEl}
      // The anchor the composer's popovers resolve their collision boundary
      // from (`COMPOSER_ROOT_ATTRIBUTE` in `composer/composer-popover-boundary.ts`).
      data-composer-root=""
      data-composer-session={session?.id}
      data-placement={placement}
      // `composer-scrim` (app/globals.css §4d) owns the fade from the message
      // list into the input box. It replaces a Tailwind gradient +
      // `data-tonality="glass"` pair that could not compose: the tonality rules
      // swap `background-color`, and the gradient is a `background-image`, so
      // the opaque slab won and the composer stopped matching the message area
      // as soon as a wallpaper was active.
      className={cn(
        "@container/composer shrink-0",
        // Docked: the scrim fades the message list into the box, and the top
        // padding separates them. Kept tight (8px, 12px from `sm`): the list
        // already ends on its own small gap, and the run strip docks straight
        // onto the box, so list → strip → input reads as one unit rather than
        // three bands with air between them. In the hero there is no list
        // above — the scrim would paint a gradient across the middle of an
        // empty page, and the dock padding would push the box off the
        // vertical centre.
        placement === "docked" && "composer-scrim pb-3 pt-2 sm:pb-4 sm:pt-3"
      )}
    >
      {/* Padding lives INSIDE the max-width cap so the composer box and the
          message text share one content edge. With the padding on the bar
          instead, the cap measured the padded box and the composer ran 20px
          wider per side than the messages above it on any pane past ~872px
          (see `message-list.tsx`'s reading column, which caps then pads). */}
      <div className={chatDockColumnClass} data-slot="composer-reading-column">
        {/* Scope the shared hover delay to the composer: every tooltip on the
            box, its toolbar, and the detached toolbar row waits 500ms before
            opening, so a pointer sweeping the strip no longer fires a wall of
            instant popovers. The app-level provider stays at its default. */}
        <TooltipProvider delayDuration={500}>
          <PromptInputProvider>
            {/* Owns per-attachment extraction / order / OCR opt-in. Must sit INSIDE
              the prompt-input provider: it derives everything from that
              provider's file list. */}
            <StagedAttachmentsProvider
              motion={!session?.platformBinding}
              originalFiles={supportsQQOriginalFiles(session)}
            >
              {isMobileShell && runtimeRef.kind === "host" && (
                <p
                  className="px-3 py-1 text-xs text-muted-foreground"
                  data-testid="mobile-host-capabilities"
                >
                  {tAttach("hostToolsAndChanges", {
                    agent: runtimeRef.name ?? runtimeRef.configId,
                  })}{" "}
                  {imageInput.accepted
                    ? tAttach("hostImagesConditional")
                    : tAttach("hostImagesUnsupported")}
                </p>
              )}
              {session?.platformBinding && (
                <PlatformComposerHeader
                  session={session}
                  binding={session.platformBinding}
                  disabled={disabled}
                  pendingDraftCount={pendingDrafts.length}
                  onReviewDrafts={openDraftReview}
                />
              )}
              {commandProgress && (
                <PluginCommandProgress progress={commandProgress} onCancel={cancelPluginCommand} />
              )}
              <ExternalAgentExtensionUi chatSessionId={session?.id} link={externalSessionLink}>
                <ComposerInner
                  externalSessionLink={externalSessionLink}
                  session={session}
                  videoRoute={videoRoute}
                  imageInput={imageInput}
                  status={promptStatus}
                  canResume={unifiedResume.canResume}
                  onResume={unifiedResume.requestResume}
                  disabled={disabled}
                  onSubmit={handleSubmit}
                  attachmentCitations={attachmentCitations}
                  onStop={commandProgress ? cancelPluginCommand : onStop}
                  {...(onStopAndSend && !commandProgress ? { onStopAndSend } : {})}
                  commandRunning={!!commandProgress}
                  onCommand={handleSlashCommand}
                  onSubmitMemory={handleMemorySubmit}
                  onSubmitShell={handleBashSubmit}
                  onOpenCheatsheet={() => setCheatsheetOpen(true)}
                  onOpenSettings={onOpenSettings}
                  pendingDraftCount={session?.platformBinding ? pendingDrafts.length : 0}
                  onReviewDrafts={openDraftReview}
                  handleRef={ref}
                  placeholder={
                    session?.platformBinding
                      ? tPlatform("destination", {
                          platform: tPlatformName.has(session.platformBinding.platform)
                            ? tPlatformName(session.platformBinding.platform)
                            : session.platformBinding.platform,
                          destination: session.title ?? session.platformBinding.conversationKey,
                        })
                      : placeholder
                  }
                  disabledPlaceholder={disabledPlaceholder}
                  welcomeNotice={welcomeNotice}
                  voiceInMore={welcomeMore !== undefined}
                  sharedTextareaRef={sharedTextareaRef}
                  workflowMention={workflowMention}
                  routing={routing}
                  placeholderHints={placeholderHints}
                  compactLayout={compactLayout}
                  skin={skin}
                  runStatus={runStatus}
                  workNotice={workNoticeDeck}
                  hasWorkRecovery={unifiedResume.hasWorkRecovery}
                  workRecoveryConfirming={unifiedResume.confirming}
                  onCancelWorkRecoveryConfirm={unifiedResume.cancelConfirm}
                  decisionDeck={decisionDeck}
                  toolbar={
                    // The skin decides WHERE the status row sits. `detached` keeps
                    // it below the box (today's desktop default); every other
                    // arrangement puts it inside, and the toolbar itself decides
                    // how much of the roster is spelled out vs. folded.
                    toolbarInBox ? (
                      <BottomToolbar
                        session={session ?? null}
                        status={status}
                        variant={
                          skin.toolbarLayout === "detached" ? "embedded" : skin.toolbarLayout
                        }
                        onOpenProviderSettings={openProviderSettings}
                        welcomeMore={toolbarWelcomeMore}
                        holdMoreOpen={welcomeVoiceListening}
                        engineHidden={engineHidden}
                        modelNotice={modelNotice}
                      />
                    ) : null
                  }
                />
              </ExternalAgentExtensionUi>
              {toolbarInBox ? null : (
                <BottomToolbar
                  session={session ?? null}
                  status={status}
                  onOpenProviderSettings={openProviderSettings}
                  welcomeMore={toolbarWelcomeMore}
                  holdMoreOpen={welcomeVoiceListening}
                  engineHidden={engineHidden}
                  modelNotice={modelNotice}
                />
              )}
              <HelperHints onOpenCheatsheet={() => setCheatsheetOpen(true)} />
            </StagedAttachmentsProvider>
          </PromptInputProvider>
        </TooltipProvider>
      </div>

      <ComposerCheatsheet open={cheatsheetOpen} onOpenChange={setCheatsheetOpen} />

      {/* Draft review dialog — shown when the session has pending connector drafts */}
      <DraftReviewDialog
        open={draftDialogOpen}
        onOpenChange={setDraftDialogOpen}
        drafts={pendingDrafts}
      />

      <OversizeAttachmentDialog request={oversizeConfirm} />
    </div>
  )
})

/**
 * Memoized: a chat pane re-renders on streamed tokens and run status, and the
 * Composer re-rendered with it — `ComposerInner`'s ~3,000 lines and the
 * toolbar's layout reads — though nothing it was given had changed. Its own
 * state and store subscriptions still update it.
 */
export const Composer = memo(ComposerWithRef)
