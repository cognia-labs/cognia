"use client"

import { useId, useState } from "react"
import { SparklesIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { setSkillStatus } from "@/lib/db/skills"
import { MobileSkillSheet } from "@/components/mobile/skills/mobile-skill-sheet"
import type { Skill } from "@cognia/agent-config-types"
import { cn } from "@/lib/utils"

export interface SkillCardProps {
  skill: Skill
  /**
   * Optional override for the toggle handler. When omitted, the card calls
   * `setSkillStatus` directly. Kept for tests + the existing discover page
   * which threads its own onToggle.
   */
  onToggle?: (skill: Skill) => void
  className?: string
}

export function SkillCard({ skill, onToggle, className }: SkillCardProps) {
  const t = useTranslations("discover")
  const tSkills = useTranslations("mobile.skills")
  const nameId = useId()
  const [open, setOpen] = useState(false)
  const enabled = skill.status !== "disabled"

  return (
    <Item
      className={cn(
        "relative w-full flex-nowrap items-start gap-3 bg-card p-3 shadow-(--card-shadow) hover:bg-accent active:bg-muted/50",
        className
      )}
    >
      <ItemMedia
        variant="icon"
        className={cn(enabled ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground")}
      >
        <SparklesIcon className="size-5" />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="max-w-full">
          <MobileSkillSheet skill={skill} open={open} onOpenChange={setOpen}>
            <Button
              type="button"
              variant="ghost"
              aria-label={tSkills("openSheet", { name: skill.name })}
              className="h-auto min-w-0 shrink p-0 text-left whitespace-normal after:absolute after:inset-0 active:not-disabled:scale-none"
              data-testid={`skill-card-${skill.id}`}
              data-enabled={enabled ? "true" : "false"}
            >
              <span id={nameId} className="truncate">
                {skill.name}
              </span>
            </Button>
          </MobileSkillSheet>
          {skill.isBuiltIn ? (
            <Badge variant="outline" className="text-[10px]">
              {t("builtInBadge")}
            </Badge>
          ) : null}
        </ItemTitle>
        {skill.description ? (
          <ItemDescription className="line-clamp-2">{skill.description}</ItemDescription>
        ) : null}
      </ItemContent>
      <ItemActions className="relative" onPointerDown={(e) => e.stopPropagation()}>
        <Switch
          checked={enabled}
          onCheckedChange={(v) => {
            if (onToggle) onToggle(skill)
            else void setSkillStatus(skill.id, v ? "enabled" : "disabled")
          }}
          aria-label={tSkills("toggleEnabled")}
          aria-describedby={nameId}
        />
      </ItemActions>
    </Item>
  )
}
