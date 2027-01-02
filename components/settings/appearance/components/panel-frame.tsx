"use client"

/**
 * One panel of the Appearance section: its name, its actions, and the part that
 * scrolls. `@container/appearance-pane` is the box everything inside sizes off,
 * because a panel is as wide as the window minus the app rail, the settings
 * sidebar and this section's nav.
 */
import { createContext, useContext, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { ArrowLeftIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useSettingsPaneDensity } from "@/components/settings/common/settings-master-detail"
import { cn } from "@/lib/utils"

export interface PanelFrameHost {
  /** The phone page scrolls as a whole, so a panel there does not scroll inside itself. */
  flow: boolean
  /** Beside the drawer button, where a narrow pane puts the actions. */
  narrowActions: HTMLElement | null
}

const PanelFrameContext = createContext<PanelFrameHost>({ flow: false, narrowActions: null })
export const PanelFrameProvider = PanelFrameContext.Provider

export interface PanelFrameProps {
  title: string
  actions?: ReactNode
  /** Makes this a sub-page with a way back. */
  back?: { label: string; onSelect: () => void }
  /** The children are columns that each scroll on their own. */
  columns?: boolean
  children: ReactNode
}

export function PanelFrame({ title, actions, back, columns = false, children }: PanelFrameProps) {
  const { flow, narrowActions } = useContext(PanelFrameContext)
  // The drawer row already names the panel and has room for its actions.
  const narrow = useSettingsPaneDensity() === "sheet"
  const inDrawerRow = narrow && !back
  return (
    <div className={cn("flex min-w-0 flex-col", !flow && "h-full min-h-0")}>
      {inDrawerRow ? (
        <>
          <h2 className="sr-only">{title}</h2>
          {actions && narrowActions ? createPortal(actions, narrowActions) : null}
        </>
      ) : (
        <div className="flex min-h-11 shrink-0 items-center gap-2 pb-3">
          {back ? (
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-1.5"
              aria-label={back.label}
              onClick={back.onSelect}
            >
              <ArrowLeftIcon />
            </Button>
          ) : null}
          <h2
            className="min-w-0 flex-1 truncate text-[17px] leading-snug font-semibold"
            data-testid="appearance-panel-title"
          >
            {title}
          </h2>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
      )}
      <div
        className={cn(
          "@container/appearance-pane min-w-0",
          // Padding for what reaches past the edge (selection rings, the
          // first filter pill), which a scroll box clips.
          !flow && "min-h-0 flex-1",
          !flow && !columns && "-mx-2.5 overflow-y-auto px-2.5 pt-1.5 pb-10"
        )}
        data-testid="appearance-panel-body"
      >
        {children}
      </div>
    </div>
  )
}
