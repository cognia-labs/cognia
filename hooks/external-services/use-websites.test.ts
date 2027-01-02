/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return { siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })) }
})

import { siteSessionsStore } from "@/lib/browser/site-session"
import {
  createBrowserSite,
  recordBrowserSiteCheck,
  removeBrowserSiteRows,
} from "@/lib/db/browser-sites"
import { updateServiceConnectionStatus } from "@/lib/db/external-services"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { useWebsites } from "./use-websites"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  siteSessionsStore.setState({ uses: {}, confirmed: {} })
})

const connect = (name: string) =>
  createBrowserSite({
    name,
    domains: ["a.test"],
    runtimeTargetId: "local",
    loginStartUrl: "https://a.test/login",
    allowUploads: false,
  })

it("calls a stored sign-in unchecked until it is seen to work after a start", async () => {
  const site = await connect("A")
  const { result } = renderHook(useWebsites)
  expect(result.current.loading).toBe(true)
  await waitFor(() => expect(result.current.websites[0]?.state).toBe("needs-auth"))
  expect(result.current.loading).toBe(false)
  await act(() =>
    recordBrowserSiteCheck(site.id, {
      state: "ready",
      readiness: {
        backend: "local-chromium",
        url: "https://a.test/",
        proof: "page",
        checkedAt: "2027-01-02T00:00:00.000Z",
      },
    })
  )
  await waitFor(() => expect(result.current.websites[0].state).toBe("unchecked"))
  act(() =>
    siteSessionsStore.setState({ confirmed: { [site.id]: true }, uses: { [site.id]: ["chat"] } })
  )
  expect(result.current.websites[0]).toMatchObject({ state: "ready", uses: ["chat"] })
  await act(() => updateServiceConnectionStatus(site.id, "suspended"))
  await waitFor(() => expect(result.current.websites[0].state).toBe("suspended"))
})

it("lists browser data that no website uses", async () => {
  const site = await connect("A")
  await connect("B")
  await removeBrowserSiteRows(site.id, true)
  const { result } = renderHook(useWebsites)
  await waitFor(() => expect(result.current.kept.map((row) => row.name)).toEqual(["A"]))
  expect(result.current.websites.map(({ site: row }) => row.accountLabel)).toEqual(["B"])
})
