/**
 * @jest-environment jsdom
 */
import { waitFor } from "@testing-library/react"
import { dispatchRoute, makeRouterNavigators, sanitizeDeeplinkForLog } from "./deeplink-router"
import type { DeeplinkNavigators } from "./deeplink-router"
import { loggers } from "@cognia/logging"
import { parseCogniaDeeplink } from "@/lib/navigation/cognia-deeplink"
import { routeHostAuthCallbackOutcome } from "@/lib/plugin/auth/callback-acceptor"
jest.mock("@/lib/plugin/auth/callback-acceptor", () => ({
  routeHostAuthCallbackOutcome: jest.fn(async (raw: string) =>
    raw.includes("state=gone") ? "unclaimed" : "accepted"
  ),
}))
it("dispatches a native plugin auth callback to the shared Host acceptor without navigation", async () => {
  const raw = "cognia://auth/callback?state=single-use&code=code"
  const navs = makeNavigators()
  dispatchRoute(parseCogniaDeeplink(raw), navs)
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(routeHostAuthCallbackOutcome).toHaveBeenCalledWith(raw)
  for (const navigate of Object.values(navs)) expect(navigate).not.toHaveBeenCalled()
})

function makeNavigators(): DeeplinkNavigators & {
  pushSession: jest.Mock
  openShareTarget: jest.Mock
  redeemPair: jest.Mock
  openShareView: jest.Mock
  openWorkflowRun: jest.Mock
  openInvite: jest.Mock
} {
  return {
    pushSession: jest.fn(),
    openShareTarget: jest.fn(),
    redeemPair: jest.fn(),
    openShareView: jest.fn(),
    openWorkflowRun: jest.fn(),
    openInvite: jest.fn(),
  }
}

describe("dispatchRoute", () => {
  it("routes open_session to pushSession", () => {
    const navs = makeNavigators()
    dispatchRoute(
      { kind: "open_session", sessionId: "sess-1", raw: "cognia://session/sess-1" },
      navs
    )
    expect(navs.pushSession).toHaveBeenCalledWith("sess-1")
    expect(navs.openShareTarget).not.toHaveBeenCalled()
    expect(navs.redeemPair).not.toHaveBeenCalled()
  })

  it("opens only the conversation for a conversation files link", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "open_session",
        sessionId: "sess-1",
        files: { path: "/workspace/a.ts" as never, line: 3 },
        raw: "cognia://session/sess-1?view=files&path=%2Fworkspace%2Fa.ts&line=3",
      },
      navs
    )
    expect(navs.pushSession).toHaveBeenCalledTimes(1)
    expect(navs.pushSession).toHaveBeenCalledWith("sess-1")
  })

  it("ignores open_session with empty sessionId", () => {
    const navs = makeNavigators()
    dispatchRoute({ kind: "open_session", sessionId: "", raw: "cognia://session/" }, navs)
    expect(navs.pushSession).not.toHaveBeenCalled()
  })

  it("keeps the system subject through the mobile share route", () => {
    const push = jest.fn()
    dispatchRoute(
      { kind: "share_target", title: "a & b", text: "hello", raw: "cognia://share" },
      makeRouterNavigators({ push })
    )
    const params = new URL(push.mock.calls[0][0], "https://example.com").searchParams
    expect(params.get("title")).toBe("a & b")
    expect(params.get("text")).toBe("hello")
  })

  it("routes share_target with text+url to openShareTarget", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "share_target",
        text: "hello",
        url: "https://example.com",
        raw: "cognia://share?text=hello&url=https%3A%2F%2Fexample.com",
      },
      navs
    )
    expect(navs.openShareTarget).toHaveBeenCalledWith({
      text: "hello",
      url: "https://example.com",
      shareId: undefined,
    })
  })

  it("forwards a share's files flag to the share-target page", () => {
    const navs = makeNavigators()
    const shareId = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"
    dispatchRoute({ kind: "share_target", shareId, files: true, raw: "cognia://share" }, navs)
    expect(navs.openShareTarget).toHaveBeenCalledWith({
      text: undefined,
      url: undefined,
      shareId,
      files: true,
    })

    const push = jest.fn()
    makeRouterNavigators({ push }).openShareTarget({ shareId, files: true })
    expect(push).toHaveBeenCalledWith(`/share-target?shareId=${shareId}&files=1`)
    makeRouterNavigators({ push }).openShareTarget({ files: true })
    expect(push).toHaveBeenLastCalledWith("/share-target")
  })

  it("routes share_target with text only", () => {
    const navs = makeNavigators()
    dispatchRoute({ kind: "share_target", text: "hi", raw: "cognia://share?text=hi" }, navs)
    expect(navs.openShareTarget).toHaveBeenCalledWith({
      text: "hi",
      url: undefined,
      shareId: undefined,
    })
  })

  it("reports an orphaned Logto callback when no sign-in is waiting", () => {
    const navs = {
      ...makeNavigators(),
      isSignInCallbackAwaited: jest.fn(() => false),
      reportOrphanSignInCallback: jest.fn(),
    }
    const raw = "cognia://logto/callback?code=c&state=s"
    dispatchRoute({ kind: "logto_callback", code: "c", state: "s", error: null, raw }, navs)
    expect(navs.isSignInCallbackAwaited).toHaveBeenCalledWith(raw)
    expect(navs.reportOrphanSignInCallback).toHaveBeenCalledTimes(1)
  })

  it("stays quiet for a Logto callback a running sign-in will take", () => {
    const navs = {
      ...makeNavigators(),
      isSignInCallbackAwaited: () => true,
      reportOrphanSignInCallback: jest.fn(),
    }
    dispatchRoute(
      {
        kind: "logto_callback",
        code: "c",
        state: "s",
        error: null,
        raw: "cognia://logto/callback",
      },
      navs
    )
    expect(navs.reportOrphanSignInCallback).not.toHaveBeenCalled()
  })

  it("reports an unclaimed Host auth callback", async () => {
    const navs = { ...makeNavigators(), reportOrphanSignInCallback: jest.fn() }
    dispatchRoute(
      { kind: "plugin_auth_callback", raw: "cognia://auth/callback?state=gone&code=c" } as never,
      navs
    )
    await waitFor(() => expect(navs.reportOrphanSignInCallback).toHaveBeenCalledTimes(1))
  })

  it("routes pair_qr to redeemPair", () => {
    const navs = makeNavigators()
    dispatchRoute(
      { kind: "pair_qr", payload: "cgnp3|abc", raw: "cognia://pair?payload=cgnp3|abc" },
      navs
    )
    expect(navs.redeemPair).toHaveBeenCalledWith("cgnp3|abc")
  })

  it("opens a public share App Link with its own query and fragment", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "open_share_view",
        search: "?c=AbCdEfGhIjKl",
        hash: "#k=secret",
        raw: "https://share.cognia.cn/share/view?c=AbCdEfGhIjKl#k=secret",
      },
      navs
    )
    expect(navs.openShareView).toHaveBeenCalledWith({
      search: "?c=AbCdEfGhIjKl",
      hash: "#k=secret",
    })
    expect(navs.redeemPair).not.toHaveBeenCalled()
  })

  it("does nothing for oauth_callback (handled by mobile-flow)", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "oauth_callback",
        provider: "claude",
        code: "x",
        state: null,
        raw: "cognia://oauth/claude?code=x",
      },
      navs
    )
    expect(navs.pushSession).not.toHaveBeenCalled()
    expect(navs.openShareTarget).not.toHaveBeenCalled()
    expect(navs.redeemPair).not.toHaveBeenCalled()
  })

  it.each(["open_im", "open_scheduler_task", "open_settings", "open_workspace"] as const)(
    "leaves desktop-owned %s routes to the desktop shell",
    (kind) => {
      const navs = makeNavigators()
      dispatchRoute({ kind, raw: `cognia://${kind}` }, navs)
      expect(navs.pushSession).not.toHaveBeenCalled()
      expect(navs.openShareTarget).not.toHaveBeenCalled()
      expect(navs.redeemPair).not.toHaveBeenCalled()
      expect(navs.openWorkflowRun).not.toHaveBeenCalled()
    }
  )

  it("leaves the Browser Companion's issue and agent-task links to the desktop", () => {
    const navs = makeNavigators()
    dispatchRoute({ kind: "open_issue", issueId: "i-1", raw: "cognia://issues/i-1" }, navs)
    dispatchRoute({ kind: "open_agent_task", taskId: "t-1", raw: "cognia://agent-tasks/t-1" }, navs)
    expect(navs.pushSession).not.toHaveBeenCalled()
    expect(navs.openShareTarget).not.toHaveBeenCalled()
    expect(navs.redeemPair).not.toHaveBeenCalled()
    expect(navs.openWorkflowRun).not.toHaveBeenCalled()
  })

  it("does nothing for unknown routes (just logs sanitized route without query/fragment)", () => {
    const warn = jest.spyOn(loggers.shell, "warn").mockImplementation(() => {})
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "unknown",
        raw: "cognia://nope/secret?code=oauth-secret&state=st-1#k=frag-secret",
      },
      navs
    )
    expect(navs.pushSession).not.toHaveBeenCalled()
    expect(navs.openShareTarget).not.toHaveBeenCalled()
    expect(navs.redeemPair).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith("deeplink-router: unknown route", {
      route: "cognia://nope/secret",
    })
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain("oauth-secret")
    expect(logged).not.toContain("frag-secret")
    warn.mockRestore()
  })

  it.each([
    "cognia://connector/oauth/lark?code=secret&state=st-1",
    "cognia://docs-provider/oauth/notion?code=secret&state=st-2",
    "cognia://provider/oauth/openrouter?code=secret&state=st-3",
  ])("stays quiet for delegated OAuth deep link %s handled by sibling listeners", (raw) => {
    const warn = jest.spyOn(loggers.shell, "warn").mockImplementation(() => {})
    const navs = makeNavigators()
    dispatchRoute(parseCogniaDeeplink(raw), navs)
    expect(warn).not.toHaveBeenCalled()
    expect(navs.pushSession).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("sanitizes deep links for logging across valid and malformed inputs", () => {
    expect(sanitizeDeeplinkForLog("cognia://pair?payload=cgnp3|secret#frag")).toBe("cognia://pair")
    expect(sanitizeDeeplinkForLog("cognia://unknown-probe/test?code=1#k=2")).toBe(
      "cognia://unknown-probe/test"
    )
    expect(sanitizeDeeplinkForLog("cn.cognia.app:/auth/callback?code=1&state=2#frag")).toBe(
      "cn.cognia.app:/auth/callback"
    )
    expect(sanitizeDeeplinkForLog("https://user:pass@share.cognia.cn/share/view?c=1#k=2")).toBe(
      "https://share.cognia.cn/share/view"
    )
    expect(sanitizeDeeplinkForLog("not a valid url")).toBe("<unparseable>")
  })

  it("routes open_workflow_run with both ids to openWorkflowRun", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "open_workflow_run",
        workflowId: "wf_abc",
        runId: "run_xyz",
        raw: "cognia://workflow-run/wf_abc/run_xyz",
      },
      navs
    )
    expect(navs.openWorkflowRun).toHaveBeenCalledWith({
      workflowId: "wf_abc",
      runId: "run_xyz",
    })
  })

  // F41: an invitation the web page handed to the app, or a link in a chat.
  it("hands an invitation to /invite, a missing token included", () => {
    const navs = makeNavigators()
    dispatchRoute(
      { kind: "open_invite", token: "tok_123", raw: "cognia://invite?token=tok_123" },
      navs
    )
    dispatchRoute({ kind: "open_invite", token: "", raw: "cognia://invite" }, navs)
    expect(navs.openInvite.mock.calls).toEqual([["tok_123"], [""]])
    expect(navs.pushSession).not.toHaveBeenCalled()
  })

  it("skips open_workflow_run when either id is missing", () => {
    const navs = makeNavigators()
    dispatchRoute(
      {
        kind: "open_workflow_run",
        workflowId: "",
        runId: "run_xyz",
        raw: "cognia://workflow-run//run_xyz",
      },
      navs
    )
    expect(navs.openWorkflowRun).not.toHaveBeenCalled()
  })
})

describe("makeRouterNavigators", () => {
  it("opens the chat workspace with a URL-encoded session id", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.pushSession("a/b")
    expect(push).toHaveBeenCalledWith("/?session=a%2Fb")
  })

  it.each([
    ["cognia://session/sess-1", "/?session=sess-1"],
    ["cognia://chat/sess-1", "/?session=sess-1"],
    ["cognia://session?id=a%2Fb%20%26c", "/?session=a%2Fb+%26c"],
    ["cognia://session/sess-1?view=files&path=%2Fworkspace%2Fa.ts", "/?session=sess-1"],
  ])("dispatches %s directly to the chat workspace", (raw, destination) => {
    const push = jest.fn()
    dispatchRoute(parseCogniaDeeplink(raw), makeRouterNavigators({ push }))
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith(destination)
  })

  it("builds /share-target?text=&url= with encoded params", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.openShareTarget({ text: "hi & bye", url: "https://x?a=1" })
    const arg = push.mock.calls[0]?.[0] as string
    expect(arg.startsWith("/share-target?")).toBe(true)
    const query = new URLSearchParams(arg.split("?")[1])
    expect(query.get("text")).toBe("hi & bye")
    expect(query.get("url")).toBe("https://x?a=1")
  })

  it("carries the share id to the share-target page", () => {
    const push = jest.fn()
    makeRouterNavigators({ push }).openShareTarget({
      text: "hi",
      shareId: "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80",
    })
    expect(push).toHaveBeenCalledWith(
      "/share-target?text=hi&shareId=3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"
    )
  })

  it("falls back to /share-target when there is no text or url", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.openShareTarget({})
    expect(push).toHaveBeenCalledWith("/share-target")
  })

  it("URL-encodes pair payloads", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.redeemPair("cgnp3|abc def")
    expect(push).toHaveBeenCalledWith("/pair?payload=cgnp3%7Cabc%20def")
  })

  it("opens a share App Link in the in-app viewer, marked to read from the link's host", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.openShareView({ search: "?c=AbCdEfGhIjKl", hash: "#k=se%2Fcret" })
    expect(push).toHaveBeenCalledWith("/share/import?c=AbCdEfGhIjKl&source=app-link#k=se%2Fcret")
  })

  it("opens /invite with the URL-encoded token (F41)", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.openInvite("ab+c/d")
    expect(push).toHaveBeenCalledWith("/invite?token=ab%2Bc%2Fd")
  })

  it("URL-encodes workflow run ids when pushing", () => {
    const push = jest.fn()
    const navs = makeRouterNavigators({ push })
    navs.openWorkflowRun({ workflowId: "wf/abc", runId: "run/xyz" })
    expect(push).toHaveBeenCalledWith("/workflows/run?id=wf%2Fabc&runId=run%2Fxyz")
  })
})
