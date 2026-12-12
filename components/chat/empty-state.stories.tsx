import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useTranslations } from "next-intl"
import { fn } from "storybook/test"

import { EmptyChatState } from "./empty-state"

const meta = {
  title: "Chat/EmptyChatState",
  component: EmptyChatState,
  args: {
    onCreate: fn(),
    onUseSample: fn(),
    aiSamples: [
      "Summarize the key risks in this codebase.",
      "Write a unit test for the selected function.",
      "Explain this stack trace and suggest a fix.",
    ],
  },
} satisfies Meta<typeof EmptyChatState>

export default meta
type Story = StoryObj<typeof meta>

function ComposerFixture() {
  const t = useTranslations("chat.composer")
  return (
    <div className="rounded-2xl border bg-card p-3">
      <p className="px-1 py-6 font-mono text-sm text-muted-foreground">{t("placeholder")}</p>
      <div className="flex items-center gap-3 text-muted-foreground">
        <span className="size-5 rounded bg-muted" />
        <span className="size-5 rounded bg-muted" />
        <span className="size-5 rounded bg-muted" />
        <span className="h-3 w-24 rounded bg-muted" />
        <span className="ml-auto size-8 rounded-lg bg-muted" />
      </div>
    </div>
  )
}

function ExecutionControlsFixture() {
  const t = useTranslations("chat.empty")
  return (
    <span className="rounded-pill border px-2.5 py-1 text-xs text-muted-foreground">
      {t("execution.local")}
    </span>
  )
}

/** Stands in for the shell's missing-model card, with its copy. */
function NoticeFixture() {
  const t = useTranslations("onboarding.welcomeModel")
  return (
    <div className="rounded-lg border border-dashed p-3 text-sm">
      <p className="font-medium">{t("title")}</p>
      <p className="text-muted-foreground">{t("description")}</p>
    </div>
  )
}

export const Minimal: Story = {
  parameters: { layout: "fullscreen" },
}

export const Rich: Story = {
  args: { welcomeStyle: "rich", onToggleStyle: () => {} },
  parameters: { layout: "fullscreen" },
}

/** An existing empty conversation: the same welcome, its composer below. */
export const EmptyConversation: Story = {
  args: { hideCreateAction: true },
  parameters: { layout: "fullscreen" },
}

export const WithUserName: Story = {
  args: { userName: "Max" },
  parameters: { layout: "fullscreen" },
}

/**
 * The production shape of the no-session welcome: a live composer under the
 * greeting, which is what actually starts the chat, with the execution
 * picker below the box. No New chat button: the first send creates it.
 */
export const WithComposer: Story = {
  args: {
    userName: "Max",
    composerSlot: <ComposerFixture />,
    executionControlsSlot: <ExecutionControlsFixture />,
  },
  parameters: { layout: "fullscreen" },
}

/** No working directory: the general starters instead of the coding ones. */
export const NoWorkspace: Story = {
  args: { aiSamples: [], workspaceAvailable: false, composerSlot: <ComposerFixture /> },
  parameters: { layout: "fullscreen" },
}

/** A group chat's welcome: @-examples addressed to its members. */
export const GroupChat: Story = {
  args: { aiSamples: [], roomMembers: ["Coder", "Reviewer"], composerSlot: <ComposerFixture /> },
  parameters: { layout: "fullscreen" },
}

/** The missing-model notice above the composer (ADR-0270 §8). */
export const NoModel: Story = {
  args: {
    aiSamples: [],
    composerSlot: <ComposerFixture />,
    noticeSlot: <NoticeFixture />,
  },
  parameters: { layout: "fullscreen" },
}
