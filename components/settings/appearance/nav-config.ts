// Nav shape for the Appearance section. Split out of `appearance-section.tsx`
// so `AppearanceNav` can type against it without importing the section back.

import {
  AccessibilityIcon,
  BlocksIcon,
  ImageIcon,
  MousePointer2Icon,
  PackageIcon,
  PaletteIcon,
  PuzzleIcon,
  ShapesIcon,
  TypeIcon,
  UserRoundIcon,
  WrenchIcon,
} from "lucide-react"
import type { ComponentType } from "react"

export type AppearancePanelId =
  | "palette"
  | "style"
  | "wallpaper"
  | "typography"
  | "components"
  | "cursor"
  | "personalization"
  | "packs"
  | "a11y"
  | "advanced"
  | "plugins"

export interface AppearanceNavItem {
  id: AppearancePanelId
  icon: ComponentType<{ className?: string }>
}

/** What people come here to change, then a rule, then what few need. */
export const APPEARANCE_NAV: ReadonlyArray<readonly AppearanceNavItem[]> = [
  [
    { id: "palette", icon: PaletteIcon },
    { id: "style", icon: ShapesIcon },
    { id: "wallpaper", icon: ImageIcon },
    { id: "typography", icon: TypeIcon },
    { id: "components", icon: BlocksIcon },
    { id: "cursor", icon: MousePointer2Icon },
    { id: "personalization", icon: UserRoundIcon },
  ],
  [
    { id: "packs", icon: PackageIcon },
    { id: "a11y", icon: AccessibilityIcon },
    { id: "advanced", icon: WrenchIcon },
    { id: "plugins", icon: PuzzleIcon },
  ],
]

const PANEL_IDS = new Set<string>(APPEARANCE_NAV.flatMap((group) => group.map((item) => item.id)))

/**
 * `?appearanceTab=` values from before panels were merged, so links people
 * saved keep working. The URL is left as it is.
 */
const MERGED_PANELS: Record<string, AppearancePanelId> = {
  theme: "palette",
  auto: "palette",
  custom: "palette",
  import: "palette",
  library: "packs",
  themePack: "packs",
  layout: "typography",
}

export const DEFAULT_APPEARANCE_PANEL: AppearancePanelId = "palette"

/**
 * The panel a raw `?appearanceTab=` value opens. `plugins` only while something
 * contributes to the slot, so a stale link to it lands on the default rather
 * than an empty panel.
 */
export function resolveAppearancePanel(
  raw: string | null,
  pluginsAvailable: boolean
): AppearancePanelId {
  const mapped = (raw && MERGED_PANELS[raw]) ?? raw
  if (!mapped || !PANEL_IDS.has(mapped)) return DEFAULT_APPEARANCE_PANEL
  if (mapped === "plugins" && !pluginsAvailable) return DEFAULT_APPEARANCE_PANEL
  return mapped as AppearancePanelId
}
