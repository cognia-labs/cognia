"use client"

// The overview's media gallery: `manifest.media` (images, videos, audio, each
// with a caption and an optional light/dark mark) followed by the older
// image-only `manifest.screenshots`.
//
// Playback and viewing are the chat's, not a second implementation: images join
// the enclosing `MessageImageCollectionProvider`, so the shared `ImageLightbox`
// pages from a gallery shot straight into the README's images (and back);
// videos and audio play in `VideoBlock` / `AudioBlock`, with their own error
// boundaries, progress, mute, fullscreen and download. What this file adds is
// the tile: the kind and theme badges, the caption and the file it came from,
// and the loading rules in `plugin-media-parts.tsx` (packaged files through the
// host's media reader, remote ones only on request).
//
// No tiles this host can show means no block at all: an empty frame with a
// heading would claim the plugin ships previews when it does not.

import { useEffect, useMemo } from "react"
import { useTranslations } from "next-intl"
import { MoonIcon, PlayIcon, SunIcon, Volume2Icon } from "lucide-react"

import { Skeleton } from "@/components/ui/skeleton"
import { ScrollShadowRow } from "@/components/plugins/scroll-shadow-row"
import {
  MessageImageCollectionProvider,
  useMessageImageCollection,
} from "@/components/chat/renderers/message-image-collection"
import { VideoBlock } from "@/components/chat/renderers/video-block"
import { AudioBlock } from "@/components/chat/renderers/audio-block"
import { usePluginMedia } from "@/hooks/plugins/use-plugin-media"
import { isRelativeReadmeTarget } from "@/lib/plugin/utils/readme-assets"
import {
  collectPluginGalleryItems,
  galleryItemLabel,
  type PluginGalleryItem,
} from "@/lib/plugin/utils/manifest-media"
import { cn } from "@/lib/utils"

import { MediaErrorNotice, RemoteMediaPlaceholder } from "./plugin-media-parts"
import { PluginDetailGroup } from "../detail/plugin-detail-group"

export interface PluginMediaGalleryProps {
  manifest: unknown
  pluginId?: string
  /** Install root. Omitted for a marketplace entry that is not installed. */
  pluginRoot?: string
  /**
   * Where a relative source lives when there is no install root (a marketplace
   * entry): usually the raw file in the plugin's repository. `null` drops it.
   */
  resolveRelative?: (src: string) => string | null
  className?: string
}

export function PluginMediaGallery({
  manifest,
  pluginId,
  pluginRoot,
  resolveRelative,
  className,
}: PluginMediaGalleryProps) {
  const t = useTranslations("plugins.media")
  const items = useMemo(() => collectPluginGalleryItems(manifest), [manifest])
  const outer = useMessageImageCollection()
  if (items.length === 0) return null

  const tiles = (
    <PluginDetailGroup
      title={t("galleryTitle")}
      testId="plugin-media-gallery"
      className={className}
      actions={<span className="text-[11px] text-muted-foreground">{t("galleryHint")}</span>}
    >
      <ScrollShadowRow scrollerClassName="pb-1" testId="plugin-media-tiles">
        <ul className="flex w-max gap-2.5">
          {items.map((item) => (
            <li key={item.key} className="w-60 shrink-0">
              <PluginMediaTile
                item={item}
                pluginId={pluginId}
                pluginRoot={pluginRoot}
                resolveRelative={resolveRelative}
              />
            </li>
          ))}
        </ul>
      </ScrollShadowRow>
    </PluginDetailGroup>
  )

  // Inside the overview the README's images share this provider; standing
  // alone the gallery brings its own so the viewer still pages its shots.
  return outer ? tiles : <MessageImageCollectionProvider>{tiles}</MessageImageCollectionProvider>
}

/** The source to load: as written with an install root, resolved without one. */
function effectiveSource(
  src: string,
  pluginRoot: string | undefined,
  resolveRelative: ((src: string) => string | null) | undefined
): string | null {
  if (pluginRoot || !isRelativeReadmeTarget(src)) return src
  return resolveRelative?.(src) ?? null
}

function kindBadge(item: PluginGalleryItem, mime: string | undefined): string {
  if (item.kind === "video") return "VIDEO"
  if (item.kind === "audio") return "AUDIO"
  const subtype = mime?.split("/")[1]?.split("+")[0]
  if (subtype) return subtype.toUpperCase()
  const extension = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(item.src)?.[1]
  return (extension ?? "image").toUpperCase()
}

function PluginMediaTile({
  item,
  pluginId,
  pluginRoot,
  resolveRelative,
}: {
  item: PluginGalleryItem
  pluginId?: string
  pluginRoot?: string
  resolveRelative?: (src: string) => string | null
}) {
  const t = useTranslations("plugins.media")
  const source = effectiveSource(item.src, pluginRoot, resolveRelative)
  const posterSource = item.poster
    ? effectiveSource(item.poster, pluginRoot, resolveRelative)
    : null
  const media = usePluginMedia(source, { pluginId, pluginRoot, remote: "deferred" })
  // A poster is decoration: a remote one is never fetched on its own.
  const poster = usePluginMedia(posterSource, { pluginId, pluginRoot, remote: "deferred" })
  const title = item.caption ?? item.alt ?? galleryItemLabel(item.src)

  return (
    <figure
      className="overflow-hidden rounded-lg border bg-card"
      data-testid="plugin-media-tile"
      data-kind={item.kind}
      data-status={source === null ? "error" : media.status}
    >
      <div className="relative aspect-video bg-muted/50">
        <div className="pointer-events-none absolute top-1.5 left-1.5 z-10 flex items-center gap-1">
          <span className="inline-flex items-center gap-1 rounded bg-foreground/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-background">
            {item.kind === "video" ? <PlayIcon className="size-2.5" aria-hidden="true" /> : null}
            {item.kind === "audio" ? <Volume2Icon className="size-2.5" aria-hidden="true" /> : null}
            {kindBadge(item, media.mime)}
          </span>
          {item.theme ? (
            <span
              className="inline-flex items-center rounded bg-foreground/80 px-1 py-0.5 text-background"
              role="img"
              aria-label={t(`theme.${item.theme}`)}
              title={t(`theme.${item.theme}`)}
            >
              {item.theme === "dark" ? (
                <MoonIcon className="size-2.5" aria-hidden="true" />
              ) : (
                <SunIcon className="size-2.5" aria-hidden="true" />
              )}
            </span>
          ) : null}
        </div>
        <TileBody
          item={item}
          source={source}
          media={media}
          posterUrl={poster.status === "ready" ? poster.url : undefined}
          title={title}
        />
      </div>
      <figcaption className="space-y-0.5 px-2.5 py-2">
        <span className="block truncate text-xs font-medium" title={title}>
          {title}
        </span>
        <span className="block truncate font-mono text-[10px] text-muted-foreground">
          {galleryItemLabel(item.src)}
        </span>
      </figcaption>
    </figure>
  )
}

function TileBody({
  item,
  source,
  media,
  posterUrl,
  title,
}: {
  item: PluginGalleryItem
  source: string | null
  media: ReturnType<typeof usePluginMedia>
  posterUrl?: string
  title: string
}) {
  if (source === null) return <MediaErrorNotice />
  if (media.status === "blocked") {
    return <RemoteMediaPlaceholder src={source} onLoad={media.load} />
  }
  if (media.status === "error") {
    return <MediaErrorNotice error={media.error} onRetry={media.load} />
  }
  if (media.status !== "ready" || !media.url) {
    return <Skeleton className="size-full rounded-none" data-testid="plugin-media-loading" />
  }
  if (item.kind === "video") {
    return <VideoBlock src={media.url} poster={posterUrl} title={title} className="my-0 h-full" />
  }
  if (item.kind === "audio") {
    return (
      <div className="flex h-full items-center px-2">
        <AudioBlock src={media.url} title={title} className="my-0 w-full" />
      </div>
    )
  }
  return <GalleryImage url={media.url} alt={item.alt ?? title} caption={item.caption} />
}

function GalleryImage({ url, alt, caption }: { url: string; alt: string; caption?: string }) {
  const t = useTranslations("plugins.media")
  const collection = useMessageImageCollection()
  useEffect(() => {
    if (!collection) return
    return collection.register({ id: url, src: url, alt, title: caption })
  }, [collection, url, alt, caption])

  return (
    <button
      type="button"
      className={cn(
        "group block size-full cursor-zoom-in overflow-hidden focus-visible:outline-2 focus-visible:outline-ring"
      )}
      onClick={(event) => collection?.open(url, event.currentTarget)}
      aria-label={t("open", { name: caption ?? alt })}
      data-testid="plugin-media-open"
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- plugin-supplied media from a blob: or https URL; next/image cannot serve either in a static export */}
      <img
        src={url}
        alt={alt}
        referrerPolicy="no-referrer"
        className="size-full object-cover transition-transform duration-200 motion-safe:group-hover:scale-[1.02]"
        loading="lazy"
      />
    </button>
  )
}
