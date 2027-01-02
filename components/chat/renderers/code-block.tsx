"use client"

import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import { useTranslations } from "next-intl"
import { Code2, Expand, ListOrdered, WrapText } from "lucide-react"
import { AnimatedActionIcon, CopyFeedbackIcon } from "@/components/shared/animated-action-icon"
import { DownloadIcon as AnimatedDownloadIcon } from "@/components/ui/download"
import { cn } from "@/lib/utils"
import { RichBlockAction } from "@/components/chat/renderers/rich-block/rich-block-action"
import { RichBlockFrame } from "@/components/chat/renderers/rich-block/rich-block-frame"
import { CodeBlockFullscreen } from "@/components/chat/renderers/code-block-fullscreen"
import { useCopy } from "@/hooks/ui/use-copy"
import { downloadFile } from "@/lib/files/download"
import { loggers } from "@cognia/logging"
import { CHAT_CODE_THEME, type ChatCodeThemePair } from "@/lib/chat/code-theme"
import {
  CODE_CHUNK_LINES,
  codeHighlight,
  splitCodeChunks,
  type CodeHighlight,
} from "@/lib/shiki/highlight-cache"

export interface CodeBlockProps {
  code: string
  language?: string
  className?: string
  showLineNumbers?: boolean
  /**
   * Number the gutter shows on the first line (default 1). A file-tool read of
   * an `offset` window passes the window's first line so the gutter keeps the
   * file's own numbering.
   */
  startLineNumber?: number
  /**
   * Default soft-wrap (ADR-0127: from `messageDisplay.markdown.codeWrap`). The
   * toolbar toggle is an ephemeral per-block override on top of this default,
   * so a later settings change still reaches every block the user has not
   * touched.
   */
  wrapLines?: boolean
  filename?: string
  /**
   * When true, the code is drawn without syntax colours. Set by the parent
   * MarkdownRenderer while the host message is streaming: every append makes
   * the source a different one, which would be tokenized from its first line.
   */
  isStreaming?: boolean
  /**
   * Tighter chrome for a block nested inside another component's surface —
   * the file-tool row expansions, where the standalone margin / header height
   * / padding tuned for prose reads as a loose card-in-card. Same features,
   * denser packing; fullscreen keeps the same density.
   */
  compact?: boolean
  /**
   * Replaces the header's left label (default: language + filename). File-tool
   * bodies pass a workbench link so the header doubles as the file identity —
   * `language` then drops to a muted suffix. `filename` still feeds the
   * download name independently.
   */
  headerTitle?: React.ReactNode
  /**
   * ADR-0218 — the resolved `markdown.codeTheme` pair, the same one the
   * streaming branch hands Streamdown. Defaults to `CHAT_CODE_THEME`.
   */
  theme?: ChatCodeThemePair
  /**
   * ADR-0218 — cap the body at `--rich-code-max-h` (the `codeMaxHeight`
   * setting) and scroll inside it. Chat messages opt in; tool cards, which
   * own their own height, do not. Fullscreen is never capped.
   */
  capHeight?: boolean
  /** Extra header actions (the chat renderer's "create artifact"). */
  extraActions?: React.ReactNode
  /** A document host owns the frame, download and fullscreen affordances. */
  presentation?: "block" | "document"
  /** Place document controls in the host's toolbar instead of repeating a header. */
  toolbarContainer?: HTMLElement | null
}

/**
 * Lines rendered before the block truncates itself.
 *
 * A tool that dumps a whole file can hand the transcript tens of thousands of
 * lines, and even as plain text every one of them is laid out, for a block the
 * reader is usually scrolling past. The cap is render-only: copy, download,
 * search and export all still see the whole thing.
 */
export const CODE_AUTO_RENDER_MAX_LINES = 2000

/**
 * The code surface and its header strip — theme tokens only, so the block
 * reads as part of the app in light and dark alike (the same `bg-muted/40`
 * as the tool-row blocks it nests among) rather than as a Shiki theme card.
 */
const CODE_SURFACE = "bg-muted/40"

/** Chunks drawn in full before the observer has said which are on screen. */
const FIRST_CHUNKS = { from: 0, to: 1 }

/** Is any of `element` selected? */
function isSelected(element: Element): boolean {
  const selection = document.getSelection()
  return !!selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(element)
}

/**
 * The chunks on screen and one more on each side. While the block is out of
 * view the last range stands, so coming back to it shows what was there.
 */
function useChunksInView(codeRef: RefObject<HTMLElement | null>, count: number) {
  const [range, setRange] = useState(FIRST_CHUNKS)
  useEffect(() => {
    const code = codeRef.current
    if (!code || count <= FIRST_CHUNKS.to + 1) return
    const inView = new Set<number>()
    const options: IntersectionObserverInit & { scrollMargin: string } = {
      // Counted from the edge of every scroller around the block, where the
      // browser supports it. `rootMargin` would only widen the window itself.
      scrollMargin: "50% 0px",
    }
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        const index = Number((target as HTMLElement).dataset.codeChunk)
        if (isIntersecting) inView.add(index)
        else inView.delete(index)
      }
      if (inView.size === 0) return
      const near = { from: Math.min(...inView) - 1, to: Math.max(...inView) + 1 }
      // A selection ends in the nodes it was made in. Redrawing the chunk it
      // started in, scrolled away while the reader drags on, would move it.
      const keep = isSelected(code)
      setRange((current) => {
        const next = keep
          ? { from: Math.min(near.from, current.from), to: Math.max(near.to, current.to) }
          : near
        return next.from === current.from && next.to === current.to ? current : next
      })
    }, options)
    for (const chunk of code.children) observer.observe(chunk)
    return () => observer.disconnect()
  }, [codeRef, count])
  return range
}

interface CodeChunkProps {
  /** The chunk's source, without the line feed after it. */
  text: string
  index: number
  isLast: boolean
  /** Number of the chunk's first line in the gutter. */
  firstLine: number
  inView: boolean
  highlight: CodeHighlight | null
}

/**
 * Up to `CODE_CHUNK_LINES` lines: numbered and coloured near the viewport, one
 * piece of text elsewhere. Both have the same characters in the same places, so
 * selecting, searching and the height do not depend on which one is drawn.
 */
const CodeChunk = memo(function CodeChunk({
  text,
  index,
  isLast,
  firstLine,
  inView,
  highlight,
}: CodeChunkProps) {
  const watched = inView ? highlight : null
  const coloured = useSyncExternalStore(
    useCallback(
      (onReady: () => void) => watched?.watch(index, onReady) ?? (() => {}),
      [watched, index]
    ),
    () => watched?.chunk(index),
    () => undefined
  )
  if (!inView) return isLast ? text : `${text}\n`

  const lines = coloured ?? text.split("\n")
  return lines.map((line, at) => (
    <Fragment key={at}>
      <span className="line" data-line={firstLine + at}>
        {typeof line === "string"
          ? line
          : line.map((token, position) => (
              <span key={position} style={token.style as CSSProperties}>
                {token.text}
              </span>
            ))}
      </span>
      {isLast && at === lines.length - 1 ? null : "\n"}
    </Fragment>
  ))
})

interface CodeSurfaceProps {
  chunks: readonly string[]
  language?: string
  label: string
  highlight: CodeHighlight | null
  showLineNumbers: boolean
  startLineNumber: number
  lastLineNumber: number
  wordWrap: boolean
  compact: boolean
  className: string
}

function CodeSurface({
  chunks,
  language,
  label,
  highlight,
  showLineNumbers,
  startLineNumber,
  lastLineNumber,
  wordWrap,
  compact,
  className,
}: CodeSurfaceProps) {
  const codeRef = useRef<HTMLElement>(null)
  const { from, to } = useChunksInView(codeRef, chunks.length)
  return (
    <pre
      role="region"
      aria-label={label}
      tabIndex={0}
      data-code-body
      className={cn(
        "code-scroll-x m-0 overflow-x-auto font-mono",
        className,
        compact
          ? "p-[calc(--spacing(2.5)*var(--cs-pad,1))] text-xs"
          : "p-[calc(--spacing(4)*var(--cs-pad,1))] text-sm",
        wordWrap && "whitespace-pre-wrap wrap-break-word",
        // globals.css: the tokens' colours, and the gutter.
        highlight && "shiki",
        showLineNumbers && "code-line-numbers"
      )}
      style={
        showLineNumbers
          ? ({
              "--code-gutter": `${Math.max(2, String(lastLineNumber).length)}ch`,
            } as CSSProperties)
          : undefined
      }
    >
      <code
        ref={codeRef}
        className={language ? `language-${language}` : undefined}
        role="code"
        aria-label={label}
      >
        {chunks.map((text, index) => {
          const chunk = (
            <CodeChunk
              key={index}
              text={text}
              index={index}
              isLast={index === chunks.length - 1}
              firstLine={startLineNumber + index * CODE_CHUNK_LINES}
              inView={index >= from && index <= to}
              highlight={highlight}
            />
          )
          if (chunks.length === 1) return chunk
          return (
            <span key={index} data-code-chunk={index} className="block">
              {chunk}
            </span>
          )
        })}
      </code>
    </pre>
  )
}

export const CodeBlock = memo(function CodeBlock({
  code,
  language,
  className,
  showLineNumbers = true,
  startLineNumber = 1,
  wrapLines = false,
  filename,
  isStreaming = false,
  compact = false,
  headerTitle,
  theme = CHAT_CODE_THEME,
  capHeight = false,
  extraActions,
  presentation = "block",
  toolbarContainer,
}: CodeBlockProps) {
  const t = useTranslations("chat.renderers.code")
  const [isFullscreen, setIsFullscreen] = useState(false)
  // Per-block overrides: `null` = follow the prop default. Deriving the
  // effective value during render (instead of seeding `useState` from the
  // prop) means a settings change after mount still applies to untouched
  // blocks, without a set-state-in-effect.
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null)
  const [lineNumbersOverride, setLineNumbersOverride] = useState<boolean | null>(null)
  const wordWrap = wordWrapOverride ?? wrapLines
  const localShowLineNumbers = lineNumbersOverride ?? showLineNumbers
  const setWordWrap = (next: boolean) => setWordWrapOverride(next)
  const setLocalShowLineNumbers = (next: boolean) => setLineNumbersOverride(next)
  const [showAllLines, setShowAllLines] = useState(false)
  const { copied, copy } = useCopy({ logger: loggers.chat, scope: "chat" })

  const { chunks, totalLines } = useMemo(() => splitCodeChunks(code), [code])
  const truncated = !showAllLines && totalLines > CODE_AUTO_RENDER_MAX_LINES
  const shownChunks = useMemo(
    () => (truncated ? chunks.slice(0, CODE_AUTO_RENDER_MAX_LINES / CODE_CHUNK_LINES) : chunks),
    [chunks, truncated]
  )

  const { light, dark } = theme
  const highlight = useMemo(
    () =>
      language && code && !isStreaming ? codeHighlight(code, language, { light, dark }) : null,
    [code, language, isStreaming, light, dark]
  )

  const handleCopy = useCallback(async () => {
    await copy(code)
  }, [code, copy])

  const handleDownload = useCallback(() => {
    const extension = getExtensionFromLanguage(language)
    const name = filename || `code${extension}`
    downloadFile(name, code, "text/plain;charset=utf-8")
  }, [code, language, filename])

  const langLabel = language || t("plainText")
  const documentView = presentation === "document"

  const renderCode = (inFullscreen: boolean) => (
    <CodeSurface
      chunks={shownChunks}
      language={language}
      label={t("ariaInLanguage", { language: langLabel })}
      highlight={highlight}
      showLineNumbers={localShowLineNumbers}
      startLineNumber={startLineNumber}
      lastLineNumber={startLineNumber + totalLines - 1}
      wordWrap={wordWrap}
      compact={compact}
      className={documentView && !inFullscreen ? "bg-transparent" : CODE_SURFACE}
    />
  )

  const truncationFooter = truncated ? (
    <div
      className={cn(
        "flex items-center justify-between gap-2 border-t bg-muted/40",
        compact ? "px-2.5 py-1 text-[11px]" : "px-4 py-2 text-xs"
      )}
    >
      <span className="text-muted-foreground">
        {t("truncatedNotice", {
          shown: CODE_AUTO_RENDER_MAX_LINES,
          total: totalLines,
        })}
      </span>
      <button
        type="button"
        data-scroll-disclosure
        onClick={() => setShowAllLines(true)}
        className={cn(
          "rounded font-medium text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none",
          compact ? "px-1.5 py-0.5" : "px-2 py-1"
        )}
      >
        {t("showAllLines")}
      </button>
    </div>
  ) : null

  const actions = (
    <>
      {extraActions}
      <RichBlockAction
        compact={compact}
        onClick={() => setLocalShowLineNumbers(!localShowLineNumbers)}
        label={localShowLineNumbers ? t("hideLinesAria") : t("showLinesAria")}
        tooltip={localShowLineNumbers ? t("hideLines") : t("showLines")}
        aria-pressed={localShowLineNumbers}
      >
        <ListOrdered />
      </RichBlockAction>
      <RichBlockAction
        compact={compact}
        onClick={() => setWordWrap(!wordWrap)}
        label={wordWrap ? t("unwrapAria") : t("wrapAria")}
        tooltip={wordWrap ? t("unwrap") : t("wrap")}
        aria-pressed={wordWrap}
      >
        <WrapText />
      </RichBlockAction>
      <RichBlockAction
        compact={compact}
        onClick={handleCopy}
        label={t("copyAria")}
        tooltip={t("copy")}
      >
        <CopyFeedbackIcon copied={copied} size={compact ? 10 : 12} />
      </RichBlockAction>
      {!documentView ? (
        <RichBlockAction
          compact={compact}
          onClick={handleDownload}
          label={t("downloadAria")}
          tooltip={t("download")}
        >
          <AnimatedActionIcon icon={AnimatedDownloadIcon} size={compact ? 10 : 12} />
        </RichBlockAction>
      ) : null}
      {!documentView ? (
        <RichBlockAction
          compact={compact}
          onClick={() => setIsFullscreen(true)}
          label={t("fullscreenAria")}
          tooltip={t("fullscreen")}
        >
          <Expand />
        </RichBlockAction>
      ) : null}
    </>
  )

  const headerLabel = headerTitle ? (
    <span className="font-mono">{headerTitle}</span>
  ) : (
    <span className="font-mono">
      {language || (filename ? null : /* i18n-exempt: generic fallback label */ "code")}
    </span>
  )
  const headerMeta = headerTitle ? (language ? `· ${language}` : null) : filename || null

  if (documentView) {
    return (
      <div className={className}>
        {toolbarContainer ? createPortal(actions, toolbarContainer) : null}
        {renderCode(false)}
        {truncationFooter}
      </div>
    )
  }

  return (
    <>
      <RichBlockFrame
        kind="code"
        compact={compact}
        className={className}
        role="figure"
        aria-label={language ? t("figureLabelWithLang", { language }) : t("figureLabel")}
        icon={<Code2 />}
        label={headerLabel}
        meta={headerMeta}
        actions={actions}
        bodyClassName={cn(
          capHeight && "max-h-(--rich-code-max-h) overflow-y-auto overscroll-contain"
        )}
        footer={truncationFooter}
      >
        {renderCode(false)}
      </RichBlockFrame>

      <CodeBlockFullscreen
        open={isFullscreen}
        onOpenChange={setIsFullscreen}
        filename={filename}
        languageLabel={langLabel}
        lineCount={totalLines}
        charCount={code.length}
        showLineNumbers={localShowLineNumbers}
        onToggleLineNumbers={() => setLocalShowLineNumbers(!localShowLineNumbers)}
        wordWrap={wordWrap}
        onToggleWordWrap={() => setWordWrap(!wordWrap)}
        copied={copied}
        onCopy={() => void handleCopy()}
        onDownload={handleDownload}
      >
        {isFullscreen ? renderCode(true) : null}
        {isFullscreen ? truncationFooter : null}
      </CodeBlockFullscreen>
    </>
  )
})

function getExtensionFromLanguage(language?: string): string {
  if (!language) return ".txt"

  const extensions: Record<string, string> = {
    javascript: ".js",
    typescript: ".ts",
    jsx: ".jsx",
    tsx: ".tsx",
    python: ".py",
    java: ".java",
    c: ".c",
    cpp: ".cpp",
    csharp: ".cs",
    go: ".go",
    rust: ".rs",
    ruby: ".rb",
    php: ".php",
    swift: ".swift",
    kotlin: ".kt",
    scala: ".scala",
    html: ".html",
    css: ".css",
    scss: ".scss",
    sass: ".sass",
    less: ".less",
    json: ".json",
    yaml: ".yaml",
    yml: ".yml",
    xml: ".xml",
    markdown: ".md",
    md: ".md",
    sql: ".sql",
    bash: ".sh",
    shell: ".sh",
    sh: ".sh",
    powershell: ".ps1",
    dockerfile: ".dockerfile",
    makefile: "Makefile",
    graphql: ".graphql",
    vue: ".vue",
    svelte: ".svelte",
    r: ".r",
    matlab: ".m",
    lua: ".lua",
    perl: ".pl",
    haskell: ".hs",
    elixir: ".ex",
    erlang: ".erl",
    clojure: ".clj",
    dart: ".dart",
    zig: ".zig",
    nim: ".nim",
    ocaml: ".ml",
    fsharp: ".fs",
    toml: ".toml",
    ini: ".ini",
    env: ".env",
  }

  return extensions[language.toLowerCase()] || `.${language.toLowerCase()}`
}

export default CodeBlock
