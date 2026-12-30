/**
 * Command dispatcher for `cognia-agent`. `main(argv)` returns an exit code so
 * it unit-tests without touching `process.exit`. The thin executable wrapper
 * lives in `entry.ts`.
 */

import { boolFlag, parseArgv, type ParsedArgs } from "./args"
import type { runCommand as defaultRun } from "./run-command"
import type { authCommand as defaultAuth } from "./auth-command"
import type { configCommand as defaultConfig } from "./config-command"
import type {
  handoffCommand as defaultHandoff,
  resumeCommand as defaultResume,
} from "./handoff-cmd"
import type { chatCommand as defaultChat } from "./chat"
import type { logtoCommand as defaultLogto } from "./logto-command"
import type { accountSyncCommand as defaultAccountSync } from "./account-sync-command"
import type { promptsCommand as defaultPrompts } from "./prompts-command"
import type { larkCommand as defaultLark } from "./lark-command"
import type { evalCommand as defaultEval } from "./eval-command"
import type { durabilityCommand as defaultDurability } from "./durability-command"
import type { sdkCommand as defaultSdk } from "./sdk-command"
import type { serveCommand as defaultServe } from "../serve/serve-command"
import type { backendCommand as defaultBackend } from "./backend-command"
import type { xCommand as defaultX } from "./x-command"
import type { rpcCommand as defaultRpc } from "./rpc-command"
import type { workerCommand as defaultWorker } from "./worker-command"
import type { securityCommand as defaultSecurity } from "./security-command"
import type { providerCommand as defaultProvider } from "./provider-command"
import type { updateCommand as defaultUpdate } from "./update-command"
import type {
  attachCommand as defaultAttach,
  detachCommand as defaultDetach,
  syncStatusCommand as defaultSyncStatus,
} from "../handoff/host-state-client"
import type { apiCommand as defaultApi } from "./api-command"
import type { hostCommand as defaultHost } from "./host-command"
import type { filesCommand as defaultFiles } from "./files-command"
import { fatalExitCode } from "./entry-runtime"
import { usageFailure } from "./errors"
import { COMMANDS, KNOWN_COMMANDS } from "./known-commands"
import { jsonAnswer, realOutput, withJsonFailure, type OutputSink } from "./output"
import { VERSION } from "../version"

export { VERSION }

export const CHAT_CLI_HELP = `cognia-agent chat — interactive terminal coding agent

Usage:
  cognia-agent [flags]                        (interactive TTY enters chat)
  cognia-agent chat ["<initial prompt>"] [flags]

Flags:
  -c, --continue        resume the most recent session at launch
      --resume [id]     resume a session by id (bare → session picker)
      --no-session      ephemeral incognito session (do not persist transcript/history)
      --model m         override the active model
      --provider p      override the active provider
      --backend id      host builtin (default) or an external-agent preset
      --cwd dir         working directory
      --plugin-tools    expose in-tree first-party plugin tools
      --dev-plugins     load repo plugins/<id> as live dev plugins
      --bypass          disarm approval gates for this session only
      --verbose         show info + debug library logs on stderr
  -h, --help            show this help
`

export const HELP = `cognia-agent — standalone Cognia coding agent

Usage:
  cognia-agent backend install <backend>               install a Cognia-managed agent runtime
  cognia-agent backend doctor <backend> [--profile p]  check an installed runtime
  cognia-agent backend remove <backend>                remove an installed runtime
  cognia-agent backend <inspect|rollback> <backend>    show both kept copies, or go back
  cognia-agent backend recover <backend> --use previous|live
                     settle an update that stopped halfway
  cognia-agent x <claude|codex> [--model m] [--bypass]  launch an external coding agent
                    [--resume id] [-- <passthrough args>]   through cognia's gateway
  cognia-agent workflow-chat --trust-frontend <id>       private workflow session (JSONL)
  cognia-agent chat [--continue | --resume [id]]       interactive terminal agent
                    [--backend builtin|codex|claude-code|<preset>]
                    [--plugin-tools] [--dev-plugins] [--bypass]
  cognia-agent -p "<prompt>"                            headless one-shot (alias of run)
  cognia-agent run "<prompt>" [--model m] [--provider p] [--protocol openai|anthropic|…]
                              [--provider-account name] [--cwd dir]
                              [--system s] [--allow a,b] [--yes] [--max-turns n]
                              [--output-format text|json|stream-json] [--json]
                              [--timeout 30s] [--handoff]
                              [--plugin-tools] [--dev-plugins [--dev-plugins-dir d]]
  cognia-agent handoff <sessionId>          push a session to the desktop app
  cognia-agent attach --target <id> [--session <id>]  attach to HostState
  cognia-agent detach                       leave attached mode; keep standalone JSONL
  cognia-agent sync status                  show attached HostState status
  cognia-agent resume <id> ["<prompt>"]     continue a desktop hand-back (prompts on TTY)
  cognia-agent update [check] [--yes] [--json]         upgrade the CLI through its
                                                       own package manager
  cognia-agent auth <login|status|logout> [--provider p] [--api-key k]
                     [--name account] [--all] [--provider-account account]
                     one provider can keep several named accounts; login and
                     logout act on "default" unless --name names another
  cognia-agent logto <login|status|logout>          Cognia account (default) or Logto session
                     [--provider feishu|github|google|apple] [--switch-account]
                     [--issuer u] [--client-id id] [--resource api] [--scope a,b] [--org id]
                     [--device]   sign in to a self-hosted Logto with a code approved on
                                  another device (no browser on this machine)
  cognia-agent account-sync <status|setup|join|recover|approve|deny|devices|
                             revoke|rotate|recovery-key|data> [--name n] [--kit file]
                     [--merge|--replace] [--account id]
                     enroll this host in account sync (preview; COGNIA_ACCOUNT_SYNC=1);
                     sign in first with \`cognia-agent logto login\`
  cognia-agent config <get|set|path> [key] [value]
                     config set agentBackends.<backend>.piExtensionPolicy
                       isolated|global|trusted-project
                       Pi only: how much of your own Pi stack a Cognia session
                       loads. Default isolated (Pi starts without extensions),
                       which also hides every model an extension of yours adds.
                     config set sandbox.enabled true|false
                       Whether tools run inside the OS sandbox. Default true, which
                       on Windows refuses git and other tools that start a program,
                       and also commands and file edits unless WSL2 has bubblewrap
                       and python3-seccomp.
  cognia-agent prompts <list|show|set|reset|export|import> [id|file]
                     [--scope account|workspace|agent|session] [--target id]
                     [--file f] [--output f] [--map scope:from=to[,…]] [--yes]
                     [--group g] [--modified] [--json]
                     the Prompt Center's prompt overrides in this CLI's store;
                     --scope workspace defaults to the workspace mounting the cwd
  cognia-agent eval <preflight|run|status|report|export> ...
  cognia-agent lark <list|approve|reject|disable|enable|unlink|tenant|sweep>
                     [--adapter id] [--user id] [--server-url u] [--json]
                     Feishu identity registry admin for headless installs
                     (COGNIA_SERVICE_TOKEN / COGNIA_SERVER_URL /
                      COGNIA_LARK_ADAPTER_ID via env)
  cognia-agent durability <verify|compact>
                     --account <id> | --root <path> (verify only) [--home dir] [--json]
                     headless persistence: verify the SQLite store, VACUUM it
  cognia-agent sdk <capabilities|sessions|info|messages|rename|tag|fork|delete|settings>
                     typed Claude Agent SDK management (never raw option JSON)
  cognia-agent provider <capabilities|models|balance|limits|usage|probe>
                     [--provider id] [--operation id] [--refresh] [--days n]
                     [--model m] [--host name] [--local] [--admin-lease l] [--live] [--yes] [--json]
                     the provider operation plane: profiles, inventory, meters, spend, probes;
                     balance and probe follow the selected Host, the rest answer here
  cognia-agent api <call|list|groups|describe|schema|request> ...
                     every command a Cognia Host exposes, driven from the frozen
                     protocol contract. Derived resource commands mirror it:
                     \`cognia-agent plugin list\` is \`api call plugin_list\`
  cognia-agent host <add|list|use|show|login|remove|path> ...
                     the hosts this CLI can call, and where each value came from
  cognia-agent files <ls|stat|versions|upload|download|cat|mv|rm|restore|token> ...
                     a workspace's team files on the collaboration server
                     (team:<workspace>/<path>); no Host needed. Resumable,
                     verified transfers; --json and stable exit codes.
                     \`files host <action>\` is the Host's local Files library
                     (formerly \`files library-*\`). See cognia-agent files --help
  cognia-agent completions <bash|zsh>       print a completion script for your shell
  cognia-agent rpc [--model m] [--provider p] [--backend id]
  Bidirectional JSON-RPC 2.0 host on stdin/stdout (for @cognia/agent)
  cognia-agent worker <enroll|bind|list|remove|connect|daemon|service>
                     [--repository-ref ref] [--path path] [--config file]
                     [--server-url u] [--tenant-id id] [--enrollment token]
                     [--max-active-turns n] [--json]
  cognia-agent worker daemon <start|stop|restart|pause|resume|status|diagnose|logs|gc>
                     [--profile name] [--foreground] [--timeout seconds] [-n lines]
                     background worker lifecycle; each profile is its own device
  cognia-agent worker <tasks [--session-id id] | runs --task-id id |
                      diff --run-id id [--path file] | undo --run-id id |
                      settle --run-id id --executor-stopped> [--json]
                     review, revert or close the runs this worker kept
  cognia-agent worker service <install|uninstall> [--profile name]
                     start the worker daemon at login (launchd / systemd / schtasks)
  cognia-agent security report --input <file> [--target t]
  cognia-agent security scan --target <t> --authorized
                     [--fail-on critical|high|medium|low|info] [--only-new]
                     [--baseline f.sarif] [--sarif out.sarif] [--json]
                     evaluate a scanner artifact (or run strix, then evaluate).
                     Exit 0 clean / 1 inconclusive or unauthorized / 2 threshold met.
                     LLM credentials come from env (LLM_API_KEY), never a flag
  cognia-agent serve [--server-url u] [--account id] [--home dir]
                                                     headless brain for cognia-server
                     (COGNIA_SERVER_URL / COGNIA_SERVICE_TOKEN / COGNIA_BRIDGE_URL /
                      COGNIA_LOCAL_ACCOUNT_ID / COGNIA_DATA_DIR via env)

Headless prompt is read from the argument AND piped stdin
  (echo "context" | cognia-agent -p "summarize this").

Flags:
  -p, --print           headless one-shot turn without the 'run' keyword
  -y, --yes             approve all tool requests (non-interactive / CI)
  -c, --continue        chat: resume the most recent session at launch
      --resume [id]     chat: resume a session by id (bare → session picker)
      --engine id       built-in engine for run/chat (ai-sdk or claude-agent-sdk)
      --engine-mode id  enhanced, minimal (ai-sdk) or pure (claude-agent-sdk)
      --runtime-meter on|off       show per-step AI SDK resource facts
      --bash-max-timeout-ms n      AI SDK shell limit (1000–86400000)
      --expect-endpoint url        run only on this endpoint or provider-default
      --require-trusted-workspace  fail before running in a restricted folder
      --backend id      chat: host builtin (default) or an external-agent preset
      --output-format   text (default) | json (one result object) | stream-json (JSONL)
      --json            alias for --output-format stream-json. On another
                        command: one JSON answer on stdout, a failure as one JSON
                        object on stderr; a command without one refuses the flag
      --max-turns n     cap the agentic loop for this run, on every engine; an
                        external agent whose steps cannot be counted is refused
      --timeout 30s     run: end the turn after this long, start-up included
                        (500ms, 30s, 2m; a bare number is milliseconds)
      --handoff         run: continue the session in the running desktop app
      --plugin-tools    expose in-tree first-party plugin tools to the agent
      --verbose         run/chat: show info + debug library logs on stderr
                        (default: warnings and errors only; COGNIA_LOG_LEVEL overrides)
      --dev-plugins     also load the repo's plugins/<id> as live dev plugins
      --bypass          start with every approval gate disarmed (alias:
                        --dangerously-skip-permissions). Session-only — it is
                        never written to config.json. The hosted external agent
                        gets the same mode and sandbox; chat asks to confirm once
  -h, --help            show this help
  -v, --version         print the version

Exit codes of run: 0 answered, 1 the turn failed or ran out of time, 2 the
command line or config cannot be used, 3 answered but --handoff did not reach
the desktop, 130 / 143 stopped by SIGINT / SIGTERM.
`

/** Where the usage lines end and the flags of a turn begin. */
const TURN_FLAGS_START = "\nHeadless prompt is read"

/** What `<command> --help` prints: the command's own lines of {@link HELP}. */
export function commandHelp(command: string): string {
  const flagsAt = HELP.indexOf(TURN_FLAGS_START)
  const names = command === "run" ? ["run", "-p"] : [command]
  const usage = HELP.slice(0, flagsAt)
    .split(/\n(?= {2}cognia-agent )/)
    .slice(1)
    .filter((block) => names.includes(block.trimStart().split(/\s+/)[1]!))
  return (
    `Usage:\n${usage.join("\n").trimEnd()}\n` +
    (command === "run" ? HELP.slice(flagsAt) : "\nAll commands: cognia-agent --help\n")
  )
}

export interface MainDeps {
  run?: typeof defaultRun
  auth?: typeof defaultAuth
  config?: typeof defaultConfig
  handoff?: typeof defaultHandoff
  resume?: typeof defaultResume
  chat?: typeof defaultChat
  logto?: typeof defaultLogto
  accountSync?: typeof defaultAccountSync
  prompts?: typeof defaultPrompts
  serve?: typeof defaultServe
  lark?: typeof defaultLark
  eval?: typeof defaultEval
  durability?: typeof defaultDurability
  sdk?: typeof defaultSdk
  x?: typeof defaultX
  rpc?: typeof defaultRpc
  worker?: typeof defaultWorker
  attach?: typeof defaultAttach
  detach?: typeof defaultDetach
  syncStatus?: typeof defaultSyncStatus
  backend?: typeof defaultBackend
  security?: typeof defaultSecurity
  provider?: typeof defaultProvider
  update?: typeof defaultUpdate
  api?: typeof defaultApi
  host?: typeof defaultHost
  files?: typeof defaultFiles
  out?: OutputSink
  /** Injectable TTY probe for bare-launch routing (`cognia-agent` → chat on TTY, P01). */
  isTty?: () => boolean
}

export async function main(argv: string[], deps: MainDeps = {}): Promise<number> {
  const out = deps.out ?? realOutput
  const args = parseArgv(argv)

  if (args.version) {
    out.write(`${VERSION}\n`)
    return 0
  }
  if (args.help) {
    const traits = args.command === undefined ? undefined : COMMANDS[args.command]
    if (args.command === "workflow-chat") {
      out.write((await import("./workflow-chat-command")).WORKFLOW_HELP)
      return 0
    }
    if (args.command === "chat") {
      out.write(CHAT_CLI_HELP)
      return 0
    }
    if (traits?.ownHelp) return dispatch(args, argv, deps, out)
    if (args.command && traits) {
      out.write(commandHelp(args.command))
      return 0
    }
    if (args.command) {
      const { matchDerived, dispatchDerived } = await import("./api-dispatch")
      const derivedHelp = matchDerived(args)
      if (derivedHelp) return dispatchDerived(args, derivedHelp, { out, argv })
    }
    out.write(HELP)
    return 0
  }

  // Headless shorthand: `cognia-agent -p "<prompt>"` (no `run` keyword).
  if (boolFlag(args, "print") && !KNOWN_COMMANDS.has(args.command ?? "")) {
    const promptOverride = [args.command, ...args.positionals].filter(Boolean).join(" ")
    const fn = deps.run ?? (await import("./run-command")).runCommand
    return fn(args, { out, promptOverride })
  }

  if (!args.command) {
    const isTty = deps.isTty ?? (() => Boolean(process.stdout.isTTY && process.stdin.isTTY))
    if (isTty()) {
      const fn = deps.chat ?? (await import("./chat")).chatCommand
      return fn({ ...args, command: "chat" }, { out })
    }
    out.error(HELP)
    return 2
  }

  const json = args.flags.json === true ? COMMANDS[args.command]?.json : undefined
  if (json === "none") {
    return usageFailure(withJsonFailure(out), `${args.command} does not answer in JSON`, [
      "drop --json",
      `cognia-agent ${args.command} --help`,
    ])
  }
  if (json === "answer" || json === "progress") {
    const answer = jsonAnswer(out, json === "progress")
    let code: number
    try {
      code = await dispatch(args, argv, deps, answer.out)
    } catch (error) {
      answer.out.error(error instanceof Error ? error.message : String(error))
      code = fatalExitCode(error)
    }
    answer.finish(code)
    return code
  }
  return dispatch(args, argv, deps, out)
}

/** What `cognia-agent <command> --help` prints. */
async function helpOf(command: string): Promise<string> {
  let text = ""
  const write = (chunk: string) => (text += chunk)
  await main([command, "--help"], { out: { write, error: write, json: () => undefined } })
  return text
}

/** Run the command a parsed line names, writing through `out`. */
async function dispatch(
  args: ParsedArgs,
  argv: string[],
  deps: MainDeps,
  out: OutputSink
): Promise<number> {
  // Lazy dynamic imports keep `--version`, `--help`, and interactive `chat`
  // from parsing every subcommand tree at startup.
  switch (args.command) {
    case "help":
      out.write(HELP)
      return 0
    case "version":
      out.write(`${VERSION}\n`)
      return 0
    case "run":
      return (deps.run ?? (await import("./run-command")).runCommand)(args, { out })
    case "auth":
      return (deps.auth ?? (await import("./auth-command")).authCommand)(args, { out })
    case "config":
      return (deps.config ?? (await import("./config-command")).configCommand)(args, { out })
    case "handoff":
      return (deps.handoff ?? (await import("./handoff-cmd")).handoffCommand)(args, { out })
    case "resume":
      return (deps.resume ?? (await import("./handoff-cmd")).resumeCommand)(args, { out })
    case "workflow-chat":
      return (await import("./workflow-chat-command")).workflowChatCommand(argv.slice(1), out)
    case "chat":
      return (deps.chat ?? (await import("./chat")).chatCommand)(args, { out })
    case "logto":
      return (deps.logto ?? (await import("./logto-command")).logtoCommand)(args, { out })
    case "account-sync":
      return (deps.accountSync ?? (await import("./account-sync-command")).accountSyncCommand)(
        args,
        { out }
      )
    case "prompts":
      return (deps.prompts ?? (await import("./prompts-command")).promptsCommand)(args, { out })
    case "serve":
      return (deps.serve ?? (await import("../serve/serve-command")).serveCommand)(args, { out })
    case "lark":
      return (deps.lark ?? (await import("./lark-command")).larkCommand)(args, { out })
    case "eval":
      return (deps.eval ?? (await import("./eval-command")).evalCommand)(args, { out })
    case "durability":
      return (deps.durability ?? (await import("./durability-command")).durabilityCommand)(args, {
        out,
      })
    case "sdk":
      return (deps.sdk ?? (await import("./sdk-command")).sdkCommand)(args, { out }).catch(
        (error) => {
          out.error(error instanceof Error ? error.message : String(error))
          return 1
        }
      )
    case "backend":
      return (deps.backend ?? (await import("./backend-command")).backendCommand)(args, { out })
    case "x":
      return (deps.x ?? (await import("./x-command")).xCommand)(args, { out })
    case "rpc":
      return (deps.rpc ?? (await import("./rpc-command")).rpcCommand)(args, { out })
    case "worker":
      return (deps.worker ?? (await import("./worker-command")).workerCommand)(args, { out })
    case "attach":
      return (deps.attach ?? (await import("../handoff/host-state-client")).attachCommand)(args, {
        out,
      })
    case "detach":
      return (deps.detach ?? (await import("../handoff/host-state-client")).detachCommand)(args, {
        out,
      })
    case "sync":
      return (deps.syncStatus ?? (await import("../handoff/host-state-client")).syncStatusCommand)(
        args,
        { out }
      )
    case "security":
      return (deps.security ?? (await import("./security-command")).securityCommand)(args, { out })
    case "update":
      return (deps.update ?? (await import("./update-command")).updateCommand)(args, { out })
    case "provider":
      return (deps.provider ?? (await import("./provider-command")).providerCommand)(args, { out })
    case "api":
      return (deps.api ?? (await import("./api-command")).apiCommand)(args, { out, argv })
    case "host":
      return (deps.host ?? (await import("./host-command")).hostCommand)(args, { out })
    case "files":
      return (deps.files ?? (await import("./files-command")).filesCommand)(args, { out, argv })
    case "completions": {
      const { completionsCommand } = await import("./completions-command")
      return completionsCommand(args, { out, helpOf })
    }
    default: {
      const { matchDerived, dispatchDerived } = await import("./api-dispatch")
      const derived = matchDerived(args)
      if (derived) return dispatchDerived(args, derived, { out, argv })
      out.error(`unknown command "${args.command}"\n\n${HELP}`)
      return 2
    }
  }
}
