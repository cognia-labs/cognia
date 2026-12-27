/**
 * Route this process's own `fetch` through a proxy.
 *
 * Neither runtime does it the way the Host does. Node's `fetch` ignores the
 * proxy variables unless the process was started with a flag, so a CLI or a
 * headless Host behind a mandatory proxy could reach a model (the sidecar routes
 * its own requests) but not anything it fetched itself. Bun, the packaged
 * executable's runtime, reads them, but has no SOCKS5, does not know the Host's
 * bypass rules and sends requests to this machine to the proxy as well.
 *
 * The rules and the transport are the sidecar's (`proxy-policy.ts`), so every
 * process takes the same route. This machine is always direct: the CLI talks to
 * its gateway and its Host on loopback, and a shell that exports a proxy rarely
 * lists them.
 */

import { isLoopbackHostname } from "@/lib/connectivity/loopback-hostname"
import { createUndiciFetch } from "../../../sidecar/src/platform/net/fetch-interceptor.ts"
import {
  createPolicyDispatcher,
  readProxyPolicy,
  validateProxyEndpoints,
  type ProxyPolicy,
} from "../../../sidecar/src/platform/net/proxy-policy.ts"

type Runtime = Record<string, string | undefined>
type Undici = Parameters<typeof createPolicyDispatcher>[0]

/** Follow the proxy this environment names, if it names one. */
export async function installProcessProxy(
  env: NodeJS.ProcessEnv = process.env,
  runtime: Runtime = process.versions
): Promise<void> {
  const policy = readProxyPolicy(env)
  if (policy) await routeProcessFetch(policy, runtime)
}

/** Follow `policy` from now on; null means direct, whatever the environment says. */
export async function routeProcessFetch(
  policy: ProxyPolicy | null,
  runtime: Runtime = process.versions
): Promise<void> {
  // Node goes direct unless told otherwise.
  if (!policy && !runtime.bun) return
  if (policy) validateProxyEndpoints(policy)
  // The file, not the package: Bun answers `undici` with a shim of its own.
  const undici = (await import("undici/index.js")) as unknown as Undici
  const dispatcher = policy
    ? createPolicyDispatcher(undici, {
        ...policy,
        bypasses: (origin) => isLoopbackHostname(origin.hostname) || policy.bypasses(origin),
      })
    : new undici.Agent()
  undici.setGlobalDispatcher(dispatcher)
  if (runtime.bun) globalThis.fetch = createUndiciFetch(undici, dispatcher)
}
