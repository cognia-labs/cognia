import * as React from "react"
import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { ListField } from "./list-field"

function Demo({ initial }: { initial: string[] }) {
  const [value, setValue] = React.useState(initial)
  return (
    <div className="w-72 space-y-2">
      <ListField aria-label="Keywords" value={value} onChange={setValue} />
      <p className="font-mono text-xs text-muted-foreground">{JSON.stringify(value)}</p>
    </div>
  )
}

const meta = {
  title: "Workflow/ListField",
  component: ListField,
  parameters: { layout: "centered" },
  args: { value: [], onChange: fn() },
} satisfies Meta<typeof ListField>

export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {
  render: () => <Demo initial={[]} />,
}

export const Filled: Story = {
  render: () => <Demo initial={["deploy", "roll back"]} />,
}
