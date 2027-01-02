"use client"

/**
 * Asks before a panel with unsaved edits is left.
 *
 * A panel says whether it has any through {@link useUnsavedEdits}; whoever is
 * about to take the user away from it goes through {@link useLeavePanel}.
 * Outside the guard (a panel on its own in a test or a story) leaving is free.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

interface UnsavedEdits {
  setDirty: (panel: string, dirty: boolean) => void
  leave: (go: () => void) => void
}

const UnsavedEditsContext = createContext<UnsavedEdits>({
  setDirty: () => {},
  leave: (go) => go(),
})

export function UnsavedEditsGuard({ children }: { children: ReactNode }) {
  const t = useTranslations("settings.appearance.unsaved")
  const dirtyPanels = useRef(new Set<string>())
  const [pending, setPending] = useState<{ go: () => void } | null>(null)

  const setDirty = useCallback((panel: string, dirty: boolean) => {
    if (dirty) dirtyPanels.current.add(panel)
    else dirtyPanels.current.delete(panel)
  }, [])
  const leave = useCallback((go: () => void) => {
    if (dirtyPanels.current.size > 0) setPending({ go })
    else go()
  }, [])
  const value = useMemo(() => ({ setDirty, leave }), [setDirty, leave])

  return (
    <UnsavedEditsContext.Provider value={value}>
      {children}
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("body")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                dirtyPanels.current.clear()
                pending?.go()
                setPending(null)
              }}
            >
              {t("discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </UnsavedEditsContext.Provider>
  )
}

/** Say whether this panel holds edits that leaving it would lose. */
export function useUnsavedEdits(panel: string, dirty: boolean): void {
  const { setDirty } = useContext(UnsavedEditsContext)
  useEffect(() => {
    setDirty(panel, dirty)
    return () => setDirty(panel, false)
  }, [setDirty, panel, dirty])
}

/** Run `go` now, or once the user agrees to lose their unsaved edits. */
export function useLeavePanel(): (go: () => void) => void {
  return useContext(UnsavedEditsContext).leave
}
