import { writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runWithPluginArtifacts } from "./with-plugin-artifacts.mjs"

export async function buildProfile(root, run = runWithPluginArtifacts) {
  const { code, signal } = await run({
    root,
    args: ["next", "build", "--webpack", "--profile"],
    env: {
      ...process.env,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=16384",
      COGNIA_PROFILE_EXPORT: "1",
      NEXT_PUBLIC_COGNIA_PROFILE_BUILD: "1",
    },
  })
  if (code !== 0) throw new Error(`profiling build failed (${signal ?? code})`)
  await writeFile(
    path.join(root, "out-profile", ".cognia-profile.json"),
    `${JSON.stringify({ profile: "profiling", createdAt: new Date().toISOString() })}\n`
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildProfile(process.cwd())
}
