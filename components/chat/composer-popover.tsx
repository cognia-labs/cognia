"use client"

// Inline popover anchored above the chat composer textarea. Renders one of
// three lists depending on the trigger kind: slash command, file/folder, or
// memory scope picker. Bash mode renders a single informational row.
//
// The composer keeps the textarea focused at all times, so this component
// exposes an imperative ref (`navigate`, `confirm`) that the composer's
// onKeyDown handler calls in response to ArrowUp/Down/Enter/Tab/Escape.
// Mouse interactions (click) work through the regular onMouseDown/onClick
// handlers.
//
// Because focus never leaves the field, the list follows the W3C APG
// combobox/listbox pattern for assistive tech: the rows are a `listbox` of
// `option`s, and the focused field (the composer's textarea via `inputRef`, or
// the `/` panel's own search box) carries `aria-controls`, `aria-autocomplete`
// and `aria-activedescendant` naming the highlighted option while the list is
// on screen. The textarea keeps its `textbox` role: ARIA 1.2 allows both
// attributes there, and a multi-line field is not a combobox.

import { openChatDocument } from "@/lib/artifacts/open-chat-document"
import { cloudDocumentTargetFromRef } from "@/lib/docs-providers/document-url"
import {
  useCallback,
  useDeferredValue,
  forwardRef,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react"
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual"
import { useTranslations } from "next-intl"
import {
  ActivityIcon,
  AtSignIcon,
  BlocksIcon,
  BookMarkedIcon,
  BoxIcon,
  CloudIcon,
  CloudOffIcon,
  BrainIcon,
  CircleDotIcon,
  CircleHelpIcon,
  ClipboardListIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  DatabaseIcon,
  FileCode2Icon,
  GitBranchIcon,
  FileIcon,
  HistoryIcon,
  ListFilterIcon,
  ListPlusIcon,
  MessageCircleMoreIcon,
  MessagesSquareIcon,
  MessageSquareTextIcon,
  PinIcon,
  PinOffIcon,
  Repeat2Icon,
  SearchIcon,
  SearchXIcon,
  Settings2Icon,
  SparklesIcon,
  SplineIcon,
  SheetIcon,
  ShapesIcon,
  SquareChevronRightIcon,
  SquareTerminalIcon,
  TableIcon,
  TargetIcon,
  TerminalIcon,
  TextCursorInputIcon,
  UserRoundIcon,
  UserRoundPenIcon,
  WandSparklesIcon,
  PenLineIcon,
  XIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { isWorkspaceSearchReachable, searchWorkspace } from "@/lib/files/workspace-search"
import { useRemoteDocSearch } from "@/hooks/chat/use-remote-doc-search"
import { useEntityMentionSearch } from "@/hooks/chat/use-entity-mention-search"
import {
  ENTITY_MENTION_MAX_PAGES,
  HISTORY_PERIODS,
  referenceSessionTitle,
  type EntityMentionCandidate,
  type EntityMentionContext,
  type EntityMentionCoverage,
  type EntityMentionRefinementKind,
  type HistoryPeriod,
  type HistorySpeaker,
} from "@/lib/chat/mentions/entity-sources"
import type { RemoteDocRef } from "@/lib/docs-providers"
import type { WorkspaceEntry } from "@/lib/files/types"
import type { SlashCommand } from "@/lib/slash-commands/builtin"
import type { Character, SystemPromptPreset } from "@cognia/agent-config-types"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import type { SkillMentionTarget } from "@/hooks/chat/use-mentionable-skills"
import { fuzzyFilterSort, fuzzyFilterSortRanked } from "@/lib/chat/completion/fuzzy-match"
import { MatchHighlight } from "@/components/chat/completion/match-highlight"
import {
  orderedCommandsForEmptyQuery,
  slashGroupLabel,
  type SlashGroup,
} from "./composer-popover-groups"
import { FileTypeIcon } from "@/components/shared/file-type-icon"
import { cn } from "@/lib/utils"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import { commandArgumentOptions, hasSlashCompletion } from "./composer/slash-completion"
import {
  COMPOSER_MEMORY_TARGETS,
  isMemoryTargetAvailable,
  memoryFilesUnavailableKey,
  type MemoryFilesAccess,
  memoryTargetKey,
  type ComposerMemoryTarget,
} from "@/lib/chat/memory-target"
import { loggers } from "@cognia/logging"
import {
  AgentMentionRow,
  SubagentMentionRow,
  filterSubagents,
  filterTeamMembers,
} from "@/components/squads/agent-mention-picker"
import type { MentionTarget } from "@/lib/squads/runtime-targets"
import type { AgentRuntimeDescriptor } from "@/lib/ai/agent/runtime-catalog/types"
import type { RouteLane } from "@/lib/chat/turn-route/types"
import type { RouteOption } from "@/hooks/chat/use-route-targets"
import type { SubagentMentionTarget } from "@/lib/chat/mentions/agent-targets"

import type { ShellCompletion } from "@/lib/shell-intelligence/types"
import { ShellCompletionRow } from "./composer/shell-completion-row"
import {
  COMPOSER_POPOVER_COLLISION_PADDING,
  COMPOSER_POPOVER_FIT_CLASS,
  resolveComposerPopoverBoundary,
} from "./composer/composer-popover-boundary"

import type { ComposerTrigger, MentionableWorkflowElement, TriggerKind } from "./composer-trigger"
import type { OfferedChatTemplate } from "@/lib/chat/template/template"
import type { EntitySelectionKind } from "@cognia/plugin-contract/types/artifact/artifact"

export type PopoverItem =
  | {
      kind: "slash"
      command: SlashCommand
      /** Matched indices in the command name (non-empty query only). */
      positions?: number[]
      /** Section tag for the empty-query grouped view. */
      group?: SlashGroup
    }
  | {
      kind: "slashArgument"
      command: SlashCommand
      value: string
      replaceStart: number
      replaceEnd: number
    }
  | { kind: "file"; entry: WorkspaceEntry }
  | {
      kind: "memory"
      target: ComposerMemoryTarget
      preview: string
      /** False when this window can't perform this write (see `MemoryFilesAccess`). */
      available: boolean
      /** The `chat.composer.memory` key saying why, when unavailable. */
      unavailableKey?: "desktopOnly" | "remoteHost"
    }
  /**
   * A route target: `@claude`, `@codex` or a Squad member. Offered only for
   * the message's LEADING token, where it routes the turn to that runtime
   * (`lib/chat/turn-route/`); `lane` is where it would run right now, and a
   * lane that cannot run renders the row dimmed with the reason.
   */
  | {
      kind: "agent"
      target: MentionTarget
      lane?: RouteLane
      descriptor?: AgentRuntimeDescriptor
    }
  | { kind: "subagent"; target: SubagentMentionTarget }
  /**
   * One member of the character team this session belongs to.
   *
   * Deliberately NOT projected onto `subagent`. The two insert different
   * text for different routers: a subagent pick writes its slugified
   * `handle` and hands the whole turn to that agent, while a member pick
   * writes the character NAME, which is the token
   * `lib/ai/agent/team/chat-router.ts:parseMentions` matches to pick who answers.
   * Collapsing them would make one of the two silently stop routing.
   */
  | { kind: "member"; target: Character; role?: string }
  | { kind: "skill"; skill: SkillMentionTarget }
  | { kind: "preset"; preset: SystemPromptPreset }
  /**
   * A saved chat template. Its own kind rather than a projected `SlashCommand`
   * on purpose: a command's body goes through `applyTemplate`, whose `$1` /
   * `$ARGUMENTS` pass would eat a literal `$1` in a template body. The two
   * argument syntaxes are deliberately kept from crossing.
   */
  | { kind: "chatTemplate"; template: OfferedChatTemplate }
  | { kind: "wfElement"; element: MentionableWorkflowElement }
  | {
      kind: "doc"
      /** Owning `DocsProvider.id`, so the pick handler can resolve the fetcher. */
      providerId: string
      /** Connector account the fetch must run as. */
      connectorAccountId: string
      doc: RemoteDocRef
    }
  /**
   * A first-party record reached through `@memory:` / `@issue:` / `@plan:` /
   * `@chat:` / `@artifact:`. Carries only the picker row — the body is read on
   * pick, not on every keystroke of the search.
   *
   * `mode: "text"` is the row taken the other way — ⌥↵ or its insert button —
   * which puts `candidate.insertText` in the draft instead of staging a chip.
   * Only a candidate that carries `insertText` is ever picked that way.
   */
  | { kind: "entity"; candidate: EntityMentionCandidate; mode?: "text" }
  /**
   * A `!`-mode shell completion. Carries the whole candidate (including the
   * span it replaces) rather than a label, because acceptance rewrites a
   * specific range of the line — which is not always the token the popover
   * anchored on, once a pipeline is involved.
   */
  | { kind: "shell"; completion: ShellCompletion }

export interface ComposerPopoverConfirmOptions {
  /**
   * Take the row its second way when it has one (⌥↵): a record that carries
   * `insertText` goes into the draft as text. A row with no second way is
   * picked as usual, so the modifier never turns a working Enter into nothing.
   */
  alternate?: boolean
}

export interface ComposerPopoverHandle {
  /** Move the highlighted index by `delta` (-1 for up, +1 for down). */
  navigate: (delta: number) => void
  /** Confirm the highlighted item — returns true if a pick happened. */
  confirm: (options?: ComposerPopoverConfirmOptions) => boolean
  /**
   * The list on screen does not answer the current query yet. A confirm key
   * pressed now belongs to the panel: it neither picks a row from the previous
   * answer nor sends the message.
   */
  isPending: () => boolean
}

/** The row taken as text, or null when it has no text to give. */
/**
 * Two item-less file lists that would render identically — the synchronous
 * "cannot search" verdicts, which carry only a message.
 */
function isSameStaticList(prev: ItemList | null, next: ItemList): boolean {
  return (
    prev !== null &&
    prev.items.length === 0 &&
    next.items.length === 0 &&
    prev.loading === next.loading &&
    prev.error === next.error &&
    prev.emptyMessage === next.emptyMessage
  )
}

export function insertTextPick(item: PopoverItem): PopoverItem | null {
  return item.kind === "entity" && item.candidate.insertText ? { ...item, mode: "text" } : null
}

interface Props {
  /** When null, the popover is closed. */
  trigger: ComposerTrigger | null
  /** Workspace root for the @file search. Required for file mode to work. */
  cwd: string | null | undefined
  /** Slash commands available right now (built-in + scanned custom). */
  slashCommands: SlashCommand[]
  /** Anchor element — typically the composer container. */
  anchor: HTMLElement | null
  /**
   * The field that keeps focus while the panel is open — the composer's
   * textarea. While the list is on screen the panel writes the listbox
   * relation onto it (`aria-controls`, `aria-autocomplete="list"` and, while
   * the highlighted row is in the DOM, `aria-activedescendant`), and takes it
   * off again when the list goes away, so a screen reader hears the row ↑/↓
   * moves to. Without it only the `/` panel's own search box carries it.
   */
  inputRef?: RefObject<HTMLElement | null>
  /**
   * Route targets with their live lanes (`useRouteTargets`). The composer
   * passes them only while the `@` being completed is the message's LEADING
   * token — the one position the send path reads a route from — so a `@codex`
   * typed mid-sentence is never offered as something that would route. They
   * lead the panel, under "Runtimes" and "Squad members".
   */
  routeOptions?: readonly RouteOption[]
  /**
   * Subagents mentionable in the GENERAL chat composer (combined `@` mode).
   * When non-empty, the `@file` panel prepends an "Agents" section with these,
   * above the workspace file results. Empty / undefined in file-only
   * composers.
   */
  chatAgents?: readonly SubagentMentionTarget[]
  /**
   * Members of the character team this session belongs to.
   *
   * When non-empty, the `@` panel opens with a "Members" section above the
   * agents and files. Before this, a team room had no `@` completion at all on
   * desktop: `parseMentions` still routed a typed `@Name`, but you had to
   * remember and spell the character name, and the only affordance was the `@`
   * button on each row of the members panel. Empty outside a team session.
   */
  teamMembers?: readonly Character[]
  /** `characterId` to that member's role in THIS team ("Critic"). Display only. */
  teamMemberRoleById?: ReadonlyMap<string, string>
  /**
   * Enabled skills surfaced by the `@skill:` namespaced mention. Picking one
   * ENABLES it for the session (no text inserted) — see `composer.tsx`'s
   * `onPickPopoverItem`. Empty / undefined outside the general chat composer.
   */
  chatSkills?: readonly SkillMentionTarget[]
  /**
   * Prompt presets surfaced by the `@preset:` namespaced mention. Picking one
   * APPLIES it to the active session (system prompt + model + … ; no text
   * inserted). Empty / undefined outside the general chat composer.
   */
  chatPresets?: readonly SystemPromptPreset[]
  /**
   * Workflow graph elements surfaced by the workflow composer's `@` / `@node:`
   * / `@edge:` mentions. Picking one stages a reference chip (no text inserted)
   * — see `composer.tsx`'s `onPickPopoverItem`. Empty / undefined outside the
   * workflow-editor composer.
   */
  workflowElements?: readonly MentionableWorkflowElement[]
  /**
   * Fired when the highlighted row changes to (or away from) a workflow
   * element — the workflow composer maps this to a transient canvas highlight
   * so arrowing through the picker pulses the matching node.
   */
  onHighlightElement?: (element: MentionableWorkflowElement | null) => void
  /**
   * Where the composer sits, so the entity sources can scope their reads to
   * this workspace and exclude the conversation being composed in. Undefined
   * outside the general chat composer, which leaves every source unscoped.
   */
  entityContext?: EntityMentionContext
  /**
   * Whether the two `#` file rows can write the instruction files the
   * conversation's turns load (`resolveMemoryFilesAccess`). Defaults to
   * unavailable, so a surface that does not say never offers a file write.
   */
  memoryFilesAccess?: MemoryFilesAccess
  /** Recently-used command names (newest first) for the empty-query view. */
  recentCommands?: readonly string[]
  /** Pinned command names (pin order) for the empty-query view + pin toggles. */
  pinnedCommands?: readonly string[]
  /** Toggle a command's pinned state from a row's pin button. */
  onTogglePin?: (name: string) => void
  /** Called when the user picks an item. */
  /** Saved chat templates, offered in their own section of the `/` menu. */
  chatTemplates?: OfferedChatTemplate[]
  onPick: (item: PopoverItem) => void
  /** Called when the user dismisses the popover (Escape / outside click). */
  onDismiss: () => void
  /**
   * `!`-mode completions for the shell line, already ranked. The popover only
   * renders them: what to offer, and whether the client can offer anything at
   * all, is decided by `useShellIntelligence`.
   */
  shellCompletions?: readonly ShellCompletion[]
  /**
   * What to say when there are no completions — "no match" and "this client
   * has no Host to ask" are different answers and the empty list looks
   * identical for both.
   */
  shellEmptyMessage?: string
}

interface ItemList {
  items: PopoverItem[]
  loading: boolean
  error: string | null
  emptyMessage: string
  /**
   * The rows on screen answer an earlier query than the one typed. They stay
   * visible (no flicker per keystroke), but the keyboard cannot confirm them,
   * and Enter must not fall through to sending while the answer is on its way.
   */
  pending?: boolean
}

/**
 * What the focused field says about the panel's list: which listbox it
 * controls and which option is active. Null when no list is on screen.
 */
interface ListboxRelation {
  listboxId: string
  /** The highlighted option's id — only while that row is in the DOM. */
  activeOptionId: string | null
}

/** The id of the option that renders `displayList.items[index]`. */
function optionIdOf(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`
}

function syncAttribute(el: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name)
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value)
  }
}

/**
 * Write `relation` onto a field that keeps focus while the list is open, or
 * clear it. The field is owned by React elsewhere (the composer's textarea) or
 * mounts on its own schedule (the `/` search box), so the attributes are set
 * imperatively; React never declares them on either, so it never fights this.
 * Only a changed value touches the DOM: the rows report on every commit.
 */
function applyListboxRelation(
  field: HTMLElement | null | undefined,
  relation: ListboxRelation | null
): void {
  if (!field) return
  syncAttribute(field, "aria-controls", relation?.listboxId ?? null)
  syncAttribute(field, "aria-autocomplete", relation ? "list" : null)
  syncAttribute(field, "aria-activedescendant", relation?.activeOptionId ?? null)
}

/**
 * The composer's completion panel (`@`, `/`, `#`, `!`, `@lark:` …).
 *
 * Mounted only while a trigger is open. The panel's body holds its searches
 * (remote documents, entity mentions, workspace files), the list it derives
 * and a virtualizer: about twenty hooks, and the composer re-renders on every
 * keystroke. Rendered unconditionally, all of them ran for every character
 * typed with no panel in sight. With no trigger there is nothing to complete
 * and nothing to fade out (the closed panel had no items to show), so the
 * shell returns before any of them. The handle the composer drives with ↑/↓,
 * Tab and Enter exists exactly while the panel does; the composer only calls
 * it with a trigger open.
 */
export const ComposerPopover = memo(
  forwardRef<ComposerPopoverHandle, Props>(function ComposerPopover(props, ref) {
    if (!props.trigger) return null
    return <ComposerPopoverPanel ref={ref} {...props} />
  })
)

const ComposerPopoverPanel = forwardRef<ComposerPopoverHandle, Props>(function ComposerPopoverPanel(
  {
    trigger,
    cwd,
    slashCommands,
    anchor,
    inputRef,
    routeOptions,
    chatAgents,
    teamMembers,
    teamMemberRoleById,
    chatSkills,
    chatPresets,
    chatTemplates,
    workflowElements,
    entityContext,
    onHighlightElement,
    recentCommands,
    pinnedCommands,
    onTogglePin,
    onPick,
    onDismiss,
    shellCompletions,
    shellEmptyMessage,
    memoryFilesAccess = "desktop-only",
  },
  ref
) {
  const t = useTranslations("chat.composer.popover")
  const tMemory = useTranslations("chat.composer.memory")
  const tAgent = useTranslations("agentTeamsWorkspace.chat.composer")
  const tDocs = useTranslations("docsProviders")

  // Remote documents (`@lark:` / `@gdoc:`). The hook is called unconditionally
  // — it no-ops with a null namespace — because hooks cannot be conditional and
  // the trigger kind changes on every keystroke.
  const docSearch = useRemoteDocSearch({
    namespace: trigger?.kind === "doc" ? (trigger.namespace ?? null) : null,
    query: trigger?.kind === "doc" ? trigger.query : "",
  })
  // What the person narrowed a history list to (`@msg:` / `@prompt:` / `^`),
  // kept for one picking session: a new `@` token or another namespace starts
  // from the whole list, and a changed query from its first page. Derived
  // from a keyed state rather than reset in an effect, so a stale narrowing
  // never reaches one search before the reset lands.
  const entityNamespace = trigger?.kind === "entity" ? (trigger.namespace ?? null) : null
  const entityQuery = trigger?.kind === "entity" ? trigger.query.trim() : ""
  const refineSession = `${trigger?.tokenStart ?? ""}\u0000${entityNamespace ?? ""}`
  const [refineState, setRefineState] = useState<EntityRefineState>(() => ({
    session: refineSession,
    query: entityQuery,
    refine: NO_ENTITY_REFINE,
    pages: 1,
  }))
  const entityRefine = refineState.session === refineSession ? refineState.refine : NO_ENTITY_REFINE
  const entityPages =
    refineState.session === refineSession && refineState.query === entityQuery
      ? refineState.pages
      : 1
  // Local records (`@memory:` / `@issue:` / …). Same unconditional-call reason
  // as `docSearch` above: the trigger kind changes on every keystroke and hooks
  // cannot be conditional, so a null namespace is the "inactive" signal.
  const entitySearch = useEntityMentionSearch({
    namespace: entityNamespace,
    query: trigger?.kind === "entity" ? trigger.query : "",
    context: entityContext ?? {},
    refine: {
      ...(entityRefine.source ? { sourceSessionId: entityRefine.source.id } : {}),
      ...(entityRefine.speaker ? { speaker: entityRefine.speaker } : {}),
      ...(entityRefine.period ? { period: entityRefine.period } : {}),
      pages: entityPages,
    },
  })
  // Each change starts the list from its first page, and hands the keyboard
  // back to the draft, where ↑/↓ and Enter work the list.
  const narrowEntities = useCallback(
    (change: Partial<EntityPanelRefine>) => {
      setRefineState((prev) => ({
        session: refineSession,
        query: entityQuery,
        refine: { ...(prev.session === refineSession ? prev.refine : NO_ENTITY_REFINE), ...change },
        pages: 1,
      }))
      inputRef?.current?.focus()
    },
    [entityQuery, inputRef, refineSession]
  )
  const showMoreEntities = useCallback(() => {
    setRefineState((prev) => {
      const same = prev.session === refineSession
      const pages = same && prev.query === entityQuery ? prev.pages : 1
      return {
        session: refineSession,
        query: entityQuery,
        refine: same ? prev.refine : NO_ENTITY_REFINE,
        pages: Math.min(pages + 1, ENTITY_MENTION_MAX_PAGES),
      }
    })
  }, [entityQuery, refineSession])
  // Narrow to the conversation a row came from. A `@msg:` row is titled by
  // it; the others are titled by what they hold, so the chip asks for the
  // conversation's title once.
  const entityContextProjectId = entityContext?.projectId
  const entityContextSessionId = entityContext?.sessionId
  const narrowToSource = useCallback(
    (item: PopoverItem) => {
      if (item.kind !== "entity" || !item.candidate.sourceSessionId) return
      const id = item.candidate.sourceSessionId
      const known = item.candidate.entityKind === "message" ? item.candidate.title : undefined
      narrowEntities({ source: { id, ...(known ? { title: known } : {}) } })
      if (known) return
      void referenceSessionTitle(id, {
        projectId: entityContextProjectId,
        sessionId: entityContextSessionId,
      })
        .then((title) => {
          if (!title) return
          setRefineState((prev) =>
            prev.refine.source?.id === id
              ? { ...prev, refine: { ...prev.refine, source: { id, title } } }
              : prev
          )
        })
        .catch(() => undefined)
    },
    [entityContextProjectId, entityContextSessionId, narrowEntities]
  )
  const offersSourceScope =
    trigger?.kind === "entity" &&
    entitySearch.refinements.includes("source") &&
    !entityRefine.source
  const [highlight, setHighlight] = useState(0)
  const [slashSearch, setSlashSearch] = useState<string | null>(null)
  // The async file-search produces an `ItemList` over time; for slash, memory
  // and bash kinds we derive the list synchronously below. The combined view
  // is `displayList`.
  const [fileList, setFileList] = useState<ItemList | null>(null)

  // Reset highlight to 0 every time a new trigger opens. The state lives in
  // React because the user can navigate it; resetting it is a legit
  // side-effect of the trigger identity changing.
  const triggerKind = trigger?.kind
  const triggerStart = trigger?.tokenStart
  const slashQuery =
    trigger?.kind === "slash" ? (slashSearch ?? trigger.argumentQuery ?? trigger.query) : ""
  const deferredSlashQuery = useDeferredValue(slashQuery)
  useEffect(() => {
    if (triggerKind !== undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHighlight(0)
      setSlashSearch(null)
    }
  }, [triggerKind, triggerStart])

  // File mode: debounced workspace search (the only async kind). All
  // setState calls below are intentional async boundaries — eslint's
  // set-state-in-effect rule guards against using effects to mirror state,
  // which isn't what's happening here.
  const fileQuery = trigger?.kind === "file" ? trigger.query : null
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (fileQuery === null) {
      setFileList(null)
      return
    }
    // The two synchronous verdicts below re-run whenever `t` changes identity
    // (a locale switch), and a fresh-but-equal object would re-render the
    // panel for nothing — or, with a translator that is new every render,
    // forever. Publish only a list that actually differs.
    const publishStatic = (next: ItemList) =>
      setFileList((prev) => (isSameStaticList(prev, next) ? prev : next))
    if (!isWorkspaceSearchReachable()) {
      // Intentional dormancy (project rule 7, UI axis): a plain browser with no
      // paired host cannot search files, and the panel says so rather than
      // leaking `WebStubTransport`'s "tauri-only command from web mode: …".
      // Not an `error`, because the combined `@` panel suppresses errors when
      // agents are showing — this must survive as the files section's message.
      publishStatic({
        items: [],
        loading: false,
        error: null,
        emptyMessage: t("workspaceUnreachable"),
      })
      return
    }
    if (!cwd) {
      publishStatic({
        items: [],
        loading: false,
        error: t("workspaceMissing"),
        emptyMessage: "",
      })
      return
    }
    const q = fileQuery
    // A query can recur in a different workspace or after a newer request.
    // Only this effect lifetime may publish its response, including failures.
    let cancelled = false
    setFileList({ items: [], loading: true, error: null, emptyMessage: "" })
    const handle = window.setTimeout(() => {
      searchWorkspace(cwd, q, 50)
        .then((entries) => {
          if (cancelled) return
          setFileList({
            items: entries.map((entry) => ({ kind: "file" as const, entry })),
            loading: false,
            error: null,
            emptyMessage: q ? t("noFiles", { query: q }) : t("workspaceEmpty"),
          })
        })
        .catch((err) => {
          if (cancelled) return
          loggers.chat.warn("composer file search failed", {
            err: err instanceof Error ? err.message : String(err),
            cwd,
            query: q,
          })
          setFileList({
            items: [],
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            emptyMessage: "",
          })
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [fileQuery, cwd, t])
  /* eslint-enable react-hooks/set-state-in-effect */

  const displayList: ItemList = useMemo(() => {
    if (!trigger) {
      return { items: [], loading: false, error: null, emptyMessage: "" }
    }
    if (trigger.kind === "slash") {
      const query = deferredSlashQuery.trim()
      const command = slashCommands.find((candidate) => candidate.name === trigger.query)
      const argumentOptions = commandArgumentOptions(command)
      if (
        command &&
        argumentOptions.length > 0 &&
        trigger.argumentQuery !== undefined &&
        trigger.argumentStart !== undefined &&
        trigger.argumentEnd !== undefined
      ) {
        // Argument option sets are intentionally tiny and selection correctness
        // matters more than deferral here: a quick "p" → Enter must never
        // confirm an option from the previous empty-query frame.
        const items = fuzzyFilterSort(argumentOptions, slashQuery, (value) => value).map(
          (value) => ({
            kind: "slashArgument" as const,
            command,
            value,
            replaceStart: trigger.argumentStart as number,
            replaceEnd: trigger.argumentEnd as number,
          })
        )
        return {
          items,
          loading: false,
          error: null,
          emptyMessage: t("noArgumentMatches", { query: slashQuery }),
        }
      }
      // Empty query → grouped view: Pinned → Recent → per-category, each with a
      // section header. Non-empty → flat fuzzy-ranked list with matched-char
      // highlight (ranking wins; grouping would fight the relevance order).
      const commandItems: PopoverItem[] =
        query === ""
          ? orderedCommandsForEmptyQuery(
              slashCommands,
              recentCommands ?? [],
              pinnedCommands ?? []
            ).map(({ command, group }) => ({ kind: "slash" as const, command, group }))
          : fuzzyFilterSortRanked(slashCommands, deferredSlashQuery, (c) => c.name, {
              secondaryText: (c) => c.description,
            }).map(({ item, positions }) => ({
              kind: "slash" as const,
              command: item,
              positions,
            }))
      // Templates come last and always as their own block, never interleaved
      // with commands: picking one INSERTS a message body, where picking a
      // command drops `/name` in for you to review. Two different outcomes from
      // one list is exactly the sort of thing that gets clicked by mistake.
      const templateItems: PopoverItem[] = (chatTemplates ?? [])
        .filter(
          (template) =>
            query === "" ||
            template.name.toLocaleLowerCase().includes(deferredSlashQuery.toLocaleLowerCase())
        )
        .map((template) => ({ kind: "chatTemplate" as const, template }))
      const items: PopoverItem[] = [...commandItems, ...templateItems]
      return {
        items,
        loading: false,
        error: null,
        emptyMessage:
          slashCommands.length === 0
            ? t("noCommands")
            : t("noCommandMatches", { query: deferredSlashQuery }),
      }
    }
    if (trigger.kind === "memory") {
      const preview = trigger.query.trim() || tMemory("emptyPreview")
      // Four destinations: the two ADR-0069 long-term store scopes (all
      // platforms) then the two CLAUDE.md file scopes (desktop only). `#` used
      // to reach only the files, so there was no way to put a fact where
      // `/remember` puts it and `/memory list` reads it.
      return {
        items: COMPOSER_MEMORY_TARGETS.map((target) => ({
          kind: "memory" as const,
          target,
          preview,
          available: isMemoryTargetAvailable(target, memoryFilesAccess),
          ...(isMemoryTargetAvailable(target, memoryFilesAccess)
            ? {}
            : { unavailableKey: memoryFilesUnavailableKey(memoryFilesAccess) ?? "desktopOnly" }),
        })),
        loading: false,
        error: null,
        emptyMessage: "",
      }
    }
    if (trigger.kind === "bash") {
      return {
        items: (shellCompletions ?? []).map((completion) => ({
          kind: "shell" as const,
          completion,
        })),
        loading: false,
        error: null,
        emptyMessage: shellEmptyMessage ?? "",
      }
    }
    if (trigger.kind === "skill") {
      const list = chatSkills ?? []
      const filtered = fuzzyFilterSort(list, trigger.query, (s) => s.name, {
        secondaryText: (s) => s.description ?? "",
      })
      return {
        items: filtered.map((skill) => ({ kind: "skill" as const, skill })),
        loading: false,
        error: null,
        emptyMessage:
          list.length === 0 ? t("noSkills") : t("noSkillMatches", { query: trigger.query }),
      }
    }
    if (trigger.kind === "preset") {
      const list = chatPresets ?? []
      const filtered = fuzzyFilterSort(list, trigger.query, (p) => p.name, {
        secondaryText: (p) => p.description ?? "",
      })
      return {
        items: filtered.map((preset) => ({ kind: "preset" as const, preset })),
        loading: false,
        error: null,
        emptyMessage:
          list.length === 0 ? t("noPresets") : t("noPresetMatches", { query: trigger.query }),
      }
    }
    if (trigger.kind === "doc") {
      if (!docSearch.provider) {
        return { items: [], loading: false, error: null, emptyMessage: "" }
      }
      if (!docSearch.hostSupported) {
        // Intentional dormancy (project rule 7, UI axis): say WHY, never show
        // an empty list that reads like "you have no documents". The reason is
        // per-host, not one flat "desktop only": a companion's paired host
        // holds these accounts and can open the document, which is a different
        // sentence from a standalone browser's dead end.
        const block = docSearch.reach.block
        return {
          items: [],
          loading: false,
          error: null,
          emptyMessage: block
            ? `${tDocs(`reach.block.${block}` as "reach.block.no-runtime")} ${tDocs(
                `reach.nextStep.${block}` as "reach.nextStep.no-runtime"
              )}`
            : "",
        }
      }
      const connectorAccountId = docSearch.connectorAccountId
      const items: PopoverItem[] = connectorAccountId
        ? docSearch.items
            .filter(
              (doc) =>
                !doc.accountBinding ||
                (doc.accountBinding.accountId === connectorAccountId &&
                  doc.accountBinding.authorizationEpoch ===
                    docSearch.accounts?.find((account) => account.id === connectorAccountId)
                      ?.authorizationEpoch)
            )
            .map((doc) => ({
              kind: "doc" as const,
              providerId: docSearch.provider!.id,
              connectorAccountId: doc.accountBinding?.accountId ?? connectorAccountId,
              doc,
            }))
        : []
      const empty = !connectorAccountId
        ? tDocs("picker.noAccount")
        : docSearch.error
          ? tDocs(`errors.${docSearch.error.code}`, docSearch.error.params ?? {})
          : !trigger.query.trim()
            ? tDocs(docSearch.linkOnly ? "picker.linkOnlyHint" : "picker.pasteHint")
            : tDocs("picker.noMatches", { query: trigger.query })
      return {
        items,
        loading: docSearch.loading,
        error: null,
        emptyMessage: empty,
      }
    }
    if (trigger.kind === "entity") {
      if (!entitySearch.source) {
        return { items: [], loading: false, error: null, emptyMessage: "" }
      }
      const kind = entitySearch.source.entityKind
      return {
        items: entitySearch.items.map((candidate) => ({ kind: "entity" as const, candidate })),
        loading: entitySearch.loading,
        pending: !entitySearch.settled,
        // A failed local read is an ERROR, not an empty result. Saying "no
        // matches" when the table could not be opened is the exact lie the
        // dormancy rule is about.
        error: entitySearch.error,
        emptyMessage: trigger.query.trim()
          ? t("noEntityMatches", { kind: t(`entityKinds.${kind}`), query: trigger.query })
          : t("noEntities", { kind: t(`entityKinds.${kind}`) }),
      }
    }
    if (trigger.kind === "subagent") {
      // `@agent:` — the subagent half of the combined `@` panel, on its own.
      const list = chatAgents ?? []
      return {
        items: filterSubagents(list, trigger.query).map((target) => ({
          kind: "subagent" as const,
          target,
        })),
        loading: false,
        error: null,
        emptyMessage:
          list.length === 0
            ? safeLookup(tAgent, "noAgents", "No agents available")
            : safeLookup(tAgent, "noMatches", `No agent matches "${trigger.query}"`, {
                query: trigger.query,
              }),
      }
    }
    if (trigger.kind === "wfNode" || trigger.kind === "wfEdge") {
      const wantType = trigger.kind === "wfNode" ? "node" : "edge"
      const list = (workflowElements ?? []).filter((el) => el.type === wantType)
      // Fuzzy over the pre-lowercased haystack (id + label + kind + endpoints).
      const filtered = fuzzyFilterSort(list, trigger.query, (el) => el.searchText)
      return {
        items: filtered.map((element) => ({ kind: "wfElement" as const, element })),
        loading: false,
        error: null,
        emptyMessage:
          list.length === 0
            ? wantType === "node"
              ? t("noWorkflowNodes")
              : t("noWorkflowEdges")
            : wantType === "node"
              ? t("noWorkflowNodeMatches", { query: trigger.query })
              : t("noWorkflowEdgeMatches", { query: trigger.query }),
      }
    }
    // file (and combined @ mode: subagents on top, then workspace files)
    const base = fileList ?? {
      items: [] as PopoverItem[],
      loading: true,
      error: null as string | null,
      emptyMessage: "",
    }
    // An explicit `@file:` means files and nothing else — that is the only
    // reason to type it over a bare `@`, which lists both.
    const filesOnly = trigger.namespace === "file:"
    // Route targets lead: at the message's first token, `@codex` / `@claude` /
    // a Squad member is what decides who answers, so it is the most
    // consequential thing this panel can insert there. Runtimes before Squad
    // members, the order the target list already has.
    const routeItems: PopoverItem[] =
      !filesOnly && routeOptions && routeOptions.length > 0
        ? fuzzyFilterSort(routeOptions, trigger.query, (option) => option.target.handle, {
            secondaryText: (option) => `${option.target.name} ${option.target.description}`,
          }).map(({ target, lane, descriptor }) => ({
            kind: "agent" as const,
            target,
            lane,
            ...(descriptor ? { descriptor } : {}),
          }))
        : []
    // Members lead. In a team room the overwhelmingly likely thing you want
    // after `@` is one of the people in it, and unlike a file or a subagent the
    // name has to be spelled exactly for `parseMentions` to route the turn.
    const memberItems: PopoverItem[] =
      !filesOnly && teamMembers && teamMembers.length > 0
        ? filterTeamMembers(teamMembers, trigger.query).map((target) => {
            const role = teamMemberRoleById?.get(target.id)
            return { kind: "member" as const, target, ...(role ? { role } : {}) }
          })
        : []
    const agentItems: PopoverItem[] =
      !filesOnly && chatAgents && chatAgents.length > 0
        ? filterSubagents(chatAgents, trigger.query).map((target) => ({
            kind: "subagent" as const,
            target,
          }))
        : []
    if (routeItems.length === 0 && memberItems.length === 0 && agentItems.length === 0) {
      return base
    }
    return {
      items: [...routeItems, ...memberItems, ...agentItems, ...base.items],
      loading: base.loading,
      // Agents are showing — never surface a file-search error (e.g. no
      // workspace in web mode) that would replace the whole list. Files just
      // don't appear in that case; the agent section still works.
      error: null,
      emptyMessage: base.emptyMessage,
    }
  }, [
    trigger,
    slashQuery,
    deferredSlashQuery,
    slashCommands,
    fileList,
    t,
    tMemory,
    memoryFilesAccess,
    tAgent,
    routeOptions,
    chatAgents,
    teamMembers,
    teamMemberRoleById,
    chatSkills,
    chatPresets,
    chatTemplates,
    workflowElements,
    recentCommands,
    pinnedCommands,
    docSearch,
    entitySearch,
    tDocs,
    shellCompletions,
    shellEmptyMessage,
  ])

  // A changed search result set should always start from its most relevant
  // command. Deferring the query keeps large plugin/custom registries from
  // blocking keystrokes while preserving deterministic keyboard selection.
  useEffect(() => {
    if (triggerKind === "slash") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHighlight(0)
    }
  }, [slashQuery, deferredSlashQuery, triggerKind])

  // Clamp the highlight whenever the visible list shrinks below it. The
  // updater form means the clamp is idempotent if it fires multiple times.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHighlight((h) =>
      displayList.items.length === 0 ? 0 : Math.min(Math.max(h, 0), displayList.items.length - 1)
    )
  }, [displayList.items.length])

  // Surface the highlighted workflow element to the composer so it can pulse
  // the matching node on the canvas. Fires with `null` when the highlight is on
  // a non-workflow row or the popover closes (the list empties → item is
  // undefined). No-op unless a workflow composer wired `onHighlightElement`.
  useEffect(() => {
    if (!onHighlightElement) return
    const item = displayList.items[highlight]
    onHighlightElement(item && item.kind === "wfElement" ? item.element : null)
  }, [highlight, displayList.items, onHighlightElement])

  const navigate = useCallback(
    (delta: number) => {
      setHighlight((h) => {
        if (displayList.items.length === 0) return h
        return (h + delta + displayList.items.length) % displayList.items.length
      })
    },
    [displayList.items.length]
  )
  const confirm = useCallback(
    (options?: ComposerPopoverConfirmOptions) => {
      if (displayList.pending) return false
      const item = displayList.items[highlight]
      if (!item) return false
      onPick((options?.alternate ? insertTextPick(item) : null) ?? item)
      return true
    },
    [displayList.items, displayList.pending, highlight, onPick]
  )
  const isPending = useCallback(() => Boolean(displayList.pending), [displayList.pending])
  // Stable, so the memoised rows do not re-render on every highlight move.
  const pickAsText = useCallback(
    (item: PopoverItem) => {
      const pick = insertTextPick(item)
      if (pick) onPick(pick)
    },
    [onPick]
  )
  // The footer names ⌥↵ only while a row can actually be taken that way.
  const offersInsertText = useMemo(
    () => displayList.items.some((item) => insertTextPick(item) !== null),
    [displayList.items]
  )

  useImperativeHandle(ref, () => ({ navigate, confirm, isPending }), [navigate, confirm, isPending])

  const title = useMemo(() => triggerTitle(trigger?.kind, t, tDocs), [trigger?.kind, t, tDocs])
  // `!` mode with nothing to say. The composer sends a blank `shellEmptyMessage`
  // when shell intelligence is switched off — no completions were looked up, so
  // "no completions" would be untrue — and the empty-state block would then
  // render a 7rem box holding an empty string. The `BashHint` below is the
  // whole panel in that case, which is what `!` mode was before this feature.
  const bashHintIsTheWholePanel =
    trigger?.kind === "bash" && !displayList.loading && !displayList.emptyMessage
  const argumentCommand =
    trigger?.kind === "slash" && trigger.argumentQuery !== undefined
      ? slashCommands.find((command) => command.name === trigger.query)
      : undefined
  const showingArgumentSuggestions =
    argumentCommand !== undefined && commandArgumentOptions(argumentCommand).length > 0
  // The panel is a COMPLETION surface: it belongs on screen only while there is
  // something left to pick. `hasSlashCompletion` is the shared verdict — the
  // composer gates ↑/↓/Tab/Enter on the same call, so a panel that is not
  // showing can never swallow a keystroke. See `slash-completion.ts`.
  const open = trigger !== null && anchor !== null && hasSlashCompletion(trigger, slashCommands)
  // O(1) pin lookups per row instead of a linear scan of pinnedCommands.
  const pinnedSet = useMemo(() => new Set(pinnedCommands ?? []), [pinnedCommands])
  // Hoisted out of the per-row header check so it isn't recomputed N times.
  // Members and route targets count as well as subagents: a team room can list
  // members and files with no subagent between them, and a direct chat can list
  // runtimes and files, and without a header the two run together.
  const hasMentionSections = useMemo(
    () =>
      displayList.items.some(
        (i) => i.kind === "subagent" || i.kind === "member" || i.kind === "agent"
      ),
    [displayList.items]
  )

  const collisionBoundary = useMemo(() => resolveComposerPopoverBoundary(anchor), [anchor])

  // The listbox relation (W3C APG combobox/listbox). The rows report the list
  // after every commit that could change what is rendered (see
  // `useReportListbox`), and on unmount report null; this writes the report
  // onto every field that keeps focus while the list is open. A closed panel
  // (Radix may keep the content mounted through its exit animation) states no
  // relation at all, so nothing lingers on the textarea after the list goes.
  const listboxId = useId()
  const listboxLabelId = `${listboxId}-label`
  const slashSearchRef = useRef<HTMLInputElement | null>(null)
  const relationRef = useRef<ListboxRelation | null>(null)
  const reportListbox = useCallback(
    (relation: ListboxRelation | null) => {
      const next = open ? relation : null
      relationRef.current = next
      applyListboxRelation(inputRef?.current, next)
      applyListboxRelation(slashSearchRef.current, next)
    },
    [inputRef, open]
  )
  // The `/` search box mounts and unmounts with the slash header, on its own
  // schedule; taking the last report on attach means it never depends on the
  // rows reporting again after it appears.
  const attachSlashSearch = useCallback((el: HTMLInputElement | null) => {
    slashSearchRef.current = el
    applyListboxRelation(el, relationRef.current)
  }, [])

  return (
    <Popover open={open} onOpenChange={(v) => (!v ? onDismiss() : undefined)}>
      {anchor ? <PopoverAnchor virtualRef={{ current: anchor }} /> : null}
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        // Bounded by the conversation area, not the whole viewport: with the
        // keyboard open the space above the composer is short, and the panel
        // used to run over the app header and behind the status bar. Radix
        // measures what fits between the composer and that boundary (floating-ui
        // also clips to the visual viewport) and publishes it as
        // `--radix-popover-content-available-height`; the panel caps itself
        // there and the list scrolls inside. See `composer-popover-boundary.ts`.
        collisionBoundary={collisionBoundary ?? undefined}
        collisionPadding={COMPOSER_POPOVER_COLLISION_PADDING}
        data-testid="composer-popover"
        // The command surface is a visual extension of the composer, so both
        // share the exact anchor width at every reading-column/container size.
        className={cn(
          "w-[var(--radix-popper-anchor-width)] overflow-hidden rounded-xl border-border/70 bg-popover/95 p-0 shadow-xl backdrop-blur-xl duration-200 ease-out motion-reduce:animate-none motion-reduce:duration-0",
          COMPOSER_POPOVER_FIT_CLASS
        )}
        // Don't steal focus from the textarea.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {trigger?.kind === "slash" ? (
          <div className="border-b bg-muted/20 p-2">
            <div className="flex h-10 items-center gap-2 rounded-lg border border-input/70 bg-background/80 px-3 shadow-xs transition-[border-color,box-shadow] duration-200 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20 motion-reduce:transition-none">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              {/* `aria-controls` / `aria-autocomplete` / `aria-activedescendant`
                  are written by `reportListbox`, not declared here: the active
                  option may be outside the windowed list's DOM, and only the
                  rows know when it is rendered. */}
              <input
                ref={attachSlashSearch}
                aria-label={
                  showingArgumentSuggestions && argumentCommand
                    ? t("searchArgumentsAria", { name: argumentCommand.name })
                    : t("searchAria")
                }
                autoComplete="off"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                onBlur={() => setSlashSearch(null)}
                onChange={(event) => setSlashSearch(event.currentTarget.value)}
                onFocus={() => setSlashSearch(trigger.argumentQuery ?? trigger.query)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault()
                    navigate(event.key === "ArrowDown" ? 1 : -1)
                    return
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    if (confirm()) event.preventDefault()
                    return
                  }
                  if (event.key === "Escape") {
                    // Radix owns Escape dismissal and emits one onOpenChange(false).
                    // Calling onDismiss here as well would double-fire the callback.
                    return
                  }
                }}
                placeholder={
                  showingArgumentSuggestions
                    ? t("searchArgumentsPlaceholder")
                    : t("searchPlaceholder")
                }
                spellCheck={false}
                type="search"
                value={slashQuery}
              />
              <KbdGroup aria-hidden className="hidden sm:inline-flex">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <Kbd>↵</Kbd>
              </KbdGroup>
            </div>
            <div className="flex items-center gap-2 px-1 pt-2 text-[11px] text-muted-foreground">
              {title.icon}
              <span id={listboxLabelId} className="font-medium">
                {showingArgumentSuggestions && argumentCommand
                  ? t("argumentTitle", { name: argumentCommand.name })
                  : title.label}
              </span>
              <span className="ml-auto tabular-nums">
                {t(showingArgumentSuggestions ? "suggestionCount" : "resultCount", {
                  count: displayList.items.length,
                })}
              </span>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 border-b bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            {title.icon}
            <span id={listboxLabelId} className="flex-1 truncate">
              {title.label}
            </span>
            {displayList.loading ? <span>{t("searchingShort")}</span> : null}
          </div>
        )}
        {trigger?.kind === "entity" && entitySearch.refinements.length > 0 ? (
          <EntityRefineBar
            kinds={entitySearch.refinements}
            refine={entityRefine}
            onChange={narrowEntities}
          />
        ) : null}
        {displayList.error ? (
          <div className="px-3 py-3 text-sm text-destructive">{displayList.error}</div>
        ) : displayList.items.length === 0 && !bashHintIsTheWholePanel ? (
          <div className="flex min-h-28 flex-col items-center justify-center gap-2 px-6 py-7 text-center text-sm text-muted-foreground">
            {!displayList.loading && trigger?.kind === "slash" ? (
              <span className="rounded-full bg-muted p-2">
                <SearchXIcon className="size-4" />
              </span>
            ) : null}
            <span>{displayList.loading ? t("searching") : displayList.emptyMessage}</span>
          </div>
        ) : (
          <PopoverRows
            items={displayList.items}
            highlight={highlight}
            setHighlight={setHighlight}
            hasMentionSections={hasMentionSections}
            t={t}
            pinnedSet={pinnedSet}
            onPick={onPick}
            onTogglePin={onTogglePin}
            onPickAsText={pickAsText}
            onNarrowToSource={offersSourceScope ? narrowToSource : undefined}
            sessionId={entityContext?.sessionId ?? undefined}
            listboxId={listboxId}
            listboxLabelId={listboxLabelId}
            onListboxRendered={reportListbox}
          />
        )}
        {trigger?.kind === "entity" &&
        entitySearch.settled &&
        entitySearch.more &&
        entityPages < ENTITY_MENTION_MAX_PAGES ? (
          <button
            type="button"
            className="flex w-full items-center justify-center gap-1.5 border-t px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground motion-reduce:transition-none"
            data-testid="composer-entity-more"
            // The draft keeps focus, so ↑/↓ go on working the longer list.
            onMouseDown={(event) => event.preventDefault()}
            onClick={showMoreEntities}
          >
            <ChevronDownIcon aria-hidden className="size-3.5" />
            {t("entityShowMore")}
          </button>
        ) : null}
        {trigger?.kind === "bash" ? <BashHint query={trigger.query} /> : null}
        {trigger?.kind === "entity" && entitySearch.reach === "device-copy" ? (
          <EntityDeviceCopyNotice />
        ) : null}
        {trigger?.kind === "entity" && entitySearch.settled && entitySearch.coverage ? (
          <EntityCoverageNotice
            coverage={entitySearch.coverage}
            more={entitySearch.more && entityPages < ENTITY_MENTION_MAX_PAGES}
          />
        ) : null}
        {trigger?.kind === "entity" && offersInsertText ? <EntityInsertHint /> : null}
        {trigger?.kind === "doc" && docSearch.hostSupported && docSearch.accounts?.length ? (
          <div className="flex items-center gap-2 border-t bg-muted/15 px-3 py-2 text-[11px] leading-4 text-muted-foreground">
            <span className="shrink-0">{tDocs("picker.accountLabel")}</span>
            {docSearch.accounts.length === 1 ? (
              <span className="truncate" data-testid="composer-doc-account">
                {docSearch.accounts[0].label}
              </span>
            ) : (
              <Select
                value={docSearch.connectorAccountId ?? undefined}
                onValueChange={docSearch.setAccountId}
              >
                <SelectTrigger
                  size="sm"
                  className="h-6 border-none bg-transparent px-1 text-[11px] shadow-none"
                  data-testid="composer-doc-account"
                  // The composer keeps the textarea focused; a mousedown here
                  // must not blur it and dismiss the popover before the click.
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {docSearch.accounts.map((account) => (
                    <SelectItem key={account.id} value={account.id}>
                      {account.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        ) : null}
        {trigger?.kind === "slash" || trigger?.kind === "skill" ? (
          // A tip, not a control: when the panel is capped short (keyboard
          // open) it steps aside and leaves its height to the list. The cap
          // switches it whole rather than clipping it to half a line: below
          // 18rem of room the `calc` goes negative and `max-height` clamps
          // to 0; above it the multiplier makes the cap effectively unbounded.
          <div
            data-slot="composer-popover-tip"
            className="shrink-0 overflow-hidden max-h-[calc((var(--radix-popover-content-available-height,100vh)-18rem)*100)]"
          >
            <div className="flex items-center gap-2 border-t bg-muted/15 px-3 py-2 text-[11px] leading-4 text-muted-foreground">
              {trigger.kind === "slash" ? (
                <ListPlusIcon className="size-3.5 shrink-0" />
              ) : (
                <SparklesIcon className="size-3.5 shrink-0" />
              )}
              <span>{t(trigger.kind === "slash" ? "multiCommandHint" : "multiSkillHint")}</span>
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
})

/**
 * One glyph per referenced record kind. A table rather than a switch because
 * `EntitySelectionKind` is the exhaustiveness anchor: adding a source fails to
 * compile here until it has an icon, which is the point.
 */
const ENTITY_ROW_ICONS: Record<EntitySelectionKind, typeof BrainIcon> = {
  memory: BrainIcon,
  issue: CircleDotIcon,
  plan: ClipboardListIcon,
  session: MessagesSquareIcon,
  // One message vs. a whole conversation: the plural glyph is `@chat:`, so the
  // singular one has to read as a single turn or the two rows look alike in a
  // list that mixes them.
  message: MessageSquareTextIcon,
  // The user's own words, not a turn of the transcript: the pen on a person
  // separates "what I wrote" from the message row beside it.
  prompt: UserRoundPenIcon,
  // A result is an OUTPUT, not a document: the glyph has to separate "what came
  // back" from the artifact row sitting next to it in the same list.
  result: SquareChevronRightIcon,
  artifact: ShapesIcon,
  canvas: PenLineIcon,
  // Singular on purpose: ⌘K gives a whole Squad the plural `UsersIcon`, and a
  // list can carry both a Squad row and one of its members.
  teammate: UserRoundIcon,
}

function triggerTitle(
  kind: TriggerKind | undefined,
  t: (key: string) => string,
  tDocs: (key: string) => string
): {
  icon: React.ReactNode
  label: string
} {
  switch (kind) {
    case "slash":
      return { icon: <SquareTerminalIcon className="size-3.5" />, label: t("slashTitle") }
    case "file":
      return { icon: <FileIcon className="size-3.5" />, label: t("fileTitle") }
    case "memory":
      return {
        icon: <BookMarkedIcon className="size-3.5" />,
        label: t("memoryTitle"),
      }
    case "bash":
      return { icon: <TerminalIcon className="size-3.5" />, label: t("bashTitle") }
    case "skill":
      return { icon: <SparklesIcon className="size-3.5" />, label: t("skillTitle") }
    case "preset":
      return { icon: <WandSparklesIcon className="size-3.5" />, label: t("presetTitle") }
    case "wfNode":
      return { icon: <BoxIcon className="size-3.5" />, label: t("wfNodeTitle") }
    case "wfEdge":
      return { icon: <SplineIcon className="size-3.5" />, label: t("wfEdgeTitle") }
    case "doc":
      return { icon: <CloudIcon className="size-3.5" />, label: tDocs("picker.title") }
    case "entity":
      return { icon: <DatabaseIcon className="size-3.5" />, label: t("entityTitle") }
    case "subagent":
      return { icon: <AtSignIcon className="size-3.5" />, label: t("agentsSection") }
    default:
      return { icon: null, label: "" }
  }
}

/**
 * Which `@` section a row belongs to. A route target splits in two — the
 * virtual runtimes and the Squad members — because "which engine answers" and
 * "which colleague answers" are different questions even though both route.
 */
type MentionSection = "runtimes" | "squadMembers" | "member" | "subagent" | "file"

function mentionSectionOf(item: PopoverItem | undefined): MentionSection | null {
  if (!item) return null
  if (item.kind === "agent") return item.target.kind === "virtual" ? "runtimes" : "squadMembers"
  if (item.kind === "member" || item.kind === "subagent" || item.kind === "file") return item.kind
  return null
}

const MENTION_SECTION_LABEL_KEYS: Record<MentionSection, string> = {
  runtimes: "runtimesSection",
  squadMembers: "squadMembersSection",
  member: "membersSection",
  subagent: "agentsSection",
  file: "filesSection",
}

/**
 * Section-header label for a row, or null when no header precedes it. Covers the
 * empty-query slash grouping (Pinned/Recent/category) and the combined-`@` mode
 * (runtimes/Squad members/members/subagents/files). Headers carry no
 * `data-index`, so keyboard nav is unaffected.
 */
function sectionHeader(
  item: PopoverItem,
  prev: PopoverItem | undefined,
  hasMentionSections: boolean,
  t: (key: string, params?: Record<string, string | number | Date>) => string
): string | null {
  if (item.kind === "slash" && item.group) {
    const prevGroup = prev && prev.kind === "slash" ? prev.group : undefined
    return item.group !== prevGroup ? slashGroupLabel(item.group, t, safeLookup) : null
  }
  if (item.kind === "chatTemplate" && prev?.kind !== "chatTemplate") {
    return t("templatesSection")
  }
  const section = mentionSectionOf(item)
  if (hasMentionSections && section && section !== mentionSectionOf(prev)) {
    return t(MENTION_SECTION_LABEL_KEYS[section])
  }
  return null
}

function safeLookup(
  t: (key: string, params?: Record<string, string | number | Date>) => string,
  key: string,
  fallback: string,
  params?: Record<string, string | number | Date>
): string {
  try {
    const value = t(key, params)
    if (value && value !== key) return value
  } catch {
    /* fall through */
  }
  return fallback
}

function argumentHintParts(hint: string | undefined): string[] {
  if (!hint) return []
  const trimmed = hint.trim()
  const hasWrapper =
    (trimmed.startsWith("<") && trimmed.endsWith(">")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  const unwrapped = hasWrapper ? trimmed.slice(1, -1) : trimmed
  return unwrapped
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean)
}

function commandIconKey(command: SlashCommand): string {
  if (command.name === "loop") return "loop"
  if (command.scope === "plugin" || command.category === "plugins") return "plugins"
  if (command.scope === "project" || command.scope === "user") return "custom"
  return command.category ?? "other"
}

function CommandCategoryIcon({ command }: { command: SlashCommand }) {
  const className = "size-4"
  switch (commandIconKey(command)) {
    case "chat":
      return <MessageCircleMoreIcon className={className} />
    case "diagnostics":
      return <ActivityIcon className={className} />
    case "system":
      return <Settings2Icon className={className} />
    case "goal":
      return <TargetIcon className={className} />
    case "help":
      return <CircleHelpIcon className={className} />
    case "plugins":
      return <BlocksIcon className={className} />
    case "template":
      return <WandSparklesIcon className={className} />
    case "loop":
      return <Repeat2Icon className={className} />
    case "custom":
      return <FileCode2Icon className={className} />
    default:
      return <SquareTerminalIcon className={className} />
  }
}

function itemKey(item: PopoverItem, idx: number): string {
  if (item.kind === "slash") return `slash-${item.command.name}`
  if (item.kind === "slashArgument") {
    return `slash-argument-${item.command.name}-${item.value}`
  }
  if (item.kind === "file") return `file-${item.entry.absolutePath}`
  if (item.kind === "memory") return `memory-${memoryTargetKey(item.target)}`
  if (item.kind === "agent") return `agent-${item.target.id}`
  if (item.kind === "subagent") return `subagent-${item.target.id}`
  if (item.kind === "member") return `member-${item.target.id}`
  if (item.kind === "skill") return `skill-${item.skill.id}`
  if (item.kind === "preset") return `preset-${item.preset.id}`
  if (item.kind === "chatTemplate") return `chat-template-${item.template.id}`
  if (item.kind === "wfElement") return `wf-${item.element.type}-${item.element.id}`
  if (item.kind === "doc") return `doc-${item.providerId}-${item.doc.kind}-${item.doc.id}`
  if (item.kind === "entity") return `entity-${item.candidate.entityKind}-${item.candidate.id}`
  if (item.kind === "shell") {
    // Two candidates may write the same text over different spans; the span is
    // what makes the key identify one row.
    return `shell-${item.completion.from}-${item.completion.to}-${item.completion.insertText}`
  }
  return `idx-${idx}`
}

/** Row count above which the list is windowed rather than mounted whole. */
const WINDOW_ROWS_FROM = 40
/** Height the first windowed frame assumes, before the list is measured (`max-h-80`). */
const ASSUMED_LIST_HEIGHT = 320
/** Padding inside the list, top and bottom (`p-1.5`). */
const LIST_PADDING = 6

type Translate = (key: string, params?: Record<string, string | number | Date>) => string

/** One rendered row: a section header, or a pickable item at `index`. */
type PopoverRow =
  | { kind: "header"; key: string; label: string }
  | { kind: "item"; key: string; item: PopoverItem; index: number }

interface PopoverRowsProps {
  items: PopoverItem[]
  highlight: number
  setHighlight: (index: number) => void
  hasMentionSections: boolean
  t: Translate
  pinnedSet: ReadonlySet<string>
  onPick: (item: PopoverItem) => void
  onTogglePin?: (name: string) => void
  onPickAsText: (item: PopoverItem) => void
  /** Narrow a history list to the conversation a row came from; absent when it cannot be. */
  onNarrowToSource?: (item: PopoverItem) => void
  sessionId?: string
  /** The listbox's id; each option's derives from it (`optionIdOf`). */
  listboxId: string
  /** The panel heading that names the listbox. */
  listboxLabelId: string
  /** Told what the list renders after each commit, and null on unmount. */
  onListboxRendered: (relation: ListboxRelation | null) => void
}

/**
 * Report the rendered list to the panel after EVERY commit of the rows,
 * because what is in the DOM changes without the panel re-rendering: the
 * panel's portal mounts a frame after the panel does, and the windowed list
 * mounts and unmounts rows as the virtualizer scrolls (including the scroll
 * that brings a newly highlighted row into view). The option is looked up in
 * the DOM, so a field never names a row that is not there.
 */
function useReportListbox({ listboxId, highlight, onListboxRendered }: PopoverRowsProps) {
  useLayoutEffect(() => {
    const optionId = optionIdOf(listboxId, highlight)
    onListboxRendered({
      listboxId,
      activeOptionId: document.getElementById(optionId) ? optionId : null,
    })
  })
  useLayoutEffect(() => () => onListboxRendered(null), [onListboxRendered])
}

/**
 * The popover's rows, with their section headers.
 *
 * Every row used to be mounted, and every highlight move or keystroke rebuilt
 * all of them: the empty `/` view (some sixty commands under seven headers)
 * cost ~80 ms per frame in a profile, and the list only grows as plugins,
 * skills and a Host's custom commands add theirs. Past `WINDOW_ROWS_FROM` rows
 * only the ones in view (plus an overscan) are mounted, so the cost stays flat
 * however many commands there are. A short list (any filtered result, an `@`
 * search) renders whole, which keeps its native sticky headers.
 */
function PopoverRows(props: PopoverRowsProps) {
  const { items, hasMentionSections, t } = props
  const rows = useMemo(() => {
    const out: PopoverRow[] = []
    items.forEach((item, index) => {
      // Section headers are non-selectable (no `data-index`, absent from the
      // flat item array) so keyboard nav still walks every real row. Two
      // sources: combined `@` mode (subagents/files by kind change), and the
      // empty-query slash view (Pinned/Recent/category groups).
      const header = sectionHeader(item, items[index - 1], hasMentionSections, t)
      if (header) out.push({ kind: "header", key: `header-${index}`, label: header })
      out.push({ kind: "item", key: itemKey(item, index), item, index })
    })
    return out
  }, [hasMentionSections, items, t])

  return rows.length > WINDOW_ROWS_FROM ? (
    <WindowedRows rows={rows} {...props} />
  ) : (
    <WholeRows rows={rows} {...props} />
  )
}

// The list is the row that gives way when the panel is capped to the space
// above the composer (a scroll container's automatic minimum is 0), but never
// below one row.
const LIST_CLASS = "max-h-80 min-h-14 overflow-y-auto overscroll-contain"

const HEADER_CLASS =
  // Opaque bg + bottom rule: rows slide under a readable bar, not a translucent
  // band that lets a half-covered row bleed through (and avoids a
  // backdrop-filter composite layer).
  "z-10 border-b border-border/60 bg-popover px-2.5 py-1.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground"

function itemRowProps(row: Extract<PopoverRow, { kind: "item" }>, props: PopoverRowsProps) {
  const { item, index } = row
  const active = index === props.highlight
  return {
    id: optionIdOf(props.listboxId, index),
    role: "option",
    "aria-selected": active,
    "data-index": index,
    "data-active": active ? "true" : undefined,
    className: cn(
      // scroll-mt-10 clears the ~35px stuck header, so keyboard navigation
      // never parks a row's name line underneath it.
      "group/row flex scroll-mt-10 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors duration-150 motion-reduce:transition-none",
      active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
    ),
    onMouseEnter: () => props.setHighlight(index),
    onMouseDown: (event: ReactMouseEvent) => {
      // Prevent the textarea blur that would otherwise fire.
      event.preventDefault()
      props.onPick(item)
    },
    children: (
      <ItemRow
        item={item}
        pinned={item.kind === "slash" ? props.pinnedSet.has(item.command.name) : false}
        onTogglePin={props.onTogglePin}
        onPickAsText={props.onPickAsText}
        onNarrowToSource={props.onNarrowToSource}
        sessionId={props.sessionId}
      />
    ),
  }
}

function WholeRows(props: PopoverRowsProps & { rows: PopoverRow[] }) {
  const { rows, highlight } = props
  const listRef = useRef<HTMLUListElement>(null)
  // Keep the highlighted row in view while navigating with the keyboard — the
  // list is capped and long result sets would otherwise scroll the selection
  // out of sight.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${highlight}"]`)
    // `scrollIntoView` is unimplemented in jsdom and absent on very old
    // engines — guard the method, not just the element.
    el?.scrollIntoView?.({ block: "nearest" })
  }, [highlight, rows.length])
  useReportListbox(props)

  return (
    <ul ref={listRef} className={cn(LIST_CLASS, "scroll-py-2 p-1.5")} {...listboxProps(props)}>
      {rows.map((row) =>
        row.kind === "header" ? (
          <li
            key={row.key}
            aria-hidden
            role="presentation"
            className={cn(HEADER_CLASS, "sticky top-0 mt-2")}
          >
            {row.label}
          </li>
        ) : (
          <li key={row.key} {...itemRowProps(row, props)} />
        )
      )}
    </ul>
  )
}

/** The list element's half of the relation: a named `listbox` with a stable id. */
function listboxProps(props: PopoverRowsProps) {
  return {
    id: props.listboxId,
    role: "listbox",
    "aria-labelledby": props.listboxLabelId,
  }
}

/**
 * The windowed form. Its own component because `useVirtualizer` opts whatever
 * calls it out of React Compiler memoization.
 *
 * Headers stay sticky the way TanStack's sticky example does it: the header of
 * the section at the top of the view is always kept in the rendered range and
 * drawn `position: sticky`, every other row absolutely at its offset.
 *
 * With no layout (jsdom, or a container that is not displayed) the list
 * measures 0 tall and a window would hold nothing, so it renders every row
 * instead; windowing has nothing to save there anyway.
 */
function WindowedRows(props: PopoverRowsProps & { rows: PopoverRow[] }) {
  const { rows, highlight } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const headerIndexes = useMemo(
    () => rows.flatMap((row, index) => (row.kind === "header" ? [index] : [])),
    [rows]
  )
  const rowOfItem = useMemo(() => {
    const map = new Map<number, number>()
    rows.forEach((row, index) => {
      if (row.kind === "item") map.set(row.index, index)
    })
    return map
  }, [rows])
  const stickyAt = useCallback(
    (startIndex: number) => headerIndexes.findLast((index) => index <= startIndex),
    [headerIndexes]
  )

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns non-memoizable functions by design; isolated in this component
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === "header" ? 31 : 52),
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 6,
    paddingStart: LIST_PADDING,
    paddingEnd: LIST_PADDING,
    initialRect: { width: 0, height: ASSUMED_LIST_HEIGHT },
    // `data-index` already names the ITEM a row shows (keyboard selection
    // reads it); the virtualizer counts rows, headers included.
    indexAttribute: "data-row",
    rangeExtractor: (range) => {
      const sticky = stickyAt(range.startIndex)
      const indexes = defaultRangeExtractor(range)
      return sticky === undefined || indexes.includes(sticky)
        ? indexes
        : [sticky, ...indexes].sort((a, b) => a - b)
    },
  })
  // `scrollRect` is null until the list is first measured (that frame windows
  // against `ASSUMED_LIST_HEIGHT`), then the measured box.
  const laidOut = (virtualizer.scrollRect?.height ?? ASSUMED_LIST_HEIGHT) > 0

  useEffect(() => {
    const row = rowOfItem.get(highlight)
    if (row === undefined || !laidOut) return
    virtualizer.scrollToIndex(row, { align: "auto" })
  }, [highlight, laidOut, rowOfItem, virtualizer])
  // Runs on the virtualizer's re-renders too, so the field names the
  // highlighted row once the scroll above has brought it into the window, and
  // stops naming it when it scrolls out.
  useReportListbox(props)

  if (!laidOut) {
    return (
      <div ref={scrollRef} className={LIST_CLASS}>
        <ul className="p-1.5" {...listboxProps(props)}>
          {rows.map((row) =>
            row.kind === "header" ? (
              <li
                key={row.key}
                aria-hidden
                role="presentation"
                className={cn(HEADER_CLASS, "sticky top-0 mt-2")}
              >
                {row.label}
              </li>
            ) : (
              <li key={row.key} {...itemRowProps(row, props)} />
            )
          )}
        </ul>
      </div>
    )
  }

  const activeSticky = stickyAt(virtualizer.range?.startIndex ?? 0)
  return (
    <div ref={scrollRef} className={LIST_CLASS} data-windowed="true">
      <ul
        className="relative mx-1.5"
        style={{ height: virtualizer.getTotalSize() }}
        {...listboxProps(props)}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const row = rows[virtualRow.index]
          if (!row) return null
          const sticky = virtualRow.index === activeSticky
          const placement = sticky
            ? { position: "sticky" as const, top: 0 }
            : {
                position: "absolute" as const,
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${virtualRow.start}px)`,
              }
          return row.kind === "header" ? (
            <li
              key={row.key}
              ref={virtualizer.measureElement}
              data-row={virtualRow.index}
              aria-hidden
              role="presentation"
              // A header's top margin sits inside its measured box (pt), so the
              // offsets the virtualizer computes include it.
              className={cn(HEADER_CLASS, "pt-3.5")}
              style={placement}
            >
              {row.label}
            </li>
          ) : (
            <li
              key={row.key}
              ref={virtualizer.measureElement}
              data-row={virtualRow.index}
              {...itemRowProps(row, props)}
              style={placement}
            />
          )
        })}
      </ul>
    </div>
  )
}

// Memoised so navigating the highlight (a parent-level class change) only
// re-renders the two affected rows, not the entire candidate list.
const ItemRow = memo(function ItemRow({
  item,
  pinned,
  onTogglePin,
  onPickAsText,
  onNarrowToSource,
  sessionId,
}: {
  item: PopoverItem
  sessionId?: string
  pinned: boolean
  onTogglePin?: (name: string) => void
  /** Take a record that carries `insertText` as text rather than as a chip. */
  onPickAsText?: (item: PopoverItem) => void
  /** Narrow a history list to the conversation this row came from. */
  onNarrowToSource?: (item: PopoverItem) => void
}) {
  const t = useTranslations("chat.composer.popover")
  const tMemory = useTranslations("chat.composer.memory")
  const tDocs = useTranslations("docsProviders")
  const tPreview = useTranslations("cloudDocPreview")
  if (item.kind === "slash") {
    const c = item.command
    const hintParts = argumentHintParts(c.argumentHint)
    return (
      <>
        <span
          className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-muted-foreground transition-colors group-data-[active=true]/row:bg-background/70 group-data-[active=true]/row:text-foreground motion-reduce:transition-none"
          data-command-icon={commandIconKey(c)}
        >
          <CommandCategoryIcon command={c} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn("shrink-0 font-mono text-xs font-medium", c.disabled && "opacity-60")}
            >
              /<MatchHighlight text={c.name} positions={item.positions ?? []} />
            </span>
            {hintParts.length > 0 ? (
              <>
                {" "}
                <span
                  className="flex min-w-0 items-center gap-1 overflow-hidden"
                  title={c.argumentHint}
                >
                  {hintParts.slice(0, 4).map((part) => (
                    <span
                      key={part}
                      className="shrink-0 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 font-mono text-2xs leading-none text-muted-foreground"
                      data-slot="command-argument"
                    >
                      {part}
                    </span>
                  ))}
                  {hintParts.length > 4 ? (
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      +{hintParts.length - 4}
                    </span>
                  ) : null}
                </span>
              </>
            ) : null}
          </span>
          <span
            className={cn(
              "block truncate text-xs leading-5 text-muted-foreground",
              c.disabled && "italic"
            )}
          >
            {c.disabled ? t("comingSoon") : c.description}
          </span>
        </span>
        {onTogglePin ? (
          <button
            type="button"
            aria-label={
              pinned ? t("unpinAction", { name: c.name }) : t("pinAction", { name: c.name })
            }
            className={cn(
              "shrink-0 rounded p-0.5 text-muted-foreground transition-opacity hover:text-foreground",
              pinned
                ? "opacity-100"
                : // Reveal on row hover / keyboard-highlight at pointer-fine; always
                  // visible on touch (no hover, no keyboard) so pinning is reachable.
                  "opacity-0 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 [@media(hover:none)]:opacity-100"
            )}
            onMouseDown={(e) => {
              // A pin click must not pick/insert the command underneath it.
              e.preventDefault()
              e.stopPropagation()
              onTogglePin(c.name)
            }}
          >
            {pinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
          </button>
        ) : null}
        <Badge variant="outline" className="shrink-0 px-1.5 text-2xs font-normal">
          {c.scope}
        </Badge>
      </>
    )
  }
  if (item.kind === "slashArgument") {
    return (
      <>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-muted-foreground">
          <CornerDownRightIcon className="size-4" />
        </span>
        <span className="font-mono text-sm font-medium">{item.value}</span>
      </>
    )
  }
  if (item.kind === "file") {
    const e = item.entry
    return (
      <>
        <FileTypeIcon path={e.relPath} isDir={e.isDir} className="size-4" />
        <span className="truncate font-mono text-xs">{e.relPath}</span>
        {!e.isDir && e.size > 0 ? (
          <span className="ml-auto text-2xs text-muted-foreground">{formatBytes(e.size)}</span>
        ) : null}
      </>
    )
  }
  if (item.kind === "doc") {
    const { doc } = item
    const target = cloudDocumentTargetFromRef(item.providerId, doc)
    const preview = () => {
      if (target && sessionId && doc.accountBinding)
        openChatDocument({
          sessionId,
          target,
          entry: "picker",
          view: "snapshot",
          binding: doc.accountBinding,
        })
    }
    const Icon = doc.kind === "sheet" ? SheetIcon : doc.kind === "bitable" ? TableIcon : CloudIcon
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{doc.title}</span>
        <span className="ml-auto shrink-0 text-2xs uppercase tracking-wide text-muted-foreground">
          {tDocs(`kind.${doc.kind}`)}
        </span>
        {target && sessionId && doc.accountBinding ? (
          <button
            type="button"
            aria-label={tPreview("previewDocument", { title: doc.title })}
            className="shrink-0 rounded px-1 text-xs opacity-0 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              preview()
            }}
          >
            {tPreview("preview")}
          </button>
        ) : null}
      </>
    )
  }
  if (item.kind === "entity") {
    const { candidate } = item
    const Icon = ENTITY_ROW_ICONS[candidate.entityKind]
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{candidate.title}</span>
        {candidate.subtitle ? (
          <span className="ml-auto shrink-0 truncate text-2xs text-muted-foreground">
            {candidate.subtitle}
          </span>
        ) : null}
        {candidate.insertText && onPickAsText ? (
          <button
            type="button"
            aria-label={t("entityInsertAction", { title: candidate.title })}
            title={t("entityInsertAction", { title: candidate.title })}
            data-slot="entity-insert-text"
            className={cn(
              "shrink-0 rounded p-0.5 text-muted-foreground transition-opacity hover:text-foreground",
              !candidate.subtitle && "ml-auto",
              // Same reveal as the pin: on row hover or keyboard highlight at
              // pointer-fine, always on touch, where ⌥↵ does not exist and this
              // is the only way to take the row as text.
              "opacity-0 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 [@media(hover:none)]:opacity-100"
            )}
            onMouseDown={(e) => {
              // The row's own mousedown would stage the chip underneath.
              e.preventDefault()
              e.stopPropagation()
              onPickAsText(item)
            }}
          >
            <TextCursorInputIcon className="size-3.5" />
          </button>
        ) : null}
        {candidate.sourceSessionId && onNarrowToSource ? (
          <button
            type="button"
            aria-label={t("entityScopeAction")}
            title={t("entityScopeAction")}
            data-slot="entity-narrow-source"
            className={cn(
              "shrink-0 rounded p-0.5 text-muted-foreground transition-opacity hover:text-foreground",
              !candidate.subtitle && !candidate.insertText && "ml-auto",
              // The insert button's reveal: on row hover or keyboard highlight,
              // always on touch.
              "opacity-0 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 [@media(hover:none)]:opacity-100"
            )}
            onMouseDown={(e) => {
              // The row's own mousedown would stage the chip underneath.
              e.preventDefault()
              e.stopPropagation()
              onNarrowToSource(item)
            }}
          >
            <ListFilterIcon className="size-3.5" />
          </button>
        ) : null}
      </>
    )
  }
  if (item.kind === "memory") {
    const isStore = item.target.target === "store"
    return (
      <>
        {isStore ? (
          <BrainIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <BookMarkedIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className={cn("font-medium", !item.available && "text-muted-foreground")}>
          {tMemory(`targetLabel.${memoryTargetKey(item.target)}`)}
        </span>
        <span className="ml-auto truncate text-xs text-muted-foreground">
          {item.available ? item.preview : tMemory(item.unavailableKey ?? "desktopOnly")}
        </span>
      </>
    )
  }
  if (item.kind === "shell") {
    return <ShellCompletionRow completion={item.completion} />
  }
  if (item.kind === "agent") {
    return <AgentMentionRow target={item.target} lane={item.lane} descriptor={item.descriptor} />
  }
  if (item.kind === "subagent") {
    return <SubagentMentionRow target={item.target} />
  }
  if (item.kind === "member") {
    return (
      <>
        <AvatarBadge subject={item.target} size={20} textClassName="text-[11px]" />
        <span className="min-w-0 flex-1 truncate text-sm">{item.target.name}</span>
        {item.role ? (
          <span className="shrink-0 truncate text-xs text-muted-foreground">{item.role}</span>
        ) : null}
      </>
    )
  }
  if (item.kind === "chatTemplate") {
    const template = item.template
    return (
      <>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-muted-foreground transition-colors group-data-[active=true]/row:bg-background/70 group-data-[active=true]/row:text-foreground motion-reduce:transition-none">
          {template.source === "repo" ? (
            <GitBranchIcon className="size-4" />
          ) : (
            <FileCode2Icon className="size-4" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{template.name}</span>
          {/* Where it came from beats what it says: a template that arrived with
              the code is a different kind of thing from one you saved, and the
              path is the only honest way to say so. */}
          {template.source === "repo" ? (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {template.sourcePath}
            </span>
          ) : template.description ? (
            <span className="truncate text-xs text-muted-foreground">{template.description}</span>
          ) : null}
        </span>
        {template.params.length > 0 ? (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {t("templateParamCount", { count: template.params.length })}
          </span>
        ) : null}
      </>
    )
  }
  if (item.kind === "skill") {
    return (
      <>
        <SparklesIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{item.skill.name}</span>
        {item.skill.description ? (
          <span className="ml-auto truncate text-xs text-muted-foreground">
            {item.skill.description}
          </span>
        ) : null}
      </>
    )
  }
  if (item.kind === "preset") {
    const p = item.preset
    return (
      <>
        <span aria-hidden className="shrink-0 text-sm">
          {p.icon ? p.icon : <WandSparklesIcon className="size-4 text-muted-foreground" />}
        </span>
        <span className="truncate font-medium">{p.name}</span>
        {p.description ? (
          <span className="ml-auto truncate text-xs text-muted-foreground">{p.description}</span>
        ) : null}
      </>
    )
  }
  if (item.kind === "wfElement") {
    const el = item.element
    const Icon = el.type === "node" ? BoxIcon : SplineIcon
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{el.label}</span>
        <span className="ml-auto shrink-0 font-mono text-2xs uppercase tracking-wide text-muted-foreground">
          {el.kind}
        </span>
      </>
    )
  }
  return null
})

function BashHint({ query }: { query: string }) {
  const t = useTranslations("chat.composer.popover")
  return (
    <div className="border-t bg-muted/15 px-3 py-2 text-sm text-muted-foreground">
      <p className="mb-1 text-[11px] leading-4">
        {/* i18n-exempt: keyboard key cap, locale-invariant */}
        {t("bashHintPrefix")} <kbd>Enter</kbd> {t("bashHintSuffix")}
      </p>
      <code className="block truncate rounded bg-muted px-2 py-1 font-mono text-xs">
        $ {query || t("bashEmpty")}
      </code>
    </div>
  )
}

/** What the panel narrowed a history list to; the conversation carries the title its chip shows. */
interface EntityPanelRefine {
  source?: { id: string; title?: string }
  speaker?: HistorySpeaker
  period?: HistoryPeriod
}

const NO_ENTITY_REFINE: EntityPanelRefine = {}

/** The narrowing and the pages asked for, keyed by the picking session and query they belong to. */
interface EntityRefineState {
  session: string
  query: string
  refine: EntityPanelRefine
  pages: number
}

const ANY = "any"

/**
 * The controls that narrow a history list — the conversation it was narrowed
 * to (set from a row, cleared here), whose messages, and how far back. Only
 * the ones the source offers are shown.
 */
function EntityRefineBar({
  kinds,
  refine,
  onChange,
}: {
  kinds: readonly EntityMentionRefinementKind[]
  refine: EntityPanelRefine
  onChange: (change: Partial<EntityPanelRefine>) => void
}) {
  const t = useTranslations("chat.composer.popover")
  // A select's mousedown must not blur the draft and dismiss the panel before
  // the click lands — as for the document account picker.
  const keepPanel = (event: ReactMouseEvent) => event.stopPropagation()
  return (
    <div
      role="group"
      aria-label={t("entityRefineLabel")}
      className="flex flex-wrap items-center gap-1.5 border-b bg-muted/10 px-3 py-1.5 text-[11px] text-muted-foreground"
      data-testid="composer-entity-refine"
    >
      <ListFilterIcon aria-hidden className="size-3.5 shrink-0" />
      {kinds.includes("source") && refine.source ? (
        <span
          className="inline-flex min-w-0 max-w-56 items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 text-foreground"
          data-testid="composer-entity-scope"
        >
          <MessagesSquareIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <span className="truncate">
            {refine.source.title
              ? t("entityScopeChip", { title: refine.source.title })
              : t("entityScopeChipUntitled")}
          </span>
          <button
            type="button"
            aria-label={t("entityScopeClear")}
            title={t("entityScopeClear")}
            className="shrink-0 rounded text-muted-foreground hover:text-foreground"
            data-testid="composer-entity-scope-clear"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange({ source: undefined })}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ) : null}
      {kinds.includes("speaker") ? (
        <Select
          value={refine.speaker ?? ANY}
          onValueChange={(value) =>
            onChange({ speaker: value === ANY ? undefined : (value as HistorySpeaker) })
          }
        >
          <SelectTrigger
            size="sm"
            aria-label={t("entitySpeakerLabel")}
            className="h-6 border-none bg-transparent px-1 text-[11px] shadow-none"
            data-testid="composer-entity-speaker"
            onMouseDown={keepPanel}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t("entitySpeaker.any")}</SelectItem>
            <SelectItem value="user">{t("entitySpeaker.user")}</SelectItem>
            <SelectItem value="assistant">{t("entitySpeaker.assistant")}</SelectItem>
          </SelectContent>
        </Select>
      ) : null}
      {kinds.includes("period") ? (
        <Select
          value={refine.period ?? ANY}
          onValueChange={(value) =>
            onChange({ period: value === ANY ? undefined : (value as HistoryPeriod) })
          }
        >
          <SelectTrigger
            size="sm"
            aria-label={t("entityPeriodLabel")}
            className="h-6 border-none bg-transparent px-1 text-[11px] shadow-none"
            data-testid="composer-entity-period"
            onMouseDown={keepPanel}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t("entityPeriod.any")}</SelectItem>
            {HISTORY_PERIODS.map((period) => (
              <SelectItem key={period} value={period}>
                {t(`entityPeriod.${period}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      {kinds.includes("source") && !refine.source ? (
        <span className="truncate">{t("entityScopeHint")}</span>
      ) : null}
    </div>
  )
}

/**
 * History on a paired device is asked of the host; when the host could not
 * answer, the list came from the fragment synced here and must say so — a
 * missing match there is not evidence the thing was never said.
 */
function EntityDeviceCopyNotice() {
  const t = useTranslations("chat.composer.popover")
  return (
    <div
      className="flex items-start gap-2 border-t bg-muted/15 px-3 py-2 text-[11px] leading-4 text-muted-foreground"
      data-testid="composer-entity-device-copy"
      role="status"
    >
      <CloudOffIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{t("entityDeviceCopy")}</span>
    </div>
  )
}

/**
 * Why the list may be missing records that exist: the history is still being
 * indexed (the list refreshes as it is), or the read stopped at its budget
 * (a more specific query reaches further).
 */
function EntityCoverageNotice({
  coverage,
  more = false,
}: {
  coverage: EntityMentionCoverage
  /** A further page reads further back, so the note points at it. */
  more?: boolean
}) {
  const t = useTranslations("chat.composer.popover")
  return (
    <div
      className="flex items-start gap-2 border-t bg-muted/15 px-3 py-2 text-[11px] leading-4 text-muted-foreground"
      data-testid="composer-entity-coverage"
      data-coverage={coverage}
      role="status"
    >
      <HistoryIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>
        {t(
          coverage === "indexing" ? "entityIndexing" : more ? "entityPartialMore" : "entityPartial"
        )}
      </span>
    </div>
  )
}

/**
 * The two ways to take a row that carries text. Hidden on touch, which has no
 * keyboard: the row's insert button is always visible there instead.
 */
function EntityInsertHint() {
  const t = useTranslations("chat.composer.popover")
  return (
    <div
      className="flex items-center gap-3 border-t bg-muted/15 px-3 py-2 text-[11px] leading-4 text-muted-foreground [@media(hover:none)]:hidden"
      data-testid="composer-entity-insert-hint"
    >
      <span className="flex items-center gap-1.5">
        {/* i18n-exempt: keyboard key cap, locale-invariant */}
        <Kbd>↵</Kbd>
        {t("entityReferenceHint")}
      </span>
      <span className="flex items-center gap-1.5">
        <Kbd>{formatKeybinding("Alt+Enter")}</Kbd>
        {t("entityInsertHint")}
      </span>
    </div>
  )
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
