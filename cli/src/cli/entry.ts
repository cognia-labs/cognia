/**
 * Executable entry for the `cognia-agent` binary. Thin wrapper: pick the role,
 * run it, map the exit code to the process. The shebang is added by the esbuild
 * bundle (see scripts/build/build-cli.mjs), not here, so the TS stays importable.
 *
 * The packaged binary is multi-call (see ./role): with `COGNIA_ROLE=sidecar` it
 * runs the Node sidecar host (the CLI self-execs it that way to launch the
 * sidecar without a system Node); otherwise it runs the CLI agent. Both branches
 * use dynamic imports so the sidecar role never pulls in the CLI's IndexedDB
 * preamble, and the CLI role still loads that preamble FIRST — before any
 * `@/lib` module — exactly as the static import used to guarantee.
 */

import { VERSION } from "../version"
import { BUILTIN_HOOK_FLAG, selectRole } from "./role"
import {
  handleFatalEntrypointError,
  withCliProductionEnvironment,
  installClosedPipeHandler,
  loadCliReactRuntime,
  normalizeProcessExitCode,
  runProcessEntrypoint,
} from "./entry-runtime"

/**
 * Pure control-plane / config / durability commands that touch no Dexie tables,
 * React/Ink UI, vector adapters, or local external-agent process table. Running
 * them directly avoids ~150-300 ms of host-runtime preamble on every invocation.
 */
const LIGHTWEIGHT_COMMANDS = new Set(["config", "auth", "update", "durability", "host", "api"])

async function boot(): Promise<number> {
  const role = selectRole(process.env)
  if (role === "sidecar") {
    const { runSidecarRole } = await import("../runtime/sidecar-role")
    await runSidecarRole()
    // The sidecar's readline loop keeps the process alive; this return is nominal.
    return 0
  }
  if (role === "tool-bridge") {
    // An external agent spawned us as its Cognia tool-host MCP server. Like the
    // sidecar role this must NOT load the CLI's IndexedDB preamble: the bridge
    // touches no Dexie table, and its stdout is the MCP wire.
    const { runToolBridgeRole } = await import("../runtime/tool-bridge-role")
    await runToolBridgeRole()
    // The MCP stdin loop keeps the process alive; this return is nominal.
    return 0
  }
  if (role === "mcp-relay") {
    const { runMcpRelayRole } = await import("../runtime/mcp-relay-role")
    await runMcpRelayRole()
    return 0
  }
  if (role === "webclone") {
    const { runWebcloneRunner } = await import("../../../sidecar/webclone/dist/runner.js")
    await runWebcloneRunner()
    return normalizeProcessExitCode(process.exitCode)
  }
  if (role === "run-code") {
    const { runSandboxChild } =
      await import("../../../sidecar/src/tools/builtin/run-code/sandbox-child.ts")
    runSandboxChild()
    return 0
  }
  if (role === "claude-probe") {
    const { resolveEmbeddedClaudeExecutable } =
      await import("../../../sidecar/src/runtimes/claude-agent-sdk/executable.ts")
    const executable = resolveEmbeddedClaudeExecutable()
    if (!executable) throw new Error("embedded Claude executable is unavailable")
    const { spawnSync } = await import("node:child_process")
    const probe = spawnSync(executable, ["--version"], { stdio: "inherit" })
    if (probe.error) throw probe.error
    return probe.status ?? 1
  }
  if (role === "codegraph-probe") {
    const { getParser } = await import("../../../sidecar/src/services/code-graph/parser.ts")
    const parser = await getParser("typescript")
    const tree = parser.parse("const answer: number = 42")
    const ok = Boolean(tree.rootNode?.namedChildren?.length)
    process.stdout.write(`${JSON.stringify({ ok })}\n`)
    return ok ? 0 : 1
  }

  // Version, help, and pure control-plane commands need no database, React,
  // vector adapters or external-agent host. Leave flags in larger commands to
  // the normal host-runtime boot path.
  if (process.argv.length === 3 && ["--version", "-v", "version"].includes(process.argv[2])) {
    installClosedPipeHandler(process)
    process.stdout.write(`${VERSION}\n`)
    return 0
  }
  if (process.argv.length === 3 && ["--help", "-h", "help"].includes(process.argv[2])) {
    installClosedPipeHandler(process)
    const { HELP } = await import("./index")
    process.stdout.write(HELP)
    return 0
  }
  if (
    process.argv.length === 4 &&
    process.argv[2] === "chat" &&
    ["--help", "-h"].includes(process.argv[3])
  ) {
    installClosedPipeHandler(process)
    const { CHAT_CLI_HELP } = await import("./index")
    process.stdout.write(CHAT_CLI_HELP)
    return 0
  }
  // Every path below may reach the network.
  const { installProcessProxy } = await import("../runtime/process-proxy")
  await installProcessProxy()
  if (process.argv.length >= 3 && LIGHTWEIGHT_COMMANDS.has(process.argv[2])) {
    installClosedPipeHandler(process)
    const { main } = await import("./index")
    return await main(process.argv.slice(2))
  }

  const main = await withCliProductionEnvironment(async () => {
    // Public CLI only: `run … | head` closes stdout mid-stream, and an
    // unhandled EPIPE would crash the turn with a stack dump. Sidecar roles
    // keep Node's default — their stdout IS a protocol wire, so a dead consumer
    // SHOULD surface as a process failure to the supervisor.
    installClosedPipeHandler(process)

    const isServe = process.argv[2] === "serve"
    // Match `resolveBrainProfile` (`cli/src/serve/brain-profile.ts`) exact check.
    const isPersonBrain = isServe && process.env.COGNIA_BRAIN_PROFILE === "person"

    // React's build mode is decided by whichever module evaluates it first;
    // decide it here, under the production default, for every lazy command.
    // `serve` renders no UI but still loads React (every zustand store imports
    // `zustand/react`), so it needs the production build pinned as much as any.
    await loadCliReactRuntime()

    // Before the preamble, and before anything from `@/lib`: this process owns a
    // process table and nothing in the shared graph can tell by looking. Without
    // the marker the external-agent process plane refuses every stdio agent with
    // "the desktop app, or a paired Host". See ../runtime/cli-host-marker.
    const { markCliHostProcess } = await import("../runtime/cli-host-marker")
    markCliHostProcess()

    // MUST be first on the CLI path: installs a synchronous IndexedDB on the
    // global before any `@/lib` module (and the eager Dexie databases they
    // construct at import) is evaluated. See ../db/install-indexeddb.
    await import("../db/install-indexeddb")
    const { installVectorRuntimeAdapters } = await import("@/lib/vector/runtime-adapters")
    installVectorRuntimeAdapters()
    // The shared external-agent code reaches this process's own process table,
    // PTY terminals and hook policy through the host installed here (ADR-0217).
    // A person brain runs no local external agents; skip installing it only to
    // uninstall it inside `serveCommand`.
    if (!isPersonBrain) {
      const { installCliExternalAgentHost } = await import("../runtime/external/host-branch")
      installCliExternalAgentHost()
    }
    return (await import("./index")).main
  })
  try {
    return await main(process.argv.slice(2))
  } finally {
    const { closeCliCodeSearch } = await import("../runtime/code-search-backend")
    closeCliCodeSearch()
  }
}

// A built-in hook script run by the standalone binary (see
// ../hooks/builtin-hooks-dir). Decided from argv BEFORE the role: hook commands
// are spawned by the sidecar, so they inherit its `COGNIA_ROLE=sidecar`. The
// script reads stdin and exits itself, so it never reaches the CLI's exit path.
if (BUILTIN_HOOK_FLAG && process.argv[2] === BUILTIN_HOOK_FLAG) {
  void import("../hooks/builtin-hooks-dir")
    .then(({ runBuiltinHookScript }) => runBuiltinHookScript(process.argv[3]))
    .catch((error: unknown) => handleFatalEntrypointError(error, process))
} else
  void runProcessEntrypoint(boot, process, {
    // Bun 1.4 can retain an already-killed native subprocess handle even after a
    // CLI command has completed and reports no active resources. Dedicated
    // roles intentionally return from boot while stdin/IPC keeps their protocol
    // loop alive, so only the public CLI may terminate at this boundary.
    forceExitOnSuccess:
      selectRole(process.env) === "cli" &&
      // `serve` has closed its store by the time it returns, and its supervisor
      // waits for the exit: a runtime's leftover handle must not hold it up.
      (process.argv[2] === "serve" ||
        // Both halves of workflow-chat drain their streams and dispose the
        // Host before returning. UI store timers must not keep either alive.
        process.argv[2] === "workflow-chat" ||
        Boolean(
          (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable
        )),
  })
