import { defineHostModule } from "@/lib/modules/define"

// The Bot control plane (ADR-0174): installed bots, their triggers, the
// durable delivery queue and the four executors (agent turn, workflow, squad,
// host step), the console, the installation lifecycle a paired device drives
// through the host, and the directed messages between Bots and Squads
// (ADR-0278; they live here because this module may use squads and not the
// other way round). The IM connectors and the workflow plane hand it
// their events through the `bot-dispatch` port, because the executors drive
// both of them (and squads): a direct import back would close a cycle.
export default defineHostModule({
  id: "bot",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  owns: ["lib/db/peer-messages.ts"],
  // Who may contact whom, and every directed message with its receipt (v288).
  tables: ["peerRoutes", "peerMessages"],
  // What the runtime, the executors and the console build on (G4 checks this
  // equals what they import).
  dependsOn: [
    "ai",
    "agent",
    "agent-runs",
    "connectors",
    "integrations",
    "outbound",
    "remote-host",
    "share",
    "squads",
    "usage",
    "workflow",
  ],
  // What other modules may import: the run controls, who an event reaches, the
  // integration event source, a run's cost for the run detail, and the installation catalog and
  // lifecycle a Host migration moves bots with.
  api: [
    "lib/bot/console/catalog.ts",
    "lib/bot/control-writes/lifecycle-host.ts",
    "lib/bot/control-writes/lifecycle.ts",
    "lib/bot/events/dispatch.ts",
    "lib/bot/events/router.ts",
    "lib/bot/installed-bot.ts",
    "lib/bot/runtime/run-cost.ts",
    "lib/bot/runtime/run.ts",
    "lib/bot/sources/integration-event.ts",
  ],
  provides: [
    // Inbound IM messages, desktop events and finished runs reach the bots,
    // and a cancelled conversation's deliveries are cancelled, through it.
    { port: "bot-dispatch", load: () => import("./ports/bot-dispatch") },
  ],
  // Reaching another Bot or Squad (`./peer/tools.ts`), offered only to a run
  // whose party a person connected. That route, and the approval it may still
  // ask for, are the consent, so the tier allows the calls.
  tools: {
    declare: {
      peer_list: { consent: "allow", effect: "read" },
      peer_send: { consent: "allow", effect: "write", cancellable: false },
      peer_check: { consent: "allow", effect: "read" },
    },
    load: () => import("./peer/tools"),
  },
  // The companion pulls of the installations, the deliveries and the
  // definitions a paired device's `/bots` renders.
  syncHandlers: {
    tables: ["botInstallations", "botEventDeliveries", "botDefinitions"],
    load: () => import("./sync/sync-handlers"),
  },
})
