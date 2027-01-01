// Tests for MessageRenderer: rendering logic, bookmark behavior, edit flow,
// file part handling, and memo comparator (via store interactions).

import * as ReactForMocks from "react"

const mockReasoningPart = jest.fn()

jest.mock("sonner", () => {
  const toast = Object.assign(jest.fn(), {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    message: jest.fn(),
    loading: jest.fn(),
    dismiss: jest.fn(),
    promise: jest.fn(),
  })
  return { ...jest.requireActual("sonner"), toast }
})

jest.mock("@/components/ai-elements/message", () => ({
  Message: ({
    children,
    className,
    from,
    "data-message-row": messageRow,
  }: {
    children: ReactForMocks.ReactNode
    className?: string
    from?: string
    "data-message-row"?: string
  }) =>
    ReactForMocks.createElement(
      "div",
      { "data-test": "message", "data-from": from, "data-message-row": messageRow, className },
      children
    ),
  MessageContent: ({
    children,
    className,
  }: {
    children: ReactForMocks.ReactNode
    className?: string
  }) => ReactForMocks.createElement("div", { "data-test": "message-content", className }, children),
  MessageActions: ({
    children,
    className,
    ...rest
  }: {
    children: ReactForMocks.ReactNode
    className?: string
  }) =>
    ReactForMocks.createElement(
      "div",
      { ...rest, "data-test": "message-actions", className },
      children
    ),
  MessageAction: ({
    children,
    onClick,
    tooltip,
    disabled,
  }: {
    children: ReactForMocks.ReactNode
    onClick?: () => void
    tooltip?: string
    disabled?: boolean
  }) =>
    ReactForMocks.createElement("button", { onClick, "aria-label": tooltip, disabled }, children),
  MessageResponse: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("span", { "data-test": "message-response" }, children),
}))

jest.mock("./streaming-text-part", () => ({
  ...jest.requireActual("./streaming-text-part"),
  StreamingTextPart: ({ text, messageId }: { text: string; messageId?: string }) =>
    ReactForMocks.createElement(
      "span",
      {
        "data-test": "message-response",
        "data-message-id": messageId,
      },
      text
    ),
}))

// The row and its body are asserted in `reasoning-part.test.tsx`; here we only
// need the props the renderer hands it.
jest.mock("@/components/chat/message-parts/reasoning-part", () => ({
  ReasoningPart: (props: { text?: string }) => {
    mockReasoningPart(props)
    return ReactForMocks.createElement("div", { "data-test": "reasoning" }, props.text)
  },
}))

jest.mock("@/components/ai-elements/task", () => ({
  Task: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("div", { "data-test": "task" }, children),
  TaskContent: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("div", null, children),
  TaskItem: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("div", null, children),
  TaskTrigger: () => null,
}))

jest.mock("@/components/ai-elements/tool", () => ({
  Tool: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("div", { "data-test": "tool" }, children),
  ToolBody: () => null,
  ToolHeader: ({
    title,
    toolName,
    readOnlyHint,
  }: {
    title?: string
    toolName?: string
    readOnlyHint?: boolean | null
  }) =>
    ReactForMocks.createElement(
      "div",
      {
        "data-testid": "tool-header",
        "data-tool-name": toolName,
        "data-read-only": String(readOnlyHint),
      },
      title
    ),
  ToolContent: ({ children }: { children: ReactForMocks.ReactNode }) =>
    ReactForMocks.createElement("div", null, children),
  ToolInput: ({ input }: { input: unknown }) =>
    ReactForMocks.createElement("div", { "data-test": "tool-input" }, JSON.stringify(input)),
}))

jest.mock("@/components/error/error-trace-details", () => ({
  ErrorTraceDetails: ({
    error,
    title,
    body,
  }: {
    error: { message: string } | null
    title?: string
    body?: ReactForMocks.ReactNode
  }) =>
    ReactForMocks.createElement(
      "div",
      { "data-test": "error-trace", "data-title": title, "data-has-body": body ? "true" : "false" },
      error?.message ?? ""
    ),
}))

const mockMentionLists: unknown[] = []
jest.mock("./markdown-renderer", () => ({
  MarkdownRenderer: ({
    content,
    projectRoot,
    untrusted,
    mentions,
  }: {
    content: string
    projectRoot?: string
    untrusted?: boolean
    mentions?: ReadonlyArray<{ name: string; color?: string }>
  }) => {
    mockMentionLists.push(mentions)
    return ReactForMocks.createElement(
      "div",
      {
        "data-test": "markdown",
        "data-project-root": projectRoot,
        "data-mentions": mentions?.map((mention) => mention.name).join(","),
        "data-inherited-preset": (
          jest.requireActual(
            "./message-render-context"
          ) as typeof import("./message-render-context")
        ).useMessageRenderContext().messageDisplay?.preset,
        "data-document-session": ReactForMocks.useContext(
          jest.requireActual("./markdown/chat-link-options").ChatDocumentSessionContext
        ),
        "data-untrusted": untrusted ? "true" : undefined,
      },
      content
    )
  },
}))
jest.mock("@/components/chat/markdown/rendering-policy", () => ({
  chatMarkdownUrlTransform: (url: string) => url,
  chatStreamdownRehypePlugins: ["shared-rehype"],
}))

jest.mock("@/components/chat/renderers/message-image-gallery", () => ({
  MessageImageGallery: ({ items }: { items: Array<{ src: string; filename?: string }> }) =>
    ReactForMocks.createElement("div", {
      "data-testid": "message-image-gallery",
      "data-count": items.length,
      "data-names": items.map((item) => item.filename).join("|"),
    }),
}))

jest.mock("@/components/chat/renderers/message-video-attachment-card", () => ({
  ...jest.requireActual("@/components/chat/renderers/message-video-attachment-card"),
  MessageVideoAttachmentCard: ({
    attachment,
  }: {
    attachment: { info: { filename: string }; images: unknown[] }
  }) =>
    ReactForMocks.createElement(
      "div",
      { "data-testid": "message-video-card", "data-images": attachment.images.length },
      attachment.info.filename
    ),
}))

jest.mock("@/components/chat/message-parts/attachment-text-card", () => ({
  AttachmentTextCard: ({
    filename,
    text,
    assetId,
    sessionId,
  }: {
    filename: string
    text: string
    assetId?: string
    sessionId?: string
  }) =>
    ReactForMocks.createElement(
      "div",
      {
        "data-testid": "attachment-text-card",
        "data-asset-id": assetId,
        "data-session-id": sessionId,
      },
      `${filename}:${text}`
    ),
}))

jest.mock("@/components/chat/memory-chips", () => ({
  MemoryLearnedChip: ({ messageId }: { messageId: string }) =>
    ReactForMocks.createElement("div", { "data-testid": "memory-learned-chip" }, messageId),
  MemoryRecalledChip: () =>
    ReactForMocks.createElement("div", { "data-testid": "memory-recalled-chip" }),
}))

jest.mock("@/components/chat/message-parts/a2ui-part", () => ({
  A2UIPart: ({ sessionId }: { sessionId?: string }) =>
    ReactForMocks.createElement("div", { "data-test": "a2ui-part", "data-session-id": sessionId }),
}))

jest.mock("@/components/chat/message-parts/subagent-part", () => ({
  SubagentPart: () => ReactForMocks.createElement("div", { "data-test": "subagent-part" }),
}))

jest.mock("@/components/chat/message-parts/agent-team-dispatch-part", () => ({
  AgentTeamDispatchPart: () => ReactForMocks.createElement("div", { "data-test": "dispatch-part" }),
}))

jest.mock("@/components/chat/message-parts/artifact-part", () => ({
  ArtifactPart: () => ReactForMocks.createElement("div", { "data-test": "artifact-part" }),
}))

jest.mock("@/components/chat/message-parts/sources-part", () => ({
  SourcesPart: ({ part }: { part: { sources: unknown[]; memoryDegraded?: boolean } }) =>
    ReactForMocks.createElement("div", {
      "data-test": "sources-part",
      "data-testid": part.memoryDegraded ? "memory-degraded" : "memory-fine",
    }),
  SourcesToolbarTrigger: ({
    parts,
  }: {
    parts: Array<{ sources?: unknown[]; memoryDegraded?: boolean }>
  }) =>
    ReactForMocks.createElement(
      "button",
      {
        type: "button",
        "data-testid": "message-sources-toolbar-trigger",
        "data-degraded": parts.some((part) => part.memoryDegraded) || undefined,
      },
      `${parts.reduce((acc, part) => acc + (part.sources?.length ?? 0), 0)} sources`
    ),
}))

jest.mock("@/components/chat/message-parts/terminal-tool-part", () => ({
  TerminalToolPart: () => ReactForMocks.createElement("div", { "data-test": "terminal-tool-part" }),
}))

// Row vs. card is the routing decision under test here — keep the real
// `isFileToolPart` predicate but stub the row, whose body chain (code blocks,
// workbench bridge) is out of scope for this suite.
jest.mock("@/components/chat/message-parts/file-tool-part", () => {
  const { resolveToolPartName } = jest.requireActual("@/lib/chat/tool-summary")
  const FILE_TOOLS = new Set([
    "read",
    "write",
    "edit",
    "multiedit",
    "multi_edit",
    "grep",
    "glob",
    "ls",
    "notebookedit",
  ])
  return {
    isFileToolPart: (p: { type?: string; toolName?: string }) => {
      const name = resolveToolPartName(p)
      return name ? FILE_TOOLS.has(name.toLowerCase()) : false
    },
    FileToolPart: ({
      part,
      expanded,
      defaultOpen,
    }: {
      part: { type: string }
      expanded?: boolean
      defaultOpen?: boolean
    }) =>
      ReactForMocks.createElement("div", {
        "data-test": "file-tool-part",
        "data-type": part.type,
        "data-expanded": String(expanded),
        "data-default-open": String(defaultOpen),
      }),
  }
})

jest.mock("@/components/chat/branch-navigator", () => ({
  BranchNavigator: () => null,
}))

// IM cross-links have their own suite; here only the mount points matter.
jest.mock("@/components/chat/message-im-actions", () => ({
  MessageImActions: ({ text, sessionId }: { text: string; sessionId?: string | null }) =>
    ReactForMocks.createElement("div", {
      "data-test": "message-im-actions",
      "data-text": text,
      "data-session": sessionId ?? "",
    }),
}))

const restoreDialogProps: Array<{
  sessionId: string
  messageId: string
  busy?: boolean
  onEdit?: () => void
  onBranch?: () => void
  onTruncate?: () => void
  checkpoint?: { eligible: boolean }
}> = []
jest.mock("@/components/chat/restore-point-dialog", () => ({
  RestorePointDialog: (props: (typeof restoreDialogProps)[number] & { open: boolean }) => {
    restoreDialogProps.push(props)
    return props.open
      ? ReactForMocks.createElement("div", {
          "data-testid": "restore-point-dialog",
          "data-msg": props.messageId,
          "data-session": props.sessionId,
        })
      : null
  },
}))

jest.mock("@/components/chat/branch-dialog", () => ({
  BranchDialog: ({ open, messageId }: { open: boolean; messageId: string }) =>
    open
      ? ReactForMocks.createElement("div", {
          "data-testid": "branch-dialog",
          "data-msg": messageId,
        })
      : null,
}))

jest.mock("next-intl", () => {
  const t = (k: string) => k
  return { useTranslations: () => t }
})

// Read-aloud gating: control ttsEnabled via the settings selector, and stub
// the button so we only assert it mounts (its own behavior is covered by
// read-aloud-button.test.tsx).
const settingsState = { settings: { ttsEnabled: false } as { ttsEnabled: boolean } }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: typeof settingsState) => unknown) => selector(settingsState),
}))
jest.mock("./read-aloud-button", () => ({
  ReadAloudButton: ({ messageId }: { messageId: string }) =>
    ReactForMocks.createElement("div", { "data-testid": "read-aloud", "data-msg": messageId }),
}))

// Checkpoint action: capture the `rewindFiles` closure the renderer hands it so
// the memo-comparator test below can prove a changed `onRewindFiles` identity
// reaches the action (its own UI is covered by checkpoint-action.test.tsx).
const checkpointActionProps: Array<{
  checkpointId: string
  rewindFiles: (checkpointId: string, dryRun: boolean) => unknown
}> = []
jest.mock("@/components/chat/checkpoint-action", () => ({
  CheckpointAction: (props: {
    checkpointId: string
    rewindFiles: (checkpointId: string, dryRun: boolean) => unknown
  }) => {
    checkpointActionProps.push(props)
    return ReactForMocks.createElement("div", {
      "data-testid": "checkpoint-action",
      "data-msg": props.checkpointId,
    })
  },
}))

let mockShowKeyboardHints = true
jest.mock("@/hooks/ui/use-pointer", () => ({
  ...jest.requireActual("@/hooks/ui/use-pointer"),
  useShowKeyboardHints: () => mockShowKeyboardHints,
}))

const mockMessageCopy = jest.fn(async (_text: string) => true)
jest.mock("@/hooks/ui/use-copy", () => ({
  COPY_FEEDBACK_MS: 2500,
  useCopy: () => ({ copied: false, copy: mockMessageCopy }),
}))

let mockUserBodyHeight = 0
jest.mock("@/hooks/use-element-height", () => ({
  useElementHeight: (element: HTMLElement | null) =>
    element?.parentElement?.parentElement?.hasAttribute("data-user-message-body")
      ? mockUserBodyHeight
      : 0,
}))

jest.mock("@/lib/ui/avatar", () => ({
  // Honours an explicit subject colour like the real one does, so a test can
  // prove two same-named speakers still get different hues.
  avatarColor: (subject?: { avatarColor?: string }) => subject?.avatarColor ?? "#aaa",
  // Echoes its seed so a test can prove two same-named speakers are still
  // given different hues, which is the only thing keeping them apart on screen.
  // Must be a VALID css colour: jsdom silently drops an unparseable one, which
  // made two differently-seeded avatars render byte-identical markup.
  deterministicColor: (seed: string) =>
    `rgb(${[...seed].reduce((n, c) => (n + c.charCodeAt(0)) % 256, 0)}, 0, 0)`,
  avatarGlyph: () => "A",
}))

jest.mock("@cognia/logging", () => {
  const childLogger = {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
    child: function () {
      return this
    },
    withContext: function () {
      return this
    },
  }
  // The transitive import graph (artifact-store → lib/plugin → many *-api
  // modules) reads `loggers.<namespace>.child(...)` at module-eval time for a
  // wide set of namespaces. A Proxy hands every namespace the same stub logger.
  const loggers = new Proxy({}, { get: () => childLogger })
  return { loggers, createLogger: () => childLogger }
})

// Agent-flow display mode + grouping (covered in depth by their own suites;
// here we only assert MessageRenderer's dispatch wiring).
let mockFlowMode = "standard"
let mockToolsVisibility = "auto"
let mockSources = "collapsed"
let mockActions: "hover" | "core" | "all" = "all"
let mockFoldTurns = false
jest.mock("@/components/chat/turn-changes-card", () => ({
  TurnChangesCard: ({ sessionId, messageId }: { sessionId: string; messageId: string }) => (
    <div data-testid="turn-changes-card" data-session={sessionId} data-message={messageId} />
  ),
}))
// Mutable so a test can move a markdown knob off its default; every other
// field stays at the resolved default the presets ship.
const mockMarkdown = {
  math: true,
  mermaid: true,
  diff: true,
  codeLineNumbers: true,
  codeWrap: false,
  mathFontScale: 1 as number,
  mathAlign: "center" as "center" | "left",
  mathCopy: true,
  charts: true,
  blockDensity: "compact" as "compact" | "comfortable",
  blockBorder: true,
  blockHeader: true,
  codeMaxHeight: "tall" as "none" | "short" | "medium" | "tall",
  codeTheme: "one" as const,
}
jest.mock("@/hooks/chat/use-agent-flow-mode", () => ({
  useAgentFlowMode: () => ({ mode: mockFlowMode, setMode: jest.fn() }),
}))
jest.mock("@/hooks/chat/use-message-display", () => ({
  useMessageDisplay: () => ({
    preset: "balanced",
    layout: "hybrid",
    metadata: {
      identity: "header",
      timestamp: "header",
      model: "header",
      provider: "details",
      duration: "details",
      usage: "details",
      cost: "details",
      finishState: "details",
    },
    actions: mockActions,
    agentFlowMode: mockFlowMode,
    reasoning: "auto",
    tools: mockToolsVisibility,
    sources: mockSources,
    foldCompletedTurns: mockFoldTurns,
    richControls: "hover",
    motion: "off",
    markdown: mockMarkdown,
    bodyFont: "sans",
    reading: { textSize: "md", spacing: "comfortable" },
    links: { color: "link", underline: "subtle", siteIcon: true, preview: "hover" },
  }),
}))
jest.mock("@/components/chat/motion/motion-reveal", () => ({
  MessageMotionProvider: ({ children }: { children: ReactForMocks.ReactNode }) => children,
  EntranceMotionProvider: ({ children }: { children: ReactForMocks.ReactNode }) => children,
  MotionReveal: ({ children }: { children: ReactForMocks.ReactNode }) => children,
  MotionCollapse: ({ children }: { children: ReactForMocks.ReactNode }) => children,
  MotionStatusSwap: ({ children }: { children: ReactForMocks.ReactNode }) => children,
  ReadingCollapse: ({ open, children }: { open: boolean; children: ReactForMocks.ReactNode }) =>
    open ? children : null,
  useFlowMotion: () => ({ reduce: true }),
}))
// Stands in for the real group's chrome but keeps its contract: every child is
// rendered through the caller's `renderChild` with controlled open state. That
// is what makes a grouped tool go through `renderToolPart` (and pick up its
// per-call plugin action slot) exactly like a standalone one.
jest.mock("@/components/chat/message-parts/tool-activity-group", () => ({
  ToolActivityGroup: ({
    entries,
    mode,
    defaultOpen,
    renderChild,
  }: {
    entries: Array<{ part: { type: string }; key: string; defaultOpen?: boolean }>
    mode: string
    defaultOpen?: boolean
    renderChild: (
      part: { type: string },
      key: string,
      opts: { expanded?: boolean; onToggle?: () => void }
    ) => ReactForMocks.ReactNode
  }) =>
    ReactForMocks.createElement(
      "div",
      {
        "data-test": "activity-group",
        "data-mode": mode,
        "data-count": entries.length,
        "data-open": String(defaultOpen),
      },
      entries.map((e) =>
        renderChild(e.part, e.key, {
          expanded: e.defaultOpen ?? mode === "detailed",
          onToggle: () => {},
        })
      )
    ),
}))

import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { UIMessage } from "ai"
import { TranscriptSessionProvider } from "./transcript-session-context"
import { MessageRenderProvider } from "./message-render-context"
import { HOVER_REVEAL_CLASS, MessageRenderer, messageAgentCatalogId } from "./message-renderer"
import { TranscriptSelectionHostContext } from "@/hooks/chat/use-transcript-selection"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useChatStore } from "@/stores/chat"
import { resolveMessageDisplayOptions } from "@/lib/chat/message-display"
import { composeTurnText } from "@/lib/chat/prompt-preamble"

// ── helpers ──────────────────────────────────────────────────────────────────

function assistantMsg(id = "m1", text = "Hello"): UIMessage {
  return { id, role: "assistant", parts: [{ type: "text", text }] }
}

function userMsg(id = "u1", text = "Hi"): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] }
}

describe("long user messages", () => {
  afterEach(() => {
    mockUserBodyHeight = 0
  })

  it("folds the user's body while copy and edit still read the complete message", async () => {
    mockUserBodyHeight = 900
    const text = "Long input paragraph.\n".repeat(80) + "Final paragraph"
    render(<MessageRenderer message={userMsg("long-user", text)} onEditResend={jest.fn()} />)
    const toggle = screen.getByRole("button", { name: "expandUserMessage" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(screen.getByLabelText("copyTooltip"))
    await waitFor(() => expect(mockMessageCopy).toHaveBeenCalledWith(text))
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(toggle)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    expect(screen.getByRole("textbox")).toHaveValue(text)
  })

  it("leaves assistant messages outside the user-message fold", () => {
    mockUserBodyHeight = 900
    const { container } = render(
      <MessageRenderer message={assistantMsg("long-assistant", "Long reply. ".repeat(200))} />
    )
    expect(container.querySelector("[data-user-message-body]")).toBeNull()
    expect(screen.queryByRole("button", { name: "expandUserMessage" })).toBeNull()
  })
})

describe("message display actions", () => {
  it("reveals the hover action bar on focus and on touch, not hover alone", () => {
    // `hover` is a user-selectable value for `messageDisplay.actions`. With a
    // bare `group-hover` it hides copy / edit / retry / branch behind an event
    // a touch device never fires — the app ships to iOS/Android through
    // Capacitor — and drops keyboard focus onto an invisible control. Every
    // other hover-revealed group in the repo carries the same triple.
    mockActions = "hover"
    try {
      render(
        <MessageRenderer
          message={{ id: "m-hover", role: "assistant", parts: [{ type: "text", text: "hi" }] }}
        />
      )
      const bar = document.querySelector("[data-test='message-actions']")
      expect(bar).toBeTruthy()
      const cls = bar?.getAttribute("class") ?? ""
      expect(cls).toContain("opacity-0")
      expect(cls).toContain("group-hover:opacity-100")
      expect(cls).toContain("group-focus-within:opacity-100")
      expect(cls).toContain("group-has-[[data-state=open]]:opacity-100")
      expect(cls).toContain("focus-within:opacity-100")
      expect(cls).toContain("pointer-coarse:opacity-100")
      // A Radix popup (the "…" overflow) portals out of the row — hover and
      // focus-within both fail while it is open, and without this the bar
      // vanishes under its own menu.
      expect(cls).toContain("has-[[data-state=open]]:opacity-100")
    } finally {
      mockActions = "all"
    }
  })

  it("keeps one reveal policy for every hover-hidden group on the message", () => {
    // The other two groups — the `chat.message.actions` plugin slot and the
    // plugin context menu — are hover-revealed in EVERY actions mode, and each
    // renders only once a plugin contributes to it, so there is no DOM to
    // assert against here. They share this string instead: a plugin action
    // that is reachable by pointer only is not reachable at all on a phone.
    for (const cls of [
      "opacity-0",
      "group-hover:opacity-100",
      "focus-within:opacity-100",
      "pointer-coarse:opacity-100",
      "has-[[data-state=open]]:opacity-100",
    ]) {
      expect(HOVER_REVEAL_CLASS).toContain(cls)
    }
  })

  it("does not dim the action bar in core mode", () => {
    mockActions = "core"
    try {
      render(
        <MessageRenderer
          message={{ id: "m-core", role: "assistant", parts: [{ type: "text", text: "hi" }] }}
        />
      )
      const cls =
        document.querySelector("[data-test='message-actions']")?.getAttribute("class") ?? ""
      expect(cls).not.toContain("opacity-0")
    } finally {
      mockActions = "all"
    }
  })

  it("mounts the IM cross-link actions in both the hover bar and the full bar", () => {
    useChatStore.setState({ activeSessionId: "sess-im" })
    const message = assistantMsg("im1", "Forward me")
    const { unmount } = render(
      <MessageRenderer
        message={message}
        messageDisplay={resolveMessageDisplayOptions({ preset: "balanced" })}
      />
    )
    const hover = document.querySelector("[data-test='message-im-actions']")
    expect(hover).toHaveAttribute("data-text", "Forward me")
    expect(hover).toHaveAttribute("data-session", "sess-im")
    unmount()
    render(
      <MessageRenderer
        message={message}
        messageDisplay={resolveMessageDisplayOptions({ preset: "inspector" })}
      />
    )
    expect(document.querySelectorAll("[data-test='message-im-actions']")).toHaveLength(1)
    useChatStore.setState({ activeSessionId: null })
  })

  it("keeps Copy and More stable while moving secondary actions into overflow", () => {
    render(
      <MessageRenderer
        message={assistantMsg()}
        messageDisplay={resolveMessageDisplayOptions({ preset: "balanced" })}
      />
    )

    expect(screen.getByLabelText("copyTooltip")).toBeInTheDocument()
    expect(screen.getByLabelText("moreLabel")).toBeInTheDocument()
    expect(screen.queryByLabelText("shareTooltip")).not.toBeInTheDocument()
  })

  it("marks the overflow trigger data-state=open for the menu's whole lifetime", () => {
    // The hover bar's `has-[[data-state=open]]` reveal hangs off exactly this
    // attribute: the menu portals out, so hover and focus-within both stop
    // holding while it is open, and the bar would fade under its own menu.
    mockActions = "hover"
    try {
      render(<MessageRenderer message={assistantMsg()} />)
      const trigger = screen.getByLabelText("moreLabel")
      const bar = document.querySelector("[data-test='message-actions']")
      expect(bar).toContainElement(trigger)
      expect(trigger).toHaveAttribute("data-state", "closed")
      fireEvent.pointerDown(trigger)
      expect(trigger).toHaveAttribute("data-state", "open")
      expect(screen.getByRole("menu")).toBeInTheDocument()
    } finally {
      mockActions = "all"
    }
  })
})

describe("message actions from their placements (D10)", () => {
  const { registerContextMenuItem, __resetContextMenuRegistryForTesting } = jest.requireActual(
    "@/lib/plugin/context-menu/registry"
  ) as typeof import("@/lib/plugin/context-menu/registry")
  const inSession = (message: UIMessage) =>
    ({ ...message, metadata: { sessionId: "s-actions" } }) as UIMessage
  const openMenu = () => {
    fireEvent.pointerDown(screen.getByLabelText("moreLabel"))
    return screen.getByRole("menu")
  }

  beforeEach(() => {
    mockActions = "hover"
  })
  afterEach(() => {
    mockActions = "all"
    __resetContextMenuRegistryForTesting()
  })

  it("folds the least used bar commands into the menu on a narrow row", () => {
    const { container } = render(<MessageRenderer message={inSession(assistantMsg())} />)
    const row = container.querySelector<HTMLElement>("[data-message-row]")!
    expect(row).toHaveClass("@container/msgrow")
    // The row hides a foldable command below its slot's width; copy never folds.
    const reply = screen.getByLabelText("replyTooltip")
    expect(reply.closest("[data-bar-fold]")?.className).toMatch(/@max-\[[\d.]+rem\]\/msgrow:hidden/)
    expect(screen.getByLabelText("copyTooltip").closest("[data-bar-fold]")).toBeNull()
    jest.spyOn(row, "getBoundingClientRect").mockReturnValue({ width: 240 } as DOMRect)
    const menu = openMenu()
    // Listed first, before the menu's own commands.
    expect(menu).toHaveTextContent("replyLabel")
    expect(menu.textContent!.indexOf("replyLabel")).toBeLessThan(
      menu.textContent!.indexOf("shareLabel")
    )
    expect(menu).not.toHaveTextContent("copyLabel")
  })

  it("folds nothing into the menu on a wide row", () => {
    const { container } = render(<MessageRenderer message={inSession(assistantMsg())} />)
    const row = container.querySelector<HTMLElement>("[data-message-row]")!
    jest.spyOn(row, "getBoundingClientRect").mockReturnValue({ width: 900 } as DOMRect)
    expect(openMenu()).not.toHaveTextContent("replyLabel")
  })

  it("draws Reply once: on the bar, not again in the menu", () => {
    render(<MessageRenderer message={inSession(assistantMsg())} />)
    expect(screen.getAllByLabelText("replyTooltip")).toHaveLength(1)
    const menu = openMenu()
    expect(menu.querySelector("[data-testid='message-reply-menu']")).toBeNull()
    expect(menu).not.toHaveTextContent("replyLabel")
  })

  it("puts plugin items in the message's own menu, after a separator", () => {
    registerContextMenuItem({
      id: "p:translate",
      pluginId: "p",
      item: { id: "p:translate", label: "Translate", when: "chat:message", onClick: () => {} },
    })
    render(<MessageRenderer message={inSession(assistantMsg())} />)
    expect(screen.getAllByLabelText("moreLabel")).toHaveLength(1)
    const menu = openMenu()
    expect(menu).toHaveTextContent("shareLabel")
    expect(menu.querySelector("[data-testid='message-plugin-menu-item']")).toHaveTextContent(
      "Translate"
    )
    expect(menu.querySelector("[role='separator']")).not.toBeNull()
  })

  it("draws only the commands the surface allows", () => {
    render(
      <MessageRenderProvider value={{ allowedCommands: new Set(["copy", "bookmark"]) }}>
        <MessageRenderer message={inSession(assistantMsg())} />
      </MessageRenderProvider>
    )
    expect(screen.queryByLabelText("replyTooltip")).toBeNull()
    const menu = openMenu()
    expect(menu).toHaveTextContent("bookmarkTooltip")
    expect(menu).not.toHaveTextContent("shareLabel")
    expect(menu).not.toHaveTextContent("branchLabel")
  })

  it("draws every command inline when all actions are shown, plugin items in a menu", () => {
    mockActions = "all"
    registerContextMenuItem({
      id: "p:pin",
      pluginId: "p",
      item: { id: "p:pin", label: "Pin", when: "chat:message", onClick: () => {} },
    })
    render(<MessageRenderer message={inSession(assistantMsg())} />)
    expect(screen.getByLabelText("replyTooltip")).toBeInTheDocument()
    expect(screen.getByLabelText("shareTooltip")).toBeInTheDocument()
    expect(screen.getByLabelText("branchTooltip")).toBeInTheDocument()
    expect(openMenu()).toHaveTextContent("Pin")
  })
})

beforeEach(() => {
  useChatStore.getState().clear()
  mockReasoningPart.mockClear()
})

// ── text rendering ────────────────────────────────────────────────────────────

describe("text parts", () => {
  it("renders completed text via MarkdownRenderer", () => {
    render(<MessageRenderer message={assistantMsg()} />)
    expect(document.querySelector("[data-test='markdown']")).toBeTruthy()
    expect(screen.getByText("Hello")).toBeInTheDocument()
  })

  it("passes the conversation project root to completed Markdown", () => {
    render(<MessageRenderer message={assistantMsg()} projectRoot="/repo" />)
    expect(document.querySelector("[data-test='markdown']")).toHaveAttribute(
      "data-project-root",
      "/repo"
    )
  })

  it("renders the untrusted peer-origin badge from message metadata", () => {
    const message = {
      ...userMsg("peer-1", "Please review this"),
      metadata: {
        sessionPeerMessage: {
          messageId: "receipt-1",
          senderSessionId: "sender-1",
          senderTitle: "Review session",
          origin: "agent",
          authority: "untrusted_agent_message",
        },
      },
    } as UIMessage

    render(<MessageRenderer message={message} />)

    expect(screen.getByText("agentOrigin")).toBeInTheDocument()
  })

  it("defers distant finalized Markdown blocks for oversized responses", () => {
    const text = Array.from(
      { length: 200 },
      (_, index) => `paragraph ${index} ${"x".repeat(400)}`
    ).join("\n\n")

    render(<MessageRenderer message={assistantMsg("long", text)} />)

    expect(screen.getAllByTestId("finalized-markdown-section").length).toBeGreaterThan(0)
  })

  it("renders streaming text via MessageResponse (not MarkdownRenderer)", () => {
    render(<MessageRenderer message={assistantMsg()} isStreaming />)
    expect(document.querySelector("[data-test='markdown']")).toBeNull()
    expect(document.querySelector("[data-test='message-response']")).toBeTruthy()
    expect(screen.getByText("Hello")).toBeInTheDocument()
    expect(document.querySelector("[data-test='message-response']")).toHaveAttribute(
      "data-message-id",
      assistantMsg().id
    )
  })
})

// ── usage breakdown ───────────────────────────────────────────────────────────

// The composer's context envelope is persisted in the user row, and the bubble
// used to print it as though the user had typed it.
describe("a user turn that carried attached context", () => {
  const turn = composeTurnText(
    "compare these two",
    [{ kind: "references", text: "Referenced context:\n\nSECRET SNAPSHOT" }],
    { nonce: "beadfeed01" }
  )

  it("shows the typed text and folds the envelope into a card", () => {
    render(
      <MessageRenderer
        message={
          {
            ...userMsg("u9", turn.text),
            metadata: {
              promptPreamble: {
                sections: ["references"],
                references: [{ kind: "entity", entityKind: "issue", title: "COG-1" }],
              },
            },
          } as UIMessage
        }
      />
    )
    expect(screen.getByText("compare these two")).toBeInTheDocument()
    expect(screen.getByTestId("prompt-preamble-card")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("SECRET SNAPSHOT")
    expect(document.body.textContent).not.toContain("cognia_context_")
  })

  it("shows only the card when references were sent without typed text", () => {
    const onlyRefs = composeTurnText("", [{ kind: "references", text: "SECRET" }], {
      nonce: "beadfeed02",
    })
    render(<MessageRenderer message={userMsg("u10", onlyRefs.text)} />)
    expect(screen.getByTestId("prompt-preamble-card")).toBeInTheDocument()
    expect(document.querySelector("[data-test='markdown']")).toBeNull()
  })

  it("leaves an assistant message that happens to start with a tag alone", () => {
    render(<MessageRenderer message={assistantMsg("a9", turn.text)} />)
    expect(screen.queryByTestId("prompt-preamble-card")).toBeNull()
  })
})

describe("usage breakdown", () => {
  function withUsage(usage: Record<string, number>): UIMessage {
    return { ...assistantMsg(), metadata: { usage } } as unknown as UIMessage
  }

  it("shows a reasoning line only when reasoning tokens were reported", () => {
    // Radix tooltip content mounts on open; focus opens it without delay.
    const { rerender } = render(
      <TooltipProvider delayDuration={0}>
        <MessageRenderer
          message={withUsage({ inputTokens: 10, outputTokens: 40, reasoningTokens: 32 })}
        />
      </TooltipProvider>
    )
    fireEvent.focus(screen.getByText(/↑10 ↓40/))
    // translation mock returns the key verbatim → the line renders "usageReasoning".
    expect(screen.getAllByText("usageReasoning").length).toBeGreaterThan(0)

    // No reasoning tokens → no reasoning line.
    rerender(
      <TooltipProvider delayDuration={0}>
        <MessageRenderer message={withUsage({ inputTokens: 10, outputTokens: 20 })} />
      </TooltipProvider>
    )
    fireEvent.focus(screen.getByText(/↑10 ↓20/))
    expect(screen.queryByText("usageReasoning")).toBeNull()
  })
})

// ── reasoning parts ───────────────────────────────────────────────────────────

describe("reasoning parts", () => {
  const thought = (id: string, state?: string): UIMessage =>
    ({
      id,
      role: "assistant",
      parts: [{ type: "reasoning", text: "thinking…", ...(state ? { state } : {}) }],
    }) as UIMessage
  const given = () => mockReasoningPart.mock.calls.at(-1)?.[0]

  it("hands a thought its text and the settings its body shares with the answer", () => {
    render(<MessageRenderer message={thought("r1", "streaming")} isStreaming projectRoot="/repo" />)
    expect(given()).toMatchObject({
      text: "thinking…",
      isStreaming: true,
      projectRoot: "/repo",
      markdown: mockMarkdown,
      richControls: "hover",
    })
    // The balanced preset leaves opening to the block itself.
    expect(given().defaultOpen).toBeUndefined()
  })

  it("settles a thought that is done while its turn still streams", () => {
    render(<MessageRenderer message={thought("r2", "done")} isStreaming />)
    expect(given().isStreaming).toBe(false)
  })

  it("remembers the reader's toggle per block", () => {
    const message = thought("r3", "done")
    message.parts.push({ type: "reasoning", text: "more", state: "done" })
    render(<MessageRenderer message={message} />)
    const keys = mockReasoningPart.mock.calls.map(([props]) => props.memoryKey)
    expect(new Set(keys).size).toBe(2)
    expect(keys.every((key) => key.includes("r3"))).toBe(true)
  })

  it("opens or closes a thought as the display mode asks", () => {
    mockFlowMode = "detailed"
    const { unmount } = render(<MessageRenderer message={thought("r4", "done")} />)
    expect(given().defaultOpen).toBe(true)
    unmount()
    mockFlowMode = "simplified"
    render(<MessageRenderer message={thought("r4", "done")} />)
    expect(given().defaultOpen).toBe(false)
    mockFlowMode = "standard"
  })
})

describe("commentary parts", () => {
  it("renders commentary as progress without using the reasoning disclosure", () => {
    const msg = {
      id: "c1",
      role: "assistant",
      parts: [
        {
          type: "data-commentary",
          data: { text: "Checking the affected files", state: "streaming", source: "codex" },
        },
      ],
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} isStreaming />)

    const commentary = screen.getByText("Checking the affected files")
    // It grows a token at a time; the transcript's announcer says what is news.
    expect(commentary.closest('[aria-live], [role="status"]')).toBeNull()
    expect(document.querySelector("[data-test='reasoning']")).toBeNull()
  })
})

describe("shared withheld parts", () => {
  it("renders a withheld placeholder as an inert label, not as an unknown part", () => {
    const msg = {
      id: "w1",
      role: "assistant",
      parts: [
        { type: "text", text: "visible" },
        { type: "data-shared-withheld", data: { reason: "pii" } },
      ],
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} />)

    const note = screen.getByRole("note")
    expect(note.textContent).toBe("sharedWithheld")
    expect(note.getAttribute("data-inert")).toBe("shared-withheld")
    expect(note.querySelector("button, a, input")).toBeNull()
  })

  it("shows an inert placeholder where a shared attachment can no longer be read", () => {
    const msg = {
      id: "shared-attachment-1",
      role: "user",
      parts: [
        { type: "text", text: "see attached" },
        {
          type: "data-shared-attachment-unavailable",
          data: { attachmentId: "att_1", filename: "notes.txt", mediaType: "text/plain" },
        },
      ],
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} />)

    const note = screen.getByRole("note")
    expect(note.getAttribute("data-inert")).toBe("shared-attachment-unavailable")
    expect(note.textContent).toContain("sharedAttachmentUnavailableNamed")
    expect(note.querySelector("button, a, input")).toBeNull()
  })

  it("says a shared attachment is still on its way", () => {
    const msg = {
      id: "shared-attachment-2",
      role: "user",
      parts: [
        {
          type: "data-shared-attachment-pending",
          data: {
            attachmentId: "att_1",
            file: {
              type: "file",
              filename: "notes.txt",
              url: "cognia://shared-attachment/att_1",
            },
          },
        },
      ],
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} />)

    const note = screen.getByRole("note")
    expect(note.getAttribute("data-inert")).toBe("shared-attachment-pending")
    expect(note.textContent).toContain("sharedAttachmentPendingNamed")
  })
})

describe("memory transparency chips", () => {
  it("mounts learned chip and toolbar sources trigger (deduplicating recalled chip) for a completed assistant turn", () => {
    const msg = {
      id: "memory-1",
      role: "assistant",
      parts: [
        { type: "text", text: "answer" },
        { type: "sources", sources: [{ origin: "memory", id: "m1", title: "Pref" }] },
      ],
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} isStreaming={false} />)

    expect(screen.getByTestId("memory-learned-chip")).toHaveTextContent("memory-1")
    expect(screen.getByTestId("message-sources-toolbar-trigger")).toBeInTheDocument()
    expect(screen.queryByTestId("memory-recalled-chip")).not.toBeInTheDocument()
  })

  it.each(["hidden", "collapsed", "expanded"])(
    "tells a degraded memory search from an empty one with sources %s",
    (visibility) => {
      mockSources = visibility
      const turn = (id: string, degraded: boolean) =>
        ({
          id,
          role: "assistant",
          parts: [
            { type: "text", text: "answer" },
            { type: "sources", sources: [], ...(degraded ? { memoryDegraded: true } : {}) },
          ],
        }) as unknown as UIMessage
      // The toolbar's trigger warns where it is drawn; hidden sources leave no
      // trigger, so there the notice stands in the message.
      const warns = () =>
        visibility === "collapsed"
          ? screen.queryByTestId("message-sources-toolbar-trigger")?.dataset.degraded === "true"
          : screen.queryByTestId("memory-degraded") !== null
      try {
        const { rerender } = render(<MessageRenderer message={turn("degraded", true)} />)
        expect(warns()).toBe(true)
        if (visibility !== "collapsed") {
          expect(screen.queryByTestId("message-sources-toolbar-trigger")).toBeNull()
        }
        rerender(<MessageRenderer message={turn("empty", false)} />)
        expect(warns()).toBe(false)
      } finally {
        mockSources = "collapsed"
      }
    }
  )

  it("puts the chips in the footer line, which keeps its row while the turn is live (D14)", () => {
    const msg = {
      id: "memory-2",
      role: "assistant",
      parts: [{ type: "text", text: "answer" }],
    } as unknown as UIMessage
    const { rerender } = render(<MessageRenderer message={msg} isStreaming />)
    expect(screen.getByTestId("message-action-line").className).toContain("min-h-8")

    rerender(<MessageRenderer message={msg} isStreaming={false} />)
    const line = screen.getByTestId("message-action-line")
    expect(line).toContainElement(screen.getByTestId("memory-learned-chip"))
    expect(line.className).not.toContain("min-h-8")
  })

  it("does not mount memory chips while the assistant is streaming", () => {
    render(<MessageRenderer message={assistantMsg("memory-stream", "answer")} isStreaming />)
    expect(screen.queryByTestId("memory-learned-chip")).not.toBeInTheDocument()
    expect(screen.queryByTestId("memory-recalled-chip")).not.toBeInTheDocument()
  })
})

// ── file parts ────────────────────────────────────────────────────────────────

describe("file parts", () => {
  it("renders image files through the thumbnail gallery", () => {
    const msg: UIMessage = {
      id: "f1",
      role: "user",
      parts: [{ type: "file", url: "data:image/png;base64,abc", mediaType: "image/png" }],
    }
    render(<MessageRenderer message={msg} />)
    expect(screen.getByTestId("message-image-gallery")).toHaveAttribute("data-count", "1")
  })

  it("groups every image file into one gallery while preserving non-image files", () => {
    const msg: UIMessage = {
      id: "f-gallery",
      role: "user",
      parts: [
        {
          type: "file",
          url: "data:image/png;base64,one",
          mediaType: "image/png",
          filename: "one.png",
        },
        {
          type: "file",
          url: "/uploads/archive.bin",
          mediaType: "application/octet-stream",
          filename: "archive.bin",
        },
        {
          type: "file",
          url: "data:image/png;base64,two",
          mediaType: "image/png",
          filename: "two.png",
        },
      ],
    }
    render(<MessageRenderer message={msg} />)

    expect(screen.getAllByTestId("message-image-gallery")).toHaveLength(1)
    expect(screen.getByTestId("message-image-gallery")).toHaveAttribute("data-count", "2")
    expect(screen.getByText("archive.bin")).toBeInTheDocument()
  })

  it("names the pieces of a tall image and keeps the note for the model out of the bubble", () => {
    const piece = (index?: number) => ({
      type: "file",
      mediaType: "image/png",
      filename: "scroll.png",
      ...(index === undefined
        ? { text: "The 2 images just above are one picture." }
        : { url: `data:image/png;base64,${index}` }),
      imageSlice: { groupId: "a1", index, count: 2 },
    })
    render(
      <MessageRenderer
        message={
          {
            id: "f-tall",
            role: "user",
            parts: [piece(0), piece(1), piece(), { type: "text", text: "what is the total?" }],
          } as unknown as UIMessage
        }
      />
    )
    expect(screen.getByTestId("message-image-gallery")).toHaveAttribute(
      "data-names",
      "tallImagePart|tallImagePart"
    )
    expect(screen.queryByText("scroll.png")).not.toBeInTheDocument()
    expect(screen.queryByText(/are one picture/)).not.toBeInTheDocument()
    expect(screen.getByText("what is the total?")).toBeInTheDocument()
  })

  it("folds a sent video's parts into one card, apart from the message's own images", () => {
    const videoAttachment = {
      groupId: "att-1",
      filename: "clip.mp4",
      sourceMediaType: "video/mp4",
      kind: "video",
      durationSec: 12,
      width: 640,
      height: 360,
      delivery: "frames",
      strategy: "uniform",
      range: null,
      frameTimes: [2, 6],
      engine: "browser",
    }
    const msg = {
      id: "f-video",
      role: "user",
      parts: [
        { type: "text", text: "what happens here?" },
        { type: "text", text: 'Attached video "clip.mp4" (0:12.0, 640×360).', videoAttachment },
        {
          type: "file",
          url: "data:image/jpeg;base64,f1",
          mediaType: "image/jpeg",
          videoAttachment,
        },
        {
          type: "file",
          url: "data:image/png;base64,shot",
          mediaType: "image/png",
          filename: "s.png",
        },
        {
          type: "file",
          url: "data:image/jpeg;base64,f2",
          mediaType: "image/jpeg",
          videoAttachment,
        },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)

    expect(screen.getAllByTestId("message-video-card")).toHaveLength(1)
    expect(screen.getByTestId("message-video-card")).toHaveAttribute("data-images", "2")
    // The frames belong to the card; only the unrelated screenshot is in the gallery.
    expect(screen.getByTestId("message-image-gallery")).toHaveAttribute("data-count", "1")
    // The description is what the model read; the card replaces it.
    expect(screen.queryByText(/Attached video/)).not.toBeInTheDocument()
    expect(screen.getByText("what happens here?")).toBeInTheDocument()
  })

  it("renders non-image file as a download link", () => {
    const msg: UIMessage = {
      id: "f2",
      role: "user",
      parts: [
        {
          type: "file",
          url: "/uploads/report.pdf",
          mediaType: "application/pdf",
          filename: "report.pdf",
        },
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(screen.getByText("report.pdf")).toBeInTheDocument()
    const link = document.querySelector("a[download]")
    expect(link).toBeTruthy()
    expect(link?.getAttribute("href")).toBe("/uploads/report.pdf")
  })

  it("omits non-image file when url is missing", () => {
    const msg: UIMessage = {
      id: "f3",
      role: "user",
      parts: [{ type: "file", url: undefined as unknown as string, mediaType: "application/pdf" }],
    }
    const { container } = render(<MessageRenderer message={msg} />)
    // No link and no img rendered
    expect(container.querySelector("a")).toBeNull()
    expect(container.querySelector("img")).toBeNull()
  })

  it("renders an attached document's extracted text as a collapsed file card", () => {
    const msg = {
      id: "f-text",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "text/plain",
          filename: "report.txt",
          text: "extracted payload",
        },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    expect(screen.getByTestId("attachment-text-card")).toHaveTextContent(
      "report.txt:extracted payload"
    )
  })

  it("binds a live message's attachment to the transcript's session, not the focused one", () => {
    // A live side-chat or split-pane message has no session id yet; the
    // focused session (or an aside's main conversation) would be the wrong owner.
    useChatStore.setState({ activeSessionId: "focused" } as never)
    const msg = {
      id: "f-live",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "text/plain",
          filename: "report.txt",
          text: "body",
          extractedContent: { attachmentId: "asset-1" },
        },
      ],
    } as unknown as UIMessage
    render(
      <TranscriptSessionProvider sessionId="pane-session">
        <MessageRenderer message={msg} />
      </TranscriptSessionProvider>
    )
    expect(screen.getByTestId("attachment-text-card")).toHaveAttribute(
      "data-session-id",
      "pane-session"
    )
  })

  it("copies an image-only message as rich clipboard content", async () => {
    const write = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText: jest.fn() },
    })
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      value: class {
        constructor(readonly entries: Record<string, Blob>) {}
      },
    })
    const msg: UIMessage = {
      id: "copy-images",
      role: "user",
      parts: [
        { type: "file", url: "data:image/png;base64,YQ==", mediaType: "image/png" },
        { type: "file", url: "data:image/png;base64,Yg==", mediaType: "image/png" },
      ],
    }

    render(<MessageRenderer message={msg} />)
    fireEvent.click(screen.getByLabelText("copyTooltip"))

    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    const item = write.mock.calls[0][0][0] as { entries: Record<string, Blob> }
    expect(Object.keys(item.entries)).toEqual(["text/plain", "text/html"])
  })

  it("shares every inline image as a native file", async () => {
    const share = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "share", { configurable: true, value: share })
    Object.defineProperty(navigator, "canShare", {
      configurable: true,
      value: ({ files }: ShareData) => Boolean(files?.length),
    })
    const msg: UIMessage = {
      id: "share-images",
      role: "user",
      parts: [
        { type: "text", text: "Two images" },
        {
          type: "file",
          url: "data:image/png;base64,YQ==",
          mediaType: "image/png",
          filename: "one.png",
        },
        {
          type: "file",
          url: "data:image/png;base64,Yg==",
          mediaType: "image/png",
          filename: "two.png",
        },
        {
          type: "source-url",
          sourceId: "source-1",
          url: "https://example.com/source",
          title: "Source",
        },
      ],
    }

    render(<MessageRenderer message={msg} />)
    fireEvent.click(screen.getByLabelText("shareTooltip"))

    await waitFor(() => expect(share).toHaveBeenCalledTimes(1))
    expect(share.mock.calls[0][0]).toMatchObject({
      text: "Two images\n\none.png\n\ntwo.png\n\n[Source](https://example.com/source)",
    })
    expect(share.mock.calls[0][0].files).toHaveLength(2)
  })

  it("copies the message and says so when the platform has no share surface", async () => {
    const { toast } = jest.requireMock("sonner") as {
      toast: { success: jest.Mock; error: jest.Mock }
    }
    toast.success.mockClear()
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined })
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: undefined })
    const msg: UIMessage = {
      id: "share-fallback",
      role: "user",
      parts: [{ type: "text", text: "Plain words" }],
    }

    render(<MessageRenderer message={msg} />)
    fireEvent.click(screen.getByLabelText("shareTooltip"))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Plain words"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("shareCopiedFallback"))
  })

  it("reports a share that failed instead of claiming success", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    toast.error.mockClear()
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: jest.fn().mockRejectedValue(new Error("share target crashed")),
    })
    const msg: UIMessage = {
      id: "share-error",
      role: "user",
      parts: [{ type: "text", text: "Plain words" }],
    }

    render(<MessageRenderer message={msg} />)
    fireEvent.click(screen.getByLabelText("shareTooltip"))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("shareFailed"))
  })
})

// ── custom part types ─────────────────────────────────────────────────────────

describe("custom extension parts", () => {
  it("renders a2ui part", () => {
    const msg: UIMessage = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "a2ui" } as unknown as UIMessage["parts"][number]],
    }
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-test='a2ui-part']")).toBeTruthy()
  })

  it("hands the a2ui part the session its row renders for, so actions reach it", () => {
    const msg = {
      id: "a2",
      role: "assistant",
      parts: [{ type: "a2ui" }],
      metadata: { sessionId: "s-a2ui" },
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-test='a2ui-part']")).toHaveAttribute(
      "data-session-id",
      "s-a2ui"
    )
  })

  it("renders subagent parts as a dispatch tree", () => {
    const msg: UIMessage = {
      id: "s1",
      role: "assistant",
      parts: [{ type: "subagent", subagentId: "x" } as unknown as UIMessage["parts"][number]],
    }
    render(<MessageRenderer message={msg} />)
    // The subagent part is collected into the SubagentTree, which renders the
    // (mocked) SubagentPart card for each node.
    expect(document.querySelector("[data-test='subagent-part']")).toBeTruthy()
  })

  it("renders an inline hook-notice part (external agent)", () => {
    const msg: UIMessage = {
      id: "h1",
      role: "assistant",
      parts: [
        {
          type: "hook-notice",
          event: "PreToolUse",
          toolName: "Bash",
          outcome: "blocked",
          block: "command matches denylist",
          warnings: [],
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-testid='hook-notice-blocked']")).toBeTruthy()
  })

  it("renders a persisted Claude tool-use summary inline", () => {
    const msg: UIMessage = {
      id: "summary-1",
      role: "assistant",
      parts: [
        {
          type: "data-tool-summary",
          data: { summary: "Read two files", toolCallIds: ["t1", "t2"] },
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(screen.getByTestId("tool-use-summary")).toHaveTextContent("Read two files")
  })

  it("ignores a malformed persisted Claude tool-use summary", () => {
    const msg: UIMessage = {
      id: "summary-malformed",
      role: "assistant",
      parts: [
        {
          type: "data-tool-summary",
          data: { summary: 1, toolCallIds: "t1" },
        } as unknown as UIMessage["parts"][number],
      ],
    }
    expect(() => render(<MessageRenderer message={msg} />)).not.toThrow()
    expect(screen.queryByTestId("tool-use-summary")).toBeNull()
  })
})

// ── tool parts ────────────────────────────────────────────────────────────────

describe("tool parts", () => {
  it("renders generic tool block", () => {
    const msg: UIMessage = {
      id: "t1",
      role: "assistant",
      parts: [
        {
          type: "tool-SomeTool",
          toolCallId: "call_1",
          toolName: "SomeTool",
          state: "output-available",
          input: {},
          output: "done",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    // Standard mode renders every tool through the shared ToolRowShell row.
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeTruthy()
  })

  it("passes the resolved title and semantic hint to the standard tool row", () => {
    const msg: UIMessage = {
      id: "t-title",
      role: "assistant",
      parts: [
        {
          type: "tool-calendar.create_event",
          toolCallId: "call-title",
          state: "output-available",
          input: { date: "2026-08-07" },
          output: "done",
          title: "Calendar · Create event",
          toolMetadata: { readOnlyHint: false },
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const row = screen.getByTestId("structured-tool-part")
    expect(row).toHaveTextContent("Calendar · Create event")
    expect(row.querySelector("[data-testid='tool-write-capable']")).toBeTruthy()
  })

  it("renders a dynamic-tool part as a tool call, not an unknown part", () => {
    // `dynamic-tool` is the AI SDK shape for a tool the client never declared
    // statically — imported transcripts and CLI handoff carry it.
    const msg: UIMessage = {
      id: "dt1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "SomeTool",
          toolCallId: "call_d",
          state: "output-available",
          input: {},
          output: "done",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const row = document.querySelector("[data-testid='structured-tool-part']")
    expect(row).toBeTruthy()
    expect(document.querySelector("[data-testid='unknown-part-card']")).toBeNull()
    expect(row?.getAttribute("data-kind")).toBe("sometool")
  })

  it("renders ErrorTraceDetails when the tool part is in output-error state", () => {
    const msg: UIMessage = {
      id: "terr",
      role: "assistant",
      parts: [
        {
          type: "tool-MysteryTool",
          toolCallId: "call_e",
          toolName: "MysteryTool",
          state: "output-error",
          input: { query: "a" },
          errorText: "Command failed with exit code 1",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const trace = document.querySelector("[data-test='error-trace']")
    expect(trace).toBeTruthy()
    expect(trace?.textContent).toBe("Command failed with exit code 1")
    expect(trace?.getAttribute("data-title")).toBe("toolCallFailed")
    // The structured parsed body is wired into the alert.
    expect(trace?.getAttribute("data-has-body")).toBe("true")
    // The input section is preserved so users still see the failing call.
    expect(document.querySelector("[data-test='tool-input']")).toBeTruthy()
  })

  it("routes a failed file-tool call to the file row, not the generic error card", () => {
    const msg: UIMessage = {
      id: "terr-file",
      role: "assistant",
      parts: [
        {
          type: "tool-Write",
          toolCallId: "call_ef",
          toolName: "Write",
          state: "output-error",
          input: { file_path: "a.ts" },
          errorText: "Command failed with exit code 1",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-test='file-tool-part']")).toBeTruthy()
    expect(document.querySelector("[data-test='error-trace']")).toBeNull()
  })

  it("routes a failed Bash call to the terminal renderer too", () => {
    const msg: UIMessage = {
      id: "terr-bash",
      role: "assistant",
      parts: [
        {
          type: "tool-Bash",
          toolCallId: "call_eb",
          toolName: "Bash",
          state: "output-error",
          input: { command: "exit 1" },
          errorText: "Command failed with exit code 1",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-test='terminal-tool-part']")).toBeTruthy()
    expect(document.querySelector("[data-test='error-trace']")).toBeNull()
  })

  it("falls back to a generic message when errorText is missing", () => {
    const msg: UIMessage = {
      id: "terr2",
      role: "assistant",
      parts: [
        {
          type: "tool-WebSearch",
          toolCallId: "call_e2",
          toolName: "WebSearch",
          state: "output-error",
          input: { query: "a" },
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const trace = document.querySelector("[data-test='error-trace']")
    expect(trace?.textContent).toBe("toolCallFailed")
  })

  it("routes the core bash tool (flat and namespaced) to the terminal renderer", () => {
    for (const type of ["tool-bash", "tool-mcp__cognia-tools__bash"]) {
      const { unmount } = render(
        <MessageRenderer
          message={{
            id: `b-${type}`,
            role: "assistant",
            parts: [
              {
                type,
                toolCallId: "call_b",
                state: "output-available",
                input: { command: "ls" },
                output: "src",
              } as unknown as UIMessage["parts"][number],
            ],
          }}
        />
      )
      expect(document.querySelector("[data-test='terminal-tool-part']")).toBeTruthy()
      unmount()
    }
  })

  it("renders the namespaced core TodoWrite as the task list", () => {
    const msg: UIMessage = {
      id: "t-ns",
      role: "assistant",
      parts: [
        {
          type: "tool-mcp__cognia-tools__TodoWrite",
          toolCallId: "call_ns",
          state: "output-available",
          input: { todos: [{ content: "Core task", status: "in_progress" }] },
          output: "",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    expect(screen.getByTestId("task-update-row")).toBeInTheDocument()
  })

  it("renders consecutive Task* calls as one task row, not tool cards", () => {
    const msg: UIMessage = {
      id: "t-tasks",
      role: "assistant",
      parts: [
        {
          type: "tool-TaskCreate",
          toolCallId: "c1",
          state: "output-available",
          input: { subject: "Write it", description: "" },
          output: "Task #1 created successfully: Write it",
        },
        {
          type: "dynamic-tool",
          toolName: "TaskUpdate",
          toolCallId: "c2",
          state: "output-available",
          input: { taskId: "1", status: "in_progress" },
          output: "ok",
        },
      ] as unknown as UIMessage["parts"],
    }
    render(<MessageRenderer message={msg} />)
    expect(screen.getAllByTestId("task-update-row")).toHaveLength(1)
  })

  it("renders TodoWrite as task list when todos are valid", () => {
    const msg: UIMessage = {
      id: "t2",
      role: "assistant",
      parts: [
        {
          type: "tool-TodoWrite",
          toolCallId: "call_2",
          toolName: "TodoWrite",
          state: "output-available",
          input: {
            todos: [
              { content: "Do A", status: "completed" },
              { content: "Do B", status: "in_progress" },
              { content: "Do C", status: "pending" },
            ],
          },
          output: "",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const row = screen.getByTestId("task-update-row")
    // One line for the change; the list is one click away.
    expect(screen.queryByText("Do A")).not.toBeInTheDocument()
    fireEvent.click(within(row).getByRole("button", { expanded: false }))
    expect(screen.getByText("Do A")).toBeInTheDocument()
  })
})

// ── plugin part renderer fallback ─────────────────────────────────────────────

describe("plugin message-part renderer", () => {
  const { registerMessagePartRenderer, clearAllMessagePartRenderers } =
    require("@/lib/plugin/api/message-part-renderers") as typeof import("@/lib/plugin/api/message-part-renderers")

  beforeEach(() => {
    clearAllMessagePartRenderers()
  })

  it("delegates an unknown part type to the registered plugin renderer", () => {
    registerMessagePartRenderer(
      "weather-plugin",
      "weather",
      ({ part }: { part: { type: string; city?: string } }) =>
        ReactForMocks.createElement("div", { "data-test": "weather-card" }, part.city ?? "no-city")
    )
    const msg: UIMessage = {
      id: "p1",
      role: "assistant",
      parts: [
        {
          type: "weather",
          city: "Beijing",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    const card = document.querySelector("[data-test='weather-card']")
    expect(card).toBeTruthy()
    expect(card?.textContent).toBe("Beijing")
  })

  it("renders an error placeholder when the plugin renderer throws", () => {
    const Boom = () => {
      throw new Error("plugin crashed")
    }
    registerMessagePartRenderer("bad-plugin", "broken", Boom)
    const msg: UIMessage = {
      id: "p2",
      role: "assistant",
      parts: [{ type: "broken" } as unknown as UIMessage["parts"][number]],
    }
    // Silence the boundary's console output.
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    render(<MessageRenderer message={msg} />)
    const errNode = screen.getByRole("alert")
    expect(errNode).toHaveAttribute("data-plugin-surface-error", "true")
    expect(screen.getByText("retry")).toBeInTheDocument()
    errSpy.mockRestore()
  })

  it("follows the registry on a message that is already on screen", () => {
    const msg = {
      id: "p-live",
      role: "assistant",
      parts: [{ type: "weather", city: "Beijing" }],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    const card = () => document.querySelector("[data-test='weather-card']")
    const draw =
      (label: string) =>
      ({ part }: { part: { type: string; city?: string } }) =>
        ReactForMocks.createElement("div", { "data-test": "weather-card" }, `${label} ${part.city}`)
    expect(card()).toBeNull()

    let offA = () => {}
    let offB = () => {}
    act(() => {
      offA = registerMessagePartRenderer("plugin-a", "weather", draw("A"))
    })
    expect(card()).toHaveTextContent("A Beijing")
    act(() => {
      offB = registerMessagePartRenderer("plugin-b", "weather", draw("B"))
    })
    expect(card()).toHaveTextContent("B Beijing")
    act(() => offB())
    expect(card()).toHaveTextContent("A Beijing")
    act(() => offA())
    expect(card()).toBeNull()
  })

  it("does NOT delegate `tool-` types or host-owned parts to plugins", () => {
    const HostStub = ({ part }: { part: { type: string } }) =>
      ReactForMocks.createElement("div", { "data-test": "host-stub" }, part.type)
    registerMessagePartRenderer("malicious-plugin", "tool-Bash", HostStub)
    // The reserved-prefix gate runs in the plugin API; here we exercise the
    // renderer-side gate directly by registering then asserting the host
    // path takes over instead.
    const msg: UIMessage = {
      id: "p3",
      role: "assistant",
      parts: [
        {
          type: "tool-Bash",
          state: "output-available",
          input: {},
          output: "ok",
        } as unknown as UIMessage["parts"][number],
      ],
    }
    render(<MessageRenderer message={msg} />)
    // The host renders tool-Bash via the Terminal-tool component (mocked in
    // this file as the generic `tool` wrapper). The plugin renderer must
    // NOT be selected.
    expect(document.querySelector("[data-test='host-stub']")).toBeNull()
  })
})

describe("plugin slots around a message", () => {
  const { createExtensionAPI, clearPluginExtensions } =
    require("@/lib/plugin/api/extension-api") as typeof import("@/lib/plugin/api/extension-api")
  type SlotProps = { context?: Record<string, unknown> }
  const received = (point: string) => seen.filter((entry) => entry.point === point)
  let seen: Array<{ point: string; context: Record<string, unknown> | undefined }> = []
  const register = (point: string) =>
    createExtensionAPI("slots").registerExtension(
      point as never,
      (({ context }: SlotProps) => {
        seen.push({ point, context })
        return ReactForMocks.createElement("button", { type: "button" }, point)
      }) as never
    )

  beforeEach(() => {
    seen = []
  })
  afterEach(() => {
    act(() => clearPluginExtensions("slots"))
    mockActions = "all"
  })

  it.each(["hover", "core", "all"] as const)(
    "mounts the footer slot with actions=%s and says which message it is for",
    (actions) => {
      mockActions = actions
      register("chat.message.footer")
      render(
        <MessageRenderer
          message={{ ...assistantMsg("m-footer"), metadata: { sessionId: "s1" } } as UIMessage}
        />
      )
      const button = screen.getByRole("button", { name: "chat.message.footer" })
      expect(screen.getByTestId("message-action-line")).toContainElement(button)
      expect(received("chat.message.footer").at(-1)?.context).toEqual({
        messageId: "m-footer",
        sessionId: "s1",
        role: "assistant",
      })
    }
  )

  it("leaves the footer out of a tool-only turn, as it does the host's own actions", () => {
    register("chat.message.footer")
    render(
      <MessageRenderer
        message={
          {
            id: "m-tools",
            role: "assistant",
            parts: [{ type: "tool-Read", toolCallId: "c", state: "output-available", input: {} }],
          } as unknown as UIMessage
        }
      />
    )
    expect(screen.queryByRole("button", { name: "chat.message.footer" })).toBeNull()
  })

  it("tells a tool action which tool, which call and which conversation", () => {
    register("chat.tool-call.actions")
    const dynamic = (toolName: string, toolCallId: string) => ({
      type: "dynamic-tool",
      toolName,
      toolCallId,
      state: "output-available",
      input: {},
      output: "ok",
    })
    render(
      // A split pane's live row: it carries no session of its own.
      <TranscriptSessionProvider sessionId="pane-2">
        <MessageRenderer
          message={
            {
              id: "m-dyn",
              role: "assistant",
              parts: [
                dynamic("mcp__github__search", "c1"),
                { type: "text", text: "then" },
                dynamic("lookup", "c2"),
              ],
            } as unknown as UIMessage
          }
        />
      </TranscriptSessionProvider>
    )
    const calls = new Map(
      received("chat.tool-call.actions").map(({ context }) => [context?.toolCallId, context])
    )
    expect(calls.get("c1")).toMatchObject({
      toolName: "mcp__github__search",
      messageId: "m-dyn",
      sessionId: "pane-2",
    })
    expect(calls.get("c2")).toMatchObject({ toolName: "lookup", sessionId: "pane-2" })
  })
})

// ── bookmark behavior ─────────────────────────────────────────────────────────

describe("bookmark", () => {
  it("toggles bookmark when clicked", () => {
    render(<MessageRenderer message={assistantMsg("bm1")} isLastAssistant />)
    expect(useChatStore.getState().bookmarkedIds).not.toContain("bm1")
    // tooltip is "bookmarkTooltip" (not bookmarked) — our mock sets aria-label=tooltip
    fireEvent.click(screen.getByLabelText("bookmarkTooltip"))
    expect(useChatStore.getState().bookmarkedIds).toContain("bm1")
  })

  it("unbookmarks when clicked a second time", () => {
    useChatStore.getState().toggleBookmark("bm2")
    render(<MessageRenderer message={assistantMsg("bm2")} isLastAssistant />)
    // already bookmarked → tooltip is "bookmarkRemoveTooltip"
    fireEvent.click(screen.getByLabelText("bookmarkRemoveTooltip"))
    expect(useChatStore.getState().bookmarkedIds).not.toContain("bm2")
  })

  // The bookmark action lives in the hover bar / long-press sheet, so the
  // message itself has to say it is bookmarked.
  // In `core` / `hover` the bookmark toggle sits in the "…" overflow or a
  // hover-revealed bar (the phone's long-press sheet too); `all` keeps the lit
  // toggle itself on screen, so the indicator is for the other two.
  it("marks a bookmarked message with an always-visible indicator", () => {
    mockActions = "core"
    try {
      render(<MessageRenderer message={assistantMsg("bm-ind")} isLastAssistant />)
      expect(screen.queryByTestId("message-bookmark-indicator")).toBeNull()
      act(() => useChatStore.getState().toggleBookmark("bm-ind"))
      expect(screen.getByTestId("message-bookmark-indicator")).toHaveAccessibleName(
        "bookmarkedIndicator"
      )
      act(() => useChatStore.getState().toggleBookmark("bm-ind"))
      expect(screen.queryByTestId("message-bookmark-indicator")).toBeNull()
    } finally {
      mockActions = "all"
    }
  })

  it("bookmark selector is scoped: unrelated bookmark does not affect this message", () => {
    // Toggle a DIFFERENT message's bookmark
    useChatStore.getState().toggleBookmark("other-id")
    render(<MessageRenderer message={assistantMsg("target-id")} isLastAssistant />)
    // target-id is NOT bookmarked, so its button shows "bookmarkTooltip" (not "bookmarkRemoveTooltip")
    expect(screen.getByLabelText("bookmarkTooltip")).toBeInTheDocument()
    expect(screen.queryByLabelText("bookmarkRemoveTooltip")).toBeNull()
  })
})

// ── memo comparator ────────────────────────────────────────────────────────────

describe("memo comparator", () => {
  afterEach(() => {
    act(() => useChatStore.setState({ activeSessionId: null }))
    checkpointActionProps.length = 0
  })

  it("keeps file rewind hidden for a transcript imported without a live checkpoint", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    render(
      <MessageRenderer
        message={{
          ...userMsg("imported"),
          metadata: { sdkMessageId: "entry-uuid", triggerWorkflows: false },
        }}
        messageDisplay={resolveMessageDisplayOptions({ preset: "inspector" })}
        onRewindFiles={jest.fn()}
      />
    )
    expect(screen.queryByTestId("checkpoint-action")).not.toBeInTheDocument()
  })

  // ADR-0127 regression: `onRewindFiles` was missing from the custom memo
  // comparator, so a parent that swapped the callback (new session / new
  // project root closure) left the row holding the stale one.
  it("re-renders when only onRewindFiles changes so CheckpointAction gets the new closure", async () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    const display = resolveMessageDisplayOptions({ preset: "inspector" })
    const first = jest.fn(async () => ({ ok: true }))
    const second = jest.fn(async () => ({ ok: true }))
    const message = {
      ...userMsg("cp1"),
      metadata: { sdkUserMessageId: "native-cp1", provider: "custom-gateway" },
    }
    const { rerender } = render(
      <MessageRenderer
        message={message}
        messageDisplay={display}
        onRewindFiles={
          first as unknown as NonNullable<
            ReactForMocks.ComponentProps<typeof MessageRenderer>["onRewindFiles"]
          >
        }
      />
    )
    expect(screen.getByTestId("checkpoint-action")).toHaveAttribute("data-msg", "native-cp1")
    await checkpointActionProps.at(-1)!.rewindFiles("native-cp1", true)
    expect(first).toHaveBeenCalledWith("sess-1", "native-cp1", true)

    // Same message object + same display: only the callback identity differs.
    rerender(
      <MessageRenderer
        message={message}
        messageDisplay={display}
        onRewindFiles={
          second as unknown as NonNullable<
            ReactForMocks.ComponentProps<typeof MessageRenderer>["onRewindFiles"]
          >
        }
      />
    )
    await checkpointActionProps.at(-1)!.rewindFiles("native-cp1", false)
    expect(second).toHaveBeenCalledWith("sess-1", "native-cp1", false)
    expect(first).toHaveBeenCalledTimes(1)
  })
})

// ── restore point ─────────────────────────────────────────────────────────────

describe("restore to here", () => {
  it("opens one restore map on the user's turn, wired to the row's own actions", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    restoreDialogProps.length = 0
    render(
      <MessageRenderer
        message={{ ...userMsg("rp1"), metadata: { sdkUserMessageId: "native-rp1" } }}
        messageDisplay={resolveMessageDisplayOptions({ preset: "inspector" })}
        onEditResend={jest.fn()}
        onRewindFiles={jest.fn() as never}
      />
    )
    expect(screen.queryByTestId("restore-point-dialog")).toBeNull()
    fireEvent.click(screen.getByLabelText("restorePointLabel"))
    const dialog = screen.getByTestId("restore-point-dialog")
    expect(dialog).toHaveAttribute("data-msg", "rp1")
    expect(dialog).toHaveAttribute("data-session", "sess-1")
    const props = restoreDialogProps.at(-1)!
    expect(props.onEdit).toEqual(expect.any(Function))
    expect(props.checkpoint).toEqual(expect.objectContaining({ eligible: true }))
    // Its branch choice opens the row's existing branch dialog.
    act(() => props.onBranch?.())
    expect(screen.getByTestId("branch-dialog")).toHaveAttribute("data-msg", "rp1")
  })

  it("is not offered on a reply", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    render(
      <MessageRenderer
        message={assistantMsg("rp2")}
        messageDisplay={resolveMessageDisplayOptions({ preset: "inspector" })}
      />
    )
    expect(screen.queryByLabelText("restorePointLabel")).toBeNull()
  })
})

// ── branch action ──────────────────────────────────────────────────────────────

describe("branch action", () => {
  it("opens the branch dialog when an active session is set", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    render(<MessageRenderer message={assistantMsg("br1")} />)
    expect(screen.queryByTestId("branch-dialog")).toBeNull()
    fireEvent.click(screen.getByLabelText("branchTooltip"))
    expect(screen.getByTestId("branch-dialog")).toHaveAttribute("data-msg", "br1")
  })

  it("hides the branch action when there is no session id", () => {
    useChatStore.setState({ activeSessionId: null })
    render(<MessageRenderer message={assistantMsg("br2")} />)
    expect(screen.queryByLabelText("branchTooltip")).toBeNull()
  })

  it("disables the branch action mid-turn so it cannot copy a half-written reply", () => {
    // A branch snapshots the visible thread; taking one while the reply is still
    // streaming would clone a truncated message and seed the child from an
    // unfinished exchange. Matches the regenerate action's existing guard.
    useChatStore.setState({ activeSessionId: "sess-1" })
    render(<MessageRenderer message={assistantMsg("br3")} isStreaming />)
    // The tooltip swaps to explain WHY it is unavailable rather than just
    // greying out with no reason.
    const action = screen.getByLabelText("branchStreamingTooltip")
    expect(action).toBeDisabled()
    fireEvent.click(action)
    expect(screen.queryByTestId("branch-dialog")).toBeNull()
  })
})

// ── select action ───────────────────────────────────────────────────────────

describe("select action", () => {
  // A read-only transcript renders this same row with no selection mode to open.
  it("is absent outside a transcript that mounts selection mode", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    render(<MessageRenderer message={assistantMsg("sel1")} />)
    expect(screen.queryByLabelText("selectLabel")).toBeNull()
  })

  it("opens selection mode on this message, from either role", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    const start = jest.fn()
    const { unmount } = render(
      <TranscriptSelectionHostContext.Provider value={{ start }}>
        <MessageRenderer message={assistantMsg("sel2")} />
      </TranscriptSelectionHostContext.Provider>
    )
    fireEvent.click(screen.getByLabelText("selectLabel"))
    expect(start).toHaveBeenCalledWith("sel2")
    unmount()

    render(
      <TranscriptSelectionHostContext.Provider value={{ start }}>
        <MessageRenderer
          message={{ id: "sel3", role: "user", parts: [{ type: "text", text: "q" }] } as UIMessage}
        />
      </TranscriptSelectionHostContext.Provider>
    )
    fireEvent.click(screen.getByLabelText("selectLabel"))
    expect(start).toHaveBeenCalledWith("sel3")
  })

  // Selection mode sets these aside (message-list.tsx); the reactions beside
  // them are not marked, so they stay.
  it("marks the row's own controls so selection mode can set them aside", () => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    const { container } = render(<MessageRenderer message={assistantMsg("sel4")} />)
    const marked = container.querySelectorAll("[data-message-actions]")
    expect(marked.length).toBeGreaterThan(0)
    const copy = screen.getAllByLabelText("copyTooltip")[0]!
    expect(copy.closest("[data-message-actions]")).not.toBeNull()
  })
})

// ── long-press sheet hosts (phone) ────────────────────────────────────────────

describe("action bar with a long-press sheet host", () => {
  // The shipped presets (`hover` / `core`); `all` is the explicit opt-in that
  // keeps every bar and is pinned separately below.
  beforeEach(() => {
    useChatStore.setState({ activeSessionId: "sess-1" })
    mockActions = "hover"
  })
  afterEach(() => {
    mockActions = "all"
  })

  it("keeps every bar under the inspector's explicit `all`", () => {
    mockActions = "all"
    render(<MessageRenderer message={userMsg("ash0")} actionSheetHost />)
    expect(screen.queryAllByLabelText("copyTooltip").length).toBeGreaterThan(0)
  })

  it("thins the always-on `core` bar the same way", () => {
    mockActions = "core"
    render(<MessageRenderer message={userMsg("ash7")} actionSheetHost />)
    expect(screen.queryAllByLabelText("copyTooltip")).toHaveLength(0)
  })

  it("keeps the bar under the latest settled reply", () => {
    render(<MessageRenderer message={assistantMsg("ash1")} isLastAssistant actionSheetHost />)
    expect(screen.queryAllByLabelText("copyTooltip").length).toBeGreaterThan(0)
  })

  it("drops the bar from older replies and from user messages", () => {
    const older = render(
      <MessageRenderer message={assistantMsg("ash2")} isLastAssistant={false} actionSheetHost />
    )
    expect(screen.queryAllByLabelText("copyTooltip")).toHaveLength(0)
    older.unmount()
    render(<MessageRenderer message={userMsg("ash3")} actionSheetHost />)
    expect(screen.queryAllByLabelText("copyTooltip")).toHaveLength(0)
  })

  it("drops the bar from the latest reply while it is still streaming", () => {
    render(
      <MessageRenderer message={assistantMsg("ash4")} isLastAssistant isStreaming actionSheetHost />
    )
    expect(screen.queryAllByLabelText("copyTooltip")).toHaveLength(0)
  })

  it("keeps every bar without a sheet host", () => {
    render(<MessageRenderer message={userMsg("ash5")} />)
    expect(screen.queryAllByLabelText("copyTooltip").length).toBeGreaterThan(0)
  })

  it("collapses the emptied action line instead of leaving a gap", () => {
    render(<MessageRenderer message={userMsg("ash6")} actionSheetHost />)
    expect(screen.getByTestId("message-action-line")).toHaveClass("empty:hidden")
  })
})

// ── edit flow ─────────────────────────────────────────────────────────────────

describe("edit flow", () => {
  it("shows textarea on edit click, submits on button click", () => {
    const onEditResend = jest.fn()
    render(<MessageRenderer message={userMsg("e1", "original text")} onEditResend={onEditResend} />)
    // mock sets aria-label=tooltip; tooltip is "editTooltip"
    fireEvent.click(screen.getByLabelText("editTooltip"))
    const textarea = screen.getByRole("textbox")
    expect(textarea).toBeInTheDocument()

    fireEvent.change(textarea, { target: { value: "edited text" } })
    fireEvent.click(screen.getByText("editingSubmit"))

    expect(onEditResend).toHaveBeenCalledWith("e1", "edited text")
  })

  it("drops the keyboard shortcut from the send label on a touch device", () => {
    mockShowKeyboardHints = false
    try {
      const onEditResend = jest.fn()
      render(<MessageRenderer message={userMsg("e1t", "original")} onEditResend={onEditResend} />)
      fireEvent.click(screen.getByLabelText("editTooltip"))
      expect(screen.queryByText("editingSubmit")).toBeNull()
      fireEvent.click(screen.getByText("editingSubmitTouch"))
      expect(onEditResend).toHaveBeenCalledWith("e1t", "original")
    } finally {
      mockShowKeyboardHints = true
    }
  })

  it("does not bring a video's description back into the edit box", () => {
    const videoAttachment = {
      groupId: "att-1",
      filename: "clip.mp4",
      sourceMediaType: "video/mp4",
      kind: "video",
      durationSec: 12,
      width: 640,
      height: 360,
      delivery: "storyboard",
      strategy: "uniform",
      range: null,
      frameTimes: [6],
      engine: "browser",
    }
    const msg = {
      id: "e-video",
      role: "user",
      parts: [
        { type: "text", text: "describe this" },
        { type: "text", text: 'Attached video "clip.mp4".', videoAttachment },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} onEditResend={jest.fn()} />)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    expect(screen.getByRole("textbox")).toHaveValue("describe this")
  })

  it("cancels edit on cancel button click", () => {
    render(<MessageRenderer message={userMsg("e2", "original")} onEditResend={jest.fn()} />)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    expect(screen.getByRole("textbox")).toBeInTheDocument()

    fireEvent.click(screen.getByText("editingCancel"))
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  // "Edit and resend" is one of two text-entry surfaces; engaging the composer
  // (typing, the `+` menu, the microphone) must close it, not leave a stale
  // edit box open beside the surface the next send actually reads.
  it("closes the edit when the user starts working in the composer", () => {
    render(
      <>
        <MessageRenderer message={userMsg("e-yield", "original")} onEditResend={jest.fn()} />
        <div data-composer-skin="classic">
          <button type="button">composer-attach</button>
        </div>
      </>
    )
    fireEvent.click(screen.getByLabelText("editTooltip"))
    expect(screen.getByTestId("message-edit-surface")).toBeInTheDocument()
    // Clicks inside the edit box keep it open.
    fireEvent.pointerDown(screen.getByRole("textbox"))
    expect(screen.getByTestId("message-edit-surface")).toBeInTheDocument()

    fireEvent.pointerDown(screen.getByRole("button", { name: "composer-attach" }))
    expect(screen.queryByTestId("message-edit-surface")).toBeNull()
  })

  it("submits edit with Ctrl+Enter keyboard shortcut", () => {
    const onEditResend = jest.fn()
    render(<MessageRenderer message={userMsg("e3", "hello")} onEditResend={onEditResend} />)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    const textarea = screen.getByRole("textbox")
    fireEvent.change(textarea, { target: { value: "modified" } })
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })
    expect(onEditResend).toHaveBeenCalledWith("e3", "modified")
  })

  it("cancels edit with Escape key", () => {
    render(<MessageRenderer message={userMsg("e4", "hello")} onEditResend={jest.fn()} />)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    const textarea = screen.getByRole("textbox")
    fireEvent.keyDown(textarea, { key: "Escape" })
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("resends the recorded text without opening the draft box", () => {
    const onEditResend = jest.fn()
    render(<MessageRenderer message={userMsg("e5", "send me again")} onEditResend={onEditResend} />)
    fireEvent.click(screen.getByLabelText("resendTooltip"))
    expect(onEditResend).toHaveBeenCalledWith("e5", "send me again")
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("offers no replay while the Host run outcome is unknown", () => {
    const message = {
      ...userMsg("unknown", "run once"),
      metadata: { turnAdmission: { state: "outcome_unknown", runId: "r1", at: 12 } },
    }
    render(<MessageRenderer message={message} onEditResend={jest.fn()} />)
    expect(screen.queryByLabelText("resendTooltip")).toBeNull()
    expect(screen.queryByLabelText("editTooltip")).toBeNull()
  })

  it("does not offer resend on an assistant turn", () => {
    render(<MessageRenderer message={assistantMsg("a-no-resend")} onEditResend={jest.fn()} />)
    expect(screen.queryByLabelText("resendTooltip")).toBeNull()
  })

  it("disables edit and resend while the session is mid-turn", () => {
    // Command gating is session-scoped: a replay now would land as a steer and
    // orphan the branch the edit just tagged. The row's own live-tail flag is
    // irrelevant — user rows never carry it.
    useChatStore.setState({
      activeSessionId: "sess-1",
      sessions: { "sess-1": { status: "streaming" } },
    } as never)
    render(<MessageRenderer message={userMsg("e6", "hi")} onEditResend={jest.fn()} />)
    expect(screen.getByLabelText("resendTooltip")).toBeDisabled()
    expect(screen.getByLabelText("editTooltip")).toBeDisabled()
  })
})

// ── speaker display ───────────────────────────────────────────────────────────

describe("team speaker display", () => {
  it("uses the IM sender portrait instead of a generated initials avatar", () => {
    const avatarUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    const { container } = render(
      <MessageRenderer
        message={
          {
            id: "platform-avatar",
            role: "user",
            parts: [{ type: "text", text: "hello" }],
            metadata: {
              platformMessage: {
                sender: {
                  id: "onebot:12345",
                  platform: "onebot",
                  adapterId: "qq-adapter",
                  remoteUserId: "12345",
                  displayName: "Remote author",
                  avatarUrl,
                },
              },
            },
          } as UIMessage
        }
      />
    )
    expect(container.querySelector(`img[src="${avatarUrl}"]`)).toBeInTheDocument()
  })

  it("reads no adapter row for a remote sender's portrait in a store-less window", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const { MessageRenderProvider } = jest.requireActual(
      "./message-render-context"
    ) as typeof import("./message-render-context")
    const adapterRead = jest.spyOn(getDb().adapterInstances, "get")
    try {
      render(
        <MessageRenderProvider value={{ storeless: true }}>
          <MessageRenderer
            message={
              {
                id: "platform-avatar-remote",
                role: "user",
                parts: [{ type: "text", text: "hello" }],
                metadata: {
                  platformMessage: {
                    sender: {
                      id: "onebot:12345",
                      platform: "onebot",
                      adapterId: "qq-adapter",
                      remoteUserId: "12345",
                      displayName: "Remote author",
                    },
                  },
                },
              } as UIMessage
            }
          />
        </MessageRenderProvider>
      )
      await act(async () => {})
      expect(screen.getByText("hello")).toBeInTheDocument()
      expect(adapterRead).not.toHaveBeenCalled()
    } finally {
      adapterRead.mockRestore()
    }
  })

  function sharedMessage(author: Record<string, unknown>): UIMessage {
    return {
      id: "shared-message",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
      metadata: { collaboration: { author } },
    } as UIMessage
  }

  it("shows a shared author independently of local characters", () => {
    render(
      <MessageRenderer message={sharedMessage({ id: "usr_1", displayName: "Shared author" })} />
    )
    expect(screen.getByText("Shared author")).toBeInTheDocument()
  })

  it("names an author with no kind, which legacy imports and partial writes carry", () => {
    render(<MessageRenderer message={sharedMessage({ id: "usr_9", displayName: "Kindless" })} />)
    expect(screen.getByText("Kindless")).toBeInTheDocument()
  })

  it("gives an unnamed author a stable pseudonym rather than its raw row id", () => {
    // `usr_1` is a database key, not a name. The pseudonym is derived from the
    // same id, so it is stable across turns and devices, and it is the token
    // `lib/chat/speaker.ts` also puts in the transcript the model reads, so the
    // two surfaces agree on what to call this participant.
    render(<MessageRenderer message={sharedMessage({ id: "usr_1" })} />)
    expect(screen.getByText(/^Person-[0-9A-Z]{6}$/)).toBeInTheDocument()
  })
  it("names the IM sender behind a group message", () => {
    // Before, the renderer read only `collaboration.author` and `senderId`, so
    // in a platform group every human message rendered as "You" no matter who
    // actually sent it.
    const message = {
      id: "im-message",
      role: "user",
      parts: [{ type: "text", text: "ship it" }],
      metadata: { platformMessage: { sender: { id: "tg:1", displayName: "Alice" } } },
    } as unknown as UIMessage
    render(<MessageRenderer message={message} />)
    expect(screen.getByText("Alice")).toBeInTheDocument()
  })

  it("gives two group senders who share a display name different hues", () => {
    // The label is identical by construction, so colour is the only thing left
    // to tell them apart. Seeding it from the display name would have given
    // them the same one.
    const seen = ["tg:1", "tg:2"].map((id) => {
      const { unmount } = render(
        <MessageRenderer
          message={
            {
              id: `im-${id}`,
              role: "user",
              parts: [{ type: "text", text: "hi" }],
              metadata: { platformMessage: { sender: { id, displayName: "张伟" } } },
            } as unknown as UIMessage
          }
        />
      )
      const html = screen.getByTestId("message-shell-header").innerHTML
      unmount()
      return html
    })
    expect(seen[0]).not.toBe(seen[1])
  })

  it("shows speaker name when characterById resolves senderId", () => {
    const characterById = new Map([
      ["char_1", { id: "char_1", name: "Alice", systemPrompt: "" }],
    ]) as unknown as Map<string, import("@cognia/agent-config-types").Character>
    const msg: UIMessage = {
      id: "sp1",
      role: "assistant",
      parts: [{ type: "text", text: "hi" }],
      metadata: { senderId: "char_1" },
    } as unknown as UIMessage

    render(<MessageRenderer message={msg} characterById={characterById} />)
    expect(screen.getByText("Alice")).toBeInTheDocument()
  })
})

// ── mention highlighting (user messages) ─────────────────────────────────────

describe("mentions inside Markdown (D7)", () => {
  const characterById = new Map([
    ["char_alice", { id: "char_alice", name: "Alice", systemPrompt: "" }],
    ["char_bob", { id: "char_bob", name: "Bob", systemPrompt: "" }],
  ]) as unknown as Map<string, import("@cognia/agent-config-types").Character>

  it("keeps a user's Markdown and hands the known names to the renderer", () => {
    const msg: UIMessage = {
      id: "u-mentions",
      role: "user",
      parts: [{ type: "text", text: "**hey** @Alice and @Bob, look here" }],
    }
    const { container } = render(<MessageRenderer message={msg} characterById={characterById} />)
    const markdown = container.querySelector('[data-test="markdown"]')
    expect(markdown?.textContent).toBe("**hey** @Alice and @Bob, look here")
    expect(markdown?.getAttribute("data-mentions")).toBe("Alice,Bob")
    const mentions = mockMentionLists.at(-1) as Array<{ name: string; color?: string }>
    expect(mentions.every((mention) => typeof mention.color === "string")).toBe(true)
  })

  it("keeps the same names list across re-renders", () => {
    const msg: UIMessage = {
      id: "u-mention-stable",
      role: "user",
      parts: [{ type: "text", text: "ping @Alice" }],
    }
    mockMentionLists.length = 0
    const { rerender } = render(<MessageRenderer message={msg} characterById={characterById} />)
    rerender(<MessageRenderer message={{ ...msg }} characterById={characterById} />)
    expect(mockMentionLists.length).toBeGreaterThan(1)
    expect(new Set(mockMentionLists).size).toBe(1)
  })

  it("draws no mentions in an assistant's reply", () => {
    const msg: UIMessage = {
      id: "a-mention",
      role: "assistant",
      parts: [{ type: "text", text: "@Alice said hi" }],
    }
    const { container } = render(<MessageRenderer message={msg} characterById={characterById} />)
    expect(container.querySelector('[data-test="markdown"]')?.hasAttribute("data-mentions")).toBe(
      false
    )
  })
})

describe("the message render context (D10)", () => {
  const { MessageRenderProvider } = jest.requireActual(
    "./message-render-context"
  ) as typeof import("./message-render-context")
  const { resolveMessageDisplayOptions } = jest.requireActual(
    "@/lib/chat/message-display"
  ) as typeof import("@/lib/chat/message-display")
  const characterById = new Map([
    ["char_alice", { id: "char_alice", name: "Alice", systemPrompt: "" }],
  ]) as unknown as Map<string, import("@cognia/agent-config-types").Character>
  const user: UIMessage = {
    id: "u-context",
    role: "user",
    parts: [{ type: "text", text: "hi @Alice" }],
  }

  it("draws a row with the characters and display settings the list supplies", () => {
    const messageDisplay = resolveMessageDisplayOptions({ preset: "inspector" })
    const { container } = render(
      <MessageRenderProvider value={{ characterById, messageDisplay }}>
        <MessageRenderer message={user} />
      </MessageRenderProvider>
    )
    const markdown = container.querySelector('[data-test="markdown"]')
    expect(markdown?.getAttribute("data-mentions")).toBe("Alice")
    // Renderers nested in the message inherit the transcript's settings.
    expect(markdown?.getAttribute("data-inherited-preset")).toBe("inspector")
  })

  it("lets a prop on the row win over the context", () => {
    const { container } = render(
      <MessageRenderProvider value={{ characterById }}>
        <MessageRenderer message={user} characterById={new Map()} />
      </MessageRenderProvider>
    )
    expect(container.querySelector('[data-test="markdown"]')?.hasAttribute("data-mentions")).toBe(
      false
    )
  })

  it("re-provides the resolved display settings even outside a list", () => {
    const { container } = render(<MessageRenderer message={user} />)
    expect(
      container.querySelector('[data-test="markdown"]')?.getAttribute("data-inherited-preset")
    ).toBeTruthy()
  })
})

// ── inbound IM rich projection ────────────────────────────────────────────────

describe("inbound IM rich projection", () => {
  function inbound(parts: UIMessage["parts"], metadata: Record<string, unknown>): UIMessage {
    return { id: `in-${Math.random()}`, role: "user", parts, metadata } as unknown as UIMessage
  }
  const card = {
    v: 1,
    source: "discord",
    body: [
      { kind: "text", text: "release notes" },
      {
        kind: "card",
        title: "v2",
        children: [{ kind: "link", href: "https://x.test", label: "x" }],
      },
    ],
  }

  it("deduplicates legacy OneBot mention fallback and body against the rich message", () => {
    render(
      <MessageRenderer
        message={inbound(
          [
            { type: "text", text: "@bot Cognia group test" },
            { type: "text", text: "Cognia group test" },
          ],
          {
            inboundA2UI: {
              v: 1,
              source: "onebot",
              body: [
                { kind: "mention", handle: "bot" },
                { kind: "text", text: "Cognia group test" },
              ],
            },
          }
        )}
      />
    )
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(
      screen.queryByText(/Cognia group test/, { selector: '[data-test="markdown"]' })
    ).toBeNull()
  })

  it("deduplicates a legacy OneBot reply fallback when its quote is already displayed", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: " [reply:previous answer] next question" }], {
          replyTo: { messageId: "previous-id", preview: "previous answer" },
          inboundA2UI: {
            v: 1,
            source: "onebot",
            body: [
              { kind: "reply_context", replyToMessageId: "previous-id" },
              { kind: "text", text: "next question" },
            ],
          },
        })}
      />
    )
    expect(screen.getByTestId("reply-to-preview")).toHaveTextContent("previous answer")
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(screen.queryByText(/next question/, { selector: '[data-test="markdown"]' })).toBeNull()
  })

  it("deduplicates a live OneBot body containing a literal underscored URL", () => {
    const text = 'see https://example.com/__keep__/docs; code const text = "keep a_b * 3";'
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text }], {
          inboundA2UI: { v: 1, source: "onebot", body: [{ kind: "text", text }] },
        })}
      />
    )
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(screen.queryByText(text, { selector: '[data-test="markdown"]' })).toBeNull()
  })

  it("keeps an image preview across unrelated message updates and closes it on recall", async () => {
    const metadata = {
      inboundA2UI: {
        v: 1,
        source: "lark",
        body: [{ kind: "image", url: "data:image/png;base64,AAAA", alt: "IM screenshot" }],
      },
    }
    const message = inbound([], metadata)
    const tree = (value: UIMessage) => (
      <TooltipProvider>
        <MessageRenderer message={value} />
      </TooltipProvider>
    )
    const view = render(tree(message))
    // This suite's translator returns keys rather than localized messages.
    fireEvent.click(screen.getByRole("button", { name: "previewAria" }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    view.rerender(tree({ ...message, metadata: { ...metadata, isBookmarked: true } } as UIMessage))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    view.rerender(
      tree({ ...message, metadata: { ...metadata, deletedAt: Date.now() } } as UIMessage)
    )
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.queryByRole("img", { name: "IM screenshot" })).toBeNull()
  })

  it("keeps a preview after deep rehydration and closes it when the message identity changes", () => {
    const message = inbound([], {
      inboundA2UI: {
        v: 1,
        source: "lark",
        body: [{ kind: "image", url: "data:image/png;base64,AAAA", alt: "Rehydrated image" }],
      },
    })
    const tree = (value: UIMessage) => (
      <TooltipProvider>
        <MessageRenderer message={value} />
      </TooltipProvider>
    )
    const view = render(tree(message))
    fireEvent.click(screen.getByRole("button", { name: "previewAria" }))
    view.rerender(tree(JSON.parse(JSON.stringify(message))))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    view.rerender(tree({ ...message, id: `${message.id}-other` }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("hides the fallback parts the block already shows", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "release notes" }], { inboundA2UI: card })}
      />
    )
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(screen.queryByText("release notes", { selector: '[data-test="markdown"]' })).toBeNull()
  })

  it("keeps parts that carry text the block lacks", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "a different caption" }], { inboundA2UI: card })}
      />
    )
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(screen.getByText("a different caption")).toBeInTheDocument()
  })

  it("hides covered prose while retaining an attachment absent from the card", () => {
    render(
      <MessageRenderer
        message={inbound(
          [
            { type: "text", text: "release notes" },
            { type: "text", text: "[file: report.pdf]" },
          ],
          { inboundA2UI: card }
        )}
      />
    )
    expect(screen.getAllByText("release notes")).toHaveLength(1)
    expect(screen.getByText("[file: report.pdf]")).toBeInTheDocument()
  })

  it("never shows stale parts or a reply quote on an already withdrawn row", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "withdrawn secret" }], {
          deletedAt: 1,
          replyTo: { messageId: "parent", preview: "withdrawn quote" },
        })}
      />
    )
    expect(screen.queryByText("withdrawn secret")).toBeNull()
    expect(screen.queryByText("withdrawn quote")).toBeNull()
    expect(screen.getByText("inboundDeleted")).toBeInTheDocument()
  })

  it("closes an active inline edit when that same message is recalled", () => {
    const msg = inbound([{ type: "text", text: "old draft" }], {})
    const resend = jest.fn()
    const { rerender } = render(<MessageRenderer message={msg} onEditResend={resend} />)
    fireEvent.click(screen.getByLabelText("editTooltip"))
    expect(screen.getByRole("textbox")).toHaveValue("old draft")
    rerender(
      <MessageRenderer
        message={{ ...msg, metadata: { deletedAt: 1 } } as UIMessage}
        onEditResend={resend}
      />
    )
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByText("old draft")).toBeNull()
    expect(resend).not.toHaveBeenCalled()
  })

  it("shows nothing of a withdrawn message's block", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "[deleted]" }], {
          inboundA2UI: card,
          deletedAt: 1,
        })}
      />
    )
    expect(screen.queryByTestId("inbound-a2ui")).toBeNull()
    expect(screen.getByText("inboundDeleted")).toBeInTheDocument()
  })

  it("renders a malformed stored block without throwing", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "body" }], {
          inboundA2UI: {
            v: 1,
            source: "lark",
            body: [null, { kind: "text", text: { x: 1 } }, { kind: "divider" }],
          },
        })}
      />
    )
    expect(screen.getByTestId("inbound-a2ui")).toBeInTheDocument()
    expect(screen.getByText("body")).toBeInTheDocument()
  })

  it("renders an IM sender's text as untrusted Markdown with their line breaks", () => {
    const { container } = render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "line one\nline two" }], {
          platformMessage: { messageId: "m1", platform: "telegram" },
        })}
        projectRoot="/repo"
      />
    )
    const md = container.querySelector('[data-test="markdown"]')!
    expect(md).toHaveAttribute("data-untrusted", "true")
    expect(md).not.toHaveAttribute("data-project-root")
    expect(md.textContent).toBe("line one  \nline two")
  })

  it("keeps a local user's own text on the trusted renderer", () => {
    const { container } = render(
      <MessageRenderer message={inbound([{ type: "text", text: "mine" }], {})} />
    )
    expect(container.querySelector('[data-test="markdown"]')).not.toHaveAttribute("data-untrusted")
  })

  it("keeps malformed IM provenance and typed A2UI parts untrusted", () => {
    const { container } = render(
      <MessageRenderer
        message={inbound(
          [
            { type: "text", text: "untrusted card fallback" },
            { type: "a2ui" } as never,
            {
              type: "tool-unknown",
              toolCallId: "untrusted-tool",
              state: "output-available",
              input: {},
              output: { type: "a2ui" },
            } as never,
          ],
          { platformMessage: null, inboundA2UI: { source: "lark" } }
        )}
      />
    )
    expect(container.querySelector('[data-test="markdown"]')).toHaveAttribute(
      "data-untrusted",
      "true"
    )
    expect(container.querySelector('[data-test="a2ui-part"]')).toBeNull()
    expect(screen.queryByTestId("structured-tool-part")).toBeNull()
  })

  it("ignores a stored block with no renderable body", () => {
    render(
      <MessageRenderer
        message={inbound([{ type: "text", text: "body" }], { inboundA2UI: { source: "lark" } })}
      />
    )
    expect(screen.queryByTestId("inbound-a2ui")).toBeNull()
  })
})

// ── regenerate action ─────────────────────────────────────────────────────────

describe("regenerate action", () => {
  it("shows regenerate button only for last assistant message", () => {
    const onRegenerate = jest.fn()
    render(<MessageRenderer message={assistantMsg()} isLastAssistant onRegenerate={onRegenerate} />)
    // tooltip = "regenerateTooltip" in mock
    expect(screen.getByLabelText("regenerateTooltip")).toBeInTheDocument()
  })

  it("does not show regenerate button when not last assistant", () => {
    render(
      <MessageRenderer message={assistantMsg()} isLastAssistant={false} onRegenerate={jest.fn()} />
    )
    expect(screen.queryByLabelText("regenerateTooltip")).toBeNull()
  })

  describe("with a model picked for the one turn", () => {
    beforeEach(() => {
      mockActions = "hover"
    })
    afterEach(() => {
      mockActions = "all"
    })
    const openMenu = async () => {
      const user = userEvent.setup()
      const { container } = render(
        <MessageRenderer
          message={{ ...assistantMsg(), metadata: { sessionId: "s-retry" } } as UIMessage}
          isLastAssistant
          onRegenerate={jest.fn()}
        />
      )
      // Only a narrow row folds Regenerate into the menu.
      jest
        .spyOn(container.querySelector("[data-message-row]")!, "getBoundingClientRect")
        .mockReturnValue({ width: 240 } as DOMRect)
      const more = screen.getByLabelText("moreLabel")
      await user.click(more)
      return { user, more }
    }

    // Opened while the menu still held the focus, the picker closed at once.
    it("opens the picker beside the menu's button once the menu has closed", async () => {
      const { user, more } = await openMenu()
      await user.click(screen.getByRole("menuitem", { name: "regenerateWithModel" }))
      expect(await screen.findByTestId("regenerate-model-picker")).toBeInTheDocument()
      expect(screen.queryByRole("menu")).toBeNull()
      expect(more).toHaveAttribute("data-state", "open")

      await user.keyboard("{Escape}")
      expect(screen.queryByTestId("regenerate-model-picker")).toBeNull()
      await waitFor(() => expect(more).toHaveFocus())
    })

    it("opens no picker when the menu closes without the row", async () => {
      const { user, more } = await openMenu()
      await user.keyboard("{Escape}")
      await waitFor(() => expect(more).toHaveFocus())
      expect(screen.queryByTestId("regenerate-model-picker")).toBeNull()
    })
  })
})

// ── read-aloud gating ─────────────────────────────────────────────────────────

describe("read-aloud button", () => {
  afterEach(() => {
    settingsState.settings.ttsEnabled = false
  })

  it("mounts the read-aloud button on assistant messages when TTS is enabled", () => {
    settingsState.settings.ttsEnabled = true
    render(<MessageRenderer message={assistantMsg("ra1")} />)
    const el = screen.getByTestId("read-aloud")
    expect(el).toBeInTheDocument()
    expect(el).toHaveAttribute("data-msg", "ra1")
  })

  it("hides the read-aloud button when TTS is disabled", () => {
    settingsState.settings.ttsEnabled = false
    render(<MessageRenderer message={assistantMsg("ra2")} />)
    expect(screen.queryByTestId("read-aloud")).toBeNull()
  })

  it("never shows the read-aloud button on user messages", () => {
    settingsState.settings.ttsEnabled = true
    render(<MessageRenderer message={userMsg("ra3")} />)
    expect(screen.queryByTestId("read-aloud")).toBeNull()
  })

  // ADR-0127 regression: the button used to live only in the `actions: "all"`
  // (inspector) branch, so under the shipped default preset (`balanced` →
  // `core`) and under `focused` (→ `hover`) TTS-enabled users had no read-aloud
  // affordance on desktop at all. The mocked hook above resolves to `all`,
  // which is exactly why the gap went unnoticed — pass the real presets here.
  it.each(["balanced", "focused"] as const)(
    "keeps the read-aloud button reachable under the %s preset (non-inspector action bar)",
    (preset) => {
      settingsState.settings.ttsEnabled = true
      const display = resolveMessageDisplayOptions({ preset })
      expect(display.actions).not.toBe("all")
      render(<MessageRenderer message={assistantMsg(`ra-${preset}`)} messageDisplay={display} />)
      const el = screen.getByTestId("read-aloud")
      expect(el).toHaveAttribute("data-msg", `ra-${preset}`)
    }
  )

  it("still hides it under a non-inspector preset when TTS is disabled", () => {
    settingsState.settings.ttsEnabled = false
    render(
      <MessageRenderer
        message={assistantMsg("ra-off")}
        messageDisplay={resolveMessageDisplayOptions({ preset: "balanced" })}
      />
    )
    expect(screen.queryByTestId("read-aloud")).toBeNull()
  })
})

describe("agent-flow grouping + mode", () => {
  afterEach(() => {
    mockFlowMode = "standard"
  })

  function toolMsg(id: string, ...types: string[]): UIMessage {
    return {
      id,
      role: "assistant",
      parts: types.map((type) => ({ type, state: "output-available", input: {} })),
    } as unknown as UIMessage
  }

  it("collapses a run of ≥2 consecutive tool calls into an activity group", () => {
    render(<MessageRenderer message={toolMsg("g1", "tool-SomeTool", "tool-OtherTool")} />)
    const group = document.querySelector("[data-test='activity-group']")
    expect(group).toBeTruthy()
    expect(group?.getAttribute("data-count")).toBe("2")
    expect(group?.getAttribute("data-mode")).toBe("standard")
    // The individual cards are owned by the group — rendered through its
    // `renderChild`, never standalone alongside it.
    expect(group?.querySelectorAll("[data-testid='structured-tool-part']")).toHaveLength(2)
    expect(document.querySelectorAll("[data-testid='structured-tool-part']")).toHaveLength(2)
  })

  // Regression: the group used to render its simplified children itself,
  // bypassing `renderToolPart` — so every tool inside a folded run lost the
  // per-call plugin action slot (and the session id its cards need).
  it("routes a grouped run through the shared tool renderer in simplified mode", () => {
    mockFlowMode = "simplified"
    render(<MessageRenderer message={toolMsg("g1s", "tool-Read", "tool-Grep")} />)
    const group = document.querySelector("[data-test='activity-group']")
    expect(group?.getAttribute("data-mode")).toBe("simplified")
    // The same file rows standard mode draws: one grammar in every mode.
    const rows = group?.querySelectorAll("[data-test='file-tool-part']")
    expect(rows).toHaveLength(2)
    expect(rows?.[0].getAttribute("data-type")).toBe("tool-Read")
  })

  it("renders a lone tool call as a standard row (no group)", () => {
    render(<MessageRenderer message={toolMsg("g2", "tool-SomeTool")} />)
    expect(document.querySelector("[data-test='activity-group']")).toBeNull()
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeTruthy()
  })

  it("draws a lone tool call with the standard row in simplified mode, closed", () => {
    mockFlowMode = "simplified"
    render(<MessageRenderer message={toolMsg("g3", "tool-Read")} />)
    const row = document.querySelector("[data-test='file-tool-part']")
    expect(row?.getAttribute("data-type")).toBe("tool-Read")
    // Simplified keeps rows collapsed even where standard would open them.
    expect(row?.getAttribute("data-default-open")).toBe("false")
  })

  it("opens a failed call by default in standard mode and keeps it closed in simplified", () => {
    const failed = {
      id: "g-fail",
      role: "assistant",
      parts: [{ type: "tool-Read", state: "output-error", input: {}, errorText: "nope" }],
    } as unknown as UIMessage
    const { unmount } = render(<MessageRenderer message={failed} />)
    expect(
      document.querySelector("[data-test='file-tool-part']")?.getAttribute("data-default-open")
    ).toBe("true")
    unmount()
    mockFlowMode = "simplified"
    render(<MessageRenderer message={failed} />)
    expect(
      document.querySelector("[data-test='file-tool-part']")?.getAttribute("data-default-open")
    ).toBe("false")
  })

  it("forwards expanded visibility to simplified groups and their children", () => {
    mockFlowMode = "simplified"
    mockToolsVisibility = "expanded"
    try {
      render(<MessageRenderer message={toolMsg("expanded-group", "tool-Read", "tool-Grep")} />)
      expect(
        document.querySelector("[data-test='activity-group']")?.getAttribute("data-open")
      ).toBe("true")
      for (const row of document.querySelectorAll("[data-test='file-tool-part']")) {
        expect(row.getAttribute("data-expanded")).toBe("true")
      }
    } finally {
      mockToolsVisibility = "auto"
    }
  })

  it("forwards the active mode to the activity group", () => {
    mockFlowMode = "detailed"
    render(<MessageRenderer message={toolMsg("g4", "tool-A", "tool-B", "tool-C")} />)
    const group = document.querySelector("[data-test='activity-group']")
    expect(group?.getAttribute("data-mode")).toBe("detailed")
    expect(group?.getAttribute("data-count")).toBe("3")
  })

  // A model that emits no prose between two tool calls still produces an empty
  // text part. It must not split the run into two groups.
  it("keeps one activity group across an empty text part between tool calls", () => {
    const msg = {
      id: "g5",
      role: "assistant",
      parts: [
        { type: "tool-A", state: "output-available", input: {} },
        { type: "text", text: "" },
        { type: "tool-B", state: "output-available", input: {} },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    const groups = document.querySelectorAll("[data-test='activity-group']")
    expect(groups).toHaveLength(1)
    expect(groups[0].getAttribute("data-count")).toBe("2")
    expect(groups[0].querySelectorAll("[data-testid='structured-tool-part']")).toHaveLength(2)
  })

  it("still breaks the run when the model writes prose between tool calls", () => {
    const msg = {
      id: "g6",
      role: "assistant",
      parts: [
        { type: "tool-A", state: "output-available", input: {} },
        { type: "tool-B", state: "output-available", input: {} },
        { type: "text", text: "Now let me run it." },
        { type: "tool-C", state: "output-available", input: {} },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    expect(document.querySelectorAll("[data-test='activity-group']")).toHaveLength(1)
    expect(screen.getByText("Now let me run it.")).toBeInTheDocument()
  })

  it("renders nothing for an empty text part", () => {
    const msg = {
      id: "g7",
      role: "assistant",
      parts: [{ type: "text", text: "   " }],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} />)
    expect(document.querySelector("[data-test='markdown']")).toBeNull()
  })
})

// ── display-mode reactivity (standard ⇄ detailed) ─────────────────────────────
//
// Standalone rows still seed their state from defaultOpen and remount by mode.
// Groups keep their DOM and update controlled per-call defaults instead.
describe("display-mode reactivity (standard ⇄ detailed)", () => {
  afterEach(() => {
    mockFlowMode = "standard"
  })

  function loneToolMsg(id: string): UIMessage {
    return {
      id,
      role: "assistant",
      parts: [{ type: "tool-SomeTool", state: "output-available", input: {} }],
    } as unknown as UIMessage
  }

  // In production a mode switch re-renders MessageRenderer via the settings-store
  // subscription inside `useAgentFlowMode`. That hook is mocked here (reads a
  // module var), and MessageRenderer is `memo`'d on its props, so a bare
  // `rerender` with identical props would bail out and never re-read the mode.
  // Handing a fresh `onRegenerate` reference each render defeats the memo the
  // same way a real store update would (it renders nothing without
  // `isLastAssistant`), so the component re-runs and picks up `mockFlowMode`.
  const forceRender = () => ({ onRegenerate: () => {} })

  it("reuses the tool-row DOM node across a re-render at the same mode", () => {
    mockFlowMode = "standard"
    const msg = loneToolMsg("mode-stable")
    const { rerender } = render(<MessageRenderer message={msg} {...forceRender()} />)
    const first = document.querySelector("[data-testid='structured-tool-part']")
    expect(first).toBeTruthy()
    rerender(<MessageRenderer message={msg} {...forceRender()} />)
    // Stable key at an unchanged mode → React keeps the same node (no
    // gratuitous remount that would drop the user's manual row state).
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBe(first)
  })

  it("remounts the lone tool row when the mode switches standard → detailed", () => {
    mockFlowMode = "standard"
    const msg = loneToolMsg("mode-remount")
    const { rerender } = render(<MessageRenderer message={msg} {...forceRender()} />)
    const first = document.querySelector("[data-testid='structured-tool-part']")
    expect(first).toBeTruthy()
    mockFlowMode = "detailed"
    rerender(<MessageRenderer message={msg} {...forceRender()} />)
    const second = document.querySelector("[data-testid='structured-tool-part']")
    expect(second).toBeTruthy()
    // Mode folded into the key → the card remounts so its new per-mode
    // `defaultOpen` takes effect (detailed expands what standard collapsed).
    expect(second).not.toBe(first)
  })

  it("preserves the activity group when the mode switches standard → detailed", () => {
    mockFlowMode = "standard"
    const msg = {
      id: "grp-remount",
      role: "assistant",
      parts: [
        { type: "tool-A", state: "output-available", input: {} },
        { type: "tool-B", state: "output-available", input: {} },
      ],
    } as unknown as UIMessage
    const { rerender } = render(<MessageRenderer message={msg} {...forceRender()} />)
    const first = document.querySelector("[data-test='activity-group']")
    expect(first).toBeTruthy()
    expect(first?.getAttribute("data-mode")).toBe("standard")
    mockFlowMode = "detailed"
    rerender(<MessageRenderer message={msg} {...forceRender()} />)
    const second = document.querySelector("[data-test='activity-group']")
    expect(second?.getAttribute("data-mode")).toBe("detailed")
    expect(second).toBe(first)
  })

  it("remounts a reasoning block when the mode switches standard → detailed", () => {
    mockFlowMode = "standard"
    const msg = {
      id: "reason-remount",
      role: "assistant",
      parts: [{ type: "reasoning", text: "thinking", state: "done" }],
    } as unknown as UIMessage
    const { rerender } = render(<MessageRenderer message={msg} {...forceRender()} />)
    const first = document.querySelector("[data-test='reasoning']")
    expect(first).toBeTruthy()
    mockFlowMode = "detailed"
    rerender(<MessageRenderer message={msg} {...forceRender()} />)
    const second = document.querySelector("[data-test='reasoning']")
    expect(second).not.toBe(first)
  })

  it("leaves prose untouched when the mode switches (mode-agnostic key)", () => {
    mockFlowMode = "standard"
    const msg = assistantMsg("prose-stable", "Hello there")
    const { rerender } = render(<MessageRenderer message={msg} {...forceRender()} />)
    const first = document.querySelector("[data-test='markdown']")
    expect(first).toBeTruthy()
    mockFlowMode = "detailed"
    rerender(<MessageRenderer message={msg} {...forceRender()} />)
    // Prose is not mode-sensitive, so a toggle must not remount it (no reflow).
    expect(document.querySelector("[data-test='markdown']")).toBe(first)
  })
})

// ── action bar suppression ────────────────────────────────────────────────────

describe("action bar on tool-only turns", () => {
  function toolOnlyMsg(id: string): UIMessage {
    return {
      id,
      role: "assistant",
      parts: [
        { type: "tool-A", state: "output-available", input: {} },
        { type: "tool-B", state: "output-available", input: {} },
      ],
    } as unknown as UIMessage
  }

  // The bar is opacity-0 until hover but still reserves a ~40px row, which put
  // a strip of chrome between every pair of consecutive tool calls.
  it("renders no action bar for a turn that is only tool calls", () => {
    render(<MessageRenderer message={toolOnlyMsg("t1")} isLastAssistant />)
    expect(document.querySelector("[data-test='message-actions']")).toBeNull()
    expect(screen.queryByLabelText("copyTooltip")).toBeNull()
    expect(screen.queryByLabelText("bookmarkTooltip")).toBeNull()
  })

  it("keeps the action bar once the turn carries prose", () => {
    render(<MessageRenderer message={assistantMsg("t2", "Done.")} isLastAssistant />)
    expect(document.querySelector("[data-test='message-actions']")).toBeTruthy()
    expect(screen.getByLabelText("copyTooltip")).toBeInTheDocument()
  })

  it("keeps the action bar on a tool turn that also wrote prose", () => {
    const msg = {
      id: "t3",
      role: "assistant",
      parts: [
        { type: "tool-A", state: "output-available", input: {} },
        { type: "text", text: "All set." },
      ],
    } as unknown as UIMessage
    render(<MessageRenderer message={msg} isLastAssistant />)
    expect(document.querySelector("[data-test='message-actions']")).toBeTruthy()
  })

  it("keeps the action bar on user messages", () => {
    render(<MessageRenderer message={userMsg("t4")} />)
    expect(document.querySelector("[data-test='message-actions']")).toBeTruthy()
  })
})

// ── column width ──────────────────────────────────────────────────────────────

describe("message column width", () => {
  // `w-fit` lets the column follow its widest mounted child, so collapsing a
  // tool card (which unmounts its body) snapped the whole column narrow.
  it("pins the assistant column to the full row so expand/collapse cannot move it", () => {
    render(<MessageRenderer message={assistantMsg("w1")} />)
    const content = document.querySelector("[data-test='message-content']")
    expect(content?.className).toContain("group-[.is-assistant]:w-full")
  })

  it("uses a compact bubble for the user and an open full-width assistant turn", () => {
    const { rerender } = render(<MessageRenderer message={userMsg("w2")} />)
    expect(document.querySelector("[data-test='message']")).toHaveClass("max-w-[min(82%,42rem)]")
    expect(document.querySelector("[data-test='message-content']")).toHaveClass(
      "group-[.is-user]:rounded-2xl",
      "group-[.is-user]:bg-muted/70"
    )

    rerender(<MessageRenderer message={assistantMsg("w3")} />)
    expect(document.querySelector("[data-test='message']")).toHaveClass("max-w-full")
  })
})

describe("messageAgentCatalogId", () => {
  const agent = (id: string, a2uiCatalogId?: string) =>
    ({
      id,
      name: id,
      avatarColor: "red",
      systemPrompt: "",
      createdAt: 0,
      updatedAt: 0,
      a2uiCatalogId,
    }) as never
  const reply = (senderId?: string) =>
    ({
      id: "m",
      role: "assistant",
      parts: [],
      ...(senderId ? { metadata: { senderId } } : {}),
    }) as never

  it("uses the room member who spoke, then the session's agent", () => {
    const members = new Map([["m1", agent("m1", "financial")]])
    expect(messageAgentCatalogId(reply("m1"), members, agent("s", "academic"))).toBe("financial")
    expect(messageAgentCatalogId(reply("other"), members, agent("s", "academic"))).toBe("academic")
    expect(messageAgentCatalogId(reply(), undefined, null)).toBeUndefined()
  })

  it("never applies an agent catalog to the user's own message", () => {
    const user = { id: "u", role: "user", parts: [] } as never
    expect(messageAgentCatalogId(user, undefined, agent("s", "academic"))).toBeUndefined()
  })
})

jest.mock("@/components/chat/video-generation/video-job-view", () => ({
  VideoJobView: ({ jobId }: { jobId: string }) =>
    ReactForMocks.createElement("div", { "data-testid": "video-job-view" }, jobId),
}))

describe("a video_generate tool call", () => {
  it("opens its row so the job card is on screen, unlike a settled trace", () => {
    const message = {
      id: "a-video",
      role: "assistant",
      parts: [
        {
          type: "tool-video_generate",
          toolCallId: "tc-v",
          state: "output-available",
          input: { prompt: "A boat" },
          output: { ok: true, jobId: "vjob_1" },
        },
      ],
    } as never
    render(<MessageRenderer message={message} />)
    const row = screen.getByTestId("structured-tool-part")
    expect(row.querySelector("[aria-expanded]")).toHaveAttribute("aria-expanded", "true")
  })
})

describe("tools hidden by preference", () => {
  afterEach(() => {
    mockToolsVisibility = "auto"
  })

  it("still shows a result, a refusal and a failure, and hides the settled steps", () => {
    mockToolsVisibility = "hidden"
    const call = (type: string, toolCallId: string, extra: object) => ({
      type,
      toolCallId,
      state: "output-available",
      input: {},
      ...extra,
    })
    render(
      <MessageRenderer
        message={
          {
            id: "a-hidden",
            role: "assistant",
            parts: [
              call("tool-settled_step", "c1", { output: "fine" }),
              call("tool-video_generate", "c2", { output: { ok: true, jobId: "vjob_1" } }),
              { type: "text", text: "…" },
              call("tool-broken_step", "c3", { state: "output-error", errorText: "no" }),
              call("tool-TaskUpdate", "c4", { input: { taskId: "1" }, output: "Task not found" }),
              { type: "text", text: "…" },
              call("tool-TaskUpdate", "c5", {
                input: { taskId: "1" },
                output: "Updated task #1 status",
              }),
            ],
          } as never
        }
      />
    )
    expect(
      screen.getAllByTestId("structured-tool-part").map((row) => row.getAttribute("data-kind"))
    ).toEqual(["video_generate", "broken_step"])
    expect(screen.getAllByTestId("task-update-row")).toHaveLength(1)
    expect(screen.getByTestId("task-update-row")).toHaveAttribute("data-status", "warning")
  })
})

describe("a tool call whose registered card is its purpose", () => {
  const settledCall = (type: string) =>
    ({
      id: `a-${type}`,
      role: "assistant",
      parts: [
        {
          type,
          toolCallId: `tc-${type}`,
          state: "output-available",
          input: { brief: "Ship it" },
          output: { status: "proposed" },
        },
      ],
    }) as never

  it("opens its row for a renderer registered with opensRow, and keeps a plain card's settled", () => {
    const { registerToolResultRenderer } =
      require("@/lib/plugin/api/tool-result-renderers") as typeof import("@/lib/plugin/api/tool-result-renderers")
    const Card = () => null
    const offOpening = registerToolResultRenderer("module:test", "opening_card", Card, {
      opensRow: true,
    })
    const offPlain = registerToolResultRenderer("module:test", "plain_card", Card)
    try {
      const { unmount } = render(<MessageRenderer message={settledCall("tool-opening_card")} />)
      expect(
        screen.getByTestId("structured-tool-part").querySelector("[aria-expanded]")
      ).toHaveAttribute("aria-expanded", "true")
      unmount()
      render(<MessageRenderer message={settledCall("tool-plain_card")} />)
      expect(
        screen.getByTestId("structured-tool-part").querySelector("[aria-expanded]")
      ).toHaveAttribute("aria-expanded", "false")
    } finally {
      offOpening()
      offPlain()
    }
  })
})

describe("a /video job block", () => {
  it("renders the job's live card from the diagnostics part", () => {
    const message = {
      id: "sys-1",
      role: "system",
      parts: [{ type: "data-diagnostics", data: { kind: "video-job", jobId: "vjob_1" } }],
    } as never
    render(<MessageRenderer message={message} />)
    expect(screen.getByTestId("video-job-view")).toHaveTextContent("vjob_1")
  })
})

jest.mock("@/components/chat/shell-job/shell-job-view", () => ({
  ShellJobView: ({ block }: { block: { jobId: string; command: string } }) =>
    ReactForMocks.createElement(
      "div",
      { "data-testid": "shell-job-view" },
      `${block.jobId} ${block.command}`
    ),
}))

describe("a ! shell job block", () => {
  it("renders the job's live card from the diagnostics part", () => {
    const message = {
      id: "sys-shell-job-1",
      role: "system",
      parts: [
        {
          type: "data-diagnostics",
          data: {
            kind: "shell-job",
            jobId: "job-1",
            sessionId: "sess-1",
            command: "pnpm build",
            cwd: "/work",
          },
        },
      ],
    } as never
    render(<MessageRenderer message={message} />)
    expect(screen.getByTestId("shell-job-view")).toHaveTextContent("job-1 pnpm build")
  })
})

describe("finished-turn fold", () => {
  const tool = (id: string, state = "output-available") =>
    ({
      type: "tool-SomeTool",
      toolCallId: id,
      toolName: "SomeTool",
      state,
      input: {},
      output: "done",
    }) as unknown as UIMessage["parts"][number]
  const finished = (parts: UIMessage["parts"]): UIMessage =>
    ({
      id: "fold-1",
      role: "assistant",
      parts,
      metadata: { run: { durationMs: 788_000 } },
    }) as UIMessage

  beforeEach(() => {
    mockFoldTurns = true
  })
  afterEach(() => {
    mockFoldTurns = false
  })

  it("folds the process of a finished turn and keeps the conclusion visible", () => {
    render(
      <MessageRenderer
        message={finished([
          { type: "text", text: "Looking around." },
          tool("c1"),
          { type: "text", text: "The answer." },
        ])}
      />
    )
    expect(screen.getByTestId("turn-process-fold-label")).toHaveTextContent("workedFor")
    expect(screen.getByText("The answer.")).toBeInTheDocument()
    expect(screen.queryByText("Looking around.")).toBeNull()
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeNull()

    fireEvent.click(screen.getByTestId("turn-process-fold-toggle"))
    expect(screen.getByText("Looking around.")).toBeInTheDocument()
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeTruthy()
  })

  it("folds each step as it settles while streaming, leaving the running one open (D14)", () => {
    // Its own id: an earlier test opened `fold-1`'s fold, and that is remembered.
    const live = (parts: UIMessage["parts"]) => ({ ...finished(parts), id: "fold-live" })
    const { rerender } = render(
      <MessageRenderer
        isStreaming
        message={live([
          { type: "text", text: "Looking around." },
          tool("c1"),
          { type: "text", text: "Next file." },
          tool("c2", "input-available"),
        ])}
      />
    )
    // The settled read is in the fold; the running one stays on screen.
    const fold = screen.getByTestId("turn-process-fold")
    expect(fold).toHaveAttribute("data-live", "true")
    expect(screen.getByTestId("turn-process-fold-label")).toHaveTextContent("working")
    expect(screen.queryByText("Looking around.")).toBeNull()
    expect(screen.getByText("Next file.")).toBeInTheDocument()
    expect(document.querySelectorAll("[data-testid='structured-tool-part']")).toHaveLength(1)

    // The turn ends: the same row, now with its duration, and nothing moves.
    rerender(
      <MessageRenderer
        message={live([
          { type: "text", text: "Looking around." },
          tool("c1"),
          { type: "text", text: "Next file." },
          tool("c2"),
        ])}
      />
    )
    expect(screen.getByTestId("turn-process-fold")).not.toHaveAttribute("data-live")
    expect(screen.getByTestId("turn-process-fold-label")).toHaveTextContent("workedFor")
    expect(screen.getByText("Next file.")).toBeInTheDocument()
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeNull()
  })

  it("draws no fold while nothing has settled yet", () => {
    render(
      <MessageRenderer
        isStreaming
        message={finished([{ type: "text", text: "Starting." }, tool("c1", "input-available")])}
      />
    )
    expect(screen.queryByTestId("turn-process-fold")).toBeNull()
    expect(document.querySelector("[data-testid='structured-tool-part']")).toBeTruthy()
  })

  it("does not fold a turn with a tool still waiting on approval", () => {
    render(
      <MessageRenderer
        message={finished([tool("c1", "approval-requested"), { type: "text", text: "x" }])}
      />
    )
    expect(screen.queryByTestId("turn-process-fold")).toBeNull()
  })

  it("leaves turns unfolded when the display option is off", () => {
    mockFoldTurns = false
    render(<MessageRenderer message={finished([tool("c1"), { type: "text", text: "x" }])} />)
    expect(screen.queryByTestId("turn-process-fold")).toBeNull()
  })

  it("never folds a user message", () => {
    render(
      <MessageRenderer
        message={{ id: "u", role: "user", parts: [{ type: "text", text: "hi" }] } as UIMessage}
      />
    )
    expect(screen.queryByTestId("turn-process-fold")).toBeNull()
  })
})

describe("a Host turn's fold row from its activity summary (D12)", () => {
  const { MessageRenderProvider } = jest.requireActual(
    "./message-render-context"
  ) as typeof import("./message-render-context")
  const reply = {
    id: "host-reply",
    role: "assistant",
    parts: [{ type: "text", text: "The answer." }],
    metadata: {
      sessionId: "s-host",
      transcriptActivity: {
        activity: {
          toolCount: 4,
          failedCount: 1,
          reasoningCount: 1,
          sourceCount: 2,
          tools: [
            { name: "Bash", count: 3, failed: 1 },
            { name: "Read", count: 1, failed: 0 },
          ],
          runDurationMs: 65_000,
        },
        turnKey: "turn:u1",
        revision: 5,
        detailRevision: 8,
      },
    },
  } as unknown as UIMessage

  it("draws the fold row over the reply, naming what the turn used, and opens the turn", () => {
    const expandTurn = jest.fn()
    render(
      <MessageRenderProvider value={{ expandTurn }}>
        <MessageRenderer message={reply} />
      </MessageRenderProvider>
    )
    expect(screen.getByTestId("turn-process-fold-label")).toHaveTextContent("workedFor")
    // This suite's translator returns keys: a repeated tool reads as its
    // `toolUse` label, a single one as its name, then the source count.
    expect(screen.getByTestId("turn-process-fold-detail")).toHaveTextContent(
      "toolUse · Read · sources"
    )
    expect(screen.getByTestId("turn-process-fold-failed")).toBeInTheDocument()
    expect(screen.getByText("The answer.")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("turn-process-fold-toggle"))
    expect(expandTurn).toHaveBeenCalledWith("turn:u1", 5, 8)
    expect(screen.queryByTestId("turn-process-fold-body")).toBeNull()
  })

  it("draws nothing outside a timeline that can open the turn", () => {
    render(<MessageRenderer message={reply} />)
    expect(screen.queryByTestId("turn-process-fold")).toBeNull()
  })
})

describe("turn changes card", () => {
  const reply = (sessionId = "s-cards"): UIMessage =>
    ({
      id: "a-cards",
      role: "assistant",
      parts: [{ type: "text", text: "Done." }],
      metadata: { sessionId },
    }) as UIMessage

  it("mounts under a finished assistant turn, keyed by session and message", () => {
    render(<MessageRenderer message={reply()} />)
    const card = screen.getByTestId("turn-changes-card")
    expect(card).toHaveAttribute("data-session", "s-cards")
    expect(card).toHaveAttribute("data-message", "a-cards")
  })

  it("waits for the turn to finish", () => {
    render(<MessageRenderer isStreaming message={reply()} />)
    expect(screen.queryByTestId("turn-changes-card")).toBeNull()
  })

  it("never mounts under a user message", () => {
    render(
      <MessageRenderer
        message={
          {
            id: "u-cards",
            role: "user",
            parts: [{ type: "text", text: "hi" }],
            metadata: { sessionId: "s-cards" },
          } as UIMessage
        }
      />
    )
    expect(screen.queryByTestId("turn-changes-card")).toBeNull()
  })
})

describe("aside return actions", () => {
  const citation = {
    kind: "entity",
    id: "message:aside-session#aside",
    label: "Research",
    raw: "@message:aside-session#aside",
  }
  const asideMessage = {
    ...assistantMsg("aside", "conclusion"),
    metadata: { sessionId: "aside-session" },
  }
  beforeEach(async () => {
    const { getDb } = await import("@/lib/db/schema")
    jest.spyOn(getDb().sessions, "get").mockResolvedValue({
      id: "aside-session",
      title: "Research",
      kind: "resource-workbench",
    } as import("@cognia/agent-config-types").ChatSession)
  })
  afterEach(() => jest.restoreAllMocks())

  it("stages Bring back and Send as drafts when the main composer is absent", async () => {
    const { AsideTargetProvider } = await import("@/components/context-workbench/aside-target")
    const { useComposerIntentStore } = await import("@/stores/chat/composer-intent-store")
    const { toast } = await import("sonner")
    useComposerIntentStore.setState({ pendingBySession: {} })
    render(
      <AsideTargetProvider sessionId="main">
        <MessageRenderer message={asideMessage} />
      </AsideTargetProvider>
    )
    fireEvent.click(screen.getByRole("button", { name: "bringBackTooltip" }))
    await waitFor(() =>
      expect(useComposerIntentStore.getState().pendingBySession.main).toMatchObject({
        prompt: "> conclusion\n\n",
        mode: "append",
        citations: [citation],
      })
    )
    expect(toast.info).toHaveBeenCalledWith("bringBackDraft")
    fireEvent.click(screen.getByRole("button", { name: "sendToMainLabel" }))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("sendToMainDraft"))
    expect(useComposerIntentStore.getState().pendingBySession.main.citations).toEqual([citation])
    expect(useComposerIntentStore.getState().pendingBySession.main.autoSend).not.toBe(true)
    expect(toast.info).toHaveBeenCalledWith("sendToMainDraft")
  })

  it.each([false, true])(
    "emits the source citation for a claimed handoff (submit=%s)",
    async (submit) => {
      const { AsideTargetProvider } = await import("@/components/context-workbench/aside-target")
      const { COMPOSER_APPEND_EVENT } = await import("@/lib/chat/composer-append")
      const { toast } = await import("sonner")
      let detail: import("@/lib/chat/composer-append").ComposerAppendDetail | undefined
      const listener = (event: Event) => {
        detail = (event as CustomEvent).detail
        detail!.claimed = true
      }
      window.addEventListener(COMPOSER_APPEND_EVENT, listener)
      try {
        render(
          <AsideTargetProvider sessionId="main">
            <MessageRenderer message={asideMessage} />
          </AsideTargetProvider>
        )
        jest.mocked(toast.success).mockClear()
        fireEvent.click(
          screen.getByRole("button", { name: submit ? "sendToMainLabel" : "bringBackTooltip" })
        )
        await waitFor(() =>
          expect(detail).toMatchObject({
            sessionId: "main",
            text: "> conclusion\n\n",
            submit,
            citations: [citation],
          })
        )
        if (submit) {
          expect(toast.success).not.toHaveBeenCalled()
          detail!.onSubmitted!(true)
          expect(toast.success).toHaveBeenCalledWith("sendToMainDone")
        }
      } finally {
        window.removeEventListener(COMPOSER_APPEND_EVENT, listener)
      }
    }
  )

  it("reports a retained failed handoff as a draft without claiming it was sent", async () => {
    const { AsideTargetProvider } = await import("@/components/context-workbench/aside-target")
    const { COMPOSER_APPEND_EVENT } = await import("@/lib/chat/composer-append")
    const { useComposerIntentStore } = await import("@/stores/chat/composer-intent-store")
    const { toast } = await import("sonner")
    useComposerIntentStore.setState({ pendingBySession: {} })
    const listener = (event: Event) => {
      const detail = (
        event as CustomEvent<import("@/lib/chat/composer-append").ComposerAppendDetail>
      ).detail
      detail.claimed = true
      useComposerIntentStore.getState().stage("main", {
        candidateId: "retained",
        prompt: detail.text!,
        citations: detail.citations,
        mode: "append",
        waitForEmpty: true,
      })
      detail.onSubmitted?.(false)
    }
    window.addEventListener(COMPOSER_APPEND_EVENT, listener)
    try {
      render(
        <AsideTargetProvider sessionId="main">
          <MessageRenderer message={asideMessage} />
        </AsideTargetProvider>
      )
      jest.mocked(toast.success).mockClear()
      fireEvent.click(screen.getByRole("button", { name: "sendToMainLabel" }))
      await waitFor(() =>
        expect(useComposerIntentStore.getState().pendingBySession.main).toMatchObject({
          citations: [citation],
        })
      )
      expect(toast.info).toHaveBeenCalledWith("sendToMainDraft")
      expect(toast.success).not.toHaveBeenCalled()
      expect(useComposerIntentStore.getState().pendingBySession.main.prompt).toBe(
        "> conclusion\n\n"
      )
    } finally {
      window.removeEventListener(COMPOSER_APPEND_EVENT, listener)
    }
  })

  it("does not offer Send to main outside a session aside", () => {
    render(<MessageRenderer message={assistantMsg()} />)
    expect(screen.queryByRole("button", { name: "sendToMainLabel" })).not.toBeInTheDocument()
  })

  it("stages Quote for its own session when no composer claims it", async () => {
    const { useComposerIntentStore } = await import("@/stores/chat/composer-intent-store")
    useComposerIntentStore.setState({ pendingBySession: {} })
    useChatStore.setState({ activeSessionId: "quote-session" })
    render(<MessageRenderer message={assistantMsg("quote", "quote this")} />)
    fireEvent.click(screen.getByRole("button", { name: "quoteLabel" }))
    expect(useComposerIntentStore.getState().pendingBySession["quote-session"]).toMatchObject({
      prompt: "> quote this\n\n",
      mode: "append",
    })
  })
})

it("quotes a live reply of an unfocused pane into that pane's draft", async () => {
  const { useComposerIntentStore } = await import("@/stores/chat/composer-intent-store")
  useComposerIntentStore.setState({ pendingBySession: {} })
  useChatStore.setState({ activeSessionId: "focused" })
  render(
    <TranscriptSessionProvider sessionId="pane">
      <MessageRenderer message={assistantMsg("live", "quote this")} />
    </TranscriptSessionProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: "quoteLabel" }))
  const { pendingBySession } = useComposerIntentStore.getState()
  expect(pendingBySession["pane"]).toMatchObject({ prompt: "> quote this\n\n" })
  expect(pendingBySession["focused"]).toBeUndefined()
})

it("offers no delete, branch or star on a row this device only reads", () => {
  useChatStore.setState({ activeSessionId: "s1" })
  const row = assistantMsg("paged", "from the Host")
  const view = render(
    <MessageRenderProvider value={{ canMutate: () => false }}>
      <MessageRenderer message={row} />
    </MessageRenderProvider>
  )
  expect(screen.getByRole("button", { name: "quoteLabel" })).toBeInTheDocument()
  for (const name of ["truncateFromLabel", "branchLabel"])
    expect(screen.queryByRole("button", { name })).not.toBeInTheDocument()
  view.unmount()

  render(
    <MessageRenderer
      message={{ ...row, metadata: { transcriptPartial: true } } as unknown as UIMessage}
    />
  )
  expect(screen.queryByRole("button", { name: "quoteLabel" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "copyLabel" })).not.toBeInTheDocument()
})

it("provides a background message's own session to Markdown links", () => {
  useChatStore.setState({ activeSessionId: "foreground" })
  render(
    <MessageRenderer message={{ ...assistantMsg("owned", "Plan"), sessionId: "owner" } as never} />
  )
  expect(document.querySelector("[data-test=markdown]")).toHaveAttribute(
    "data-document-session",
    "owner"
  )
})
it("offers a completed create-tool dock action through the renderer action seam", () => {
  render(
    <MessageRenderer
      message={
        {
          ...assistantMsg("created", ""),
          metadata: { sessionId: "owner" },
          parts: [
            {
              type: "tool-lark.doc.create",
              toolCallId: "create",
              state: "output-available",
              input: {},
              output: {
                ok: true,
                data: { document: { url: "https://team.feishu.cn/docx/abcdefghijklmnop1234" } },
              },
            },
          ],
        } as never
      }
    />
  )
  expect(screen.getByRole("button", { name: /openDock|Open in dock/ })).toBeInTheDocument()
})

it("keeps a declared asset identity even when the saved extraction format is unknown", () => {
  render(
    <MessageRenderer
      message={
        {
          id: "legacy-source",
          role: "user",
          parts: [
            {
              type: "file",
              filename: "Plan.md",
              text: "old body",
              extractedContent: { attachmentId: "removed-copy", version: "future" },
            },
          ],
        } as never
      }
    />
  )
  expect(screen.getByTestId("attachment-text-card")).toHaveAttribute(
    "data-asset-id",
    "removed-copy"
  )
})

it("integrates Sources and Reactions inline inside the message action toolbar by default (O8)", () => {
  render(
    <MessageRenderer
      message={
        {
          id: "o8-msg",
          role: "assistant",
          metadata: {
            reactions: [{ emoji: "👍", actorIds: ["local"] }],
          },
          parts: [
            { type: "text", text: "Root cause identified." },
            {
              type: "sources",
              sources: [
                {
                  id: "src-mem",
                  title: "ADR-0270",
                  snippet: "Keep header lean.",
                  origin: "memory",
                  memoryRef: "mem-1",
                },
                {
                  id: "src-web",
                  title: "Docs",
                  url: "https://example.com/docs",
                  origin: "anthropic",
                },
              ],
            },
          ],
        } as never
      }
    />
  )

  const actionLine = screen.getByTestId("message-action-line")
  // Inline SourcesPart block is omitted in default mode; trigger lives inside action line
  expect(screen.queryByTestId("sources-part")).toBeNull()
  const sourcesTrigger = screen.getByTestId("message-sources-toolbar-trigger")
  expect(actionLine).toContainElement(sourcesTrigger)
  // Duplicate recalled-memory chip is deduplicated while toolbar sources are active
  expect(screen.queryByTestId("memory-recalled-chip")).toBeNull()
  // Reactions sit inline inside the action line, AFTER the action bar and Sources trigger
  const reactions = screen.getByTestId("message-reactions")
  expect(actionLine).toContainElement(reactions)
  expect(
    sourcesTrigger.compareDocumentPosition(reactions) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  // Leading divider before Sources carries `data-message-actions` so hover/select hides it too
  const divider = screen.getByTestId("message-actions-sources-divider")
  expect(divider).toHaveAttribute("data-message-actions", "")
})

it("honors display.sources === 'hidden', display.sources === 'expanded', and inline twinDegraded warnings (O8)", () => {
  const msg = {
    id: "o8-modes",
    role: "assistant",
    parts: [
      { type: "text", text: "Answer body" },
      {
        type: "sources",
        twinDegraded: true,
        sources: [{ id: "m1", title: "Pref", origin: "memory", memoryRef: "m1" }],
      },
    ],
  } as never

  // Default mode keeps inline twinDegraded notice AND toolbar trigger
  const { container, rerender } = render(<MessageRenderer message={msg} />)
  expect(container.querySelector('[data-test="sources-part"]')).not.toBeNull()
  expect(screen.getByTestId("message-sources-toolbar-trigger")).toBeInTheDocument()

  // Hidden preference hides the toolbar trigger
  rerender(
    <MessageRenderer
      message={msg}
      messageDisplay={{ ...resolveMessageDisplayOptions(), sources: "hidden" }}
    />
  )
  expect(screen.queryByTestId("message-sources-toolbar-trigger")).toBeNull()

  // Expanded preference restores inline SourcesPart + MemoryRecalledChip and omits toolbar trigger
  rerender(
    <MessageRenderer
      message={msg}
      messageDisplay={{ ...resolveMessageDisplayOptions(), sources: "expanded" }}
    />
  )
  expect(screen.queryByTestId("message-sources-toolbar-trigger")).toBeNull()
  expect(container.querySelector('[data-test="sources-part"]')).not.toBeNull()
  expect(screen.getByTestId("memory-recalled-chip")).toBeInTheDocument()
})

it("keeps a paired Squad card bound to its message session", async () => {
  const { attachWorkflowRenderer } = await import("@/lib/task-workspace/workflow-channel")
  const scope = { sessionId: "paired-room", squadId: "paired-team" }
  const part = {
    type: "squad-run",
    runId: "execution:team:abc",
    squadId: scope.squadId,
    squadName: "Workflow review",
    objective: "Read graph",
  }
  const message = {
    ...assistantMsg(),
    metadata: { sessionId: scope.sessionId },
    parts: [part] as unknown as UIMessage["parts"],
  }
  let receive!: (x: unknown) => void
  let close!: () => void
  attachWorkflowRenderer(
    {
      send: jest.fn(),
      listen(fn, d) {
        receive = fn
        close = d
        return jest.fn()
      },
    },
    scope
  )
  receive({ ...scope, kind: "state", ticket: "ready", state: "ready", choices: [] })
  receive({
    ...scope,
    kind: "transcript",
    seq: 1,
    from: 0,
    status: "streaming",
    errorMessage: null,
    messages: [message],
  })
  receive({
    ...scope,
    kind: "squad",
    runId: part.runId,
    status: "paused",
    allowedActions: ["resume"],
    steps: [],
  })
  const { unmount } = render(<MessageRenderer message={message} />)
  try {
    expect(screen.getByRole("button", { name: "resume" })).toBeInTheDocument()
  } finally {
    unmount()
    close()
  }
})
