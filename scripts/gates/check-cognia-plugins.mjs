#!/usr/bin/env node
/**
 * The app ships the first-party plugin set released by
 * cognia-labs/cognia-plugins at ONE pinned release
 * (`integrations/cognia-plugins.json`, docs/plans/2026-12-04-plugins-p4-host-adoption.md).
 * This check keeps that pin consistent with the app without downloading it:
 *
 * - the pin is well formed (`validatePluginReleasePin`);
 * - it names the authoring kit the app pins (`lib/plugin/distribution/authoring-kit.json`)
 *   and the product profile the app ships (`product-profile.json`), so the
 *   release was built for this app's plugin ABI and selection;
 * - while the app still carries `plugins/`, that tree is exactly the
 *   released sources (its digest equals the pin's `sourceTreeSha256`): plugin
 *   code changes land in cognia-labs/cognia-plugins and reach the app through
 *   a new release and pin, never as an edit here.
 *
 *   node scripts/gates/check-cognia-plugins.mjs
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUTHORING_KIT_PIN,
  readProductProfile,
  valueSha256,
} from "../build/plugin-artifact-contract.mjs"
import { PLUGIN_RELEASE_PIN, readPluginReleasePin } from "../build/fetch-plugin-artifacts.mjs"
import { pluginSourceTreeSha256 } from "../plugin/artifacts/produce.mjs"

/** Every inconsistency between the release pin and this checkout, as sentences. */
export function pluginPinProblems(root) {
  let pin
  try {
    pin = readPluginReleasePin(root)
  } catch (error) {
    return [error.message]
  }
  const problems = []
  const release = `${pin.repository}@${pin.tag}`
  const kit = JSON.parse(fs.readFileSync(path.join(root, AUTHORING_KIT_PIN), "utf8")).sha256
  if (pin.authoring.kitSha256 !== kit)
    problems.push(
      `${release} was built against authoring kit ${pin.authoring.kitSha256.slice(0, 12)}, but ${AUTHORING_KIT_PIN} pins ${kit.slice(0, 12)}: release the plugins against this kit and pin that release`
    )
  let profile
  try {
    profile = valueSha256(readProductProfile(root))
  } catch (error) {
    problems.push(error.message)
  }
  if (profile && pin.profile.sha256 !== profile)
    problems.push(
      `${release} was produced for product profile ${pin.profile.sha256.slice(0, 12)}, but the app's is ${profile.slice(0, 12)}: release the plugins for this profile and pin that release`
    )
  const plugins = path.join(root, "plugins")
  if (fs.existsSync(plugins)) {
    const tree = pluginSourceTreeSha256(plugins)
    if (tree !== pin.sourceTreeSha256)
      problems.push(
        `plugins/ is not the source of ${release} (tree ${tree.slice(0, 12)}, released ${pin.sourceTreeSha256.slice(0, 12)}): plugin changes land in ${pin.repository}, then a new release is pinned in ${PLUGIN_RELEASE_PIN}`
      )
  }
  return problems
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = pluginPinProblems(process.cwd())
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  const pin = readPluginReleasePin(process.cwd())
  console.log(`cognia-plugins pin ${pin.repository}@${pin.tag} is consistent with this checkout`)
}
