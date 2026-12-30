import { buildSessionDeeplink, parseCogniaDeeplink } from "./cognia-deeplink"

it("routes only the exact Host plugin auth callback authority and path", () => {
  const raw = "cognia://auth/callback?code=code&state=bound"
  expect(parseCogniaDeeplink(raw)).toEqual({ kind: "plugin_auth_callback", raw })
  for (const raw of [
    "cognia://auth/other",
    "cognia://attacker@auth/callback",
    "cognia://auth:42/callback",
  ])
    expect(parseCogniaDeeplink(raw).kind).toBe("unknown")
})

describe("parseCogniaDeeplink", () => {
  it("parses routes shared by the desktop and mobile shells", () => {
    expect(parseCogniaDeeplink("cognia://session/s-1")).toMatchObject({
      kind: "open_session",
      sessionId: "s-1",
    })
    expect(parseCogniaDeeplink("cognia://workflow-run/wf-1/run-1")).toMatchObject({
      kind: "open_workflow_run",
      workflowId: "wf-1",
      runId: "run-1",
    })
    expect(parseCogniaDeeplink("cognia://scheduler/task/task-1")).toMatchObject({
      kind: "open_scheduler_task",
      taskId: "task-1",
      runToken: undefined,
    })
  })

  it("parses the Browser Companion's issue and agent-task links", () => {
    // `lib/browser-companion/service.ts:workDeepLink` mints both, and until
    // they were parsed here every "Open in Cognia" on a filed issue or an agent
    // task landed on the unknown-link toast.
    expect(parseCogniaDeeplink("cognia://issues/issue-1")).toMatchObject({
      kind: "open_issue",
      issueId: "issue-1",
    })
    expect(parseCogniaDeeplink("cognia://agent-tasks/task-1")).toMatchObject({
      kind: "open_agent_task",
      taskId: "task-1",
    })
    // Built with `encodeURIComponent`, so decoded here.
    expect(parseCogniaDeeplink("cognia://issues/a%2Fb%20c")).toMatchObject({
      kind: "open_issue",
      issueId: "a/b c",
    })
    // Singular hosts and the `?id=` fallback, like every other route here.
    expect(parseCogniaDeeplink("cognia://issue?id=issue-2")).toMatchObject({
      kind: "open_issue",
      issueId: "issue-2",
    })
    expect(parseCogniaDeeplink("cognia://agent-task?id=task-2")).toMatchObject({
      kind: "open_agent_task",
      taskId: "task-2",
    })
  })

  it("keeps a malformed escape as written rather than throwing", () => {
    expect(parseCogniaDeeplink("cognia://issues/%E0%A4%A")).toMatchObject({
      kind: "open_issue",
      issueId: "%E0%A4%A",
    })
  })

  it("carries the OS-promotion wake token on scheduler task links", () => {
    expect(
      parseCogniaDeeplink("cognia://scheduler/task/%E0%A4%A?taskId=other&run=a%2Fb")
    ).toMatchObject({
      kind: "open_scheduler_task",
      taskId: "%E0%A4%A",
      runToken: "a/b",
    })
    const id = "job: a%2Fb/c "
    for (const target of [`/task/${encodeURIComponent(id)}`, `?taskId=${encodeURIComponent(id)}`]) {
      expect(parseCogniaDeeplink("cognia://scheduler" + target)).toMatchObject({
        kind: "open_scheduler_task",
        taskId: id,
      })
    }
    expect(parseCogniaDeeplink("cognia://scheduler/task/task-1?run=abc_DEF-9")).toMatchObject({
      kind: "open_scheduler_task",
      taskId: "task-1",
      runToken: "abc_DEF-9",
    })
    // Empty token = no token.
    expect(parseCogniaDeeplink("cognia://scheduler/task/task-1?run=")).toMatchObject({
      kind: "open_scheduler_task",
      taskId: "task-1",
      runToken: undefined,
    })
  })

  it("preserves mobile, connector, settings, and workspace routes", () => {
    expect(parseCogniaDeeplink("cognia://oauth/claude?code=c&state=s")).toMatchObject({
      kind: "oauth_callback",
      provider: "claude",
      code: "c",
      state: "s",
    })
    expect(parseCogniaDeeplink("cognia://im?conversationKey=matrix%3Abot%3Aroom")).toMatchObject({
      kind: "open_im",
      conversationKey: "matrix:bot:room",
    })
    expect(parseCogniaDeeplink("cognia://settings?tab=advanced")).toMatchObject({
      kind: "open_settings",
      settingsTab: "advanced",
    })
    expect(parseCogniaDeeplink("cognia://workspace?path=%2Ftmp%2Fproject")).toMatchObject({
      kind: "open_workspace",
      workspacePath: "/tmp/project",
    })
  })

  // F41: the web `/invite` page's "Open in the app" button.
  it("parses an invitation link, and one without a token, for /invite to answer", () => {
    expect(parseCogniaDeeplink("cognia://invite?token=AbC_123-xyz")).toEqual({
      kind: "open_invite",
      token: "AbC_123-xyz",
      raw: "cognia://invite?token=AbC_123-xyz",
    })
    expect(parseCogniaDeeplink("cognia://invite")).toEqual({
      kind: "open_invite",
      token: "",
      raw: "cognia://invite",
    })
  })

  it("parses the Logto authorization callback and keeps foreign logto paths unknown", () => {
    expect(parseCogniaDeeplink("cognia://logto/callback?code=abc&state=xyz&error=denied")).toEqual({
      kind: "logto_callback",
      code: "abc",
      state: "xyz",
      error: "denied",
      raw: "cognia://logto/callback?code=abc&state=xyz&error=denied",
    })
    expect(parseCogniaDeeplink("cognia://logto?code=abc&state=xyz")).toMatchObject({
      kind: "logto_callback",
      code: "abc",
      state: "xyz",
      error: null,
    })
    expect(parseCogniaDeeplink("cognia://logto/other")).toMatchObject({ kind: "unknown" })
  })

  it("parses the reverse-domain OIDC callback and nothing else on that scheme", () => {
    const raw = "cn.cognia.app:/auth/callback?code=abc&state=xyz"
    expect(parseCogniaDeeplink(raw)).toEqual({
      kind: "logto_callback",
      code: "abc",
      state: "xyz",
      error: null,
      raw,
    })
    expect(
      parseCogniaDeeplink("cn.cognia.app:/auth/callback?error=access_denied&state=xyz")
    ).toMatchObject({ kind: "logto_callback", code: null, error: "access_denied" })
    // An empty authority spells the same route.
    expect(parseCogniaDeeplink("cn.cognia.app:///auth/callback?code=c")).toMatchObject({
      kind: "logto_callback",
      code: "c",
    })
    // `auth` as a host, other paths and `cognia` routes on this scheme are unknown.
    for (const other of [
      "cn.cognia.app://auth/callback?code=c",
      "cn.cognia.app:/auth/other?code=c",
      "cn.cognia.app:/pair?payload=p",
      "cn.cognia.app:/logto/callback?code=c",
    ]) {
      expect(parseCogniaDeeplink(other)).toEqual({ kind: "unknown", raw: other })
    }
  })

  it("supports query fallbacks used by older shell integrations", () => {
    expect(parseCogniaDeeplink("cognia://pair?payload=pair-token")).toMatchObject({
      kind: "pair_qr",
      payload: "pair-token",
    })
    expect(parseCogniaDeeplink("cognia://pair/path-token")).toMatchObject({
      kind: "pair_qr",
      payload: "path-token",
    })
    expect(parseCogniaDeeplink("cognia://chat?id=chat-1")).toMatchObject({
      kind: "open_session",
      sessionId: "chat-1",
    })
    expect(parseCogniaDeeplink("cognia://workflow-run?workflowId=wf-q&runId=run-q")).toMatchObject({
      kind: "open_workflow_run",
      workflowId: "wf-q",
      runId: "run-q",
    })
    expect(parseCogniaDeeplink("cognia://scheduler?taskId=task-q")).toMatchObject({
      kind: "open_scheduler_task",
      taskId: "task-q",
    })
    expect(parseCogniaDeeplink("cognia://oauth?provider=openai")).toMatchObject({
      kind: "oauth_callback",
      provider: "openai",
      code: null,
      state: null,
    })
    expect(parseCogniaDeeplink("cognia://oauth")).toMatchObject({
      kind: "oauth_callback",
      provider: "default",
    })
  })

  it("keeps optional share and shell route fields optional", () => {
    expect(
      parseCogniaDeeplink(
        "cognia://share?title=Release%20notes&text=hello&url=https%3A%2F%2Fcognia.app"
      )
    ).toMatchObject({
      kind: "share_target",
      title: "Release notes",
      text: "hello",
      url: "https://cognia.app",
    })
    expect(parseCogniaDeeplink("cognia://share")).toMatchObject({
      kind: "share_target",
      text: undefined,
      url: undefined,
    })
    expect(parseCogniaDeeplink("cognia://im")).toMatchObject({
      kind: "open_im",
      conversationKey: undefined,
    })
    expect(parseCogniaDeeplink("cognia://settings")).toMatchObject({
      kind: "open_settings",
      settingsTab: undefined,
    })
    expect(parseCogniaDeeplink("cognia://workspace")).toMatchObject({
      kind: "open_workspace",
      workspacePath: undefined,
    })
    expect(parseCogniaDeeplink("cognia://workflow-run")).toMatchObject({
      kind: "open_workflow_run",
      workflowId: "",
      runId: "",
    })
    expect(parseCogniaDeeplink("cognia://scheduler/other")).toMatchObject({
      kind: "open_scheduler_task",
      taskId: undefined,
    })
  })

  it("returns unknown for malformed and foreign URLs", () => {
    expect(parseCogniaDeeplink("not a url").kind).toBe("unknown")
    expect(parseCogniaDeeplink("https://example.com").kind).toBe("unknown")
  })
})

describe("HTTPS App Links on the share host (WP2)", () => {
  // The build-time default share service (`lib/share/default-endpoint.ts`).
  const HOST = "https://share.cognia.cn"

  it("opens the pairing page with the invitation from the fragment, or the query", () => {
    const raw = `${HOST}/pair#payload=cgnp3%7Cabc`
    expect(parseCogniaDeeplink(raw)).toEqual({ kind: "pair_qr", payload: "cgnp3|abc", raw })
    expect(parseCogniaDeeplink(`${HOST}/pair/?payload=cgnp3%7Cq`)).toMatchObject({
      kind: "pair_qr",
      payload: "cgnp3|q",
    })
    expect(parseCogniaDeeplink(`${HOST}/pair?payload=cgnp3%7Cq#payload=cgnp3%7Ch`)).toMatchObject({
      payload: "cgnp3|h",
    })
    expect(parseCogniaDeeplink(`${HOST}/pair`)).toMatchObject({ kind: "pair_qr", payload: "" })
  })

  it("opens a public share link with its own query and fragment", () => {
    const raw = `${HOST}/share/view?c=AbCdEfGhIjKl#k=secret`
    expect(parseCogniaDeeplink(raw)).toEqual({
      kind: "open_share_view",
      search: "?c=AbCdEfGhIjKl",
      hash: "#k=secret",
      raw,
    })
    expect(parseCogniaDeeplink(`${HOST}/share/view/?c=x#k=y`)).toMatchObject({
      kind: "open_share_view",
      search: "?c=x",
      hash: "#k=y",
    })
  })

  it("claims nothing else, and never keeps a fragment on an unclaimed link", () => {
    for (const raw of [
      `${HOST}/share/viewer?c=x#k=secret`,
      `${HOST}/share/view/extra?c=x#k=secret`,
      `${HOST}/v1/share/x#k=secret`,
      `${HOST}/`,
      "https://evil.example/share/view?c=x#k=secret",
      "https://share.cognia.cn.evil.example/pair#payload=cgnp3%7Cabc",
      "https://user:pw@share.cognia.cn/pair#payload=cgnp3%7Cabc",
      "https://share.cognia.cn:8443/pair#payload=cgnp3%7Cabc",
      "http://share.cognia.cn/pair#payload=cgnp3%7Cabc",
    ]) {
      const route = parseCogniaDeeplink(raw)
      expect(route.kind).toBe("unknown")
      if (raw.startsWith("https:")) expect(route.raw).not.toContain("#")
    }
  })
})

describe("buildSessionDeeplink", () => {
  it("puts a path-safe id in the path, the form the CLI and companion mint", () => {
    expect(buildSessionDeeplink("s_lx2abc_9f3k2d")).toBe("cognia://session/s_lx2abc_9f3k2d")
  })

  it("moves an id that needs escaping to the query, which the parser decodes", () => {
    const link = buildSessionDeeplink("odd id/with#chars")
    expect(link).toBe("cognia://session?id=odd%20id%2Fwith%23chars")
    expect(parseCogniaDeeplink(link)).toMatchObject({
      kind: "open_session",
      sessionId: "odd id/with#chars",
    })
  })

  it("round-trips through the parser", () => {
    expect(parseCogniaDeeplink(buildSessionDeeplink("s_1"))).toMatchObject({
      kind: "open_session",
      sessionId: "s_1",
    })
  })
})

describe("conversation files links (ADR-0222)", () => {
  it("adds a files view to the session route", () => {
    expect(
      parseCogniaDeeplink("cognia://session/s1?view=files&path=%2Fworkspace%2Fa.ts&line=9")
    ).toEqual({
      kind: "open_session",
      sessionId: "s1",
      files: { path: "/workspace/a.ts", line: 9 },
      raw: "cognia://session/s1?view=files&path=%2Fworkspace%2Fa.ts&line=9",
    })
    expect(parseCogniaDeeplink("cognia://chat/c1?view=files")).toMatchObject({
      kind: "open_session",
      sessionId: "c1",
      files: {},
    })
  })

  it("opens just the conversation for an unknown view, and drops a climbing path", () => {
    const unknown = parseCogniaDeeplink("cognia://session/s1?view=diagram")
    expect(unknown).toEqual({
      kind: "open_session",
      sessionId: "s1",
      raw: "cognia://session/s1?view=diagram",
    })
    expect(
      parseCogniaDeeplink("cognia://session/s1?view=files&path=%2Fworkspace%2F..%2F..%2Fetc")
    ).toMatchObject({ files: {} })
  })
})
