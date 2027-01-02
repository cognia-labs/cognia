import type { Meta, StoryObj } from "@storybook/nextjs"
import { useState } from "react"
import { fn } from "storybook/test"

import { TokenGroup, TOKEN_GROUPS } from "./token-group"
import { defaultThemeColors } from "@/lib/appearance"
import { auditThemeContrast } from "@/lib/appearance/contrast-audit"
import type { ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

// One cluster of colours in the palette editor. An unreadable pair shows on the
// group and on its rows; a colour set by hand can be put back.
const GROUP = TOKEN_GROUPS[0]
const LIGHT = defaultThemeColors("light")

function Harness({ initial }: { initial: Partial<ThemeColors> }) {
  const [changed, setChanged] = useState(initial)
  const [open, setOpen] = useState(true)
  const colors = { ...LIGHT, ...changed }
  return (
    <TokenGroup
      groupKey={GROUP.key}
      label="Surfaces and text"
      tokens={GROUP.tokens}
      open={open}
      onOpenChange={setOpen}
      changed={changed}
      colors={colors}
      audit={auditThemeContrast(colors)}
      tokenLabel={(key) => key}
      onChange={(key, next) => setChanged((prev) => ({ ...prev, [key]: next }))}
    />
  )
}

// The decorator stands in for the panel frame, which owns the container these
// controls size off.
const meta = {
  title: "Settings/Appearance/TokenGroup",
  component: TokenGroup,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="@container/appearance-pane max-w-2xl">
        <Story />
      </div>
    ),
  ],
  args: {
    groupKey: GROUP.key,
    label: "Surfaces and text",
    tokens: GROUP.tokens,
    open: true,
    onOpenChange: fn(),
    changed: {},
    colors: LIGHT,
    audit: auditThemeContrast(LIGHT),
    tokenLabel: (key) => key,
    onChange: fn(),
  },
} satisfies Meta<typeof TokenGroup>

export default meta
type Story = StoryObj<typeof meta>

export const Readable: Story = {
  render: () => <Harness initial={{}} />,
}

export const Unreadable: Story = {
  render: () => <Harness initial={{ background: "#fefefe", foreground: "#f5f5f5" }} />,
}
