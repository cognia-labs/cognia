"use client"

// Lightweight provider that lets nested skill panel components reach for
// shared callbacks (open detail / open editor / etc.) without prop-drilling.
// Most state actually lives in `useSkillsStore`; this is just a tidy way to
// pass things like "the resolved className for the panel root".

import { createContext, useContext, useMemo } from "react"

interface SkillPanelContextValue {
  className?: string
  /** When true, the panel is rendered inside a sheet/drawer (mobile). */
  embedded?: boolean
}

const EMPTY_SKILL_PANEL_CONTEXT: SkillPanelContextValue = {}

const SkillPanelContext = createContext<SkillPanelContextValue | null>(null)

export function SkillPanelProvider({
  children,
  className,
  embedded,
}: SkillPanelContextValue & { children: React.ReactNode }) {
  const value = useMemo(() => ({ className, embedded }), [className, embedded])
  return <SkillPanelContext.Provider value={value}>{children}</SkillPanelContext.Provider>
}

export function useSkillPanel(): SkillPanelContextValue {
  const ctx = useContext(SkillPanelContext)
  return ctx ?? EMPTY_SKILL_PANEL_CONTEXT
}
