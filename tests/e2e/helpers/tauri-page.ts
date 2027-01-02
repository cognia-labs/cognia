import type { Page } from "@playwright/test"

type TauriWindow = Window & {
  __TAURI_INTERNALS__?: {
    metadata?: { currentWebview?: { label: string }; currentWindow?: { label: string } }
    invoke<T>(command: string, args: Record<string, unknown>): Promise<T>
  }
}

const bundledOrigin = /^https?:\/\/tauri\.localhost\//

// CDP attaches to an existing context outside Playwright's context factory.
export function configureTauriTimeouts(
  page: Pick<Page, "setDefaultTimeout" | "setDefaultNavigationTimeout">,
  use: { actionTimeout?: number; navigationTimeout?: number }
): void {
  page.setDefaultTimeout(use.actionTimeout ?? 20_000)
  page.setDefaultNavigationTimeout(use.navigationTimeout ?? 45_000)
}

// page.evaluate has no cancellation hook. Reuse a pending request across polls.
const pendingProbes = new WeakMap<Page, Promise<boolean>>()

function probeMain(page: Page) {
  const pending = pendingProbes.get(page)
  if (pending) return pending
  const probe = page
    .evaluate(() => {
      const ipc = (window as TauriWindow).__TAURI_INTERNALS__
      const label = ipc?.metadata?.currentWebview?.label ?? ipc?.metadata?.currentWindow?.label
      return label === "main" && typeof ipc?.invoke === "function"
    })
    .catch((error: Error) => {
      if (page.isClosed() || error.message.includes("Execution context was destroyed")) return false
      throw error
    })
    .finally(() => pendingProbes.delete(page))
  pendingProbes.set(page, probe)
  return probe
}

export async function findTauriMainPage(pages: Page[]): Promise<Page | undefined> {
  const candidates = pages.filter((page) => bundledOrigin.test(page.url()))
  let remaining = candidates.length
  if (!remaining) return
  const result = Promise.withResolvers<Page | undefined>()
  const deadline = setTimeout(() => result.resolve(undefined), 500)
  try {
    for (const page of candidates) {
      probeMain(page).then((main) => {
        if (main) result.resolve(page)
        else if (--remaining === 0) result.resolve(undefined)
      }, result.reject)
    }
    return await result.promise
  } finally {
    clearTimeout(deadline)
  }
}

// The existing CDP context has no Playwright baseURL. Keep every route on the
// packaged origin so both native IPC and the production CSP remain in force.
export async function gotoTauri(page: Page, route: string): Promise<void> {
  const current = page.url()
  const target = new URL(route, current)
  if (!bundledOrigin.test(current) || target.origin !== new URL(current).origin) {
    throw new Error("Expected a route on the current Tauri app origin")
  }
  await page.goto(target.href, { waitUntil: "domcontentloaded" })
}

export async function invokeTauri<T = void>(
  page: Page,
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  return page.evaluate(
    async ({ method, params }) => {
      try {
        return await (window as TauriWindow).__TAURI_INTERNALS__!.invoke<T>(method, params)
      } catch (error) {
        // Rust commands reject with strings. Propagate them as Error instances
        // so Playwright preserves the native reason in the test failure.
        throw error instanceof Error ? error : new Error(String(error))
      }
    },
    { method: command, params: args }
  )
}
