import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import {
  companionConfigSecureStorage,
  hostCalls,
  mockV2BaseUrl,
  provisionMockCompanionConfig,
  setPairedPhoneOnline,
  waitForPairedHost,
} from "./companion-fixture"

// One offline queue per domain. lib/db/mobile-outbound-types.test.ts checks
// these commands against the Host plane and documents the receipt-based exclusions.
const COMMAND_KINDS = [
  ["Session state", ["session_mark_read", "session_mark_unread", "session_set_attention"]],
  [
    "Inbox and connectors",
    [
      "connector_send",
      "connector_approve_draft",
      "connector_reject_draft",
      "connector_enqueue_outbound",
      "conversation_overrides_update",
    ],
  ],
  [
    "Workflow triggers and edits",
    [
      "workflow_trigger_manual",
      "workflow_create",
      "workflow_update",
      "workflow_delete",
      "workflow_folder_upsert",
      "workflow_folder_delete",
      "workflow_schedule_pause",
      "workflow_schedule_resume",
    ],
  ],
  [
    "Bots and execution",
    ["bot_trigger_set_armed", "bot_run_manual", "bot_delivery_replay", "execution_run_create"],
  ],
  [
    "Twin sources and reviews",
    [
      "twin_ingest_source",
      "twin_source_create",
      "twin_source_update",
      "twin_source_delete",
      "twin_draft_review",
    ],
  ],
  [
    "Characters and skills",
    ["character_upsert", "character_delete", "character_bind_twin", "skill_set_enabled"],
  ],
  [
    "Plugins, MCP and settings",
    [
      "plugin_set_enabled",
      "plugin_cogset_activate",
      "plugin_install_origin_record",
      "mcp_set_enabled",
      "mcp_set_tool_rules",
      "adapter_update_policy",
      "app_settings_update",
    ],
  ],
  [
    "Issues and memory",
    ["issue_apply_action", "issue_create", "memory_update", "memory_mutate", "memory_forget"],
  ],
  [
    "External agents",
    [
      "external_agent_update",
      "external_agent_config_create",
      "external_agent_config_delete",
      "external_agent_config_duplicate",
      "external_agent_config_reconcile",
      "external_agent_config_update",
    ],
  ],
] as const

async function queueRows(page: Page, ids: string[]) {
  return page.evaluate(async (jobIds) => {
    const rows = await window.__cogniaReadMobileOutbound!()
    return rows
      .filter((row) => jobIds.includes(row.id))
      .map(({ command, status, idempotencyKey }) => ({ command, status, idempotencyKey }))
  }, ids)
}

test.describe("mobile — outbound queue", () => {
  test.beforeEach(async ({ page }) => {
    // Start already paired. Pairing in place after a reset would leave the app
    // with plugins whose stored state the reset has just deleted.
    const companionConfig = await provisionMockCompanionConfig(
      mockV2BaseUrl(),
      `e2e-outbound-queue-${crypto.randomUUID()}`
    )
    await injectCapacitor(page, {
      network: { connected: false, connectionType: "none" },
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired")
    // The app moves to the Host's own database as it starts. A command queued
    // before that has finished stays behind in the other one and is never sent.
    await waitForPairedHost(page)
    // The queue sends whenever the Host answers, whatever the network plugin
    // reports, so the page itself has to be cut off.
    await page.context().setOffline(true)
  })

  for (const [domain, commands] of COMMAND_KINDS) {
    test(`@critical ${domain} drain after reconnect`, async ({ page }) => {
      const ids = await page.evaluate(async (batch) => {
        const enqueue = window.__cogniaEnqueueOutbound
        if (!enqueue) throw new Error("Outbound queue bridge unavailable")
        return Promise.all(batch.map((command) => enqueue({ command, payload: { e2e: true } })))
      }, commands)
      expect(new Set(ids).size).toBe(commands.length)

      const states = async () =>
        Object.fromEntries(
          (await queueRows(page, ids)).map(({ command, status }) => [command, status])
        )
      const expected = (state: string) =>
        Object.fromEntries(commands.map((command) => [command, state]))
      await expect.poll(states).toEqual(expected("pending"))
      const queued = await queueRows(page, ids)
      const keys = new Set(queued.map((row) => row.idempotencyKey))
      expect(keys.size).toBe(commands.length)
      expect(
        (await hostCalls()).filter((call) => call.idempotencyKey && keys.has(call.idempotencyKey))
      ).toEqual([])

      await setPairedPhoneOnline(page, true)

      await expect.poll(states).toEqual(expected("sent"))
      const calls = await hostCalls()
      for (const row of queued) {
        await test.step(`Host received ${row.command} once with the queued idempotency key`, async () => {
          expect(calls.filter((call) => call.idempotencyKey === row.idempotencyKey)).toEqual([
            {
              command: row.command,
              body: expect.objectContaining({ e2e: true }),
              idempotencyKey: row.idempotencyKey,
            },
          ])
        })
      }
    })
  }
})
