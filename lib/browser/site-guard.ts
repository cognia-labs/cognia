/**
 * What work may do on a website's own profile, decided call by call.
 *
 * The connection is read for every action that changes something, so a switch
 * turned off in Settings, a pause or a removal holds from the next action on,
 * not from the next session.
 *
 * - Work stays on the site's domains. The cloud browser blocks the rest itself;
 *   Cognia's own Chromium leaves it to this layer.
 * - Files go to the site only while its upload switch is on.
 * - Once the person clicks or types in the site's window, work stands back until
 *   they close it: it neither acts nor looks at what they are filling in.
 * - The person fills in card details, answers CAPTCHAs and presses the button
 *   that pays. Passwords and one-time codes are refused by the browser itself on
 *   every engine (`isAgentSecretField`); this adds what a signed-in session makes
 *   possible on top, and the vault never fills in a site's profile.
 */

import type { BrowserEngine } from "@/lib/browser/agent-engine"
import {
  LOCAL_UPLOAD_NEEDS_STAGING,
  LocalBrowserOpError,
} from "@/lib/browser/local-chromium-engine"
import { BROWSER_HUMAN_INPUT_REQUIRED, type SnapshotNode } from "@/lib/browser/protocol"
import {
  BrowserSiteError,
  browserSiteName,
  coveringDomain,
  getBrowserSite,
  type BrowserSite,
} from "@/lib/db/browser-sites"
import type { BrowserSiteBackend } from "@cognia/plugin-contract/types/external-service"

const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "input"])
const CARD_FIELD =
  /\bcard[\s-]?(number|holder|no)\b|\bcc-?(number|csc|exp|name)\b|\bcv[cv]2?\b|security code|卡号|安全码|有效期/i
const CAPTCHA =
  /captcha|i['’]?m not a robot|verify (that )?you are human|人机(身份)?验证|我不是机器人/i
const PAY_BUTTON =
  /^(pay|buy now)\b|\b(place|submit|complete|confirm) (your |my )?(order|purchase|payment)\b|^(确认|立即|去)?(付款|支付|结账)|^提交订单/i

/** Whether the step on `node` is the person's: card details, a CAPTCHA, or paying. */
export function siteStepNeedsPerson(node: Pick<SnapshotNode, "role" | "name" | "tag">): boolean {
  const { role, name, tag } = node
  if (CAPTCHA.test(name)) return true
  if (FIELD_ROLES.has(role) || tag === "input" || tag === "select") {
    if (CARD_FIELD.test(name)) return true
  }
  return role === "button" && PAY_BUTTON.test(name.trim())
}

/** Calls that only look, or that leave the page: allowed wherever the page is. */
const ANYWHERE: ReadonlySet<PropertyKey> = new Set([
  "back",
  "forward",
  "stop",
  "activatePage",
  "closePage",
  "finalizeTabs",
  "waitForLoad",
])

/** What goes on while the person works in the browser: it touches no page. */
const BESIDE_PERSON: ReadonlySet<PropertyKey> = new Set([
  "listPages",
  "downloads",
  "configureSubmissionGuard",
  "drainSubmissions",
  "resolveSubmission",
])

/** The same refusal the cloud browser gives while a person controls it. */
export const BROWSER_HELD_BY_PERSON = "browser_control_held_by_human"

/** Actions aimed at one element, whose first argument is its snapshot ref. */
const ON_ELEMENT: ReadonlySet<PropertyKey> = new Set(["act", "drag"])

export function guardSiteEngine(
  engine: BrowserEngine,
  connectionId: string,
  backend: BrowserSiteBackend,
  /** Whether the person is working in this browser themselves. */
  personActs: () => boolean
): BrowserEngine {
  /** Elements by ref, as the agent last saw them. */
  let seen = new Map<string, SnapshotNode>()

  const current = async (): Promise<BrowserSite> => {
    const site = await getBrowserSite(connectionId)
    if (!site) throw new BrowserSiteError("not-found", "This website is no longer connected.")
    if (site.status === "suspended")
      throw new BrowserSiteError("paused", `"${browserSiteName(site)}" is paused.`)
    return site
  }
  const assertOn = (site: BrowserSite, url: string): void => {
    if (url === "" || url === "about:blank" || coveringDomain(site, url)) return
    throw new BrowserSiteError(
      "left-domains",
      `${URL.canParse(url) ? new URL(url).host : url} is not one of the domains allowed for ` +
        `"${browserSiteName(site)}" (${site.providerRef.allowedDomains.join(", ")}). Go back to the site first.`,
      url
    )
  }
  const askPerson = (site: BrowserSite, what: string): never => {
    throw new LocalBrowserOpError(
      BROWSER_HUMAN_INPUT_REQUIRED,
      `${what} on "${browserSiteName(site)}" is the person's step. Ask them to open the site under ` +
        `Settings, External services and do it there.`
    )
  }
  const assertNotTheirs = (site: BrowserSite, node: SnapshotNode | undefined): void => {
    if (node && siteStepNeedsPerson(node)) askPerson(site, `"${node.name}"`)
  }

  const special: Partial<Record<keyof BrowserEngine, (...args: never[]) => Promise<unknown>>> = {
    navigate: async (url: string) => {
      assertOn(await current(), url)
      seen = new Map()
      return engine.navigate(url)
    },
    getPage: async () => {
      const site = await current()
      const page = await engine.getPage()
      assertOn(site, page.url)
      return page
    },
    createPage: async (url?: string) => {
      if (url) assertOn(await current(), url)
      return engine.createPage(url)
    },
    snapshot: async (options?: Parameters<BrowserEngine["snapshot"]>[0]) => {
      assertOn(await current(), (await engine.getPage()).url)
      const snapshot = await engine.snapshot(options)
      seen = new Map(snapshot.nodes.map((node) => [node.ref, node]))
      return snapshot
    },
    actAt: async (...args: Parameters<NonNullable<BrowserEngine["actAt"]>>) => {
      const site = await current()
      assertOn(site, (await engine.getPage()).url)
      const [x, y, action] = args
      if (action !== "hover") {
        const { nodes } = await engine.snapshot({ includeText: false })
        const hit = nodes.filter(
          ({ rect, frame }) =>
            !frame &&
            x >= rect.x &&
            x <= rect.x + rect.width &&
            y >= rect.y &&
            y <= rect.y + rect.height
        )
        for (const node of hit) assertNotTheirs(site, node)
      }
      return engine.actAt!(...args)
    },
    setFiles: async (ref: string, paths: string[]) => {
      const site = await current()
      const name = browserSiteName(site)
      if (!site.providerRef.allowUploads)
        throw new BrowserSiteError(
          "uploads-off",
          `Uploads to "${name}" are switched off. The person can allow them under Settings, External services.`,
          name
        )
      assertOn(site, (await engine.getPage()).url)
      try {
        return await engine.setFiles(ref, paths)
      } catch (error) {
        // Chromium on this computer takes only files the person picked.
        if (backend === "local-chromium" && codeOf(error) === LOCAL_UPLOAD_NEEDS_STAGING)
          askPerson(site, "Choosing the files")
        throw error
      }
    },
    fillCredential: async () => askPerson(await current(), "Signing in"),
  }

  type Call = (...args: unknown[]) => Promise<unknown>
  const besidePerson =
    (call: Call): Call =>
    async (...args) => {
      if (personActs())
        throw new LocalBrowserOpError(
          BROWSER_HELD_BY_PERSON,
          `The person is working in the browser of "${browserSiteName(await current())}". ` +
            `Continue when they have closed its window.`
        )
      return call(...args)
    }

  return new Proxy(engine, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== "function" || property === "constructor") return value
      if (BESIDE_PERSON.has(property)) return value.bind(target)
      const override = special[property as keyof BrowserEngine]
      if (override) return besidePerson(override as Call)
      if (ANYWHERE.has(property)) return besidePerson(value.bind(target))
      return besidePerson(async (...args) => {
        const site = await current()
        assertOn(site, (await engine.getPage()).url)
        if (ON_ELEMENT.has(property))
          for (const ref of property === "drag" ? args.slice(0, 2) : args.slice(0, 1))
            assertNotTheirs(site, seen.get(String(ref)))
        if (property === "pressKey" && args[1] !== undefined)
          assertNotTheirs(site, seen.get(String(args[1])))
        return Reflect.apply(value, target, args)
      })
    },
  })
}

function codeOf(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined
}
