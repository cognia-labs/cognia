"use client"

import { isDocumentPrimaryClick, openCloudDocumentLink } from "@/lib/artifacts/open-chat-document"
import Link from "next/link"
import { lazy, Suspense, useContext, useSyncExternalStore, type AnchorHTMLAttributes } from "react"
import { LinkHoverPreview } from "@/components/chat/link-preview/link-hover-preview"
import { LinkSiteIcon } from "@/components/chat/link-preview/link-site-icon"
import {
  ChatDocumentSessionContext,
  useChatLinkOptions,
} from "@/components/chat/markdown/chat-link-options"
import { ProjectFileLink } from "@/components/chat/project-file-link"
import { ExternalLink } from "@/components/shared/external-link"
import { describeLink } from "@/lib/chat/link-display"
import {
  parseProjectFileReference,
  type ProjectFileReference,
} from "@/lib/files/project-file-reference"
import {
  getInlineLinksRevision,
  resolveInlineLinkHref,
  subscribeInlineLinks,
} from "@/lib/chat/inline-links"
import {
  getLinkMatcher,
  getLinkMatchersRevision,
  subscribeLinkMatchers,
} from "@/lib/plugin/api/link-matchers"

/**
 * Loaded when a plugin link matcher first matches, which only happens once
 * plugins run. The surface brings the plugin runtime store and its manifest
 * validators, and every page that renders chat Markdown (the public share
 * viewer too) would otherwise download them for links no plugin claims. The
 * plain link stays on screen while it loads.
 */
const PluginSurface = lazy(() =>
  import("@/components/plugins/plugin-surface").then((module) => ({
    default: module.PluginSurface,
  }))
)

interface ChatLinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  projectRoot?: string | null
  onOpenProjectFile?: (target: ProjectFileReference) => void
  messageId?: string
  isStreaming?: boolean
  /** Reasoning shares Markdown styles, but does not expose links to plugins. */
  allowPlugins?: boolean
  /** Set by `rehypeInlineLinks`: the link was found in text, not written as one. */
  "data-inline-link"?: string
}

/**
 * Shared live lookup for both sanitized Markdown pipelines. Keeping the
 * subscription here lets existing messages react to plugin enable/disable even
 * when their renderer's memoized components object has not changed.
 */
export function ChatLink({
  href = "",
  children,
  projectRoot,
  onOpenProjectFile,
  messageId,
  isStreaming,
  allowPlugins = true,
  ...props
}: ChatLinkProps) {
  const revision = useSyncExternalStore(
    subscribeLinkMatchers,
    getLinkMatchersRevision,
    getLinkMatchersRevision
  )
  // Rendered references re-check whether they still name something.
  useSyncExternalStore(subscribeInlineLinks, getInlineLinksRevision, getInlineLinksRevision)
  const linkOptions = useChatLinkOptions()
  const sessionId = useContext(ChatDocumentSessionContext)
  // Before the project-file check: an in-app address starts with `/` too.
  const inline = href ? resolveInlineLinkHref(href) : undefined
  if (inline) {
    // A reference found in text that names nothing (yet) stays plain text; one
    // the author wrote as a link stays a link, and its page says what is missing.
    const autolinked = props["data-inline-link"] !== undefined
    if (autolinked && !inline.kind.accepts(inline.text)) return <>{children}</>
    return (
      <Link
        href={href}
        className="chat-link"
        data-chat-link="app"
        data-inline-link={inline.kind.id}
      >
        {children}
      </Link>
    )
  }
  const target = href ? parseProjectFileReference(href, projectRoot) : null
  if (target) {
    return (
      <ProjectFileLink target={target} projectRoot={projectRoot} onOpenFile={onOpenProjectFile}>
        {children}
      </ProjectFileLink>
    )
  }
  const isWebLink = /^https?:\/\//i.test(href)
  // A bare autolinked URL reads as its own href; show the same short label the
  // composer folds it to (`owner/repo` for a GitHub URL) and keep the full URL
  // in the tooltip, so a link looks the same before and after it is sent.
  const isBareUrl = isWebLink && typeof children === "string" && children.trim() === href
  const fallbackLink = (
    <ExternalLink
      href={href}
      className="chat-link"
      preferEmbedded
      title={isBareUrl ? href : undefined}
      data-chat-link={isWebLink ? "web" : "other"}
      {...props}
      onClick={(event) => {
        props.onClick?.(event)
        if (
          !event.defaultPrevented &&
          isDocumentPrimaryClick(event) &&
          openCloudDocumentLink(href, sessionId, "link")
        )
          event.preventDefault()
      }}
    >
      {isWebLink && linkOptions.siteIcon ? (
        <LinkSiteIcon url={href} allowFetch={linkOptions.preview !== "off" && !isStreaming} />
      ) : null}
      {isBareUrl ? describeLink(href).label : children}
    </ExternalLink>
  )
  const fallback =
    isWebLink && linkOptions.preview !== "off" ? (
      <LinkHoverPreview url={href} allowFetch={!isStreaming}>
        {fallbackLink}
      </LinkHoverPreview>
    ) : (
      fallbackLink
    )
  const matcher = allowPlugins && href ? getLinkMatcher(href) : undefined
  if (!matcher) return fallback
  const Renderer = matcher.component
  return (
    <Suspense fallback={fallback}>
      <PluginSurface
        key={`${matcher.pluginId}:${matcher.id}:${href}:${revision}`}
        pluginId={matcher.pluginId}
        surfaceId={`link-matcher:${matcher.pluginId}:${matcher.id}`}
        formFactor="row"
        inline
        fallback={fallback}
      >
        <Suspense fallback={fallback}>
          <Renderer href={href} messageId={messageId} isStreaming={isStreaming}>
            {children}
          </Renderer>
        </Suspense>
      </PluginSurface>
    </Suspense>
  )
}
