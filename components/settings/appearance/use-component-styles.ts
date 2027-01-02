"use client"

/**
 * The component styles as the Components page edits them: what is stored, a
 * change being dragged, a way back from every change, and a look at the
 * components as they come.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { previewComponentStyles } from "@/lib/appearance/component-style-applier"
import { normalizeComponentStyles } from "@/lib/appearance/component-styles"
import { useSettingsStore } from "@/stores/settings"
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"

const UNCHANGED: ComponentStyles = {}
const MAX_STEPS = 50
/** Arrow keys on a slider store a value per press; a quick run of them is one change. */
const SAME_CHANGE_MS = 900

interface Step {
  before: ComponentStyles
  /** What was changed, to tell a run of the same change from a new one. */
  change: string
  at: number
}

const same = (a: ComponentStyles, b: ComponentStyles) =>
  JSON.stringify(normalizeComponentStyles(a)) === JSON.stringify(normalizeComponentStyles(b))

export interface ComponentStylesEditor {
  /** The choices on the page. */
  styles: ComponentStyles
  /** What the app shows right now: nothing changed while comparing. */
  shown: ComponentStyles
  /** Show a change without storing it, while a slider is dragged. */
  drag: (next: ComponentStyles) => void
  /** Store a change. `change` names it, so that undo takes a run of it back at once. */
  apply: (next: ComponentStyles, change: string) => void
  undo: () => void
  canUndo: boolean
  /** Whether the components are shown as they come. Any change ends it. */
  original: boolean
  setOriginal: (on: boolean) => void
}

export function useComponentStyles(): ComponentStylesEditor {
  const stored = useSettingsStore((s) => s.settings?.componentStyles)
  const save = useSettingsStore((s) => s.save)
  const persisted = useMemo(() => normalizeComponentStyles(stored), [stored])
  const [dragged, setDragged] = useState<ComponentStyles | null>(null)
  // On its way to the store. Shown until it lands, so nothing jumps back.
  const [sent, setSent] = useState<ComponentStyles | null>(null)
  // A ref, so that an undo offered in a notice takes back the change it is about.
  const steps = useRef<Step[]>([])
  const [canUndo, setCanUndo] = useState(false)
  const [original, setOriginal] = useState(false)

  const committed = sent ?? persisted
  const styles = dragged ?? committed
  const preview = original ? UNCHANGED : (dragged ?? sent)
  useEffect(() => previewComponentStyles(preview), [preview])
  useEffect(() => () => previewComponentStyles(null), [])

  const write = (next: ComponentStyles) => {
    setDragged(null)
    setOriginal(false)
    setSent(next)
    void save({ componentStyles: next }).finally(() =>
      setSent((current) => (current === next ? null : current))
    )
  }

  return {
    styles,
    shown: original ? UNCHANGED : styles,
    drag: (next) => {
      setOriginal(false)
      setDragged(next)
    },
    apply: (next, change) => {
      if (same(next, committed)) {
        setDragged(null)
        setOriginal(false)
        return
      }
      const at = Date.now()
      const last = steps.current.at(-1)
      if (last?.change === change && at - last.at < SAME_CHANGE_MS) last.at = at
      else steps.current = [...steps.current, { before: committed, change, at }].slice(-MAX_STEPS)
      setCanUndo(true)
      write(next)
    },
    undo: () => {
      const last = steps.current.pop()
      if (!last) return
      setCanUndo(steps.current.length > 0)
      write(last.before)
    },
    canUndo,
    original,
    setOriginal,
  }
}
