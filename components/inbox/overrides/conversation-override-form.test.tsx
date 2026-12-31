/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { getDb } from "@/lib/db/schema"
import {
  claimConnectorInboundJob,
  enqueueConnectorInboundJob,
  markConnectorInboundJobRecoveryRequired,
} from "@/lib/db/connector-inbound-jobs"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"
import { ConversationOverrideForm } from "./conversation-override-form"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { defaultTriggerPolicyFor } from "@cognia/plugin-contract/types/connectors/policy"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { __setInboxWriteRouteDepsForTests } from "@/lib/connectors/inbox-writes/route"
import { resolveImEffectiveConfig } from "@/lib/connectors/effective-config"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { info: jest.fn(), error: jest.fn(), success: jest.fn() } }))

// Every write in this form goes through the cross-shell inbox-write facade,
// which resolves to "unavailable" under jsdom because the test shell declares
// no `connector-runtime` capability. Without this seam every save assertion
// times out on `InboxWriteUnavailableError` instead of testing the form.
/**
 * Open every section before asserting on its fields.
 *
 * The form is a collapsible-section shell now, and Radix unmounts a closed
 * section's body, so a test that queries a field without opening its section
 * is asking about something a user would also not see. Called from a wrapper
 * around `render` rather than per test: which section a field lives in is a
 * layout decision, and pinning that in twenty-five places would make every
 * future regrouping a test rewrite.
 */
function renderForm(ui: React.ReactElement) {
  const result = render(ui)
  for (const trigger of Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid^="adapter-form-section-"] > button')
  )) {
    if (trigger.getAttribute("data-state") !== "open") fireEvent.click(trigger)
  }
  return result
}

/** One built-in provider with a key and this one model. */
const provide = (providerId: string, modelId: string) =>
  useSettingsStore.setState({
    settings: {
      providerSettings: {
        [providerId]: { providerId, enabled: true, apiKey: "k", enabledModels: [modelId] },
      },
    } as never,
  })

mountWindowedRows()

let restoreWriteRoute: (() => void) | undefined

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  useAgentTeamStore.setState({ teams: {} })
  restoreWriteRoute = __setInboxWriteRouteDepsForTests({ hasConnectorRuntime: () => true })
})

afterEach(() => {
  restoreWriteRoute?.()
  restoreWriteRoute = undefined
  useSettingsStore.setState({ settings: undefined as never })
})

describe("ConversationOverrideForm", () => {
  it("toggles quiet hours into the persisted row", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_quiet"
        sessionId="s_quiet"
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-quiet-enabled"))
    fireEvent.change(screen.getByTestId("conv-override-quiet-from"), {
      target: { value: "23:00" },
    })
    fireEvent.change(screen.getByTestId("conv-override-quiet-to"), {
      target: { value: "07:00" },
    })
    const tzSelect = screen
      .getByTestId("conv-override-quiet-tz")
      .parentElement!.querySelector<HTMLSelectElement>('select[data-slot="native-select"]')!
    fireEvent.change(tzSelect, {
      target: { value: "Asia/Shanghai" },
    })
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_quiet")
      .first()
    expect(persisted?.quietHours).toEqual({
      from: "23:00",
      to: "07:00",
      tz: "Asia/Shanghai",
    })
  })

  it("clears quiet hours when toggle is off on save", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-existing",
      conversationKey: "lark:lark-1:oc_quiet_clear",
      sessionId: "s_quiet_clear",
      quietHours: { from: "22:00", to: "08:00", tz: "UTC" },
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.add(initial)
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_quiet_clear"
        sessionId="s_quiet_clear"
        initialRow={initial}
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-quiet-enabled"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_quiet_clear")
      .first()
    expect(persisted?.quietHours).toBeUndefined()
  })

  it("saves only what was changed here, leaving a newer change elsewhere alone", async () => {
    const opened: ConversationOverrideRow = {
      id: "co-stale",
      conversationKey: "lark:lark-1:oc_stale",
      sessionId: "s_stale",
      proactivePush: true,
      slaResponseMinutes: 30,
      characterId: "helper",
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.add(opened)
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={opened.conversationKey}
        sessionId={opened.sessionId}
        initialRow={opened}
        onDone={onDone}
      />
    )
    // Meanwhile another device withdraws the permission and changes the rest.
    await getDb().conversationOverrides.update(opened.id, {
      proactivePush: undefined,
      slaResponseMinutes: 5,
      characterId: "analyst",
      assignmentPreviousMode: "auto",
    })
    fireEvent.click(screen.getByTestId("conv-override-muted"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const saved = await getDb().conversationOverrides.get(opened.id)
    expect(saved).toMatchObject({
      muted: true,
      slaResponseMinutes: 5,
      characterId: "analyst",
      assignmentPreviousMode: "auto",
    })
    expect(saved?.proactivePush).toBeUndefined()
    const [audit] = await getDb().connectorAudit.toArray()
    expect(audit.fields).toMatchObject({ changedKeys: ["muted"] })
  })

  it("writes nothing when nothing was changed", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_untouched"
        sessionId="s_untouched"
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(await getDb().conversationOverrides.count()).toBe(0)
  })

  it("persists the per-conversation mute flag and clears it when toggled off", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_mute"
        sessionId="s_mute"
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-muted"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_mute")
      .first()
    expect(persisted?.muted).toBe(true)

    // Toggle back off from the persisted row → cleared (undefined, not false).
    const onDone2 = jest.fn()
    renderForm(
      <ConversationOverrideForm
        key="second"
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_mute"
        sessionId="s_mute"
        initialRow={persisted}
        onDone={onDone2}
      />
    )
    const mutedSwitches = screen.getAllByTestId("conv-override-muted")
    fireEvent.click(mutedSwitches[mutedSwitches.length - 1])
    const saves = screen.getAllByTestId("conv-override-save")
    fireEvent.click(saves[saves.length - 1])
    await waitFor(() => expect(onDone2).toHaveBeenCalled())
    const cleared = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_mute")
      .first()
    expect(cleared?.muted).toBeUndefined()
  })

  it("persists whitelisted skill ids and clears them when toggling back to inherit", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_skills"
        sessionId="s_skills"
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-skills-whitelist"))
    fireEvent.change(screen.getByTestId("conv-override-skills-input"), {
      target: { value: "lark.calendar.list_events" },
    })
    fireEvent.keyDown(screen.getByTestId("conv-override-skills-input"), { key: "Enter" })
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_skills")
      .first()
    expect(persisted?.allowedBuiltInSkillIds).toEqual(["lark.calendar.list_events"])
  })

  it("HITL choice starts at inherit and persists an explicit off", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_hitl"
        sessionId="s_hitl"
        onDone={onDone}
      />
    )
    expect(screen.getByTestId("conv-override-hitl-inherit")).toHaveAttribute(
      "data-state",
      "checked"
    )
    fireEvent.click(screen.getByTestId("conv-override-hitl-off"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_hitl")
      .first()
    expect(persisted?.requireHitlForWrites).toBe(false)
  })

  it("saves an explicit requirement that holds on a bot that turned confirmation off (B15)", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      requireHitlForWrites: false,
      createdAt: 0,
      updatedAt: 0,
    })
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_hitl_req"
        sessionId="s_hitl_req"
        onDone={onDone}
      />
    )
    // Inherit says what it resolves to: this bot does not confirm.
    await waitFor(() =>
      expect(screen.getByTestId("conv-override-hitl-inherited")).toHaveTextContent(
        "The bot currently runs write skills without confirmation."
      )
    )
    fireEvent.click(screen.getByTestId("conv-override-hitl-require"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_hitl_req")
      .first()
    expect(persisted?.requireHitlForWrites).toBe(true)
  })

  it("keeps an explicit requirement through a save that changes something else (B15)", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-hitl",
      conversationKey: "lark:lark-1:oc_hitl_keep",
      sessionId: "s_hitl_keep",
      requireHitlForWrites: true,
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.put(initial)
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={initial.conversationKey}
        sessionId={initial.sessionId}
        initialRow={initial}
        onDone={onDone}
      />
    )
    expect(screen.getByTestId("conv-override-hitl-require")).toHaveAttribute(
      "data-state",
      "checked"
    )
    fireEvent.click(screen.getByTestId("conv-override-quiet-enabled"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect((await getDb().conversationOverrides.get("co-hitl"))?.requireHitlForWrites).toBe(true)
  })

  it("reply-quoting switch defaults on, persists false when turned off and clears when turned back on", async () => {
    const onDone = jest.fn()
    const { unmount } = renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_quote"
        sessionId="s_quote"
        onDone={onDone}
      />
    )
    expect(screen.getByTestId("conv-override-reply-quoting")).toHaveAttribute(
      "data-state",
      "checked"
    )
    fireEvent.click(screen.getByTestId("conv-override-reply-quoting"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_quote")
      .first()
    expect(persisted?.replyQuoting).toBe(false)
    unmount()

    // Re-open seeded from the persisted row: the switch reflects the opt-out,
    // and turning it back on stores `undefined` (inherit the bot default).
    const onDone2 = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_quote"
        sessionId="s_quote"
        initialRow={persisted}
        onDone={onDone2}
      />
    )
    expect(screen.getByTestId("conv-override-reply-quoting")).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    fireEvent.click(screen.getByTestId("conv-override-reply-quoting"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone2).toHaveBeenCalled())
    const cleared = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_quote")
      .first()
    expect(cleared?.replyQuoting).toBeUndefined()
  })

  it("renders inherited Character and target state when no initialRow is supplied", () => {
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_new"
        sessionId="s_new"
      />
    )
    expect(screen.getByTestId("conv-override-character-state")).toHaveTextContent("Inherit")
    expect(screen.queryByTestId("conv-override-character")).not.toBeInTheDocument()
    expect(screen.getByTestId("conv-override-target")).toHaveTextContent("Inherit")
    expect(screen.getByTestId("conv-override-provider-model")).toHaveTextContent(
      "Use Adapter default"
    )
  })

  it("seeds fields from initialRow", () => {
    const initialRow: ConversationOverrideRow = {
      id: "co-seed",
      conversationKey: "lark:lark-1:oc_seed",
      sessionId: "s_seed",
      mode: "manual",
      characterId: "char_alpha",
      workflowId: "wf_seed",
      allowComputerUse: true,
      allowScheduleTools: true,
      providerOverride: "codex",
      modelOverride: "gpt-5",
      pinned: true,
      archived: false,
      createdAt: 0,
      updatedAt: 0,
    }
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_seed"
        sessionId="s_seed"
        initialRow={initialRow}
      />
    )
    expect(screen.getByTestId("conv-override-character")).toHaveTextContent("char_alpha")
    expect(screen.getByTestId("conv-override-model-managed")).toBeInTheDocument()
    expect(screen.getByTestId("conv-override-workflow")).toHaveTextContent("wf_seed")
    expect(screen.getByTestId("conv-override-cu")).toHaveAttribute("data-state", "checked")
    expect(screen.getByTestId("conv-override-schedule-tools")).toHaveAttribute(
      "data-state",
      "checked"
    )
    expect(screen.queryByTestId("conv-override-pinned")).not.toBeInTheDocument()
    expect(screen.queryByTestId("conv-override-archived")).not.toBeInTheDocument()
  })

  it("upserts a new row when Save is clicked", async () => {
    const user = userEvent.setup()
    const onDone = jest.fn()
    await getDb().characters.put({ id: "char_bravo", name: "Bravo" } as never)
    useAgentTeamStore.setState({
      teams: { team_research: { id: "team_research", name: "Research Team" } as never },
    })
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_persist"
        sessionId="s_persist"
        onDone={onDone}
      />
    )
    await user.click(screen.getByTestId("conv-override-character-state"))
    await user.click(screen.getByRole("option", { name: "Specific Character" }))
    await user.click(screen.getByTestId("conv-override-character"))
    await user.click(await screen.findByRole("option", { name: "Bravo" }))
    await user.click(screen.getByTestId("conv-override-target"))
    await user.click(screen.getByRole("option", { name: "Squad" }))
    await user.click(screen.getByTestId("team-picker-trigger"))
    await user.click(await screen.findByRole("option", { name: "Research Team" }))
    fireEvent.click(screen.getByTestId("conv-override-proactive"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_persist")
      .first()
    expect(persisted?.characterId).toBe("char_bravo")
    expect(persisted?.providerOverride).toBeUndefined()
    expect(persisted?.modelOverride).toBeUndefined()
    expect(persisted?.squadId).toBe("team_research")
    expect(persisted?.workflowId).toBeUndefined()
    expect(persisted?.workflowDisabled).toBe(true)
    expect(persisted?.proactivePush).toBe(true)
  })

  it("binds a group to a character team", async () => {
    const user = userEvent.setup()
    const onDone = jest.fn()
    await getDb().teams.bulkPut([
      { id: "ct_launch", name: "Launch crew", members: [] },
      { id: "ct_other", name: "Another crew", members: [] },
    ] as never)
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_room"
        sessionId="s_room"
        onDone={onDone}
      />
    )
    await user.click(screen.getByTestId("conv-override-character-team"))
    await user.click(await screen.findByRole("option", { name: "Launch crew" }))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const row = () =>
      getDb().conversationOverrides.where("conversationKey").equals("lark:lark-1:oc_room").first()
    expect((await row())?.characterTeamId).toBe("ct_launch")
  })

  it("gives a member of the group's character team a bot of its own", async () => {
    const user = userEvent.setup()
    const onDone = jest.fn()
    await getDb().characters.bulkPut([
      { id: "c_ana", name: "Ana", createdAt: 0, updatedAt: 0 },
      { id: "c_ben", name: "Ben", createdAt: 0, updatedAt: 0 },
    ] as never)
    await getDb().teams.put({
      id: "ct_launch",
      name: "Launch crew",
      members: [{ characterId: "c_ana" }, { characterId: "c_ben" }],
    } as never)
    await getDb().adapterInstances.bulkPut([
      { id: "lark-1", type: "lark", displayName: "Room bot", enabled: true },
      { id: "lark-2", type: "lark", displayName: "Ana bot", enabled: true },
      { id: "tg-1", type: "telegram", displayName: "Other platform", enabled: true },
    ] as never)
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_room"
        sessionId="s_room"
        initialRow={
          { characterTeamId: "ct_launch", memberBotAdapterIds: { c_gone: "lark-2" } } as never
        }
        onDone={onDone}
      />
    )
    const anaVoice = await screen.findByTestId("conv-override-member-voice-c_ana")
    await user.click(anaVoice)
    expect(screen.queryByRole("option", { name: "Other platform" })).toBeNull()
    await user.click(await screen.findByRole("option", { name: "Ana bot" }))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const row = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_room")
      .first()
    // A member no longer on the team loses its entry.
    expect(row?.memberBotAdapterIds).toEqual({ c_ana: "lark-2" })
  })

  it("shows a bound character team that no longer exists, so it can be cleared", async () => {
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_room"
        sessionId="s_room"
        initialRow={{ characterTeamId: "ct_gone" } as never}
        onDone={jest.fn()}
      />
    )
    expect(screen.getByTestId("conv-override-character-team")).toHaveTextContent("ct_gone")
  })

  it("selects Provider and Model from the configured catalog for Direct Agent", async () => {
    provide("anthropic", "claude-test")
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_direct_model"
        sessionId="s_direct_model"
      />
    )
    await user.click(screen.getByTestId("conv-override-target"))
    await user.click(screen.getByRole("option", { name: "Direct Agent" }))
    await user.click(screen.getByTestId("conv-override-provider-model"))
    await user.click(await screen.findByText("claude-test"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      expect(
        await getDb()
          .conversationOverrides.where("conversationKey")
          .equals("lark:lark-1:oc_direct_model")
          .first()
      ).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-test",
        squadDisabled: true,
        workflowDisabled: true,
      })
    })
  })

  it("persists the explicit scheduler-tool opt-in", async () => {
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_schedule"
        sessionId="s_schedule"
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-schedule-tools"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const row = await getDb()
        .conversationOverrides.where("conversationKey")
        .equals("lark:lark-1:oc_schedule")
        .first()
      expect(row?.allowScheduleTools).toBe(true)
    })
  })

  it("persists the response-SLA minutes from the form", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_sla"
        sessionId="s_sla"
        onDone={onDone}
      />
    )
    fireEvent.change(screen.getByTestId("conv-override-sla"), { target: { value: "45" } })
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_sla")
      .first()
    expect(persisted?.slaResponseMinutes).toBe(45)
  })

  it("persists an escalation override and clears it back to inherit (slice 1B)", async () => {
    const user = userEvent.setup()
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_esc"
        sessionId="s_esc"
        onDone={onDone}
      />
    )
    // Lark conversation → the urgent controls are live (dormancy pin lives in
    // escalation-policy-editor.test.tsx; here we only pin the wiring).
    await user.click(screen.getByTestId("conv-override-escalation-override"))
    await user.click(screen.getByTestId("conv-override-escalation-add-step"))
    expect(screen.getByTestId("conv-override-escalation-step-0-urgent")).toBeEnabled()
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_esc")
      .first()
    expect(persisted?.escalation).toEqual({
      steps: [{ afterOverdueMinutes: 0, actions: [{ type: "notify" }] }],
    })
    // Neither routing nor mode changed on this save → no marker clear needed,
    // and the row was created without one anyway.
    expect(persisted?.routingSource).toBeUndefined()
  })

  it("seeds the escalation editor from initialRow, disables urgent off-Lark, and writes undefined on inherit", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-esc",
      conversationKey: "telegram:tg-1:chat_esc",
      sessionId: "s_esc2",
      escalation: {
        steps: [{ afterOverdueMinutes: 10, actions: [{ type: "urgent", userIds: ["ou_1"] }] }],
      },
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.add(initial)
    const user = userEvent.setup()
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="tg-1"
        conversationKey="telegram:tg-1:chat_esc"
        sessionId="s_esc2"
        initialRow={initial}
        onDone={onDone}
      />
    )
    expect(screen.getByTestId("conv-override-escalation-override")).toHaveAttribute(
      "data-state",
      "checked"
    )
    expect(screen.getByTestId("conv-override-escalation-step-0-minutes")).toHaveValue(10)
    expect(screen.getByTestId("conv-override-escalation-step-0-urgent")).toBeDisabled()
    expect(
      screen.getByTestId("conv-override-escalation-step-0-urgent-lark-only")
    ).toBeInTheDocument()
    await user.click(screen.getByTestId("conv-override-escalation-override"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb().conversationOverrides.get("co-esc")
    expect(persisted?.escalation).toBeUndefined()
  })

  it("clears the assignment routing marker on an explicit routing edit but keeps the assignee (slice 1A)", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-marker",
      conversationKey: "lark:lark-1:oc_marker",
      sessionId: "s_marker",
      characterId: "char_assigned",
      routingSource: "assignment",
      assignmentPreviousRouting: { characterId: "char_old" },
      assignee: { kind: "character", id: "char_assigned", label: "Assigned" },
      assigneeKind: "character",
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.add(initial)
    await getDb().characters.put({ id: "char_manual", name: "Manual" } as never)
    const user = userEvent.setup()
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_marker"
        sessionId="s_marker"
        initialRow={initial}
        onDone={onDone}
      />
    )
    await user.click(screen.getByTestId("conv-override-character"))
    await user.click(await screen.findByRole("option", { name: "Manual" }))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb().conversationOverrides.get("co-marker")
    expect(persisted?.characterId).toBe("char_manual")
    expect(persisted?.routingSource).toBeUndefined()
    expect(persisted?.assignmentPreviousRouting).toBeUndefined()
    expect(persisted?.assignee).toEqual({
      kind: "character",
      id: "char_assigned",
      label: "Assigned",
    })
  })

  it("keeps the assignment routing marker when the save touches no routing field", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-marker-keep",
      conversationKey: "lark:lark-1:oc_marker_keep",
      sessionId: "s_marker_keep",
      characterId: "char_assigned",
      routingSource: "assignment",
      assignmentPreviousRouting: {},
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.add(initial)
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_marker_keep"
        sessionId="s_marker_keep"
        initialRow={initial}
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-muted"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb().conversationOverrides.get("co-marker-keep")
    expect(persisted?.muted).toBe(true)
    expect(persisted?.routingSource).toBe("assignment")
    expect(persisted?.assignmentPreviousRouting).toEqual({})
  })

  it("persists topic activation, queue/steer dispatch, and TTL overrides", async () => {
    const initial: ConversationOverrideRow = {
      id: "co-runtime",
      conversationKey: "lark:lark-1:oc_runtime:omt_1",
      sessionId: "s_runtime",
      inboundActivationPolicy: "mention_activates",
      activeRunDispatchMode: "steer",
      activationTtlMs: 24 * 3_600_000,
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.put(initial)
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={initial.conversationKey}
        sessionId={initial.sessionId}
        initialRow={initial}
        onDone={onDone}
      />
    )
    fireEvent.change(screen.getByTestId("behavior-ttl"), {
      target: { value: "48" },
    })
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())

    expect(await getDb().conversationOverrides.get(initial.id)).toMatchObject({
      inboundActivationPolicy: "mention_activates",
      activeRunDispatchMode: "steer",
      activationTtlMs: 48 * 3_600_000,
    })
  })

  it("updates an existing row in place (no second row created)", async () => {
    await getDb().conversationOverrides.put({
      id: "co-existing",
      conversationKey: "lark:lark-1:oc_existing",
      sessionId: "s_existing",
      providerOverride: "old",
      createdAt: 0,
      updatedAt: 0,
    })
    provide("openai", "gpt-test")
    const existing = await getDb().conversationOverrides.get("co-existing")
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_existing"
        sessionId="s_existing"
        initialRow={existing}
      />
    )
    await userEvent.click(screen.getByTestId("conv-override-provider-model"))
    await userEvent.click(await screen.findByText("gpt-test"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const refreshed = await getDb().conversationOverrides.get("co-existing")
      expect(refreshed?.providerOverride).toBe("openai")
    })
    expect(await getDb().conversationOverrides.count()).toBe(1)
  })

  it("Delete-Override button removes the existing row and tombstones it for paired clients", async () => {
    await getDb().conversationOverrides.put({
      id: "co-delete",
      conversationKey: "lark:lark-1:oc_delete",
      sessionId: "s_delete",
      createdAt: 0,
      updatedAt: 0,
    })
    const onDone = jest.fn()
    const initialRow = (await getDb().conversationOverrides.get("co-delete"))!
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_delete"
        sessionId="s_delete"
        initialRow={initialRow}
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-delete"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(await getDb().conversationOverrides.get("co-delete")).toBeUndefined()
    expect(await getDb().syncTombstones.get(["conversationOverrides", "co-delete"])).toMatchObject({
      table: "conversationOverrides",
      id: "co-delete",
      deletedAt: expect.any(Number),
    })
  })

  it("Cancel button invokes onCancel without persisting changes", () => {
    const onCancel = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_cancel"
        sessionId="s_cancel"
        onCancel={onCancel}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-cancel"))
    expect(onCancel).toHaveBeenCalled()
  })

  // `onCancel` is supplied so the button renders. It used to render whether or
  // not a handler existed, which meant a form mounted without one showed a
  // Cancel that did nothing at all. The shell only renders it when there is
  // something for it to do, and every production mount passes a handler.
  it("never writes a row on Cancel without prior Save", async () => {
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_noempty"
        sessionId="s_noempty"
        onCancel={jest.fn()}
      />
    )
    await user.click(screen.getByTestId("conv-override-character-state"))
    await user.click(screen.getByRole("option", { name: "Specific Character" }))
    fireEvent.click(screen.getByTestId("conv-override-cancel"))
    expect(await getDb().conversationOverrides.count()).toBe(0)
  })

  it("lists only active production Workflow deployments", async () => {
    await getDb().workflows.bulkPut([
      { id: "wf_active", name: "Active Workflow" },
      { id: "wf_draft", name: "Draft Workflow" },
    ] as never)
    await getDb().workflowDeployments.bulkPut([
      {
        id: "dep_active",
        workflowId: "wf_active",
        environment: "production",
        status: "active",
      },
      {
        id: "dep_draft",
        workflowId: "wf_draft",
        environment: "production",
        status: "inactive",
      },
    ] as never)
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_workflow_picker"
        sessionId="s_workflow_picker"
      />
    )
    await user.click(screen.getByTestId("conv-override-target"))
    await user.click(screen.getByRole("option", { name: "Workflow" }))
    await user.click(screen.getByTestId("conv-override-workflow"))
    expect(await screen.findByRole("option", { name: /Active Workflow/ })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /Draft Workflow/ })).not.toBeInTheDocument()
  })

  it("promotes supported explicit values without rewriting conversation overrides", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    const initial: ConversationOverrideRow = {
      id: "co-promote",
      conversationKey: "lark:lark-1:oc_promote",
      sessionId: "s_promote",
      mode: "manual",
      allowedBuiltInSkillIds: ["lark.calendar.*"],
      requireHitlForWrites: false,
      pinned: true,
      archived: true,
      slaResponseMinutes: 15,
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.put(initial)
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={initial.conversationKey}
        sessionId={initial.sessionId}
        initialRow={initial}
      />
    )

    await user.click(screen.getByTestId("conv-override-promote-to-adapter"))
    const first = await screen.findByTestId("conv-override-promote-confirm")
    // The changed fields are listed one per line, not run together.
    const changes = within(first).getByTestId("conv-override-promote-changes")
    expect(within(changes).getAllByRole("listitem").length).toBeGreaterThan(1)
    await user.click(within(first).getByTestId("conv-override-promote-confirm-confirm"))
    // The ceiling / HITL change needs its own, second yes.
    const second = await screen.findByTestId("conv-override-promote-permission-confirm")
    expect(await getDb().adapterInstances.get("lark-1")).not.toMatchObject({
      builtInSkillCeiling: ["lark.calendar.*"],
    })
    await user.click(within(second).getByTestId("conv-override-promote-permission-confirm-confirm"))
    await waitFor(async () => {
      expect(await getDb().adapterInstances.get("lark-1")).toMatchObject({
        defaultMode: "manual",
        builtInSkillCeiling: ["lark.calendar.*"],
        requireHitlForWrites: false,
      })
    })
    expect(await getDb().conversationOverrides.get(initial.id)).toEqual(initial)
  })

  it("promotes nothing when the second, permission-wide confirmation is declined", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    const initial: ConversationOverrideRow = {
      id: "co-promote",
      conversationKey: "lark:lark-1:oc_promote",
      sessionId: "s_promote",
      mode: "manual",
      allowedBuiltInSkillIds: ["lark.calendar.*"],
      requireHitlForWrites: false,
      pinned: true,
      archived: true,
      slaResponseMinutes: 15,
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.put(initial)
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={initial.conversationKey}
        sessionId={initial.sessionId}
        initialRow={initial}
      />
    )

    await user.click(screen.getByTestId("conv-override-promote-to-adapter"))
    const first = await screen.findByTestId("conv-override-promote-confirm")
    // The changed fields are listed one per line, not run together.
    const changes = within(first).getByTestId("conv-override-promote-changes")
    expect(within(changes).getAllByRole("listitem").length).toBeGreaterThan(1)
    await user.click(within(first).getByTestId("conv-override-promote-confirm-confirm"))
    // The ceiling / HITL change needs its own, second yes.
    const second = await screen.findByTestId("conv-override-promote-permission-confirm")
    expect(await getDb().adapterInstances.get("lark-1")).not.toMatchObject({
      builtInSkillCeiling: ["lark.calendar.*"],
    })
    await user.click(within(second).getByTestId("conv-override-promote-permission-confirm-cancel"))
    await waitFor(() =>
      expect(screen.queryByTestId("conv-override-promote-permission-confirm")).toBeNull()
    )
    expect(await getDb().adapterInstances.get("lark-1")).toMatchObject({ defaultMode: "auto" })
    expect(await getDb().conversationOverrides.get(initial.id)).toEqual(initial)
  })

  describe("promoting the response mode", () => {
    const key = "lark:lark-1:oc_promote"
    async function open(
      bot: Record<string, unknown>,
      override: Partial<ConversationOverrideRow>
    ): Promise<ReturnType<typeof userEvent.setup>> {
      await getDb().adapterInstances.put({
        id: "lark-1",
        type: "lark",
        displayName: "Bot",
        enabled: true,
        settings: {},
        trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
        defaultMode: "auto",
        createdAt: 0,
        updatedAt: 0,
        ...bot,
      } as never)
      const user = userEvent.setup()
      renderForm(
        <ConversationOverrideForm
          adapterId="lark-1"
          conversationKey={key}
          sessionId="s_promote"
          initialRow={{
            id: "co-promote",
            conversationKey: key,
            sessionId: "s_promote",
            createdAt: 0,
            updatedAt: 0,
            ...override,
          }}
        />
      )
      // The bot's own row decides what the preset row and the diff start from.
      await screen.findByTestId("conversation-trigger-override")
      await user.click(screen.getByTestId("conv-override-promote-to-adapter"))
      return user
    }
    /** What a conversation that pins nothing resolves to. */
    async function inherited() {
      const adapter = (await getDb().adapterInstances.get("lark-1"))!
      const { autonomy, engagement } = resolveImEffectiveConfig({
        adapter,
        override: null,
        rule: null,
        system: { mode: adapter.defaultMode },
      })
      return [autonomy.effective, engagement.effective]
    }

    it.each([
      [
        "Assistant",
        { mode: "auto", autonomy: "act" },
        "Response mode: Delegate → Assistant",
        ["act", "inline"],
      ],
      [
        "Silent",
        { mode: "manual", autonomy: "observe", engagement: "human" },
        "Response mode: Delegate → Silent",
        ["observe", "human"],
      ],
      [
        "Silent by mode alone",
        { mode: "manual" },
        "Response mode: Delegate → Silent",
        ["observe", "human"],
      ],
    ])("replaces a Delegate bot's behaviour with %s", async (_name, override, line, expected) => {
      const user = await open(
        { defaultAutonomy: "act", defaultEngagement: "background" },
        override as Partial<ConversationOverrideRow>
      )
      const dialog = await screen.findByTestId("conv-override-promote-confirm")
      expect(
        within(dialog)
          .getAllByRole("listitem")
          .map((item) => item.textContent)
      ).toEqual([line])
      await user.click(within(dialog).getByTestId("conv-override-promote-confirm-confirm"))
      await waitFor(async () => expect(await inherited()).toEqual(expected))
    })

    it("keeps the bot's other axis when the conversation pins only one", async () => {
      const user = await open(
        { defaultAutonomy: "act", defaultEngagement: "background" },
        { autonomy: "suggest" }
      )
      const dialog = await screen.findByTestId("conv-override-promote-confirm")
      await user.click(within(dialog).getByTestId("conv-override-promote-confirm-confirm"))
      await waitFor(async () => expect(await inherited()).toEqual(["suggest", "background"]))
      expect(await getDb().adapterInstances.get("lark-1")).toMatchObject({ defaultMode: "draft" })
    })

    it("says so when the bot already behaves this way", async () => {
      await open(
        { defaultMode: "manual", defaultAutonomy: "observe", defaultEngagement: "human" },
        { mode: "manual", autonomy: "observe", engagement: "human" }
      )
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "The adapter already has these defaults. There is nothing to promote."
        )
      )
      expect(screen.queryByTestId("conv-override-promote-confirm")).toBeNull()
    })
  })

  describe("which presets the target being edited allows", () => {
    const pick = async (
      user: ReturnType<typeof userEvent.setup>,
      testId: string,
      option: string
    ) => {
      await user.click(screen.getByTestId(testId))
      await user.click(await screen.findByRole("option", { name: option }))
    }
    const assistant = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByTestId("behavior-mode"))
      const option = await screen.findByRole("option", { name: /^Assistant/ })
      const disabled = option.getAttribute("aria-disabled") === "true"
      await user.keyboard("{Escape}")
      return disabled ? "unavailable" : "available"
    }

    it("follows the unsaved target both ways, and the bot's own when inherited", async () => {
      await getDb().adapterInstances.put({
        id: "lark-1",
        type: "lark",
        displayName: "Bot",
        enabled: true,
        settings: {},
        trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
        defaultMode: "auto",
        defaultTeamId: "squad-1",
        createdAt: 0,
        updatedAt: 0,
      } as never)
      const user = userEvent.setup()
      renderForm(
        <ConversationOverrideForm
          adapterId="lark-1"
          conversationKey="lark:lark-1:oc_target"
          sessionId="s_target"
        />
      )
      await screen.findByTestId("conversation-trigger-override")
      expect(await assistant(user)).toBe("unavailable")
      await pick(user, "conv-override-target", "Direct Agent")
      expect(await assistant(user)).toBe("available")
      await pick(user, "conv-override-target", "Workflow")
      expect(await assistant(user)).toBe("unavailable")
    })
  })

  /**
   * `ConversationOverrideRow.trigger` was declared, merged by `resolveBinding`
   * and evaluated by the bus, and nothing in the product could set it. The
   * section renders only once the bot's own policy is readable, because taking
   * a part over seeds it from what the chat currently evaluates.
   */
  it("offers the trigger override once the bot's policy is known", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: defaultTriggerPolicyFor("lark"),
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_trigger"
        sessionId="s_trigger"
      />
    )

    expect(await screen.findByTestId("conversation-trigger-override")).toBeInTheDocument()
    expect(screen.getByTestId("conv-trigger-override-rules-switch")).not.toBeChecked()
  })

  it("seeds the trigger override from an existing row", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: defaultTriggerPolicyFor("lark"),
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    const initial: ConversationOverrideRow = {
      id: "co-trigger",
      conversationKey: "lark:lark-1:oc_trigger_seed",
      sessionId: "s_trigger_seed",
      trigger: { blockers: [{ kind: "cooldown-after-bot-reply", secs: 30 }] },
      createdAt: 0,
      updatedAt: 0,
    }
    await getDb().conversationOverrides.put(initial)
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={initial.conversationKey}
        sessionId={initial.sessionId}
        initialRow={initial}
      />
    )

    expect(await screen.findByTestId("conv-trigger-override-blockers-switch")).toBeChecked()
    expect(screen.getByTestId("conv-trigger-override-rules-switch")).not.toBeChecked()
    expect(screen.getByTestId("conv-trigger-cooldown-secs")).toHaveValue(30)
  })

  it("persists a trigger override and clears it back to inherit", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: defaultTriggerPolicyFor("lark"),
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    const { unmount } = renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_trigger_save"
        sessionId="s_trigger_save"
      />
    )

    fireEvent.click(await screen.findByTestId("conv-trigger-override-blockers-switch"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const persisted = await getDb()
        .conversationOverrides.where("conversationKey")
        .equals("lark:lark-1:oc_trigger_save")
        .first()
      // Seeded from what the chat already evaluates, and carrying ONLY the part
      // that was taken over — the conditions keep following the bot.
      expect(persisted?.trigger).toEqual({ blockers: defaultTriggerPolicyFor("lark").blockers })
    })
    unmount()

    const existing = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("lark:lark-1:oc_trigger_save")
      .first()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_trigger_save"
        sessionId="s_trigger_save"
        initialRow={existing}
      />
    )
    fireEvent.click(await screen.findByTestId("conv-trigger-override-blockers-switch"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const cleared = await getDb()
        .conversationOverrides.where("conversationKey")
        .equals("lark:lark-1:oc_trigger_save")
        .first()
      expect(cleared?.trigger).toBeUndefined()
    })
  })

  /**
   * `allowOcr` is the one default-ALLOW capability in this group: reading an
   * inbound image is routinely what the conversation is about. Only `false` is
   * worth persisting, so the row stays clean for every conversation that never
   * touched the switch.
   */
  it("persists only an explicit OCR opt-out", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_ocr"
        sessionId="s_ocr"
        onDone={onDone}
      />
    )
    expect(screen.getByTestId("conv-override-allow-ocr")).toBeChecked()
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(
      (
        await getDb()
          .conversationOverrides.where("conversationKey")
          .equals("lark:lark-1:oc_ocr")
          .first()
      )?.allowOcr
    ).toBeUndefined()

    fireEvent.click(screen.getByTestId("conv-override-allow-ocr"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      expect(
        (
          await getDb()
            .conversationOverrides.where("conversationKey")
            .equals("lark:lark-1:oc_ocr")
            .first()
        )?.allowOcr
      ).toBe(false)
    })
  })

  // Tri-state: inherit / on / off. `build-options` reads `undefined` as
  // "whatever this channel supports", which is not the same as off.
  it("persists the A2UI tri-state and clears it back to inherit", async () => {
    const user = userEvent.setup()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_a2ui"
        sessionId="s_a2ui"
      />
    )

    await user.click(screen.getByTestId("behavior-a2ui"))
    await user.click(await screen.findByRole("option", { name: "Off — plain text only" }))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      expect(
        (
          await getDb()
            .conversationOverrides.where("conversationKey")
            .equals("lark:lark-1:oc_a2ui")
            .first()
        )?.a2uiEnabled
      ).toBe(false)
    })

    await user.click(screen.getByTestId("behavior-a2ui"))
    await user.click(await screen.findByRole("option", { name: "Inherit" }))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      expect(
        (
          await getDb()
            .conversationOverrides.where("conversationKey")
            .equals("lark:lark-1:oc_a2ui")
            .first()
        )?.a2uiEnabled
      ).toBeUndefined()
    })
  })

  /**
   * `mediaModelGrant` is what makes `allow_cloud_binary` reachable, and until
   * this form and the in-chat card existed it had no writer of any kind — so
   * every inbound image was withheld from the model forever.
   */
  it("persists a media grant and revokes it again", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Bot",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: defaultTriggerPolicyFor("lark"),
      defaultMode: "auto",
      defaultProvider: "anthropic",
      mediaModelPolicy: "local_extract_only",
      createdAt: 0,
      updatedAt: 0,
    })
    const key = "lark:lark-1:oc_media"
    const { unmount } = renderForm(
      <ConversationOverrideForm adapterId="lark-1" conversationKey={key} sessionId="s_media" />
    )

    fireEvent.click(await screen.findByTestId("conv-override-media-grant"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const persisted = await getDb()
        .conversationOverrides.where("conversationKey")
        .equals(key)
        .first()
      expect(persisted?.mediaModelGrant).toMatchObject({
        policy: "allow_cloud_binary",
        providers: ["anthropic"],
      })
    })
    unmount()

    const existing = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals(key)
      .first()
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey={key}
        sessionId="s_media"
        initialRow={existing}
      />
    )
    fireEvent.click(await screen.findByTestId("media-grant-revoke"))
    fireEvent.click(screen.getByTestId("conv-override-save"))
    await waitFor(async () => {
      const cleared = await getDb()
        .conversationOverrides.where("conversationKey")
        .equals(key)
        .first()
      expect(cleared?.mediaModelGrant).toBeUndefined()
    })
  })
})

// The form used to take the timezone as a freeform `<Input>` with no
// validation, so a typo silenced the bot on a window that never opened. The
// shared editor offers the common zones and says so when one does not resolve.
describe("ConversationOverrideForm: quiet-hours timezone", () => {
  it("offers the zones as a picker rather than a freeform box", async () => {
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_tz"
        sessionId="s_tz"
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-quiet-enabled"))
    const tz = await screen.findByTestId("conv-override-quiet-tz")
    expect(tz).toHaveAttribute("role", "combobox")
    expect(screen.queryByTestId("conv-override-tz-custom-input")).not.toBeInTheDocument()
  })

  it("flags a custom zone that does not resolve", async () => {
    renderForm(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_tz2"
        sessionId="s_tz2"
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-quiet-enabled"))
    const tzTrigger = await screen.findByTestId("conv-override-quiet-tz")
    const tzSelect = tzTrigger.parentElement!.querySelector<HTMLSelectElement>(
      'select[data-slot="native-select"]'
    )!
    fireEvent.change(tzSelect, {
      target: { value: "__custom__" },
    })
    const custom = await screen.findByTestId("conv-override-tz-custom-input")
    fireEvent.change(custom, { target: { value: "Asia/Shangai" } })
    expect(await screen.findByTestId("conv-override-tz-invalid")).toBeInTheDocument()
  })
})

// The form carried twelve unrelated config domains flat in one column inside a
// modal, so finding one switch was a scroll hunt. These pin the grouping, not
// which field sits in which group: that is a layout decision the wrapper above
// deliberately does not encode.
describe("ConversationOverrideForm: sections", () => {
  const ids = ["behaviour", "routing", "model", "reach", "grants", "skills"]

  it("groups the form into named sections", () => {
    render(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_sec"
        sessionId="s_sec"
      />
    )
    for (const id of ids) {
      expect(screen.getByTestId(`adapter-form-section-${id}`)).toBeInTheDocument()
    }
  })

  // Opening on a fully collapsed form would be worse than the flat column for
  // anyone who came here to flip one switch, so the first question a reader
  // asks is answered without a click.
  it("opens the behaviour section and leaves the rest collapsed", () => {
    render(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_sec2"
        sessionId="s_sec2"
      />
    )
    expect(screen.getByTestId("behavior-mode")).toBeInTheDocument()
    // A collapsed section's body is unmounted, so its fields are absent.
    expect(screen.queryByTestId("conv-override-sla")).not.toBeInTheDocument()
  })

  it("keeps the save and cancel test ids the dialog and its tests query by", () => {
    render(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_sec3"
        sessionId="s_sec3"
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByTestId("conv-override-save")).toBeInTheDocument()
    expect(screen.getByTestId("conv-override-cancel")).toBeInTheDocument()
  })

  it("marks adapter health unverified without heartbeats and lists itemized target, credential, and MCP checks (F9)", async () => {
    await getDb().adapterInstances.put({
      id: "lark-1",
      type: "lark",
      displayName: "Ops Bot",
      enabled: true,
      settings: {},
      owner: { kind: "remote-host", hostId: "host-mac-mini", hostLabel: "Mac mini Host" },
      defaultTeamId: "squad-deleted",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    const stalled = await enqueueConnectorInboundJob(
      {
        platform: "lark",
        adapterId: "lark-1",
        selfId: "bot",
        messageId: "om_1",
        conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "oc_delegate" },
        conversationKey: "lark:lark-1:oc_delegate",
        sender: { id: "u1", platform: "lark", adapterId: "lark-1", remoteUserId: "ou_1" },
        channel: { id: "oc_delegate", kind: "private" },
        segments: [{ type: "text", text: "Hello" }],
        plainText: "Hello",
        mentions: { selfMentioned: false, users: [] },
        timestamp: 10,
        raw: {},
      },
      "queue"
    )
    await claimConnectorInboundJob(stalled.id, { leaseOwner: "w", leaseMs: 1_000 })
    expect(await markConnectorInboundJobRecoveryRequired(stalled.id, "stale_lease")).toBe(true)
    await getDb().mcpServers.put({
      id: "mcp_unverified",
      name: "gmail",
      displayName: "Gmail",
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 0,
      origin: "manual",
      trust: { state: "trusted" },
      transport: "stdio",
      config: { command: "npx", args: ["-y", "gmail-mcp"] },
      enabled: true,
      appsEnabled: {},
      createdAt: 1,
      updatedAt: 1,
    } as never)

    render(
      <ConversationOverrideForm
        adapterId="lark-1"
        conversationKey="lark:lark-1:oc_delegate"
        sessionId="s_delegate"
        initialRow={{
          id: "co_del",
          conversationKey: "lark:lark-1:oc_delegate",
          sessionId: "s_delegate",
          mode: "auto",
          autonomy: "act",
          engagement: "background",
          createdAt: 1,
          updatedAt: 1,
        }}
      />
    )

    const strip = await screen.findByTestId("delegation-readiness-strip")
    expect(strip).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId("delegation-readiness-host")).toHaveTextContent("Mac mini Host")
      const adapterEl = screen.getByTestId("delegation-readiness-adapter")
      expect(adapterEl).toHaveAttribute("data-status", "unverified")
      expect(adapterEl).toHaveTextContent("unverified")
      expect(adapterEl).not.toHaveTextContent("enabled and healthy")
      expect(screen.getByTestId("delegation-readiness-recovery")).toHaveTextContent(
        "1 stalled inbound job"
      )
      expect(screen.getByTestId("delegation-readiness-item-target")).toHaveAttribute(
        "data-status",
        "missing"
      )
      expect(screen.getByTestId("delegation-readiness-item-credential:lark")).toHaveAttribute(
        "data-status",
        "missing"
      )
      expect(screen.getByTestId("delegation-readiness-item-mcp:mcp_unverified")).toHaveAttribute(
        "data-status",
        "unverified"
      )
    })
  })

  // D09: a read that failed said that no message was stalled.
  it("does not say that nothing is stalled when the Host could not be asked", async () => {
    const restore = __setInboxWriteRouteDepsForTests({
      isRemoteHostActive: () => true,
      hasConnectorRuntime: () => false,
    })
    try {
      render(
        <ConversationOverrideForm
          adapterId="lark-1"
          conversationKey="lark:lark-1:oc_delegate"
          sessionId="s_delegate"
          initialRow={{
            id: "co_del",
            conversationKey: "lark:lark-1:oc_delegate",
            sessionId: "s_delegate",
            mode: "auto",
            autonomy: "act",
            engagement: "background",
            createdAt: 1,
            updatedAt: 1,
          }}
        />
      )
      const recovery = await screen.findByTestId("delegation-readiness-recovery")
      await waitFor(() =>
        expect(recovery).toHaveTextContent(/not read. Stalled inbound jobs may be waiting/)
      )
    } finally {
      restore()
    }
  })

  it("shows adapter healthy and MCP tools ready only when live heartbeat and discovered cache exist (F9)", async () => {
    const now = Date.now()
    await getDb().adapterInstances.put({
      id: "lark-healthy",
      type: "lark",
      displayName: "Healthy Bot",
      enabled: true,
      settings: {},
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await getDb().connectorHeartbeats.put({
      id: "hb_healthy_1",
      adapterId: "lark-healthy",
      kind: "adapter.heartbeat",
      at: now - 5_000,
      fields: { state: "running" },
    } as never)
    await getDb().mcpServers.put({
      id: "mcp_gcal_ready",
      name: "gcal",
      displayName: "Google Calendar",
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 0,
      origin: "manual",
      trust: { state: "trusted" },
      transport: "stdio",
      config: { command: "npx", args: ["-y", "gcal-mcp"] },
      enabled: true,
      appsEnabled: {},
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await getDb().mcpCapabilityCache.put({
      id: "mcp_gcal_ready:fp1",
      serverId: "mcp_gcal_ready",
      fingerprint: "fp1",
      tools: [{ name: "list_events" }, { name: "get_event" }],
      resources: [],
      prompts: [],
      updatedAt: now - 1_000,
      expiresAt: now + 60_000,
    } as never)
    provide("openai", "gpt-5")

    render(
      <ConversationOverrideForm
        adapterId="lark-healthy"
        conversationKey="lark:lark-healthy:oc_ready"
        sessionId="s_ready"
        initialRow={{
          id: "co_ready",
          conversationKey: "lark:lark-healthy:oc_ready",
          sessionId: "s_ready",
          mode: "auto",
          autonomy: "act",
          engagement: "background",
          providerOverride: "openai",
          modelOverride: "gpt-5",
          createdAt: 1,
          updatedAt: 1,
        }}
      />
    )

    await waitFor(() => {
      const adapterEl = screen.getByTestId("delegation-readiness-adapter")
      expect(adapterEl).toHaveAttribute("data-status", "ready")
      expect(adapterEl).toHaveTextContent("enabled and healthy")
      const mcpEl = screen.getByTestId("delegation-readiness-item-mcp:mcp_gcal_ready")
      expect(mcpEl).toHaveAttribute("data-status", "ready")
      expect(mcpEl).toHaveTextContent("2 tools verified")
      const targetEl = screen.getByTestId("delegation-readiness-item-target")
      expect(targetEl).toHaveAttribute("data-status", "ready")
    })
    // The conversation runs on OpenAI, so without its key nothing can answer.
    act(() => useSettingsStore.setState({ settings: { providerSettings: {} } as never }))
    await waitFor(() =>
      expect(screen.getByTestId("delegation-readiness-item-target")).toHaveAttribute(
        "data-status",
        "missing"
      )
    )
  })

  it("persists per-group auto-speak filters and QQ developer-admin 50-reply opt-in (QQ-02, QQ-08)", async () => {
    const onDone = jest.fn()
    renderForm(
      <ConversationOverrideForm
        adapterId="qq-1"
        conversationKey="qq-official:qq-1:GO_ADMIN"
        sessionId="s_qq_group"
        onDone={onDone}
      />
    )
    fireEvent.click(screen.getByTestId("conv-override-auto-speak-enabled"))
    fireEvent.change(screen.getByTestId("conv-override-auto-speak-min-chars"), {
      target: { value: "6" },
    })
    fireEvent.change(screen.getByTestId("conv-override-auto-speak-cooldown"), {
      target: { value: "45" },
    })
    fireEvent.change(screen.getByTestId("conv-override-auto-speak-max-per-min"), {
      target: { value: "2" },
    })
    fireEvent.change(screen.getByTestId("conv-override-auto-speak-allow"), {
      target: { value: "deploy, alert" },
    })
    fireEvent.change(screen.getByTestId("conv-override-auto-speak-block"), {
      target: { value: "spam" },
    })
    fireEvent.click(screen.getByTestId("conv-override-qq-dev-admin"))
    fireEvent.click(screen.getByTestId("conv-override-save"))

    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const persisted = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals("qq-official:qq-1:GO_ADMIN")
      .first()
    expect(persisted?.qqDeveloperAdminGroup).toBe(true)
    expect(persisted?.groupAutoSpeak).toEqual({
      enabled: true,
      ignoreBots: true,
      minChars: 6,
      cooldownSecs: 45,
      maxPerMinute: 2,
      allowKeywords: ["deploy", "alert"],
      blockKeywords: ["spam"],
    })
  })

  it("lets operators explicitly confirm and unlink cross-app QQ union_group_openid peer groups (QQ-12)", async () => {
    const keyA = "qq-official:qq-a:GO_A"
    const keyB = "qq-official:qq-b:GO_B"
    await getDb().connectorConversationStates.bulkPut([
      {
        conversationKey: keyA,
        adapterId: "qq-a",
        qqUnionGroupOpenId: "UNION_UI_1",
        deliveryTarget: {
          address: {
            conversationKey: keyA,
            platform: "qq-official",
            adapterId: "qq-a",
            scopeKind: "group",
            containerId: "GO_A",
          },
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-a",
            scene: "group",
            sceneId: "GO_A",
            unionGroupOpenId: "UNION_UI_1",
          },
          refreshedAt: 100,
        },
        deliveryReadiness: "all_messages_verified",
        activationStatus: "active",
        createdAt: 100,
        updatedAt: 100,
      },
      {
        conversationKey: keyB,
        adapterId: "qq-b",
        qqUnionGroupOpenId: "UNION_UI_1",
        deliveryTarget: {
          address: {
            conversationKey: keyB,
            platform: "qq-official",
            adapterId: "qq-b",
            scopeKind: "group",
            containerId: "GO_B",
          },
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-b",
            scene: "group",
            sceneId: "GO_B",
            unionGroupOpenId: "UNION_UI_1",
          },
          refreshedAt: 100,
        },
        deliveryReadiness: "all_messages_verified",
        activationStatus: "active",
        createdAt: 100,
        updatedAt: 100,
      },
    ])

    renderForm(
      <ConversationOverrideForm adapterId="qq-a" conversationKey={keyA} sessionId="s_qq_a" />
    )

    const candidateRow = await screen.findByTestId(`qq-group-link-candidate-${keyB}`)
    fireEvent.click(within(candidateRow).getByRole("button", { name: /confirm link/i }))

    const confirmedRow = await screen.findByTestId(`qq-group-link-confirmed-${keyB}`)
    expect(confirmedRow).toBeInTheDocument()

    fireEvent.click(within(confirmedRow).getByRole("button", { name: /unlink/i }))
    await waitFor(() =>
      expect(screen.queryByTestId(`qq-group-link-confirmed-${keyB}`)).not.toBeInTheDocument()
    )
    expect(await screen.findByTestId(`qq-group-link-candidate-${keyB}`)).toBeInTheDocument()
  })
})
