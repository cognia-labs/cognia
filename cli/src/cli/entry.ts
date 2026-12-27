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

import { BUILTIN_HOOK_FLAG, selectRole } from "./role"
import {
  handleFatalEntrypointError,
  installClosedPipeHandler,
  normalizeProcessExitCode,
  runProcessEntrypoint,
} from "./entry-runtime"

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

  // Public CLI only: `run … | head` closes stdout mid-stream, and an unhandled
  // EPIPE would crash the turn with a stack dump. Sidecar roles keep Node's
  // default — their stdout IS a protocol wire, so a dead consumer SHOULD surface
  // as a process failure to the supervisor.
  installClosedPipeHandler(process)
  const argv = process.argv.slice(2)
  const { commandNeeds, followsEnvironmentProxy } = await import("./command-needs")
  const needs = commandNeeds(argv, Boolean(process.stdout.isTTY && process.stdin.isTTY))
  if (needs !== "nothing" && followsEnvironmentProxy(argv)) {
    const { installProcessProxy } = await import("../runtime/process-proxy")
    await installProcessProxy()
  }
  const { startHostRuntime, stopHostRuntime } = await import("./host-runtime")
  if (needs === "host-runtime") {
    await startHostRuntime({
      // A person brain runs no local external agents; skip installing the host
      // only to uninstall it inside `serveCommand`. Match `resolveBrainProfile`
      // (`cli/src/serve/brain-profile.ts`) exact check.
      externalAgents: !(argv[0] === "serve" && process.env.COGNIA_BRAIN_PROFILE === "person"),
    })
  }
  const { main } = await import("./index")
  try {
    return await main(argv)
  } finally {
    await stopHostRuntime()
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
    // A public command has stopped what it started by the time it returns, so
    // nothing may hold the process much longer: a plugin still activating for a
    // turn that ran out of time or a UI store's timer made `run --timeout 200`
    // end seconds late. The dedicated roles return from boot while stdin or IPC
    // keeps their protocol loop alive, so they must not end here.
    forceExitOnSuccess: selectRole(process.env) === "cli",
    // A store write nobody waited for still gets to finish. Bun 1.4 can retain
    // the handle of a subprocess it already killed, so there the wait would
    // always run out. `serve` and `workflow-chat` close their stores and
    // dispose the Host before they return.
    lingerMs:
      process.argv[2] === "serve" ||
      process.argv[2] === "workflow-chat" ||
      (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable
        ? 0
        : 250,
  })
