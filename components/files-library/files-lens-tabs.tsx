"use client"

/**
 * The lenses above the Files list (ADR-0223): Suggested, Favorites, Mine,
 * AI-generated and Shared with me. A lens narrows whichever place the sidebar
 * picked; the Trash has no lenses, so it shows none.
 *
 * In a team files place (ADR-0262) the server applies the lens. There is no
 * suggestion ranking there, so Suggested reads "All", and Favorites is held
 * back in the first version: listed, inert, and labeled so
 * (`teamViewForLens`).
 */

import { useTranslations } from "next-intl"

import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { isFilesLens } from "@/lib/files-library/deep-link"
import { teamViewForLens } from "@/lib/files-library/team-section"
import { FILES_LENSES, isTrashSection } from "@/lib/files-library/types"
import { type FilesLens } from "@/types/files-library/places"
import { useFilesLibraryStore } from "@/stores/files-library"

export interface FilesLensOption {
  id: FilesLens
  label: string
  /** Why the lens is inert in this place (its badge), or undefined when it works. */
  heldBack?: string
}

/** The lens row of the place in view, as both layouts draw it. */
export function useFilesLensOptions(): FilesLensOption[] {
  const t = useTranslations("files")
  const team = useFilesLibraryStore((s) => s.section.kind === "team")
  return FILES_LENSES.map((id) => {
    if (!team) return { id, label: t(`lenses.${id}`) }
    const view = teamViewForLens(id)
    if (typeof view !== "string") {
      return { id, label: t(`lenses.${id}`), heldBack: t("lenses.teamHeldBack") }
    }
    return { id, label: id === "suggested" ? t("lenses.teamAll") : t(`lenses.${id}`) }
  })
}

export function FilesLensTabs() {
  const t = useTranslations("files")
  const lens = useFilesLibraryStore((s) => s.lens)
  const setLens = useFilesLibraryStore((s) => s.setLens)
  const inTrash = useFilesLibraryStore((s) => isTrashSection(s.section))
  const options = useFilesLensOptions()
  if (inTrash) return null

  return (
    <RadioGroup
      orientation="horizontal"
      aria-label={t("lenses.aria")}
      className="flex h-9 w-fit max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-(--control-fill) p-[3px]"
      value={lens}
      onValueChange={(value) => {
        if (isFilesLens(value)) setLens(value)
      }}
    >
      {options.map((option) => (
        <RadioGroupItem
          key={option.id}
          value={option.id}
          disabled={option.heldBack !== undefined}
          title={option.heldBack}
          data-testid={`files-lens-${option.id}`}
          data-held-back={option.heldBack ? "true" : undefined}
          className="inline-flex h-full w-auto flex-1 aspect-auto items-center justify-center rounded-md border-transparent bg-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-muted-foreground disabled:opacity-50 data-[state=checked]:bg-background data-[state=checked]:text-foreground data-[state=checked]:shadow-(--elevation-1) dark:data-[state=checked]:bg-foreground/10"
        >
          {option.label}
          {option.heldBack ? (
            <span className="ml-1 text-[10px] font-normal">{option.heldBack}</span>
          ) : null}
        </RadioGroupItem>
      ))}
    </RadioGroup>
  )
}
