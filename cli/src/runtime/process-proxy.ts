/**
 * Route this process's own `fetch` through the proxy its environment names.
 *
 * Node's `fetch` ignores `HTTP_PROXY` and `HTTPS_PROXY` unless the process was
 * started with a flag, so a CLI or a headless Host behind a mandatory proxy
 * could reach a model (the sidecar routes its own requests) but not anything it
 * fetched itself. Bun, the packaged executable's runtime, reads the variables
 * on its own.
 *
 * The rules are the sidecar's (`proxy-policy.ts`), so both processes take the
 * same route. This machine is always direct: the CLI talks to its gateway and
 * its Host on loopback, and a shell that exports a proxy rarely lists them.
 */

import { isLoopbackHostname } from "@/lib/connectivity/loopback-hostname"
import {
  createPolicyDispatcher,
  readProxyPolicy,
  validateProxyEndpoints,
} from "../../../sidecar/src/platform/net/proxy-policy.ts"

export async function installProcessProxy(
  env: NodeJS.ProcessEnv = process.env,
  runtime: Record<string, string | undefined> = process.versions
): Promise<void> {
  if (runtime.bun) return
  const policy = readProxyPolicy(env)
  if (!policy) return
  validateProxyEndpoints(policy)
  const undici = await import("undici")
  undici.setGlobalDispatcher(
    createPolicyDispatcher(undici as unknown as Parameters<typeof createPolicyDispatcher>[0], {
      ...policy,
      bypasses: (origin) => isLoopbackHostname(origin.hostname) || policy.bypasses(origin),
    }) as unknown as Parameters<typeof undici.setGlobalDispatcher>[0]
  )
}
