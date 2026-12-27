import { createRef, useState } from "react"
import { MoreHorizontalIcon, PuzzleIcon, WandSparklesIcon } from "lucide-react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"

import { SELECTION_SHADOW_PAD } from "@/lib/tauri/selection-toolbar"
import {
  MORE_ACTION_ID,
  resolveAvailableActions,
  TARGET_LOCALES,
  type SelectionActionDescriptor,
} from "./selection-toolbar-actions"
import {
  SelectionToolbarCapsule,
  type SelectionToolbarCapsuleProps,
  type SelectionToolbarMenu,
} from "./selection-toolbar-capsule"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"
import type { SelectionToolbarPhase } from "./use-selection-toolbar-requests"

/**
 * In the product the capsule is alone in a transparent window measured to fit
 * it. The padding is part of that: without it the window cuts the shadow off.
 */
function OverlayWindow({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex w-max justify-center" style={{ padding: SELECTION_SHADOW_PAD }}>
      {children}
    </div>
  )
}

const makeGeometry = (placement: "above" | "below" = "above"): SelectionToolbarGeometryHandles => ({
  shellRef: createRef<HTMLDivElement>(),
  capsuleRef: createRef<HTMLDivElement>(),
  panelRef: createRef<HTMLElement>(),
  ghostRef: createRef<HTMLDivElement>(),
  placement,
  shown: true,
  remeasure: () => {},
})

const actionsFor = (types: Parameters<typeof resolveAvailableActions>[0]["types"]) =>
  resolveAvailableActions({ types, candidate: {}, contextualEnabled: true }).map((action) =>
    action.hasLocalePicker
      ? {
          ...action,
          children: TARGET_LOCALES.map((locale) => ({
            id: `translate:${locale}`,
            title: locale,
            selected: locale === "zh-CN",
          })),
        }
      : action
  )

const REWRITE: SelectionActionDescriptor = {
  id: "cognia:rewrite",
  icon: WandSparklesIcon,
  label: "Rewrite",
  destination: "utilityModel",
  mode: "run",
  priority: 50,
  children: [
    { id: "cognia:rewrite:improve", title: "Improve" },
    { id: "cognia:rewrite:concise", title: "Concise" },
    { id: "cognia:rewrite:detailed", title: "Detailed" },
  ],
}
const PLUGIN: SelectionActionDescriptor = {
  id: "acme.tools:summarize",
  icon: PuzzleIcon,
  label: "Summarize",
  destination: "pluginResult",
  mode: "run",
  priority: 50,
  attribution: "Acme Tools",
  accelerator: "alt+shift+s",
}
const MORE: SelectionActionDescriptor = {
  id: MORE_ACTION_ID,
  icon: MoreHorizontalIcon,
  label: "More",
  destination: "draft",
  mode: "local",
  priority: 0,
  isMore: true,
}
const waiting = (over: object = {}): SelectionToolbarPhase => ({
  kind: "pending",
  action: "remember",
  waiting: true,
  committed: false,
  slow: false,
  ...over,
})

const meta = {
  title: "SelectionToolbar/Capsule",
  component: SelectionToolbarCapsule,
  parameters: { layout: "centered" },
  decorators: [
    (Story) => (
      <OverlayWindow>
        <Story />
      </OverlayWindow>
    ),
  ],
  args: {
    geometry: makeGeometry(),
    source: { origin: "accessibility", text: "the selected text", truncated: false },
    actions: [...actionsFor([]).slice(0, 5), MORE],
    overflowActions: [...actionsFor([]).slice(5), REWRITE, PLUGIN],
    describe: (action) => action.destination,
    phase: { kind: "idle" },
    menu: null,
    onMenuChange: () => {},
    hovered: null,
    onHoverChange: () => {},
    onAction: () => {},
    onCancel: () => {},
    onRetry: () => {},
    onOpenMemory: () => {},
    onStopSpeech: () => {},
    chords: {
      "selection.copy": "alt+shift+1",
      "selection.explain": "alt+shift+2",
      "selection.translate": "alt+shift+3",
      "selection.ask": "alt+shift+4",
      "selection.remember": "alt+shift+5",
      "selection.speak": "alt+shift+6",
    },
    isMac: true,
    targetLocale: "zh-CN",
    reduceMotion: false,
  },
} satisfies Meta<typeof SelectionToolbarCapsule>

export default meta
type Story = StoryObj<typeof meta>

/** At rest: icons only. This is what covers the user's text. */
export const Idle: Story = {}

/** The action under the pointer is spelled out. Translate is the widest one. */
export const HoveredTranslate: Story = { args: { hovered: "translate" } }

/** Chords are words rather than symbols away from macOS. */
export const HoveredOnWindows: Story = { args: { hovered: "copy", isMac: false } }

/** Not something the user can see highlighted, so it says what it read. */
export const FromScreenRecognition: Story = {
  args: {
    source: { origin: "ocr", text: "Invoice 2026-114, due 31 January", truncated: false },
  },
}

export const Truncated: Story = {
  args: { source: { origin: "accessibility", text: "the selected text", truncated: true } },
}

/** A link was selected: what this selection adds is set apart. */
export const ContextualAction: Story = {
  args: { actions: [...actionsFor(["url"]).slice(-1), ...actionsFor([]).slice(0, 4), MORE] },
}

export const MoreMenu: Story = { args: { menu: { parentId: MORE_ACTION_ID, nested: false } } }

/** One page deeper, with the way back at the top. */
export const RewriteInMore: Story = { args: { menu: { parentId: REWRITE.id, nested: true } } }

export const Languages: Story = { args: { menu: { parentId: "translate", nested: false } } }

/** Near the top of the screen the window hangs below the selection instead. */
export const LanguagesBelow: Story = {
  args: { ...Languages.args, geometry: makeGeometry("below") },
}

export const Copied: Story = { args: { phase: { kind: "ok", action: "copy" } } }

export const Waiting: Story = { args: { phase: waiting() } }

/** Too late to cancel, and taking a while. */
export const SlowToFinish: Story = { args: { phase: waiting({ committed: true, slow: true }) } }

export const Remembered: Story = {
  args: {
    phase: { kind: "status", action: "remember", message: "Saved to memory", memory: true },
  },
}

export const Failed: Story = {
  args: {
    phase: { kind: "error", action: "remember", reason: "Cognia did not answer", retry: true },
  },
}

/** Trying again would not help, so it is not offered. */
export const Refused: Story = {
  args: {
    phase: {
      kind: "error",
      action: "remember",
      reason: "Contains sensitive data, not saved to memory",
      retry: false,
    },
  },
}

export const Speaking: Story = { args: { phase: { kind: "speaking", progress: 0.42 } } }

/** Some voices do not say how long they will take. */
export const SpeakingWithoutProgress: Story = { args: { phase: { kind: "speaking" } } }

/** The system asks for less motion: everything is a straight cut. */
export const ReducedMotion: Story = { args: { hovered: "explain", reduceMotion: true } }

function LiveCapsule(args: SelectionToolbarCapsuleProps) {
  const [hovered, setHovered] = useState<string | null>(null)
  const [menu, setMenu] = useState<SelectionToolbarMenu | null>(null)
  const [phase, setPhase] = useState<SelectionToolbarPhase>({ kind: "idle" })
  const idle = () => setPhase({ kind: "idle" })
  return (
    <SelectionToolbarCapsule
      {...args}
      phase={phase}
      hovered={hovered}
      onHoverChange={setHovered}
      menu={menu}
      onMenuChange={setMenu}
      onAction={(action) => {
        setMenu(null)
        setPhase(action === "speak" ? { kind: "speaking", progress: 0.35 } : waiting({ action }))
      }}
      onCancel={idle}
      onRetry={idle}
      onStopSpeech={idle}
    />
  )
}

/** The one to open first: hover, open the menus, run something and cancel it. */
export const Interactive: Story = { render: (args) => <LiveCapsule {...args} /> }

/** Over real text, on both sides: close enough to belong to it, without covering it. */
export const InSitu: Story = {
  decorators: [(Story) => <Story />],
  render: (args) => {
    const paragraph = (
      <p className="max-w-md text-sm leading-7 text-foreground/80">
        The coordinator is native: it observes passive input,{" "}
        <mark className="rounded-sm bg-primary/20 px-0.5 text-foreground">
          reads the selection on the automation worker
        </mark>
        , and owns the overlay window even while the main window is hidden in the tray.
      </p>
    )
    return (
      <div className="flex flex-col items-center gap-12 rounded-panel border bg-muted/30 p-8">
        <div className="flex flex-col items-center">
          <OverlayWindow>
            <LiveCapsule {...args} />
          </OverlayWindow>
          {paragraph}
        </div>
        <div className="flex flex-col items-center">
          {paragraph}
          <OverlayWindow>
            <LiveCapsule {...args} geometry={makeGeometry("below")} />
          </OverlayWindow>
        </div>
      </div>
    )
  },
}
