import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapMirroredPhone } from "../companion-fixture"

test("pulling past the threshold syncs Discover and resets the spinner", async ({ page }) => {
  const now = Date.now()
  await bootstrapMirroredPhone(
    page,
    {
      twins: [{ id: "twn_refresh", name: "Release", createdAt: now, updatedAt: now }],
    },
    "/discover?category=twinIngest"
  )
  await expect(page.getByTestId("mobile-twin-select")).toHaveValue("twn_refresh")
  const wrapper = page.getByTestId("pull-to-refresh")
  await expect(wrapper).toHaveAttribute("data-refreshing", "false")

  // Browsers can turn a vertical gesture into native scrolling. Dispatching
  // pointer events here checks the application's pull handler and sync work.
  const lifecycle = await wrapper.evaluateHandle((el) => {
    const transitions: string[] = []
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.oldValue !== null) transitions.push(change.oldValue)
      }
    })
    observer.observe(el, {
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["data-refreshing"],
    })
    return { transitions, observer }
  })
  const requests: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/_rpc/sync_pull")) {
      requests.push(request.postDataJSON().table)
    }
  })
  try {
    const translated = await wrapper.evaluate(async (el) => {
      const box = el.getBoundingClientRect()
      const x = box.x + box.width / 2
      const start = box.y + box.height / 4
      const fire = (type: string, offset: number) =>
        el.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: "touch",
            clientX: x,
            clientY: start + offset,
          })
        )
      fire("pointerdown", 0)
      for (const offset of [24, 48, 72, 96]) {
        fire("pointermove", offset)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
      const distance = new DOMMatrixReadOnly(getComputedStyle(el.children[1]).transform).m42
      fire("pointerup", 96)
      return distance
    })
    expect(translated).toBeGreaterThanOrEqual(64)
    await expect
      .poll(() => lifecycle.evaluate(({ transitions }) => transitions), {
        message: "Discover must enter and leave its refreshing state",
        timeout: 10_000,
      })
      .toEqual(["false", "true"])
    await expect(wrapper).toHaveAttribute("data-refreshing", "false")
    expect(requests).toContain("twins")
    await expect
      .poll(() =>
        wrapper.evaluate(
          (el) => new DOMMatrixReadOnly(getComputedStyle(el.children[1]).transform).m42
        )
      )
      .toBe(0)
  } finally {
    await lifecycle.evaluate(({ observer }) => observer.disconnect())
    await lifecycle.dispose()
  }
})
