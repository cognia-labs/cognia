"use client"

/** Every submodule of the repository, each with its state and its own updates. */

import { useTranslations } from "next-intl"
import { FolderGitIcon } from "lucide-react"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { useGitRead } from "@/hooks/git/use-git-read"
import { gitSubmodules } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { ReadError } from "./read-error"
import { SubmoduleCard, type SubmoduleActions } from "./submodule-card"

interface SubmodulePanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  rootDir: string
  actions: SubmoduleActions
}

export function SubmodulePanel({ open, onOpenChange, rootDir, actions }: SubmodulePanelProps) {
  const t = useTranslations("sourceControl.submodules")
  // Every action reads the status again, and so does a commit inside.
  const revision = useGitStore((s) => s.status)
  const list = useGitRead(`${rootDir}\u0000submodules`, () => gitSubmodules(rootDir), {
    enabled: open,
    revision,
  })
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md" data-testid="submodule-panel">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        {list.error ? <ReadError message={list.error} onRetry={list.retry} /> : null}
        <ScrollArea className="min-h-0 flex-1">
          {list.data?.length === 0 ? (
            <Empty className="border-0 py-16">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGitIcon aria-hidden />
                </EmptyMedia>
                <EmptyDescription>{t("none")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="divide-y px-4">
              {(list.data ?? []).map((submodule) => (
                <li key={submodule.path} className="space-y-1 py-3">
                  <p className="text-[13px] font-medium break-all">{submodule.path}</p>
                  <SubmoduleCard
                    rootDir={rootDir}
                    submodule={submodule}
                    actions={actions}
                    onOpened={() => onOpenChange(false)}
                  />
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </SheetContent>
    </Sheet>
  )
}
