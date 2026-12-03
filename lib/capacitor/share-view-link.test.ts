import {
  SHARE_VIEW_SOURCE_APP_LINK,
  SHARE_VIEW_SOURCE_PARAM,
  isAppLinkShareView,
  shareViewImportHref,
} from "./share-view-link"

describe("shareViewImportHref", () => {
  it("opens the in-app viewer with the link's query and fragment, marked as an App Link", () => {
    expect(shareViewImportHref("?c=AbCdEfGhIjKl", "#k=se%2Fcret")).toBe(
      "/share/import?c=AbCdEfGhIjKl&source=app-link#k=se%2Fcret"
    )
  })

  it("replaces a marker the link carried and tolerates a missing query or fragment", () => {
    expect(shareViewImportHref("?source=evil&c=x", "")).toBe("/share/import?source=app-link&c=x")
    expect(shareViewImportHref("", "#")).toBe("/share/import?source=app-link")
    expect(shareViewImportHref("c=x", "k=y")).toBe("/share/import?c=x&source=app-link#k=y")
  })
})

describe("isAppLinkShareView", () => {
  it("is true only for the App Link marker", () => {
    expect(SHARE_VIEW_SOURCE_PARAM).toBe("source")
    expect(SHARE_VIEW_SOURCE_APP_LINK).toBe("app-link")
    expect(isAppLinkShareView("?c=x&source=app-link")).toBe(true)
    expect(isAppLinkShareView("source=app-link")).toBe(true)
    expect(isAppLinkShareView("?c=x")).toBe(false)
    expect(isAppLinkShareView("?source=other")).toBe(false)
    expect(isAppLinkShareView("")).toBe(false)
  })
})
