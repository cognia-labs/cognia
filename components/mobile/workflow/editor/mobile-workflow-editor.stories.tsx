import type { Meta, StoryObj } from "@storybook/nextjs"

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { useWorkflowEditorStore } from "@/hooks/workflow/use-workflow-editor-store"
import { MobileWorkflowEditor } from "./mobile-workflow-editor"
import { editorWorkflow } from "@/lib/storybook/fixtures/mobile-workflow-editor"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import type { DataAdapter } from "@/lib/data-hooks/types"

// The full touch-first editor: top bar + React Flow canvas + node palette FAB
// + inspector drawer. It wraps itself in ReactFlowProvider and works on the
// editor store its route owns. The embedded
// inspector reads through the data-hooks adapter, so the story supplies an
// empty mock.
const mockAdapter: DataAdapter = {
  useCharacters: () => [],
  useCharacter: () => undefined,
  useSkillsByIds: () => [],
  usePresets: () => [],
  clearMessages: async () => {},
  updateSession: async () => {},
  recordPresetUsage: async () => {},
}

function Editor({ workflow }: { workflow: VisualWorkflow }) {
  return <MobileWorkflowEditor store={useWorkflowEditorStore({ workflow })} />
}

const meta = {
  title: "Mobile/Workflow/Editor/MobileWorkflowEditor",
  component: Editor,
  parameters: { layout: "fullscreen" },
  args: { workflow: editorWorkflow },
  decorators: [
    (Story) => (
      <DataAdapterProvider adapter={mockAdapter}>
        <div className="mx-auto h-[760px] w-[390px] overflow-hidden border">
          <Story />
        </div>
      </DataAdapterProvider>
    ),
  ],
} satisfies Meta<typeof Editor>

export default meta
type Story = StoryObj<typeof meta>

export const Populated: Story = {}
