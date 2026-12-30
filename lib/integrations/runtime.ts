import {
  explicitHostPersonalSinkContext,
  unverifiedPersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { sweepAccessTeardowns } from "@/lib/external-services/access-teardown"
import { installExternalSyncRuntime } from "@/lib/external-services/sync/runtime"
import { syncExternalSyncRenewalSchedule } from "@/lib/external-services/sync/renewal"
import { createDiagnostic } from "@cognia/diagnostics"
import { publishGithubCredentialClaims } from "@/lib/credentials/github-credential-claims"
import { provideGithubBackupAccounts } from "@/lib/data/destinations/config"
import { onIntegrationAccountsReprojected, pruneIntegrationRetention } from "@/lib/db/integrations"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import {
  isPluginRuntimeStarting,
  subscribePluginRuntimeReady,
} from "@/lib/plugin/lifecycle/runtime-state"
import { drainIntegrationActionJobs } from "./action-runner"
import { installIntegrationIngressRuntime } from "./ingress-client"
import { onIntegrationPluginReady, upgradeGithubAccounts } from "./github-account-upgrade"
import { openGithubBackupAccount } from "./github-backup"
import { registerGithubIntegrationAuthProviders } from "./github-auth"
import { reconcileGithubAppDeliveries } from "./github-delivery-recovery"
import { finishGithubWebhookChanges } from "./github-webhook"
import { recoverIntegrationEventProjections } from "./events"
import { listRegisteredIntegrationEntries } from "./registry"
import { startLarkHostAuth } from "@/lib/auth-providers/feishu/host-auth"
import { startGoogleHostAuth } from "@/lib/auth-providers/google/host-auth"

const ACTION_DRAIN_INTERVAL_MS = 30_000
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
const GITHUB_RECONCILIATION_INTERVAL_MS = 15 * 60 * 1000
const PROJECTION_RECOVERY_INTERVAL_MS = 30_000

/** How soon an account that could not be checked for want of a network is tried again. */
const GITHUB_ACCOUNT_CHECK_INTERVAL_MS = 5 * 60 * 1000

/** How often the Host tries again what it still owes on a removal. */
const TEARDOWN_INTERVAL_MS = 5 * 60 * 1000

type RuntimeStage =
  | "action-drain"
  | "retention-prune"
  | "github-delivery-reconciliation"
  | "github-webhook-change"
  | "github-account-check"
  | "github-credential-claims"
  | "access-teardown"
  | "sync-renewal-install"
  | "projection-recovery"

/** Stages that only touch Host lifecycle state; the others may carry run output. */
const HOST_STAGES: ReadonlySet<RuntimeStage> = new Set([
  "retention-prune",
  "access-teardown",
  "sync-renewal-install",
  "github-delivery-reconciliation",
  "github-webhook-change",
  "github-account-check",
  "github-credential-claims",
])

function reportRuntimeFailure(stage: RuntimeStage, error: unknown): void {
  dispatchDiagnostic(
    createDiagnostic("serverError", {
      source: "connector",
      message: error instanceof Error ? error.message : String(error),
      meta: { extra: { stage } },
    }),
    { kind: "background" },
    HOST_STAGES.has(stage)
      ? explicitHostPersonalSinkContext("background-service")
      : unverifiedPersonalSinkContext(
          "integration action/projection error has no retained producer"
        )
  )
}

/**
 * Start receiving first, then let everything else run beside it. Each job runs
 * once now and then on its own timer, and nothing waits for any of them, so a
 * remote call that never answers holds up neither the others nor new events.
 */
export async function startIntegrationRuntime(): Promise<() => void> {
  const disposers: Array<() => void> = [
    registerGithubIntegrationAuthProviders(),
    startLarkHostAuth(),
    startGoogleHostAuth(),
    installIntegrationIngressRuntime(),
    installExternalSyncRuntime(),
    provideGithubBackupAccounts(openGithubBackupAccount),
    onIntegrationAccountsReprojected(onIntegrationPluginReady),
  ]
  // Plugins that were quicker than this.
  for (const pluginId of new Set(listRegisteredIntegrationEntries().map((entry) => entry.pluginId)))
    void onIntegrationPluginReady(pluginId)
  const run = (stage: RuntimeStage, task: () => Promise<unknown>) =>
    task().catch((error) => reportRuntimeFailure(stage, error))
  const every = (intervalMs: number, stage: RuntimeStage, task: () => Promise<unknown>) => {
    void run(stage, task)
    const timer = globalThis.setInterval(() => void run(stage, task), intervalMs)
    disposers.unshift(() => globalThis.clearInterval(timer))
  }
  // An event whose projections a crash or a throwing consumer left unfinished.
  every(PROJECTION_RECOVERY_INTERVAL_MS, "projection-recovery", recoverIntegrationEventProjections)
  // Here as well as at start-up: the auth providers a removal needs exist now.
  every(TEARDOWN_INTERVAL_MS, "access-teardown", sweepAccessTeardowns)
  every(RETENTION_INTERVAL_MS, "retention-prune", pruneIntegrationRetention)
  disposers.unshift(
    subscribePluginRuntimeReady(() => void run("action-drain", drainIntegrationActionJobs))
  )
  every(ACTION_DRAIN_INTERVAL_MS, "action-drain", async () => {
    if (!isPluginRuntimeStarting()) await drainIntegrationActionJobs()
  })
  every(
    GITHUB_RECONCILIATION_INTERVAL_MS,
    "github-delivery-reconciliation",
    reconcileGithubAppDeliveries
  )
  every(GITHUB_RECONCILIATION_INTERVAL_MS, "github-webhook-change", finishGithubWebhookChanges)
  let starting = true
  every(GITHUB_ACCOUNT_CHECK_INTERVAL_MS, "github-account-check", () => {
    const waitForPlugins = starting
    starting = false
    return upgradeGithubAccounts({ waitForPlugins })
  })
  void run("github-credential-claims", () => publishGithubCredentialClaims())
  void run("sync-renewal-install", syncExternalSyncRenewalSchedule)

  return () => {
    for (const dispose of disposers) dispose()
  }
}
