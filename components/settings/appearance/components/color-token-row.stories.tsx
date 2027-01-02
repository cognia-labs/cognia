import type { Meta, StoryObj } from "@storybook/nextjs"
import { useState } from "react"
import { fn } from "storybook/test"

import { ColorTokenRow } from "./color-token-row"

// Swatch, name and value of one colour. The row holds no state, so the stories
// do: a value that is not a colour turns red and the swatch goes grey.
function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial)
  return (
    <div className="max-w-md">
      <ColorTokenRow tokenKey="primary" label="Primary" value={value} onChange={setValue} />
    </div>
  )
}

// The decorator stands in for the panel frame, which owns the container these
// controls size off.
const meta = {
  title: "Settings/Appearance/ColorTokenRow",
  component: ColorTokenRow,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="@container/appearance-pane">
        <Story />
      </div>
    ),
  ],
  args: { tokenKey: "primary", label: "Primary", value: "#7c4dff", onChange: fn() },
} satisfies Meta<typeof ColorTokenRow>

export default meta
type Story = StoryObj<typeof meta>

export const Valid: Story = {
  render: () => <Harness initial="#7c4dff" />,
}

export const Invalid: Story = {
  render: () => <Harness initial="not-a-color" />,
}

// One half of a text and background pair that is hard to read.
export const Flagged: Story = {
  args: { value: "#9ca3af", flagged: true },
}
