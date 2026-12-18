"use client"

// A plugin's README, for the installed overview and the marketplace detail.
//
// Rendered by the chat's `MarkdownRenderer`, with three plugin-specific rules:
//
//   1. **Third-party Markdown is untrusted.** Anything that did not ship with
//      the app renders with `untrusted`: raw HTML and inline styles dropped,
//      ```a2ui fences shown as code, links limited to web and mail targets,
//      code paths never turned into file links. A short notice says so.
//   2. **Mermaid is on.** Architecture diagrams are the most common thing a
//      README draws, and the Mermaid block renders from source text with its
//      own error boundary.
//   3. **Media is read from where the README lives.** `./docs/flow.png` in an
//      installed plugin is read from the install root through the host's media
//      reader (`plugin-media-parts.tsx`); in a marketplace entry it resolves
//      to the raw file in the plugin's GitHub repository, and like any remote
//      media it loads only when asked. Relative links resolve to the file's
//      page in that repository. Images join the enclosing image collection, so
//      the viewer pages between README images and the gallery.

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { ShieldCheckIcon } from "lucide-react"

import { Skeleton } from "@/components/ui/skeleton"
import {
  MarkdownRenderer,
  type MarkdownDocumentAssets,
  type MarkdownDocumentMedia,
} from "@/components/chat/markdown-renderer"
import { ImageBlock } from "@/components/chat/renderers/image-block"
import { VideoBlock } from "@/components/chat/renderers/video-block"
import { AudioBlock } from "@/components/chat/renderers/audio-block"
import { usePluginMedia } from "@/hooks/plugins/use-plugin-media"
import { mediaKindFromPath } from "@/lib/plugin/bridge/plugin-media"
import {
  isRelativeReadmeTarget,
  readmeRepositoryBase,
  resolveReadmeImage,
  resolveReadmeLink,
  type ReadmeRepositoryBase,
} from "@/lib/plugin/utils/readme-assets"

import { MediaErrorNotice, RemoteMediaPlaceholder } from "./plugin-media-parts"

export interface PluginReadmeProps {
  content: string
  /** Ships with the app: rendered as trusted Markdown. */
  trusted: boolean
  pluginId?: string
  /** Install root. Omitted for a marketplace entry that is not installed. */
  pluginRoot?: string
  /** `manifest.repository`, the base for relative links (and remote images). */
  repository?: string | { url?: string; directory?: string }
}

export function PluginReadme({
  content,
  trusted,
  pluginId,
  pluginRoot,
  repository,
}: PluginReadmeProps) {
  const t = useTranslations("plugins.media.readme")
  const repositoryUrl = typeof repository === "string" ? repository : repository?.url
  const repositoryDirectory = typeof repository === "object" ? repository?.directory : undefined
  const base = useMemo(
    () =>
      readmeRepositoryBase(
        repositoryDirectory ? { url: repositoryUrl, directory: repositoryDirectory } : repositoryUrl
      ),
    [repositoryUrl, repositoryDirectory]
  )

  const documentAssets = useMemo<MarkdownDocumentAssets>(
    () => ({
      renderMedia: (media) => (
        <PluginReadmeMedia media={media} pluginId={pluginId} pluginRoot={pluginRoot} base={base} />
      ),
      resolveHref: (href) => resolveReadmeLink(href, base),
    }),
    [pluginId, pluginRoot, base]
  )

  return (
    <div className="space-y-2" data-testid="plugin-readme" data-trusted={trusted}>
      {trusted ? null : (
        <p
          className="flex items-start gap-1.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          data-testid="plugin-readme-sandbox-notice"
        >
          <ShieldCheckIcon className="mt-px size-3 shrink-0" aria-hidden="true" />
          {t("sandboxNotice")}
        </p>
      )}
      <MarkdownRenderer
        content={content}
        untrusted={!trusted}
        enableMermaid
        enableMath={false}
        rhythm="document"
        documentAssets={documentAssets}
      />
    </div>
  )
}

/** The source to load for a README media reference, or `null` to refuse it. */
export function readmeMediaSource(
  src: string,
  pluginRoot: string | undefined,
  base: ReadmeRepositoryBase | null
): string | null {
  if (isRelativeReadmeTarget(src)) {
    return pluginRoot ? src.replace(/^\.\//, "") : resolveReadmeImage(src, base)
  }
  if (/^(?:https:|data:)/i.test(src)) return src
  return null
}

function PluginReadmeMedia({
  media,
  pluginId,
  pluginRoot,
  base,
}: {
  media: MarkdownDocumentMedia
  pluginId?: string
  pluginRoot?: string
  base: ReadmeRepositoryBase | null
}) {
  const source = readmeMediaSource(media.src, pluginRoot, base)
  // A relative source read from the install root needs the root; one that
  // resolved to the repository is remote and needs neither.
  const local = source !== null && isRelativeReadmeTarget(source)
  const state = usePluginMedia(source, {
    pluginId: local ? pluginId : undefined,
    pluginRoot: local ? pluginRoot : undefined,
    remote: "deferred",
  })
  const kind = mediaKindFromPath(media.src) ?? "image"
  const title = media.title ?? media.alt

  if (source === null) return <MediaErrorNotice variant="inline" className="my-2" />
  if (state.status === "blocked") {
    return (
      <RemoteMediaPlaceholder src={source} onLoad={state.load} variant="inline" className="my-2" />
    )
  }
  if (state.status === "error") {
    return (
      <MediaErrorNotice
        error={state.error}
        onRetry={state.load}
        variant="inline"
        className="my-2"
      />
    )
  }
  if (state.status !== "ready" || !state.url) {
    return <Skeleton className="my-2 h-40 w-full" data-testid="plugin-readme-media-loading" />
  }
  if (kind === "video") return <VideoBlock src={state.url} title={title} />
  if (kind === "audio") return <AudioBlock src={state.url} title={title} />
  return <ImageBlock src={state.url} alt={media.alt ?? ""} title={media.title} />
}
