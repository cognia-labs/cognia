import { isConnectorRuntimeOwnedHere } from "@/lib/connectors/bootstrap/install-connector-runtime"
import { getRunningAdapter } from "@/lib/connectors/lifecycle"
import {
  setConnectorCommandInvoker,
  type ConnectorCommandInvoker,
  type TauriHttpRequest,
} from "@/lib/connectors/tauri/commands"
import { getDb } from "@/lib/db/schema"

const id = "e2e-telegram"
const token = "e2e-local-only"
let restore: ConnectorCommandInvoker | undefined

async function invoke<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  if (name === "connectors_runtime_lease_renew" || name === "connectors_runtime_lease_release") {
    return restore!<T>(name, args)
  }
  if (
    name === "connectors_keyring_get" &&
    args?.adapterId === id &&
    args.credential === "botToken"
  ) {
    return token as T
  }
  if (name === "connectors_http_request") {
    const req = args?.req as TauriHttpRequest
    const url = new URL(req.url)
    const prefix = `/bot${token}/`
    if (url.origin === "https://api.telegram.org" && url.pathname.startsWith(prefix)) {
      const method = url.pathname.slice(prefix.length)
      if (/^[a-zA-Z]+$/.test(method)) {
        const response = await fetch(`/__e2e/telegram/${method}${url.search}`, {
          method: req.method,
          headers: { "Content-Type": "application/json" },
          body: req.body,
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        })
        return { status: response.status, headers: {}, body: await response.text() } as T
      }
    }
  }
  throw new Error(`Blocked non-fixture connector request: ${name}`)
}

export const telegramFixture = {
  id,
  ready: isConnectorRuntimeOwnedHere,
  async start(defaultMode: "manual" | "auto") {
    if (!isConnectorRuntimeOwnedHere())
      throw new Error("This window does not own the connector runtime")
    const table = getDb().adapterInstances
    if (restore || (await table.count()))
      throw new Error("Telegram fixture needs an empty adapter list")
    restore = setConnectorCommandInvoker(invoke)
    try {
      const now = Date.now()
      await table.add({
        id,
        type: "telegram",
        displayName: "E2E Telegram",
        enabled: true,
        transportMode: "longpoll",
        mediaModelPolicy: "local_extract_only",
        credentialsRef: { keyringService: "fixture", accounts: ["botToken"] },
        settings: {},
        trigger: {
          rules: [{ kind: "private-default" }],
          blockers: [],
          storeUnmatchedInDraftMode: false,
        },
        defaultMode,
        createdAt: now,
        updatedAt: now,
      })
    } catch (error) {
      setConnectorCommandInvoker(restore)
      restore = undefined
      throw error
    }
  },
  async stop() {
    if (!restore) return true
    await getDb().adapterInstances.delete(id)
    if (getRunningAdapter(id)) return false
    setConnectorCommandInvoker(restore)
    restore = undefined
    return true
  },
}
