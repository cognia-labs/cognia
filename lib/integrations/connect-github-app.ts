/** Connecting one installation of a GitHub App, whichever way it came to be known here. */
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { updateIntegrationAccount } from "@/lib/db/integrations"
import { signInToGithubAppAccount, unverifiedGithubAppAccount } from "./github-account-upgrade"
import { connectGithubApp, type ConnectGithubAppInput } from "./github-app"
import type { GithubAppDeps } from "./github-app-client"
import { joinGithubAppEndpoint } from "./github-app-endpoint"

export interface ConnectedGithubApp {
  account: IntegrationAccountRow
  /** `restored`: an account of an earlier version goes on with this key. */
  outcome: "connected" | "keyReplaced" | "restored"
}

export async function connectGithubAppAccount(
  input: ConnectGithubAppInput,
  deps: GithubAppDeps = {}
): Promise<ConnectedGithubApp> {
  const { pluginId, installationId, host, dedicatedAppConfirmed } = input
  // One installation is one account: its events go to whichever is found first.
  const earlier = await unverifiedGithubAppAccount(pluginId, installationId, host)
  if (!earlier) {
    const { account, outcome } = await connectGithubApp(input, deps)
    return { account: await joinGithubAppEndpoint(account), outcome }
  }
  const signedIn = await signInToGithubAppAccount(earlier.id, input, deps)
  const account = dedicatedAppConfirmed
    ? await updateIntegrationAccount(pluginId, signedIn.id, { dedicatedAppConfirmed })
    : signedIn
  return { account: await joinGithubAppEndpoint(account), outcome: "restored" }
}
