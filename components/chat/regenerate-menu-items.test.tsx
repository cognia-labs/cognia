/**
 * @jest-environment jsdom
 */
import { useRef, useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import enMessages from "@/i18n/messages/en.json"
import { resolveModelDisplayName } from "@/lib/ai/model-options"
import type { PersonAgentsManifest } from "@/lib/platform/host-feature-manifest"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"
import {
  RegenerateMenuItems,
  RegenerateModelPicker,
  type RegenerateMenuItemsProps,
} from "./regenerate-menu-items"

jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  getSession: async (id: string) => ({ id }),
}))
let mockPersonAgents: PersonAgentsManifest | null = null
jest.mock("@/hooks/chat/use-person-agents", () => ({
  usePersonAgents: () => ({ agents: mockPersonAgents }),
}))

const strings = enMessages.chat.message

mountWindowedRows()

beforeEach(() => {
  mockPersonAgents = null
  useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
  useAgentRuntimeStore.setState({ sessionRuntimeRefs: {} })
  useSettingsStore.setState({
    settings: {
      customProviders: [
        {
          id: "gw",
          name: "Gateway",
          baseURL: "https://gw.example/v1",
          apiKey: "k",
          enabled: true,
          models: Array.from({ length: 30 }, (_, index) => `model-${index}`),
        },
      ],
    } as never,
  })
})
afterEach(() =>
  act(() => {
    useSettingsStore.setState({ settings: undefined as never })
    useChatStore.setState({ sessions: {} })
  })
)

async function openMenu(props: Partial<RegenerateMenuItemsProps> = {}) {
  const user = userEvent.setup()
  const onRegenerate = jest.fn()
  const onPickModel = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>more</DropdownMenuTrigger>
        <DropdownMenuContent>
          <RegenerateMenuItems
            sessionId="s1"
            repliedBy={{ providerId: "gw", modelId: "model-3" }}
            onRegenerate={onRegenerate}
            onPickModel={onPickModel}
            {...props}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </NextIntlClientProvider>
  )
  return { user, onRegenerate, onPickModel }
}

function openPicker(props: Partial<RegenerateMenuItemsProps> = {}) {
  const user = userEvent.setup()
  const onRegenerate = jest.fn()
  function Host() {
    const [open, setOpen] = useState(true)
    const more = useRef<HTMLButtonElement>(null)
    return (
      <>
        <button ref={more}>more</button>
        <RegenerateModelPicker
          open={open}
          onOpenChange={setOpen}
          anchorRef={more}
          sessionId="s1"
          repliedBy={{ providerId: "gw", modelId: "model-3" }}
          onRegenerate={onRegenerate}
          {...props}
        />
      </>
    )
  }
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Host />
    </NextIntlClientProvider>
  )
  return { user, onRegenerate }
}

it("regenerates with the conversation's own model", async () => {
  const { user, onRegenerate } = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: strings.regenerateLabel }))
  expect(onRegenerate).toHaveBeenCalledWith()
})

it("names the model that wrote the reply and reruns on it", async () => {
  const repliedBy = { providerId: "anthropic", modelId: "claude-sonnet-5" }
  const name = resolveModelDisplayName(repliedBy.providerId, repliedBy.modelId)
  expect(name).not.toBe(repliedBy.modelId)
  const { user, onRegenerate } = await openMenu({ repliedBy })
  await user.click(screen.getByRole("menuitem", { name: new RegExp(name) }))
  expect(onRegenerate).toHaveBeenCalledWith({ modelOverride: repliedBy })
})

it("leaves the list of models to a picker of its own, opened once the menu has closed", async () => {
  const { user, onRegenerate, onPickModel } = await openMenu()
  const row = screen.getByRole("menuitem", { name: strings.regenerateWithModel })
  expect(row).not.toHaveAttribute("aria-haspopup")
  await user.click(row)
  expect(onPickModel).toHaveBeenCalledTimes(1)
  expect(onRegenerate).not.toHaveBeenCalled()
  expect(screen.queryByRole("menu")).toBeNull()
})

it("reaches every configured model, found by typing", async () => {
  const { user, onRegenerate } = openPicker()
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("model-3")
  expect(screen.getByRole("combobox")).toHaveFocus()
  await user.keyboard("model-29{Enter}")

  expect(onRegenerate).toHaveBeenCalledWith({
    modelOverride: { providerId: "gw", modelId: "model-29" },
  })
  expect(screen.queryByRole("combobox")).toBeNull()
  expect(screen.getByRole("button", { name: "more" })).toHaveFocus()
  expect(useModelPickerPreferencesStore.getState().recentModels).toHaveLength(1)
})

it("offers an org member only the models the org serves", () => {
  mockPersonAgents = {
    allowedAgents: [],
    models: { openai: ["gpt-org"] },
    modelNames: { openai: { "gpt-org": "Org GPT" } },
  } as unknown as PersonAgentsManifest
  const { onRegenerate } = openPicker({ repliedBy: undefined })
  const options = screen.getAllByRole("option")
  expect(options).toHaveLength(1)
  fireEvent.click(options[0])
  expect(onRegenerate).toHaveBeenCalledWith({
    modelOverride: { providerId: "openai", modelId: "gpt-org" },
  })
})

describe("a turn an external agent runs takes no provider model", () => {
  const onlyPlain = () =>
    expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual([
      strings.regenerateLabel,
    ])

  it("in a conversation on that agent", async () => {
    useAgentRuntimeStore.setState({
      sessionRuntimeRefs: { s1: { kind: "external", agentId: "codex-1" } as never },
    })
    await openMenu()
    onlyPlain()
  })

  it("for a question addressed to one", async () => {
    useChatStore.setState({
      sessions: {
        s1: {
          messages: [
            {
              id: "u1",
              role: "user",
              parts: [],
              metadata: {
                turnRoute: {
                  target: { kind: "runtime", runtime: "codex" },
                  handle: "codex",
                  label: "Codex",
                },
              },
            },
          ],
        },
      } as never,
    })
    await openMenu()
    onlyPlain()
  })
})
