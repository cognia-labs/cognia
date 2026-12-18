#!/usr/bin/env node
/**
 * ADR-0272 W0 gate: verifies every command across the 4 desktop command groups
 * (`managed_desktop_*`, `remote_desktop_*`, `cua_sandbox_*`, `environment_task_shell_*`)
 * in `protocol/companion-commands.json` has an explicit multi-tenant isolation
 * disposition in `protocol/multi-user-desktop-command-policy.json` and enforces
 * boundary invariants (e.g. `cua_sandbox_*` strictly `client/client.local`,
 * `environment_task_shell_*` strictly `service/service.internal`).
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "../..")

export function auditMultiUserDesktopCommandPolicy({ commandsDoc, policyDoc }) {
  const errors = []
  const commands = Array.isArray(commandsDoc)
    ? commandsDoc
    : Array.isArray(commandsDoc?.commands)
      ? commandsDoc.commands
      : []

  if (commands.length === 0) {
    return { ok: false, errors: ["companion-commands.json contains no commands"], checkedCount: 0 }
  }

  const defaults = policyDoc?.defaults ?? {}
  if (
    defaults.q1RunAuthLeaseSeconds !== 30 ||
    defaults.q1RunAuthRenewSeconds !== 10 ||
    defaults.q1AssistanceMaxSeconds !== 900
  ) {
    errors.push("ADR-0272 Q1 defaults must pin 30s lease, 10s renew, 900s assistance max")
  }
  if (
    defaults.q2OffboardingQuarantineDays !== 30 ||
    defaults.q2AutoPermanentDeleteBeforeConfirmation !== false
  ) {
    errors.push("ADR-0272 Q2 defaults must pin 30-day quarantine and autoPermanentDelete=false")
  }
  if (defaults.q3MaxDesktopsPerMember !== 1 || defaults.q3MaxBackgroundTasksPerMember !== 2) {
    errors.push("ADR-0272 Q3 defaults must pin 1 desktop and 2 background tasks per member")
  }

  const byName = new Map()
  for (const cmd of commands) {
    if (!cmd || typeof cmd.name !== "string") continue
    if (byName.has(cmd.name)) {
      errors.push(`Duplicate command name in companion-commands.json: ${cmd.name}`)
    }
    byName.set(cmd.name, cmd)
  }

  let checkedCount = 0
  const groups = policyDoc?.groups ?? {}
  for (const [prefix, groupSpec] of Object.entries(groups)) {
    const actualNames = [...byName.keys()].filter((name) => name.startsWith(prefix)).sort()
    const policyMap = new Map()

    for (const [disposition, names] of Object.entries(groupSpec.dispositions ?? {})) {
      for (const name of names) {
        if (policyMap.has(name)) {
          errors.push(`Command ${name} listed in multiple dispositions under ${prefix}`)
        }
        policyMap.set(name, disposition)
      }
    }

    for (const name of actualNames) {
      checkedCount += 1
      if (!policyMap.has(name)) {
        errors.push(`Uncategorized command in group ${prefix}: ${name}`)
        continue
      }
      const cmd = byName.get(name)
      if (groupSpec.requiredTarget && cmd.target !== groupSpec.requiredTarget) {
        errors.push(
          `Command ${name} must have target=${groupSpec.requiredTarget}, got ${cmd.target}`
        )
      }
      if (groupSpec.requiredCapability && cmd.capability !== groupSpec.requiredCapability) {
        errors.push(
          `Command ${name} must have capability=${groupSpec.requiredCapability}, got ${cmd.capability}`
        )
      }
    }

    for (const name of policyMap.keys()) {
      if (!byName.has(name)) {
        errors.push(
          `Stale command in policy group ${prefix} not in companion-commands.json: ${name}`
        )
      } else if (!name.startsWith(prefix)) {
        errors.push(`Command ${name} placed under wrong prefix group ${prefix}`)
      }
    }

    if (
      typeof groupSpec.expectedCount === "number" &&
      actualNames.length !== groupSpec.expectedCount
    ) {
      errors.push(
        `Group ${prefix} command count drift: expected ${groupSpec.expectedCount}, found ${actualNames.length}`
      )
    }
  }

  return { ok: errors.length === 0, errors, checkedCount }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const commandsDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "protocol/companion-commands.json"), "utf8")
  )
  const policyDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "protocol/multi-user-desktop-command-policy.json"), "utf8")
  )
  const result = auditMultiUserDesktopCommandPolicy({ commandsDoc, policyDoc })
  if (!result.ok) {
    console.error("Multi-user desktop command policy check FAILED:")
    for (const err of result.errors) console.error("  -", err)
    process.exit(1)
  }
  console.log(
    `Multi-user desktop command policy OK (${result.checkedCount} desktop commands classified).`
  )
}
