"use client"

/**
 * MarkdownRenderer — full-featured markdown rendering for completed messages.
 *
 * Backed by react-markdown + CJK-aware GFM + remark-math + rehype-raw + rehype-sanitize,
 * with custom block renderers from `components/chat/renderers/*` for code, math,
 * mermaid, diff, images, video/audio, alerts, details, and kbd.
 *
 * Streaming text uses streamdown (see ai-elements/message MessageResponse).
 */

import { createContext, memo, useContext, useMemo } from "react"
import dynamic from "next/dynamic"
import { Skeleton } from "@/components/ui/skeleton"
import ReactMarkdown from "react-markdown"
import { cn } from "@/lib/utils"
import { CodeBlock } from "@/components/chat/renderers/code-block"
import type {
  ChatCodeThemeId,
  MessageMarkdownOptions,
  MessageMathFontScale,
} from "@cognia/plugin-contract/types/appearance/index"
import type { ChatCodeThemePair } from "@/lib/chat/code-theme"
import { withRendererErrorBoundary } from "@/components/chat/renderers/renderer-error-boundary"
import { InlineMathLinkContext } from "@/components/chat/renderers/math-error-boundary"
import {
  createSharedMarkdownComponents,
  MarkdownInlineCode,
} from "@/components/chat/markdown/shared-components"
import { resolveChatMarkdownConfig } from "@/components/chat/markdown/chat-markdown-config"
import { documentAssetUrlTransform } from "@/components/chat/markdown/rendering-policy"
import { useMessageRenderContext } from "@/components/chat/message-render-context"
import {
  rehypeMarkdownMentions,
  type HeadingIdRegistry,
  type MarkdownMention,
  type MarkdownPluggable,
} from "@/components/chat/markdown/markdown-plugins"
import { ArtifactCreateButton } from "@/components/artifacts/artifact-create-button"
import { ChatLink } from "@/components/chat/markdown/chat-link"
import type { ProjectFileReference } from "@/lib/files/project-file-reference"

// Heavy block renderers are code-split via next/dynamic so the initial
// chat-tab bundle drops their parse cost. Mermaid is ~200KB minified,
// MathBlock/MathInline pull in KaTeX (~250KB), and Diff/A2UI follow the
// same lazy contract for consistency. Loading placeholders match the
// eventual block's visual footprint so the page doesn't shift when the
// chunk resolves. The local jest.mock for `next/dynamic` in the test file
// resolves these synchronously so existing `document.querySelector`
// assertions still work.
const MathBlock = dynamic(
  () => import("@/components/chat/renderers/math-block").then((m) => ({ default: m.MathBlock })),
  {
    ssr: false,
    loading: () => <Skeleton className="my-3 h-12" />,
  }
)

const MathInline = dynamic(
  () => import("@/components/chat/renderers/math-inline").then((m) => ({ default: m.MathInline })),
  {
    ssr: false,
    // Inline math also loads inside paragraphs and links. Skeleton renders a
    // div, so keep the same loading treatment on a phrasing element here.
    loading: () => (
      <span
        data-slot="skeleton"
        aria-hidden="true"
        className="inline-block h-4 w-12 animate-pulse rounded-md bg-accent"
      />
    ),
  }
)

const MermaidBlock = dynamic(
  () =>
    import("@/components/chat/renderers/mermaid-block").then((m) => ({ default: m.MermaidBlock })),
  {
    ssr: false,
    loading: () => <Skeleton className="my-3 h-32" />,
  }
)

// ADR-0218 — the inline ```chart block pulls in recharts, so it is split too.
const ChartBlock = dynamic(
  () => import("@/components/chat/renderers/chart-block").then((m) => ({ default: m.ChartBlock })),
  {
    ssr: false,
    loading: () => <Skeleton className="my-3 h-64" />,
  }
)

const DiffBlock = dynamic(
  () => import("@/components/chat/renderers/diff-block").then((m) => ({ default: m.DiffBlock })),
  {
    ssr: false,
    loading: () => <Skeleton className="my-3 h-16" />,
  }
)

const A2UIBlock = dynamic(
  () => import("@/components/chat/renderers/a2ui-block").then((m) => ({ default: m.A2UIBlock })),
  {
    ssr: false,
    loading: () => <Skeleton className="my-3 h-24" />,
  }
)

// Each non-trivial block renderer is wrapped in an error boundary so one
// malformed fence (bad mermaid graph, unparseable diff/a2ui, broken media
// URL) degrades to an inline error instead of unmounting the whole message.
// The math pair keeps its dedicated `withMathErrorBoundary`; everything else
// routes through the shared renderer boundary here. The image / video / audio
// / alert / details boundaries live in `markdown/shared-components.tsx` next
// to the overrides that use them.
const SafeMermaidBlock = withRendererErrorBoundary(MermaidBlock, "Mermaid")
const SafeDiffBlock = withRendererErrorBoundary(DiffBlock, "Diff")
const SafeChartBlock = withRendererErrorBoundary(ChartBlock, "Chart")
const SafeA2UIBlock = withRendererErrorBoundary(A2UIBlock, "A2UI")

/** An image, video or audio reference in Markdown, before any URL policy. */
export interface MarkdownDocumentMedia {
  src: string
  alt?: string
  title?: string
}

/**
 * How a document that ships next to its own files (a plugin README) draws its
 * media and resolves its relative links.
 *
 * `renderMedia` replaces the image/video/audio override and receives `src` as
 * written, not passed through the URL policy, so a relative path can be read
 * from where the document lives; the renderer owns validating it. `resolveHref`
 * rewrites a relative link target (return `null` to drop it); the result then
 * goes through the URL policy like any other link. Keep the object stable.
 */
export interface MarkdownDocumentAssets {
  renderMedia: (media: MarkdownDocumentMedia) => React.ReactNode
  resolveHref?: (href: string) => string | null
}

export interface MarkdownRendererProps {
  content: string
  className?: string
  /**
   * ADR-0127 — the resolved `messageDisplay.markdown` knobs. Seeds
   * `enableMath` / `enableMermaid` / `enableDiff` / `showLineNumbers` /
   * `wrapLines` / `mathFontScale` / `mathDisplayAlignment` /
   * `mathShowCopyButton`; an explicitly passed individual prop still wins, so
   * non-chat callers (plugin READMEs, skill docs) keep their overrides.
   */
  markdown?: MessageMarkdownOptions
  enableMermaid?: boolean
  enableMath?: boolean
  enableDiff?: boolean
  /** ADR-0218 — draw ```chart fences inline; off ⇒ shown as code. */
  enableCharts?: boolean
  enableAlerts?: boolean
  enableEnhancedImages?: boolean
  enableVideoEmbed?: boolean
  enableAudioEmbed?: boolean
  showLineNumbers?: boolean
  /** Default soft-wrap for code blocks (per-block toolbar can still toggle). */
  wrapLines?: boolean
  mathFontScale?: number
  mathDisplayAlignment?: "center" | "left"
  mathShowCopyButton?: boolean
  /** ADR-0218 — syntax theme pair id; both branches resolve the same pair. */
  codeThemeId?: ChatCodeThemeId
  /**
   * Source message id used to attribute manually-created artifacts back to a
   * specific assistant message; passed through to the per-block
   * `ArtifactCreateButton`.
   */
  messageId?: string
  /**
   * When the host message is mid-stream, code blocks short-circuit the
   * async Shiki highlight path and render plain `<pre>`. The full Shiki
   * pass kicks in once streaming finalises and `MessageRenderer` flips
   * the branch from `<StreamingTextPart>` to `<MarkdownRenderer>`.
   */
  isStreaming?: boolean
  /**
   * Which typeset preset this surface reads.
   *
   * `"chat"` (the default, and what every assistant turn uses) tightens leading
   * and block flow — `app/typeset.css` justifies it as "a turn is a
   * conversation, not an article". `"document"` keeps typeset's own article
   * rhythm and is what the long-form surfaces want: plugin READMEs, skill docs
   * and the skill preview, which is where the Tailwind `prose` classes used to
   * do this job.
   */
  rhythm?: "chat" | "document"
  /** Root used to resolve workspace-relative Markdown file links. */
  projectRoot?: string | null
  /** Optional owner override, used when opening a file must first mount an editor tab. */
  onOpenProjectFile?: (target: ProjectFileReference) => void
  /**
   * Markdown written by a third party (an inbound IM message or card), not
   * by the user or the assistant. Raw HTML is dropped instead of parsed (the
   * sanitize schema keeps `style` on `div` / `span`, enough for a sender to
   * overlay the app), ```a2ui fences show as code instead of mutating A2UI
   * surfaces, links are limited to web / mail targets
   * (`untrustedMarkdownUrlTransform`), paths in code never become file links,
   * and math is off (`$5 and $10`, an escaped `\[x\]` are text). Defaults to
   * `false`.
   */
  untrusted?: boolean
  /**
   * Keep LaTeX on for `untrusted` Markdown whose author meant it as a
   * document, such as a shared conversation, where `$x$` is math rather than
   * money. Everything else `untrusted` restricts still applies. Ignored
   * without `untrusted`.
   */
  untrustedMath?: boolean
  /**
   * This tree is one section of a message drawn as several (a long finished
   * reply mounted lazily): its headings are numbered after the sections
   * before it, through the message's registry, so their ids match one tree's.
   */
  headingIds?: { registry: HeadingIdRegistry; index: number }
  /**
   * Names `@Name` may refer to (a user's message naming characters): each is
   * drawn as a mention inside the Markdown. Keep the array stable.
   */
  mentions?: readonly MarkdownMention[]
  /** See `MarkdownDocumentAssets`. */
  documentAssets?: MarkdownDocumentAssets
}

const mentionLists = new WeakMap<object, WeakMap<readonly MarkdownMention[], MarkdownPluggable[]>>()

/** `plugins` plus the mention step for `mentions`; stable per pair. */
function withMentions(
  plugins: MarkdownPluggable[],
  mentions: readonly MarkdownMention[] | undefined
): MarkdownPluggable[] {
  if (!mentions?.length) return plugins
  let byMentions = mentionLists.get(plugins)
  if (!byMentions) {
    byMentions = new WeakMap()
    mentionLists.set(plugins, byMentions)
  }
  let combined = byMentions.get(mentions)
  if (!combined) {
    combined = [...plugins, [rehypeMarkdownMentions, { mentions }]]
    byMentions.set(mentions, combined)
  }
  return combined
}

/**
 * Chat Markdown. Without `markdown`, a renderer inside a message (a tool card,
 * a subagent transcript, a file preview) takes the knobs of the transcript it
 * sits in; outside one, the chat defaults.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const inherited = useMessageRenderContext().messageDisplay?.markdown
  return <MarkdownRendererBody {...props} markdown={props.markdown ?? inherited} />
})

function MarkdownRendererBody({
  content,
  className,
  markdown,
  enableMermaid = markdown?.mermaid ?? true,
  enableMath: requestedMath = markdown?.math ?? true,
  enableDiff = markdown?.diff ?? true,
  enableCharts = markdown?.charts ?? true,
  enableAlerts = true,
  enableEnhancedImages = true,
  enableVideoEmbed = true,
  enableAudioEmbed = true,
  showLineNumbers = markdown?.codeLineNumbers ?? true,
  wrapLines = markdown?.codeWrap ?? false,
  mathFontScale = markdown?.mathFontScale ?? 1,
  mathDisplayAlignment = markdown?.mathAlign ?? "center",
  mathShowCopyButton = markdown?.mathCopy ?? true,
  codeThemeId = markdown?.codeTheme,
  messageId,
  isStreaming = false,
  rhythm = "chat",
  projectRoot,
  onOpenProjectFile,
  untrusted = false,
  untrustedMath = false,
  headingIds,
  mentions,
  documentAssets,
}: MarkdownRendererProps) {
  // One configuration for both chat engines. Each explicit prop overrides
  // its `markdown` knob, so non-chat callers keep their own choices.
  const config = resolveChatMarkdownConfig(
    {
      ...markdown,
      math: requestedMath,
      mermaid: enableMermaid,
      diff: enableDiff,
      charts: enableCharts,
      codeLineNumbers: showLineNumbers,
      codeWrap: wrapLines,
      mathFontScale: mathFontScale as MessageMathFontScale,
      mathAlign: mathDisplayAlignment,
      mathCopy: mathShowCopyButton,
      ...(codeThemeId ? { codeTheme: codeThemeId } : {}),
    },
    { untrusted, untrustedMath }
  )
  const enableMath = config.math
  const processedContent = useMemo(() => config.preprocess(content), [config, content])
  const rehypePlugins = withMentions(
    headingIds
      ? headingIds.registry.withPlugins(config.rehypePluginsForSections, headingIds.index)
      : config.rehypePlugins,
    mentions
  )

  const urlTransform = useMemo(
    () =>
      documentAssets
        ? documentAssetUrlTransform(config.urlTransform, documentAssets.resolveHref)
        : config.urlTransform,
    [config, documentAssets]
  )

  const baseComponents = useMemo(
    () =>
      buildComponents({
        enableMermaid,
        enableMath,
        enableDiff,
        enableCharts,
        enableAlerts,
        enableEnhancedImages,
        enableVideoEmbed,
        enableAudioEmbed,
        showLineNumbers,
        wrapLines,
        mathFontScale,
        mathDisplayAlignment,
        mathShowCopyButton,
        codeTheme: config.codeTheme,
        messageId,
        isStreaming,
        // A third party must not open files in the user's project.
        projectRoot: untrusted ? undefined : projectRoot,
        onOpenProjectFile: untrusted ? undefined : onOpenProjectFile,
        untrusted,
      }),
    [
      enableMermaid,
      enableMath,
      enableDiff,
      enableCharts,
      enableAlerts,
      enableEnhancedImages,
      enableVideoEmbed,
      enableAudioEmbed,
      showLineNumbers,
      wrapLines,
      mathFontScale,
      mathDisplayAlignment,
      mathShowCopyButton,
      config,
      messageId,
      isStreaming,
      projectRoot,
      onOpenProjectFile,
      untrusted,
    ]
  )
  const components = useMemo(() => {
    if (!documentAssets) return baseComponents
    const { renderMedia } = documentAssets
    return {
      ...baseComponents,
      img({ src, alt, title }: { src?: unknown; alt?: string; title?: string }) {
        if (typeof src !== "string" || src === "") return null
        return renderMedia({ src, alt, title })
      },
    }
  }, [baseComponents, documentAssets])

  return (
    <div
      className={cn("markdown-renderer typeset", rhythm === "chat" && "typeset-chat", className)}
    >
      <ReactMarkdown
        remarkPlugins={config.remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={urlTransform}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  )
}

MarkdownRenderer.displayName = "MarkdownRenderer"

interface BuildComponentsOptions {
  enableMermaid: boolean
  enableMath: boolean
  enableDiff: boolean
  enableCharts: boolean
  enableAlerts: boolean
  enableEnhancedImages: boolean
  enableVideoEmbed: boolean
  enableAudioEmbed: boolean
  showLineNumbers: boolean
  wrapLines: boolean
  mathFontScale: number
  mathDisplayAlignment: "center" | "left"
  mathShowCopyButton: boolean
  codeTheme: ChatCodeThemePair
  messageId?: string
  isStreaming: boolean
  projectRoot?: string | null
  onOpenProjectFile?: (target: ProjectFileReference) => void
  untrusted: boolean
}

// Language classes and terminal newlines can also appear on inline HTML code.
// Only a surrounding <pre> grants permission to mount a block renderer.
const MarkdownCodeBlockContext = createContext(false)

function buildComponents(
  opts: BuildComponentsOptions
): NonNullable<Parameters<typeof ReactMarkdown>[0]["components"]> {
  const {
    enableMermaid,
    enableMath,
    enableDiff,
    enableCharts,
    enableAlerts,
    enableEnhancedImages,
    enableVideoEmbed,
    enableAudioEmbed,
    showLineNumbers,
    wrapLines,
    mathFontScale,
    mathDisplayAlignment,
    mathShowCopyButton,
    codeTheme,
    messageId,
    isStreaming,
    projectRoot,
    onOpenProjectFile,
    untrusted,
  } = opts

  return {
    // Everything both markdown surfaces agree on. Spread first so the
    // branch-specific overrides below win on conflict.
    ...createSharedMarkdownComponents({
      enableEnhancedImages,
      enableAlerts,
      enableVideoEmbed,
      enableAudioEmbed,
      isStreaming,
    }),
    // Every block renderer reached from here paints its own `<pre>` or
    // `<table>` — Shiki's fence, KaTeX's display math, Mermaid's source
    // fallback, the diff table. typeset's element rules are an unbounded
    // descendant match, so each one is wrapped in `not-typeset` at its mount
    // rather than at its root: these components have two to four return
    // branches each, and the mount is the one place that covers all of them.
    code: function MarkdownCode({ className: codeClassName, children }) {
      const isBlock = useContext(MarkdownCodeBlockContext)
      const match = /(?:^|\s)language-([^\s]+)/.exec(codeClassName || "")
      const language = match ? match[1] : undefined
      const rawCodeContent = String(children)
      const codeContent = rawCodeContent.replace(/\n$/, "")

      // remark-math emits code elements with `language-math` and an
      // additional `math-display` / `math-inline` class.
      if (enableMath && language === "math") {
        if (isBlock) {
          return (
            <div className="not-typeset">
              <MathBlock
                content={codeContent}
                scale={mathFontScale}
                alignment={mathDisplayAlignment}
              />
            </div>
          )
        }
        return (
          <MathInline
            content={codeContent}
            scale={mathFontScale}
            showCopyOnHover={mathShowCopyButton}
          />
        )
      }

      if (!isBlock) {
        return (
          <MarkdownInlineCode
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
            linkFiles={!untrusted}
          >
            {children}
          </MarkdownInlineCode>
        )
      }

      if (enableMermaid && language === "mermaid") {
        return (
          <div className="not-typeset">
            <SafeMermaidBlock content={codeContent} />
          </div>
        )
      }

      if (enableDiff && language === "diff") {
        return (
          <div className="not-typeset">
            <SafeDiffBlock content={codeContent} />
          </div>
        )
      }

      if (enableCharts && language === "chart") {
        return (
          <div className="not-typeset">
            <SafeChartBlock content={codeContent} />
          </div>
        )
      }

      if (language === "a2ui" && !untrusted) {
        return (
          <div className="not-typeset">
            <SafeA2UIBlock content={codeContent} messageId={messageId} />
          </div>
        )
      }

      // The artifact button joins the block's own toolbar (ADR-0218); it used
      // to float over the header and cover its last two actions.
      const showArtifactButton = codeContent.includes("\n")
      return (
        <div className="not-typeset">
          <CodeBlock
            code={codeContent}
            language={language}
            showLineNumbers={showLineNumbers}
            wrapLines={wrapLines}
            isStreaming={isStreaming}
            theme={codeTheme}
            capHeight
            extraActions={
              showArtifactButton ? (
                <ArtifactCreateButton
                  content={codeContent}
                  language={language}
                  messageId={messageId}
                  variant="icon"
                  className="size-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                />
              ) : null
            }
          />
        </div>
      )
    },
    pre({ children }) {
      return (
        <MarkdownCodeBlockContext.Provider value={true}>
          {children}
        </MarkdownCodeBlockContext.Provider>
      )
    },
    a({ href, children, ...rest }) {
      const inlineLink = (rest as Record<string, unknown>)["data-inline-link"]
      return (
        <InlineMathLinkContext.Provider value={true}>
          <ChatLink
            href={href}
            data-inline-link={typeof inlineLink === "string" ? inlineLink : undefined}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
            messageId={messageId}
            isStreaming={isStreaming}
          >
            {children}
          </ChatLink>
        </InlineMathLinkContext.Provider>
      )
    },
  }
}
