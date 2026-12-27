/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"

import enMessages from "@/i18n/messages/en.json"
import type { PersonAgentsManifest } from "@/lib/platform/host-feature-manifest"
import type { ChatSession } from "@cognia/agent-config-types"
import { usePersonModelGroups } from "./use-person-model-groups"

const wrapper = ({ children }: { children: ReactNode }) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>
    {children}
  </NextIntlClientProvider>
)
const agents = {
  allowedAgents: [{ runtimeId: "codex", providers: ["openai"] }],
  models: { openai: ["gpt-org"], anthropic: ["claude-org"] },
  modelNames: { openai: { "gpt-org": "Org GPT" } },
} as unknown as PersonAgentsManifest

const groupsFor = (manifest: PersonAgentsManifest | null, session?: Partial<ChatSession>) =>
  renderHook(() => usePersonModelGroups(manifest, session as ChatSession | undefined), {
    wrapper,
  }).result.current

it("is null on a client that is not an org member's", () => {
  expect(groupsFor(null)).toBeNull()
})

it("lists what the org serves, under the names the org gave", () => {
  const groups = groupsFor(agents)
  expect(groups?.map((group) => group.providerId)).toEqual(["openai", "anthropic"])
  expect(groups?.[0].models).toEqual([{ id: "gpt-org", name: "Org GPT" }])
  expect(groups?.[1].models).toEqual([{ id: "claude-org", name: "claude-org" }])
})

it("is an empty list, not null, when the org serves nothing", () => {
  expect(groupsFor({ ...agents, models: {} } as PersonAgentsManifest)).toEqual([])
})
