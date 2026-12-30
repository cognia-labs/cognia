import fs from "node:fs"
import path from "node:path"
import { npmBinaryPath } from "../../../sidecar/src/tools/builtin/ast-grep/binary.ts"
import { stageVisualCppRuntime } from "./stage-vc-runtime.mjs"

/**
 * The AST search binary of the one platform a layout is built for. The npm
 * package runs on all of them, so it depends on `@ast-grep/cli` instead and npm
 * installs the matching binary. Returns the staged files, the binary first: the
 * Windows build imports the Visual C++ runtime, so that is staged with it.
 */
export function stageAstGrep({ sidecarOutDir, platform = process.platform, arch = process.arch }) {
  const source = npmBinaryPath(platform, arch)
  if (!source) throw new Error(`AST search binary for ${platform}-${arch} is missing; install the matching @ast-grep/cli optional dependency before packaging.`)
  const destination = path.join(sidecarOutDir, platform === "win32" ? "ast-grep.exe" : "ast-grep")
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(source, destination)
  if (platform === "win32") return [destination, ...stageVisualCppRuntime(destination, { arch })]
  fs.chmodSync(destination, 0o755)
  return [destination]
}
