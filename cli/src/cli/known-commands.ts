/**
 * The names the hand-written commands own, and what each does with the two
 * flags every command is asked for.
 *
 * This lives apart from the dispatcher because two callers need it and they
 * would otherwise import each other: `index.ts` decides whether a bare word
 * under `--print` is a command or the start of a prompt, and `api-dispatch.ts`
 * has to know which protocol groups it must not shadow.
 */
export interface CommandTraits {
  /** `--help` goes to the command, which holds more text than the global help does. */
  ownHelp?: true
  /**
   * What `--json` gets:
   * - `own`: the command shapes its answers and its failures itself.
   * - `answer`: one JSON answer on stdout, or one JSON failure on stderr.
   * - `progress`: the same, after the lines it writes to stderr while it runs
   *   (a sign-in link, a daemon's log).
   * - `none`: refused, because there is no JSON to answer with.
   */
  json: "own" | "answer" | "progress" | "none"
  /** What may follow the command, a verb being one word or more. For shell completion. */
  verbs?: readonly string[]
}

export const COMMANDS: Readonly<Record<string, CommandTraits>> = {
  run: { json: "own" },
  auth: { json: "answer", verbs: ["login", "status", "logout"] },
  config: { json: "answer", verbs: ["get", "set", "path"] },
  handoff: { json: "none" },
  resume: { json: "none" },
  chat: { json: "none", ownHelp: true },
  "workflow-chat": { json: "own", ownHelp: true },
  serve: { json: "none" },
  logto: { json: "progress", verbs: ["login", "status", "logout"] },
  "account-sync": {
    json: "none",
    verbs: [
      "status",
      "setup",
      "join",
      "recover",
      "approve",
      "deny",
      "devices",
      "revoke",
      "rotate",
      "recovery-key",
      "data",
    ],
  },
  lark: {
    json: "answer",
    ownHelp: true,
    verbs: ["list", "approve", "reject", "disable", "enable", "unlink", "tenant", "sweep"],
  },
  eval: {
    json: "progress",
    ownHelp: true,
    verbs: ["preflight", "run", "status", "report", "export"],
  },
  durability: { json: "answer", ownHelp: true, verbs: ["verify", "compact"] },
  sdk: {
    json: "answer",
    ownHelp: true,
    verbs: [
      "capabilities",
      "sessions",
      "info",
      "messages",
      "rename",
      "tag",
      "fork",
      "delete",
      "settings",
    ],
  },
  x: { json: "none", ownHelp: true, verbs: ["claude", "codex"] },
  rpc: { json: "none", ownHelp: true },
  worker: {
    json: "progress",
    verbs: [
      "enroll",
      "bind",
      "list",
      "remove",
      "connect",
      "daemon start",
      "daemon stop",
      "daemon restart",
      "daemon pause",
      "daemon resume",
      "daemon status",
      "daemon diagnose",
      "daemon logs",
      "daemon gc",
      "tasks",
      "runs",
      "diff",
      "undo",
      "settle",
      "service install",
      "service uninstall",
    ],
  },
  attach: { json: "none" },
  detach: { json: "none" },
  sync: { json: "none", verbs: ["status"] },
  backend: {
    json: "none",
    verbs: ["install", "doctor", "remove", "inspect", "rollback", "recover"],
  },
  security: { json: "progress", verbs: ["report", "scan"] },
  provider: {
    json: "answer",
    ownHelp: true,
    verbs: ["capabilities", "models", "balance", "limits", "usage", "probe"],
  },
  update: { json: "progress", verbs: ["check"] },
  api: {
    json: "own",
    ownHelp: true,
    verbs: ["call", "list", "groups", "describe", "schema", "request", "events"],
  },
  host: {
    json: "own",
    ownHelp: true,
    verbs: ["add", "list", "use", "show", "login", "remove", "path"],
  },
  completions: { json: "none", ownHelp: true, verbs: ["bash", "zsh"] },
  prompts: { json: "answer", verbs: ["list", "show", "set", "reset", "export", "import"] },
  // Team files on the collaboration server (ADR-0262). The Host's own
  // `files_library_*` commands moved under `files host <action>`.
  files: {
    json: "own",
    ownHelp: true,
    verbs: [
      "ls",
      "stat",
      "versions",
      "upload",
      "download",
      "cat",
      "mv",
      "rm",
      "restore",
      "token",
      "host",
    ],
  },
}

export const KNOWN_COMMANDS: ReadonlySet<string> = new Set(Object.keys(COMMANDS))
