import type { Meta, StoryObj } from "@storybook/nextjs"

import { CommitBox } from "./commit-box"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useGitStore } from "@/stores/git/git-store"
import { makeDirtyStatus, makeGitActions } from "@/lib/storybook/fixtures/source-control"

const ROOT = "/repo"

// CommitBox reads the per-repo draft and the commit being amended from the git
// store. It can commit with a message and staged files, or while amending.
const meta = {
  title: "SourceControl/CommitBox",
  component: CommitBox,
  args: {
    rootDir: ROOT,
    status: makeDirtyStatus({ merge: [], isMerging: false }),
    committing: false,
    actions: makeGitActions(),
  },
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="w-80 rounded-md border">
        <Story />
      </div>
    ),
  ],
  beforeEach: () => {
    resetStore(useGitStore)
  },
} satisfies Meta<typeof CommitBox>

export default meta
type Story = StoryObj<typeof meta>

const NOTHING_STAGED = makeDirtyStatus({ staged: [], merge: [], isMerging: false })

export const EmptyNoStaged: Story = {
  args: { status: NOTHING_STAGED },
}

export const WithMessage: Story = {
  beforeEach: () => {
    resetStore(useGitStore)
    seedStore(useGitStore, {
      commitDraft: { [ROOT]: "feat(source-control): add stash panel" },
    })
  },
}

export const Committing: Story = {
  args: { committing: true },
  beforeEach: () => {
    resetStore(useGitStore)
    seedStore(useGitStore, { commitDraft: { [ROOT]: "chore: bump deps" } })
  },
}

export const AmendMode: Story = {
  args: { status: { ...NOTHING_STAGED, headOid: "1f2e3d4c" } },
  beforeEach: () => {
    resetStore(useGitStore)
    seedStore(useGitStore, {
      amendTarget: {
        rootDir: ROOT,
        branch: NOTHING_STAGED.branch,
        head: "1f2e3d4c",
      },
    })
  },
}
