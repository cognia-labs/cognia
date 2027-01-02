"use client"

import { listGoogleConnections } from "@/lib/auth-providers/google/host-auth"

import { useEffect, useState, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { listAuthConnections } from "@/lib/db/auth-connections"
import { listCapabilityGrants, listServiceConnections } from "@/lib/db/external-services"
import { listPlugins } from "@/lib/db/plugins"
import { loggers } from "@cognia/logging"
import { buildConnectionViews } from "@/lib/external-services/connection-view"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { listLarkConnections } from "@/lib/auth-providers/feishu/host-auth"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { useHostProfile } from "@/hooks/use-host-profile"
import {
  getAuthProviderRevision,
  listProviders,
  subscribeAuthProviders,
} from "@/lib/plugin/auth/auth-provider-registry"
import {
  getIntegrationRegistryRevision,
  listRegisteredIntegrationEntries,
  subscribeIntegrationRegistry,
} from "@/lib/integrations/registry"

/** What the account list is put together from. Each part is read on its own. */
export type AccountListPart = "feishu" | "google" | "accounts" | "access" | "plugins"

/**
 * Manager events cover status/provider changes; Dexie also observes grants and
 * plugin labels. A part that cannot be read is named in `failed`, and the rest
 * is shown: one provider's trouble must not hide every other account.
 */
export function useAuthConnections() {
  const hostProfile = useHostProfile()
  const [revision, setRevision] = useState(0)
  useEffect(() => getConnectionManager().onDidChange(() => setRevision((value) => value + 1)), [])
  const providerRevision = useSyncExternalStore(
    subscribeAuthProviders,
    getAuthProviderRevision,
    getAuthProviderRevision
  )
  const integrationRevision = useSyncExternalStore(
    subscribeIntegrationRegistry,
    getIntegrationRegistryRevision,
    getIntegrationRegistryRevision
  )
  const result = useLiveQuery(async () => {
    const failed: AccountListPart[] = []
    const read = async <T>(part: AccountListPart, load: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await load()
      } catch (error) {
        loggers.plugin.warn("Part of the account list could not be read", { part, error })
        failed.push(part)
        return []
      }
    }
    // This hook is mounted by the person's Host settings account list. Listing
    // these two also stores the accounts that the query below reads.
    if (hostProfile === "desktop") {
      await read("feishu", () => listLarkConnections({ localAuthorization: LOCAL_PERSON_RUN }))
      await read("google", () => listGoogleConnections({ localAuthorization: LOCAL_PERSON_RUN }))
    }
    const connections = await read("accounts", listAuthConnections)
    const access = await read("access", async () => {
      const projections = await listServiceConnections()
      return [{ projections, grants: await listCapabilityGrants(projections.map(({ id }) => id)) }]
    })
    const plugins = await read("plugins", listPlugins)
    return {
      rows: buildConnectionViews(
        connections,
        access[0]?.projections ?? [],
        access[0]?.grants ?? [],
        listProviders(),
        plugins,
        listRegisteredIntegrationEntries()
      ),
      failed,
    }
  }, [revision, providerRevision, integrationRevision, hostProfile])
  return {
    rows: result?.rows ?? [],
    loading: result === undefined,
    failed: result?.failed ?? [],
    retry: () => setRevision((value) => value + 1),
    providers: listProviders().filter((provider) => provider.describe),
  }
}
