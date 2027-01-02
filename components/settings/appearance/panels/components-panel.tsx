"use client"

/**
 * Settings → Appearance → Components: every component as a picture, and the
 * options of the picked ones beside it. A change is live in the whole app at
 * once. Where the two do not fit side by side, picking opens the options in the
 * gallery's place.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { EyeIcon, EyeOffIcon, RotateCcwIcon, Undo2Icon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { resolveWallpaperStageCss } from "@/lib/appearance/component-style-css"
import { COMPONENT_STYLE_REGISTRY } from "@/lib/appearance/component-style-registry"
import { settingsHref } from "@/lib/settings/deep-link"
import { cn } from "@/lib/utils"
import type {
  ComponentStyleKey,
  ComponentStyles,
} from "@cognia/plugin-contract/types/appearance/index"
import { ComponentGallery } from "../components/component-gallery"
import { ComponentInspector } from "../components/component-inspector"
import type { StageGround } from "../components/component-stage"
import { PanelFrame } from "../components/panel-frame"
import { useComponentStyles } from "../use-component-styles"

const NOTICE = "component-styles"

export interface ComponentsPanelProps {
  title: string
  /** Open another panel of the section. */
  onOpenPanel: (id: "style" | "wallpaper") => void
}

export function ComponentsPanel({ title, onOpenPanel }: ComponentsPanelProps) {
  const t = useTranslations("settings.appearance.componentCustomize")
  const router = useRouter()
  const editor = useComponentStyles()
  const { styles, shown, original } = editor
  const [picked, setPicked] = useState<ComponentStyleKey[]>(["button"])
  const [ground, setGround] = useState<StageGround>("page")
  const [open, setOpen] = useState(false)
  const galleryRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)

  const selected = useMemo(
    () => COMPONENT_STYLE_REGISTRY.filter(({ key }) => picked.includes(key)),
    [picked]
  )
  const stageCss = useMemo(
    () => (ground === "wallpaper" ? resolveWallpaperStageCss(shown) : ""),
    [ground, shown]
  )
  const anyChanged = Object.keys(styles).length > 0

  const apply = (next: ComponentStyles, change: string, done?: string) => {
    // An earlier notice's undo would take back this change instead of its own.
    toast.dismiss(NOTICE)
    editor.apply(next, change)
    if (done) toast(done, { id: NOTICE, action: { label: t("undo"), onClick: editor.undo } })
  }

  // Only where the options took the gallery's place; side by side neither of
  // these is hidden and focus stays on the picture.
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current === open) return
    wasOpen.current = open
    const target = open
      ? backRef.current
      : galleryRef.current?.querySelector<HTMLElement>(`[data-component-tile="${picked[0]}"]`)
    if (target && getComputedStyle(target).display !== "none") target.focus()
  }, [open, picked])

  const action = (label: string) => <span className="max-sm:sr-only">{label}</span>

  return (
    <PanelFrame
      title={title}
      columns
      actions={
        <>
          <Button size="sm" variant="secondary" disabled={!editor.canUndo} onClick={editor.undo}>
            <Undo2Icon />
            {action(t("undo"))}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={original}
            disabled={!anyChanged}
            onClick={() => editor.setOriginal(!original)}
          >
            {original ? <EyeOffIcon /> : <EyeIcon />}
            {action(t(original ? "showingOriginal" : "showOriginal"))}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!anyChanged}
            onClick={() => apply({}, "reset:all", t("resetAllDone"))}
          >
            <RotateCcwIcon />
            {action(t("resetAll"))}
          </Button>
        </>
      }
    >
      {stageCss ? <style>{stageCss}</style> : null}
      <div className="h-full @2xl/appearance-pane:grid @2xl/appearance-pane:grid-cols-[minmax(0,1fr)_320px] @2xl/appearance-pane:gap-5 @4xl/appearance-pane:grid-cols-[minmax(0,1fr)_340px] @4xl/appearance-pane:gap-7 @6xl/appearance-pane:grid-cols-[minmax(0,1fr)_380px]">
        <div
          ref={galleryRef}
          // Padding for the selection rings, which a scroll box clips.
          className={cn(
            "-mx-2.5 h-full min-w-0 overflow-y-auto px-2.5 pt-1.5 pb-10 @2xl/appearance-pane:mr-0",
            open && "hidden @2xl/appearance-pane:block"
          )}
        >
          <ComponentGallery
            styles={styles}
            ground={ground}
            selected={picked}
            onSelect={(keys) => {
              setPicked(keys)
              setOpen(true)
            }}
            onOpenStyle={() => onOpenPanel("style")}
            onOpenConversation={() => router.push(settingsHref("conversation"))}
          />
        </div>
        <div
          key={picked.join()}
          className={cn(
            "-mx-1 h-full min-w-0 overflow-y-auto px-1 pt-1.5 pb-10",
            !open && "hidden @2xl/appearance-pane:block"
          )}
        >
          <ComponentInspector
            styles={styles}
            shown={shown}
            selected={selected}
            ground={ground}
            onGroundChange={setGround}
            onDrag={editor.drag}
            onApply={apply}
            onOpenWallpaper={() => onOpenPanel("wallpaper")}
            onBack={() => setOpen(false)}
            backRef={backRef}
          />
        </div>
      </div>
    </PanelFrame>
  )
}
