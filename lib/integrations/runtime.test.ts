jest.mock("@/lib/external-services/sync/runtime", () => ({
  installExternalSyncRuntime: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/external-services/sync/renewal", () => ({
  syncExternalSyncRenewalSchedule: jest.fn(async () => {}),
}))
import { installExternalSyncRuntime } from "@/lib/external-services/sync/runtime"
import { syncExternalSyncRenewalSchedule } from "@/lib/external-services/sync/renewal"
import { startIntegrationRuntime } from "./runtime"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { startLarkHostAuth } from "@/lib/auth-providers/feishu/host-auth"
import { startGoogleHostAuth } from "@/lib/auth-providers/google/host-auth"
jest.mock("@/lib/auth-providers/google/host-auth", () => ({
  startGoogleHostAuth: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/auth-providers/feishu/host-auth", () => ({
  startLarkHostAuth: jest.fn(() => jest.fn()),
}))

const drainIntegrationActionJobs = jest.fn()
const pruneIntegrationRetention = jest.fn()
const disposeIngress = jest.fn()
const installIntegrationIngressRuntime = jest.fn()
const disposeGithubAuth = jest.fn()
const registerGithubIntegrationAuthProviders: jest.Mock = jest.fn(() => disposeGithubAuth)
const reconcileGithubAppDeliveries = jest.fn()
const finishGithubWebhookChanges = jest.fn()
const recoverIntegrationEventProjections = jest.fn()

const sweepAccessTeardowns = jest.fn()
const upgradeGithubAccounts = jest.fn()
const onIntegrationPluginReady = jest.fn(async (..._args: unknown[]) => {})
const stopWatchingPlugins = jest.fn()
const onIntegrationAccountsReprojected = jest.fn((..._args: unknown[]) => stopWatchingPlugins)
const withdrawBackupAccounts = jest.fn()
const provideGithubBackupAccounts = jest.fn((..._args: unknown[]) => withdrawBackupAccounts)
const listRegisteredIntegrationEntries = jest.fn((): { pluginId: string }[] => [])
const publishGithubCredentialClaims = jest.fn(async (..._args: unknown[]) => {})

jest.mock("@/lib/external-services/access-teardown", () => ({
  sweepAccessTeardowns: (...args: unknown[]) => sweepAccessTeardowns(...args),
}))
jest.mock("./action-runner", () => ({
  drainIntegrationActionJobs: (...args: unknown[]) => drainIntegrationActionJobs(...args),
}))
jest.mock("@/lib/db/integrations", () => ({
  pruneIntegrationRetention: (...args: unknown[]) => pruneIntegrationRetention(...args),
  onIntegrationAccountsReprojected: (...args: unknown[]) =>
    onIntegrationAccountsReprojected(...args),
}))
jest.mock("@/lib/data/destinations/config", () => ({
  provideGithubBackupAccounts: (...args: unknown[]) => provideGithubBackupAccounts(...args),
}))
jest.mock("./github-backup", () => ({ openGithubBackupAccount: "open" }))
jest.mock("./registry", () => ({
  listRegisteredIntegrationEntries: () => listRegisteredIntegrationEntries(),
}))
jest.mock("./ingress-client", () => ({
  installIntegrationIngressRuntime: (...args: unknown[]) =>
    installIntegrationIngressRuntime(...args),
}))
jest.mock("./github-auth", () => ({
  registerGithubIntegrationAuthProviders: (...args: unknown[]) =>
    registerGithubIntegrationAuthProviders(...args),
}))
jest.mock("./github-account-upgrade", () => ({
  upgradeGithubAccounts: (...args: unknown[]) => upgradeGithubAccounts(...args),
  onIntegrationPluginReady: (...args: unknown[]) => onIntegrationPluginReady(...args),
}))
jest.mock("@/lib/credentials/github-credential-claims", () => ({
  publishGithubCredentialClaims: (...args: unknown[]) => publishGithubCredentialClaims(...args),
}))
jest.mock("./github-delivery-recovery", () => ({
  reconcileGithubAppDeliveries: (...args: unknown[]) => reconcileGithubAppDeliveries(...args),
}))
jest.mock("./github-webhook", () => ({
  finishGithubWebhookChanges: (...args: unknown[]) => finishGithubWebhookChanges(...args),
}))
jest.mock("./events", () => ({
  recoverIntegrationEventProjections: (...args: unknown[]) =>
    recoverIntegrationEventProjections(...args),
}))
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchDiagnostic: jest.fn(),
}))

describe("Integration runtime", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    drainIntegrationActionJobs.mockReset().mockResolvedValue(undefined)
    pruneIntegrationRetention.mockReset().mockResolvedValue(undefined)
    disposeIngress.mockReset()
    disposeGithubAuth.mockReset()
    registerGithubIntegrationAuthProviders.mockClear()
    reconcileGithubAppDeliveries.mockReset().mockResolvedValue(undefined)
    finishGithubWebhookChanges.mockReset().mockResolvedValue(undefined)
    installIntegrationIngressRuntime.mockReset().mockReturnValue(disposeIngress)
    sweepAccessTeardowns.mockReset().mockResolvedValue(undefined)
    upgradeGithubAccounts.mockReset().mockResolvedValue(undefined)
    recoverIntegrationEventProjections.mockReset().mockResolvedValue(0)
    jest.mocked(dispatchDiagnostic).mockReset()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it("starts the shared action, retention, and ingress loops and disposes them", async () => {
    const dispose = await startIntegrationRuntime()
    expect(drainIntegrationActionJobs).toHaveBeenCalledTimes(1)
    expect(pruneIntegrationRetention).toHaveBeenCalledTimes(1)
    expect(installExternalSyncRuntime).toHaveBeenCalled()
    expect(syncExternalSyncRenewalSchedule).toHaveBeenCalled()
    expect(installIntegrationIngressRuntime).toHaveBeenCalledTimes(1)
    expect(registerGithubIntegrationAuthProviders).toHaveBeenCalledTimes(1)
    expect(startLarkHostAuth).toHaveBeenCalled()
    expect(startGoogleHostAuth).toHaveBeenCalled()
    expect(publishGithubCredentialClaims).toHaveBeenCalledTimes(1)
    expect(reconcileGithubAppDeliveries).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(30_000)
    expect(drainIntegrationActionJobs).toHaveBeenCalledTimes(2)

    jest.advanceTimersByTime(15 * 60_000 - 30_000)
    expect(reconcileGithubAppDeliveries).toHaveBeenCalledTimes(2)
    // A webhook change a restart interrupted, now and on every round.
    expect(finishGithubWebhookChanges).toHaveBeenCalledTimes(2)

    // Retries what a removal still owes, now that its auth providers exist.
    expect(sweepAccessTeardowns).toHaveBeenCalledTimes(1 + 3)

    dispose()
    jest.advanceTimersByTime(24 * 60 * 60 * 1000)
    expect(pruneIntegrationRetention).toHaveBeenCalledTimes(1)
    expect(jest.mocked(installExternalSyncRuntime).mock.results.at(-1)!.value).toHaveBeenCalled()
    expect(disposeIngress).toHaveBeenCalledTimes(1)
    expect(disposeGithubAuth).toHaveBeenCalledTimes(1)
    expect(jest.mocked(startLarkHostAuth).mock.results.at(-1)!.value).toHaveBeenCalled()
    expect(jest.mocked(startGoogleHostAuth).mock.results.at(-1)!.value).toHaveBeenCalled()
  })

  it("looks after the accounts of each plugin as it starts, and of those already running", async () => {
    for (const mock of [onIntegrationPluginReady, stopWatchingPlugins, withdrawBackupAccounts])
      mock.mockClear()
    listRegisteredIntegrationEntries.mockReturnValueOnce([
      { pluginId: "early" },
      { pluginId: "early" },
    ])
    const dispose = await startIntegrationRuntime()
    expect(onIntegrationPluginReady.mock.calls).toEqual([["early"]])
    const [ready] = onIntegrationAccountsReprojected.mock.lastCall as [(id: string) => unknown]
    await ready("late")
    expect(onIntegrationPluginReady).toHaveBeenLastCalledWith("late")
    expect(provideGithubBackupAccounts).toHaveBeenCalledWith("open")
    dispose()
    expect(stopWatchingPlugins).toHaveBeenCalledTimes(1)
    expect(withdrawBackupAccounts).toHaveBeenCalledTimes(1)
  })

  it("checks earlier GitHub accounts, at first only those whose plugin runs", async () => {
    const dispose = await startIntegrationRuntime()
    expect(registerGithubIntegrationAuthProviders.mock.invocationCallOrder[0]).toBeLessThan(
      upgradeGithubAccounts.mock.invocationCallOrder[0]
    )
    jest.advanceTimersByTime(10 * 60_000)
    expect(upgradeGithubAccounts.mock.calls).toEqual([
      [{ waitForPlugins: true }],
      [{ waitForPlugins: false }],
      [{ waitForPlugins: false }],
    ])
    dispose()
  })

  it("recovers unfinished event projections at startup and on every sweep", async () => {
    const dispose = await startIntegrationRuntime()
    expect(recoverIntegrationEventProjections).toHaveBeenCalledTimes(1)
    // Receiving comes first.
    expect(installIntegrationIngressRuntime.mock.invocationCallOrder[0]).toBeLessThan(
      recoverIntegrationEventProjections.mock.invocationCallOrder[0]
    )

    recoverIntegrationEventProjections.mockRejectedValueOnce(new Error("db closed"))
    await jest.advanceTimersByTimeAsync(30_000)
    expect(recoverIntegrationEventProjections).toHaveBeenCalledTimes(2)
    expect(dispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "db closed",
        meta: { extra: { stage: "projection-recovery" } },
      }),
      { kind: "background" },
      { unverifiedReason: "integration action/projection error has no retained producer" }
    )

    dispose()
    await jest.advanceTimersByTimeAsync(5 * 30_000)
    expect(recoverIntegrationEventProjections).toHaveBeenCalledTimes(2)
  })

  it("reports recurring job failures without leaving an unhandled rejection", async () => {
    const dispose = await startIntegrationRuntime()
    drainIntegrationActionJobs.mockRejectedValueOnce(new Error("action drain failed"))

    await jest.advanceTimersByTimeAsync(30_000)

    expect(dispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "serverError",
        source: "connector",
        message: "action drain failed",
        meta: { extra: { stage: "action-drain" } },
      }),
      { kind: "background" },
      { unverifiedReason: "integration action/projection error has no retained producer" }
    )
    dispose()
  })

  it("reports non-Error retention failures with their recurring stage", async () => {
    const dispose = await startIntegrationRuntime()
    pruneIntegrationRetention.mockRejectedValueOnce("retention unavailable")

    await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)

    expect(dispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "serverError",
        source: "connector",
        message: "retention unavailable",
        meta: { extra: { stage: "retention-prune" } },
      }),
      { kind: "background" },
      { hostOrigin: "background-service" }
    )
    dispose()
  })

  it("waits for no remote call before it receives events and starts its timers", async () => {
    const never = () => new Promise(() => undefined)
    reconcileGithubAppDeliveries.mockImplementation(never)
    drainIntegrationActionJobs.mockImplementationOnce(never)
    pruneIntegrationRetention.mockImplementation(never)
    jest.mocked(syncExternalSyncRenewalSchedule).mockImplementationOnce(never as never)

    const dispose = await startIntegrationRuntime()
    expect(installIntegrationIngressRuntime.mock.invocationCallOrder[0]).toBeLessThan(
      reconcileGithubAppDeliveries.mock.invocationCallOrder[0]
    )
    expect(recoverIntegrationEventProjections).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(30_000)
    // A first round that hangs does not hold up the next one.
    expect(drainIntegrationActionJobs).toHaveBeenCalledTimes(2)
    expect(recoverIntegrationEventProjections).toHaveBeenCalledTimes(2)
    dispose()
  })

  it("isolates startup failures and still installs recurring recovery", async () => {
    reconcileGithubAppDeliveries.mockRejectedValueOnce(new Error("GitHub unavailable"))
    drainIntegrationActionJobs.mockRejectedValueOnce(new Error("queue unavailable"))

    const dispose = await startIntegrationRuntime()
    await jest.advanceTimersByTimeAsync(0)

    for (const [message, stage] of [
      ["GitHub unavailable", "github-delivery-reconciliation"],
      ["queue unavailable", "action-drain"],
    ]) {
      expect(dispatchDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ message, meta: { extra: { stage } } }),
        { kind: "background" },
        expect.anything()
      )
    }
    await jest.advanceTimersByTimeAsync(15 * 60_000)
    expect(reconcileGithubAppDeliveries).toHaveBeenCalledTimes(2)
    dispose()
    expect(disposeGithubAuth).toHaveBeenCalledTimes(1)
  })
})
