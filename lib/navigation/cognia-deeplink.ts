/**
 * Platform-neutral parser for every first-party `cognia://` route, plus the
 * one route on the reverse-domain scheme (`cn.cognia.app:/auth/callback`) and
 * the HTTPS Android App Links and iOS Universal Links (see `parseAppLink`).
 */
import { parseShareId } from "@/lib/capacitor/share-intent"
import { parseFilesViewParams, type ParsedFilesView } from "@/lib/filespace/link-params"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"

export type CogniaDeeplinkRoute =
  | { kind: "plugin_auth_callback"; raw: string }
  | {
      kind: "oauth_callback"
      provider: string
      code: string | null
      state: string | null
      raw: string
    }
  | {
      /**
       * The authorization response landing on the native application:
       * `cognia://logto/callback?code=…&state=…` from a Logto issuer, or
       * `cn.cognia.app:/auth/callback?…` from any other OIDC issuer
       * (`nativeCallbackUriFor` in `lib/logto/client.ts`). Consumed by the cloud
       * sign-in gate on the desktop and by the Capacitor drivers; carries the
       * raw parameters and no verdict, because only the flow that minted the
       * `state` can validate it.
       */
      kind: "logto_callback"
      code: string | null
      state: string | null
      error: string | null
      raw: string
    }
  | { kind: "pair_qr"; payload: string; raw: string }
  /**
   * A public share link (`<share host>/share/view?c=…#k=…`) the Android app
   * opened through App Links. `search` and `hash` are the link's own, the key
   * in the fragment included; the app opens its in-app copy of the viewer with
   * them, reading from the share host the link was verified on.
   */
  | { kind: "open_share_view"; search: string; hash: string; raw: string }
  | {
      kind: "open_session"
      sessionId: string
      /**
       * `?view=files[&path=…][&line=…]` (ADR-0222): open the conversation's
       * Files panel, or one file in it. Absent on a plain conversation link;
       * a link with an unknown `view` opens the conversation only.
       */
      files?: ParsedFilesView
      raw: string
    }
  /**
   * One issue on the board (`cognia://issues/<id>`). The Browser Companion
   * mints these for a page filed as an issue; `/issues?id=` is the page.
   */
  | { kind: "open_issue"; issueId: string; raw: string }
  /**
   * One agent task (`cognia://agent-tasks/<id>`). Minted by the Browser
   * Companion for a page handed to an agent. There is no page of its own —
   * the task board lives with the agent in Settings → Characters — so the
   * desktop resolves it at click time: the task's conversation when it has
   * one, the board otherwise.
   */
  | { kind: "open_agent_task"; taskId: string; raw: string }
  | {
      kind: "share_target"
      title?: string
      text?: string
      url?: string
      /** Per-share id the Android shell mints; tells a replayed launch from a new share. */
      shareId?: string
      /**
       * The share also carried files, which the shell copied under `shareId`
       * (`lib/capacitor/share-intake.ts`). Only a flag: a file is never named on
       * the link, and without a valid `shareId` there is nothing to ask for.
       */
      files?: true
      raw: string
    }
  | { kind: "open_workflow_run"; workflowId: string; runId: string; raw: string }
  | { kind: "open_im"; conversationKey?: string; raw: string }
  | {
      kind: "open_scheduler_task"
      taskId?: string
      /**
       * Promotion wake-up token (`?run=<token>`), present only on links minted
       * by the OS-scheduler promotion. The desktop handler runs the task iff it
       * matches the task's stored token; without it the link only navigates.
       */
      runToken?: string
      raw: string
    }
  | { kind: "open_settings"; settingsTab?: string; raw: string }
  | { kind: "open_workspace"; workspacePath?: string; raw: string }
  /**
   * An organization or workspace invitation handed to the installed app
   * (`cognia://invite?token=…`, F41): the web `/invite` page's "Open in the
   * app" button, or a link shared in a chat. The token is not checked here;
   * `/invite` keeps a well-formed one for the sign-in gate and refuses the
   * rest in words, the same as for a web link.
   */
  | { kind: "open_invite"; token: string; raw: string }
  | { kind: "unknown"; raw: string }

/** The RFC 8252 private-use scheme of `OIDC_NATIVE_CALLBACK_URI`. */
const OIDC_CALLBACK_PROTOCOL = "cn.cognia.app:"

/**
 * The reverse-domain scheme carries exactly one route, spelled without an
 * authority (`cn.cognia.app:/auth/callback`). Anything else on it, including
 * `cn.cognia.app://auth/callback` where `auth` would be a host, is unknown.
 */
function parseOidcCallback(url: URL, raw: string): CogniaDeeplinkRoute {
  if (url.hostname !== "" || url.pathname !== "/auth/callback") return { kind: "unknown", raw }
  return {
    kind: "logto_callback",
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    error: url.searchParams.get("error"),
    raw,
  }
}

/**
 * An HTTPS link no route claims. Its fragment is dropped from `raw`: on the
 * share host it can hold a share key or a pairing invitation, and an unknown
 * route is logged.
 */
function unclaimedHttpsLink(url: URL): CogniaDeeplinkRoute {
  const bare = new URL(url.href)
  bare.hash = ""
  return { kind: "unknown", raw: bare.href }
}

/**
 * The app claims the same HTTPS links via Android App Links and iOS
 * Universal Links. These open the pairing page and public share viewer on
 * the share service's own host,
 * whose assetlinks.json and apple-app-site-association files vouch for
 * the app. Only the share service this build talks to
 * (`defaultShareBaseUrl`) is claimed, since the viewer reads the share from
 * there; `mobile/scripts/android-app-links.test.mjs` pins the manifest to it.
 */
function parseAppLink(url: URL, raw: string): CogniaDeeplinkRoute {
  let base: URL
  try {
    base = new URL(defaultShareBaseUrl())
  } catch {
    return unclaimedHttpsLink(url)
  }
  if (url.origin !== base.origin || url.username || url.password) return unclaimedHttpsLink(url)
  const prefix = base.pathname.replace(/\/+$/, "")
  const path = url.pathname.replace(/\/$/, "")
  if (path === `${prefix}/pair`) {
    // The fragment is the canonical carrier (`lib/qr/pair-link.ts`); the query
    // form is read too, as the `/pair` page reads it. The page validates it.
    const fromHash = new URLSearchParams(url.hash.replace(/^#/, "")).get("payload")?.trim()
    const fromQuery = url.searchParams.get("payload")?.trim()
    return { kind: "pair_qr", payload: fromHash || fromQuery || "", raw }
  }
  if (path === `${prefix}/share/view`) {
    return { kind: "open_share_view", search: url.search, hash: url.hash, raw }
  }
  return unclaimedHttpsLink(url)
}

export function parseCogniaDeeplink(raw: string): CogniaDeeplinkRoute {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { kind: "unknown", raw }
  }
  if (url.protocol === OIDC_CALLBACK_PROTOCOL) return parseOidcCallback(url, raw)
  if (url.protocol === "https:") return parseAppLink(url, raw)
  if (url.protocol !== "cognia:") return { kind: "unknown", raw }

  const host = url.hostname || url.pathname.replace(/^\/+/, "").split("/")[0] || ""
  const path = url.pathname.replace(/^\/+/, "")
  const params = url.searchParams

  if (host === "auth" && path === "callback" && !url.username && !url.password && !url.port) {
    return { kind: "plugin_auth_callback", raw }
  }

  if (host === "oauth") {
    return {
      kind: "oauth_callback",
      provider: path || params.get("provider") || "default",
      code: params.get("code"),
      state: params.get("state"),
      raw,
    }
  }
  if (host === "logto" && (path === "" || path === "callback")) {
    return {
      kind: "logto_callback",
      code: params.get("code"),
      state: params.get("state"),
      error: params.get("error"),
      raw,
    }
  }
  if (host === "pair") {
    return { kind: "pair_qr", payload: params.get("payload") ?? path, raw }
  }
  if (host === "session" || host === "chat") {
    const files = parseFilesViewParams(params)
    return {
      kind: "open_session",
      sessionId: path || params.get("id") || "",
      ...(files ? { files } : {}),
      raw,
    }
  }
  if (host === "issues" || host === "issue") {
    return { kind: "open_issue", issueId: firstSegment(path) || params.get("id") || "", raw }
  }
  if (host === "agent-tasks" || host === "agent-task") {
    return {
      kind: "open_agent_task",
      taskId: firstSegment(path) || params.get("id") || "",
      raw,
    }
  }
  if (host === "share") {
    const shareId = parseShareId(params.get("shareId"))
    return {
      kind: "share_target",
      title: params.get("title") ?? undefined,
      text: params.get("text") ?? undefined,
      url: params.get("url") ?? undefined,
      shareId,
      ...(shareId && params.get("files") === "1" ? { files: true as const } : {}),
      raw,
    }
  }
  if (host === "workflow-run") {
    const parts = path.split("/").filter(Boolean)
    return {
      kind: "open_workflow_run",
      workflowId: parts[0] ?? params.get("workflowId") ?? "",
      runId: parts[1] ?? params.get("runId") ?? "",
      raw,
    }
  }
  if (host === "im") {
    return { kind: "open_im", conversationKey: params.get("conversationKey") ?? undefined, raw }
  }
  if (host === "scheduler") {
    const parts = path.split("/").filter(Boolean)
    const runToken = params.get("run")
    return {
      kind: "open_scheduler_task",
      taskId: parts[0] === "task" ? parts[1] : (params.get("taskId") ?? undefined),
      runToken: runToken && runToken.length > 0 ? runToken : undefined,
      raw,
    }
  }
  if (host === "settings") {
    return { kind: "open_settings", settingsTab: params.get("tab") ?? undefined, raw }
  }
  if (host === "workspace") {
    return { kind: "open_workspace", workspacePath: params.get("path") ?? undefined, raw }
  }
  if (host === "invite") {
    return { kind: "open_invite", token: params.get("token")?.trim() ?? "", raw }
  }
  return { kind: "unknown", raw }
}

/**
 * The first path segment, percent-decoded.
 *
 * The Browser Companion builds these links with `encodeURIComponent`, so an id
 * with a reserved character arrives escaped. A malformed escape is kept as
 * written rather than thrown: the lookup it feeds then finds nothing, which is
 * the right answer for an id nobody minted.
 */
function firstSegment(path: string): string {
  const segment = path.split("/").filter(Boolean)[0] ?? ""
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Session ids the path form can carry verbatim (what `newId` mints). */
const PATH_SAFE_ID = /^[A-Za-z0-9._~-]+$/

/**
 * The `cognia://` link that opens one conversation — the inverse of the
 * `open_session` branch above, which is how the OS hands it back.
 *
 * The parser reads the path undecoded, so only an id that needs no escaping
 * goes in the path (`cognia://session/<id>`, the form the CLI's `open` prints
 * and the Browser Companion mints); anything else rides the `id` query
 * parameter, which `URLSearchParams` does decode.
 */
export function buildSessionDeeplink(sessionId: string): string {
  if (PATH_SAFE_ID.test(sessionId)) return `cognia://session/${sessionId}`
  return `cognia://session?id=${encodeURIComponent(sessionId)}`
}
