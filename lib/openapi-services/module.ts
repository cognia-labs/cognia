import { defineHostModule } from "@/lib/modules/define"

// Imported OpenAPI services (Settings → External services) in conversations and
// workflows. Importing, sign-in and the call itself belong to the external
// services subsystem (`lib/external-services/openapi/`); this module is how a
// run reaches them.
export default defineHostModule({
  id: "openapi-services",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["external-services", "workflow"],
  // Three fixed tools over whatever is imported: looking operations up sends
  // nothing, a read goes out under the run's own permission mode, and a change
  // asks a person every time and is outbound (ADR-0239).
  tools: {
    when: { hosts: ["desktop", "web", "mobile", "brain"], requires: ["session"] },
    declare: {
      openapi_operations: { consent: "allow", effect: "read" },
      openapi_read: { consent: "default", effect: "read", network: true },
      openapi_write: { consent: "per-call", effect: "outbound", network: true },
    },
    load: () => import("./agent-tools"),
  },
  workflowNodes: { load: () => import("./workflow-nodes") },
  // The APIs a workflow can call, for the step form in the workflow editor.
  provides: [{ port: "openapi-directory", load: () => import("./directory-port") }],
  runtimes: [
    {
      name: "openapi-catalog",
      criticality: "optional",
      adapters: {
        brain: { module: "./runtime", hosts: ["brain"] },
        desktop: "./runtime",
        mobile: "./runtime",
      },
    },
  ],
})
