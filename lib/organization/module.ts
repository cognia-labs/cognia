/**
 * Host module manifest for organization-level people and shared workspace administration.
 */

import { defineHostModule } from "@/lib/modules/define"

// Organization administration on the collaboration plane (ADR-0149 §4): the
// org's people in one place, for its owners and admins. A person with
// only an org seat and no workspace seat had nowhere to be found, because
// every org action hung off a workspace's roster; this module's settings
// section lists everyone with their org role, every workspace seat and what
// they own, and changes roles, offboards and hands the org over from there.
// A second section administers the org's shared workspaces: create,
// rename, archive (read-only), restore and retire (purged after a grace
// period). The writes are the collaboration server's, through the
// collaboration module's client; nothing here mirrors or stores membership.
export default defineHostModule({
  id: "organization",
  kind: "module",
  stage: "beta",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["collab", "workspace"],
})
