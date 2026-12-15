# Cognia Work Mode

`cognia-work-mode` is a first-party Plugin SDK bundle for outcome-to-deliverable
knowledge work. It composes Cognia's existing agent, artifact, permission, team,
connector, browser, and scheduler modules instead of introducing another agent
runtime.

The source comparison is documented in
[`docs/research/claude-cowork-chatgpt-work-capability-comparison-2026-07-22.md`](../../docs/research/claude-cowork-chatgpt-work-capability-comparison-2026-07-22.md).

## Capability mapping

| Cowork / ChatGPT Work behavior                        | Cognia implementation                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Select a longer-running Work experience               | Plugin-contributed `Work` agent mode                                             |
| Bundle role knowledge and workflows                   | Five portable inline Agent Skills                                                |
| Split independent work into specialists               | `work_parallelize` with a bounded four-task fan-out                              |
| Reusable specialist roles                             | Researcher, analyst, and deliverable-reviewer subagents                          |
| Explicit plan and review criteria                     | Session checkpoints, linked review receipts and a plan-approved team template    |
| Independent quality review                            | `work_review_deliverable` creates a linked review artifact with a parsed status  |
| Finished documents, reports, tables, decks, and sites | Markdown, DOCX, XLSX, PPTX, or sandboxed HTML                                    |
| In-place iteration and review                         | Artifact versions, annotations, `work_update_deliverable`, and Context Workbench |
| Local files, apps, connectors, browser, and MCP       | Existing host capabilities and permission gates; the plugin does not bypass them |
| Sandboxed execution and approvals                     | Existing workspace confinement, OS sandbox, and approval journal                 |
| Background/scheduled/cross-device work                | Existing Background Tasks, Scheduler, Companion, and Fleet modules               |

## Plugin contributions

- Mode: `cognia-work-mode:work`
- Skills: source-grounded research, document, spreadsheet, presentation/site,
  and deliverable QA
- Subagents: `researcher`, `analyst`, `deliverable-reviewer`
- Team template: `knowledge-work-cell`
- Tools: `work_create_deliverable`, `work_update_deliverable`,
  `work_review_deliverable`, `work_parallelize`

## Deliverable formats

`work_create_deliverable` takes a `kind` and an optional `format`; the first
format listed is the default.

| Kind                 | Formats            | Written by                                                                      |
| -------------------- | ------------------ | ------------------------------------------------------------------------------- |
| `document`, `report` | `markdown`, `docx` | this plugin (Markdown) or `cognia-documents` (`documents_create`)               |
| `spreadsheet`        | `xlsx`             | `cognia-office` (`office_create_workbook`, from CSV)                            |
| `presentation`       | `html`, `pptx`     | this plugin (sandboxed HTML) or `cognia-presentations` (`presentations_create`) |
| `site`               | `html`             | this plugin (sandboxed HTML)                                                    |

Native formats are routed through one table (`src/deliverables.ts`): each
entry names its owning plugin, its create/read tools, and its edit tools.
Creating goes through the owner's create tool; `work_review_deliverable` reads
the artifact as text through the owner's read tool (`office_read_range`,
`documents_read_markdown`, `presentations_inspect`) and
`work_update_deliverable` refuses a native artifact and names the owner's edit
tool. Adding a native format is one entry plus the dependency in
`plugin.json`.

`format: "docx"` builds a native Word document from the same Markdown:
headings, nested lists, tables, quotes, and code become Word structure, while
bold, italic, and links are flattened to plain text. The result's
`conversionNotes` list what was flattened so the assistant can tell the user.

`work_review_deliverable` returns the reviewer's verdict text plus `status`:
`pass`, `pass-with-caveats`, `revise`, or `unknown` when the reviewer did not
end with one of the three verdicts. Incomplete reviewer runs cannot approve a draft.
The linked receipt includes the draft version, criteria, covered range and review
run. A version change invalidates the verdict. Select `verifyExport` to check a
native package in memory without invoking a save dialog. A failed package check
requires revision.

Use `columnTypes` to force text or numeric input by position in a CSV. Auto
mode preserves leading zeros, oversized integers and date-shaped identifiers as
text. Check `validation.recalculation` for formula errors and affected cells.
For an editable PowerPoint deck choose `pptx` and provide a title and body per
slide separated by lines containing `---`.

## Continuing a Work session

In chat, `work_parallelize` saves a session-owned plan with its goal, steps and
results. Supply the returned `checkpointId` to creation and review. For a new
single-writer plan supply the goal and sources when creating the draft.
Passing just `checkpointId` to `work_parallelize` starts unattempted steps and
retries recoverable failures. It preserves the original run IDs for waiting
and cancelled steps. The plan references a single copy of the task inputs.
Keep that artifact with the plan to resume it later.

For a long draft, pass each review's `scope.end` as the next `startOffset`
with the same criteria and export checks. The plan records acceptance once
passing reviews cover the entire version and all specialists have completed.
An explicit caveat from a reviewer leaves the draft open for further review.

For Markdown and HTML, provide `expectedVersion` from the draft read when
editing. A conflict returns both version numbers and a short comparison
starting at the first difference. Ask which changes to keep, then read the
latest draft and reconcile it with the proposal. When review before apply is on,
`staged: "review"` means the revision awaits a decision in the artifact panel.

## Permissions

The plugin requests `artifact:read`, `artifact:write`, `agent:dispatch`, and
`agent:control`:

- `artifact:read` / `artifact:write` — create, update, open, and review Work
  artifacts;
- `agent:dispatch` — run the researcher / analyst / reviewer subagents;
- `agent:control` — call the tools of its declared dependencies:
  `cognia-office` (`office_create_workbook`, `office_read_range`) for
  spreadsheets and `cognia-documents` (`documents_create`,
  `documents_read_markdown`) for DOCX documents, plus `cognia-presentations`
  (`presentations_create`, `presentations_inspect`) for PowerPoint and the
  three owners' validation tools.

Folder, shell, network, connector, and computer-use authority remain outside
the plugin and continue through their existing host gates.

## Deliberate non-equivalence

- Native follow-up edits go through `office_apply_operations`,
  `documents_apply_operations` and `presentations_apply_operations`.
- A review covers up to 60,000 characters with a 62,000-character prompt
  budget and at most 20,000 cells per workbook read. Continue with the same
  `expectedVersion` and `startOffset` set to the previous `scope.end`, or
  select a worksheet and A1 range. Each partial receipt remains scoped to its
  slice. Package checks and text reviews leave visual inspection and source
  verification to the reviewer.
- The host prioritizes the four Work tools in Work mode and on explicit
  mention. Capability and permission checks still apply. Other modes can
  discover the tools through normal search.
- Cloud-offline execution depends on the configured Cognia host. Local-folder
  work cannot continue when no host with that folder is online.
- The plugin's reviewer evaluates deliverable quality. It does not replace the
  host's command/network approval system or expand the sandbox boundary.
