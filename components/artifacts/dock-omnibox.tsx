"use client"

/**
 * The dock start page's address bar: an address opens a page, a path serves the
 * local file, and any other text goes to the ⌘K palette with the words already
 * typed. The palette already searches files, artifacts and panels in this
 * workspace's scope; a results list here would be a second search UI.
 *
 * The button names what Enter will do, because the three read alike while
 * typing: "react" searches, "react.dev" opens.
 */

import { useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { CornerDownLeftIcon, SearchIcon } from "lucide-react"
import { toast } from "sonner"

import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { localPathFromAddress, serveLocalFile } from "@/lib/browser/local-content-client"
import { isLocalHostname, normalizePreviewUrl } from "@/lib/browser/protocol"
import { requestCommandPalette } from "@/lib/shell/command-palette-request"

export type OmniboxTarget =
  { kind: "url"; url: string } | { kind: "path"; path: string } | { kind: "search"; query: string }

/**
 * What the omnibox should do with `input`, or `null` for nothing to do.
 *
 * An address needs to look like one — a scheme, a dotted host, `localhost`, an
 * IP or a port — because `normalizePreviewUrl` accepts any single word as a
 * host: "react" would otherwise open `https://react/` instead of searching.
 */
export function resolveOmniboxTarget(input: string): OmniboxTarget | null {
  const text = input.trim()
  if (!text) return null
  const path = localPathFromAddress(text)
  if (path) return { kind: "path", path }
  if (!/\s/.test(text)) {
    const hasScheme = /^https?:\/\//i.test(text)
    const url = normalizePreviewUrl(text)
    if (url) {
      const { hostname, port } = new URL(url)
      if (hasScheme || hostname.includes(".") || port || isLocalHostname(hostname)) {
        return { kind: "url", url }
      }
    }
  }
  return { kind: "search", query: text }
}

const ACTION_KEY = { url: "openPage", path: "openFile", search: "search" } as const

export interface DockOmniboxProps {
  /** Local files can only be served by the desktop host. */
  desktop: boolean
  onOpenPage: (url: string) => void
}

export function DockOmnibox({ desktop, onOpenPage }: DockOmniboxProps) {
  const t = useTranslations("contextWorkbench.newTab")
  const [query, setQuery] = useState("")
  const target = resolveOmniboxTarget(query)

  const openPath = async (path: string) => {
    try {
      if (!desktop) throw new Error("local files need the desktop host")
      onOpenPage((await serveLocalFile(path)).url)
    } catch {
      toast.error(t("openFailed", { path }))
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!target) return
    if (target.kind === "url") onOpenPage(target.url)
    else if (target.kind === "path") void openPath(target.path)
    else requestCommandPalette({ query: target.query })
  }

  return (
    <form onSubmit={submit} role="search">
      <InputGroup className="h-11 rounded-panel">
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={t("omniboxLabel")}
          placeholder={t("omniboxPlaceholder")}
          className="text-ellipsis"
          autoFocus
          data-testid="dock-new-tab-omnibox"
        />
        {target ? (
          <InputGroupAddon align="inline-end">
            <InputGroupButton type="submit" size="sm" data-testid="dock-new-tab-go">
              {t(ACTION_KEY[target.kind])}
              <CornerDownLeftIcon aria-hidden />
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
    </form>
  )
}
