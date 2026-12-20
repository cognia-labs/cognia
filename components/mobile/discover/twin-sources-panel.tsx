"use client"

/**
 * Mobile Twin Sources panel.
 *
 * Lists the selected Twin's sources (newest-first), plus a fab-style
 * "+" button that opens a sub-menu with three ingest paths:
 *
 *   - Paste text  → native `lib/capacitor/dialog.prompt`
 *   - Capture     → `lib/capacitor/camera.pickPhoto({ source: "camera" })`
 *   - File        → web `<input type="file">`
 *
 * Each path enqueues a `twin_source_create` outbound job. The desktop owns
 * registration, deduplication, OCR normalization, and ingest scheduling.
 *
 * Reads are live, not mirrored. `twinSources` is deliberately NOT a
 * companion-sync table: `twin_source_list` is remotely reachable, and
 * mirroring parsed source text would enlarge both the offline footprint and
 * the privacy surface of every paired device for a panel the user only opens
 * on purpose. Until this change the panel read a local Dexie table that
 * nothing ever filled, so it listed nothing on every phone.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CameraIcon,
  ClipboardPasteIcon,
  FileIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { LongPress } from "@/components/interactions/long-press"
import { RedactReviewSheet } from "@/components/mobile/discover/redact-review-sheet"
import { pickPhoto } from "@/lib/capacitor/camera"
import { dataUrlToBase64, readFileAsDataUrl } from "@/lib/capacitor/_shared"
import { prompt as nativePrompt } from "@/lib/capacitor/dialog"
import {
  captureOutboundQueueScope,
  enqueueInScope,
  enqueueOnceInScope,
  type OutboundQueueScope,
} from "@/lib/db/mobile-outbound-queue"
import { transport } from "@/lib/tauri"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { useCameraRecovery } from "@/hooks/use-camera-recovery"
import { hasNoLeakingPii } from "@cognia/redact"
import type { TwinSource } from "@cognia/plugin-contract/types/twin/index"
import { cn } from "@/lib/utils"

const STATUS_KEY: Record<TwinSource["status"], string> = {
  pending: "statusQueued",
  parsing: "statusParsing",
  parsed: "statusReady",
  failed: "statusFailed",
  deleted: "statusFailed",
}

type TwinSourceCommand = Parameters<typeof enqueueInScope>[1]

/**
 * Where one ingest path started: the account, Host and panel instance that
 * were showing when the user acted. Every path awaits something first (a
 * native prompt, the camera, a file read, the redact review), and an account
 * or Host switch during that await used to file the result into whichever
 * queue was active when it came back.
 */
interface TwinDestination {
  scope: OutboundQueueScope
  isCurrent(): boolean
}

function scopeIsActive(scope: OutboundQueueScope): boolean {
  try {
    scope.assertActive()
    return true
  } catch {
    return false
  }
}

type PhotoOutcome = "queued" | "stale" | "unreadable"

export interface TwinSourcesPanelProps {
  twinId: string
  className?: string
}

export function TwinSourcesPanel({ twinId, className }: TwinSourcesPanelProps) {
  const t = useTranslations("mobile.twinSources")
  const [menuOpen, setMenuOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Text awaiting PII review before it is enqueued, with where it was entered. */
  const [redactPending, setRedactPending] = useState<{
    text: string
    label: string
    destination: TwinDestination
  } | null>(null)
  // The mounted panel instance for this Twin. Cleared on unmount and replaced
  // when the Twin changes, so a result returning after either is dropped.
  const liveRef = useRef<{ twinId: string } | null>(null)
  useEffect(() => {
    const live = { twinId }
    liveRef.current = live
    return () => {
      if (liveRef.current === live) liveRef.current = null
    }
  }, [twinId])
  /** Source row whose edit action sheet is open (long-press). */
  const [editingSource, setEditingSource] = useState<TwinSource | null>(null)

  const [sources, setSources] = useState<TwinSource[]>([])
  const runtimeSnapshot = useRuntimeSnapshot()
  // `null` target means this shell IS the host, so the command runs in-process.
  const canListSources =
    runtimeSnapshot.target === null ||
    runtimeSnapshot.host?.operations.includes("twin_source_list") === true

  const reload = useCallback(async () => {
    if (!canListSources) return
    try {
      const result = (await transport.call("twin_source_list", { twinId })) as {
        sources?: TwinSource[]
      } | null
      setSources(Array.isArray(result?.sources) ? result.sources : [])
    } catch {
      // Host unreachable. Keep the last list rather than blanking the panel.
      // The shell's connection badge already carries the connectivity story.
    }
  }, [twinId, canListSources])

  useEffect(() => {
    // Deferred a tick for the same reason `PendingApprovalsCard` defers its
    // first fetch: react-hooks/set-state-in-effect cannot see that `reload`
    // only sets state after an await.
    const kickoff = setTimeout(() => void reload(), 0)
    return () => clearTimeout(kickoff)
  }, [reload])

  /** Pin an ingest path before its first await. Throws like `enqueue` without a route. */
  const captureDestination = (stillWanted: () => boolean = () => true): TwinDestination => {
    const scope = captureOutboundQueueScope()
    const live = liveRef.current
    return {
      scope,
      isCurrent: () =>
        live !== null && liveRef.current === live && stillWanted() && scopeIsActive(scope),
    }
  }

  /**
   * Queue `command` in the captured scope. `false` when the destination is gone
   * before or during the write: the result is dropped, never filed elsewhere.
   */
  const enqueueIn = async (
    destination: TwinDestination,
    command: TwinSourceCommand
  ): Promise<boolean> => {
    if (!destination.isCurrent()) return false
    try {
      await enqueueInScope(destination.scope, command)
    } catch (error) {
      if (!destination.isCurrent()) return false
      throw error
    }
    return destination.isCurrent()
  }

  /** Enqueue a markdown text ingest for the desktop to parse + embed. */
  const enqueueText = async (text: string, label: string, destination: TwinDestination) => {
    const queued = await enqueueIn(destination, {
      command: "twin_source_create",
      payload: { twinId, kind: "document", format: "markdown", text },
      label,
    })
    if (queued) toast.success(t("queuedToast"))
  }

  /**
   * Gate any text ingest path through the shared PII detector. Clean text is
   * enqueued immediately; text carrying detectable PII opens the redact-review
   * sheet so the user confirms what leaves the device. (The desktop ingest job
   * redacts again server-side — this is the on-device preview of that gate.)
   */
  const gateText = (text: string, label: string, destination: TwinDestination) => {
    if (!destination.isCurrent()) return
    if (hasNoLeakingPii(text)) {
      void enqueueText(text, label, destination)
    } else {
      setRedactPending({ text, label, destination })
    }
  }

  const onPaste = async () => {
    setMenuOpen(false)
    const destination = captureDestination()
    const r = await nativePrompt({
      title: t("pasteDialogTitle"),
      message: t("pasteDialogPrompt"),
      placeholder: "...",
    })
    if (!destination.isCurrent()) return
    if (r.kind !== "submitted" || r.value.trim() === "") {
      if (r.kind === "cancelled") toast.info(t("pasteCancelled"))
      return
    }
    gateText(r.value, t("pickPaste"), destination)
  }

  const onRetitle = async (src: TwinSource) => {
    setEditingSource(null)
    const destination = captureDestination()
    const r = await nativePrompt({
      title: t("retitleTitle"),
      message: t("retitlePrompt"),
      placeholder: src.title,
    })
    if (r.kind !== "submitted" || r.value.trim() === "") return
    // Was a bare `updateTwinSource` against local Dexie: on a paired phone
    // that wrote a title into a mirror the host never reads, so the rename
    // looked applied and then vanished on the next list. Same queued path as
    // every other write in this panel.
    const queued = await enqueueIn(destination, {
      command: "twin_source_update",
      payload: { id: src.id, patch: { title: r.value.trim() } },
      label: t("retitleDone"),
    })
    if (!queued) return
    toast.success(t("retitleDone"))
    await reload()
  }

  const onDelete = async (src: TwinSource) => {
    setEditingSource(null)
    const destination = captureDestination()
    const queued = await enqueueIn(destination, {
      command: "twin_source_delete",
      payload: { id: src.id },
      label: t("deleteQueueLabel", { title: src.title }),
    })
    if (!queued) return
    toast.success(t("deleteQueued"))
    await reload()
  }

  /**
   * Queue a captured image. A restored camera result passes its `receiptId`:
   * the receipt is acknowledged only after this resolves, so the row is keyed
   * on it and a redelivery after a kill between the two finds it queued.
   */
  const enqueuePhoto = async (
    photo: { base64?: string; uri?: string; format: string },
    destination: TwinDestination,
    receiptId?: string
  ): Promise<PhotoOutcome> => {
    let base64 = photo.base64
    if (!base64 && photo.uri) {
      try {
        const response = await fetch(photo.uri)
        if (!response.ok) throw new Error(`Photo read failed: ${response.status}`)
        base64 = dataUrlToBase64(await readFileAsDataUrl(await response.blob()))
      } catch {
        return destination.isCurrent() ? "unreadable" : "stale"
      }
    }
    if (!destination.isCurrent()) return "stale"
    if (!base64) return "unreadable"
    const command: TwinSourceCommand = {
      command: "twin_source_create",
      payload: {
        twinId,
        kind: "document",
        format: "image",
        base64,
        mime: `image/${photo.format}`,
      },
      label: t("pickCamera"),
    }
    if (receiptId) {
      const key = `camera-recovery:${receiptId}`
      try {
        await enqueueOnceInScope(destination.scope, { ...command, id: key, idempotencyKey: key })
      } catch (error) {
        if (!destination.isCurrent()) return "stale"
        throw error
      }
    } else if (!(await enqueueIn(destination, command))) {
      return "stale"
    }
    if (!destination.isCurrent()) return "stale"
    toast.success(t("queuedToast"))
    return "queued"
  }

  useCameraRecovery({ kind: "twin", id: twinId }, async (result, isCurrent, receiptId) => {
    if (!isCurrent() || result.kind !== "photo") return false
    let destination: TwinDestination
    try {
      destination = captureDestination(isCurrent)
    } catch {
      return false
    }
    try {
      const outcome = await enqueuePhoto(result.photo, destination, receiptId)
      if (outcome === "unreadable") {
        // The camera cache entry is gone; retrying on every mount would only
        // repeat this. Say so once and settle the receipt.
        toast.error(t("photoUnreadable"))
        return true
      }
      return outcome === "queued"
    } catch {
      if (destination.isCurrent()) toast.error(t("cameraError.unknown"))
      return false
    }
  })

  const onCamera = async () => {
    setMenuOpen(false)
    const destination = captureDestination()
    const r = await pickPhoto({
      source: "camera",
      resultType: "base64",
      recoveryTarget: { kind: "twin", id: twinId },
    })
    if (!destination.isCurrent()) return
    if (r.kind !== "captured") {
      if (r.kind === "cancelled") return
      const errorKeyMap: Record<string, string> = {
        permission_denied: "permissionDenied",
        unsupported: "unsupported",
        error: "unknown",
      }
      const errorKey = errorKeyMap[r.kind] ?? "unknown"
      toast.error(t(`cameraError.${errorKey}`))
      return
    }
    if ((await enqueuePhoto(r, destination)) === "unreadable") toast.error(t("photoUnreadable"))
  }

  const onFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setMenuOpen(false)
    const input = e.target
    const destination = captureDestination()
    const buf = await file.arrayBuffer()
    const bytes = new Uint8Array(buf)
    let binary = ""
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    const base64 = btoa(binary)
    const queued = await enqueueIn(destination, {
      command: "twin_source_create",
      payload: {
        twinId,
        kind: "document",
        format: file.name.split(".").pop() ?? "bin",
        filename: file.name,
        mime: file.type,
        base64,
      },
      label: t("pickFile"),
    })
    input.value = ""
    if (queued) toast.success(t("queuedToast"))
  }

  return (
    <div className={cn("flex flex-1 flex-col", className)} data-testid="twin-sources-panel">
      <div className="flex items-center justify-between gap-2 px-1 pb-3">
        <h2 className="text-sm font-medium uppercase text-muted-foreground">{t("title")}</h2>
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" data-testid="twin-sources-add">
              <PlusIcon className="size-3.5" aria-hidden="true" />
              <span className="ml-1">{t("addCta")}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            side="bottom"
            role="menu"
            data-testid="twin-sources-menu"
            className="grid w-[min(15rem,calc(100vw-2rem))] grid-cols-3 gap-2 p-3"
          >
            <Button
              type="button"
              variant="ghost"
              onClick={() => void onPaste()}
              className="touch-target h-auto flex-col items-center gap-1 p-2 text-xs font-normal"
              data-testid="twin-sources-paste"
            >
              <ClipboardPasteIcon />
              <span>{t("pickPaste")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => void onCamera()}
              className="touch-target h-auto flex-col items-center gap-1 p-2 text-xs font-normal"
              data-testid="twin-sources-camera"
            >
              <CameraIcon />
              <span>{t("pickCamera")}</span>
            </Button>
            <label
              className="touch-target flex flex-col items-center gap-1 rounded-md p-2 text-xs hover:bg-accent hover:text-accent-foreground active:bg-muted/60"
              data-testid="twin-sources-file"
            >
              <FileIcon className="size-4" />
              <span>{t("pickFile")}</span>
              <input
                ref={fileInputRef}
                type="file"
                className="sr-only"
                onChange={onFilePicked}
                data-testid="twin-sources-file-input"
              />
            </label>
          </PopoverContent>
        </Popover>
      </div>

      {sources.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <ItemGroup className="gap-2">
          {sources.map((src) => (
            <LongPress
              key={src.id}
              onLongPress={() => setEditingSource(src)}
              className="block"
            >
              <Item
                variant="outline"
                size="sm"
                className="bg-card"
                data-testid={`twin-source-${src.id}`}
              >
                <ItemContent>
                  <ItemTitle className="flex items-center gap-2 text-sm">
                    <span className="truncate">{src.title}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {t(STATUS_KEY[src.status])}
                    </Badge>
                  </ItemTitle>
                  <ItemDescription className="text-[11px]">
                    {src.format} · {(src.bytes / 1024).toFixed(1)} KB
                  </ItemDescription>
                </ItemContent>
              </Item>
            </LongPress>
          ))}
        </ItemGroup>
      )}

      {/* PII review before any text ingest leaves the device. */}
      {redactPending ? (
        <RedactReviewSheet
          open={redactPending !== null}
          onOpenChange={(open) => {
            if (!open) setRedactPending(null)
          }}
          text={redactPending.text}
          onConfirm={(chosen) => enqueueText(chosen, redactPending.label, redactPending.destination)}
        />
      ) : null}

      {/* Long-press source editor: retitle / delete. */}
      <Sheet
        open={editingSource !== null}
        onOpenChange={(open) => {
          if (!open) setEditingSource(null)
        }}
      >
        <SheetContent side="bottom" data-testid="twin-source-edit-sheet">
          <SheetHeader>
            <SheetTitle className="truncate">{editingSource?.title}</SheetTitle>
            <SheetDescription>{t("editSheetDescription")}</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-2 p-4">
            <Button
              variant="outline"
              onClick={() => editingSource && void onRetitle(editingSource)}
              data-testid="twin-source-retitle"
            >
              <PencilIcon className="size-4" />
              {t("retitleCta")}
            </Button>
            <Button
              variant="outline"
              onClick={() => editingSource && void onDelete(editingSource)}
              className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
              data-testid="twin-source-delete"
            >
              <Trash2Icon className="size-4" />
              {t("deleteCta")}
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
