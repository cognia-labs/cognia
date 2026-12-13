import { TELEMETRY_EVENT_CATALOG, validateTelemetryEventAttributes } from "./catalog"
import { isContentAttributeName } from "@/lib/telemetry/posthog-product"

it("registers every supported behavior event name", () => {
  expect(Object.keys(TELEMETRY_EVENT_CATALOG).sort()).toEqual([
    "agent.execution.resolved",
    "agent.teammate.completed",
    "agent.teammate.failed",
    "agent.teammate.started",
    "app.boot.measured",
    "app.command.executed",
    "app.launched",
    "app.plugin.installed",
    "app.pwa.install.accepted",
    "app.pwa.install.dismissed",
    "app.pwa.install.shown",
    "app.pwa.installed",
    "app.screen.viewed",
    "app.search.activated",
    "app.search.opened",
    "app.view.ready",
    "app.web_vital",
    "app.web_vital_visit",
    "chat.list.created",
    "chat.list.filtered",
    "chat.list.layout.changed",
    "chat.list.opened",
    "chat.list.reordered",
    "chat.list.row.action",
    "chat.list.searched",
    "chat.list.section.toggled",
    "chat.list.view.changed",
    "chat.message.sent",
    "chat.reference.jumped",
    "chat.reference.queue_settled",
    "chat.reference.searched",
    "chat.reference.sent",
    "chat.reference.staged",
    "chat.reference.stale_shown",
    "chat.turn.completed",
    "chat.turn.failed",
    "chat.turn.measured",
    "connector.message.received",
    "connector.message.sent",
    "right_panel.action.completed",
    "right_panel.attempt.settled",
    "right_panel.attempt.started",
    "right_panel.continuity.recorded",
    "right_panel.entry.exposed",
    "right_panel.recovery.settled",
    "right_panel.recovery.started",
    "settings.change.settled",
    "settings.control.focused",
    "settings.maintenance.completed",
    "settings.provider.setup.completed",
    "settings.provider.setup.started",
    "settings.provider.setup.tested",
    "settings.search.abandoned",
    "settings.search.completed",
    "settings.section.viewed",
    "support.diagnostics.consent.changed",
    "support.feedback.draft.exported",
    "support.feedback.draft.opened",
    "support.session.opened",
    "telemetry.posthog.test",
    "telemetry.preference.changed",
    "voice.connection.ready",
    "voice.error",
    "voice.first-audible-audio",
    "voice.first-audio",
    "voice.interrupted",
    "voice.reconnect",
    "voice.tool.completed",
    "workflow.run.cancelled",
    "workflow.run.completed",
    "workflow.run.failed",
    "workflow.run.started",
  ])
  expect(TELEMETRY_EVENT_CATALOG).not.toHaveProperty("agent.execution.shadow")
})

it("keeps every catalog attribute free from PostHog's content-attribute stripping (#29)", () => {
  const stripped: string[] = []
  for (const [eventName, def] of Object.entries(TELEMETRY_EVENT_CATALOG)) {
    for (const attrKey of Object.keys(def.attributes)) {
      if (isContentAttributeName(attrKey)) stripped.push(`${eventName}.${attrKey}`)
    }
  }
  expect(stripped).toEqual([])
})

it("rejects undeclared attributes and invalid enum values at runtime (#28)", () => {
  expect(validateTelemetryEventAttributes("app.screen.viewed", { route: "/" })).toEqual({
    route: "/",
  })
  expect(
    validateTelemetryEventAttributes("app.screen.viewed", { route: "/", title: "Secret" })
  ).toBeNull()
  expect(validateTelemetryEventAttributes("chat.list.view.changed", { view: "deleted" })).toBeNull()
})

it("accepts the live band's row actions (ADR-0270 §4)", () => {
  for (const action of ["snooze", "unsnooze", "mark-handled"]) {
    expect(
      validateTelemetryEventAttributes("chat.list.row.action", { action, count: 1, bulk: false })
    ).toEqual({ action, count: 1, bulk: false })
  }
  expect(
    validateTelemetryEventAttributes("chat.list.row.action", {
      action: "nap",
      count: 1,
      bulk: false,
    })
  ).toBeNull()
})
