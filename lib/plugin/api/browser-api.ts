import {
  ensureAgentLocalEngine,
  primeLocalBrowserRouting,
  routeEngine,
  type BrowserEngine,
  type EngineRoute,
} from "@/lib/browser/agent-engine"
import {
  isBrowserDomainAuthorized,
  isRoutedToBrowserSite,
  primeBrowserDomainGrants,
} from "@/lib/browser/domain-authorization"
import { requestBrowserDownloadAttach } from "@/lib/browser/downloads-client"
import { isBrowserSurfaceVisible, requestBrowserUrl } from "@/lib/browser/open-url-request"
import { siteChatEngine } from "@/lib/browser/site-chat-engine"
import { saveBrowserAnnotation } from "@/lib/db/browser-annotations"
import { browserToolsAsker, gateBrowserEngine } from "@/lib/browser/submission-gate"
import {
  personalEgressCachedFenced,
  hasPersonalEgressSnapshot,
  personalEgressFenced,
} from "@/lib/execution/personal-egress"
import {
  pluginExecutionContext,
  pluginEgressContextResolver,
} from "@/lib/plugin/core/invocation-identity"
import { loadPort } from "@/lib/modules/ports"
import type { PluginSource } from "@cognia/plugin-contract/types/plugin/index"
import type {
  PluginBrowserAPI,
  PluginBrowserEngine,
  PluginBrowserRoutingContext,
  PrivilegedBrowserEngineMethod,
} from "@cognia/plugin-contract/lib/plugin/api/browser-api"
export { PRIVILEGED_BROWSER_ENGINE_METHODS } from "@cognia/plugin-contract/lib/plugin/api/browser-api"
export type {
  PluginBrowserAPI,
  PluginBrowserEngine,
  PluginBrowserRoute,
  PluginBrowserRoutingContext,
  PluginBrowserTab,
} from "@cognia/plugin-contract/lib/plugin/api/browser-api"

/**
 * The one plugin that receives the full engine (ADR-0201): the bundled Browser
 * Tools plugin, which wraps every privileged method in its own approval and
 * trust checks. Recognised by id AND `source: "builtin"`, which only the
 * manager's bundled-plugin discovery assigns, so a local or marketplace plugin
 * reusing the id does not qualify.
 */
export const FIRST_PARTY_BROWSER_PLUGIN_ID = "cognia-browser-tools"

export function isFirstPartyBrowserPlugin(pluginId: string, source: PluginSource | undefined) {
  return pluginId === FIRST_PARTY_BROWSER_PLUGIN_ID && source === "builtin"
}

/** Methods the facade forwards unchanged (`evaluate` is forwarded with its options dropped). */
const FACADE_METHODS = [
  "navigate",
  "snapshot",
  "act",
  "actAt",
  "pressKey",
  "scroll",
  "readConsole",
  "readNetwork",
  "back",
  "forward",
  "reload",
  "stop",
  "getPage",
  "listPages",
  "activatePage",
  "closePage",
  "createPage",
  "drag",
  "handleDialog",
  "setFiles",
  "downloads",
  "waitForText",
  "waitForSelector",
  "waitForNetworkIdle",
  "waitForLoad",
  "screenshot",
  "setZoom",
  "find",
  "findClear",
  "pdf",
  "emulate",
  "setStorage",
  "clearStorage",
  "detectLoginForms",
  "listExtensions",
  "openExtension",
  "finalizeTabs",
  "cancelDownload",
  "deleteDownload",
  "saveDownload",
] as const satisfies ReadonlyArray<keyof BrowserEngine>

// Compile-time exhaustiveness: a method added to `BrowserEngine` must be
// placed either in the facade list or in the privileged list.
type UnclassifiedEngineMember = Exclude<
  keyof BrowserEngine,
  | (typeof FACADE_METHODS)[number]
  | PrivilegedBrowserEngineMethod
  | "evaluate"
  | "backend"
  | "credentialFilled"
>
const engineMembersClassified: [UnclassifiedEngineMember] extends [never] ? true : never = true
void engineMembersClassified

const facades = new WeakMap<BrowserEngine, PluginBrowserEngine>()

/**
 * A frozen engine facade for a plugin other than the first-party Browser Tools:
 * no privileged methods, no prototype to reach the engine through, and an
 * `evaluate` that cannot claim a person's post-fill approval.
 */
export function createPluginBrowserEngineFacade(engine: BrowserEngine): PluginBrowserEngine {
  const cached = facades.get(engine)
  if (cached) return cached
  const facade: Record<string, unknown> = Object.create(null)
  for (const method of FACADE_METHODS) {
    if (method === "actAt" && typeof engine.actAt !== "function") continue
    facade[method] = (...args: unknown[]) =>
      (engine[method] as (...a: unknown[]) => unknown).apply(engine, args)
  }
  facade.evaluate = (expression: string) => engine.evaluate(String(expression))
  Object.defineProperty(facade, "backend", { enumerable: true, get: () => engine.backend })
  Object.defineProperty(facade, "credentialFilled", {
    enumerable: true,
    get: () => engine.credentialFilled === true,
  })
  const frozen = Object.freeze(facade) as unknown as PluginBrowserEngine
  facades.set(engine, frozen)
  return frozen
}

/**
 * The routed engine, or the one that looks for a connected website of the
 * chat's project first. Only Browser Tools gets the latter: it acts for the chat
 * that called it, while another plugin names any chat it likes, and a signed-in
 * site is not the plugin's to open. A browser someone picked for the chat (an
 * attached Chrome, a paired extension, an engine chosen in the pane) stays.
 */
function siteEngineFor(
  url: string,
  context: PluginBrowserRoutingContext | undefined,
  route: EngineRoute,
  firstParty: boolean
): BrowserEngine {
  const automatic = (context?.backendPreference ?? "auto") === "auto"
  const ownBrowser = route.backend === "local-chromium" || route.backend === "remote-chromium"
  return firstParty &&
    automatic &&
    ownBrowser &&
    context?.chatSessionId &&
    isRoutedToBrowserSite(url)
    ? siteChatEngine(context.chatSessionId, url, route.engine)
    : route.engine
}

export interface CreateBrowserAPIOptions {
  /**
   * The caller is the first-party Browser Tools plugin
   * ({@link isFirstPartyBrowserPlugin}): hand out the full engine. Every other
   * plugin receives {@link createPluginBrowserEngineFacade}.
   */
  firstParty?: boolean
  /** The calling plugin, which the outbound policy names for a submission it makes. */
  pluginId?: string
}

/**
 * Show a page that the Host itself serves or runs, in the side browser. Returns
 * false when this window has none. `openPane` is the one for an address that a
 * plugin or an agent chose: it checks whether the address may be opened.
 */
export function openHostPage(url: string): boolean {
  return requestBrowserUrl(url)
}

/**
 * Host-owned browser router, consent snapshot, pane requests and annotation persistence.
 *
 * Every engine handed out goes through the submission gate (ADR-0239 phase
 * 2b, `lib/browser/submission-gate.ts`), so what its actions send to a site
 * is planned by the outbound policy. The built-in Browser Tools act for the
 * chat (or External Bridge client) that called them; any other plugin's
 * engine acts for the plugin itself, whatever session it names.
 */
export function createBrowserAPI(options: CreateBrowserAPIOptions = {}): PluginBrowserAPI {
  const pluginId =
    options.pluginId ?? (options.firstParty ? FIRST_PARTY_BROWSER_PLUGIN_ID : "unknown-plugin")
  const egressContext = pluginEgressContextResolver(pluginId)
  const tabs = () => loadPort("plugin-page-tabs")
  const expose = (
    engine: BrowserEngine,
    chatSessionId: string | undefined,
    botRunId?: string
  ): PluginBrowserEngine => {
    const asker =
      options.firstParty === true
        ? browserToolsAsker(pluginId, chatSessionId)
        : ({
            kind: "plugin",
            pluginId,
            executionRunId: pluginExecutionContext(pluginId)?.executionRunId,
            ...(botRunId ? { botRunId } : {}),
          } as const)
    const gated = gateBrowserEngine(engine, asker)
    return options.firstParty === true ? gated : createPluginBrowserEngineFacade(gated)
  }
  return {
    routeEngine: (url, context) => {
      const route = routeEngine(url, context)
      return {
        ...route,
        engine: expose(
          siteEngineFor(url, context, route, options.firstParty === true),
          context?.chatSessionId,
          context?.botRunId
        ),
      }
    },
    isDomainAuthorized: isBrowserDomainAuthorized,
    primeDomainGrants: primeBrowserDomainGrants,
    saveAnnotation: saveBrowserAnnotation,
    primeLocalRouting: primeLocalBrowserRouting,
    ensureLocalEngine: async (backend, localOptions) =>
      expose(
        await ensureAgentLocalEngine(backend, localOptions),
        localOptions?.chatSessionId,
        localOptions?.botRunId
      ),
    openPane: (url, paneOptions = {}) => {
      const invocation = egressContext()
      const open = () =>
        requestBrowserUrl(url, {
          ...(paneOptions.backend ? { backend: paneOptions.backend } : {}),
          ...(paneOptions.chatSessionId ? { chatSessionId: paneOptions.chatSessionId } : {}),
          source: "agent",
        })
      if (
        url &&
        (invocation.personalEgressBlocked ||
          personalEgressCachedFenced(invocation) ||
          invocation.executionRunId ||
          !hasPersonalEgressSnapshot(invocation))
      ) {
        if (!hasPersonalEgressSnapshot(invocation)) {
          const accepted = requestBrowserUrl(url, { ...paneOptions, source: "agent", probe: true })
          void personalEgressFenced(invocation)
            .then((fenced) => {
              if (accepted && !fenced && !personalEgressCachedFenced(invocation)) open()
            })
            .catch(() => undefined)
          return accepted
        }
        if (personalEgressCachedFenced(invocation)) return false
      }
      return open()
    },
    openTab: async (url, tabOptions) => {
      // Read before the first wait: it is the invocation of this very call.
      const invocation = egressContext()
      if (await personalEgressFenced(invocation)) return null
      return (await tabs())?.open(pluginId, url, tabOptions) ?? null
    },
    listTabs: async () => (await tabs())?.list(pluginId) ?? [],
    showTab: async (tabId) => (await tabs())?.show(pluginId, tabId) ?? false,
    closeTab: async (tabId) => (await tabs())?.close(pluginId, tabId) ?? false,
    onTabClosed: (listener) => {
      let stop: (() => void) | undefined
      let stopped = false
      void tabs().then((port) => {
        if (!stopped) stop = port?.onClosed(pluginId, listener)
      })
      return () => {
        stopped = true
        stop?.()
      }
    },
    attachDownload: requestBrowserDownloadAttach,
    isSurfaceVisible: isBrowserSurfaceVisible,
  }
}
